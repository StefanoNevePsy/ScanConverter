//! `--desktop-smoke`: la prova dall'inizio alla fine, dentro la webview vera.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::webview::{PageLoadEvent, PageLoadPayload};
use tauri::{AppHandle, Manager, WebviewWindow};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SCRIPT: &str = include_str!("smoke.js");
const DEADLINE: Duration = Duration::from_secs(120);
const BODY: &str = "scanconverter-smoke";
/// Identificatore del documento finto: lo script lo cancella a fine prova.
const DOCUMENT: &str = "smoke-migrazione";

pub fn requested() -> bool {
    std::env::args().any(|a| a == "--desktop-smoke")
        || std::env::var("SCANCONVERTER_DESKTOP_SMOKE").is_ok_and(|v| v == "1")
}

/// Un record nel formato di `src/lib/migration.js`.
fn frame(record: &Value, bins: &[&[u8]]) -> Vec<u8> {
    let json = record.to_string();
    let length = |n: usize| (n as u32).to_le_bytes();
    let mut out = length(json.len()).to_vec();
    out.extend_from_slice(json.as_bytes());
    out.extend(length(bins.len()));
    for bin in bins {
        out.extend(length(bin.len()));
        out.extend_from_slice(bin);
    }
    out
}

/// Una piccola cartella `migrazione`, come la scriverebbe l'app Electron.
fn write_fixture(data: &Path) -> std::io::Result<()> {
    let folder = data.join("migrazione");
    std::fs::create_dir_all(&folder)?;
    let summary = json!({
        "id": DOCUMENT, "fileName": "prova.pdf", "status": "done",
        "updatedAt": 1, "kind": "format", "done": 0, "total": 0,
    });
    let records = [
        ("figure", vec![frame(
            &json!({ "key": format!("{DOCUMENT}::a"), "bytes": { "$bin": 0, "t": "Uint8Array" } }),
            &[&[1, 2, 3, 250]],
        )]),
        ("page", vec![]),
        ("part", vec![frame(
            &json!({ "key": format!("{DOCUMENT}::0"), "id": DOCUMENT, "index": 0, "text": "città" }),
            &[],
        )]),
        ("block", vec![]),
        ("translation", vec![]),
        ("session", vec![frame(&json!({ "id": DOCUMENT, "fileName": "prova.pdf", "status": "done" }), &[])]),
        ("summary", vec![frame(&summary, &[])]),
    ];
    let mut stores = serde_json::Map::new();
    for (name, frames) in records {
        let mut files = Vec::new();
        if !frames.is_empty() {
            let bytes = frames.concat();
            let file = format!("{name}-000.bin");
            let hash: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
            std::fs::write(folder.join(&file), &bytes)?;
            files.push(json!({ "name": file, "size": bytes.len(), "sha256": hash }));
        }
        stores.insert(name.into(), json!({ "count": frames.len(), "files": files }));
    }
    let manifest = json!({
        "schema": 1,
        "createdAt": format!("smoke-{}", uuid::Uuid::new_v4()),
        "dbVersion": 5,
        "stores": stores,
        "localStorage": { "sc-smoke-migrazione": "ok" },
    });
    std::fs::write(folder.join("manifest.json"), manifest.to_string())
}

/// Cartella dati usa e getta, con la migrazione finta.
pub fn prepare_data() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("scanconverter-smoke-{}", std::process::id()));
    if let Err(error) = write_fixture(&dir) {
        eprintln!("Desktop native smoke test FAILED: cartella di prova: {error}");
        std::process::exit(1);
    }
    std::env::set_var(crate::paths::DATA_ROOT_ENV, &dir);
    dir
}

#[derive(Default)]
pub struct Smoke {
    enabled: bool,
    url: std::sync::Mutex<String>,
    started: AtomicBool,
}

impl Smoke {
    pub fn new(enabled: bool) -> Self {
        Self { enabled, ..Self::default() }
    }
}

/// Server HTTP minimo, senza intestazioni CORS: la pagina lo raggiunge solo
/// passando da Rust.
async fn serve() -> std::io::Result<u16> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buffer = [0u8; 4096];
                let _ = socket.read(&mut buffer).await;
                let answer = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{BODY}",
                    BODY.len()
                );
                let _ = socket.write_all(answer.as_bytes()).await;
            });
        }
    });
    Ok(port)
}

pub fn start(app: &AppHandle) {
    let port = tauri::async_runtime::block_on(serve()).unwrap_or(0);
    if let Ok(mut url) = app.state::<Smoke>().url.lock() {
        *url = format!("http://localhost:{port}/prova");
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(DEADLINE).await;
        finish(&app, false, "nessun esito entro il tempo limite");
    });
}

pub fn on_page_load(window: WebviewWindow, payload: PageLoadPayload<'_>) {
    let smoke = window.state::<Smoke>();
    if !matches!(payload.event(), PageLoadEvent::Finished) || smoke.started.swap(true, Ordering::SeqCst) {
        return;
    }
    let url = smoke.url.lock().map(|u| u.clone()).unwrap_or_default();
    let config = json!({ "url": url, "body": BODY, "document": DOCUMENT });
    if window.eval(format!("({SCRIPT})({config});")).is_err() {
        finish(window.app_handle(), false, "script non avviato");
    }
}

fn finish(app: &AppHandle, ok: bool, message: &str) {
    if ok {
        println!("Desktop native smoke test OK: {message}");
    } else {
        eprintln!("Desktop native smoke test FAILED: {message}");
    }
    app.exit(i32::from(!ok));
}

/// Esito dalla pagina; fuori dalla prova non fa nulla.
#[tauri::command]
pub async fn smoke_report(app: AppHandle, ok: bool, message: String) {
    if app.state::<Smoke>().enabled {
        finish(&app, ok, &message);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cornice_e_cartella_di_prova() {
        assert_eq!(frame(&json!(1), &[&[9]]), [1, 0, 0, 0, b'1', 1, 0, 0, 0, 1, 0, 0, 0, 9]);
        let dir = tempfile::tempdir().unwrap();
        write_fixture(dir.path()).unwrap();
        assert!(dir.path().join("migrazione/session-000.bin").is_file());
    }
}
