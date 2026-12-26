#!/bin/bash
# Neutrino 2 e il suo motore, installati dove li cerca ScanConverter (stesse
# versioni e stesse impronte di src-tauri/src/models/fermion.rs).
#
#   neutrino-mac.sh            installa (riprende se interrotto)
#   neutrino-mac.sh avvia      accende il server per altre app; Ctrl+C per spegnere
#   neutrino-mac.sh chiave     copia negli appunti la chiave d'accesso
set -euo pipefail

FERMION=0.3.40
ENTRO=2026-12-27T00:00:00Z
UV=0.14.0
UV_URL=https://files.pythonhosted.org/packages/4f/b6/53273f03693939d28b735d44d37dadd578187efefab8f91e1b3fdfb5dbfe/uv-0.14.0-py3-none-macosx_11_0_arm64.whl
UV_SHA=facb765f1064d5831935155ff350e181a691aeb57671edac3df03e4fc19c43ee
PORTA=11510

basta() { echo "✗ $*" >&2; exit 1; }
peso() { [ -f "$1" ] && wc -c <"$1" | tr -d ' ' || echo 0; }
controlla() { [ "$(shasum -a 256 "$1" | cut -d' ' -f1)" = "$2" ]; }

# Tutto dentro una funzione: se lo scaricamento dello script si interrompe non parte nulla.
main() {
  [ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || basta "Neutrino 2 gira solo sui Mac con chip Apple."
  [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 15 ] || basta "Serve macOS 15 o successivo."

  DATI="$HOME/Library/Application Support/ScanConverter"
  BASE="$DATI"
  if [ ! -d "$DATI/llamacpp" ]; then
    # La cartella scelta nell'app per i modelli, se ce n'è una.
    for f in paddle-root.json local-setup.json; do
      scelta="$(plutil -extract root raw -o - "$DATI/$f" 2>/dev/null || true)"
      if [ -n "$scelta" ]; then BASE="$scelta"; break; fi
    done
  fi
  DIR="$BASE/llamacpp/fermion"
  PY="$DIR/venv/bin/python"
  CHIAVE="$DATI/neutrino-api-key"

  case "${1:-installa}" in
    installa) installa ;;
    avvia) avvia ;;
    chiave) chiave; pbcopy <"$CHIAVE"; echo "Chiave copiata negli appunti." ;;
    *) basta "Comando sconosciuto: $1 (installa, avvia, chiave)" ;;
  esac
}

# Ambiente pulito: niente scritto fuori dalla cartella, niente copie dei testi su disco.
isolato() {
  env -i HOME="$HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-it_IT.UTF-8}" \
    UV_CACHE_DIR="$DIR/uv-cache" UV_PYTHON_INSTALL_DIR="$DIR/python" UV_PYTHON_BIN_DIR="$DIR/python-bin" \
    UV_PYTHON_INSTALL_BIN=0 UV_TOOL_DIR="$DIR/tools" UV_PYTHON_PREFERENCE=only-managed UV_NO_CONFIG=1 \
    FERMION_HOME="$DIR/home" FERMION_MODEL_DIR="$DIR/home/models" FERMION_CACHE_DIR="$DIR/cache" \
    HF_HOME="$DIR/hf" HF_HUB_DISABLE_TELEMETRY=1 FERMION_NO_UPDATE_CHECK=1 FERMION_NO_REQUEST_LOG=1 \
    COLLIDER_NO_PREFIX_CACHE=1 FERMION_CONV_SPILL_GB=0 "$@"
}

peso_scarica() { # file repo byte sha256
  local dest="$DIR/home/models/$1"
  [ "$(peso "$dest")" = "$3" ] && { echo "✓ $1 c'è già"; return; }
  echo "→ scarico $1 ($(($3 / 1000000)) MB)"
  if [ "$(peso "$dest.part")" != "$3" ]; then
    curl -fL --retry 5 -C - --progress-bar -o "$dest.part" "https://huggingface.co/$2/resolve/main/$1" \
      || basta "Scaricamento interrotto: rilancia lo stesso comando, riprende da qui."
  fi
  echo "  controllo il file…"
  if ! controlla "$dest.part" "$4"; then
    rm -f "$dest.part"
    basta "$1 è arrivato danneggiato: rilancia lo stesso comando."
  fi
  mv "$dest.part" "$dest"
}

installa() {
  echo "Cartella: $DIR"
  mkdir -p "$DIR/uv" "$DIR/home/models"
  local uv="$DIR/uv/uv-$UV"
  if ! grep -q "\"version\": *\"$FERMION\"" "$DIR/manifest.json" 2>/dev/null || [ ! -x "$PY" ]; then
    if [ ! -x "$uv" ]; then
      echo "→ scarico l'installatore"
      curl -fL --retry 5 --progress-bar -o "$DIR/uv/uv.whl" "$UV_URL"
      controlla "$DIR/uv/uv.whl" "$UV_SHA" || { rm -f "$DIR/uv/uv.whl"; basta "Installatore danneggiato: riprova."; }
      ditto -x -k "$DIR/uv/uv.whl" "$DIR/uv/unpacked"
      chmod 755 "$DIR/uv/unpacked/uv-$UV.data/scripts/uv"
      mv "$DIR/uv/unpacked/uv-$UV.data/scripts/uv" "$uv"
    fi
    echo "→ preparo Python"
    isolato "$uv" python install 3.12
    isolato "$uv" venv --clear --python 3.12 "$DIR/venv"
    echo "→ installo il motore di Neutrino (fermion-research $FERMION)"
    isolato "$uv" pip install --python "$PY" --only-binary :all: --exclude-newer "$ENTRO" "fermion-research==$FERMION"
    isolato "$PY" -I -c "import fermion.cli"
  fi
  peso_scarica neutrino-2-mac.weights FermionResearch/Neutrino-2 4841920896 \
    08112f22b4d24b6e71f2ea0b5f7dc01f086deab90045c36d524f78ea3a92e1e2
  peso_scarica neutrino-2-draft-mac-v4.weights FermionResearch/Neutrino-2-Draft 137539456 \
    3e9c7f4fd60bd39d76e811ddfdb32371c8b693ee0a0947aad8f2c3b00f40ac69
  rm -rf "${DIR:?}/uv-cache" "${DIR:?}/uv/unpacked" "${DIR:?}/uv/uv.whl"
  # Scritto per ultimo: è il segno con cui l'app lo riconosce come installato.
  printf '{"version":"%s","installedAt":%s000}' "$FERMION" "$(date +%s)" >"$DIR/manifest.json"
  chiave
  echo "✓ Neutrino 2 è pronto: ScanConverter lo trova già installato."
}

chiave() {
  grep -Eq '^sc-[A-Za-z0-9_-]{24,}$' "$CHIAVE" 2>/dev/null && return
  mkdir -p "$DATI"
  (umask 077; printf 'sc-%s' "$(openssl rand -base64 24 | tr '+/' '-_')" >"$CHIAVE")
}

avvia() {
  [ -f "$DIR/manifest.json" ] && [ -x "$PY" ] || basta "Neutrino 2 non è installato: lancia prima il comando senza «avvia»."
  ! lsof -nP -iTCP:$PORTA -sTCP:LISTEN >/dev/null 2>&1 || basta "La porta $PORTA è già in uso: forse Neutrino è già acceso in ScanConverter."
  chiave
  echo "Indirizzo: http://127.0.0.1:$PORTA/v1   Modello: neutrino-2   (compatibile OpenAI)"
  echo "La chiave si copia con il comando «chiave». Lascia aperta questa finestra; Ctrl+C per spegnere."
  # La chiave passa per l'ambiente: così non compare nell'elenco dei processi.
  cd "$DIR"
  isolato /bin/bash -c 'read -r SCANCONVERTER_FERMION_KEY <&3; export SCANCONVERTER_FERMION_KEY; exec "$@" 3<&-' _ \
    "$PY" -I -c 'import os, sys
sys.argv = ["fermion", *sys.argv[1:], "--api-key", os.environ.pop("SCANCONVERTER_FERMION_KEY")]
from fermion.cli import main
main()' serve neutrino-2 --host 127.0.0.1 --port $PORTA --ctx 32k --max-new-ceiling 8192 \
    --served-model-name neutrino-2 3<<<"$(cat "$CHIAVE")"
}

main "$@"
