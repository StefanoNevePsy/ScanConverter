#!/bin/bash
# Compila la prova Core ML su questo Mac e la avvia: tutto in Download/coreml-bench,
# cartella che si può buttare alla fine. Rilanciandolo riprende da dove era.
#   compila.sh           prova breve
#   compila.sh lunga     prova lunga con i consumi (chiede la password del Mac)
set -euo pipefail

basta() { echo "✗ $*" >&2; exit 1; }

main() {
  local repo=https://github.com/StefanoNevePsy/ScanConverter
  local D="$HOME/Downloads/coreml-bench"
  [ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || basta "Serve un Mac con chip Apple."
  [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 15 ] || basta "Serve macOS 15 o successivo."
  if ! xcode-select -p >/dev/null 2>&1; then
    xcode-select --install >/dev/null 2>&1 || true
    basta "Mancano gli strumenti di Apple per compilare: si è aperta una finestra, premi «Installa» e a fine installazione rilancia questo comando."
  fi
  mkdir -p "$D"
  cd "$D"

  if [ ! -x coreml-bench ]; then
    echo "→ scarico i sorgenti e compilo (qualche minuto)"
    curl -fsSL "$repo/archive/refs/heads/claude/tauri-mac.tar.gz" | tar -xzf - --strip-components=3 '*/tools/coreml-bench'
    swift build -c release 2>&1 | tee compilazione.log | tail -n 25 \
      || basta "Compilazione non riuscita: mandami le righe qui sopra."
    codesign --force --sign - .build/release/coreml-bench 2>/dev/null || true
    cp .build/release/coreml-bench coreml-bench
  fi

  if [ ! -f refs/manifest.json ] || [ ! -d models ]; then
    echo "→ scarico i modelli convertiti (circa 800 MB)"
    curl -fL --retry 5 -C - --progress-bar -o modelli.tar "$repo/releases/download/prova-coreml/modelli.tar" \
      || basta "Scaricamento interrotto: rilancia lo stesso comando, riprende da qui."
    tar -xf modelli.tar
    rm -f modelli.tar
  fi

  echo "→ avvio la prova"
  chmod +x prova.sh
  ./prova.sh "$@"
}

main "$@"
