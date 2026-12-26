//! Processi dei server: avvio, segnali, uscita vera, avanzi di una chiusura andata male.

use super::jobs::lock;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::sync::watch;

/// Ciò che il posto unico sa di un processo (nei test è finto).
#[derive(Clone)]
pub struct ProcHandle {
    exit: watch::Receiver<bool>,
    signal: Arc<dyn Fn(i32) + Send + Sync>,
    asked: Arc<std::sync::atomic::AtomicBool>,
}

impl ProcHandle {
    /// `exit` diventa `true` quando il processo è uscito davvero.
    pub fn new(exit: watch::Receiver<bool>, signal: impl Fn(i32) + Send + Sync + 'static) -> Self {
        ProcHandle {
            exit,
            signal: Arc::new(signal),
            asked: Arc::default(),
        }
    }

    pub fn alive(&self) -> bool {
        !*self.exit.borrow() && self.exit.has_changed().is_ok()
    }

    /// Vero se l'uscita l'abbiamo chiesta noi.
    pub fn killed(&self) -> bool {
        self.asked.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn signal(&self, signal: i32) {
        self.asked.store(true, std::sync::atomic::Ordering::SeqCst);
        if self.alive() {
            (self.signal)(signal);
        }
    }

    pub async fn wait(&self) {
        // Se chi aspetta il processo sparisce, lo si considera uscito.
        let _ = self.exit.clone().wait_for(|v| *v).await;
    }

    /// SIGTERM, attesa dell'uscita vera, e dopo `grace` SIGKILL.
    pub async fn stop(&self, grace: Duration) {
        if !self.alive() {
            return;
        }
        self.signal(libc::SIGTERM);
        if tokio::time::timeout(grace, self.wait()).await.is_err() {
            self.signal(libc::SIGKILL);
            let _ = tokio::time::timeout(grace, self.wait()).await;
        }
    }
}

/// Le ultime righe di stderr, per spiegare perché un server non è partito.
#[derive(Clone, Default)]
pub struct Tail(Arc<Mutex<Vec<String>>>);

/// Righe tenute: un arresto anomalo stampa decine di righe di traccia DOPO la causa.
const KEPT: usize = 200;

/// Le righe che dicono la causa; senza, le ultime quattro.
fn relevant(lines: &[String]) -> Vec<&str> {
    const SIGNS: [&str; 8] = [
        "cannot",
        "error",
        "assert",
        "failed",
        "abort",
        "unsupported",
        "memory",
        "exception",
    ];
    let cause: Vec<&str> = lines
        .iter()
        .map(String::as_str)
        .filter(|l| {
            let low = l.to_lowercase();
            SIGNS.iter().any(|s| low.contains(s)) && !low.contains(".dylib")
        })
        .collect();
    if cause.is_empty() {
        lines[lines.len().saturating_sub(4)..]
            .iter()
            .map(String::as_str)
            .collect()
    } else {
        cause[cause.len().saturating_sub(4)..].to_vec()
    }
}

impl Tail {
    fn push(&self, chunk: &str) {
        let mut lines = lock(&self.0);
        lines.extend(chunk.lines().filter(|l| !l.is_empty()).map(str::to_string));
        let extra = lines.len().saturating_sub(KEPT);
        lines.drain(..extra);
    }

    /// La causa in poche righe, con `secret` cancellato.
    pub fn summary(&self, secret: Option<&str>) -> String {
        let lines = lock(&self.0);
        // Nelle prove sul Mac di GitHub serve il registro intero.
        #[cfg(test)]
        if std::env::var("SC_FULL_LOG").is_ok_and(|v| v == "1") {
            println!("--- registro del motore\n{}\n---", lines.join("\n"));
        }
        let mut text = relevant(&lines).join(" | ");
        if let Some(s) = secret.filter(|s| !s.is_empty()) {
            text = text.replace(s, "***");
        }
        text.chars().take(500).collect()
    }
}

#[cfg(test)]
#[test]
fn la_causa_prima_della_traccia() {
    let tail = Tail::default();
    tail.push(
        "carico\nGGML_ASSERT(x) failed\n1 libllama.dylib 0x1 abort\n2 dyld 0x2\n3 a\n4 b\n5 c",
    );
    assert_eq!(tail.summary(None), "GGML_ASSERT(x) failed");
}

/// Avvia un server: stdin/stdout chiusi, stderr tenuto in coda.
pub fn spawn_server(
    bin: &Path,
    args: &[String],
    cwd: &Path,
    env: Vec<(OsString, OsString)>,
) -> Result<(ProcHandle, u32, Tail), String> {
    let mut child = tokio::process::Command::new(bin)
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("Avvio del motore non riuscito: {e}"))?;
    let pid = child
        .id()
        .and_then(|p| i32::try_from(p).ok())
        .filter(|p| *p > 1);
    let pid = pid.ok_or("Avvio del motore non riuscito.")?;
    let tail = Tail::default();
    if let Some(mut err) = child.stderr.take() {
        let tail = tail.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n @ 1..) = err.read(&mut buf).await {
                tail.push(&String::from_utf8_lossy(&buf[..n]));
            }
        });
    }
    let (tx, rx) = watch::channel(false);
    tokio::spawn(async move {
        let _ = child.wait().await;
        tx.send_replace(true);
    });
    let handle = ProcHandle::new(rx, move |sig| {
        // SAFETY: pid > 1 e figlio non ancora raccolto (vedi `ProcHandle::signal`).
        unsafe { libc::kill(pid, sig) };
    });
    Ok((handle, pid as u32, tail))
}

pub fn write_pid(file: &Path, pid: u32) {
    // Se non si riesce a scriverlo si perde solo la pulizia dopo un arresto anomalo.
    let _ = std::fs::write(file, pid.to_string());
}

/// Se l'app è stata chiusa male il nostro server può essere rimasto acceso:
/// lo si riconosce dal percorso dell'eseguibile e si spegne.
pub async fn kill_orphan(pid_file: PathBuf, needle: String) {
    let Ok(text) = tokio::fs::read_to_string(&pid_file).await else {
        return;
    };
    if let Some(pid) = text.trim().parse::<i32>().ok().filter(|p| *p > 1) {
        let out = tokio::process::Command::new("ps")
            .args(["-ww", "-p", &pid.to_string(), "-o", "command="])
            .output()
            .await;
        if out.is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains(&needle)) {
            // SAFETY: pid > 1, verificato contro il nostro eseguibile.
            unsafe { libc::kill(pid, libc::SIGKILL) };
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
    let _ = tokio::fs::remove_file(&pid_file).await;
}

/// Occupata se qualcuno risponde o se non si riesce ad ascoltare (su macOS servono entrambe le prove).
pub async fn port_in_use(port: u16) -> bool {
    let addr = ("127.0.0.1", port);
    tokio::net::TcpStream::connect(addr).await.is_ok()
        || tokio::net::TcpListener::bind(addr).await.is_err()
}

/// Vero se `GET /health` risponde bene entro due secondi.
pub async fn healthy(client: &reqwest::Client, port: u16) -> bool {
    let url = format!("http://127.0.0.1:{port}/health");
    let req = client.get(url).timeout(Duration::from_secs(2)).send().await;
    req.is_ok_and(|r| r.status().is_success())
}
