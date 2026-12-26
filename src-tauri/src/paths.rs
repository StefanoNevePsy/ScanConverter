//! Cartelle dell'app. I dati restano nella cartella usata da Electron, così i
//! modelli già scaricati (diversi gigabyte) si riutilizzano.

use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, Runtime};

/// Variabile che sposta la cartella dati (prove e smoke test).
pub const DATA_ROOT_ENV: &str = "SCANCONVERTER_DATA_ROOT";

/// Segni che una cartella è stata davvero usata dall'app Electron.
const MARKERS: [&str; 6] = [
    "IndexedDB",
    "Local Storage",
    "local-setup.json",
    "paddle-root.json",
    "typst-pdf-cache",
    "typst-packages",
];

/// Cartella «userData» di Electron. Il nome dipende da `package.json`
/// (`scanconverter`) o da `productName` (`ScanConverter`): si guardano
/// entrambi e vince quello con più dati.
pub fn electron_data_dir(parent: &Path) -> PathBuf {
    let score = |name: &str| {
        let dir = parent.join(name);
        if !dir.is_dir() {
            return 0;
        }
        1 + MARKERS.iter().filter(|m| dir.join(m).exists()).count()
    };
    if score("scanconverter") > score("ScanConverter") {
        parent.join("scanconverter")
    } else {
        parent.join("ScanConverter")
    }
}

pub fn data_root<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    if let Some(forced) = std::env::var_os(DATA_ROOT_ENV).filter(|v| !v.is_empty()) {
        return PathBuf::from(forced);
    }
    // Su Mac `data_dir` è ~/Library/Application Support; Electron su Linux usa
    // invece ~/.config.
    let parent = if cfg!(target_os = "linux") {
        app.path().config_dir()
    } else {
        app.path().data_dir()
    };
    electron_data_dir(&parent.unwrap_or_else(|_| std::env::temp_dir()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sceglie_la_cartella_con_i_dati() {
        let dir = tempfile::tempdir().unwrap();
        assert!(electron_data_dir(dir.path()).ends_with("ScanConverter"));
        std::fs::create_dir_all(dir.path().join("scanconverter/IndexedDB")).unwrap();
        // Su un disco che non distingue le maiuscole i due nomi coincidono.
        let found = electron_data_dir(dir.path());
        assert!(found.join("IndexedDB").is_dir());
    }
}
