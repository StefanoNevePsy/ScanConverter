//! Compilazione: porting di `electron/typst-runner.cjs`.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::figures::FigureSets;
use super::process::{self, Stop, Watched, Watcher};
use super::safety::{self, MAX_SOURCE_BYTES};
use super::{cache, diag};

pub const CACHE_VERSION: &str = "typst-0.15.1-v1";

pub struct Config {
    pub typst_path: PathBuf,
    pub work_root: PathBuf,
    pub fonts_dir: Option<PathBuf>,
    pub package_cache: PathBuf,
    pub pdf_cache_root: Option<PathBuf>,
    pub incremental_watch: bool,
}

pub struct Figure {
    pub path: String,
    pub bytes: Vec<u8>,
}

/// Una registrazione di figure: `{figureSetId, reset?, figure?, finalize?}`.
#[derive(Default)]
pub struct Prepare {
    pub figure_set_id: String,
    pub reset: bool,
    pub figure: Option<Figure>,
    pub finalize: bool,
}

pub struct Runner {
    pub config: Config,
    figures: FigureSets,
    active: Option<(String, Watcher)>,
    stop: Stop,
}

/// I valori «veri» di JavaScript.
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(_) => true,
    }
}

fn string<'a>(request: &'a Value, key: &str) -> &'a str {
    request.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// Figura dal JSON (byte come elenco di numeri).
pub fn figure_from_json(value: &Value) -> Figure {
    let list = value.get("bytes").and_then(Value::as_array);
    let bytes = list.into_iter().flatten().map(|b| b.as_u64().unwrap_or(0) as u8).collect();
    Figure { path: string(value, "path").to_string(), bytes }
}

fn infrastructure(error: impl Into<String>, diagnostics: Vec<String>, ready: bool) -> Value {
    let mut value = json!({ "ok": false, "infrastructure": true, "error": error.into(), "diagnostics": diagnostics });
    if ready {
        value["figureSetReady"] = json!(true);
    }
    value
}

fn document_error(error: String, diagnostics: Vec<String>) -> Value {
    json!({ "ok": false, "figureSetReady": true, "infrastructure": false, "error": error, "diagnostics": diagnostics })
}

fn cached_result(path: &Path, size: u64, ready: bool) -> Value {
    json!({
        "ok": true,
        "figureSetReady": ready,
        "diagnostics": [],
        "pdfPath": path.to_string_lossy(),
        "size": size,
        "persistent": true,
        "cacheHit": true,
    })
}

impl Runner {
    pub fn new(config: Config, stop: Stop) -> Self {
        Self { config, figures: FigureSets::default(), active: None, stop }
    }

    /// Spegne il watcher attivo.
    pub fn close(&mut self) {
        self.active = None;
    }

    pub async fn prepare(&mut self, request: Prepare) -> Value {
        match self.try_prepare(request).await {
            Ok(ready) => json!({ "ok": true, "figureSetReady": ready, "diagnostics": [] }),
            Err(error) => infrastructure(error, Vec::new(), false),
        }
    }

    async fn try_prepare(&mut self, request: Prepare) -> Result<bool, String> {
        let id = request.figure_set_id.as_str();
        let project = safety::project_root(&self.config.work_root, id)?;
        tokio::fs::create_dir_all(project.join("scanconverter")).await.map_err(|e| e.to_string())?;
        if request.reset {
            self.figures.reset(id, &project).await?;
        }
        if let Some(figure) = request.figure {
            self.figures.write(id, &project, &figure.path, figure.bytes).await?;
        }
        if request.finalize {
            self.figures.finalize(id);
        }
        Ok(self.figures.is_ready(id))
    }

    /// `None` se le figure vanno registrate di nuovo.
    async fn prepare_project(&mut self, id: &str, figures: Option<&Vec<Value>>) -> Result<Option<PathBuf>, String> {
        let project = safety::project_root(&self.config.work_root, id)?;
        if !self.figures.is_ready(id) && figures.is_none() {
            return Ok(None);
        }
        tokio::fs::create_dir_all(project.join("scanconverter")).await.map_err(|e| e.to_string())?;
        if let Some(list) = figures {
            let base = || Prepare { figure_set_id: id.into(), ..Prepare::default() };
            self.try_prepare(Prepare { reset: true, ..base() }).await?;
            for figure in list {
                self.try_prepare(Prepare { figure: Some(figure_from_json(figure)), ..base() }).await?;
            }
            self.try_prepare(Prepare { finalize: true, ..base() }).await?;
        }
        Ok(Some(project))
    }

    fn cache_path(&self, source: &str, digest: &str) -> Option<PathBuf> {
        let key = safety::pdf_cache_key(source, digest, CACHE_VERSION);
        self.config.pdf_cache_root.as_ref().map(|root| root.join(format!("{key}.pdf")))
    }

    fn common_args(&self, project: &Path) -> Vec<String> {
        // Lascia un core all'interfaccia e al sistema, al più 12 lavori.
        let cores = std::thread::available_parallelism().map_or(2, |n| n.get());
        let jobs = cores.saturating_sub(1).clamp(1, 12);
        let text = |p: &Path| p.to_string_lossy().into_owned();
        let mut args = vec![
            "--diagnostic-format".into(),
            "short".into(),
            "--root".into(),
            text(project),
            "--package-cache-path".into(),
            text(&self.config.package_cache),
            "--jobs".into(),
            jobs.to_string(),
            "--ignore-system-fonts".into(),
        ];
        if let Some(fonts) = self.config.fonts_dir.as_ref().filter(|f| f.is_dir()) {
            args.push("--font-path".into());
            args.push(text(fonts));
        }
        args
    }

    /// Prova col watcher; `None` se bisogna ripiegare su `typst compile`.
    async fn compile_incremental(&mut self, project: &Path, digest: &str, source: &str) -> Option<(Watched, PathBuf)> {
        let key = format!("{}\0{digest}", project.display());
        if self.active.as_mut().is_some_and(|(k, w)| *k != key || w.closed()) {
            self.active = None;
        }
        let (result, output) = if let Some((_, watcher)) = self.active.as_mut() {
            (watcher.update(source, self.stop.clone()).await, watcher.output_path.clone())
        } else {
            let output = project.join("watch-output.pdf");
            let (watcher, result) = Watcher::start(
                &self.config.typst_path,
                &self.common_args(project),
                project,
                project.join("scanconverter").join("main.typ"),
                output.clone(),
                source,
                self.stop.clone(),
            )
            .await?;
            self.active = Some((key, watcher));
            (result, output)
        };
        if matches!(result, Watched::Unavailable) {
            self.active = None;
            return None;
        }
        Some((result, output))
    }

    pub async fn compile(&mut self, request: Value) -> Value {
        let source = string(&request, "source").to_string();
        if source.len() > MAX_SOURCE_BYTES {
            return json!({
                "ok": false,
                "infrastructure": false,
                "error": "Il documento Typst supera il limite locale di 128 MB.",
                "diagnostics": [],
            });
        }
        let id = string(&request, "figureSetId").to_string();
        let diagnose = truthy(request.get("diagnoseOnly"));
        let requested = string(&request, "figureDigest").to_string();
        // Cache prima di tutto: alla riapertura di un libro evita sia Typst sia
        // il trasferimento delle figure.
        if !diagnose && !requested.is_empty() {
            if let Some(path) = self.cache_path(&source, &requested) {
                if let Some(size) = cache::hit(&path).await {
                    return cached_result(&path, size, false);
                }
            }
        }
        let figures = request.get("figures").and_then(Value::as_array);
        let project = match self.prepare_project(&id, figures).await {
            Ok(Some(project)) => project,
            Ok(None) => {
                return json!({
                    "ok": false,
                    "code": "UNKNOWN_FIGURE_SET",
                    "figureSetReady": false,
                    "infrastructure": false,
                    "error": "Le figure del progetto devono essere registrate nuovamente.",
                    "diagnostics": [],
                });
            }
            Err(error) => return infrastructure(error, Vec::new(), false),
        };
        let digest = if requested.is_empty() { self.figures.digest(&id) } else { requested };
        let cache_path = if diagnose { None } else { self.cache_path(&source, &digest) };
        if let Some(path) = &cache_path {
            if let Some(size) = cache::hit(path).await {
                return cached_result(path, size, true);
            }
        }
        if let Err(error) = tokio::fs::create_dir_all(&self.config.package_cache).await {
            return infrastructure(error.to_string(), Vec::new(), false);
        }

        if self.config.incremental_watch && !diagnose {
            match self.compile_incremental(&project, &digest, &source).await {
                Some((Watched::Ok { diagnostics, size }, output)) => {
                    return self.finish(output, size, diagnostics, cache_path, true).await;
                }
                Some((Watched::Failed { diagnostics, error }, _)) => return document_error(error, diagnostics),
                _ => {}
            }
        }

        // Ripiego affidabile (e diagnosi). Le diagnosi del correttore non
        // riscrivono main.typ: scatenerebbero il watcher.
        let request_id = uuid::Uuid::new_v4().to_string();
        let name = if diagnose { format!("diagnose-{request_id}.typ") } else { "main.typ".into() };
        let main = project.join("scanconverter").join(name);
        let output = project.join(format!("output-{request_id}.pdf"));
        if let Err(error) = tokio::fs::write(&main, &source).await {
            return infrastructure(error.to_string(), Vec::new(), true);
        }
        let mut args = vec!["compile".to_string()];
        args.extend(self.common_args(&project));
        args.push(main.to_string_lossy().into_owned());
        args.push(output.to_string_lossy().into_owned());
        let run = process::run(&self.config.typst_path, &args, &project, self.stop.clone()).await;
        if diagnose {
            let _ = tokio::fs::remove_file(&main).await;
        }
        let run = match run {
            Ok(run) => run,
            Err(error) => {
                return infrastructure(format!("Impossibile avviare Typst nativo: {error}"), Vec::new(), true)
            }
        };
        let diagnostics = diag::short_diagnostics(&run.stderr);
        if !run.success {
            let _ = tokio::fs::remove_file(&output).await;
            let trimmed = |s: &str| Some(s.trim().to_string()).filter(|s| !s.is_empty());
            let error = diagnostics
                .first()
                .cloned()
                .or_else(|| trimmed(&run.stderr))
                .or_else(|| trimmed(&run.stdout))
                .unwrap_or_else(|| "Errore di compilazione Typst.".into());
            return document_error(error, diagnostics);
        }
        let size = match tokio::fs::metadata(&output).await {
            Ok(meta) if meta.is_file() => meta.len(),
            Ok(_) => 0,
            Err(error) => {
                return infrastructure(format!("Typst non ha prodotto il PDF atteso: {error}"), diagnostics, true)
            }
        };
        if size == 0 {
            return infrastructure("Typst nativo ha prodotto un PDF vuoto.", diagnostics, true);
        }
        if diagnose {
            let _ = tokio::fs::remove_file(&output).await;
            return json!({ "ok": true, "figureSetReady": true, "diagnostics": diagnostics });
        }
        self.finish(output, size, diagnostics, cache_path, false).await
    }

    async fn finish(
        &self,
        output: PathBuf,
        size: u64,
        diagnostics: Vec<String>,
        cache_path: Option<PathBuf>,
        watched: bool,
    ) -> Value {
        if let Some(cached) = cache_path {
            // Se la cache non è scrivibile il PDF temporaneo resta valido.
            if let Ok(cached_size) = cache::store(&output, &cached).await {
                if !watched {
                    let _ = tokio::fs::remove_file(&output).await;
                }
                if let Some(root) = cached.parent() {
                    cache::prune(root, &cached).await;
                }
                return json!({
                    "ok": true,
                    "figureSetReady": true,
                    "diagnostics": diagnostics,
                    "pdfPath": cached.to_string_lossy(),
                    "size": cached_size,
                    "persistent": true,
                    "cacheHit": false,
                });
            }
        }
        json!({
            "ok": true,
            "figureSetReady": true,
            "diagnostics": diagnostics,
            "pdfPath": output.to_string_lossy(),
            "size": size,
        })
    }
}
