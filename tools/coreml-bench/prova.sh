#!/bin/bash
# Uso:  ./prova.sh          prova breve (qualche minuto)
#       ./prova.sh lunga    prova lunga con i consumi (chiede la password del Mac)
cd "$(dirname "$0")" || exit 1

# Il confronto con la GPU usa llama-server e il modello già scaricati da ScanConverter.
DATI="$HOME/Library/Application Support/ScanConverter"
# La cartella scelta nell'app per i modelli, se ce n'è una.
SCELTA=""
for f in paddle-root.json local-setup.json; do
  [ -n "$SCELTA" ] || SCELTA="$(plutil -extract root raw -o - "$DATI/$f" 2>/dev/null)" || SCELTA=""
done
trova() {
  for d in "$DATI/llamacpp" ${SCELTA:+"$SCELTA/llamacpp"}; do
    [ -d "$d" ] && find "$d" -name "$1" -type f 2>/dev/null
  done | head -n 1
}
SERVER="${LLAMA_SERVER:-$(trova llama-server)}"
[ -n "$SERVER" ] || SERVER="$(command -v llama-server)"
GGUF="${GGUF:-$(trova PaddleOCR-VL-1.8-GGUF.gguf)}"
MMPROJ="${MMPROJ:-$(trova PaddleOCR-VL-1.8-GGUF-mmproj.gguf)}"
TEMPLATE="$(dirname "$GGUF")/chat_template.jinja"

LLAMA=()
PID=""
if [ -x "$SERVER" ] && [ -f "$GGUF" ] && [ -f "$MMPROJ" ]; then
  EXTRA=()
  [ -f "$TEMPLATE" ] && EXTRA=(--chat-template-file "$TEMPLATE")
  DYLD_LIBRARY_PATH="$(dirname "$SERVER")" "$SERVER" -m "$GGUF" --mmproj "$MMPROJ" --jinja ${EXTRA[@]+"${EXTRA[@]}"} \
    -c 16384 -ngl 99 --host 127.0.0.1 --port 8089 >llama-server.log 2>&1 &
  PID=$!
  trap 'kill $PID 2>/dev/null' EXIT
  for _ in $(seq 1 120); do
    curl -sf http://127.0.0.1:8089/health >/dev/null 2>&1 && break
    kill -0 $PID 2>/dev/null || break
    sleep 1
  done
  if curl -sf http://127.0.0.1:8089/health >/dev/null 2>&1; then
    LLAMA=(--llama http://127.0.0.1:8089)
  else
    echo "llama-server non parte (vedi llama-server.log): salto il confronto con llama.cpp."
  fi
else
  echo "Non trovo llama-server o PaddleOCR-VL di ScanConverter: salto il confronto con llama.cpp."
fi

case "${1:-breve}" in
  lunga)
    echo "Tieni il Mac collegato alla corrente, sul tavolo, senza altri programmi pesanti."
    # caffeinate impedisce lo stop; sudo serve solo per leggere i watt.
    if [ "$(id -u)" != 0 ]; then
      echo "Per leggere i consumi serve la password del Mac (Invio tre volte per farne a meno)."
      if sudo -v; then
        sudo caffeinate -i ./coreml-bench --dir . --sustained 10 --json risultati-lunga.json ${LLAMA[@]+"${LLAMA[@]}"}
        exit $?
      fi
    fi
    caffeinate -i ./coreml-bench --dir . --sustained 10 --json risultati-lunga.json ${LLAMA[@]+"${LLAMA[@]}"}
    ;;
  *)
    ./coreml-bench --dir . --json risultati.json ${LLAMA[@]+"${LLAMA[@]}"}
    ;;
esac
