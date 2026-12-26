//! Finestra, guardia di navigazione, scaricamenti e uscita ordinata.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, PartialEq)]
pub enum Navigation {
    Stay,
    Browser,
    Refuse,
}

/// La webview non lascia mai l'app: il web si apre nel browser.
pub fn classify(url: &Url, dev: bool) -> Navigation {
    let host = url.host_str().unwrap_or_default();
    let own = match url.scheme() {
        "tauri" => host == "localhost",
        "http" | "https" => host == "tauri.localhost" || (dev && host == "localhost" && url.port() == Some(5173)),
        "about" | "blob" => true,
        _ => false,
    };
    if own {
        Navigation::Stay
    } else if matches!(url.scheme(), "http" | "https") {
        Navigation::Browser
    } else {
        Navigation::Refuse
    }
}

fn open_outside(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https") {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

fn discard(temporary: &Path) {
    let _ = std::fs::remove_file(temporary);
    if let Some(dir) = temporary.parent() {
        let _ = std::fs::remove_dir(dir);
    }
}

fn offer_save(app: &AppHandle, temporary: PathBuf, name: String, success: bool) {
    if !success {
        discard(&temporary);
        return;
    }
    let mut dialog = app.dialog().file().set_file_name(name);
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    dialog.save_file(move |picked| {
        if let Some(target) = picked.and_then(|p| p.into_path().ok()) {
            let _ = std::fs::copy(&temporary, target);
        }
        discard(&temporary);
    });
}

/// I `<a download>` dell'interfaccia: come in Electron, «Salva con nome».
/// Si scarica in un file d'appoggio e poi si chiede dove metterlo.
fn download_handler(app: AppHandle) -> impl Fn(tauri::Webview, DownloadEvent<'_>) -> bool + Send + Sync + 'static {
    let waiting: Arc<Mutex<HashMap<String, (PathBuf, String)>>> = Arc::default();
    move |_webview, event| match event {
        DownloadEvent::Requested { url, destination } => {
            if !matches!(url.scheme(), "blob" | "data") {
                return false;
            }
            let name = destination
                .file_name()
                .map_or_else(|| "documento".into(), |n| n.to_string_lossy().into_owned());
            let dir = std::env::temp_dir().join(format!("scanconverter-download-{}", uuid::Uuid::new_v4()));
            if std::fs::create_dir_all(&dir).is_err() {
                return false;
            }
            *destination = dir.join(&name);
            if let Ok(mut map) = waiting.lock() {
                map.insert(url.to_string(), (destination.clone(), name));
            }
            true
        }
        DownloadEvent::Finished { url, success, .. } => {
            let found = waiting.lock().ok().and_then(|mut m| m.remove(url.as_str()));
            if let Some((temporary, name)) = found {
                offer_save(&app, temporary, name, success);
            }
            true
        }
        _ => true,
    }
}

pub fn create_window(app: &AppHandle, init_script: String, smoke: bool) -> tauri::Result<WebviewWindow> {
    let navigation = app.clone();
    let popup = app.clone();
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("ScanConverter")
        .inner_size(1280.0, 860.0)
        .min_inner_size(720.0, 560.0)
        // Il trascinamento dei file deve arrivare alla pagina (HTML5), non a Rust.
        .disable_drag_drop_handler()
        .initialization_script(init_script)
        .on_navigation(move |url| match classify(url, tauri::is_dev()) {
            Navigation::Stay => true,
            Navigation::Browser => {
                open_outside(&navigation, url);
                false
            }
            Navigation::Refuse => false,
        })
        .on_new_window(move |url, _| {
            open_outside(&popup, &url);
            NewWindowResponse::Deny
        })
        .on_download(download_handler(app.clone()));
    if smoke {
        builder = builder.on_page_load(crate::smoke::on_page_load);
    }
    builder.build()
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Stato dell'uscita: la pulizia si fa una volta sola.
#[derive(Default)]
pub struct Exit {
    started: AtomicBool,
    pub done: AtomicBool,
}

impl Exit {
    /// `true` a chi deve eseguire la pulizia.
    pub fn begin(&self) -> bool {
        !self.started.swap(true, Ordering::SeqCst)
    }
}

/// Ferma Typst e i modelli, poi toglie i temporanei.
pub async fn cleanup(app: &AppHandle) {
    app.state::<crate::typst::Engine>().shutdown().await;
    let models = crate::models::shutdown(app);
    if tokio::time::timeout(Duration::from_secs(15), models).await.is_err() {
        crate::models::kill_now(app);
    }
    app.state::<crate::pdf::Store>().clear();
    app.state::<Exit>().done.store(true, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guardia_di_navigazione() {
        let class = |u: &str, dev| classify(&Url::parse(u).unwrap(), dev);
        assert_eq!(class("tauri://localhost/index.html", false), Navigation::Stay);
        assert_eq!(class("blob:tauri://localhost/1", false), Navigation::Stay);
        assert_eq!(class("https://aistudio.baidu.com/x", false), Navigation::Browser);
        assert_eq!(class("http://localhost:5173/", true), Navigation::Stay);
        assert_eq!(class("http://localhost:5173/", false), Navigation::Browser);
        assert_eq!(class("file:///etc/passwd", false), Navigation::Refuse);
        assert_eq!(class("javascript:alert(1)", false), Navigation::Refuse);
    }
}
