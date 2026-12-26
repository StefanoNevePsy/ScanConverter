//! Download a flusso su disco: ripresa da `.part`, impronta, spazio libero, nome definitivo alla fine.

use super::jobs::Cancel;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

/// Margine lasciato libero sul disco.
const RESERVE: u64 = 200_000_000;
const RETRY: &str = "Riprova: riparte da dove si è fermato.";

#[derive(Default, Clone, Copy)]
pub struct Expect<'a> {
    pub sha256: Option<&'a str>,
    /// Dimensione esatta, 0 se non nota.
    pub size: u64,
}

pub fn gb(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / 1e9).replace('.', ",")
}

pub fn size_of(file: &Path) -> Option<u64> {
    std::fs::metadata(file).ok().map(|m| m.len())
}

/// Spazio libero sul disco che contiene `dir`.
pub fn free_bytes(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    // SAFETY: `statvfs` riempie la struttura; il percorso termina con zero.
    unsafe {
        let mut s: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(path.as_ptr(), &mut s) != 0 {
            return None;
        }
        #[allow(clippy::unnecessary_cast)] // i tipi cambiano tra Linux e macOS
        Some(s.f_bavail as u64 * s.f_frsize as u64)
    }
}

fn suffixed(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn disk(e: std::io::Error) -> String {
    format!("Errore nello scrivere su disco: {e}")
}

fn sha256_file(file: &Path, cancel: &Cancel) -> Result<String, String> {
    let mut input = std::fs::File::open(file).map_err(disk)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        cancel.check()?;
        let n = input.read(&mut buf).map_err(disk)?;
        if n == 0 {
            return Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect());
        }
        hash.update(&buf[..n]);
    }
}

/// Scarica riprendendo da dove si era fermato. Senza impronta si riprende solo se il
/// server può garantire (ETag) che il file è ancora lo stesso.
/// `on_bytes` riceve i byte scaricati e il totale (0 se ignoto).
pub async fn download(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    expect: Expect<'_>,
    cancel: &Cancel,
    on_bytes: &mut (dyn FnMut(u64, u64) + Send),
) -> Result<(), String> {
    let dir = dest
        .parent()
        .ok_or("Percorso di destinazione non valido.")?;
    tokio::fs::create_dir_all(dir).await.map_err(disk)?;
    let part = suffixed(dest, ".part");
    let tag_file = suffixed(dest, ".part.etag");
    let mut have = size_of(&part).unwrap_or(0);
    if !(expect.size > 0 && have >= expect.size) {
        let tag = tokio::fs::read_to_string(&tag_file)
            .await
            .ok()
            .filter(|t| !t.is_empty());
        if expect.sha256.is_none() && tag.is_none() {
            have = 0;
        }
        let mut req = client.get(url).header("User-Agent", "ScanConverter");
        if have > 0 {
            req = req.header("Range", format!("bytes={have}-"));
            if let Some(tag) = &tag {
                req = req.header("If-Range", tag);
            }
        }
        let offline = |_| format!("Download non riuscito (rete non disponibile). {RETRY}");
        let mut res = cancel.guard(req.send()).await?.map_err(offline)?;
        let status = res.status().as_u16();
        if !res.status().is_success() {
            if status == 416 {
                let _ = tokio::fs::remove_file(&part).await;
            }
            return Err(format!("Download non riuscito (HTTP {status}). {RETRY}"));
        }
        if status != 206 {
            have = 0;
        }
        let total = res.content_length().map_or(expect.size, |n| n + have);
        if let Some(free) = free_bytes(dir) {
            let needed = total.saturating_sub(have) + RESERVE;
            if total > 0 && free < needed {
                return Err(format!(
                    "Spazio insufficiente: servono circa {}, liberi {}.",
                    gb(needed),
                    gb(free)
                ));
            }
        }
        let etag = res.headers().get("etag").and_then(|v| v.to_str().ok());
        let etag = etag.filter(|t| !t.starts_with("W/")).unwrap_or_default();
        tokio::fs::write(&tag_file, etag).await.map_err(disk)?;
        let mut options = tokio::fs::OpenOptions::new();
        options.create(true);
        if have > 0 {
            options.append(true);
        } else {
            options.write(true).truncate(true);
        }
        let mut out = options.open(&part).await.map_err(disk)?;
        let cut = format!("Download interrotto. {RETRY}");
        // Il pezzo scaricato resta anche in caso di errore: serve per riprendere.
        let result = loop {
            match cancel.guard(res.chunk()).await {
                Err(e) => break Err(e),
                Ok(Err(_)) => break Err(cut.clone()),
                Ok(Ok(None)) => break Ok(()),
                Ok(Ok(Some(chunk))) => {
                    if let Err(e) = out.write_all(&chunk).await {
                        break Err(disk(e));
                    }
                    have += chunk.len() as u64;
                    on_bytes(have, total);
                }
            }
        };
        out.flush().await.map_err(disk)?;
        result?;
        if have < total.max(expect.size) {
            return Err(cut);
        }
    }
    on_bytes(have, have.max(expect.size));
    if let Some(expected) = expect.sha256 {
        let (file, cancel2) = (part.clone(), cancel.clone());
        let found = tokio::task::spawn_blocking(move || sha256_file(&file, &cancel2))
            .await
            .map_err(|_| "Controllo del file non riuscito.".to_string())??;
        if !found.eq_ignore_ascii_case(expected) {
            let _ = tokio::fs::remove_file(&part).await;
            let name = dest.file_name().unwrap_or_default().to_string_lossy();
            return Err(format!(
                "Il file scaricato è danneggiato (impronta diversa): {name}. Riprova."
            ));
        }
    }
    tokio::fs::rename(&part, dest).await.map_err(disk)?;
    let _ = tokio::fs::remove_file(&tag_file).await;
    Ok(())
}
