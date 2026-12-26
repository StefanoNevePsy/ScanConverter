//! Modelli locali (llama.cpp e Neutrino 2): comandi Tauri e ciclo di vita.
//!
//! La logica sta in `manager.rs`; qui solo il collegamento con l'app.

mod catalog;
mod download;
mod engines;
mod fermion;
mod jobs;
mod llamacpp;
mod manager;
mod proc;
#[cfg(test)]
mod real;
mod slot;
#[cfg(test)]
mod tests;
mod tools;

use manager::{Machine, Manager, Paths};
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::plugin::TauriPlugin;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, Manager as _, RunEvent, Runtime, WebviewWindow, WindowEvent};

const PROGRESS_EVENT: &str = "models-progress";

fn app_paths(app: &AppHandle) -> Paths {
    let handle = app.clone();
    Paths {
        user_data: crate::system::data_root(app),
        known_root: Box::new(move || crate::system::known_root(&handle)),
    }
}

fn manager<R: Runtime>(app: &AppHandle<R>) -> Option<Arc<Manager>> {
    app.try_state::<Arc<Manager>>().map(|s| s.inner().clone())
}

fn state(app: &AppHandle) -> Result<Arc<Manager>, String> {
    manager(app).ok_or_else(|| "I modelli locali non sono pronti.".to_string())
}

/// Crea lo stato e, se Neutrino era acceso per le altre app, lo riaccende.
pub fn init(app: &AppHandle) {
    let manager = Manager::new(app_paths(app), Machine::current(), Default::default());
    app.manage(manager.clone());
    tauri::async_runtime::spawn(async move { manager.start().await });
}

/// Annulla le installazioni, restituisce i prestiti e aspetta che il server sia uscito.
pub async fn shutdown(app: &AppHandle) {
    if let Some(m) = manager(app) {
        m.shutdown().await;
    }
}

/// Ultima spiaggia: SIGKILL immediato.
pub fn kill_now(app: &AppHandle) {
    if let Some(m) = manager(app) {
        m.kill_now();
    }
}

/// Gli eventi delle finestre arrivano sul filo principale, fuori dal runtime:
/// restituire un prestito può avviare un timer, che ha bisogno di Tokio.
fn release_owner<R: Runtime>(app: &AppHandle<R>, owner: &str) {
    if let Some(m) = manager(app) {
        let runtime = tauri::async_runtime::handle();
        let _inside = runtime.inner().enter();
        m.release_owner(owner);
    }
}

/// I prestiti di una pagina ricaricata o di una finestra chiusa si restituiscono da soli.
pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("sc-models")
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Started) {
                release_owner(webview.app_handle(), webview.label());
            }
        })
        .on_event(|app, event| {
            if let RunEvent::WindowEvent {
                label,
                event: WindowEvent::Destroyed,
                ..
            } = event
            {
                release_owner(app, label);
            }
        })
        .build()
}

fn progress_to(app: AppHandle) -> slot::Progress {
    Arc::new(move |payload| {
        // La finestra può non esserci più: il lavoro va avanti lo stesso.
        let _ = app.emit(PROGRESS_EVENT, payload);
    })
}

fn body(request: Option<Value>) -> Value {
    request.unwrap_or_else(|| json!({}))
}

#[tauri::command]
pub async fn models_reader_status(app: AppHandle) -> Result<Value, String> {
    state(&app)?.reader_status().await
}

#[tauri::command]
pub async fn models_status(app: AppHandle) -> Result<Value, String> {
    state(&app)?.status().await
}

#[tauri::command]
pub async fn models_download(app: AppHandle, request: Option<Value>) -> Result<Value, String> {
    let m = state(&app)?;
    Ok(m.download(&body(request), progress_to(app)).await)
}

#[tauri::command]
pub async fn models_delete(app: AppHandle, request: Option<Value>) -> Result<Value, String> {
    Ok(state(&app)?.delete(&body(request)).await)
}

#[tauri::command]
pub async fn models_ensure(
    app: AppHandle,
    window: WebviewWindow,
    request: Option<Value>,
) -> Result<Value, String> {
    let m = state(&app)?;
    Ok(m.ensure(&body(request), window.label(), progress_to(app))
        .await)
}

#[tauri::command]
pub async fn models_release(app: AppHandle, request: Option<Value>) -> Result<Value, String> {
    Ok(state(&app)?.release(&body(request)))
}

#[tauri::command]
pub async fn models_remove_all(app: AppHandle) -> Result<Value, String> {
    Ok(state(&app)?.remove_all().await)
}

#[tauri::command]
pub async fn neutrino_status(app: AppHandle) -> Result<Value, String> {
    Ok(state(&app)?.neutrino_status())
}

#[tauri::command]
pub async fn neutrino_key(app: AppHandle) -> Result<String, String> {
    state(&app)?.neutrino_key()
}

#[tauri::command]
pub async fn neutrino_expose(app: AppHandle, request: Option<Value>) -> Result<Value, String> {
    state(&app)?.neutrino_expose(&body(request))
}
