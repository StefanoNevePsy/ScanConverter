//! Passaggio dei documenti dall'app Electron (vedi `src/lib/migration.js`).
//!
//! La vecchia app scrive `<dati>/migrazione/` con `manifest.json` e file
//! `<store>-NNN.bin`. Qui si legge soltanto: i dati di Electron non si
//! modificano né si cancellano. L'unica scrittura è il segno «fatta», fuori
//! dalla cartella: una nuova esportazione (altro `createdAt`) si reimporta.

use std::io::SeekFrom;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tauri::ipc::Response;
use tauri::AppHandle;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::errors::Fail;
use crate::paths::data_root;

const FOLDER: &str = "migrazione";
const MANIFEST: &str = "manifest.json";
const MARKER: &str = "migrazione-completata.json";
const MAX_MANIFEST: u64 = 16 * 1024 * 1024;
const MAX_CHUNK: u64 = 4 * 1024 * 1024;

/// `^[a-z]+-\d{3,}\.bin$`: un nome di file e nient'altro.
pub fn valid_name(name: &str) -> bool {
    let Some((store, number)) = name.strip_suffix(".bin").and_then(|s| s.split_once('-')) else {
        return false;
    };
    !store.is_empty()
        && store.bytes().all(|b| b.is_ascii_lowercase())
        && number.len() >= 3
        && number.bytes().all(|b| b.is_ascii_digit())
}

pub fn listed(manifest: &Value, name: &str) -> bool {
    let stores = manifest["stores"].as_object();
    valid_name(name)
        && stores.is_some_and(|stores| {
            stores
                .values()
                .filter_map(|s| s["files"].as_array())
                .flatten()
                .any(|f| f["name"].as_str() == Some(name))
        })
}

fn read_json(path: &Path) -> Option<Value> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_MANIFEST {
        return None;
    }
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn manifest(data: &Path) -> Option<Value> {
    read_json(&data.join(FOLDER).join(MANIFEST))
}

fn status(data: &Path) -> Value {
    let found = manifest(data);
    let marker = read_json(&data.join(MARKER));
    let done = match (&found, &marker) {
        (Some(manifest), Some(marker)) => manifest["createdAt"] == marker["createdAt"],
        (None, marker) => marker.is_some(),
        (Some(_), None) => false,
    };
    json!({
        "available": found.is_some(),
        "manifest": found,
        "oldData": data.join("IndexedDB").is_dir(),
        "done": done,
    })
}

/// Il file richiesto, solo se elencato e davvero nella cartella.
fn resolve(data: &Path, name: &str) -> Result<PathBuf, Fail> {
    let refused = || Fail::new("File di migrazione non valido.");
    if !manifest(data).is_some_and(|m| listed(&m, name)) {
        return Err(refused());
    }
    let path = data.join(FOLDER).join(name);
    // Niente collegamenti simbolici che portino altrove.
    if !std::fs::symlink_metadata(&path)?.file_type().is_file() {
        return Err(refused());
    }
    Ok(path)
}

async fn read(data: &Path, name: &str, offset: u64, length: u64) -> Result<Vec<u8>, Fail> {
    let mut file = tokio::fs::File::open(resolve(data, name)?).await?;
    file.seek(SeekFrom::Start(offset)).await?;
    let mut out = Vec::new();
    file.take(length.min(MAX_CHUNK)).read_to_end(&mut out).await?;
    Ok(out)
}

async fn mark_done(data: &Path) -> Result<(), Fail> {
    let manifest = manifest(data).ok_or_else(|| Fail::new("Nessuna migrazione da segnare."))?;
    let marker = json!({ "createdAt": manifest["createdAt"] });
    tokio::fs::write(data.join(MARKER), marker.to_string()).await?;
    Ok(())
}

#[tauri::command]
pub async fn migration_status(app: AppHandle) -> Value {
    status(&data_root(&app))
}

/// Al più 4 MB per chiamata, come byte grezzi.
#[tauri::command]
pub async fn migration_read(app: AppHandle, request: Value) -> Result<Response, Fail> {
    let name = request["file"].as_str().unwrap_or_default();
    let offset = request["offset"].as_u64().unwrap_or(0);
    let length = request["length"].as_u64().unwrap_or(MAX_CHUNK);
    Ok(Response::new(read(&data_root(&app), name, offset, length).await?))
}

#[tauri::command]
pub async fn migration_done(app: AppHandle) -> Result<Value, Fail> {
    mark_done(&data_root(&app)).await?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nomi_ammessi() {
        for good in ["session-000.bin", "figure-1234.bin"] {
            assert!(valid_name(good), "{good}");
        }
        for bad in ["manifest.json", "session-00.bin", "../a-000.bin", "A-000.bin", "a-000.bin/x", "-000.bin"] {
            assert!(!valid_name(bad), "{bad}");
        }
        let m = json!({ "stores": { "page": { "files": [{ "name": "page-000.bin" }] } } });
        assert!(listed(&m, "page-000.bin") && !listed(&m, "page-001.bin"));
    }

    #[tokio::test]
    async fn legge_a_blocchi_e_segna_fuori_dalla_cartella() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        assert_eq!(status(data)["available"], false);
        let folder = data.join(FOLDER);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::create_dir_all(data.join("IndexedDB")).unwrap();
        let write = |when: &str| {
            let m = json!({ "createdAt": when, "stores": { "d": { "files": [
                { "name": "d-000.bin" }, { "name": "d-001.bin" }
            ] } } });
            std::fs::write(folder.join(MANIFEST), m.to_string()).unwrap();
        };
        write("uno");
        std::fs::write(folder.join("d-000.bin"), b"0123456789").unwrap();
        let now = status(data);
        assert_eq!((now["available"].clone(), now["oldData"].clone(), now["done"].clone()), (json!(true), json!(true), json!(false)));
        assert_eq!(read(data, "d-000.bin", 4, 3).await.unwrap(), b"456");
        assert_eq!(read(data, "d-000.bin", 8, 100).await.unwrap(), b"89");
        assert!(read(data, "manifest.json", 0, 1).await.is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc/hostname", folder.join("d-001.bin")).unwrap();
            assert!(read(data, "d-001.bin", 0, 1).await.is_err());
        }
        mark_done(data).await.unwrap();
        assert_eq!(status(data)["done"], true);
        assert!(folder.join("d-000.bin").exists() && !folder.join(MARKER).exists());
        write("due");
        assert_eq!(status(data)["done"], false);
    }
}
