//! llama.cpp (`llama-server`): scelta del pacchetto, argomenti, file dei modelli e installazione.
//!
//! Niente Python, niente Ollama: l'app scarica il binario precompilato e i file
//! GGUF ufficiali e avvia llama-server su 127.0.0.1 con la parte visiva
//! (--mmproj) caricata esplicitamente.

use super::catalog::{base_name, Entry};
use super::download::{download, Expect};
use super::jobs::Cancel;
use super::slot::Progress;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const PREFERRED_PORT: u16 = 11500;
pub const SERVER_EXE: &str = "llama-server";

/// Il finale del nome del pacchetto per questa piattaforma, se ce n'è uno.
pub fn asset_suffix(platform: &str, arch: &str) -> Option<&'static str> {
    match (platform, arch) {
        ("darwin", "arm64") => Some("bin-macos-arm64"),
        ("darwin", "x64") => Some("bin-macos-x64"),
        // Solo per la prova completa su Linux.
        #[cfg(test)]
        ("linux-test", "x64") => Some("bin-ubuntu-x64"),
        _ => None,
    }
}

#[derive(Debug, PartialEq)]
pub struct Asset {
    pub tag: String,
    pub name: String,
    pub url: String,
    /// Impronta pubblicata da GitHub (`digest`), se c'è.
    pub sha256: Option<String>,
}

/// Dall'elenco delle release (anche pre-release: i binari stanno nei tag «bNNNN»,
/// mentre «latest» può non avere file) prende la più recente che ha il pacchetto.
pub fn pick_asset(releases: &Value, platform: &str, arch: &str) -> Option<Asset> {
    let suffix = asset_suffix(platform, arch)?;
    let list: Vec<&Value> = match releases.as_array() {
        Some(a) => a.iter().collect(),
        None => vec![releases],
    };
    let mut list: Vec<&Value> = list.into_iter().filter(|r| r["draft"] != true).collect();
    // Le date ISO di GitHub si ordinano come testo.
    let time = |r: &Value| {
        let date = r["published_at"].as_str().or(r["created_at"].as_str());
        date.unwrap_or_default().to_string()
    };
    list.sort_by_key(|r| std::cmp::Reverse(time(r)));
    list.into_iter().find_map(|r| {
        let asset = r["assets"].as_array()?.iter().find(|a| {
            let name = a["name"].as_str().unwrap_or_default();
            let stem = name
                .strip_suffix(".tar.gz")
                .or_else(|| name.strip_suffix(".zip"));
            stem.is_some_and(|s| s.ends_with(suffix))
        })?;
        Some(Asset {
            tag: r["tag_name"].as_str().unwrap_or_default().to_string(),
            name: base_name(asset["name"].as_str()?),
            url: asset["browser_download_url"].as_str()?.to_string(),
            sha256: asset["digest"]
                .as_str()
                .and_then(|d| d.strip_prefix("sha256:"))
                .map(str::to_string),
        })
    })
}

/// Numero di build dal tag («b12611» → 12611).
pub fn build_number(tag: &str) -> Option<u64> {
    let n = tag.strip_prefix('b')?;
    n.bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| n.parse().ok())
        .flatten()
}

pub fn needs_newer_server(entry: &Entry, tag: &str) -> bool {
    entry
        .min_build
        .is_some_and(|min| build_number(tag).map_or(true, |n| n < min))
}

pub fn endpoint(port: u16) -> String {
    format!("http://127.0.0.1:{port}/v1/chat/completions")
}

/// Con `cpu` la scheda grafica non si usa: ultima possibilità se il motore vi si blocca.
pub fn server_args(files: &ModelFiles, port: u16, ctx: u32, cpu: bool) -> Vec<String> {
    let text = |p: &Path| p.to_string_lossy().into_owned();
    let mut args: Vec<String> = vec![
        "-m".into(),
        text(&files.main),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string(),
        "-c".into(),
        ctx.to_string(),
        "-ngl".into(),
        if cpu { "0" } else { "99" }.into(),
    ];
    if cpu {
        args.extend(["--device".into(), "none".into()]);
        if files.mmproj.is_some() {
            args.push("--no-mmproj-offload".into());
        }
    }
    if let Some(p) = &files.mmproj {
        args.extend(["--mmproj".into(), text(p)]);
    }
    args.push("--jinja".into());
    if let Some(t) = &files.template {
        args.extend(["--chat-template-file".into(), text(t)]);
    }
    args
}

/// Le librerie stanno accanto al binario: la variabile è una rete di sicurezza.
pub fn environment(bin_dir: &Path) -> Vec<(OsString, OsString)> {
    let var = if cfg!(target_os = "macos") {
        "DYLD_LIBRARY_PATH"
    } else {
        "LD_LIBRARY_PATH"
    };
    let mut value = bin_dir.as_os_str().to_owned();
    if let Some(old) = std::env::var_os(var).filter(|v| !v.is_empty()) {
        value.push(":");
        value.push(old);
    }
    let mut env: Vec<_> = std::env::vars_os().filter(|(k, _)| k != var).collect();
    env.push((var.into(), value));
    env
}

/// «nome-00001-of-00003.gguf» → (base, parte, totale); `None` se il file è intero.
pub fn split_info(name: &str) -> Option<(String, u32, u32)> {
    let name = base_name(name);
    let cut = name.len().checked_sub(5)?;
    if !name.get(cut..)?.eq_ignore_ascii_case(".gguf") {
        return None;
    }
    let (rest, total) = name[..cut].rsplit_once("-of-")?;
    let (base, part) = rest.rsplit_once('-')?;
    let five =
        |s: &str| (s.len() == 5 && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok());
    Some((base.to_string(), five(part)??, five(total)??))
}

/// Dall'elenco dei file di un repository Hugging Face sceglie quelli del modello con
/// quella quantizzazione (tutte le parti, in ordine) e, se serve, la parte visiva.
pub fn pick_model_files(
    tree: &Value,
    quant: &str,
    mmproj: bool,
) -> Option<(Vec<String>, Option<String>)> {
    let files: Vec<&str> = tree
        .as_array()?
        .iter()
        .filter(|f| f["type"].as_str().unwrap_or("file") == "file")
        .filter_map(|f| f["path"].as_str())
        .filter(|p| p.to_lowercase().ends_with(".gguf"))
        .collect();
    let depth = |p: &str| p.split('/').count();
    let is_proj = |p: &str| p.to_lowercase().contains("mmproj");
    let q = quant.to_lowercase();
    let mut cands: Vec<&str> = files
        .iter()
        .copied()
        .filter(|p| !is_proj(p) && p.to_lowercase().contains(&q))
        .collect();
    cands.sort_by_key(|p| (depth(p), p.to_string()));
    let first = *cands.first()?;
    let main = match split_info(first) {
        None => vec![first.to_string()],
        Some((base, _, total)) => {
            let dir = &first[..first.len() - base_name(first).len()];
            let mut parts: Vec<(u32, String)> = cands
                .iter()
                .filter_map(|p| {
                    let (b, part, t) = split_info(p)?;
                    (b == base && t == total && p.starts_with(dir)).then(|| (part, p.to_string()))
                })
                .collect();
            parts.sort();
            if parts.len() != total as usize {
                return None; // parti mancanti
            }
            parts.into_iter().map(|(_, p)| p).collect()
        }
    };
    let mut proj = None;
    if mmproj {
        let mut projs: Vec<&str> = files.iter().copied().filter(|p| is_proj(p)).collect();
        projs.sort_by_key(|p| (!p.to_lowercase().contains("f16"), depth(p), p.to_string()));
        proj = Some(projs.first()?.to_string());
    }
    Some((main, proj))
}

/// Cartelle di llama.cpp sotto la radice.
pub struct Layout(pub PathBuf);

impl Layout {
    pub fn bin(&self) -> PathBuf {
        self.0.join("bin")
    }
    pub fn model(&self, id: &str) -> PathBuf {
        self.0.join("models").join(id)
    }
    pub fn version_file(&self) -> PathBuf {
        self.0.join("version.json")
    }
    pub fn pid_file(&self) -> PathBuf {
        self.0.join("llama-server.pid")
    }

    pub fn version(&self) -> Option<Value> {
        read_json(&self.version_file())
    }
    pub fn tag(&self) -> Option<String> {
        let tag = self.version()?["tag"].as_str()?.to_string();
        (!tag.is_empty()).then_some(tag)
    }

    pub fn server_path(&self) -> Option<PathBuf> {
        find_server(&self.bin().join(self.tag()?), 4)
    }

    /// File del modello già risolti: dal manifest, o dal catalogo per i modelli a file fissi.
    pub fn installed(&self, entry: &Entry) -> Option<ModelFiles> {
        let dir = self.model(&entry.id);
        let man = read_json(&dir.join("manifest.json"))
            .and_then(|v| Manifest::deserialize(v).ok())
            .or_else(|| {
                entry.files.as_ref()?;
                Some(Manifest {
                    main: entry.fixed_names(),
                    mmproj: entry.mmproj_file().map(str::to_string),
                    template: entry.template.clone(),
                })
            })?;
        let abs = |n: &String| dir.join(base_name(n));
        let parts: Vec<PathBuf> = man.main.iter().map(abs).collect();
        let files = ModelFiles {
            main: parts.first()?.clone(),
            mmproj: man.mmproj.as_ref().map(abs),
            template: man.template.as_ref().map(abs),
        };
        let extra = files.mmproj.iter().chain(&files.template);
        parts
            .iter()
            .chain(extra)
            .all(|f| f.exists())
            .then_some(files)
    }
}

pub struct ModelFiles {
    pub main: PathBuf,
    pub mmproj: Option<PathBuf>,
    pub template: Option<PathBuf>,
}

#[derive(Deserialize, Serialize)]
struct Manifest {
    main: Vec<String>,
    #[serde(default)]
    mmproj: Option<String>,
    #[serde(default)]
    template: Option<String>,
}

pub fn read_json(file: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()
}

fn find_server(dir: &Path, depth: u32) -> Option<PathBuf> {
    let entries: Vec<_> = std::fs::read_dir(dir).ok()?.flatten().collect();
    let is = |e: &std::fs::DirEntry, dir: bool| {
        e.file_type()
            .is_ok_and(|t| if dir { t.is_dir() } else { t.is_file() })
    };
    if let Some(e) = entries
        .iter()
        .find(|e| is(e, false) && e.file_name() == SERVER_EXE)
    {
        return Some(e.path());
    }
    if depth == 0 {
        return None;
    }
    entries
        .iter()
        .filter(|e| is(e, true))
        .find_map(|e| find_server(&e.path(), depth - 1))
}

/// Da dove si scarica (nei test è un server locale).
#[derive(Clone)]
pub struct Sources {
    pub releases_api: String,
    pub huggingface: String,
}

impl Default for Sources {
    fn default() -> Self {
        Sources {
            releases_api: "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=30"
                .into(),
            huggingface: "https://huggingface.co".into(),
        }
    }
}

fn disk(e: std::io::Error) -> String {
    format!("Errore nello scrivere su disco: {e}")
}

async fn command(program: &str, args: &[&Path], cancel: &Cancel) -> Result<(), String> {
    let child = tokio::process::Command::new(program)
        .args(args)
        .kill_on_drop(true)
        .output();
    let out = cancel
        .guard(child)
        .await?
        .map_err(|e| format!("{program}: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

async fn get_json(
    client: &reqwest::Client,
    url: &str,
    accept: &str,
    cancel: &Cancel,
) -> Result<Value, u16> {
    let req = client
        .get(url)
        .header("User-Agent", "ScanConverter")
        .header("Accept", accept)
        .timeout(Duration::from_secs(20));
    let res = cancel
        .guard(req.send())
        .await
        .map_err(|_| 0u16)?
        .map_err(|_| 0u16)?;
    let status = res.status();
    if !status.is_success() {
        return Err(status.as_u16());
    }
    res.json().await.map_err(|_| status.as_u16())
}

/// Scarica e scompatta l'ultimo llama.cpp (niente da fare se c'è già).
pub async fn install_server(
    client: reqwest::Client,
    layout: Layout,
    sources: Sources,
    platform: String,
    arch: String,
    progress: Progress,
    cancel: Cancel,
) -> Result<(), String> {
    if layout.server_path().is_some() {
        return Ok(());
    }
    let say =
        |pct: u64, text: String| progress(json!({ "stage": "server", "pct": pct, "text": text }));
    say(0, "cerco l’ultima versione del motore…".into());
    let releases = get_json(
        &client,
        &sources.releases_api,
        "application/vnd.github+json",
        &cancel,
    )
    .await
    .map_err(|s| format!("Impossibile leggere le versioni di llama.cpp (HTTP {s})."))?;
    let asset = pick_asset(&releases, &platform, &arch)
        .ok_or("Non trovo un pacchetto llama.cpp per questo computer.")?;
    let tag = base_name(&asset.tag);
    if tag.is_empty() || tag.starts_with('.') {
        return Err("Versione di llama.cpp non valida.".into());
    }
    let dir = layout.bin().join(&tag);
    let zip = layout.bin().join(&asset.name);
    let mut last = u64::MAX;
    let expect = Expect {
        sha256: asset.sha256.as_deref(),
        size: 0,
    };
    download(
        &client,
        &asset.url,
        &zip,
        expect,
        &cancel,
        &mut |got, total| {
            if total > 0 && got * 100 / total != last {
                last = got * 100 / total;
                say(last, format!("scarico il motore ({tag}): {last}%"));
            }
        },
    )
    .await?;
    say(100, "installo il motore…".into());
    let _ = tokio::fs::remove_dir_all(&dir).await;
    tokio::fs::create_dir_all(&dir).await.map_err(disk)?;
    let unpacked = if asset.name.to_lowercase().ends_with(".zip") {
        command(
            "ditto",
            &["-x".as_ref(), "-k".as_ref(), &zip, &dir],
            &cancel,
        )
        .await
    } else {
        command(
            "tar",
            &["-xzf".as_ref(), &zip, "-C".as_ref(), &dir],
            &cancel,
        )
        .await
    };
    let _ = tokio::fs::remove_file(&zip).await;
    unpacked?;
    let bin = find_server(&dir, 4).ok_or("Il pacchetto scaricato non contiene llama-server.")?;
    std::fs::set_permissions(&bin, std::os::unix::fs::PermissionsExt::from_mode(0o755))
        .map_err(disk)?;
    let _ = command(
        "xattr",
        &["-dr".as_ref(), "com.apple.quarantine".as_ref(), &dir],
        &cancel,
    )
    .await;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    let version = json!({ "tag": tag, "installedAt": now.map_or(0, |d| d.as_millis() as u64), "checked": true });
    std::fs::write(layout.version_file(), version.to_string()).map_err(disk)
}

fn url_path(path: &str) -> String {
    let keep = |b: u8| b.is_ascii_alphanumeric() || b"-_.!~*'()/".contains(&b);
    path.bytes()
        .map(|b| {
            if keep(b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

/// Scarica i file di un modello; il manifest si scrive per ultimo.
pub async fn install_model(
    client: reqwest::Client,
    layout: Layout,
    sources: Sources,
    entry: std::sync::Arc<Entry>,
    progress: Progress,
    cancel: Cancel,
) -> Result<(), String> {
    if layout.installed(&entry).is_some() {
        return Ok(());
    }
    // (percorsi nel repo, nomi locali del modello, parte visiva, template)
    let (remote, main, mmproj, template) = match &entry.files {
        Some(files) => (
            files.clone(),
            entry.fixed_names(),
            entry.mmproj_file().map(str::to_string),
            entry.template.clone(),
        ),
        None => {
            let url = format!(
                "{}/api/models/{}/tree/main?recursive=true",
                sources.huggingface, entry.repo
            );
            let tree = get_json(&client, &url, "application/json", &cancel)
                .await
                .map_err(|s| {
                    format!(
                        "Non trovo il modello «{}» su Hugging Face ({}, HTTP {s}).",
                        entry.label, entry.repo
                    )
                })?;
            let quant = entry.quant.as_deref().unwrap_or_default();
            let (main, proj) =
                pick_model_files(&tree, quant, entry.wants_mmproj()).ok_or_else(|| {
                    let vision = if entry.wants_mmproj() {
                        " (con parte visiva)"
                    } else {
                        ""
                    };
                    format!(
                        "Nel repository {} non trovo i file {quant}{vision}.",
                        entry.repo
                    )
                })?;
            (main.clone(), main, proj, None)
        }
    };
    let mut jobs: Vec<(&str, &str)> = remote
        .iter()
        .map(String::as_str)
        .zip(main.iter().map(String::as_str))
        .collect();
    for extra in mmproj.iter().chain(&template) {
        jobs.push((extra, extra));
    }
    let count = jobs.len() as u64;
    for (i, (repo_path, local)) in (1u64..).zip(&jobs) {
        let dest = layout.model(&entry.id).join(base_name(local));
        if dest.exists() {
            continue;
        }
        let stage = if mmproj.as_deref() == Some(*local) {
            "mmproj"
        } else {
            "model"
        };
        let url = format!(
            "{}/{}/resolve/main/{}",
            sources.huggingface,
            entry.repo,
            url_path(repo_path)
        );
        let mut last = u64::MAX;
        download(
            &client,
            &url,
            &dest,
            Expect::default(),
            &cancel,
            &mut |got, total| {
                if total > 0 && got * 100 / total != last {
                    last = got * 100 / total;
                    let pct = (((i - 1) * 100 + last) as f64 / count as f64).round() as u64;
                    let text = format!("scarico {} ({i}/{count}): {last}%", entry.label);
                    progress(json!({ "id": entry.id, "stage": stage, "pct": pct, "text": text }));
                }
            },
        )
        .await?;
    }
    let dir = layout.model(&entry.id);
    std::fs::create_dir_all(&dir).map_err(disk)?;
    let manifest = Manifest {
        main: main.iter().map(|n| base_name(n)).collect(),
        mmproj: mmproj.as_deref().map(base_name),
        template,
    };
    let text = serde_json::to_string(&manifest).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("manifest.json"), text).map_err(disk)
}
