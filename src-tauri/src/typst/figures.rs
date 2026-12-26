//! Registro delle figure: una alla volta, per tenere basso il picco di RAM.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use sha2::{Digest, Sha256};

use super::safety;

#[derive(Default)]
pub struct FigureSets {
    ready: HashSet<String>,
    bytes: HashMap<String, u64>,
    hashes: HashMap<String, BTreeMap<String, String>>,
    digests: HashMap<String, String>,
}

impl FigureSets {
    pub fn is_ready(&self, id: &str) -> bool {
        self.ready.contains(id)
    }

    pub fn digest(&self, id: &str) -> String {
        self.digests.get(id).cloned().unwrap_or_default()
    }

    pub async fn reset(&mut self, id: &str, project: &Path) -> Result<(), String> {
        let figures = project.join("figures");
        match tokio::fs::remove_dir_all(&figures).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
        tokio::fs::create_dir_all(&figures).await.map_err(|e| e.to_string())?;
        self.bytes.insert(id.into(), 0);
        self.hashes.insert(id.into(), BTreeMap::new());
        self.digests.remove(id);
        self.ready.remove(id);
        Ok(())
    }

    pub async fn write(&mut self, id: &str, project: &Path, path: &str, bytes: Vec<u8>) -> Result<(), String> {
        let total = safety::check_figure_size(self.bytes.get(id).copied().unwrap_or(0), bytes.len() as u64)?;
        let relative = safety::figure_relative_path(path)?;
        let destination = project.join(&relative);
        if !safety::inside(&project.join("figures"), &destination) {
            return Err("Percorso figura fuori dal progetto.".into());
        }
        // Scrittura e impronta fuori dal ciclo asincrono: sono file grandi.
        let digest = tokio::task::spawn_blocking(move || {
            if let Some(parent) = destination.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(&destination, &bytes)?;
            Ok::<_, std::io::Error>(safety::hex(&Sha256::digest(&bytes)))
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        self.bytes.insert(id.into(), total);
        if let Some(hashes) = self.hashes.get_mut(id) {
            hashes.insert(relative, digest);
        }
        Ok(())
    }

    pub fn finalize(&mut self, id: &str) {
        let entries: Vec<(&String, &String)> = self.hashes.get(id).map(|m| m.iter().collect()).unwrap_or_default();
        let json = serde_json::to_string(&entries).unwrap_or_default();
        self.digests.insert(id.into(), safety::hex(&Sha256::digest(json.as_bytes())));
        self.ready.insert(id.into());
    }
}
