# Prova Core ML sul MacBook

Serve a decidere con dei numeri, non a sensazione, se conviene spostare una parte
della lettura delle pagine dalla scheda grafica (GPU) al **Neural Engine**, il
circuito del chip Apple che consuma poco e scalda poco. Non modifica ScanConverter.

Si misurano due pezzi:

- **impaginazione** (PP-DocLayoutV4): trova titoli, paragrafi e tabelle;
- **«occhi» del lettore** (encoder visivo di PaddleOCR-VL 1.8): guarda il ritaglio
  e lo trasforma in numeri. È la parte più pesante della lettura.

La parte del lettore che *scrive* il testo non è in questa prova.

## Il comando

Apri **Terminale**, incolla questa riga e premi Invio:

```bash
curl -fsSL https://raw.githubusercontent.com/StefanoNevePsy/ScanConverter/claude/tauri-mac/tools/coreml-bench/compila.sh | bash
```

Compila il programma sul tuo Mac e scarica i modelli (circa 1,1 GB) nella cartella
`coreml-bench` dei Download, poi fa partire la prova breve. Se mancano gli strumenti di
Apple per compilare si apre una finestra: premi «Installa», poi rilancia il comando.
Serve macOS 15 o successivo. La prima volta Core ML prepara i modelli per il tuo chip:
può restare fermo anche diversi minuti.

Poi la prova che conta, circa 40 minuti (dieci per motore, con pause):

```bash
cd ~/Downloads/coreml-bench && ./prova.sh lunga
```

Chiede la password del Mac solo per leggere i watt (mentre scrivi non si vede nulla).
Tieni il Mac collegato alla corrente e non usarlo per altro.

Il confronto con llama.cpp compare se in ScanConverter hai già scaricato
PaddleOCR-VL 1.8.

## Che cosa vuol dire il risultato

**Prova breve**

| colonna | significato |
| --- | --- |
| motore | dove si è *chiesto* di lavorare |
| carico s | secondi per aprire il modello |
| primo / mediana | millisecondi per un ritaglio: la prima volta e di solito |
| esito | `OK`: i numeri coincidono con l'originale. `NO`: non fidarsi, anche se veloce |

Sotto c'è «dove Core ML prevede di eseguire il lavoro». **Conta molto**: se nella
riga «CPU+Neural Engine» l'ANE è vicino allo 0%, il Neural Engine non viene usato e
quel tempo è del processore.

**Prova lunga**

- «inizio / fine / calo»: ritagli fatti in 30 secondi all'inizio e alla fine.
  Un calo forte significa che il Mac si è scaldato e ha rallentato.
- «totale»: il lavoro fatto in 10 minuti. È il numero più importante.
- «J a ritaglio»: energia per ritaglio (solo con la password). Meno è meglio.

**Come decidere**

- Il Neural Engine conviene se in 10 minuti fa **almeno quanto la GPU**, oppure un po'
  meno (diciamo tre quarti) ma con molto meno calore ed energia.
- Guarda anche le righe di llama.cpp: se «codifica+avvio» è una piccola parte di
  «lettura intera», spostare l'encoder cambia poco, anche se il Neural Engine va bene.
- Se fa meno della metà, o l'ANE risulta quasi inutilizzato, si lascia tutto com'è.

Alla fine manda `risultati.json` e `risultati-lunga.json`.

## Limiti da conoscere

- Le macchine di GitHub sono virtuali e di solito **non hanno il Neural Engine**: lì si
  controlla solo che i modelli si aprano e diano i numeri giusti.
- llama.cpp qui è misurato solo sulla codifica del ritaglio (più un piccolo avvio),
  per confrontare cose simili. Le immagini di prova sono inventate.
- Anche con un buon risultato, ScanConverter non userebbe subito il Neural Engine:
  llama-server accetta immagini, non i numeri prodotti da Core ML. Servirebbe un
  piccolo motore nostro (vedi sotto).

## Per chi sviluppa

- `convert/`: conversione e riferimenti (Linux o Mac, Python 3.12, `torch==2.7.0`,
  `transformers==5.27.1`, `coremltools==9.0`). `convert_layout.py`, `convert_vision.py`,
  `make_refs.py`, tutti con `--out`.
- `Sources/`: il programma (`swift build -c release`).
- Modelli: `layout_encoder` e `layout_decoder` (800×800); `vision` multifunzione con
  bucket `h112w1792`, `h224w1792`, `h448w1792`, `h1008w1008` (pesi condivisi,
  fp16). Il ritaglio va in alto a sinistra; `mask`, `wy` e `wxt` escludono il
  riempimento (`make_inputs` in `vision_model.py`).
- Per usare l'encoder nell'app: llama.cpp non ha un percorso Core ML per la visione, ma
  `mtmd_helper_decode_image_chunk(..., float * encoded_embd, ...)` di libmtmd accetta
  embedding calcolati fuori. Servirebbe un eseguibile che colleghi libllama e libmtmd,
  o una modifica a llama-server.
