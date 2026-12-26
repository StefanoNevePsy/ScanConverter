/*
  Analisi dell'impaginazione con PP-DocLayoutV4 — la parte che non dipende
  dal motore di calcolo: lettura dell'uscita del modello, pulizia delle zone,
  traduzione nei tipi della pipeline, scelta di cosa far leggere all'OCR.

  Perché un modello di impaginazione separato dall'OCR: il lettore (es.
  PaddleOCR-VL su Ollama) trascrive bene ma non sa cosa sta leggendo. Qui
  ogni zona arriva all'OCR già classificata — titolo, paragrafo, didascalia,
  nota — e ritagliata: un titolo letto da solo non si fonde col paragrafo
  sotto, e la sua posizione e dimensione restano note per la gerarchia.
*/

/** Etichette del modello, nell'ordine dei suoi indici (inference.yml ufficiale). */
export const LAYOUT_LABELS = [
  'abstract', 'algorithm', 'aside_text', 'chart', 'content', 'display_formula',
  'doc_title', 'figure_title', 'footer', 'footer_image', 'footnote', 'formula_number',
  'header', 'header_image', 'image', 'inline_formula', 'number', 'paragraph_title',
  'reference', 'reference_content', 'seal', 'table', 'text', 'vertical_text', 'vision_footnote',
];

/** Etichetta del modello → tipo della pipeline (quelli di Nemotron-Parse). */
const TYPE_OF = {
  doc_title: 'Title',
  paragraph_title: 'Section-header',
  text: 'Text',
  abstract: 'Text',
  content: 'Text',
  aside_text: 'Text',
  vertical_text: 'Text',
  algorithm: 'Text',
  reference: 'Text',
  reference_content: 'Text',
  figure_title: 'Caption',
  footnote: 'Footnote',
  vision_footnote: 'Footnote',
  table: 'Table',
  display_formula: 'Formula',
  image: 'Picture',
  chart: 'Picture',
  seal: 'Picture',
  header_image: 'Picture',
  footer_image: 'Picture',
  header: 'Page-header',
  footer: 'Page-footer',
  number: 'Page-footer',
};

/** Zone che non si leggono: arredo di pagina, formule dentro il testo. */
const SKIP = new Set(['header', 'footer', 'number', 'inline_formula', 'formula_number', 'header_image', 'footer_image']);

export const INPUT_SIZE = 800;

/**
 * Prepara il tensore d'ingresso: pagina stirata a 800×800 (come in
 * addestramento, senza mantenere le proporzioni), RGB in CHW, valori 0–1.
 * @param {Uint8ClampedArray} rgba  pixel della pagina già ridotta a 800×800
 */
export function toInputTensor(rgba) {
  const S = INPUT_SIZE;
  const out = new Float32Array(3 * S * S);
  for (let i = 0, p = 0; i < S * S; i++, p += 4) {
    out[i] = rgba[p] / 255;
    out[S * S + i] = rgba[p + 1] / 255;
    out[2 * S * S + i] = rgba[p + 2] / 255;
  }
  return out;
}

const iou = (a, b) => {
  const x0 = Math.max(a.xmin, b.xmin);
  const y0 = Math.max(a.ymin, b.ymin);
  const x1 = Math.min(a.xmax, b.xmax);
  const y1 = Math.min(a.ymax, b.ymax);
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const area = (r) => (r.xmax - r.xmin) * (r.ymax - r.ymin);
  return inter / (area(a) + area(b) - inter || 1);
};

const areaOf = (r) => Math.max(0, r.xmax - r.xmin) * Math.max(0, r.ymax - r.ymin);
const overlapOf = (a, b) => areaOf({
  xmin: Math.max(a.xmin, b.xmin), ymin: Math.max(a.ymin, b.ymin), xmax: Math.min(a.xmax, b.xmax), ymax: Math.min(a.ymax, b.ymax),
});

/**
 * Uscita grezza del modello → zone pulite e ordinate.
 *
 * - soglia bassa (0,35): sulle aperture di capitolo «CAPITOLO» e gli autori
 *   escono con sicurezza 0,45–0,48 e una soglia standard li perderebbe;
 * - la stessa zona proposta con due etichette resta una volta sola, con
 *   l'etichetta più sicura; una zona DENTRO un'altra non si legge due volte
 *   (era l'origine delle frasi ripetute);
 * - coordinate in frazioni della pagina, ordine di lettura del modello.
 *
 * @param {Float32Array|number[]} data   righe [classe, punteggio, 4 angoli x,y]
 * @param {number} rows
 * @param {number} width   larghezza della pagina in pixel (coordinate del modello)
 * @param {number} height
 * @param {{queries?:ArrayLike<number>, before?:ArrayLike<number>, threshold?:number}} [extra]
 *   queries: indice di ogni riga nella matrice; before[i*300+j] > 0 = i si legge prima di j
 */
export function parseLayoutOutput(data, rows, width, height, { queries, before, threshold = 0.35 } = {}) {
  const STEP = 10;
  const clamp = (v) => Math.min(1, Math.max(0, v));
  const regions = [];
  for (let r = 0; r < rows; r++) {
    const o = r * STEP;
    const score = Number(data[o + 1]);
    if (!(score >= 0.2)) continue;
    const label = LAYOUT_LABELS[Math.round(Number(data[o]))];
    if (!label) continue;
    const xs = [2, 4, 6, 8].map((k) => clamp(Number(data[o + k]) / width));
    const ys = [3, 5, 7, 9].map((k) => clamp(Number(data[o + k]) / height));
    const bbox = { xmin: Math.min(...xs), ymin: Math.min(...ys), xmax: Math.max(...xs), ymax: Math.max(...ys) };
    if (bbox.xmax - bbox.xmin < 0.005 || bbox.ymax - bbox.ymin < 0.003) continue;
    regions.push({ label, score, bbox, query: queries ? Number(queries[r]) : r });
  }
  const kept = dropNested(openReferences(wholeScales(regions).filter((r) => r.score >= threshold)));
  // Testatina per il modello, ma con il dubbio che sia un titolo: lo si tiene a mente.
  for (const r of kept) {
    r.maybeTitle = r.label === 'header'
      && regions.some((o) => /title$/.test(o.label) && iou(o.bbox, r.bbox) > 0.7);
  }
  const size = before ? Math.round(Math.sqrt(before.length)) : 0;
  const first = (a, b) => (before
    ? Number(before[a.query * size + b.query]) > 0
    : a.bbox.ymin < b.bbox.ymin || (a.bbox.ymin === b.bbox.ymin && a.bbox.xmin < b.bbox.xmin));
  // Ogni zona vale quante ne precede: regge anche se qualche confronto si contraddice.
  const wins = new Map(kept.map((a) => [a, kept.filter((b) => b !== a && first(a, b)).length]));
  return kept
    .sort((a, b) => wins.get(b) - wins.get(a) || a.bbox.ymin - b.bbox.ymin)
    .map(({ label, score, bbox, maybeTitle }, order) => ({ label, score, bbox, order, ...(maybeTitle && { maybeTitle }) }));
}

/**
 * Una scala («0% 10% … 100%») arriva come una fascia incerta e tante caselle
 * più sicure, che da sole diventerebbero tanti paragrafi: vince la fascia.
 */
function wholeScales(regions) {
  const isBand = ({ label, bbox }) => (label === 'text' || label === 'table')
    && bbox.ymax - bbox.ymin < 0.035 && bbox.xmax - bbox.xmin > 0.3;
  const cellsOf = (band) => regions.filter((r) => r.bbox.xmax - r.bbox.xmin < 0.2 * (band.bbox.xmax - band.bbox.xmin)
    && overlapOf(r.bbox, band.bbox) > 0.75 * areaOf(r.bbox));
  const bands = regions.filter((r) => isBand(r) && dropNested(cellsOf(r)).length >= 4);
  if (!bands.length) return regions;
  const cells = new Set(bands.flatMap(cellsOf));
  // Fra più fasce sulla stessa riga la più larga: non taglia la prima e l'ultima casella.
  const width = (r) => r.bbox.xmax - r.bbox.xmin;
  return regions
    .filter((r) => !cells.has(r))
    .map((r) => (bands.includes(r) ? { ...r, label: 'table', score: 1 + width(r) } : r));
}

/** La bibliografia è un contenitore: se le singole voci ci sono, si leggono quelle. */
function openReferences(regions) {
  const entries = regions.filter((r) => r.label === 'reference_content');
  return regions.filter((r) => {
    if (r.label !== 'reference') return true;
    const inside = entries.filter((e) => overlapOf(e.bbox, r.bbox) > 0.75 * areaOf(e.bbox));
    const covered = inside.reduce((sum, e) => sum + e.bbox.ymax - e.bbox.ymin, 0);
    return inside.length < 2 || covered < 0.5 * (r.bbox.ymax - r.bbox.ymin);
  });
}

/** Toglie doppioni e zone annidate, così nessuna riga viene letta due volte. */
export function dropNested(regions) {
  const kept = [];
  for (const r of [...regions].sort((a, b) => b.score - a.score)) {
    let current = r;
    for (const k of kept) {
      const inter = overlapOf(k.bbox, current.bbox);
      const small = Math.min(areaOf(k.bbox), areaOf(current.bbox));
      if (iou(k.bbox, current.bbox) > 0.7) current = null;
      else if (small && inter / small > 0.6) {
        // Annidata nella più sicura: già letta. Se invece CONTIENE quella più
        // sicura (un paragrafo col suo titolo), le resta la parte libera.
        current = areaOf(current.bbox) <= areaOf(k.bbox) ? null : cutAway(current, k.bbox);
      }
      if (!current) break;
    }
    if (current) kept.push(current);
  }
  return kept;
}

/** La parte più alta di `region` sopra o sotto `box`; null se non resta una riga. */
function cutAway(region, box) {
  const above = Math.max(0, box.ymin - region.bbox.ymin);
  const below = Math.max(0, region.bbox.ymax - box.ymax);
  if (Math.max(above, below) < 0.008) return null;
  return {
    ...region,
    bbox: below >= above ? { ...region.bbox, ymin: box.ymax } : { ...region.bbox, ymax: box.ymin },
  };
}

/**
 * Il ritaglio da leggere: un po' di margine attorno alla zona, ma MAI sopra le
 * vicine. Una fetta della riga accanto, tagliata a metà, il lettore non la
 * salta: la indovina, e nel documento finisce una frase che non esiste.
 *
 * @returns {{box:object, hide:object[]}} riquadro, e pezzi di altre zone da coprire
 */
export function cropPlan(region, all, pad = 0.006) {
  const { bbox } = region;
  const box = paddedBox(bbox, pad);
  const hide = [];
  for (const other of all) {
    if (other === region) continue;
    const o = other.bbox;
    if (Math.min(o.xmax, box.xmax) <= Math.max(o.xmin, box.xmin)) continue;
    const middle = (o.ymin + o.ymax) / 2;
    const own = (bbox.ymin + bbox.ymax) / 2;
    const sameBand = Math.min(o.ymax, bbox.ymax) - Math.max(o.ymin, bbox.ymin) > 0.5 * Math.min(o.ymax - o.ymin, bbox.ymax - bbox.ymin);
    const spans = Math.min(o.xmax, bbox.xmax) - Math.max(o.xmin, bbox.xmin) > 0.6 * (bbox.xmax - bbox.xmin);
    if (!sameBand && spans) {
      // Vicina sopra o sotto: ci si ferma a metà dello spazio (o della sovrapposizione).
      if (middle < own) box.ymin = Math.max(box.ymin, Math.min(own, (o.ymax + bbox.ymin) / 2));
      else box.ymax = Math.min(box.ymax, Math.max(own, (o.ymin + bbox.ymax) / 2));
    } else {
      const part = {
        xmin: Math.max(o.xmin, box.xmin), xmax: Math.min(o.xmax, box.xmax),
        ymin: Math.max(o.ymin, box.ymin), ymax: Math.min(o.ymax, box.ymax),
      };
      // Solo ciò che sporge nel margine: quello che è davvero condiviso si legge.
      if (part.ymax > part.ymin && overlapOf(part, bbox) < 0.25 * areaOf(part)) hide.push(part);
    }
  }
  return { box, hide };
}

/**
 * Cosa fare di ogni zona.
 * - 'read'  → ritagliare e far leggere all'OCR con il compito indicato;
 * - 'probe' → immagine piccola: si fa leggere, e se contiene un numero o una
 *             parola breve diventa testo (il «3» nel cerchio dell'apertura
 *             di capitolo), altrimenti resta figura;
 * - 'keep'  → figura: si conserva la geometria, niente testo;
 * - 'skip'  → arredo di pagina: non si legge nemmeno.
 */
export function planRegion(region, all = []) {
  if (isTitleInHeaderPlace(region, all)) return { type: 'Title', action: 'read', task: 'text' };
  if (region.label === 'writing_lines') return { type: 'Writing-lines', action: 'lines' };
  const type = TYPE_OF[region.label] || 'Text';
  if (SKIP.has(region.label)) return { type, action: 'skip' };
  if (type === 'Picture') {
    const { bbox } = region;
    const area = (bbox.xmax - bbox.xmin) * (bbox.ymax - bbox.ymin);
    return { type, action: area < 0.03 ? 'probe' : 'keep' };
  }
  const task = type === 'Table' ? 'table' : type === 'Formula' ? 'formula' : 'text';
  return { type, action: 'read', task };
}

/**
 * «DES» in cima al questionario: sta dove stanno le testatine, ma è centrato e
 * o il modello stesso ha il dubbio, o il corpo è più grande del testo. Una testatina vera non supera mai il testo.
 */
function isTitleInHeaderPlace(region, all) {
  if (region.label !== 'header') return false;
  const { xmin, xmax, ymin, ymax } = region.bbox;
  if (Math.abs((xmin + xmax) / 2 - 0.5) > 0.06 || xmax - xmin > 0.6) return false;
  if (all.some((r) => r.label === 'doc_title')) return false;
  if (region.maybeTitle) return true;
  const heights = all
    .filter((r) => r.label === 'text' || r.label === 'paragraph_title')
    .map((r) => r.bbox.ymax - r.bbox.ymin)
    .sort((a, b) => a - b);
  // Il quarto più basso delle zone è fatto di righe singole.
  const line = heights[Math.floor(heights.length / 4)];
  return Boolean(line) && line < 0.03 && ymax - ymin > 1.2 * line;
}

const SYMBOLS = {
  bullet: '•', cdot: '·', square: '☐', Box: '☐', checkmark: '✓', boxtimes: '☒', rightarrow: '→', to: '→',
  longrightarrow: '→', geqslant: '≥', leqslant: '≤', neq: '≠', approx: '≈', circ: '°', leftarrow: '←', leq: '≤', geq: '≥', times: '×', pm: '±', ldots: '…', dots: '…', cdots: '…',
};

const SUPERSCRIPT = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹' };

/**
 * Il lettore scrive come formula anche ciò che è testo: il numero di una nota
 * «\\(^{2}\\)», «\\(\\geqslant 4\\)», una frase sottolineata. Le formule vere, con
 * le loro variabili, restano formule.
 */
function plainMath(all, inner) {
  if (!/[\\^]/.test(inner)) return all;
  let t = inner;
  let words = '';
  for (let prev = ''; prev !== t;) {
    prev = t;
    t = t.replace(/\\(?:text|textbf|textit|mathrm|mathbf|underline)\s*\{([^{}]*)\}/g, (_, body) => { words += body; return body; });
  }
  t = t
    .replace(/(\d)\s*\\circ\s*(?=\d)/g, '$1 o ') // «1 o 2» con la o scambiata per un cerchietto
    .replace(/\^\s*\{?\s*(\\circ|\d+)\s*\}?/g, (_, v) => (v === '\\circ' ? '°' : [...v].map((d) => SUPERSCRIPT[d]).join('')))
    .replace(/\\([A-Za-z]+)/g, (cmd, name) => SYMBOLS[name] || cmd);
  if (/[\\{}^_]/.test(t)) return all;
  return words || !/\p{L}/u.test(t) ? t.trim() : all;
}

/** Virgolette con uno spazio di troppo all'interno: in stampa si girerebbero al contrario. */
function tightQuotes(text) {
  return text.split('\n').map((line) => {
    if ((line.match(/[“”"]/g) || []).length % 2) return line;
    return line.replace(/(^|[\s([\-–→>])[“”"]([^“”"]*)[“”"](?=$|[\s)\].,;:!?])/g, (all, before, body) => (body.trim() ? `${before}"${body.trim()}"` : all));
  }).join('\n');
}

/**
 * Toglie dal testo letto ciò che sulla pagina non c'è: finti marcatori e
 * didascalie inventate («### Table - … Type: other»), simboli scritti in
 * LaTeX, e la stessa frase ripetuta all'infinito quando il lettore si incanta.
 */
export function cleanReaderText(text) {
  const lines = String(text || '')
    .replace(/<\|[^|>]*\|>/g, '')
    .replace(/\uFFFD+/g, '') // segni che il lettore non sa scrivere
    .replace(/<figure[\s>][\s\S]*?(?:<\/figure>|$)/gi, '')
    .replace(/<\/?(?:div|span|center|p|figcaption|img)\b[^>]*>/gi, '')
    .replace(/\\\((.+?)\\\)/g, plainMath)
    .replace(/(?<![\\$])\$([^$\n]+)\$(?!\$)/g, plainMath)
    .split('\n')
    .filter((l) => !/^\s*#{0,6}\s*(?:Table|Figure|Image|Chart)\s*[-–:].*\bType:\s*\w+/i.test(l))
    .filter((l) => !/^\s*```/.test(l));
  const out = [];
  for (const line of lines) {
    const t = line.trim();
    if (t.length > 3 && out.length >= 2 && out.at(-1).trim() === t && out.at(-2).trim() === t) continue;
    out.push(line);
  }
  return out.join('\n')
    .replace(/^[.·]\s+(?=\p{Lu})/gmu, '') // un puntino di sporco sulla fotocopia
    .replace(/([?.…])\s+(?=S[IÌ]\s+NO\b)/g, '$1\n') // le risposte sotto la domanda
    .replace(/(.{8,120}?)(?:\s*\1){3,}/gs, '$1').trim();
}

/** Un titolo non è un periodo: così lungo, o chiuso da una virgola, è testo. */
export function readsLikeHeading(text, longest = 130) {
  const t = String(text || '').trim();
  if ((t.match(/=/g) || []).length > 2) return false; // «0= Per niente 1= Un po’…» è una legenda
  return t.length <= longest && !/[,;]$/.test(t) && !(t.length > 70 && /[.?]$/.test(t) && longest === 130) && !/^(?:[-–•✓☐]|\p{Ll})/u.test(t);
}

const STARTS_ENTRY = /^(?:[-–•·*✓☐☒→]\s*(?=\S)|\d{1,3}(?:[.)]\s+|-\s+(?=\p{L}))|[a-z]\)\s+|S[IÌ]\s+NO\b)/u;

/**
 * Testo letto da una zona → testo del blocco: righe unite, sillabazione a
 * fine riga sciolta, spazi normalizzati. L'a capo resta dove è voluto: fra le
 * voci di un elenco, numerato o no, e dopo una riga che finisce ben prima del
 * margine. Il resto è solo il testo che va a capo.
 */
export function joinRegionLines(text, type) {
  const lines = String(text || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (type === 'Table') return lines.join('\n');
  const widest = Math.max(0, ...lines.map((l) => l.length));
  const fresh = (l) => STARTS_ENTRY.test(l) || /^[«“"'(]?[\p{Lu}\d]/u.test(l);
  const starts = lines.filter(fresh).length;
  const isList = (lines.length >= 3 && widest <= 90 && starts >= 0.8 * lines.length)
    || (lines.length === 2 && widest <= 40 && starts === 2);
  const out = [];
  lines.forEach((line, i) => {
    const before = lines[i - 1];
    const prev = out.at(-1);
    const breaks = STARTS_ENTRY.test(line)
      || (type === 'Text' && fresh(line) && !/-$/.test(before || '') && (isList || (before || '').length < 0.75 * widest));
    if (!prev || breaks) out.push(line);
    else if (/[\p{L}]-$/u.test(prev) && /^[\p{Ll}]/u.test(line)) out[out.length - 1] = prev.slice(0, -1) + line;
    else out[out.length - 1] = `${prev} ${line}`;
  });
  return tightQuotes(out.join('\n').replace(/[ \t]{2,}/g, ' ').trim());
}

/** Ritaglio con un po' di margine: le lettere ai bordi non vanno tagliate. */
export function paddedBox(bbox, pad = 0.006) {
  return {
    xmin: Math.max(0, bbox.xmin - pad),
    ymin: Math.max(0, bbox.ymin - pad),
    xmax: Math.min(1, bbox.xmax + pad),
    ymax: Math.min(1, bbox.ymax + pad),
  };
}
