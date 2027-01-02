/*
  Persistenza locale delle configurazioni (chiavi API ed endpoint).
  Le chiavi restano SOLO nel localStorage del browser dell'utente: non
  vengono mai inviate a nessun server tranne le due API ufficiali chiamate
  direttamente dal client.
*/

import { ENGINES, PHASES, PHASE_DEFAULTS, normalizeEngine } from './phases.js';
import { defaultLocalRuntime, llamacppIdFor } from './llamacpp.js';

const KEYS = {
  nvidia: 'sc.nvidiaApiKey',
  google: 'sc.googleApiKey',
  nvidiaEndpoint: 'sc.nvidiaEndpoint',
  phases: 'sc.phases',
  pdfTextMode: 'sc.pdfTextMode',
  maxPages: 'sc.maxPages',
  chunkSize: 'sc.chunkSize',
  fixTypos: 'sc.fixTypos',
  ocrLongSide: 'sc.ocrLongSide',
  formatWorkflow: 'sc.formatWorkflow',
  compareOcr: 'sc.compareOcr',
  refineTables: 'sc.refineTables',
  cleanPages: 'sc.cleanPages',
  useHeadingSize: 'sc.useHeadingSize',
  localEndpoint: 'sc.localEndpoint',
  localModel: 'sc.localModel',
  localOcrEndpoint: 'sc.localOcrEndpoint',
  paddleMode: 'sc.paddleMode',
  paddleUrl: 'sc.paddleUrl',
  paddleToken: 'sc.paddleToken',
  paddleLocalEndpoint: 'sc.paddleLocalEndpoint',
  paddleOllamaModel: 'sc.paddleOllamaModel',
  paddleLlamaModel: 'sc.paddleLlamaModel',
  localRuntime: 'sc.localRuntime',
  paddleLayout: 'sc.paddleLayout',
  fastReading: 'sc.fastReading',
  docContext: 'sc.docContext',
  sourceLang: 'sc.sourceLang',
  targetLang: 'sc.targetLang',
  translateOverlap: 'sc.translateOverlap',
};

// Chiavi delle versioni precedenti: lette una sola volta per costruire
// `phases`, poi non più scritte. Restano nel localStorage dell'utente senza
// dare fastidio — riscriverle significherebbe mantenere due verità.
const LEGACY = {
  nvidiaModel: 'sc.nvidiaModel',
  geminiModel: 'sc.geminiModel',
  geminiOcrModel: 'sc.geminiOcrModel',
  geminiTypstModel: 'sc.geminiTypstModel',
  ocrEngine: 'sc.ocrEngine',
  typstEngine: 'sc.typstEngine',
  nvidiaTypstModel: 'sc.nvidiaTypstModel',
  fixEngine: 'sc.fixEngine',
  fixModel: 'sc.fixModel',
  localModel: 'sc.localModel',
};

export const DEFAULTS = {
  // Endpoint hosted verificato: il NIM Nemotron-Parse risponde qui (stile
  // OpenAI chat/completions). Il vecchio ai.api.nvidia.com/gr/... dava 404.
  nvidiaEndpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
  // Motore e modello di OGNI fase: vedi phases.js. Una sola convenzione al
  // posto delle cinque coppie sparse di prima.
  phases: PHASE_DEFAULTS,
  // Ingestione dei PDF con layer di testo (vettoriali / già OCR'd):
  //  'auto' → usa il testo del PDF quando c'è, saltando l'OCR NVIDIA;
  //  'ocr'  → rasterizza sempre e passa da Nemotron-Parse (per estrarre figure).
  pdfTextMode: 'auto',
  maxPages: 20, // pagine PDF per singolo caricamento
  chunkSize: 5000, // caratteri per richiesta di struttura o traduzione
  // Correzione conservativa dei refusi OCR (accenti, parole saltate,
  // virgolette) durante la strutturazione in Typst. Attiva di default: usa il
  // contesto di frase che il dizionario per-parola non ha.
  fixTypos: true,
  // Lato lungo (px) di rasterizzazione dei PDF per l'OCR. Più alto = più
  // accurato su scansioni pessime, ma payload/tempi maggiori. 2600 ≈ 320 DPI.
  ocrLongSide: 2600,
  // 'legacy': conversione completa tramite LLM; 'strict': testo immutabile,
  // renderer Typst deterministico e verifiche bloccanti.
  // «Fedeltà massima» è il flusso predefinito: il Typst lo scrive l'app con
  // regole fisse, il modello sceglie solo lo stile.
  formatWorkflow: 'strict',
  compareOcr: false,
  // Riparsing delle tabelle ritagliandole e rimandandole al modello vision:
  // la struttura righe/colonne si recupera solo dall'immagine. Richiede bbox
  // (motore OCR NVIDIA) e la chiave Google.
  refineTables: false,
  // Raddrizza le pagine (inclinazione e curvatura vicino alla rilegatura) e
  // schiarisce il fondo grigio prima dell'OCR. Le pagine dritte restano intatte.
  cleanPages: true,
  // Usa la dimensione dei titoli (relativa al testo vicino) per la gerarchia.
  useHeadingSize: true,
  // Pipeline LOCALE (branch sperimentale): un server OpenAI-compatibile sulla
  // macchina dell'utente per le fasi testuali, e un sidecar che incapsula
  // Nemotron OCR v2 per la fase immagine → testo. Nessuna chiave richiesta.
  localEndpoint: 'http://localhost:11434/v1/chat/completions',
  localOcrEndpoint: 'http://localhost:8000/ocr',
  // PaddleOCR-VL: 'online' usa il servizio gratuito di Baidu AI Studio
  // (indirizzo e token personali), 'local' il server in tools/paddle-ocr.
  paddleMode: 'online',
  paddleUrl: '',
  paddleLocalEndpoint: 'http://localhost:8001/layout-parsing',
  // Modello di visione su Ollama per la modalità «ollama».
  paddleOllamaModel: 'hf.co/PaddlePaddle/PaddleOCR-VL-1.8-GGUF',
  // Lettore di llama.cpp (id del catalogo) per la modalità «llamacpp».
  paddleLlamaModel: 'paddleocr-vl-1.8',
  // Runtime dei modelli locali: 'llamacpp' (Mac, nell'app) o 'ollama'. Il
  // valore reale si ricava da defaultLocalRuntime() se non è mai stato scelto.
  localRuntime: '',
  // Analisi dell'impaginazione (PP-DocLayoutV4 nell'app) prima della lettura.
  paddleLayout: true,
  fastReading: false,
  // Traduzione (fase separata, mai in sovrascrittura dell'originale).
  sourceLang: 'auto',
  targetLang: 'en',
  // Frasi di contesto passate prima e dopo ogni blocco da tradurre: senza,
  // il modello non sa a cosa si riferiscono i pronomi a cavallo del taglio.
  translateOverlap: 2,
  // Contesto del documento in una frase (dominio, autori, termini ricorrenti).
  // Serve ai modelli per NON "correggere" il lessico specialistico: senza,
  // «parentificazione» o «ipercircolarità» sembrano refusi da aggiustare.
  docContext: '',
};

const RETIRED_MODELS = new Set(['z-ai/glm-5.2', 'z-ai/glm5', 'z-ai/glm-5']);

const PDF_MODES = ['auto', 'ocr'];
const FORMAT_WORKFLOWS = ['legacy', 'strict', 'scan'];

const LIMITS = {
  maxPages: { min: 1, max: 2000 },
  chunkSize: { min: 1000, max: 30000 },
  ocrLongSide: { min: 1000, max: 5000 },
  translateOverlap: { min: 0, max: 6 },
};

function readInt(key, fallback, { min, max }) {
  const raw = read(key, '');
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Endpoint non più validi salvati da versioni precedenti: vengono migrati
// automaticamente al default corrente.
const LEGACY_NVIDIA_ENDPOINTS = [
  'https://ai.api.nvidia.com/v1/gr/meta/nemotron-parse-1.1',
];

function read(key, fallback = '') {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* storage non disponibile (modalità privata): si procede in memoria */
  }
}

/**
 * Ricostruisce `phases` dai campi sparsi delle versioni precedenti.
 *
 * Chi aggiorna l'app non deve riconfigurare nulla: la coppia motore/modello
 * che aveva scelto per ogni fase viene ritrovata dov'era. La traduzione non
 * esisteva prima, quindi parte dai suoi default.
 */
function migratedPhases() {
  const geminiFallback = read(LEGACY.geminiModel, PHASE_DEFAULTS.typst.models.gemini);
  const localFallback = read(LEGACY.localModel, PHASE_DEFAULTS.typst.models.local);
  const legacy = {
    ocr: {
      engine: read(LEGACY.ocrEngine, ''),
      models: {
        nvidia: read(LEGACY.nvidiaModel, ''),
        gemini: read(LEGACY.geminiOcrModel, geminiFallback),
        local: '',
      },
    },
    typst: {
      engine: read(LEGACY.typstEngine, ''),
      models: {
        nvidia: read(LEGACY.nvidiaTypstModel, ''),
        gemini: read(LEGACY.geminiTypstModel, geminiFallback),
        local: localFallback,
      },
    },
    // Rilettura e riparazione condividevano `fixEngine`/`fixModel`: restano
    // separate d'ora in poi, ma partono dalla stessa scelta di prima.
    proof: {
      engine: read(LEGACY.fixEngine, ''),
      models: { nvidia: read(LEGACY.fixModel, ''), gemini: geminiFallback, local: localFallback },
    },
    fix: {
      engine: read(LEGACY.fixEngine, ''),
      models: { nvidia: read(LEGACY.fixModel, ''), gemini: geminiFallback, local: localFallback },
    },
    // La traduzione non esisteva nelle vecchie versioni: non deve ereditare
    // per caso il modello generalista usato per Typst e rilettura.
    translate: { engine: '', models: {} },
  };

  const out = {};
  for (const phase of PHASES) {
    const base = PHASE_DEFAULTS[phase];
    const old = legacy[phase] || {};
    const models = { ...base.models };
    for (const engine of ENGINES) {
      const value = String(old.models?.[engine] || '').trim();
      if (value) models[engine] = value;
    }
    out[phase] = { engine: normalizeEngine(phase, old.engine || base.engine), models };
  }
  return out;
}

function loadPhases() {
  let stored = null;
  try {
    stored = JSON.parse(read(KEYS.phases, 'null'));
  } catch {
    stored = null;
  }
  if (!stored || typeof stored !== 'object') return migratedPhases();
  const out = {};
  for (const phase of PHASES) {
    const base = PHASE_DEFAULTS[phase];
    const saved = stored[phase];
    const models = { ...base.models };
    for (const engine of ENGINES) {
      const value = String(saved?.models?.[engine] || '').trim();
      // Modelli ritirati da NVIDIA: chi li aveva salvati passa al default.
      if (RETIRED_MODELS.has(value)) continue;
      if (value) {
        // qwen3:8b era il precedente default locale (per la traduzione, il
        // modello poi sostituito da uno dedicato più rapido). Chi aveva
        // scelto un modello diverso conserva la scelta; il vecchio default
        // passa al default attuale della fase.
        models[engine] = engine === 'local' && value === 'qwen3:8b'
          ? base.models.local
          : value;
      }
    }
    out[phase] = { engine: normalizeEngine(phase, saved?.engine || base.engine), models };
  }
  return out;
}

/** Nell'app Tauri il server Python non esiste: chi lo usava passa a llama.cpp. */
function readPaddleMode() {
  const mode = read(KEYS.paddleMode, DEFAULTS.paddleMode);
  if (mode === 'local' && globalThis.window?.scanConverterDesktop?.shell === 'tauri') return 'llamacpp';
  return ['local', 'ollama', 'llamacpp'].includes(mode) ? mode : 'online';
}

export function loadSettings() {
  let nvidiaEndpoint = read(KEYS.nvidiaEndpoint, DEFAULTS.nvidiaEndpoint);
  if (LEGACY_NVIDIA_ENDPOINTS.includes(nvidiaEndpoint)) {
    nvidiaEndpoint = DEFAULTS.nvidiaEndpoint;
  }
  return {
    nvidiaApiKey: read(KEYS.nvidia),
    googleApiKey: read(KEYS.google),
    nvidiaEndpoint,
    phases: loadPhases(),
    pdfTextMode: PDF_MODES.includes(read(KEYS.pdfTextMode, DEFAULTS.pdfTextMode))
      ? read(KEYS.pdfTextMode, DEFAULTS.pdfTextMode)
      : DEFAULTS.pdfTextMode,
    maxPages: readInt(KEYS.maxPages, DEFAULTS.maxPages, LIMITS.maxPages),
    chunkSize: readInt(KEYS.chunkSize, DEFAULTS.chunkSize, LIMITS.chunkSize),
    fixTypos: readBool(KEYS.fixTypos, DEFAULTS.fixTypos),
    ocrLongSide: readInt(KEYS.ocrLongSide, DEFAULTS.ocrLongSide, LIMITS.ocrLongSide),
    formatWorkflow: FORMAT_WORKFLOWS.includes(read(KEYS.formatWorkflow, DEFAULTS.formatWorkflow))
      ? read(KEYS.formatWorkflow, DEFAULTS.formatWorkflow)
      : DEFAULTS.formatWorkflow,
    compareOcr: readBool(KEYS.compareOcr, DEFAULTS.compareOcr),
    refineTables: readBool(KEYS.refineTables, DEFAULTS.refineTables),
    cleanPages: readBool(KEYS.cleanPages, DEFAULTS.cleanPages),
    useHeadingSize: readBool(KEYS.useHeadingSize, DEFAULTS.useHeadingSize),
    localEndpoint: read(KEYS.localEndpoint, DEFAULTS.localEndpoint),
    localOcrEndpoint: read(KEYS.localOcrEndpoint, DEFAULTS.localOcrEndpoint),
    paddleMode: readPaddleMode(),
    // La vecchia versione comunitaria (MedAIBase) non passa le immagini al
    // modello su Ollama, e la 1.6 ufficiale è superata dalla 1.8: chi aveva
    // una delle due passa alla versione ufficiale attuale.
    paddleLlamaModel: llamacppIdFor(read(KEYS.paddleLlamaModel, '')) || DEFAULTS.paddleLlamaModel,
    localRuntime: ['llamacpp', 'ollama'].includes(read(KEYS.localRuntime, ''))
      ? read(KEYS.localRuntime, '')
      : defaultLocalRuntime(),
    paddleOllamaModel: /^(MedAIBase\/PaddleOCR-VL|hf\.co\/PaddlePaddle\/PaddleOCR-VL-1\.6-GGUF)/i
      .test(read(KEYS.paddleOllamaModel, ''))
      ? DEFAULTS.paddleOllamaModel
      : read(KEYS.paddleOllamaModel, DEFAULTS.paddleOllamaModel),
    paddleLayout: readBool(KEYS.paddleLayout, DEFAULTS.paddleLayout),
    fastReading: readBool(KEYS.fastReading, DEFAULTS.fastReading),
    paddleUrl: read(KEYS.paddleUrl, DEFAULTS.paddleUrl),
    paddleToken: read(KEYS.paddleToken),
    paddleLocalEndpoint: read(KEYS.paddleLocalEndpoint, DEFAULTS.paddleLocalEndpoint),
    docContext: read(KEYS.docContext, DEFAULTS.docContext),
    sourceLang: read(KEYS.sourceLang, DEFAULTS.sourceLang),
    targetLang: read(KEYS.targetLang, DEFAULTS.targetLang),
    translateOverlap: readInt(
      KEYS.translateOverlap,
      DEFAULTS.translateOverlap,
      LIMITS.translateOverlap,
    ),
  };
}

/** Legge un booleano ('1'/'0'); assente → fallback. */
function readBool(key, fallback) {
  const v = read(key, '');
  if (v === '1') return true;
  if (v === '0') return false;
  return fallback;
}

// Dizionario personale del controllo ortografico: parole (minuscole) che
// l'utente ha marcato come corrette (nomi propri, termini tecnici) e che non
// vanno più segnalate né inviate all'AI.
const SPELL_IGNORE_KEY = 'sc.spellIgnore';

/** @returns {string[]} parole ignorate (minuscole) */
export function loadSpellIgnore() {
  try {
    const v = JSON.parse(localStorage.getItem(SPELL_IGNORE_KEY));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Aggiunge parole al dizionario personale. @returns {string[]} lista aggiornata */
export function addSpellIgnore(words) {
  const cur = new Set(loadSpellIgnore());
  for (const w of words || []) {
    if (typeof w === 'string' && w.trim()) cur.add(w.trim().toLowerCase());
  }
  const list = [...cur];
  write(SPELL_IGNORE_KEY, JSON.stringify(list));
  return list;
}

/** Toglie parole dal dizionario personale. @returns {string[]} lista aggiornata */
export function removeSpellIgnore(words) {
  const drop = new Set((words || []).map((w) => String(w).trim().toLowerCase()).filter(Boolean));
  const list = loadSpellIgnore().filter((w) => !drop.has(w));
  write(SPELL_IGNORE_KEY, JSON.stringify(list));
  return list;
}

/**
 * Dizionario personale come testo: una parola per riga, in ordine.
 *
 * Un file di testo, non un formato dell'applicazione: si legge, si modifica a
 * mano e si passa a un altro computer senza chiedere il permesso a nessuno.
 */
export function exportSpellIgnore() {
  const words = [...new Set(loadSpellIgnore())].sort((a, b) => a.localeCompare(b, 'it'));
  return `# Dizionario personale ScanConverter — ${words.length} parole\n${words.join('\n')}\n`;
}

/**
 * Importa un dizionario personale.
 *
 * Accetta il testo esportato (righe, con eventuali commenti «#») e anche un
 * semplice array JSON, così un file scritto a mano o salvato da una versione
 * precedente non viene rifiutato per un dettaglio di formato.
 *
 * @param {string} text
 * @param {{replace?: boolean}} [options] `replace` sostituisce invece di unire
 * @returns {{added:number, total:number, words:string[]}}
 */
export function importSpellIgnore(text, options = {}) {
  const raw = String(text || '');
  let incoming = [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) incoming = parsed;
  } catch {
    incoming = raw.split(/\r?\n/);
  }
  const words = incoming
    .map((line) => String(line).trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((word) => word.toLowerCase());
  if (!words.length) throw new Error('Nessuna parola trovata nel file.');
  const before = new Set(options.replace ? [] : loadSpellIgnore());
  const added = words.filter((word) => !before.has(word)).length;
  if (options.replace) write(SPELL_IGNORE_KEY, JSON.stringify([]));
  const list = addSpellIgnore(words);
  return { added, total: list.length, words: list };
}

function writeInt(key, value, fallback, { min, max }) {
  const n = parseInt(value, 10);
  const clamped = Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  write(key, String(clamped));
}

export function saveSettings(s) {
  write(KEYS.nvidia, s.nvidiaApiKey?.trim());
  write(KEYS.google, s.googleApiKey?.trim());
  write(KEYS.nvidiaEndpoint, s.nvidiaEndpoint?.trim() || DEFAULTS.nvidiaEndpoint);
  writePhases(s.phases);
  write(KEYS.pdfTextMode, PDF_MODES.includes(s.pdfTextMode) ? s.pdfTextMode : DEFAULTS.pdfTextMode);
  writeInt(KEYS.maxPages, s.maxPages, DEFAULTS.maxPages, LIMITS.maxPages);
  writeInt(KEYS.chunkSize, s.chunkSize, DEFAULTS.chunkSize, LIMITS.chunkSize);
  write(KEYS.fixTypos, s.fixTypos ? '1' : '0');
  writeInt(KEYS.ocrLongSide, s.ocrLongSide, DEFAULTS.ocrLongSide, LIMITS.ocrLongSide);
  write(
    KEYS.formatWorkflow,
    FORMAT_WORKFLOWS.includes(s.formatWorkflow) ? s.formatWorkflow : DEFAULTS.formatWorkflow,
  );
  write(KEYS.compareOcr, s.compareOcr ? '1' : '0');
  write(KEYS.refineTables, s.refineTables ? '1' : '0');
  write(KEYS.cleanPages, s.cleanPages ? '1' : '0');
  write(KEYS.useHeadingSize, s.useHeadingSize === false ? '0' : '1');
  write(KEYS.localEndpoint, s.localEndpoint?.trim() || DEFAULTS.localEndpoint);
  write(KEYS.localOcrEndpoint, s.localOcrEndpoint?.trim() || DEFAULTS.localOcrEndpoint);
  write(KEYS.paddleMode, ['local', 'ollama', 'llamacpp'].includes(s.paddleMode) ? s.paddleMode : 'online');
  write(KEYS.paddleLlamaModel, llamacppIdFor(s.paddleLlamaModel) || DEFAULTS.paddleLlamaModel);
  write(KEYS.localRuntime, ['llamacpp', 'ollama'].includes(s.localRuntime) ? s.localRuntime : '');
  write(KEYS.paddleOllamaModel, s.paddleOllamaModel?.trim() || DEFAULTS.paddleOllamaModel);
  write(KEYS.paddleLayout, s.paddleLayout === false ? '0' : '1');
  write(KEYS.fastReading, s.fastReading === true ? '1' : '0');
  write(KEYS.paddleUrl, s.paddleUrl?.trim() || '');
  write(KEYS.paddleToken, s.paddleToken?.trim() || '');
  write(KEYS.paddleLocalEndpoint, s.paddleLocalEndpoint?.trim() || DEFAULTS.paddleLocalEndpoint);
  write(KEYS.docContext, s.docContext?.trim() || '');
  write(KEYS.sourceLang, s.sourceLang?.trim() || DEFAULTS.sourceLang);
  write(KEYS.targetLang, s.targetLang?.trim() || DEFAULTS.targetLang);
  writeInt(
    KEYS.translateOverlap,
    s.translateOverlap,
    DEFAULTS.translateOverlap,
    LIMITS.translateOverlap,
  );
}

/**
 * Salva le fasi come un unico oggetto: aggiungere una fase o un motore non
 * richiede più di inventare una chiave nuova nel localStorage.
 */
function writePhases(phases) {
  const out = {};
  for (const phase of PHASES) {
    const base = PHASE_DEFAULTS[phase];
    const saved = phases?.[phase];
    const models = {};
    for (const engine of ENGINES) {
      models[engine] = String(saved?.models?.[engine] ?? base.models[engine] ?? '').trim();
    }
    out[phase] = { engine: normalizeEngine(phase, saved?.engine || base.engine), models };
  }
  write(KEYS.phases, JSON.stringify(out));
}
