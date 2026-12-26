//! Funzioni di sistema: capacità, esito del setup, cartelle, script di
//! installazione e modello Apple.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_dialog::DialogExt;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

pub use crate::paths::data_root;

const APPLE_MAX_OUTPUT: u64 = 16 * 1024 * 1024;

// --- Esito dell'installazione locale ----------------------------------------

/// `String(x || '')` di JavaScript per i valori che ci interessano.
fn text(value: &Value, key: &str) -> String {
    match value.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) if n.as_f64() != Some(0.0) => n.to_string(),
        Some(Value::Bool(true)) => "true".into(),
        _ => String::new(),
    }
}

/// Legge `local-setup.json`, scritto dagli script in tools/setup.
pub fn read_local_setup_in(root: &Path) -> Value {
    let mut candidates = vec![root.join("local-setup.json")];
    if let Some(parent) = root.parent() {
        candidates.push(parent.join("ScanConverter").join("local-setup.json"));
    }
    for candidate in candidates {
        let Ok(raw) = std::fs::read_to_string(&candidate) else { continue };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else { continue };
        if parsed.get("schemaVersion").and_then(Value::as_f64) != Some(1.0) {
            continue;
        }
        let install_root = text(&parsed, "root");
        // Un disco esterno scollegato è il caso normale, non un errore.
        let available = !install_root.is_empty() && Path::new(&install_root).exists();
        return json!({
            "found": true,
            "path": candidate.to_string_lossy(),
            "root": install_root,
            "model": text(&parsed, "model"),
            "translationModel": text(&parsed, "translationModel"),
            "components": text(&parsed, "components"),
            "localEndpoint": text(&parsed, "localEndpoint"),
            "localOcrEndpoint": text(&parsed, "localOcrEndpoint"),
            "typstPath": text(&parsed, "typstPath"),
            "rootAvailable": available,
        });
    }
    json!({ "found": false })
}

/// Radice ricordata (`paddle-root.json`) o, in mancanza, quella del setup.
pub fn known_root_in(data: &Path) -> Option<PathBuf> {
    let saved = std::fs::read_to_string(data.join("paddle-root.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .map(|v| text(&v, "root"))
        .filter(|r| !r.is_empty());
    saved
        .or_else(|| Some(text(&read_local_setup_in(data), "root")).filter(|r| !r.is_empty()))
        .map(PathBuf::from)
}

/// Equivalente di `knownPaddleRoot` di Electron.
pub fn known_root<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    known_root_in(&data_root(app))
}

// --- Comandi ----------------------------------------------------------------

#[tauri::command]
pub async fn capabilities(app: AppHandle) -> Value {
    json!({
        "desktop": true,
        "nativeTypst": crate::typst::binary_path(&app).is_some(),
        "nativeTypstVersion": crate::typst::VERSION,
    })
}

#[tauri::command]
pub async fn local_setup(app: AppHandle) -> Value {
    read_local_setup_in(&data_root(&app))
}

/// Selettore di sistema: sbagliare cartella costa un download da gigabyte.
#[tauri::command]
pub async fn choose_folder(app: AppHandle) -> Value {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Dove installare gli accessori locali")
        .set_can_create_directories(true);
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    dialog.pick_folder(move |picked| {
        let _ = tx.send(picked);
    });
    match rx.await.ok().flatten().and_then(|p| p.into_path().ok()) {
        Some(path) => json!({ "cancelled": false, "path": path.to_string_lossy() }),
        None => json!({ "cancelled": true }),
    }
}

// --- Script di installazione ------------------------------------------------

fn setup_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    let bundled = app.path().resource_dir().map(|d| d.join("tools").join("setup"));
    match bundled {
        Ok(dir) if dir.is_dir() => dir,
        _ => Path::new(env!("CARGO_MANIFEST_DIR")).join("../tools/setup"),
    }
}

/// Quanti byte si possono emettere lasciando indietro un carattere a metà.
fn utf8_cut(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(error) if error.error_len().is_none() => error.valid_up_to(),
        Err(_) => bytes.len(),
    }
}

/// Inoltra un flusso alla finestra, senza spezzare i caratteri UTF-8.
async fn forward<R: Runtime>(app: AppHandle<R>, mut pipe: impl AsyncRead + Unpin) {
    let mut buffer = [0u8; 8192];
    let mut pending: Vec<u8> = Vec::new();
    let send = |bytes: &[u8]| {
        if !bytes.is_empty() {
            let _ = app.emit("setup-log", String::from_utf8_lossy(bytes).into_owned());
        }
    };
    loop {
        let n = match pipe.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        pending.extend_from_slice(&buffer[..n]);
        let cut = utf8_cut(&pending);
        send(&pending[..cut]);
        pending.drain(..cut);
    }
    send(&pending);
}

fn setup_args(script: &Path, root: &str, components: &[String], skip_model: bool) -> Vec<String> {
    let mut args = vec![
        script.to_string_lossy().into_owned(),
        "--root".into(),
        root.into(),
        "--components".into(),
        components.join(","),
    ];
    if skip_model {
        args.push("--skip-model".into());
    }
    args
}

async fn run_setup(app: &AppHandle, root: &str, components: &[String], skip_model: bool) -> Value {
    let dir = setup_dir(app);
    let script = dir.join("install-scanconverter.sh");
    let spawned = Command::new("/bin/sh")
        .args(setup_args(&script, root, components, skip_model))
        .current_dir(&dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => return json!({ "ok": false, "error": error.to_string() }),
    };
    let out = child.stdout.take().map(|p| tokio::spawn(forward(app.clone(), p)));
    let err = child.stderr.take().map(|p| tokio::spawn(forward(app.clone(), p)));
    let status = child.wait().await;
    for task in [out, err].into_iter().flatten() {
        let _ = task.await;
    }
    match status {
        Ok(status) if status.success() => json!({ "ok": true }),
        Ok(status) => {
            let code = status.code().map_or_else(|| "null".to_string(), |c| c.to_string());
            json!({ "ok": false, "error": format!("Lo script è terminato con codice {code}.") })
        }
        Err(error) => json!({ "ok": false, "error": error.to_string() }),
    }
}

/// Cartella di installazione: deve essere un percorso completo.
fn requested_root(request: &Value) -> Option<String> {
    let root = text(request, "root").trim().to_string();
    (!root.is_empty() && Path::new(&root).is_absolute()).then_some(root)
}

fn bad_root() -> Value {
    json!({ "ok": false, "error": "Scegli una cartella con percorso completo." })
}

fn allowed_components(request: &Value) -> Vec<String> {
    const ALLOWED: [&str; 4] = ["ollama", "typst", "sidecar", "paddle"];
    let list = request.get("components").and_then(Value::as_array);
    list.into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|c| ALLOWED.contains(c))
        .map(str::to_string)
        .collect()
}

#[tauri::command]
pub async fn setup_run(app: AppHandle, request: Value) -> Value {
    let Some(root) = requested_root(&request) else { return bad_root() };
    let components = allowed_components(&request);
    if components.is_empty() {
        return json!({ "ok": false, "error": "Scegli almeno un componente." });
    }
    run_setup(&app, &root, &components, false).await
}

/// Installa soltanto il programma Ollama: i modelli si scaricano poi.
#[tauri::command]
pub async fn ollama_install(app: AppHandle, request: Value) -> Value {
    let Some(root) = requested_root(&request) else { return bad_root() };
    run_setup(&app, &root, &["ollama".to_string()], true).await
}

// --- Modello Apple ----------------------------------------------------------

/// Legge al più `max` byte; `None` se il flusso è più lungo.
async fn read_capped(pipe: Option<impl AsyncRead + Unpin>, max: u64) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    if let Some(pipe) = pipe {
        let _ = pipe.take(max + 1).read_to_end(&mut out).await;
    }
    (out.len() as u64 <= max).then_some(out)
}

fn apple_failure(detail: &str) -> Value {
    let detail: String = detail.chars().take(400).collect();
    json!({ "ok": false, "error": format!("Il modello Apple ha dato errore: {detail}") })
}

/// Foundation Models col comando `fm` di macOS 27: il testo è un argomento,
/// niente shell (e niente nei registri).
#[tauri::command]
pub async fn apple_respond(request: Value) -> Value {
    if !cfg!(target_os = "macos") {
        return json!({ "ok": false, "error": "Il modello Apple esiste solo su Mac." });
    }
    let mut args = vec!["respond".to_string()];
    if text(&request, "model") == "pcc" {
        args.extend(["--model".into(), "pcc".into()]);
    }
    args.push(text(&request, "prompt"));
    let path = std::env::var("PATH").unwrap_or_default();
    let spawned = Command::new("fm")
        .args(args)
        .env("PATH", format!("/usr/bin:/usr/local/bin:{path}"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return json!({ "ok": false, "error": "Comando «fm» non trovato: serve macOS 27 con Apple Intelligence attiva." });
        }
        Err(error) => return apple_failure(&error.to_string()),
    };
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    let run = async {
        tokio::join!(
            read_capped(stdout, APPLE_MAX_OUTPUT),
            read_capped(stderr, APPLE_MAX_OUTPUT),
            child.wait()
        )
    };
    match tokio::time::timeout(Duration::from_secs(180), run).await {
        Ok((Some(out), _, Ok(status))) if status.success() => {
            json!({ "ok": true, "text": String::from_utf8_lossy(&out) })
        }
        Ok((None, _, _)) => apple_failure("stdout maxBuffer length exceeded"),
        Ok((_, err, _)) => {
            let message = String::from_utf8_lossy(&err.unwrap_or_default()).into_owned();
            apple_failure(if message.is_empty() { "Command failed: fm" } else { &message })
        }
        Err(_) => apple_failure("Command failed: fm (tempo scaduto)"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_letto_e_radice_nota() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("scanconverter");
        std::fs::create_dir_all(&data).unwrap();
        assert_eq!(read_local_setup_in(&data), json!({ "found": false }));
        assert_eq!(known_root_in(&data), None);
        let setup = json!({ "schemaVersion": 1, "root": dir.path(), "model": "m" });
        std::fs::write(data.join("local-setup.json"), setup.to_string()).unwrap();
        let read = read_local_setup_in(&data);
        assert_eq!(read["found"], true);
        assert_eq!(read["rootAvailable"], true);
        assert_eq!(read["typstPath"], "");
        assert_eq!(known_root_in(&data).unwrap(), dir.path());
        std::fs::write(data.join("paddle-root.json"), r#"{"root":"/altrove"}"#).unwrap();
        assert_eq!(known_root_in(&data).unwrap(), PathBuf::from("/altrove"));
    }

    #[test]
    fn componenti_filtrati_e_argomenti() {
        let request = json!({ "components": ["ollama", "rm -rf", "typst"] });
        assert_eq!(allowed_components(&request), ["ollama", "typst"]);
        assert_eq!(requested_root(&json!({ "root": "relativa" })), None);
        let args = setup_args(Path::new("/s.sh"), "/r", &["ollama".into()], true);
        assert_eq!(args, ["/s.sh", "--root", "/r", "--components", "ollama", "--skip-model"]);
    }

    #[test]
    fn utf8_non_spezzato() {
        let bytes = "città".as_bytes();
        assert_eq!(utf8_cut(&bytes[..bytes.len() - 1]), 4);
        assert_eq!(utf8_cut(bytes), bytes.len());
    }
}
