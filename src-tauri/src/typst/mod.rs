//! Typst nativo: stato condiviso, coda seriale e comandi.

mod cache;
mod diag;
mod figures;
mod process;
mod runner;
mod safety;
#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, Runtime, State};
use tokio::sync::{watch, Mutex};

use crate::errors::Fail;
use runner::{Config, Figure, Prepare, Runner};

pub const VERSION: &str = "0.15.1";
const BINARY_ENV: &str = "SCANCONVERTER_TYPST_PATH";

fn target() -> String {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    format!("{platform}-{arch}")
}

fn executable_name() -> &'static str {
    if cfg!(windows) {
        "typst.exe"
    } else {
        "typst"
    }
}

/// Il binario scaricato nel repository (sviluppo e test).
pub fn development_binary() -> Option<PathBuf> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../native/typst")
        .join(target())
        .join(executable_name());
    path.is_file().then_some(path)
}

pub fn binary_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    let forced = std::env::var_os(BINARY_ENV).filter(|v| !v.is_empty()).map(PathBuf::from);
    let bundled = app
        .path()
        .resource_dir()
        .ok()
        .map(|d| d.join("typst").join(target()).join(executable_name()));
    let found = forced
        .into_iter()
        .chain(bundled)
        .find(|p| p.is_file())
        .or_else(development_binary)?;
    keep_executable(&found);
    Some(found)
}

/// La copia fra le risorse può perdere il bit di esecuzione.
fn keep_executable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(path) {
            if meta.permissions().mode() & 0o111 == 0 {
                let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755));
            }
        }
    }
}

/// Il motore: una richiesta alla volta (il mutex di Tokio serve in ordine).
pub struct Engine {
    queue: Mutex<Option<Runner>>,
    stop: watch::Sender<bool>,
    work_root: std::sync::Mutex<Option<PathBuf>>,
}

impl Default for Engine {
    fn default() -> Self {
        Self {
            queue: Mutex::new(None),
            stop: watch::channel(false).0,
            work_root: std::sync::Mutex::new(None),
        }
    }
}

/// Col motore locale su un disco esterno, anche i PDF grandi stanno lì.
fn pdf_cache_root(data: &Path) -> PathBuf {
    let setup = crate::system::read_local_setup_in(data);
    match setup["root"].as_str() {
        Some(root) if setup["rootAvailable"] == true => Path::new(root).join("cache/typst-pdf"),
        _ => data.join("typst-pdf-cache"),
    }
}

/// Nella cartella temporanea finiscono documenti: solo l'utente li legge.
fn create_private_dir(path: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

impl Engine {
    /// Ferma watcher e compilazioni e cancella la cartella temporanea.
    pub async fn shutdown(&self) {
        self.stop.send_replace(true);
        if let Some(mut runner) = self.queue.lock().await.take() {
            runner.close();
        }
        let root = self.work_root.lock().ok().and_then(|mut g| g.take());
        if let Some(root) = root {
            let ours = root.starts_with(std::env::temp_dir())
                && root.file_name().is_some_and(|n| n.to_string_lossy().starts_with("scanconverter-typst-"));
            if ours {
                let _ = tokio::fs::remove_dir_all(&root).await;
            }
        }
    }

    fn create_runner<R: Runtime>(&self, app: &AppHandle<R>) -> Option<Runner> {
        if *self.stop.borrow() {
            return None;
        }
        let typst_path = binary_path(app)?;
        let work_root = std::env::temp_dir().join(format!("scanconverter-typst-{}", uuid::Uuid::new_v4()));
        create_private_dir(&work_root).ok()?;
        *self.work_root.lock().ok()? = Some(work_root.clone());
        let data = crate::paths::data_root(app);
        let fonts = app
            .path()
            .resource_dir()
            .ok()
            .map(|d| d.join("fonts"))
            .filter(|d| d.is_dir())
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/assets/fonts"));
        Some(Runner::new(
            Config {
                typst_path,
                work_root,
                fonts_dir: Some(fonts),
                package_cache: data.join("typst-packages"),
                pdf_cache_root: Some(pdf_cache_root(&data)),
                incremental_watch: true,
            },
            self.stop.subscribe(),
        ))
    }
}

fn invalid(error: &str) -> Value {
    json!({ "ok": false, "infrastructure": true, "diagnostics": [], "error": error })
}

fn unavailable() -> Value {
    invalid("Il binario Typst nativo non è incluso in questa build.")
}

async fn prepare(app: &AppHandle, engine: &Engine, request: Prepare) -> Value {
    let mut queue = engine.queue.lock().await;
    if queue.is_none() {
        *queue = engine.create_runner(app);
    }
    match queue.as_mut() {
        Some(runner) => runner.prepare(request).await,
        None => unavailable(),
    }
}

fn prepare_from(request: &Value, figure: Option<Figure>) -> Option<Prepare> {
    Some(Prepare {
        figure_set_id: request.get("figureSetId")?.as_str()?.to_string(),
        reset: runner::truthy(request.get("reset")),
        finalize: runner::truthy(request.get("finalize")),
        figure,
    })
}

#[tauri::command]
pub async fn typst_prepare_figures(app: AppHandle, engine: State<'_, Engine>, request: Value) -> Result<Value, Fail> {
    let figure = request.get("figure").map(runner::figure_from_json);
    Ok(match prepare_from(&request, figure) {
        Some(prepared) => prepare(&app, &engine, prepared).await,
        None => invalid("Progetto figure non valido."),
    })
}

/// I byte arrivano grezzi; il resto della richiesta nell'intestazione `x-figure`.
#[tauri::command]
pub async fn typst_put_figure(
    app: AppHandle,
    engine: State<'_, Engine>,
    request: Request<'_>,
) -> Result<Value, Fail> {
    let header = request.headers().get("x-figure").and_then(|h| h.to_str().ok());
    let info = header.and_then(|h| {
        let decoded = percent_encoding::percent_decode_str(h).decode_utf8().ok()?;
        serde_json::from_str::<Value>(&decoded).ok()
    });
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        // Ripiego del ponte su alcune webview: i byte come elenco di numeri.
        InvokeBody::Json(value) => runner::figure_from_json(&json!({ "bytes": value })).bytes,
    };
    let prepared = info.and_then(|info| {
        let path = info.get("figure")?.get("path")?.as_str()?.to_string();
        prepare_from(&info, Some(Figure { path, bytes }))
    });
    Ok(match prepared {
        Some(prepared) => prepare(&app, &engine, prepared).await,
        None => invalid("Progetto figure non valido."),
    })
}

#[tauri::command]
pub async fn typst_compile(
    app: AppHandle,
    engine: State<'_, Engine>,
    store: State<'_, crate::pdf::Store>,
    request: Value,
) -> Result<Value, Fail> {
    if !request.get("source").is_some_and(Value::is_string) {
        return Ok(invalid("Richiesta Typst non valida."));
    }
    let mut queue = engine.queue.lock().await;
    if queue.is_none() {
        *queue = engine.create_runner(&app);
    }
    let Some(runner) = queue.as_mut() else { return Ok(unavailable()) };
    let mut result = runner.compile(request).await;
    let pdf = result.as_object_mut().and_then(|o| o.remove("pdfPath"));
    let Some(path) = pdf.as_ref().and_then(Value::as_str).map(PathBuf::from) else { return Ok(result) };
    if result["ok"] != true {
        return Ok(result);
    }
    let cache_root = runner.config.pdf_cache_root.as_deref();
    let roots = [Some(runner.config.work_root.as_path()), cache_root];
    if !roots.iter().flatten().any(|root| safety::inside(root, &path)) {
        return Ok(invalid("Il motore Typst ha restituito un percorso PDF non sicuro."));
    }
    let persistent = result["persistent"] == true && cache_root.is_some_and(|r| safety::inside(r, &path));
    let size = result["size"].as_u64().unwrap_or(0);
    result["artifact"] = store.register(path, size, persistent);
    Ok(result)
}
