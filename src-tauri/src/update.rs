//! Aggiornamento in-app: l'ultima Release di GitHub, scaricata e scambiata a
//! mano (l'app non è notarizzata).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

const REPO: &str = "StefanoNevePsy/ScanConverter";
const AGENT: &str = "ScanConverter-Updater";

type Version = [u64; 3];

/// `^v?X.Y.Z` (il resto si ignora).
pub fn parse_version(text: &str) -> Option<Version> {
    let text = text.trim();
    let mut parts = text.strip_prefix('v').unwrap_or(text).splitn(3, '.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let rest = parts.next()?;
    let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
    Some([major, minor, rest[..end].parse().ok()?])
}

/// Solo i tag `vX.Y.Z` esatti.
fn release_version(tag: &str) -> Option<Version> {
    let bare = tag.strip_prefix('v')?;
    let exact = bare.split('.').count() == 3
        && bare.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    exact.then(|| parse_version(bare)).flatten()
}

fn show(version: Version) -> String {
    format!("{}.{}.{}", version[0], version[1], version[2])
}

/// `ScanConverter-<versione>-<arch>-app.tar.gz`. Le vecchie app Electron
/// cercano uno `.zip` e non lo vedono. Su Apple Silicon va bene anche x64
/// (Rosetta), non il contrario.
pub fn pick_asset(assets: &Value, arch: &str) -> Option<Value> {
    let list = assets.as_array()?;
    let find = |wanted: &str| {
        let suffix = format!("-{wanted}-app.tar.gz");
        list.iter().find(|a| {
            a["name"]
                .as_str()
                .is_some_and(|n| n.starts_with("ScanConverter-") && n.ends_with(&suffix) && !n.contains('/'))
        })
    };
    let found = find(arch).or_else(|| (arch == "arm64").then(|| find("x64")).flatten())?;
    Some(json!({
        "name": found["name"],
        "url": found["browser_download_url"],
        "size": found["size"].as_u64().unwrap_or(0),
    }))
}

/// La più alta release (anche di prova) con un file per questo computer.
pub fn choose(releases: &Value, current: &str, arch: &str) -> Value {
    let (Some(here), Some(list)) = (parse_version(current), releases.as_array()) else {
        return json!({ "available": false, "current": current, "error": "Versione non riconosciuta." });
    };
    let mut candidates: Vec<(Version, &Value)> = list
        .iter()
        .filter(|r| r["draft"] != true)
        .filter_map(|r| Some((release_version(r["tag_name"].as_str()?)?, r)))
        .collect();
    candidates.sort_by_key(|c| std::cmp::Reverse(c.0));
    let Some(&(top, _)) = candidates.first() else {
        return json!({ "available": false, "current": current });
    };
    if top <= here {
        return json!({ "available": false, "current": current, "latest": show(top) });
    }
    let text = |v: &Value, max: usize| v.as_str().unwrap_or_default().chars().take(max).collect::<String>();
    for (version, release) in candidates.into_iter().take_while(|c| c.0 > here) {
        let Some(asset) = pick_asset(&release["assets"], arch) else { continue };
        return json!({
            "available": true,
            "current": current,
            "latest": show(version),
            "prerelease": release["prerelease"] == true,
            "name": text(&release["name"], 200),
            "notes": text(&release["body"], 1500),
            "asset": asset,
        });
    }
    json!({
        "available": false,
        "current": current,
        "latest": show(top),
        "error": "Nessun file adatto a questo computer nella release.",
    })
}

fn arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    }
}

/// Il bundle `.app` che contiene l'eseguibile, se è un'app installata.
fn bundle_of(executable: &str) -> Option<&str> {
    executable.find(".app/Contents/MacOS/").map(|i| &executable[..i + 4])
}

fn client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder().user_agent(AGENT).connect_timeout(Duration::from_secs(30)).build()
}

async fn fetch_releases() -> Result<Value, Option<u16>> {
    let response = client()
        .map_err(|_| None)?
        .get(format!("https://api.github.com/repos/{REPO}/releases?per_page=30"))
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(|_| None)?;
    if !response.status().is_success() {
        return Err(Some(response.status().as_u16()));
    }
    response.json().await.map_err(|_| None)
}

async fn check(app: &AppHandle) -> Value {
    let current = app.package_info().version.to_string();
    let executable = std::env::current_exe().unwrap_or_default();
    if bundle_of(&executable.to_string_lossy()).is_none() {
        return json!({ "available": false, "dev": true, "current": current });
    }
    let failed = |error: String| json!({ "available": false, "current": current, "error": error });
    match fetch_releases().await {
        Ok(releases) => choose(&releases, &current, arch()),
        Err(Some(status)) => failed(format!("GitHub ha risposto {status}.")),
        Err(None) => failed("Impossibile controllare gli aggiornamenti: sei online?".into()),
    }
}

async fn download(app: &AppHandle, asset: &Value) -> Result<(PathBuf, PathBuf), String> {
    let fail = |e: &dyn std::fmt::Display| e.to_string();
    let dir = std::env::temp_dir().join("scanconverter-update");
    let _ = tokio::fs::remove_dir_all(&dir).await;
    tokio::fs::create_dir_all(&dir).await.map_err(|e| fail(&e))?;
    let name = asset["name"].as_str().and_then(|n| Path::new(n).file_name()).ok_or("nome non valido")?;
    let file = dir.join(name);
    let url = asset["url"].as_str().ok_or("indirizzo mancante")?;
    let response = client().map_err(|e| fail(&e))?.get(url).send().await.map_err(|e| fail(&e))?;
    if !response.status().is_success() {
        return Err(format!("Download non riuscito ({}).", response.status().as_u16()));
    }
    let expected = asset["size"].as_u64().unwrap_or(0);
    let total = response.content_length().filter(|&n| n > 0).unwrap_or(expected);
    let mut out = tokio::fs::File::create(&file).await.map_err(|e| fail(&e))?;
    let mut stream = response.bytes_stream();
    let (mut received, mut last) = (0u64, None::<Instant>);
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| fail(&e))?;
        out.write_all(&chunk).await.map_err(|e| fail(&e))?;
        received += chunk.len() as u64;
        if last.map_or(true, |t| t.elapsed() > Duration::from_millis(150)) {
            last = Some(Instant::now());
            let pct = if total > 0 { (received as f64 / total as f64 * 100.0).min(100.0) } else { 0.0 };
            let _ = app.emit("update-progress", json!({ "pct": pct, "received": received, "total": total }));
        }
    }
    out.flush().await.map_err(|e| fail(&e))?;
    let total = if total > 0 { total } else { received };
    let _ = app.emit("update-progress", json!({ "pct": 100, "received": received, "total": total }));
    Ok((dir, file))
}

pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Prima si copia accanto, poi si scambia: se la copia fallisce la versione
/// installata resta intatta.
pub fn swap_script(pid: u32, new_app: &str, target: &str) -> String {
    [
        "#!/bin/sh".to_string(),
        format!("PID={pid}"),
        format!("NEW={}", shell_quote(new_app)),
        format!("TARGET={}", shell_quote(target)),
        "while kill -0 \"$PID\" 2>/dev/null; do sleep 0.5; done".into(),
        "if ditto \"$NEW\" \"$TARGET.new\" && rm -rf \"$TARGET\" && mv \"$TARGET.new\" \"$TARGET\"; then".into(),
        "  xattr -dr com.apple.quarantine \"$TARGET\" 2>/dev/null".into(),
        "  open \"$TARGET\"".into(),
        "else".into(),
        "  open -R \"$NEW\"".into(),
        "fi".into(),
        String::new(),
    ]
    .join("\n")
}

fn writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".scanconverter-{}", uuid::Uuid::new_v4()));
    let ok = std::fs::File::create(&probe).is_ok();
    let _ = std::fs::remove_file(probe);
    ok
}

async fn install_mac(app: &AppHandle, dir: &Path, archive: &Path) -> Result<(), String> {
    let extracted = dir.join("app");
    std::fs::create_dir_all(&extracted).map_err(|e| e.to_string())?;
    let output = Command::new("/usr/bin/tar")
        .arg("-xzf")
        .arg(archive)
        .arg("-C")
        .arg(&extracted)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }
    let new_app = std::fs::read_dir(&extracted)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.extension().is_some_and(|x| x == "app"))
        .ok_or("Nel pacchetto scaricato non c’è nessuna app.")?;
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    let fallback = "/Applications/ScanConverter.app";
    let current = bundle_of(&executable.to_string_lossy()).unwrap_or(fallback).to_string();
    let target = match Path::new(&current).parent() {
        Some(parent) if writable(parent) => current.clone(),
        _ => fallback.to_string(),
    };
    let script = dir.join("install.sh");
    let body = swap_script(std::process::id(), &new_app.to_string_lossy(), &target);
    std::fs::write(&script, body).map_err(|e| e.to_string())?;
    let mut command = std::process::Command::new("/bin/sh");
    command.arg(&script).stdin(std::process::Stdio::null());
    command.stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    // Gruppo a parte: lo script sopravvive alla chiusura dell'app.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    command.spawn().map_err(|e| e.to_string())?;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        // Uscita ordinata: stessa strada di «Esci».
        app.exit(0);
    });
    Ok(())
}

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Value {
    check(&app).await
}

static INSTALLING: AtomicBool = AtomicBool::new(false);

async fn install(app: &AppHandle) -> Result<(), String> {
    let info = check(app).await;
    if info["dev"] == true {
        return Err("Gli aggiornamenti funzionano solo nell’app installata.".into());
    }
    if info["available"] != true {
        return Err(info["error"].as_str().unwrap_or("Nessun aggiornamento disponibile.").into());
    }
    if !cfg!(target_os = "macos") {
        return Err("Aggiornamento automatico non disponibile su questo sistema.".into());
    }
    let (dir, file) = download(app, &info["asset"])
        .await
        .map_err(|e| format!("Download non riuscito: {e}"))?;
    install_mac(app, &dir, &file).await.map_err(|e| format!("Installazione non riuscita: {e}"))
}

#[tauri::command]
pub async fn update_install(app: AppHandle) -> Value {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return json!({ "ok": false, "error": "Aggiornamento già in corso." });
    }
    let result = install(&app).await;
    INSTALLING.store(false, Ordering::SeqCst);
    match result {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, names: &[&str]) -> Value {
        let assets: Vec<Value> = names
            .iter()
            .map(|n| json!({ "name": n, "browser_download_url": format!("https://x/{n}"), "size": 1 }))
            .collect();
        json!({ "tag_name": tag, "draft": false, "prerelease": true, "assets": assets, "name": tag, "body": "note" })
    }

    #[test]
    fn versioni() {
        assert_eq!(parse_version("v0.1.12"), Some([0, 1, 12]));
        assert_eq!(parse_version("0.1.3-beta"), Some([0, 1, 3]));
        assert_eq!(parse_version("1.2"), None);
        assert_eq!(release_version("v1.2.3-x"), None);
        assert_eq!(release_version("mac-1"), None);
    }

    #[test]
    fn asset_solo_app_tar_gz() {
        let r = release("v0.1.2", &["ScanConverter-0.1.2-arm64-mac.zip", "ScanConverter-0.1.2-arm64.dmg"]);
        assert_eq!(pick_asset(&r["assets"], "arm64"), None);
        let r = release("v0.1.2", &["ScanConverter-0.1.2-x64-app.tar.gz"]);
        assert!(pick_asset(&r["assets"], "arm64").is_some());
        let r = release("v0.1.2", &["ScanConverter-0.1.2-arm64-app.tar.gz"]);
        assert_eq!(pick_asset(&r["assets"], "x64"), None);
    }

    #[test]
    fn sceglie_la_piu_alta_adatta() {
        let releases = json!([
            release("v0.1.5", &["ScanConverter-0.1.5-arm64-app.tar.gz"]),
            release("v0.1.10", &["ScanConverter-Setup-0.1.10.exe"]),
            release("v0.1.9", &["ScanConverter-0.1.9-arm64-app.tar.gz"]),
        ]);
        let found = choose(&releases, "0.1.4", "arm64");
        assert_eq!((found["available"].clone(), found["latest"].clone()), (json!(true), json!("0.1.9")));
        let current = json!({ "available": false, "current": "0.1.10", "latest": "0.1.10" });
        assert_eq!(choose(&releases, "0.1.10", "arm64"), current);
        let none = choose(&releases, "0.1.9", "arm64");
        assert_eq!(none["error"], "Nessun file adatto a questo computer nella release.");
        assert_eq!(choose(&json!([]), "0.1.0", "arm64"), json!({ "available": false, "current": "0.1.0" }));
    }

    #[test]
    fn script_e_bundle() {
        let script = swap_script(7, "/t/l'app.app", "/Applications/ScanConverter.app");
        assert!(script.contains("NEW='/t/l'\\''app.app'"));
        assert_eq!(bundle_of("/A/S.app/Contents/MacOS/s"), Some("/A/S.app"));
        assert_eq!(bundle_of("/home/target/debug/s"), None);
    }
}
