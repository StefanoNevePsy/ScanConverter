//! Neutrino 2 (Fermion Research) con il suo motore accelerato per Apple Silicon.
//!
//! L'app installa tutto da sé, senza Terminale: `uv` (versione fissa, con
//! impronta controllata), un Python gestito da uv, un ambiente virtuale con
//! `fermion-research` e i pesi. Tutto sta in <llamacpp>/fermion/, così
//! «Elimina» libera tutto in un colpo.

use super::download::{free_bytes, gb, size_of, Expect};
use super::jobs::Cancel;
use super::slot::Progress;
use base64::Engine;
use futures_util::future::BoxFuture;
use rand::RngCore;
use serde_json::{json, Value};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const FERMION_VERSION: &str = "0.3.40";
/// Nessuna dipendenza pubblicata dopo questa data: stessa installazione per tutti.
const EXCLUDE_NEWER: &str = "2026-12-27T00:00:00Z";
const PYTHON_VERSION: &str = "3.12";
pub const UV_VERSION: &str = "0.14.0";
const UV_URL: &str = "https://files.pythonhosted.org/packages/4f/b6/53273f03693939d28b735d44d37dadd578187efefab8f91e1b3fdfb5dbfe/uv-0.14.0-py3-none-macosx_11_0_arm64.whl";
const UV_SHA256: &str = "facb765f1064d5831935155ff350e181a691aeb57671edac3df03e4fc19c43ee";
pub const NEUTRINO_ID: &str = "neutrino-2";
/// Porta fissa: le altre app devono poterci contare.
pub const NEUTRINO_PORT: u16 = 11510;
pub const NEUTRINO_BASE_URL: &str = "http://127.0.0.1:11510/v1";
pub const KEY_ENV: &str = "SCANCONVERTER_FERMION_KEY";
/// La chiave passa per l'ambiente e si aggiunge agli argomenti dentro Python:
/// così non compare nell'elenco dei processi.
pub const SHIM: &str = "import os, sys\nsys.argv = [\"fermion\", *sys.argv[1:], \"--api-key\", os.environ.pop(\"SCANCONVERTER_FERMION_KEY\")]\nfrom fermion.cli import main\nmain()";

/// Nomi e impronte come in fermion/_neutrino2/profiles.py e models.
#[derive(Clone)]
pub struct Weight {
    pub file: String,
    pub repo: String,
    pub size: u64,
    pub sha256: String,
}

pub fn weights() -> Vec<Weight> {
    let w = |file: &str, repo: &str, size, sha256: &str| Weight {
        file: file.into(),
        repo: repo.into(),
        size,
        sha256: sha256.into(),
    };
    vec![
        w(
            "neutrino-2-mac.weights",
            "FermionResearch/Neutrino-2",
            4_841_920_896,
            "08112f22b4d24b6e71f2ea0b5f7dc01f086deab90045c36d524f78ea3a92e1e2",
        ),
        w(
            "neutrino-2-draft-mac-v4.weights",
            "FermionResearch/Neutrino-2-Draft",
            137_539_456,
            "3e9c7f4fd60bd39d76e811ddfdb32371c8b693ee0a0947aad8f2c3b00f40ac69",
        ),
    ]
}

/// Neutrino gira solo su Mac con chip Apple e macOS 15 o successivo (Darwin 24).
/// Ritorna il motivo se non è supportato, altrimenti la stringa vuota.
pub fn support_error(platform: &str, arch: &str, release: &str) -> &'static str {
    if platform != "darwin" || arch != "arm64" {
        return "Neutrino 2 gira solo sui Mac con chip Apple.";
    }
    let major: u32 = release
        .split('.')
        .next()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if major < 24 {
        return "Neutrino 2 richiede macOS 15 o successivo (consigliato macOS 26).";
    }
    ""
}

/// Argomenti di `fermion` (senza la chiave): ogni opzione è un elemento a sé.
pub fn serve_args() -> Vec<String> {
    let port = NEUTRINO_PORT.to_string();
    [
        "serve",
        NEUTRINO_ID,
        "--host",
        "127.0.0.1",
        "--port",
        &port,
        "--ctx",
        "32k",
        "--max-new-ceiling",
        "8192",
        "--served-model-name",
        NEUTRINO_ID,
    ]
    .map(String::from)
    .to_vec()
}

pub struct FermionPaths {
    pub dir: PathBuf,
    pub uv: PathBuf,
    pub venv: PathBuf,
    pub python: PathBuf,
    pub models: PathBuf,
    pub manifest: PathBuf,
    pub pid: PathBuf,
}

impl FermionPaths {
    pub fn new(dir: &Path) -> Self {
        FermionPaths {
            dir: dir.to_path_buf(),
            uv: dir.join("uv").join(format!("uv-{UV_VERSION}")),
            venv: dir.join("venv"),
            python: dir.join("venv/bin/python"),
            models: dir.join("home/models"),
            manifest: dir.join("manifest.json"),
            pid: dir.join("server.pid"),
        }
    }
}

/// Ambiente isolato: niente scritto fuori dalla cartella, niente ereditato dalle installazioni dell'utente.
pub fn environment(
    dir: &Path,
    base: impl IntoIterator<Item = (OsString, OsString)>,
) -> Vec<(OsString, OsString)> {
    const DROP: [&str; 10] = [
        "UV_",
        "PIP_",
        "PYTHON",
        "FERMION_",
        "COLLIDER_",
        "HF_",
        "HUGGING",
        "VIRTUAL_ENV",
        "CONDA",
        "N2_",
    ];
    let mut env: Vec<(OsString, OsString)> = base
        .into_iter()
        .filter(|(k, _)| {
            let k = k.to_string_lossy();
            !DROP
                .iter()
                .chain(&["TRANSFORMERS_"])
                .any(|p| k.starts_with(p))
        })
        .collect();
    let mut set = |k: &str, v: OsString| env.push((k.into(), v));
    let at = |sub: &str| dir.join(sub).into_os_string();
    set("UV_CACHE_DIR", at("uv-cache"));
    set("UV_PYTHON_INSTALL_DIR", at("python"));
    set("UV_PYTHON_BIN_DIR", at("python-bin"));
    set("UV_PYTHON_INSTALL_BIN", "0".into());
    set("UV_TOOL_DIR", at("tools"));
    set("UV_PYTHON_PREFERENCE", "only-managed".into());
    set("UV_NO_CONFIG", "1".into());
    set("FERMION_HOME", at("home"));
    set("FERMION_MODEL_DIR", at("home/models"));
    set("FERMION_CACHE_DIR", at("cache"));
    set("HF_HOME", at("hf"));
    set("HF_HUB_DISABLE_TELEMETRY", "1".into());
    set("FERMION_NO_UPDATE_CHECK", "1".into());
    set("FERMION_NO_REQUEST_LOG", "1".into());
    // Testi clinici: niente copie dei prompt o delle conversazioni su disco.
    set("COLLIDER_NO_PREFIX_CACHE", "1".into());
    set("FERMION_CONV_SPILL_GB", "0".into());
    env
}

/// Installato solo se il manifesto (scritto per ultimo) c'è e i file pure.
pub fn is_installed(dir: &Path, weights: &[Weight]) -> bool {
    let p = FermionPaths::new(dir);
    let manifest: Option<Value> = std::fs::read_to_string(&p.manifest)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok());
    manifest.is_some_and(|m| m["version"] == FERMION_VERSION)
        && p.python.exists()
        && weights
            .iter()
            .all(|w| size_of(&p.models.join(&w.file)) == Some(w.size))
}

/// Ciò che l'installazione chiede al mondo (nei test è finto).
pub trait Tools: Send + Sync {
    fn download<'a>(
        &'a self,
        url: &'a str,
        dest: &'a Path,
        expect: Expect<'a>,
        cancel: &'a Cancel,
        on_bytes: &'a mut (dyn FnMut(u64, u64) + Send),
    ) -> BoxFuture<'a, Result<(), String>>;

    fn run<'a>(
        &'a self,
        cmd: &'a Path,
        args: Vec<OsString>,
        env: Option<&'a [(OsString, OsString)]>,
        cwd: Option<&'a Path>,
        cancel: &'a Cancel,
    ) -> BoxFuture<'a, Result<(), String>>;
}

fn disk(e: std::io::Error) -> String {
    format!("Errore nello scrivere su disco: {e}")
}

/// Installazione riprendibile; una sola alla volta (ci pensa chi la chiama).
pub async fn install(
    dir: &Path,
    tools: &dyn Tools,
    weights: &[Weight],
    progress: &Progress,
    cancel: &Cancel,
) -> Result<(), String> {
    let p = FermionPaths::new(dir);
    let env = environment(dir, std::env::vars_os());
    let step = |text: &str| {
        cancel.check()?;
        progress(json!({ "id": NEUTRINO_ID, "stage": "runtime", "pct": 0, "text": text }));
        Ok::<(), String>(())
    };
    std::fs::create_dir_all(&p.models).map_err(disk)?;
    let _ = std::fs::remove_file(&p.manifest);
    let missing: Vec<&Weight> = weights
        .iter()
        .filter(|w| size_of(&p.models.join(&w.file)) != Some(w.size))
        .collect();
    let needed: u64 = missing.iter().fold(1_000_000_000, |n, w| {
        let have = size_of(&p.models.join(format!("{}.part", w.file))).unwrap_or(0);
        n + w.size.saturating_sub(have)
    });
    if let Some(free) = free_bytes(dir).filter(|free| *free < needed) {
        return Err(format!(
            "Spazio insufficiente: servono circa {}, liberi {}.",
            gb(needed),
            gb(free)
        ));
    }

    if !p.uv.exists() {
        step("scarico l’installatore (uv)…")?;
        let whl = dir.join("uv/uv.whl");
        let expect = Expect {
            sha256: Some(UV_SHA256),
            size: 0,
        };
        tools
            .download(UV_URL, &whl, expect, cancel, &mut |_, _| {})
            .await?;
        let unpacked = dir.join("uv/unpacked");
        let _ = tokio::fs::remove_dir_all(&unpacked).await;
        let args = vec![
            "-x".into(),
            "-k".into(),
            whl.clone().into(),
            unpacked.clone().into(),
        ];
        tools
            .run(Path::new("ditto"), args, None, None, cancel)
            .await?;
        let bin = unpacked.join(format!("uv-{UV_VERSION}.data/scripts/uv"));
        std::fs::set_permissions(&bin, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .map_err(disk)?;
        std::fs::rename(&bin, &p.uv).map_err(disk)?;
        let _ = tokio::fs::remove_dir_all(&unpacked).await;
        let _ = std::fs::remove_file(&whl);
        let args = vec![
            "-dr".into(),
            "com.apple.quarantine".into(),
            p.uv.clone().into(),
        ];
        let _ = tools
            .run(Path::new("xattr"), args, None, None, cancel)
            .await;
    }

    let run = |cmd: PathBuf, args: Vec<OsString>| {
        let env = &env;
        async move { tools.run(&cmd, args, Some(env), Some(dir), cancel).await }
    };
    let words = |a: &[&str]| a.iter().map(OsString::from).collect::<Vec<_>>();
    step("installo Python…")?;
    run(p.uv.clone(), words(&["python", "install", PYTHON_VERSION])).await?;
    let _ = tokio::fs::remove_dir_all(&p.venv).await;
    let mut args = words(&["venv", "--python", PYTHON_VERSION]);
    args.push(p.venv.clone().into());
    run(p.uv.clone(), args).await?;
    step("installo il motore di Neutrino…")?;
    let mut args = words(&["pip", "install", "--python"]);
    args.push(p.python.clone().into());
    args.extend(words(&[
        "--only-binary",
        ":all:",
        "--exclude-newer",
        EXCLUDE_NEWER,
    ]));
    args.push(format!("fermion-research=={FERMION_VERSION}").into());
    run(p.uv.clone(), args).await?;
    run(p.python.clone(), words(&["-I", "-c", "import fermion.cli"])).await?;
    let _ = tokio::fs::remove_dir_all(dir.join("uv-cache")).await;

    let total: u64 = weights.iter().map(|w| w.size).sum();
    let mut done = total - missing.iter().map(|w| w.size).sum::<u64>();
    for w in missing {
        cancel.check()?;
        let url = format!("https://huggingface.co/{}/resolve/main/{}", w.repo, w.file);
        let expect = Expect {
            sha256: Some(&w.sha256),
            size: w.size,
        };
        let mut last = u64::MAX;
        let mut on_bytes = |got: u64, _: u64| {
            let pct = (done + got) * 100 / total.max(1);
            if pct != last {
                last = pct;
                let text = format!(
                    "scarico Neutrino 2: {pct}% ({} di {})",
                    gb(done + got),
                    gb(total)
                );
                progress(
                    json!({ "id": NEUTRINO_ID, "stage": "model", "pct": pct.min(99), "text": text }),
                );
            }
        };
        tools
            .download(&url, &p.models.join(&w.file), expect, cancel, &mut on_bytes)
            .await?;
        done += w.size;
    }

    cancel.check()?;
    let tmp = p.dir.join("manifest.json.tmp");
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    let manifest = json!({ "version": FERMION_VERSION, "installedAt": now.map_or(0, |d| d.as_millis() as u64) });
    std::fs::write(&tmp, manifest.to_string()).map_err(disk)?;
    std::fs::rename(&tmp, &p.manifest).map_err(disk)?;
    progress(
        json!({ "id": NEUTRINO_ID, "stage": "done", "pct": 100, "text": "Neutrino 2 installato." }),
    );
    Ok(())
}

fn valid_key(key: &str) -> bool {
    key.strip_prefix("sc-").is_some_and(|rest| {
        rest.len() >= 24
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// Chiave casuale, generata una volta e tenuta leggibile solo dall'utente.
pub fn load_api_key(file: &Path) -> Result<String, String> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    if let Ok(text) = std::fs::read_to_string(file) {
        let key = text.trim();
        if valid_key(key) {
            return Ok(key.to_string());
        }
    }
    let mut bytes = [0u8; 24];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    let key = format!(
        "sc-{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    );
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(disk)?;
    }
    let mut out = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(file)
        .map_err(disk)?;
    out.set_permissions(std::fs::Permissions::from_mode(0o600))
        .map_err(disk)?;
    out.write_all(key.as_bytes()).map_err(disk)?;
    Ok(key)
}
