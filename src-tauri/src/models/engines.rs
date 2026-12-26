//! Ciò che serve per avviare i due motori: cartelle, macchina, /health.

use super::catalog::{self, Entry};
use super::fermion::{self, FermionPaths, NEUTRINO_ID, NEUTRINO_PORT};
use super::llamacpp::{self, Layout};
use super::manager::{Machine, Paths};
use super::proc;
use super::slot::{Info, Launcher, OnSpawn, Progress};
use futures_util::future::{BoxFuture, FutureExt};
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

/// Ciò che serve sia ai comandi sia all'avvio dei server.
pub struct Ctx {
    pub paths: Paths,
    pub machine: Machine,
    pub exposed: AtomicBool,
    /// Solo per 127.0.0.1: mai attraverso un proxy.
    pub local: reqwest::Client,
}

impl Ctx {
    /// Cartella scelta dall'utente se c'è, altrimenti userData; un'installazione
    /// già fatta in userData resta dov'è.
    pub fn root(&self) -> PathBuf {
        let legacy = self.paths.user_data.join("llamacpp");
        if legacy.exists() {
            return legacy;
        }
        match (self.paths.known_root)().filter(|p| !p.as_os_str().is_empty()) {
            Some(chosen) => chosen.join("llamacpp"),
            None => legacy,
        }
    }

    pub fn layout(&self) -> Layout {
        Layout(self.root())
    }
    pub fn fermion_dir(&self) -> PathBuf {
        self.root().join("fermion")
    }
    pub fn key_file(&self) -> PathBuf {
        self.paths.user_data.join("neutrino-api-key")
    }
    pub fn settings_file(&self) -> PathBuf {
        self.paths.user_data.join("neutrino.json")
    }
    pub fn fermion_error(&self) -> &'static str {
        let m = &self.machine;
        fermion::support_error(&m.platform, &m.arch, &m.release)
    }
    pub fn llama_supported(&self) -> bool {
        llamacpp::asset_suffix(&self.machine.platform, &self.machine.arch).is_some()
    }
    pub fn neutrino_installed(&self) -> bool {
        self.fermion_error().is_empty()
            && fermion::is_installed(&self.fermion_dir(), &fermion::weights())
    }

    pub async fn kill_orphans(&self) {
        let layout = self.layout();
        let needle = format!("{}/", layout.bin().display());
        proc::kill_orphan(layout.pid_file(), needle).await;
        let p = FermionPaths::new(&self.fermion_dir());
        proc::kill_orphan(p.pid, p.python.to_string_lossy().into_owned()).await;
    }
}

/// Avvio dei due motori.
pub struct Engines(pub Arc<Ctx>);

impl Launcher for Engines {
    fn launch(
        &self,
        entry: Arc<Entry>,
        progress: Progress,
        on_spawn: OnSpawn,
    ) -> BoxFuture<'static, Result<Info, String>> {
        let ctx = self.0.clone();
        async move {
            if entry.is_fermion() {
                launch_neutrino(&ctx, progress, on_spawn).await
            } else {
                launch_llama(&ctx, entry, progress, on_spawn).await
            }
        }
        .boxed()
    }

    fn healthy(&self, info: Info, _entry: Arc<Entry>) -> BoxFuture<'static, bool> {
        let client = self.0.local.clone();
        async move { proc::healthy(&client, info.port).await }.boxed()
    }

    fn resident(&self) -> Option<Arc<Entry>> {
        let on = self.0.exposed.load(Ordering::SeqCst) && self.0.neutrino_installed();
        on.then(|| catalog::find(NEUTRINO_ID)).flatten()
    }

    fn stops_when_idle(&self, id: &str) -> bool {
        id == NEUTRINO_ID
    }
}

/// Una volta al secondo: il processo è vivo? risponde a /health?
async fn wait_healthy(
    ctx: &Ctx,
    server: &proc::ProcHandle,
    port: u16,
    timeout: Duration,
    mut tick: impl FnMut(Duration),
) -> Result<(), bool> {
    let started = Instant::now();
    while started.elapsed() < timeout {
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            _ = server.wait() => {}
        }
        if !server.alive() {
            return Err(true);
        }
        if proc::healthy(&ctx.local, port).await {
            return Ok(());
        }
        tick(started.elapsed());
    }
    Err(false)
}

fn percent(elapsed: Duration, expected_secs: f64) -> u64 {
    ((elapsed.as_secs_f64() / expected_secs * 100.0).round() as u64).min(95)
}

async fn pick_port() -> Result<u16, String> {
    for port in llamacpp::PREFERRED_PORT..llamacpp::PREFERRED_PORT + 20 {
        if port != NEUTRINO_PORT && !proc::port_in_use(port).await {
            return Ok(port);
        }
    }
    let free = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await;
    free.and_then(|l| l.local_addr())
        .map(|a| a.port())
        .map_err(|e| format!("Nessuna porta libera: {e}"))
}

/// Prima con la scheda grafica; se il motore vi si blocca (alcuni Mac non
/// sanno eseguire certi calcoli), una volta sola con il processore: più lento, ma legge.
async fn launch_llama(
    ctx: &Ctx,
    entry: Arc<Entry>,
    progress: Progress,
    on_spawn: OnSpawn,
) -> Result<Info, String> {
    match start_llama(ctx, &entry, &progress, &on_spawn, false).await {
        Err(Failure::Crashed(why)) => {
            let text = format!("riprovo {} senza la scheda grafica…", entry.label);
            progress(json!({ "id": entry.id, "stage": "start", "pct": 0, "text": text }));
            start_llama(ctx, &entry, &progress, &on_spawn, true)
                .await
                .map_err(|_| why)
        }
        other => other.map_err(Failure::text),
    }
}

enum Failure {
    /// Il motore si è chiuso da solo: con il processore può andare.
    Crashed(String),
    Other(String),
}

impl Failure {
    fn text(self) -> String {
        match self {
            Failure::Crashed(t) | Failure::Other(t) => t,
        }
    }
}

impl From<String> for Failure {
    fn from(text: String) -> Self {
        Failure::Other(text)
    }
}

impl From<&str> for Failure {
    fn from(text: &str) -> Self {
        Failure::Other(text.into())
    }
}

async fn start_llama(
    ctx: &Ctx,
    entry: &Entry,
    progress: &Progress,
    on_spawn: &OnSpawn,
    cpu: bool,
) -> Result<Info, Failure> {
    let layout = ctx.layout();
    let files = layout.installed(entry).ok_or("Modello non installato.")?;
    let bin = layout
        .server_path()
        .ok_or("Motore llama.cpp non installato.")?;
    let dir = bin
        .parent()
        .ok_or("Motore llama.cpp non installato.")?
        .to_path_buf();
    proc::kill_orphan(layout.pid_file(), format!("{}/", layout.bin().display())).await;
    let port = pick_port().await?;
    let say = |pct: u64, text: String| {
        progress(json!({ "id": entry.id, "stage": "start", "pct": pct, "text": text }));
    };
    say(0, format!("avvio {}…", entry.label));
    let args = llamacpp::server_args(&files, port, entry.ctx.unwrap_or(16384), cpu);
    let (server, pid, tail) = proc::spawn_server(&bin, &args, &dir, llamacpp::environment(&dir))?;
    on_spawn(server.clone());
    proc::write_pid(&layout.pid_file(), pid);
    let waited = wait_healthy(ctx, &server, port, Duration::from_secs(120), |t| {
        say(percent(t, 120.0), "carico il modello in memoria…".into());
    })
    .await;
    match waited {
        Ok(()) => {
            say(100, "motore pronto".into());
            Ok(Info {
                port,
                endpoint: llamacpp::endpoint(port),
            })
        }
        Err(true) => {
            let why = format!(
                "Il motore llama.cpp si è fermato subito. {}",
                tail.summary(None)
            );
            // Se è stato chi usa l'app a fermarlo, non si riparte.
            Err(if server.killed() {
                Failure::Other(why)
            } else {
                Failure::Crashed(why)
            })
        }
        Err(false) => Err(Failure::Other(format!(
            "Il motore llama.cpp non risponde dopo 2 minuti. {}",
            tail.summary(None)
        ))),
    }
}

async fn launch_neutrino(ctx: &Ctx, progress: Progress, on_spawn: OnSpawn) -> Result<Info, String> {
    let dir = ctx.fermion_dir();
    if !fermion::is_installed(&dir, &fermion::weights()) {
        return Err("Neutrino 2 non è installato.".into());
    }
    let p = FermionPaths::new(&dir);
    proc::kill_orphan(p.pid.clone(), p.python.to_string_lossy().into_owned()).await;
    if proc::port_in_use(NEUTRINO_PORT).await {
        return Err(format!(
            "La porta {NEUTRINO_PORT}, riservata a Neutrino 2, è occupata da un altro programma. Chiudilo e riprova."
        ));
    }
    let key = fermion::load_api_key(&ctx.key_file())?;
    let say = |pct: u64, text: &str| {
        progress(json!({ "id": NEUTRINO_ID, "stage": "start", "pct": pct, "text": text }));
    };
    say(0, "avvio Neutrino 2…");
    let mut args: Vec<String> = vec!["-I".into(), "-c".into(), fermion::SHIM.into()];
    args.extend(fermion::serve_args());
    let mut env = fermion::environment(&dir, std::env::vars_os());
    env.push((fermion::KEY_ENV.into(), key.clone().into()));
    let (server, pid, tail) = proc::spawn_server(&p.python, &args, &dir, env)?;
    on_spawn(server.clone());
    proc::write_pid(&p.pid, pid);
    let waited = wait_healthy(ctx, &server, NEUTRINO_PORT, Duration::from_secs(240), |t| {
        say(percent(t, 60.0), "carico Neutrino 2 in memoria…");
    })
    .await;
    match waited {
        Ok(()) => {
            say(100, "motore pronto");
            let endpoint = format!("{}/chat/completions", fermion::NEUTRINO_BASE_URL);
            Ok(Info {
                port: NEUTRINO_PORT,
                endpoint,
            })
        }
        Err(true) => Err(format!(
            "Neutrino 2 si è fermato subito. {}",
            tail.summary(Some(&key))
        )),
        Err(false) => Err(format!(
            "Neutrino 2 non risponde. {}",
            tail.summary(Some(&key))
        )),
    }
}
