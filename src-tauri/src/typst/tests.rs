//! Compilazioni vere, se `native/typst/<piattaforma>` è presente.

use serde_json::json;

use super::runner::{Config, Figure, Prepare, Runner};

#[tokio::test(flavor = "multi_thread")]
async fn compila_davvero_con_figure_watcher_e_cache() {
    let Some(typst) = super::development_binary() else {
        eprintln!("native/typst assente: compilazione reale saltata");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let (_tx, stop) = tokio::sync::watch::channel(false);
    let mut runner = Runner::new(
        Config {
            typst_path: typst,
            work_root: dir.path().join("work"),
            fonts_dir: Some(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/assets/fonts")),
            package_cache: dir.path().join("packages"),
            pdf_cache_root: Some(dir.path().join("cache")),
            incremental_watch: true,
        },
        stop,
    );
    let unknown = runner.compile(json!({ "source": "x", "figureSetId": "t", "figureDigest": "d" })).await;
    assert_eq!(unknown["code"], "UNKNOWN_FIGURE_SET");

    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>"#.to_vec();
    let base = || Prepare { figure_set_id: "t".into(), ..Prepare::default() };
    assert_eq!(runner.prepare(Prepare { reset: true, ..base() }).await["ok"], true);
    let figure = Figure { path: "/figures/a.svg".into(), bytes: svg };
    assert_eq!(runner.prepare(Prepare { figure: Some(figure), ..base() }).await["figureSetReady"], false);
    assert_eq!(runner.prepare(Prepare { finalize: true, ..base() }).await["figureSetReady"], true);

    let diagnosed = runner
        .compile(json!({ "source": "Test #variabile-inesistente()", "diagnoseOnly": true, "figureSetId": "t" }))
        .await;
    assert_eq!(diagnosed["ok"], false, "{diagnosed}");
    assert!(diagnosed["diagnostics"][0].as_str().unwrap().contains(":1:6:"), "{diagnosed}");

    let request = |source: &str| json!({ "source": source, "figureSetId": "t", "figureDigest": "d" });
    let good = "= Prova\n#image(\"/figures/a.svg\")";
    for (source, hit) in [(good, false), ("= Due", false), (good, true)] {
        let result = runner.compile(request(source)).await;
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["cacheHit"], hit, "{result}");
        let pdf = std::fs::read(result["pdfPath"].as_str().unwrap()).unwrap();
        assert!(pdf.starts_with(b"%PDF-"));
    }
    // Stesso watcher: errore del documento, poi ripresa.
    let broken = runner.compile(request("#boh()")).await;
    assert_eq!(broken["ok"], false, "{broken}");
    assert_eq!(broken["infrastructure"], false, "{broken}");
    let back = runner.compile(request("= Tre")).await;
    assert_eq!(back["ok"], true, "{back}");
    runner.close();
}
