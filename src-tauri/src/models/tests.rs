//! Porting di tests/neutrino.test.js e tests/llamacpp.test.js, più la prova completa.

use super::catalog::{self, Entry};
use super::download::{download, Expect};
use super::fermion::{self, FermionPaths, Tools};
use super::jobs::{lock, Cancel, Jobs};
use super::llamacpp::{self, ModelFiles, Sources};
use super::manager::{Machine, Manager, Paths};
use super::proc::ProcHandle;
use super::slot::{Info, Launcher, OnSpawn, Progress, Slot, Timing};
use futures_util::future::{BoxFuture, FutureExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

const fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

async fn tick(n: u64) {
    tokio::time::sleep(ms(n)).await;
}

fn sha(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn quiet() -> Progress {
    Arc::new(|_| {})
}

// --- Funzioni pure ---

#[test]
fn supporto_neutrino_solo_mac_apple_con_macos_15() {
    assert_eq!(fermion::support_error("darwin", "arm64", "24.0.0"), "");
    assert_eq!(fermion::support_error("darwin", "arm64", "25.1.0"), "");
    assert!(fermion::support_error("darwin", "arm64", "23.6.0").contains("macOS 15"));
    assert!(fermion::support_error("darwin", "x64", "24.0.0").contains("chip Apple"));
    assert!(!fermion::support_error("win32", "x64", "10.0").is_empty());
}

#[test]
fn argomenti_neutrino_e_ambiente_isolato() {
    let a = fermion::serve_args();
    assert_eq!(&a[..2], ["serve", "neutrino-2"]);
    for (flag, value) in [
        ("--host", "127.0.0.1"),
        ("--port", "11510"),
        ("--ctx", "32k"),
        ("--max-new-ceiling", "8192"),
    ] {
        let i = a.iter().position(|x| x == flag).unwrap();
        assert_eq!(a[i + 1], value);
    }
    assert!(!a.iter().any(|x| x == "--api-key" || x.contains('=')));
    assert!(fermion::SHIM.contains("--api-key") && fermion::SHIM.contains(fermion::KEY_ENV));
    assert!(fermion::NEUTRINO_BASE_URL.contains(&fermion::NEUTRINO_PORT.to_string()));
    let base = [("HF_TOKEN", "t"), ("PYTHONPATH", "p"), ("PATH", "/bin")]
        .map(|(k, v)| (k.into(), v.into()));
    let env = fermion::environment(Path::new("/x"), base);
    let get = |k: &str| env.iter().find(|e| e.0 == *k).map(|e| e.1.clone());
    assert_eq!(get("HF_TOKEN"), None);
    assert_eq!(get("PYTHONPATH"), None);
    assert_eq!(get("PATH"), Some("/bin".into()));
    assert_eq!(get("FERMION_HOME"), Some("/x/home".into()));
    assert_eq!(get("COLLIDER_NO_PREFIX_CACHE"), Some("1".into()));
}

#[test]
fn chiave_generata_una_volta_e_riservata() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("key");
    let key = fermion::load_api_key(&file).unwrap();
    assert!(key.starts_with("sc-") && key.len() == 35);
    assert_eq!(fermion::load_api_key(&file).unwrap(), key);
    assert_eq!(
        std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o600
    );
}

fn release(tag: &str, date: &str, names: &[&str]) -> Value {
    let assets: Vec<Value> = names
        .iter()
        .map(|n| json!({ "name": n, "browser_download_url": format!("https://x/{tag}/{n}") }))
        .collect();
    json!({ "tag_name": tag, "published_at": date, "assets": assets })
}

#[test]
fn asset_la_release_piu_recente_con_il_pacchetto() {
    let list = json!([
        release("v1.1.1", "2026-12-10T00:00:00Z", &[]),
        release(
            "b12900",
            "2026-12-01T00:00:00Z",
            &["llama-b12900-bin-macos-arm64.tar.gz"]
        ),
        release(
            "b12977",
            "2026-12-09T00:00:00Z",
            &[
                "llama-b12977-bin-win-cpu-x64.zip",
                "llama-b12977-bin-macos-x64.tar.gz",
                "llama-b12977-bin-macos-arm64.tar.gz",
            ]
        ),
    ]);
    let a = llamacpp::pick_asset(&list, "darwin", "arm64").unwrap();
    assert_eq!(
        (a.tag.as_str(), a.name.as_str()),
        ("b12977", "llama-b12977-bin-macos-arm64.tar.gz")
    );
    assert_eq!(
        llamacpp::pick_asset(&list, "darwin", "x64").unwrap().name,
        "llama-b12977-bin-macos-x64.tar.gz"
    );
    assert!(llamacpp::pick_asset(&list, "win32", "x64").is_none());
    assert!(llamacpp::pick_asset(&json!({ "assets": [] }), "darwin", "arm64").is_none());
    assert!(llamacpp::asset_suffix("linux", "x64").is_none());
}

#[test]
fn catalogo_file_fissi_e_build_minima() {
    let all = catalog::all();
    assert!(all.len() >= 8);
    for m in all.iter().filter(|m| !m.is_fermion()) {
        let names = m.fixed_names();
        assert!(!names.is_empty(), "{} senza file fissi", m.id);
        assert!(names.iter().all(|n| n.ends_with(".gguf")), "{}", m.id);
    }
    let ink = catalog::find("inkling-2-mini-q2").unwrap();
    assert_eq!(ink.fixed_names(), ["Inkling-2-Mini-UD-Q2_K_XL.gguf"]);
    assert!(llamacpp::needs_newer_server(&ink, "b9000"));
    assert!(llamacpp::needs_newer_server(&ink, "v1.1.1"));
    assert!(!llamacpp::needs_newer_server(&ink, "b12611"));
    assert_eq!(llamacpp::build_number("b12977"), Some(12977));
    assert_eq!(llamacpp::build_number("v1.1.1"), None);
    let paddle = catalog::find(catalog::MODEL_ID).unwrap();
    assert!(paddle.wants_mmproj() && paddle.template.is_some());
}

#[test]
fn argomenti_llama_e_file_divisi() {
    let files = ModelFiles {
        main: "m".into(),
        mmproj: Some("p".into()),
        template: Some("t".into()),
    };
    let a = llamacpp::server_args(&files, 11501, 16384, false);
    assert!(["--mmproj", "--jinja", "127.0.0.1", "--chat-template-file"]
        .iter()
        .all(|x| a.iter().any(|y| y == x)));
    assert_eq!(
        a[a.iter().position(|x| x == "--port").unwrap() + 1],
        "11501"
    );
    assert_eq!(
        llamacpp::endpoint(11500),
        "http://127.0.0.1:11500/v1/chat/completions"
    );
    assert_eq!(
        llamacpp::split_info("X-UD-Q2_K_XL-00001-of-00003.gguf"),
        Some(("X-UD-Q2_K_XL".into(), 1, 3))
    );
    assert_eq!(llamacpp::split_info("X-Q4_K_M.gguf"), None);

    let tree = |paths: &[&str]| {
        Value::from(
            paths
                .iter()
                .map(|p| json!({ "path": p, "type": "file" }))
                .collect::<Vec<_>>(),
        )
    };
    let paths = [
        "M-UD-Q2_K_XL-00002-of-00002.gguf",
        "M-UD-Q2_K_XL-00001-of-00002.gguf",
        "M-UD-IQ3_XXS.gguf",
        "mmproj-F16.gguf",
        "mmproj-Q8_0.gguf",
        "README.md",
    ];
    let (main, proj) = llamacpp::pick_model_files(&tree(&paths), "UD-Q2_K_XL", false).unwrap();
    assert_eq!(main, [paths[1], paths[0]]);
    assert!(proj.is_none());
    let (_, proj) = llamacpp::pick_model_files(&tree(&paths), "UD-IQ3_XXS", true).unwrap();
    assert_eq!(proj.as_deref(), Some("mmproj-F16.gguf"));
    assert!(llamacpp::pick_model_files(&tree(&paths), "Q9", false).is_none());
    assert!(llamacpp::pick_model_files(&tree(&paths[1..]), "UD-Q2_K_XL", false).is_none());
    let light = tree(&[
        "L.BF16.gguf",
        "L.Q8_0.gguf",
        "L.mmproj-bf16.gguf",
        "L.mmproj-q8_0.gguf",
    ]);
    let (main, proj) = llamacpp::pick_model_files(&light, "Q8_0", true).unwrap();
    assert_eq!(
        (main[0].as_str(), proj.as_deref()),
        ("L.Q8_0.gguf", Some("L.mmproj-bf16.gguf"))
    );
}

#[tokio::test]
async fn lavori_uno_per_chiave_e_annullabili() {
    let jobs = Jobs::default();
    let slow = |cancel: Cancel| async move { cancel.guard(tick(5000)).await };
    let (a, b, ()) = tokio::join!(
        jobs.run("m", slow),
        jobs.run("m", |_| async { panic!("il secondo si aggancia al primo") }),
        async {
            tick(20).await;
            jobs.cancel_all().await;
        }
    );
    assert_eq!(a, Err(super::jobs::CANCELLED.to_string()));
    assert_eq!(a, b);
    assert!(jobs.current("m").is_none());
    jobs.close();
    assert!(jobs.run("m", |_| async { Ok(()) }).await.is_err());
}

// --- Server HTTP finto ---

type Seen = Arc<Mutex<Vec<String>>>;

/// Serve file in memoria con `Range` ed ETag; annota le richieste.
pub(super) async fn stub(
    files: Vec<(String, Vec<u8>)>,
) -> (String, Seen, Arc<Mutex<Vec<(String, Vec<u8>)>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen: Seen = Arc::default();
    let files = Arc::new(Mutex::new(files));
    let (log, store) = (seen.clone(), files.clone());
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let head = String::from_utf8_lossy(&buf[..n]).to_lowercase();
            lock(&log).push(head.clone());
            let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
            let body = lock(&store)
                .iter()
                .find(|f| f.0.to_lowercase() == path)
                .map(|f| f.1.clone());
            let from: usize = head
                .lines()
                .find_map(|l| l.strip_prefix("range: bytes="))
                .and_then(|r| r.trim_end_matches('-').parse().ok())
                .unwrap_or(0);
            let (status, data) = match body {
                Some(b) if from > 0 => ("206 Partial Content", b[from..].to_vec()),
                Some(b) => ("200 OK", b),
                None => ("404 Not Found", Vec::new()),
            };
            let header = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n",
                data.len()
            );
            let _ = sock.write_all(header.as_bytes()).await;
            let _ = sock.write_all(&data).await;
        }
    });
    (base, seen, files)
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

#[tokio::test]
async fn download_riprende_e_controlla_l_impronta() {
    let (base, seen, _) = stub(vec![("/f".into(), b"abcdef".to_vec())]).await;
    let dir = tempfile::tempdir().unwrap();
    let url = format!("{base}/f");
    let dest = dir.path().join("f");
    std::fs::write(dir.path().join("f.part"), "abc").unwrap();
    let hash = sha(b"abcdef");
    let expect = Expect {
        sha256: Some(&hash),
        size: 6,
    };
    download(
        &client(),
        &url,
        &dest,
        expect,
        &Cancel::default(),
        &mut |_, _| {},
    )
    .await
    .unwrap();
    assert!(lock(&seen)[0].contains("range: bytes=3-"));
    assert_eq!(std::fs::read(&dest).unwrap(), b"abcdef");

    let bad = dir.path().join("g");
    let expect = Expect {
        sha256: Some("00"),
        size: 0,
    };
    let error = download(
        &client(),
        &url,
        &bad,
        expect,
        &Cancel::default(),
        &mut |_, _| {},
    )
    .await
    .unwrap_err();
    assert!(error.contains("impronta"));
    assert!(!bad.exists() && !dir.path().join("g.part").exists());

    // Senza impronta né ETag salvato il pezzo vecchio non si riusa.
    std::fs::write(dir.path().join("h.part"), "zzz").unwrap();
    let dest = dir.path().join("h");
    download(
        &client(),
        &url,
        &dest,
        Expect::default(),
        &Cancel::default(),
        &mut |_, _| {},
    )
    .await
    .unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), b"abcdef");
    // Con l'ETag salvato si riprende, chiedendo conferma al server.
    std::fs::write(dir.path().join("i.part"), "abc").unwrap();
    std::fs::write(dir.path().join("i.part.etag"), "\"v1\"").unwrap();
    let dest = dir.path().join("i");
    download(
        &client(),
        &url,
        &dest,
        Expect::default(),
        &Cancel::default(),
        &mut |_, _| {},
    )
    .await
    .unwrap();
    assert!(lock(&seen).last().unwrap().contains("if-range: \"v1\""));
    assert_eq!(std::fs::read(&dest).unwrap(), b"abcdef");
}

// --- Installazione di Neutrino con strumenti finti ---

struct FakeTools {
    calls: Mutex<Vec<String>>,
    fail_pip: AtomicBool,
    python: PathBuf,
}

fn touch(file: &Path, data: &str) {
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, data).unwrap();
}

impl Tools for FakeTools {
    fn download<'a>(
        &'a self,
        _url: &'a str,
        dest: &'a Path,
        _expect: Expect<'a>,
        _cancel: &'a Cancel,
        _on_bytes: &'a mut (dyn FnMut(u64, u64) + Send),
    ) -> BoxFuture<'a, Result<(), String>> {
        lock(&self.calls).push(dest.file_name().unwrap().to_string_lossy().into_owned());
        touch(dest, "abc");
        async { Ok(()) }.boxed()
    }

    fn run<'a>(
        &'a self,
        cmd: &'a Path,
        args: Vec<OsString>,
        _env: Option<&'a [(OsString, OsString)]>,
        _cwd: Option<&'a Path>,
        _cancel: &'a Cancel,
    ) -> BoxFuture<'a, Result<(), String>> {
        if cmd == Path::new("ditto") {
            let bin = format!("uv-{}.data/scripts/uv", fermion::UV_VERSION);
            touch(&Path::new(&args[3]).join(bin), "");
        }
        if args[0] == "venv" {
            touch(&self.python, "");
        }
        let fail = args[0] == "pip" && self.fail_pip.load(Ordering::SeqCst);
        async move {
            if fail {
                Err("rete caduta".into())
            } else {
                Ok(())
            }
        }
        .boxed()
    }
}

#[tokio::test]
async fn installazione_interrotta_non_risulta_e_riprende() {
    let dir = tempfile::tempdir().unwrap();
    let weights = vec![fermion::Weight {
        file: "w.weights".into(),
        repo: "r".into(),
        size: 3,
        sha256: "x".into(),
    }];
    let tools = FakeTools {
        calls: Mutex::default(),
        fail_pip: AtomicBool::new(true),
        python: FermionPaths::new(dir.path()).python,
    };
    let (progress, cancel) = (quiet(), Cancel::default());
    let run = || fermion::install(dir.path(), &tools, &weights, &progress, &cancel);
    assert!(run().await.unwrap_err().contains("rete caduta"));
    assert!(!fermion::is_installed(dir.path(), &weights));
    tools.fail_pip.store(false, Ordering::SeqCst);
    run().await.unwrap();
    assert!(fermion::is_installed(dir.path(), &weights));
    assert_eq!(
        *lock(&tools.calls),
        ["uv.whl", "w.weights"],
        "uv non si riscarica"
    );
}

// --- Posto unico, con un processo finto ---

#[derive(Clone)]
struct Fake {
    exit: Arc<watch::Sender<bool>>,
    signals: Arc<Mutex<Vec<i32>>>,
}

impl Fake {
    fn new(stubborn: bool) -> (Fake, ProcHandle) {
        let (tx, rx) = watch::channel(false);
        let fake = Fake {
            exit: Arc::new(tx),
            signals: Arc::default(),
        };
        let inner = fake.clone();
        let handle = ProcHandle::new(rx, move |signal| {
            lock(&inner.signals).push(signal);
            if stubborn && signal != libc::SIGKILL {
                return;
            }
            let exit = inner.exit.clone();
            tokio::spawn(async move {
                tick(5).await;
                exit.send_replace(true);
            });
        });
        (fake, handle)
    }

    fn alive(&self) -> bool {
        !*self.exit.borrow()
    }
}

#[derive(Default)]
struct FakeLauncher {
    log: Mutex<Vec<String>>,
    procs: Mutex<Vec<Fake>>,
    resident: AtomicBool,
    idle: AtomicBool,
    fail: AtomicBool,
    slow: AtomicBool,
}

struct Shared(Arc<FakeLauncher>);

impl Launcher for Shared {
    fn launch(
        &self,
        entry: Arc<Entry>,
        _p: Progress,
        on_spawn: OnSpawn,
    ) -> BoxFuture<'static, Result<Info, String>> {
        let me = self.0.clone();
        async move {
            assert!(
                !lock(&me.procs).iter().any(Fake::alive),
                "mai due modelli insieme"
            );
            let (fake, handle) = Fake::new(false);
            lock(&me.procs).push(fake.clone());
            lock(&me.log).push(entry.id.clone());
            if me.slow.load(Ordering::SeqCst) {
                tick(40).await;
            }
            on_spawn(handle);
            if me.fail.load(Ordering::SeqCst) {
                return Err("non parte".into());
            }
            Ok(Info {
                port: 1,
                endpoint: entry.id.clone(),
            })
        }
        .boxed()
    }
    fn healthy(&self, _i: Info, _e: Arc<Entry>) -> BoxFuture<'static, bool> {
        async { true }.boxed()
    }
    fn resident(&self) -> Option<Arc<Entry>> {
        self.0
            .resident
            .load(Ordering::SeqCst)
            .then(|| entry("neutrino-2"))
    }
    fn stops_when_idle(&self, _id: &str) -> bool {
        self.0.idle.load(Ordering::SeqCst)
    }
}

fn entry(id: &str) -> Arc<Entry> {
    Arc::new(Entry {
        id: id.into(),
        ..Entry::default()
    })
}

// Tempi ridotti al posto di quelli veri (10 minuti di inattività, 2 di ripresa).
fn harness(timing: Timing) -> (Slot, Arc<FakeLauncher>) {
    let launcher = Arc::new(FakeLauncher::default());
    (
        Slot::new(Arc::new(Shared(launcher.clone())), timing),
        launcher,
    )
}

fn short() -> Timing {
    Timing {
        idle_stop: ms(60),
        resume: ms(80),
        retry: ms(20),
        max_failures: 3,
        grace: ms(40),
    }
}

async fn hold(slot: &Slot, id: &str) -> Result<(Info, Option<u64>), String> {
    slot.ensure(
        entry(id),
        quiet(),
        Some("main".into()),
        async { Ok(()) },
        || false,
    )
    .await
}

fn live(l: &FakeLauncher) -> usize {
    lock(&l.procs).iter().filter(|p| p.alive()).count()
}

#[tokio::test]
async fn chi_non_esce_con_sigterm_riceve_sigkill() {
    let (fake, handle) = Fake::new(true);
    handle.stop(ms(20)).await;
    assert_eq!(*lock(&fake.signals), [libc::SIGTERM, libc::SIGKILL]);
}

#[tokio::test]
async fn il_prestito_blocca_il_cambio() {
    let (slot, l) = harness(short());
    let (_, a) = hold(&slot, "a").await.unwrap();
    let other = slot.clone();
    let b = tokio::spawn(async move { hold(&other, "b").await });
    tick(40).await;
    assert!(!b.is_finished());
    assert_eq!(*lock(&l.log), ["a"]);
    slot.release(a.unwrap());
    b.await.unwrap().unwrap();
    assert_eq!(*lock(&l.log), ["a", "b"]);
    assert_eq!(live(&l), 1);
    slot.release_owner("main"); // pagina ricaricata
    assert_eq!(slot.state().leases, 0);
    slot.shutdown().await;
    assert_eq!(live(&l), 0);
    assert!(hold(&slot, "a").await.is_err());
}

#[tokio::test]
async fn chi_non_c_e_piu_non_riceve_il_prestito() {
    let (slot, _l) = harness(short());
    let r = slot
        .ensure(
            entry("a"),
            quiet(),
            Some("main".into()),
            async { Ok(()) },
            || true,
        )
        .await
        .unwrap();
    assert_eq!((r.1, slot.state().leases), (None, 0));
    slot.shutdown().await;
}

#[tokio::test]
async fn inattivita_spento_solo_senza_prestiti() {
    let (slot, l) = harness(short());
    l.idle.store(true, Ordering::SeqCst);
    let (_, lease) = hold(&slot, "neutrino-2").await.unwrap();
    tick(120).await;
    assert_eq!(live(&l), 1);
    slot.release(lease.unwrap());
    tick(30).await;
    assert_eq!(live(&l), 1, "non prima del tempo");
    tick(120).await;
    assert_eq!(live(&l), 0);
    slot.shutdown().await;
}

#[tokio::test]
async fn residente_in_pausa_poi_torna_e_riparte_se_cade() {
    let (slot, l) = harness(short());
    l.resident.store(true, Ordering::SeqCst);
    slot.poke();
    tick(30).await;
    assert_eq!(*lock(&l.log), ["neutrino-2"]);
    let (_, ocr) = hold(&slot, "ocr").await.unwrap();
    tick(150).await;
    assert_eq!(slot.state().id.as_deref(), Some("ocr"));
    slot.release(ocr.unwrap());
    tick(30).await;
    assert_eq!(
        slot.state().id.as_deref(),
        Some("ocr"),
        "non prima del tempo"
    );
    tick(150).await;
    assert_eq!(slot.state().id.as_deref(), Some("neutrino-2"));
    let last = lock(&l.procs).last().cloned().unwrap();
    last.exit.send_replace(true);
    tick(100).await;
    assert_eq!(lock(&l.log).len(), 4);
    l.resident.store(false, Ordering::SeqCst);
    slot.shutdown().await;
}

#[tokio::test]
async fn residente_che_fallisce_si_arrende_dopo_tre_volte() {
    let (slot, l) = harness(short());
    l.resident.store(true, Ordering::SeqCst);
    l.fail.store(true, Ordering::SeqCst);
    slot.poke();
    tick(400).await;
    let s = slot.state();
    assert_eq!(
        (lock(&l.log).len(), s.gave_up, s.error.as_str()),
        (3, true, "non parte")
    );
    assert_eq!(live(&l), 0);
    l.fail.store(false, Ordering::SeqCst);
    slot.poke(); // l'utente riprova
    tick(40).await;
    assert!(slot.state().ready);
    slot.shutdown().await;
}

#[tokio::test]
async fn fermato_mentre_parte() {
    let (slot, l) = harness(short());
    l.slow.store(true, Ordering::SeqCst);
    let other = slot.clone();
    let start = tokio::spawn(async move { hold(&other, "a").await });
    tick(15).await;
    slot.stop(Some("a")).await;
    assert_eq!(start.await.unwrap().unwrap_err(), "Avvio interrotto.");
    tick(20).await;
    assert_eq!(live(&l), 0);
    assert!(slot.state().id.is_none());
    slot.shutdown().await;
}

// --- Prova completa: download, estrazione, avvio vero, /health, richiesta, eliminazione ---

const FAKE_SERVER: &str = r#"#!/usr/bin/env python3
import sys, http.server
port = int(sys.argv[sys.argv.index("--port") + 1])
class H(http.server.BaseHTTPRequestHandler):
    def reply(self, body):
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self): self.reply(b"{}")
    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"])); self.reply(b'{"choices":[{"message":{"content":"Ciao"}}]}')
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", port), H).serve_forever()
"#;

fn fake_package() -> Vec<u8> {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("llama-b9000/llama-server");
    touch(&bin, FAKE_SERVER);
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let tar = dir.path().join("p.tar.gz");
    let ok = std::process::Command::new("tar")
        .arg("-czf")
        .arg(&tar)
        .arg("-C")
        .arg(dir.path())
        .arg("llama-b9000")
        .status();
    assert!(ok.unwrap().success());
    std::fs::read(tar).unwrap()
}

#[tokio::test]
async fn prova_completa_con_llama_finto() {
    let package = fake_package();
    let id = "lightonocr-3-1b";
    let model = catalog::find(id).unwrap();
    let repo = &model.repo;
    let (base, _, files) = stub(vec![("/pkg".into(), package.clone())]).await;
    let releases = json!([{ "tag_name": "b9000", "assets": [{
        "name": "llama-b9000-bin-ubuntu-x64.tar.gz",
        "browser_download_url": format!("{base}/pkg"),
        "digest": format!("sha256:{}", sha(&package)),
    }] }]);
    lock(&files).push(("/releases".into(), releases.to_string().into_bytes()));
    for name in model
        .fixed_names()
        .iter()
        .map(String::as_str)
        .chain(model.mmproj_file())
    {
        lock(&files).push((format!("/{repo}/resolve/main/{name}"), b"gguf".to_vec()));
    }
    let data = tempfile::tempdir().unwrap();
    let new_manager = || {
        Manager::new(
            Paths {
                user_data: data.path().into(),
                known_root: Box::new(|| None),
            },
            Machine {
                platform: "linux-test".into(),
                arch: "x64".into(),
                release: "6".into(),
            },
            Sources {
                releases_api: format!("{base}/releases"),
                huggingface: base.clone(),
            },
        )
    };
    let manager = new_manager();
    let events: Arc<Mutex<Vec<Value>>> = Arc::default();
    let log = events.clone();
    let progress: Progress = Arc::new(move |v| lock(&log).push(v));

    let r = manager
        .ensure(
            &json!({ "id": id, "lease": true }),
            "main",
            progress.clone(),
        )
        .await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["apiName"], "LightOnOCR-3-1B");
    assert!(r["lease"].as_u64().is_some() && r.get("apiKey").is_none());
    let endpoint = r["endpoint"].as_str().unwrap().to_string();
    let answer = client()
        .post(&endpoint)
        .json(&json!({ "messages": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        answer.json::<Value>().await.unwrap()["choices"][0]["message"]["content"],
        "Ciao"
    );
    let stages: Vec<String> = lock(&events)
        .iter()
        .map(|e| e["stage"].as_str().unwrap().to_string())
        .collect();
    assert!(
        ["server", "model", "mmproj", "start"]
            .iter()
            .all(|s| stages.iter().any(|x| x == s)),
        "{stages:?}"
    );

    let status = manager.status().await.unwrap();
    assert_eq!(status["running"]["id"], id);
    assert_eq!(status["models"][id]["installed"], true);
    assert_eq!(status["version"], "b9000");
    assert_eq!(
        manager.reader_status().await.unwrap()["installed"]["server"],
        true
    );
    assert_eq!(manager.neutrino_status()["state"], "spento");
    manager.release(&json!({ "lease": r["lease"] }));

    let deleted = manager.delete(&json!({ "id": id })).await;
    assert_eq!(deleted["ok"], true);
    assert!(deleted["freed"].as_u64().unwrap() > 0);
    assert!(
        client().get(&endpoint).send().await.is_err(),
        "il server deve essere uscito"
    );

    // Avanzo di un arresto anomalo: un altro gestore lo riconosce dal percorso e lo spegne.
    let r = manager.ensure(&json!({ "id": id }), "main", quiet()).await;
    assert_eq!(r["lease"], Value::Null);
    let endpoint = r["endpoint"].as_str().unwrap().to_string();
    new_manager().start().await;
    assert!(
        client().get(&endpoint).send().await.is_err(),
        "orfano ancora acceso"
    );

    assert_eq!(
        manager.ensure(&json!({ "id": id }), "main", quiet()).await["ok"],
        true
    );
    manager.shutdown().await;
    assert_eq!(manager.remove_all().await["ok"], true);
    assert!(!data.path().join("llamacpp").exists());
}

/// Solo compilazione: i comandi si registrano e il collegamento in lib.rs regge.
#[allow(dead_code)]
fn collegamento(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .plugin(super::plugin())
        .setup(|app| {
            super::init(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            super::models_reader_status,
            super::models_status,
            super::models_download,
            super::models_delete,
            super::models_ensure,
            super::models_release,
            super::models_remove_all,
            super::neutrino_status,
            super::neutrino_key,
            super::neutrino_expose,
        ])
}

#[allow(dead_code)]
async fn chiusura(app: tauri::AppHandle) {
    super::shutdown(&app).await;
    super::kill_now(&app);
}
