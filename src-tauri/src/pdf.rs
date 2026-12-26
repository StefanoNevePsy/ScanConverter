//! PDF compilati: registro per identificatore, protocollo con richieste Range,
//! salvataggio e rilascio.

use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::http::{Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::errors::Fail;

/// Lo schema contiene di proposito «http:»: pdf.js riconosce così un indirizzo
/// leggibile con `fetch` e chiede il file a blocchi (Range) invece che intero.
pub const SCHEME: &str = "scpdf-http";

const RELEASE_DELAY: Duration = Duration::from_secs(30);
const GONE: &str = "Il PDF compilato non è più disponibile.";

#[derive(Clone)]
struct Artifact {
    path: PathBuf,
    persistent: bool,
    releasing: bool,
}

#[derive(Default)]
pub struct Store(Mutex<HashMap<String, Artifact>>);

fn url_for(id: &str) -> String {
    if cfg!(windows) {
        format!("http://{SCHEME}.localhost/{id}")
    } else {
        format!("{SCHEME}://localhost/{id}")
    }
}

impl Store {
    fn with<T>(&self, f: impl FnOnce(&mut HashMap<String, Artifact>) -> T) -> T {
        f(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }

    pub fn register(&self, path: PathBuf, size: u64, persistent: bool) -> Value {
        let id = uuid::Uuid::new_v4().to_string();
        let artifact = Artifact { path, persistent, releasing: false };
        self.with(|map| map.insert(id.clone(), artifact));
        json!({ "kind": "desktop-pdf", "id": id, "size": size, "url": url_for(&id) })
    }

    fn path(&self, id: &str) -> Option<PathBuf> {
        self.with(|map| map.get(id).map(|a| a.path.clone()))
    }

    fn remove(&self, id: &str) -> Option<Artifact> {
        self.with(|map| map.remove(id))
    }

    /// `Some(true)` solo la prima volta, `None` se l'artefatto non esiste.
    fn begin_release(&self, id: &str) -> Option<bool> {
        self.with(|map| map.get_mut(id).map(|a| !std::mem::replace(&mut a.releasing, true)))
    }

    pub fn clear(&self) {
        self.with(HashMap::clear);
    }
}

#[derive(Debug, PartialEq)]
pub enum Range {
    /// Nessun intervallo (o intestazione non riconosciuta): tutto il file.
    Full,
    Invalid,
    Part(u64, u64),
}

pub fn parse_byte_range(value: &str, size: u64) -> Range {
    let prefixed = value.get(..6).is_some_and(|p| p.eq_ignore_ascii_case("bytes="));
    let Some((from, to)) = value.get(6..).filter(|_| prefixed).and_then(|s| s.split_once('-')) else {
        return Range::Full;
    };
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if !digits(from) || !digits(to) || (from.is_empty() && to.is_empty()) {
        return Range::Full;
    }
    let number = |s: &str| s.parse::<u64>().ok();
    let (start, end) = if from.is_empty() {
        let suffix = number(to).unwrap_or(u64::MAX).min(size);
        (size - suffix, size.checked_sub(1))
    } else {
        let Some(start) = number(from) else { return Range::Invalid };
        let end = if to.is_empty() { size.checked_sub(1) } else { number(to) };
        (start, end)
    };
    match end {
        Some(end) if start <= end && start < size => Range::Part(start, end.min(size - 1)),
        _ => Range::Invalid,
    }
}

/// Solo le pagine dell'app possono leggere i PDF.
fn allowed_origin(origin: Option<&str>) -> Option<&str> {
    let origin = origin?;
    let known = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];
    (known.contains(&origin) || (cfg!(debug_assertions) && origin == "http://localhost:5173")).then_some(origin)
}

fn respond(status: StatusCode, origin: Option<&str>, headers: &[(&str, String)], body: Vec<u8>) -> Response<Vec<u8>> {
    let mut builder = Response::builder()
        .status(status)
        .header("cache-control", "no-store")
        .header(
            "access-control-expose-headers",
            "Accept-Ranges, Content-Range, Content-Length, Content-Type",
        );
    if let Some(origin) = origin {
        builder = builder.header("access-control-allow-origin", origin).header("vary", "Origin");
    }
    for (name, value) in headers {
        builder = builder.header(*name, value);
    }
    builder.body(body).unwrap_or_default()
}

async fn read_slice(path: &Path, start: u64, length: u64) -> std::io::Result<Vec<u8>> {
    let mut file = tokio::fs::File::open(path).await?;
    file.seek(SeekFrom::Start(start)).await?;
    let mut body = vec![0; usize::try_from(length).map_err(std::io::Error::other)?];
    file.read_exact(&mut body).await?;
    Ok(body)
}

async fn serve(store: &Store, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok());
    let origin = allowed_origin(header("origin"));
    if request.method() == Method::OPTIONS {
        let headers = [
            ("access-control-allow-methods", "GET, HEAD, OPTIONS".to_string()),
            ("access-control-allow-headers", "Range".to_string()),
        ];
        return respond(StatusCode::NO_CONTENT, origin, &headers, Vec::new());
    }
    let gone = || respond(StatusCode::NOT_FOUND, origin, &[], "PDF non disponibile".into());
    // Solo l'identificatore: nessun percorso arriva dall'interfaccia.
    let id = request.uri().path().trim_start_matches('/');
    let Some(path) = store.path(id) else { return gone() };
    let Ok(meta) = tokio::fs::metadata(&path).await else {
        store.remove(id);
        return gone();
    };
    let size = meta.len();
    let range = header("range").map_or(Range::Full, |v| parse_byte_range(v, size));
    let (status, start, length) = match range {
        Range::Invalid => {
            let headers = [("content-range", format!("bytes */{size}"))];
            return respond(StatusCode::RANGE_NOT_SATISFIABLE, origin, &headers, Vec::new());
        }
        Range::Full => (StatusCode::OK, 0, size),
        Range::Part(start, end) => (StatusCode::PARTIAL_CONTENT, start, end - start + 1),
    };
    let mut headers = vec![
        ("accept-ranges", "bytes".to_string()),
        ("content-length", length.to_string()),
        ("content-type", "application/pdf".to_string()),
    ];
    if status == StatusCode::PARTIAL_CONTENT {
        headers.push(("content-range", format!("bytes {start}-{}/{size}", start + length - 1)));
    }
    let body = if request.method() == Method::HEAD {
        Vec::new()
    } else {
        match read_slice(&path, start, length).await {
            Ok(body) => body,
            Err(_) => return gone(),
        }
    };
    respond(status, origin, &headers, body)
}

pub fn register_protocol(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.register_asynchronous_uri_scheme_protocol(SCHEME, |context, request, responder| {
        let app = context.app_handle().clone();
        tauri::async_runtime::spawn(async move {
            responder.respond(serve(&app.state::<Store>(), &request).await);
        });
    })
}

pub fn pdf_file_name(value: &str) -> String {
    let value = if value.is_empty() { "documento.pdf" } else { value };
    let base = value.trim_end_matches('/').rsplit('/').next().unwrap_or_default();
    let cleaned: String = base
        .chars()
        .map(|c| if "<>:\"/\\|?*".contains(c) || (c as u32) < 32 { '_' } else { c })
        .collect();
    let name = cleaned.trim();
    let name = if name.is_empty() { "documento.pdf" } else { name };
    if name.to_lowercase().ends_with(".pdf") {
        name.to_string()
    } else {
        format!("{name}.pdf")
    }
}

fn requested_id(request: &Value) -> &str {
    request.get("id").and_then(Value::as_str).unwrap_or_default()
}

#[tauri::command]
pub async fn pdf_save(app: AppHandle, store: State<'_, Store>, request: Value) -> Result<Value, Fail> {
    let source = store.path(requested_id(&request)).ok_or_else(|| Fail::new(GONE))?;
    let name = pdf_file_name(request.get("fileName").and_then(Value::as_str).unwrap_or_default());
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Salva PDF")
        .set_file_name(name)
        .add_filter("Documento PDF", &["pdf"]);
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    dialog.save_file(move |picked| {
        let _ = tx.send(picked);
    });
    let Some(target) = rx.await?.and_then(|p| p.into_path().ok()) else {
        return Ok(json!({ "cancelled": true }));
    };
    tokio::fs::copy(&source, &target).await?;
    Ok(json!({ "cancelled": false }))
}

/// Rilascio ritardato: l'anteprima può ancora leggere l'ultimo blocco.
#[tauri::command]
pub async fn pdf_release(app: AppHandle, store: State<'_, Store>, request: Value) -> Result<Value, Fail> {
    let id = requested_id(&request).to_string();
    let Some(first) = store.begin_release(&id) else { return Ok(json!({ "released": false })) };
    if first {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(RELEASE_DELAY).await;
            let store = app.state::<Store>();
            if let Some(artifact) = store.remove(&id) {
                // Un percorso può essere condiviso (watcher): si cancella solo
                // se nessun altro artefatto lo usa ancora.
                let shared = store.with(|map| map.values().any(|a| a.path == artifact.path));
                if !artifact.persistent && !shared {
                    let _ = tokio::fs::remove_file(&artifact.path).await;
                }
            }
        });
    }
    Ok(json!({ "released": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intervalli() {
        assert_eq!(parse_byte_range("bytes=0-7", 100), Range::Part(0, 7));
        assert_eq!(parse_byte_range("BYTES=90-", 100), Range::Part(90, 99));
        assert_eq!(parse_byte_range("bytes=-10", 100), Range::Part(90, 99));
        assert_eq!(parse_byte_range("bytes=-500", 100), Range::Part(0, 99));
        assert_eq!(parse_byte_range("bytes=5-500", 100), Range::Part(5, 99));
        for invalid in ["bytes=100-", "bytes=8-2", "bytes=-0", "bytes=99999999999999999999999-"] {
            assert_eq!(parse_byte_range(invalid, 100), Range::Invalid, "{invalid}");
        }
        assert_eq!(parse_byte_range("bytes=0-", 0), Range::Invalid);
        for full in ["", "bytes=-", "bytes=0-1,3-4", "items=0-1", "bytes=a-"] {
            assert_eq!(parse_byte_range(full, 100), Range::Full, "{full}");
        }
    }

    #[test]
    fn nomi_dei_file() {
        assert_eq!(pdf_file_name(""), "documento.pdf");
        assert_eq!(pdf_file_name("../../a:b?"), "a_b_.pdf");
        assert_eq!(pdf_file_name("Tesi.PDF"), "Tesi.PDF");
    }

    #[tokio::test]
    async fn protocollo_range_head_e_cors() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.pdf");
        std::fs::write(&path, b"%PDF-1.7 ciao").unwrap();
        let store = Store::default();
        let artifact = store.register(path, 13, false);
        let url = artifact["url"].as_str().unwrap();
        assert!(url.contains("http:"), "pdf.js deve vederlo come indirizzo leggibile");
        let request = |method: Method, range: &str| {
            Request::builder()
                .method(method)
                .uri(url)
                .header("origin", "tauri://localhost")
                .header("range", range)
                .body(Vec::new())
                .unwrap()
        };
        let part = serve(&store, &request(Method::GET, "bytes=0-4")).await;
        assert_eq!(part.status(), 206);
        assert_eq!(part.body(), b"%PDF-");
        assert_eq!(part.headers()["content-range"], "bytes 0-4/13");
        assert_eq!(part.headers()["access-control-allow-origin"], "tauri://localhost");
        let head = serve(&store, &request(Method::HEAD, "nulla")).await;
        assert_eq!((head.status().as_u16(), head.body().len()), (200, 0));
        assert_eq!(head.headers()["content-length"], "13");
        assert_eq!(serve(&store, &request(Method::GET, "bytes=50-")).await.status(), 416);
        assert_eq!(store.begin_release(artifact["id"].as_str().unwrap()), Some(true));
        assert_eq!(store.begin_release(artifact["id"].as_str().unwrap()), Some(false));
        store.clear();
        assert_eq!(serve(&store, &request(Method::GET, "")).await.status(), 404);
        assert!(allowed_origin(Some("https://example.com")).is_none());
    }
}
