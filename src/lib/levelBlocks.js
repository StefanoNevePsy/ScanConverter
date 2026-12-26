/*
  Il modello di impaginazione decide zona per zona, senza guardare le vicine:
  di tre titoli gemelli ne può prendere uno per testo. Qui i blocchi della
  pagina si confrontano fra loro e i fratelli tornano uguali.
*/

import { readsLikeHeading } from './layoutRegions.js';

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

/** Forme riconoscibili di un titolo in serie: «FASE 5 …», «Prima giornata». */
function titleShapes(text) {
  const t = String(text || '').trim();
  const label = t.match(/^(\p{L}{3,})\s+(?:\d{1,2}|[IVX]{1,4})(?![\p{L}\d])/u);
  const words = t.split(/\s+/);
  const shapes = [];
  if (label) shapes.push(`inizio ${label[1].toLowerCase()}`);
  if (words.length > 1 && words.length <= 4) shapes.push(`fine ${words.length} ${words.at(-1).toLowerCase()}`);
  return shapes;
}

/** Se almeno due titoli hanno la stessa forma, è titolo anche il terzo preso per testo. */
export function levelSiblingTitles(blocks) {
  const counts = new Map();
  for (const b of blocks) {
    if (b.type !== 'Section-header') continue;
    for (const shape of titleShapes(b.text)) counts.set(shape, (counts.get(shape) || 0) + 1);
  }
  return blocks.map((b) => {
    if (!['Text', 'Caption'].includes(b.type) || b.text.includes('\n') || !readsLikeHeading(b.text)) return b;
    return titleShapes(b.text).some((shape) => counts.get(shape) > 1) ? { ...b, type: 'Section-header' } : b;
  });
}

const ODD_BULLET = /^[&%§¤►▪◆❖❑✓✔☑☐•·*]\s*(?=[\p{L}«“"(])/u;
const isEntry = (b) => b.type === 'Text' && b.bbox && !b.text.includes('\n');

/**
 * Voci d'elenco con un segno decorativo (spunte, frecce, quadratini): il
 * lettore lo trascrive ogni volta in modo diverso o lo salta. Se più voci
 * allineate ne hanno uno, l'elenco è quello di tutte.
 */
export function levelBullets(blocks) {
  const out = [...blocks];
  const seen = new Set();
  blocks.forEach((first, i) => {
    if (seen.has(i) || !isEntry(first)) return;
    const row = [];
    let last = first;
    for (let k = i; k < blocks.length; k++) {
      const b = blocks[k];
      if (['Title', 'Section-header', 'Table'].includes(b.type)) break;
      if (!isEntry(b) || Math.abs(b.bbox.xmin - first.bbox.xmin) > 0.012) continue;
      if (b.bbox.ymin - last.bbox.ymax > 0.045) break;
      row.push(k);
      last = b;
    }
    const marked = row.filter((k) => ODD_BULLET.test(blocks[k].text)).length;
    if (row.length < 3 || marked < 2 || marked < 0.25 * row.length) return;
    for (const k of row) {
      seen.add(k);
      out[k] = { ...blocks[k], text: `• ${blocks[k].text.replace(ODD_BULLET, '')}` };
    }
  });
  return out;
}

const DASHED = /^(\d{1,2})-\s+(?=[\p{L}«“"])/u;
const HOLLOW = /^o\s+(?=\p{Lu})/gmu;

/**
 * «1- … 2- … 3- …» è un elenco numerato; la «o» davanti a più righe che
 * cominciano con la maiuscola è il pallino vuoto di Word.
 */
export function levelLists(blocks) {
  const isText = (b) => b.type === 'Text';
  const numbers = new Set(blocks.filter(isText).map((b) => Number((b.text.match(DASHED) || [])[1])));
  const dashed = numbers.has(1) && numbers.has(2) && numbers.has(3);
  const hollow = blocks.filter(isText).reduce((n, b) => n + (b.text.match(HOLLOW) || []).length, 0) > 1;
  return blocks.map((b) => {
    if (!isText(b)) return b;
    let { text } = b;
    if (dashed) text = text.split('\n').map((l) => l.replace(DASHED, '$1. ')).join('\n');
    if (hollow) text = text.replace(HOLLOW, '• ');
    return text === b.text ? b : { ...b, text };
  });
}

export function levelBlocks(blocks) {
  return levelLists(levelBullets(levelSiblingTitles(levelNumberedItems(blocks))));
}
