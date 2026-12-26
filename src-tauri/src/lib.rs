//! ScanConverter per Mac: guscio nativo (Tauri) attorno alla stessa interfaccia.
//!
//! L'interfaccia parla solo con `window.scanConverterDesktop`, costruito in
//! `src/lib/tauriBridge.js` con la stessa forma del vecchio preload Electron.

pub mod models;

/// Dati che l'interfaccia legge in modo sincrono all'avvio.
fn env_script() -> String {
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    let platform = if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS };
    let env = serde_json::json!({ "platform": platform, "arch": arch, "systemVersion": system_version() });
    format!("Object.defineProperty(window, '__SC_ENV__', {{ value: Object.freeze({env}) }});")
}

fn system_version() -> String {
    std::process::Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                .title("ScanConverter")
                .inner_size(1280.0, 860.0)
                .min_inner_size(720.0, 560.0)
                .initialization_script(env_script())
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("avvio di ScanConverter non riuscito");
}
