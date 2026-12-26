//! ScanConverter per Mac: guscio nativo (Tauri) attorno alla stessa interfaccia.
//!
//! L'interfaccia parla solo con `window.scanConverterDesktop`, costruito in
//! `src/lib/tauriBridge.js` con la stessa forma del vecchio preload Electron.

use std::sync::atomic::Ordering;

use tauri::{Manager, RunEvent};

mod errors;
mod migration;
pub mod models;
mod paths;
mod pdf;
mod shell;
mod smoke;
pub mod system;
mod typst;
mod update;

pub use system::{data_root, known_root};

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
    // La prova lavora in una cartella usa e getta, con una migrazione finta:
    // i dati veri non si toccano.
    let smoke = smoke::requested();
    let scratch = smoke.then(smoke::prepare_data);

    let mut builder = tauri::Builder::default();
    // Per prima: un secondo avvio riporta in primo piano la finestra esistente.
    if !smoke {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| shell::show_main(app)));
    }
    let builder = builder
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .plugin(models::plugin())
        .manage(typst::Engine::default())
        .manage(pdf::Store::default())
        .manage(shell::Exit::default())
        .manage(smoke::Smoke::new(smoke))
        .invoke_handler(tauri::generate_handler![
            system::capabilities,
            system::local_setup,
            system::choose_folder,
            system::setup_run,
            system::ollama_install,
            system::apple_respond,
            typst::typst_prepare_figures,
            typst::typst_put_figure,
            typst::typst_compile,
            pdf::pdf_save,
            pdf::pdf_release,
            update::update_check,
            update::update_install,
            migration::migration_status,
            migration::migration_read,
            migration::migration_done,
            models::models_reader_status,
            models::models_status,
            models::models_download,
            models::models_delete,
            models::models_ensure,
            models::models_release,
            models::models_remove_all,
            models::neutrino_status,
            models::neutrino_key,
            models::neutrino_expose,
            smoke::smoke_report,
        ]);

    let app = pdf::register_protocol(builder)
        .setup(move |app| {
            models::init(app.handle());
            if smoke {
                smoke::start(app.handle());
            }
            shell::create_window(app.handle(), env_script(), smoke)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Su Mac chiudere la finestra lascia l'app accesa (e il lavoro in corso).
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if cfg!(target_os = "macos") {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("avvio di ScanConverter non riuscito");

    let code = app.run_return(move |app, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => shell::show_main(app),
        RunEvent::ExitRequested { code, api, .. } => {
            let exit = app.state::<shell::Exit>();
            if exit.done.load(Ordering::SeqCst) {
                return;
            }
            api.prevent_exit();
            if exit.begin() {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    shell::cleanup(&app).await;
                    app.exit(code.unwrap_or(0));
                });
            }
        }
        // «Esci» dal menu o dal Dock su Mac salta ExitRequested: si pulisce qui.
        RunEvent::Exit if app.state::<shell::Exit>().begin() => {
            tauri::async_runtime::block_on(shell::cleanup(app));
        }
        _ => {}
    });
    if let Some(dir) = scratch {
        let _ = std::fs::remove_dir_all(dir);
    }
    std::process::exit(code);
}
