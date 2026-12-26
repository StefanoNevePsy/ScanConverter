//! Esecuzione di Typst: compilazione singola e `typst watch` incrementale.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch};

use super::diag;
use super::safety::MAX_DIAGNOSTIC_BYTES;

const WATCH_TIMEOUT: Duration = Duration::from_secs(5 * 60);
pub const CLOSING: &str = "L’applicazione si sta chiudendo.";

/// Segnale di chiusura dell'app: interrompe le attese in corso.
pub type Stop = watch::Receiver<bool>;

async fn stopped(stop: &mut Stop) {
    if stop.wait_for(|s| *s).await.is_err() {
        std::future::pending::<()>().await;
    }
}

fn command(executable: &Path, cwd: &Path) -> Command {
    let mut command = Command::new(executable);
    command
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

pub struct Output {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
}

async fn read_capped(pipe: Option<impl AsyncRead + Unpin>) -> Vec<u8> {
    let mut kept = Vec::new();
    let Some(mut pipe) = pipe else { return kept };
    let mut buffer = [0u8; 8192];
    // Si legge tutto (il figlio non deve bloccarsi), si conserva l'inizio.
    while let Ok(n) = pipe.read(&mut buffer).await {
        if n == 0 {
            break;
        }
        let room = MAX_DIAGNOSTIC_BYTES - kept.len();
        kept.extend_from_slice(&buffer[..n.min(room)]);
    }
    kept
}

pub async fn run(executable: &Path, args: &[String], cwd: &Path, mut stop: Stop) -> std::io::Result<Output> {
    let mut child = command(executable, cwd).args(args).spawn()?;
    let (out, err) = (child.stdout.take(), child.stderr.take());
    let work = async { tokio::join!(read_capped(out), read_capped(err), child.wait()) };
    let (out, err, status) = tokio::select! {
        done = work => done,
        () = stopped(&mut stop) => return Err(std::io::Error::other(CLOSING)),
    };
    Ok(Output {
        success: status?.success(),
        stdout: String::from_utf8_lossy(&out).into_owned(),
        stderr: String::from_utf8_lossy(&err).into_owned(),
    })
}

#[derive(Clone)]
pub enum Watched {
    Ok { diagnostics: Vec<String>, size: u64 },
    /// Errore del documento: si riporta così com'è.
    Failed { diagnostics: Vec<String>, error: String },
    /// Il watcher non è utilizzabile: si ripiega su `typst compile`.
    Unavailable,
}

/// `typst watch` vivo sul documento attivo: conserva parser, layout e
/// memoizzazione fra due salvataggi.
pub struct Watcher {
    child: Child,
    chunks: mpsc::UnboundedReceiver<(bool, Vec<u8>)>,
    main_path: PathBuf,
    pub output_path: PathBuf,
    last_source: String,
    last: Option<Watched>,
}

fn pump(pipe: impl AsyncRead + Unpin + Send + 'static, is_err: bool, tx: mpsc::UnboundedSender<(bool, Vec<u8>)>) {
    tokio::spawn(async move {
        let mut pipe = pipe;
        let mut buffer = [0u8; 8192];
        while let Ok(n) = pipe.read(&mut buffer).await {
            if n == 0 || tx.send((is_err, buffer[..n].to_vec())).is_err() {
                break;
            }
        }
    });
}

fn keep_tail(buffer: &mut Vec<u8>, chunk: &[u8]) {
    buffer.extend_from_slice(chunk);
    if buffer.len() > MAX_DIAGNOSTIC_BYTES {
        buffer.drain(..buffer.len() - MAX_DIAGNOSTIC_BYTES);
    }
}

/// `Some(true)` riuscita, `Some(false)` fallita, `None` ancora in corso.
fn verdict(text: &str) -> Option<bool> {
    let lower = diag::strip_terminal_control(text).to_lowercase();
    if lower.contains("compiled successfully in") || lower.contains("compiled with warnings in") {
        Some(true)
    } else if lower.contains("compiled with errors") {
        Some(false)
    } else {
        None
    }
}

impl Watcher {
    pub async fn start(
        executable: &Path,
        args: &[String],
        cwd: &Path,
        main_path: PathBuf,
        output_path: PathBuf,
        source: &str,
        stop: Stop,
    ) -> Option<(Self, Watched)> {
        tokio::fs::write(&main_path, source).await.ok()?;
        let mut child = command(executable, cwd)
            .arg("watch")
            .args(args)
            .arg(&main_path)
            .arg(&output_path)
            .spawn()
            .ok()?;
        let (tx, chunks) = mpsc::unbounded_channel();
        pump(child.stdout.take()?, false, tx.clone());
        pump(child.stderr.take()?, true, tx);
        let mut watcher = Self {
            child,
            chunks,
            main_path,
            output_path,
            last_source: source.to_string(),
            last: None,
        };
        let result = watcher.wait(stop).await;
        Some((watcher, result))
    }

    pub fn closed(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(None))
    }

    pub async fn update(&mut self, source: &str, stop: Stop) -> Watched {
        if self.closed() {
            return Watched::Unavailable;
        }
        if source == self.last_source {
            match &self.last {
                Some(Watched::Ok { diagnostics, .. }) => {
                    return match tokio::fs::metadata(&self.output_path).await {
                        Ok(meta) => Watched::Ok { diagnostics: diagnostics.clone(), size: meta.len() },
                        Err(_) => Watched::Unavailable,
                    };
                }
                Some(other) => return other.clone(),
                None => {}
            }
        }
        // Messaggi rimasti dal giro precedente: non riguardano questa richiesta.
        while self.chunks.try_recv().is_ok() {}
        self.last_source = source.to_string();
        if tokio::fs::write(&self.main_path, source).await.is_err() {
            return Watched::Unavailable;
        }
        self.wait(stop).await
    }

    async fn wait(&mut self, mut stop: Stop) -> Watched {
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let deadline = tokio::time::sleep(WATCH_TIMEOUT);
        tokio::pin!(deadline);
        let ok = loop {
            tokio::select! {
                chunk = self.chunks.recv() => {
                    let Some((is_err, bytes)) = chunk else { return Watched::Unavailable };
                    keep_tail(if is_err { &mut err } else { &mut out }, &bytes);
                    let text = format!("{}\n{}", String::from_utf8_lossy(&out), String::from_utf8_lossy(&err));
                    if let Some(ok) = verdict(&text) {
                        break ok;
                    }
                }
                () = &mut deadline => return Watched::Unavailable,
                () = stopped(&mut stop) => return Watched::Unavailable,
            }
        };
        // stdout e stderr sono distinti: un piccolo rinvio lascia arrivare
        // l'ultima diagnostica.
        tokio::time::sleep(Duration::from_millis(25)).await;
        while let Ok((is_err, bytes)) = self.chunks.try_recv() {
            if is_err {
                keep_tail(&mut err, &bytes);
            }
        }
        let clean = diag::strip_terminal_control(&String::from_utf8_lossy(&err));
        let diagnostics = diag::short_diagnostics(&clean);
        let result = if ok {
            match tokio::fs::metadata(&self.output_path).await {
                Ok(meta) if meta.is_file() && meta.len() > 0 => Watched::Ok { diagnostics, size: meta.len() },
                _ => Watched::Unavailable,
            }
        } else {
            let error = diag::main_error(&diagnostics)
                .cloned()
                .unwrap_or_else(|| "Errore di compilazione Typst.".into());
            Watched::Failed { diagnostics, error }
        };
        self.last = Some(result.clone());
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn riconosce_la_fine_di_una_compilazione() {
        assert_eq!(verdict("\x1b[32m[12:00] compiled successfully in 1ms\x1b[0m"), Some(true));
        assert_eq!(verdict("compiled with warnings in 2s"), Some(true));
        assert_eq!(verdict("[x] compiled with errors"), Some(false));
        assert_eq!(verdict("watching main.typ"), None);
    }
}
