//! Tutta la logica dei comandi, senza Tauri: si prova con cartelle temporanee e un server finto.

use super::catalog::{self, Entry, MODEL_ID};
use super::engines::{Ctx, Engines};
use super::fermion::{self, FermionPaths, NEUTRINO_ID};
use super::jobs::{lock, Jobs};
use super::llamacpp::{self, Sources};
use super::slot::{Progress, Slot, Timing};
use super::tools::RealTools;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Le cartelle dell'app, fornite da chi ci ospita.
pub struct Paths {
    pub user_data: PathBuf,
    /// La cartella scelta dall'utente per le installazioni locali, se c'è.
    pub known_root: Box<dyn Fn() -> Option<PathBuf> + Send + Sync>,
}

/// Su che macchina siamo, nei nomi di Node (`darwin`, `arm64`, versione di Darwin).
pub struct Machine {
    pub platform: String,
    pub arch: String,
    pub release: String,
}

impl Machine {
    pub fn current() -> Self {
        let platform = match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win32",
            other => other,
        };
        let arch = match std::env::consts::ARCH {
            "aarch64" => "arm64",
            "x86_64" => "x64",
            other => other,
        };
        // SAFETY: `uname` riempie la struttura con stringhe terminate da zero.
        let release = unsafe {
            let mut u: libc::utsname = std::mem::zeroed();
            if libc::uname(&mut u) == 0 {
                std::ffi::CStr::from_ptr(u.release.as_ptr())
                    .to_string_lossy()
                    .into_owned()
            } else {
                String::new()
            }
        };
        Machine {
            platform: platform.into(),
            arch: arch.into(),
            release,
        }
    }
}

/// Dimensione di una cartella; i collegamenti (ambiente Python) non si contano due volte.
fn dir_size(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => dir_size(&e.path()),
            _ => e.path().symlink_metadata().map_or(0, |m| m.len()),
        })
        .sum()
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| "Operazione interrotta.".to_string())
}

async fn remove_dir(dir: PathBuf) -> Result<(), String> {
    match tokio::fs::remove_dir_all(&dir).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Eliminazione non riuscita: {e}")),
    }
}

fn outcome(result: Result<Value, String>) -> Value {
    result.unwrap_or_else(|error| json!({ "ok": false, "error": error }))
}

pub struct Manager {
    ctx: Arc<Ctx>,
    slot: Slot,
    jobs: Jobs,
    http: reqwest::Client,
    sources: Sources,
    /// Quante volte ogni finestra si è ricaricata o chiusa.
    epochs: Mutex<HashMap<String, u64>>,
}

impl Manager {
    pub fn new(paths: Paths, machine: Machine, sources: Sources) -> Arc<Self> {
        let builder = || reqwest::Client::builder().connect_timeout(Duration::from_secs(20));
        let http = builder()
            .read_timeout(Duration::from_secs(60))
            .build()
            .unwrap_or_default();
        let local = builder().no_proxy().build().unwrap_or_default();
        let ctx = Arc::new(Ctx {
            paths,
            machine,
            exposed: AtomicBool::new(false),
            local,
        });
        let settings = llamacpp::read_json(&ctx.settings_file());
        let exposed = settings.is_some_and(|s| s["exposed"] == true);
        ctx.exposed.store(exposed, Ordering::SeqCst);
        let slot = Slot::new(Arc::new(Engines(ctx.clone())), Timing::default());
        Arc::new(Manager {
            ctx,
            slot,
            jobs: Jobs::default(),
            http,
            sources,
            epochs: Mutex::default(),
        })
    }

    /// All'avvio: spegne gli avanzi e, se Neutrino era «acceso per le altre app», lo riaccende.
    pub async fn start(&self) {
        self.slot.while_empty(self.ctx.kill_orphans()).await;
        self.slot.poke();
    }

    pub async fn shutdown(&self) {
        self.jobs.close();
        tokio::join!(self.jobs.cancel_all(), self.slot.shutdown());
    }

    pub fn kill_now(&self) {
        self.slot.kill_now();
    }

    /// La pagina si è ricaricata o la finestra è sparita: i suoi prestiti tornano.
    pub fn release_owner(&self, owner: &str) {
        *lock(&self.epochs).entry(owner.to_string()).or_default() += 1;
        self.slot.release_owner(owner);
    }

    fn set_exposed(&self, on: bool) -> Result<(), String> {
        self.ctx.exposed.store(on, Ordering::SeqCst);
        let file = self.ctx.settings_file();
        std::fs::create_dir_all(&self.ctx.paths.user_data)
            .and_then(|()| std::fs::write(file, json!({ "exposed": on }).to_string()))
            .map_err(|e| format!("Impostazione non salvata: {e}"))
    }

    fn running_now(&self) -> Option<(String, String)> {
        let s = self.slot.state();
        match (s.ready, s.id, s.info) {
            (true, Some(id), Some(info)) => Some((id, info.endpoint)),
            _ => None,
        }
    }

    pub async fn reader_status(&self) -> Result<Value, String> {
        let ctx = self.ctx.clone();
        let running = self.running_now();
        let entry = catalog::find(MODEL_ID).ok_or("Modello sconosciuto.")?;
        blocking(move || {
            let layout = ctx.layout();
            json!({
                "supported": ctx.llama_supported(),
                "installed": { "server": layout.server_path().is_some(), "model": layout.installed(&entry).is_some() },
                "running": running.is_some(),
                "endpoint": running.map(|r| r.1),
                "version": layout.tag(),
                "sizes": {
                    "total": dir_size(&layout.0),
                    "model": dir_size(&layout.model(MODEL_ID)),
                    "server": dir_size(&layout.bin()),
                    "expected": entry.size,
                },
            })
        })
        .await
    }

    pub async fn status(&self) -> Result<Value, String> {
        let ctx = self.ctx.clone();
        let jobs = self.jobs.clone();
        let running = self
            .running_now()
            .map(|(id, endpoint)| json!({ "id": id, "endpoint": endpoint }));
        blocking(move || {
            let layout = ctx.layout();
            let mut models = Map::new();
            for m in catalog::all() {
                let downloading = jobs.current(&m.id).is_some();
                let value = if m.is_fermion() {
                    json!({
                        "installed": ctx.neutrino_installed(),
                        "size": dir_size(&ctx.fermion_dir()),
                        "downloading": downloading,
                        "unsupported": ctx.fermion_error(),
                    })
                } else {
                    json!({
                        "installed": layout.installed(m).is_some(),
                        "size": dir_size(&layout.model(&m.id)),
                        "downloading": downloading,
                    })
                };
                models.insert(m.id.clone(), value);
            }
            json!({
                "supported": ctx.llama_supported(),
                "serverInstalled": layout.server_path().is_some(),
                "version": layout.tag(),
                "running": running,
                "total": dir_size(&layout.0),
                "models": models,
            })
        })
        .await
    }

    fn unavailable(&self, entry: &Entry) -> Option<String> {
        if entry.retired {
            return Some(format!("{} è stato sostituito da Neutrino 2.", entry.label));
        }
        if entry.is_fermion() {
            let error = self.ctx.fermion_error();
            return (!error.is_empty()).then(|| error.to_string());
        }
        (!self.ctx.llama_supported())
            .then(|| "Il motore llama.cpp non è ancora disponibile su questo sistema.".to_string())
    }

    /// Scarica ciò che manca per usare il modello (o si aggancia al download in corso).
    async fn prepare(&self, entry: Arc<Entry>, progress: Progress) -> Result<(), String> {
        if let Some(job) = self.jobs.current(&entry.id) {
            return job.await;
        }
        let ctx = self.ctx.clone();
        let layout = ctx.layout();
        if entry.is_fermion() {
            let dir = ctx.fermion_dir();
            let weights = fermion::weights();
            if fermion::is_installed(&dir, &weights) {
                return Ok(());
            }
            let tools = RealTools(self.http.clone());
            return self
                .jobs
                .run(&entry.id, move |cancel| async move {
                    fermion::install(&dir, &tools, &weights, &progress, &cancel).await
                })
                .await;
        }
        // Alcuni modelli chiedono un llama.cpp recente: se quello installato è più
        // vecchio si riscarica. Un tag non «bNNNN» si riscarica una volta sola.
        if let Some(v) = layout.version() {
            let tag = v["tag"].as_str().unwrap_or_default();
            let odd_but_checked = llamacpp::build_number(tag).is_none() && v["checked"] == true;
            if !tag.is_empty() && llamacpp::needs_newer_server(&entry, tag) && !odd_but_checked {
                let _ = std::fs::remove_file(layout.version_file());
            }
        }
        if layout.server_path().is_some() && layout.installed(&entry).is_some() {
            return Ok(());
        }
        let (client, sources, jobs) = (self.http.clone(), self.sources.clone(), self.jobs.clone());
        let (platform, arch) = (ctx.machine.platform.clone(), ctx.machine.arch.clone());
        let id = entry.id.clone();
        self.jobs
            .run(&id, move |cancel| async move {
                let server = {
                    let (client, sources, progress) =
                        (client.clone(), sources.clone(), progress.clone());
                    let layout = ctx.layout();
                    jobs.run("server", move |cancel| {
                        llamacpp::install_server(
                            client, layout, sources, platform, arch, progress, cancel,
                        )
                    })
                };
                cancel.guard(server).await??;
                llamacpp::install_model(client, ctx.layout(), sources, entry, progress, cancel)
                    .await
            })
            .await
    }

    pub async fn download(&self, request: &Value, progress: Progress) -> Value {
        let Some(entry) = catalog::find(request["id"].as_str().unwrap_or_default()) else {
            return json!({ "ok": false, "error": "Modello sconosciuto." });
        };
        if let Some(error) = self.unavailable(&entry) {
            return json!({ "ok": false, "error": error });
        }
        outcome(self.prepare(entry, progress).await.map(|()| {
            self.slot.poke();
            json!({ "ok": true })
        }))
    }

    pub async fn delete(&self, request: &Value) -> Value {
        let Some(entry) = catalog::find(request["id"].as_str().unwrap_or_default()) else {
            return json!({ "ok": false, "error": "Modello sconosciuto." });
        };
        outcome(self.delete_entry(&entry).await)
    }

    async fn delete_entry(&self, entry: &Entry) -> Result<Value, String> {
        if entry.is_fermion() {
            // Prima si annulla l'installazione e si toglie il manifesto, così niente lo riaccende.
            self.set_exposed(false)?;
            self.jobs.cancel(&entry.id).await;
            let _ = std::fs::remove_file(FermionPaths::new(&self.ctx.fermion_dir()).manifest);
        } else {
            self.jobs.cancel(&entry.id).await;
        }
        self.slot.stop(Some(&entry.id)).await;
        let dir = if entry.is_fermion() {
            self.ctx.fermion_dir()
        } else {
            self.ctx.layout().model(&entry.id)
        };
        let measured = dir.clone();
        let freed = blocking(move || dir_size(&measured)).await?;
        remove_dir(dir).await?;
        Ok(json!({ "ok": true, "freed": freed }))
    }

    pub async fn ensure(&self, request: &Value, owner: &str, progress: Progress) -> Value {
        let id = [&request["id"], &request["model"]]
            .into_iter()
            .find_map(|v| v.as_str().filter(|s| !s.is_empty()))
            .unwrap_or(MODEL_ID);
        let Some(entry) = catalog::find(id) else {
            return json!({ "ok": false, "error": "Modello non supportato." });
        };
        if let Some(error) = self.unavailable(&entry) {
            return json!({ "ok": false, "error": error });
        }
        let epoch = || lock(&self.epochs).get(owner).copied().unwrap_or(0);
        let asked = epoch();
        let hold = !matches!(request["lease"], Value::Null | Value::Bool(false));
        // In coda: due fasi che chiedono modelli diversi si alternano, mai insieme.
        let result = self
            .slot
            .ensure(
                entry.clone(),
                progress.clone(),
                hold.then(|| owner.to_string()),
                self.prepare(entry.clone(), progress),
                || epoch() != asked,
            )
            .await;
        outcome(result.and_then(|(info, lease)| {
            let mut reply = json!({
                "ok": true,
                "endpoint": info.endpoint,
                "id": entry.id,
                "apiName": entry.api_name.as_ref().unwrap_or(&entry.id),
                "lease": lease,
            });
            if entry.is_fermion() {
                reply["apiKey"] = fermion::load_api_key(&self.ctx.key_file())?.into();
            }
            Ok(reply)
        }))
    }

    pub fn release(&self, request: &Value) -> Value {
        let lease = &request["lease"];
        if let Some(lease) = lease
            .as_u64()
            .or_else(|| lease.as_str().and_then(|s| s.parse().ok()))
        {
            self.slot.release(lease);
        }
        json!({ "ok": true })
    }

    pub fn neutrino_status(&self) -> Value {
        let s = self.slot.state();
        let installed = self.ctx.neutrino_installed();
        let exposed = self.ctx.exposed.load(Ordering::SeqCst);
        let state = if s.id.as_deref() == Some(NEUTRINO_ID) {
            if s.ready {
                "acceso"
            } else {
                "avvio"
            }
        } else if exposed && installed && !s.gave_up {
            if s.id.is_some() {
                "pausa"
            } else {
                "avvio"
            }
        } else {
            "spento"
        };
        json!({
            "supported": self.ctx.fermion_error().is_empty(),
            "installed": installed,
            "exposed": exposed,
            "state": state,
            "error": s.error,
            "address": fermion::NEUTRINO_BASE_URL,
            "model": NEUTRINO_ID,
        })
    }

    pub fn neutrino_key(&self) -> Result<String, String> {
        fermion::load_api_key(&self.ctx.key_file())
    }

    pub fn neutrino_expose(&self, request: &Value) -> Result<Value, String> {
        self.set_exposed(request["on"] == true)?;
        self.slot.poke();
        Ok(self.neutrino_status())
    }

    pub async fn remove_all(&self) -> Value {
        let work = async {
            self.set_exposed(false)?;
            self.jobs.cancel_all().await;
            self.slot.stop(None).await;
            remove_dir(self.ctx.root()).await?;
            Ok(json!({ "ok": true }))
        };
        outcome(work.await)
    }
}
