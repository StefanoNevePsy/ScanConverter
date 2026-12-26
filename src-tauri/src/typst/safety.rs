//! Percorsi sicuri, limiti di dimensione e chiave di cache.

use std::path::{Component, Path, PathBuf};

use sha2::{Digest, Sha256};

pub const MAX_SOURCE_BYTES: usize = 128 * 1024 * 1024;
pub const MAX_FIGURE_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_TOTAL_FIGURE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const MAX_DIAGNOSTIC_BYTES: usize = 8 * 1024 * 1024;

/// Vero se `candidate` sta dentro `root` (confronto lessicale, senza `..`).
pub fn inside(root: &Path, candidate: &Path) -> bool {
    candidate.starts_with(root) && !candidate.components().any(|c| matches!(c, Component::ParentDir))
}

/// Da `/figures/...` al percorso relativo al progetto, con `/` come separatore.
pub fn figure_relative_path(value: &str) -> Result<String, String> {
    let source = value.replace('\\', "/");
    if !source.starts_with("/figures/") {
        let shown = if source.is_empty() { "(vuoto)" } else { &source };
        return Err(format!("Percorso figura non valido: {shown}"));
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in source.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    let normalized = parts.join("/");
    if !normalized.starts_with("figures/") || normalized.contains("../") || normalized.contains('\0') {
        return Err(format!("Percorso figura non sicuro: {source}"));
    }
    Ok(normalized)
}

pub fn project_root(work_root: &Path, figure_set_id: &str) -> Result<PathBuf, String> {
    let valid = (1..=100).contains(&figure_set_id.len())
        && figure_set_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !valid {
        return Err("Identificatore del progetto Typst non valido.".into());
    }
    Ok(work_root.join(format!("project-{figure_set_id}")))
}

/// Limite per figura e complessivo; restituisce il nuovo totale.
pub fn check_figure_size(total: u64, len: u64) -> Result<u64, String> {
    if len > MAX_FIGURE_BYTES {
        return Err("Una figura supera il limite di 256 MB.".into());
    }
    let next = total + len;
    if next > MAX_TOTAL_FIGURE_BYTES {
        return Err("Le figure superano il limite complessivo di 2 GB.".into());
    }
    Ok(next)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Stessa chiave di Electron: la cache già presente resta valida.
pub fn pdf_cache_key(source: &str, figure_digest: &str, version: &str) -> String {
    let mut hash = Sha256::new();
    for part in [version, "\0", figure_digest, "\0", source] {
        hash.update(part.as_bytes());
    }
    hex(&hash.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percorsi_figura() {
        assert_eq!(figure_relative_path("/figures/a/b.png").unwrap(), "figures/a/b.png");
        assert_eq!(figure_relative_path("\\figures\\a.png").unwrap(), "figures/a.png");
        for bad in ["", "figures/a.png", "/figures/../x", "/figures/a/../../x", "/figures/", "/etc/passwd"] {
            assert!(figure_relative_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn identificatori_e_contenimento() {
        let root = Path::new("/tmp/w");
        assert!(project_root(root, "fig-ab_1").is_ok());
        for bad in ["", "..", "a/b", &"x".repeat(101)] {
            assert!(project_root(root, bad).is_err());
        }
        assert!(inside(root, &root.join("a.pdf")));
        assert!(!inside(root, Path::new("/tmp/w/../x")));
        assert!(!inside(root, Path::new("/tmp/wx/a")));
    }

    #[test]
    fn limiti() {
        assert!(check_figure_size(0, MAX_FIGURE_BYTES + 1).is_err());
        assert!(check_figure_size(MAX_TOTAL_FIGURE_BYTES, 1).is_err());
        assert_eq!(check_figure_size(5, 5), Ok(10));
    }

    #[test]
    fn chiave_di_cache_uguale_a_node() {
        // node: pdfCacheKey('= a', 'd1', 'typst-0.15.1-v1')
        assert_eq!(pdf_cache_key("= a", "d1", "typst-0.15.1-v1"), "d78b0fb7af0fac8fe0e9f91613f8bdbaa70707a85ba833f90a669138595b8f43");
    }
}
