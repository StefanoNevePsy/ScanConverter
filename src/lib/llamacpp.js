/*
  Motore llama.cpp gestito dall'app desktop (PaddleOCR-VL 1.8).
  Qui solo il lato renderer: il ponte verso il processo principale.
*/
export const LLAMACPP_MODEL = 'PaddleOCR-VL-1.8';
export const LLAMACPP_LABEL = 'llama.cpp';

export const llamacppBridge = () =>
  typeof window !== 'undefined' && typeof window.scanConverterDesktop?.llamacppEnsure === 'function'
    ? window.scanConverterDesktop
    : null;

/**
 * Prepara (scarica, avvia) il motore e restituisce l'endpoint chat.
 * @param {{bridge?:object, onProgress?:(p:{stage:string,pct:number,text:string})=>void}} p
 */
export async function ensureLlamacpp({ bridge = llamacppBridge(), onProgress } = {}) {
  if (!bridge) throw new Error('Il motore llama.cpp funziona solo nell’app per computer.');
  const off = bridge.onLlamacppProgress?.((p) => onProgress?.(p));
  try {
    const r = await bridge.llamacppEnsure({ model: 'paddleocr-vl-1.8' });
    if (!r?.ok || !r.endpoint) throw new Error(r?.error || 'Impossibile avviare il motore llama.cpp.');
    return r.endpoint;
  } finally {
    off?.();
  }
}
