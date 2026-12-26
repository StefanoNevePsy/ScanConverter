/*
  llama.cpp gestito dall'app desktop: catalogo dei modelli e ponte verso il
  processo principale. Sul Mac sostituisce Ollama per TUTTI i modelli locali
  (lettura e fasi di testo); un solo modello alla volta resta in memoria e
  l'app li alterna da sola. Il catalogo è lo stesso file letto dal processo
  principale (electron/llamacpp-catalog.json): una sola fonte.
*/
import catalog from '../../electron/llamacpp-catalog.json' with { type: 'json' };

export const LLAMACPP_MODELS = catalog.models;
export const LLAMACPP_LABEL = 'llama.cpp';
export const LLAMACPP_OCR_DEFAULT = 'paddleocr-vl-1.8';
// Compatibilità: nome API del modello di lettura predefinito.
export const LLAMACPP_MODEL = 'PaddleOCR-VL-1.8';

export const llamacppEntry = (id) => LLAMACPP_MODELS.find((m) => m.id === id) || null;
export const NEUTRINO_ID = 'neutrino-2';
const NEUTRINO_FALLBACK = 'gemma4-e4b';

/** Neutrino vuole un Mac con chip Apple e macOS 15+. Senza informazioni si presume di sì. */
export function neutrinoSupported(bridge = llamacppBridge()) {
  if (bridge?.arch && bridge.arch !== 'arm64') return false;
  const major = Number.parseInt(bridge?.systemVersion, 10);
  return !(major < 15);
}

/** Modelli offerti per un ruolo: niente ritirati, niente che qui non può girare. */
export const llamacppByRole = (role) =>
  LLAMACPP_MODELS.filter((m) => m.role === role && !m.retired && (m.runtime !== 'fermion' || neutrinoSupported()));

const normTag = (s) => String(s || '').trim().toLowerCase().replace(/:latest$/, '');

/**
 * Da un nome di modello salvato (id del catalogo o tag di Ollama) all'id del
 * catalogo; null se non lo conosciamo (allora si resta su Ollama). I modelli
 * ritirati (Inkling) portano a Neutrino 2, o a Gemma dove Neutrino non gira.
 */
export function llamacppIdFor(name, bridge = llamacppBridge()) {
  const n = normTag(name);
  if (!n) return null;
  const hit = LLAMACPP_MODELS.find((m) => m.id === n || m.ollamaTags.some((t) => normTag(t) === n));
  if (!hit) return null;
  if (hit.retired || hit.runtime === 'fermion') return neutrinoSupported(bridge) ? NEUTRINO_ID : NEUTRINO_FALLBACK;
  return hit.id;
}

/** Runtime predefinito: llama.cpp solo nell'app per Mac, Ollama altrove. */
export function defaultLocalRuntime(desktop = globalThis.window?.scanConverterDesktop) {
  return desktop?.platform === 'darwin' && typeof desktop?.llamacppEnsure === 'function' ? 'llamacpp' : 'ollama';
}

export const llamacppBridge = () => {
  const d = typeof window !== 'undefined' ? window.scanConverterDesktop : null;
  return d && typeof d.llamacppEnsure === 'function' ? d : null;
};

/** llama.cpp utilizzabile qui: app desktop, Mac, runtime scelto. */
export function llamacppActive(settings, bridge = llamacppBridge()) {
  return Boolean(bridge) && bridge.platform === 'darwin' && settings?.localRuntime === 'llamacpp';
}

/**
 * Prepara (scarica, avvia) un modello e restituisce {endpoint, apiName}.
 * Con `hold` il modello resta in prestito finché non si chiama `release()`:
 * nessuno lo spegne a metà di una richiesta. `apiKey` c'è solo per Neutrino.
 * @param {{id?:string, bridge?:object, hold?:boolean, onProgress?:(p:{stage:string,pct:number,text:string})=>void}} p
 */
export async function ensureLlamacppModel({ id = LLAMACPP_OCR_DEFAULT, bridge = llamacppBridge(), hold = false, onProgress } = {}) {
  if (!bridge) throw new Error('Il motore llama.cpp funziona solo nell’app per computer.');
  const off = bridge.onLlamacppProgress?.((p) => onProgress?.(p));
  try {
    const r = await bridge.llamacppEnsure({ id, ...(hold ? { lease: true } : {}) });
    if (!r?.ok || !r.endpoint) throw new Error(r?.error || 'Impossibile avviare il motore llama.cpp.');
    return {
      endpoint: r.endpoint,
      apiName: r.apiName || llamacppEntry(id)?.apiName || id,
      ...(r.apiKey ? { apiKey: r.apiKey } : {}),
      release: () => {
        if (r.lease) Promise.resolve(bridge.llamacppRelease?.({ lease: r.lease })).catch(() => {});
      },
    };
  } finally {
    off?.();
  }
}

/** Come sopra, ma solo l'endpoint (usato dalla lettura). */
export async function ensureLlamacpp(p = {}) {
  return (await ensureLlamacppModel(p)).endpoint;
}

/**
 * Dove mandare una richiesta di testo locale: con llama.cpp attivo e un
 * modello noto, prepara il modello (alternandolo agli altri) e dà il suo
 * endpoint; in ogni altro caso resta Ollama, così niente si rompe.
 * Chi riceve un `release` lo deve chiamare a richiesta finita.
 */
export async function resolveLocalTarget({ settings, model, ensure = ensureLlamacppModel, bridge = llamacppBridge() }) {
  const ollama = { endpoint: settings?.localEndpoint?.trim() || '', model, runtime: 'ollama' };
  if (!llamacppActive(settings, bridge)) return ollama;
  const id = llamacppIdFor(model, bridge);
  if (!id) return ollama;
  const { endpoint, apiName, apiKey, release } = await ensure({ id, bridge, hold: true });
  return { endpoint, model: apiName, runtime: id === NEUTRINO_ID ? 'fermion' : 'llamacpp', apiKey, release };
}

// Neutrino può bloccarsi con richieste insieme: una alla volta.
let neutrinoTail = Promise.resolve();

/** Prepara il bersaglio, esegue `fn(target)` e restituisce il prestito. */
export async function withLocalTarget({ settings, model, signal, ensure, bridge = llamacppBridge() }, fn) {
  const run = async () => {
    signal?.throwIfAborted();
    const target = await resolveLocalTarget({ settings, model, ensure, bridge });
    try {
      return await fn(target);
    } finally {
      target.release?.();
    }
  };
  if (!llamacppActive(settings, bridge) || llamacppIdFor(model, bridge) !== NEUTRINO_ID) return run();
  const next = neutrinoTail.then(run, run);
  neutrinoTail = next.catch(() => {});
  return next;
}
