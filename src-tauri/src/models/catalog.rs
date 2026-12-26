//! Catalogo unico dei modelli: lo stesso file che legge l'interfaccia.

use serde::Deserialize;
use serde_json::Value;
use std::sync::{Arc, OnceLock};

const JSON: &str = include_str!("../../../electron/llamacpp-catalog.json");

/// Il modello di lettura predefinito.
pub const MODEL_ID: &str = "paddleocr-vl-1.8";

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub label: String,
    pub retired: bool,
    pub runtime: Option<String>,
    pub api_name: Option<String>,
    pub repo: String,
    pub files: Option<Vec<String>>,
    pub save_as: Vec<String>,
    /// `false`, il nome del file, oppure assente.
    pub(super) mmproj: Value,
    pub template: Option<String>,
    pub size: u64,
    pub ctx: Option<u32>,
    pub quant: Option<String>,
    pub min_build: Option<u64>,
}

impl Entry {
    pub fn is_fermion(&self) -> bool {
        self.runtime.as_deref() == Some("fermion")
    }

    pub fn mmproj_file(&self) -> Option<&str> {
        self.mmproj.as_str()
    }

    pub fn wants_mmproj(&self) -> bool {
        self.mmproj
            .as_bool()
            .unwrap_or_else(|| self.mmproj.is_string())
    }

    /// Nomi locali dei file fissi: `saveAs` se c'è (es. .gguf_file → .gguf), altrimenti il nome nel repo.
    pub fn fixed_names(&self) -> Vec<String> {
        let files = self.files.as_deref().unwrap_or_default();
        files
            .iter()
            .enumerate()
            .map(|(i, f)| self.save_as.get(i).cloned().unwrap_or_else(|| base_name(f)))
            .collect()
    }
}

/// Ultimo pezzo di un percorso scritto con `/`.
pub fn base_name(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_string()
}

#[derive(Default, Deserialize)]
struct Catalog {
    models: Vec<Arc<Entry>>,
}

/// Il file è incorporato e controllato dai test: se fosse rotto il catalogo sarebbe vuoto.
pub fn all() -> &'static [Arc<Entry>] {
    static CATALOG: OnceLock<Vec<Arc<Entry>>> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str::<Catalog>(JSON)
            .unwrap_or_default()
            .models
    })
}

pub fn find(id: &str) -> Option<Arc<Entry>> {
    all().iter().find(|m| m.id == id).cloned()
}
