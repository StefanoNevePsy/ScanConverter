//! Cache persistente dei PDF: riuso e potatura.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const MAX_FILES: usize = 16;
const MAX_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const RECENT: Duration = Duration::from_secs(5 * 60);

/// Dimensione del PDF in cache, se c'è; ne aggiorna la data di ultimo uso.
pub async fn hit(path: &Path) -> Option<u64> {
    let meta = tokio::fs::metadata(path).await.ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    if let Ok(file) = std::fs::File::options().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
    Some(meta.len())
}

/// Copia il PDF appena compilato in cache passando da un file d'appoggio.
pub async fn store(output: &Path, cached: &Path) -> std::io::Result<u64> {
    if let Some(root) = cached.parent() {
        tokio::fs::create_dir_all(root).await?;
    }
    let mut staging = cached.as_os_str().to_owned();
    staging.push(format!(".{}.tmp", std::process::id()));
    let staging = PathBuf::from(staging);
    tokio::fs::copy(output, &staging).await?;
    if tokio::fs::rename(&staging, cached).await.is_err() {
        let _ = tokio::fs::remove_file(&staging).await;
    }
    Ok(tokio::fs::metadata(cached).await?.len())
}

/// Manutenzione best-effort: al più 16 file e 4 GB, mai i recenti.
pub async fn prune(root: &Path, protect: &Path) {
    let Ok(mut dir) = tokio::fs::read_dir(root).await else { return };
    let mut entries = Vec::new();
    while let Ok(Some(entry)) = dir.next_entry().await {
        let path = entry.path();
        if path.extension().map_or(true, |e| e != "pdf") {
            continue;
        }
        if let Ok(meta) = entry.metadata().await {
            entries.push((path, meta.len(), meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)));
        }
    }
    entries.sort_by_key(|e| e.2);
    let mut bytes: u64 = entries.iter().map(|e| e.1).sum();
    let mut files = entries.len();
    for (path, size, modified) in entries {
        if files <= MAX_FILES && bytes <= MAX_BYTES {
            break;
        }
        let recent = modified.elapsed().map_or(true, |age| age < RECENT);
        if path == protect || recent {
            continue;
        }
        if tokio::fs::remove_file(&path).await.is_ok() {
            files -= 1;
            bytes -= size;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pota_i_vecchi_e_protegge_il_corrente() {
        let dir = tempfile::tempdir().unwrap();
        let old = SystemTime::now() - Duration::from_secs(3600);
        for i in 0..20 {
            let path = dir.path().join(format!("{i:02}.pdf"));
            std::fs::write(&path, b"x").unwrap();
            let file = std::fs::File::options().write(true).open(&path).unwrap();
            file.set_modified(old + Duration::from_secs(i)).unwrap();
        }
        prune(dir.path(), &dir.path().join("00.pdf")).await;
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), MAX_FILES);
        assert!(dir.path().join("00.pdf").exists());
        assert!(!dir.path().join("01.pdf").exists());
    }
}
