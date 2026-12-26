//! Prove vere (rete, motori, pesi): partono solo a richiesta, su un Mac.
//!
//! `cargo test --release real_ -- --ignored --nocapture --test-threads=1`

use super::llamacpp::Sources;
use super::manager::{Machine, Manager, Paths};
use super::slot::Progress;
use super::tests::stub;
use base64::Engine;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const IMAGE: &[u8] = include_bytes!("fixtures/laringe.png");
const SENTENCE: &str = "La laringe, perché è più spessa, rende la voce più profonda.";

/// Il messaggio di sistema della rilettura (src/lib/proofread.js).
const SYSTEM: &str = "Sei un correttore di bozze madrelingua italiano, esperto di testi \
accademici. Il testo proviene dall’OCR di una scansione di scarsa qualità. \
Rispondi SOLTANTO con JSON valido.";

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(600))
        .build()
        .unwrap()
}

/// Sorgenti vere. Se l'API di GitHub rifiuta la richiesta anonima (limite condiviso
/// tra i runner) l'elenco si legge con `GITHUB_TOKEN`; i pacchetti restano quelli veri.
async fn sources() -> Sources {
    let real = Sources::default();
    let anonymous = reqwest::Client::new()
        .get(&real.releases_api)
        .header("User-Agent", "ScanConverter")
        .send()
        .await;
    let status = anonymous.map(|r| r.status().as_u16()).unwrap_or(0);
    if status == 200 {
        return real;
    }
    let Ok(token) = std::env::var("GITHUB_TOKEN") else {
        return real;
    };
    println!("API di GitHub senza autenticazione: HTTP {status}; leggo l’elenco con il token.");
    let out = std::process::Command::new("curl")
        .args(["-sSfL", "-H", &format!("Authorization: Bearer {token}")])
        .arg(&real.releases_api)
        .output()
        .unwrap();
    assert!(out.status.success(), "elenco delle release non leggibile");
    let (base, ..) = stub(vec![("/releases".into(), out.stdout)]).await;
    Sources {
        releases_api: format!("{base}/releases"),
        ..real
    }
}

async fn manager(data: &Path) -> Arc<Manager> {
    let paths = Paths {
        user_data: data.to_path_buf(),
        known_root: Box::new(|| None),
    };
    Manager::new(paths, Machine::current(), sources().await)
}

/// Stampa l'avanzamento a ogni cambio di fase o di decina, con il tempo trascorso.
fn progress(started: Instant) -> Progress {
    let last = Mutex::new((String::new(), 0));
    Arc::new(move |v: Value| {
        let stage = v["stage"].as_str().unwrap_or_default().to_string();
        let step = (stage, v["pct"].as_u64().unwrap_or(0) / 10);
        let mut last = last.lock().unwrap();
        if *last != step {
            *last = step;
            let text = v["text"].as_str().unwrap_or_default();
            println!("[{:>6.1} s] {text}", started.elapsed().as_secs_f64());
        }
    })
}

fn read_pid(file: &Path) -> i32 {
    let text = std::fs::read_to_string(file).expect("manca il file del pid");
    text.trim().parse().unwrap()
}

fn process_exists(pid: i32) -> bool {
    // SAFETY: il segnale 0 controlla solo che il processo esista.
    unsafe { libc::kill(pid, 0) == 0 }
}

async fn ensure(manager: &Manager, id: &str) -> Value {
    let started = Instant::now();
    let request = json!({ "id": id, "lease": true });
    let reply = manager.ensure(&request, "prova", progress(started)).await;
    println!(
        "preparazione di {id}: {:.1} s",
        started.elapsed().as_secs_f64()
    );
    reply
}

/// Minuscole, solo lettere (accentate comprese).
fn words(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphabetic())
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect()
}

fn metal_libraries(dir: &Path) -> Vec<String> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            found.extend(metal_libraries(&path));
        } else if name.contains("metal") {
            found.push(name);
        }
    }
    found
}

/// Lettura di un'immagine con la stessa richiesta di src/lib/ollamaOcr.js.
async fn read_image(id: &str, prompt: &str) {
    let data = tempfile::tempdir().unwrap();
    let first = manager(data.path()).await;
    let reply = ensure(&first, id).await;
    assert_eq!(
        reply["ok"], true,
        "preparazione non riuscita: {}",
        reply["error"]
    );
    assert!(reply["lease"].as_u64().is_some());

    let image = base64::engine::general_purpose::STANDARD.encode(IMAGE);
    let url = format!("data:image/png;base64,{image}");
    let mut content = vec![json!({ "type": "image_url", "image_url": { "url": url } })];
    if !prompt.is_empty() {
        content.push(json!({ "type": "text", "text": prompt }));
    }
    let body = json!({
        "model": reply["apiName"],
        "temperature": 0,
        "messages": [{ "role": "user", "content": content }],
        "max_tokens": 4096,
    });
    let started = Instant::now();
    let endpoint = reply["endpoint"].as_str().unwrap();
    let response = client().post(endpoint).json(&body).send().await.unwrap();
    let status = response.status();
    let text = response.text().await.unwrap();
    println!(
        "lettura: {:.1} s, HTTP {status}",
        started.elapsed().as_secs_f64()
    );
    assert!(status.is_success(), "{text}");
    let answer: Value = serde_json::from_str(&text).unwrap();
    let read = answer["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or_default();
    println!("testo letto: {read}");

    let found = words(read);
    let expected = words(SENTENCE);
    let hits = expected.iter().filter(|w| found.contains(w)).count();
    println!("parole riconosciute: {hits} su {}", expected.len());
    assert!(hits * 10 >= expected.len() * 8, "troppe parole perse");

    let root = data.path().join("llamacpp");
    // Senza `ggml-tensor.metallib` accanto al programma, llama.cpp rinuncia in
    // silenzio agli acceleratori della GPU M5.
    println!("librerie Metal: {:?}", metal_libraries(&root));
    let pid = read_pid(&root.join("llama-server.pid"));
    assert!(process_exists(pid));
    first.release(&json!({ "lease": reply["lease"] }));
    first.shutdown().await;
    assert!(!process_exists(pid), "llama-server ancora acceso");

    let second = manager(data.path()).await;
    let folder = root.join("models").join(id);
    assert!(folder.exists());
    let deleted = second.delete(&json!({ "id": id })).await;
    assert_eq!(deleted["ok"], true, "{deleted}");
    println!("liberati {} byte", deleted["freed"]);
    assert!(!folder.exists(), "la cartella del modello c’è ancora");
    assert_eq!(second.remove_all().await["ok"], true);
    assert!(!root.exists());
}

#[tokio::test]
#[ignore = "scarica llama.cpp e il modello"]
async fn real_llama() {
    read_image("lightonocr-3-1b", "").await;
}

#[tokio::test]
#[ignore = "scarica llama.cpp e il modello"]
async fn real_paddle() {
    read_image("paddleocr-vl-1.8", "OCR:").await;
}

#[tokio::test]
#[ignore = "installa Neutrino 2 (circa 5 GB)"]
async fn real_neutrino() {
    let data = tempfile::tempdir().unwrap();
    let first = manager(data.path()).await;
    let reply = ensure(&first, "neutrino-2").await;
    if reply["ok"] != true {
        let installed = first.neutrino_status()["installed"] == true;
        first.shutdown().await;
        let outcome = if installed {
            "installazione riuscita, avvio non riuscito"
        } else {
            "installazione non riuscita"
        };
        // L'errore porta le ultime righe di stderr, con la chiave già cancellata.
        panic!("Neutrino 2: {outcome}. {}", reply["error"]);
    }
    println!("Neutrino 2 installato e avviato");
    let dir = data.path().join("llamacpp/fermion");
    let pid = read_pid(&dir.join("server.pid"));
    let endpoint = reply["endpoint"].as_str().unwrap();
    let key = first.neutrino_key().unwrap();

    let health = client().get("http://127.0.0.1:11510/health").send().await;
    assert!(health.unwrap().status().is_success());

    let user = "Correggi SOLO questi errori tipici dell’OCR, senza cambiare le parole: \
        accenti caduti (è, più, perché).\n\nPARAGRAFI:\n[0] perche il bambino e' piu grande\n\n\
        Rispondi SOLO con: {\"items\":[{\"i\":0,\"text\":\"…\"}]} includendo un oggetto per OGNI paragrafo.";
    let body = json!({
        "model": "neutrino-2",
        "messages": [{ "role": "system", "content": SYSTEM }, { "role": "user", "content": user }],
        "temperature": 0,
        "max_tokens": 16384,
        "stream": false,
        "reasoning_effort": "none",
        "response_format": { "type": "json_object" },
    });
    let anonymous = client().post(endpoint).json(&body).send().await.unwrap();
    println!("senza chiave: HTTP {}", anonymous.status());
    assert!(
        matches!(anonymous.status().as_u16(), 401 | 403),
        "senza chiave va rifiutata"
    );

    let started = Instant::now();
    let response = client()
        .post(endpoint)
        .bearer_auth(&key)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = response.status();
    let text = response.text().await.unwrap().replace(&key, "***");
    let seconds = started.elapsed().as_secs_f64();
    assert!(status.is_success(), "HTTP {status}: {text}");
    let answer: Value = serde_json::from_str(&text).unwrap();
    let corrected = answer["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or_default();
    let tokens = answer["usage"]["completion_tokens"].as_u64().unwrap_or(0);
    println!("risposta: {corrected}");
    println!(
        "{tokens} token in {seconds:.1} s = {:.1} tok/s (compreso il prompt)",
        tokens as f64 / seconds
    );
    let found = words(corrected);
    assert!(
        ["perché", "più"]
            .iter()
            .all(|w| found.iter().any(|f| f == w)),
        "accenti non corretti"
    );

    first.release(&json!({ "lease": reply["lease"] }));
    first.shutdown().await;
    assert!(
        !process_exists(pid),
        "il server di Neutrino è ancora acceso"
    );

    let second = manager(data.path()).await;
    let deleted = second.delete(&json!({ "id": "neutrino-2" })).await;
    assert_eq!(deleted["ok"], true, "{deleted}");
    println!("liberati {} byte", deleted["freed"]);
    assert!(!dir.exists(), "la cartella di Neutrino c’è ancora");
    assert_eq!(second.remove_all().await["ok"], true);
    assert!(!data.path().join("llamacpp").exists());
}
