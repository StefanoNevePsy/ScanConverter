/*
  OCR guidato dall'impaginazione: PP-DocLayoutV4 (nell'app) + un lettore
  (PaddleOCR-VL su Ollama, o un altro modello di visione).

  Ordine, e perché:
  1. ZONE. Il modello di impaginazione trova titoli, paragrafi, voci
     d'elenco, figure, didascalie, note, testatine — con riquadro e ordine
     di lettura. Lavora sulla pagina già raddrizzata, quindi i riquadri
     coincidono con quello che si ritaglia.
  2. SCARTO. Testatine e numeri di pagina non si leggono nemmeno: tempo
     risparmiato e niente testatine da togliere dopo.
  3. LETTURA PER ZONA. Ogni zona è ritagliata e letta da sola, con il
     compito adatto (testo, tabella, formula). Un titolo letto da solo non
     può fondersi con il paragrafo sotto, e il lettore non deve indovinare
     cosa sta leggendo: lo sa la pipeline.
  4. BLOCCHI. Tipo + riquadro + testo + ordine, nella stessa forma di
     Nemotron-Parse: tutto quello che viene dopo (dimensione relativa dei
     titoli, gerarchia, figure ritagliate, didascalie, note) funziona
     senza modifiche.
*/

import { loadImage, cropMasked } from './figures.js';
import { detectLayout } from './layoutModel.js';
import { cleanReaderText, cropPlan, joinRegionLines, planRegion, readsLikeHeading } from './layoutRegions.js';
import { findRules, grayOf, insertByPosition, missedLines, onlyRules, writingLines } from './pageInk.js';
import { pairColumns } from './pairedColumns.js';
import { ollamaRecognize, DEFAULT_OLLAMA_OCR_MODEL } from './ollamaOcr.js';
import { ensureOllamaModel } from './ollamaModels.js';
import { htmlTableToMarkdown } from './paddle.js';

// «R. Castaldo, S. Bari, G. Tocchi» — elenco di autori, non un titolo, anche
// se il modello lo vede come parte del titolo del capitolo.
const AUTHORS_RE = /^(?:[\p{Lu}]\.\s?)+[\p{Lu}][\p{L}'’-]+(?:\s*,\s*(?:[\p{Lu}]\.\s?)+[\p{Lu}][\p{L}'’-]+)+\.?$/u;
const NUMERAL_RE = /^\s*(?:\d{1,3}|[IVXLC]{1,6})\s*$/;

/**
 * Esegue i lavori con al massimo `limit` in parallelo, mantenendo l'ordine.
 */
async function mapLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * LightOnOCR scrive Markdown: in una zona il tipo lo decide il modello di
 * impaginazione, quindi si tolgono «#» iniziali e grassetto/corsivo attorno.
 */
export function stripMarkdownDecor(text) {
  return String(text || '')
    .split('\n')
    .map((l) => l.replace(/^\s*#{1,6}\s+/, '').trim())
    .map((l) => l.replace(/^(\*{1,3}|_{1,3})(.+?)\1$/, '$2'))
    .join('\n');
}

/** Testo letto → blocco della pipeline (o null se la zona va scartata). */
export function regionToBlock(region, plan, text) {
  const base = { bbox: region.bbox, order: region.order };
  if (plan.action === 'lines') return { ...base, type: 'Writing-lines', count: region.count, text: '' };
  if (plan.action === 'keep') return { ...base, type: 'Picture', text: '' };
  text = cleanReaderText(text);
  if (plan.action === 'probe') {
    // Immagine piccola: conta come testo solo se contiene un numero (il «3»
    // nel cerchio dell'apertura di capitolo). Altrimenti è un ornamento.
    return NUMERAL_RE.test(text || '')
      ? { ...base, type: 'Text', text: text.trim() }
      : { ...base, type: 'Picture', text: '' };
  }
  if (['Title', 'Section-header', 'Text'].includes(plan.type)) text = stripMarkdownDecor(text);
  let body = plan.type === 'Table' ? htmlTableToMarkdown(text) : joinRegionLines(text, plan.type);
  if (!body) return null;
  let { type } = plan;
  if ((type === 'Title' || type === 'Section-header') && (AUTHORS_RE.test(body) || !readsLikeHeading(body))) type = 'Text';
  if (type === 'Formula' && !/^\$/.test(body)) body = `$$${body}$$`;
  return { ...base, type, text: body };
}

const ITEM_NUMBER = /^(\d{1,2})[.)]\s/;

/**
 * Domande di un questionario: il modello ne prende qualcuna per titolo perché è
 * in grassetto. Se la domanda prima o quella dopo è testo, lo sono tutte.
 */
export function levelNumberedItems(blocks) {
  const numberOf = (b) => Number((String(b.text || '').match(ITEM_NUMBER) || [])[1]);
  const plain = new Set(blocks.filter((b) => b.type === 'Text').map(numberOf).filter(Boolean));
  if (!plain.size) return blocks;
  // Dalla più vicina in poi: «4.» diventa testo per la «3.», poi «5.» per la «4.».
  const out = [...blocks];
  for (let changed = true; changed;) {
    changed = false;
    out.forEach((b, i) => {
      const n = b.type === 'Section-header' ? numberOf(b) : 0;
      if (!n || !(plain.has(n - 1) || plain.has(n + 1))) return;
      out[i] = { ...b, type: 'Text' };
      plain.add(n);
      changed = true;
    });
  }
  return out;
}

/**
 * Zone del modello + ciò che il modello non vede: righe da compilare e righe
 * di testo saltate. Pura rispetto all'immagine: lavora sui grigi.
 */
export function completeRegions(regions, { gray, w, h }) {
  const rules = findRules(gray, w, h);
  const kept = regions.filter((r) => r.label !== 'text' && r.label !== 'paragraph_title' && r.label !== 'aside_text'
    ? true
    : !onlyRules(gray, w, h, r.bbox, rules));
  let all = kept;
  // Una riga sola fuori posto sta quasi sempre fra due pezzi dello stesso elenco.
  for (const bbox of missedLines(gray, w, h, regions.map((r) => r.bbox), rules)) {
    all = insertByPosition(all, { label: 'text', score: 0, bbox });
  }
  for (const { count, bbox } of writingLines(rules, all.map((r) => r.bbox))) {
    all = insertByPosition(all, { label: 'writing_lines', score: 1, bbox, count });
  }
  return all.map((r, order) => ({ ...r, order }));
}

/**
 * @param {object} p
 * @param {string} p.imageDataUrl  pagina già raddrizzata
 * @param {string} [p.endpoint]    Ollama (chat/completions)
 * @param {string} [p.model]       lettore su Ollama
 * @param {(msg:string)=>void} [p.onDetail]
 * @param {AbortSignal} [p.signal]
 * @param {boolean} [p.skipEnsure]  non scaricare nulla su Ollama (llama.cpp)
 * @param {string} [p.serverLabel]  nome del motore nei messaggi d'errore
 * @returns {Promise<Array<{type:string,bbox:object,text:string,order:number}>>}
 */
export async function layoutOcrBlocks({ imageDataUrl, endpoint, model, onDetail, signal, skipEnsure = false, serverLabel }) {
  if (!skipEnsure) {
    await ensureOllamaModel({
      endpoint,
      model: String(model || DEFAULT_OLLAMA_OCR_MODEL).trim(),
      onProgress: (_t, pct) => onDetail?.(`scarico il modello di lettura (una volta sola): ${pct ?? 0}%`),
      signal,
    });
  }
  const img = await loadImage(imageDataUrl);
  onDetail?.('analisi dell’impaginazione…');
  const found = await detectLayout(img, {
    onProgress: (pct) => onDetail?.(`scarico il modello di impaginazione (una volta sola): ${pct}%`),
  });
  const regions = completeRegions(found, grayOf(img));
  const work = regions.map((region) => ({ region, plan: planRegion(region, regions) })).filter((w) => w.plan.action !== 'skip');
  let done = 0;
  const toRead = work.filter((w) => !['keep', 'lines'].includes(w.plan.action)).length;
  // Due letture alla volta: Ollama serve una richiesta per volta per modello
  // di default, la seconda prepara il ritaglio mentre la prima è in corso.
  const blocks = await mapLimited(work, 2, async ({ region, plan }) => {
    if (signal?.aborted) throw new DOMException('Annullato', 'AbortError');
    if (plan.action === 'keep' || plan.action === 'lines') return regionToBlock(region, plan, '');
    const { box, hide } = cropPlan(region, regions);
    const crop = cropMasked(img, box, hide);
    // Niente inchiostro, niente lettura: su un riquadro vuoto il lettore inventa.
    if (!crop) return null;
    const text = await ollamaRecognize({
      endpoint,
      model,
      imageDataUrl: crop,
      task: plan.action === 'probe' ? 'text' : plan.task,
      signal,
      serverLabel,
    });
    done++;
    onDetail?.(`lettura delle zone ${done}/${toRead}…`);
    return regionToBlock(region, plan, text);
  });
  return pairColumns(levelNumberedItems(blocks.filter(Boolean)));
}
