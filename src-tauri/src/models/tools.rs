//! Download e comandi veri per l'installazione di Neutrino (nei test sono finti).

use super::download::{download, Expect};
use super::fermion::Tools;
use super::jobs::Cancel;
use futures_util::future::{BoxFuture, FutureExt};
use std::ffi::OsString;
use std::path::Path;

/// Download e comandi veri per l'installazione di Neutrino.
pub struct RealTools(pub reqwest::Client);

impl Tools for RealTools {
    fn download<'a>(
        &'a self,
        url: &'a str,
        dest: &'a Path,
        expect: Expect<'a>,
        cancel: &'a Cancel,
        on_bytes: &'a mut (dyn FnMut(u64, u64) + Send),
    ) -> BoxFuture<'a, Result<(), String>> {
        download(&self.0, url, dest, expect, cancel, on_bytes).boxed()
    }

    fn run<'a>(
        &'a self,
        cmd: &'a Path,
        args: Vec<OsString>,
        env: Option<&'a [(OsString, OsString)]>,
        cwd: Option<&'a Path>,
        cancel: &'a Cancel,
    ) -> BoxFuture<'a, Result<(), String>> {
        async move {
            let mut command = tokio::process::Command::new(cmd);
            // Gruppo proprio: annullando si spengono anche i processi che ha avviato.
            command.args(args).kill_on_drop(true).process_group(0);
            command.stdin(std::process::Stdio::null());
            command.stdout(std::process::Stdio::piped());
            command.stderr(std::process::Stdio::piped());
            if let Some(env) = env {
                command.env_clear().envs(env.iter().cloned());
            }
            if let Some(cwd) = cwd {
                command.current_dir(cwd);
            }
            let child = command.spawn().map_err(|e| e.to_string())?;
            let group = child
                .id()
                .and_then(|p| i32::try_from(p).ok())
                .filter(|p| *p > 1);
            let out = cancel.guard(child.wait_with_output()).await;
            if let (Err(_), Some(group)) = (&out, group) {
                // SAFETY: il gruppo è quello creato qui sopra.
                unsafe { libc::killpg(group, libc::SIGKILL) };
            }
            let out = out?.map_err(|e| e.to_string())?;
            if out.status.success() {
                return Ok(());
            }
            let err = String::from_utf8_lossy(&out.stderr);
            let chars: Vec<char> = err.trim().chars().collect();
            let tail: String = chars[chars.len().saturating_sub(600)..].iter().collect();
            Err(if tail.is_empty() {
                format!("Comando non riuscito ({}).", out.status)
            } else {
                tail
            })
        }
        .boxed()
    }
}
