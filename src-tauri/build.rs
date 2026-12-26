fn main() {
    // La cartella di Typst è fra le risorse: deve esistere anche prima di
    // `npm run download:typst` (il contenuto lo mette lo script).
    let _ = std::fs::create_dir_all("../native/typst");
    println!("cargo:rerun-if-changed=../native/typst");
    tauri_build::build()
}
