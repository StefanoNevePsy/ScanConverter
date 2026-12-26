/*
  Aree che il lettore non deve leggere (risposte scritte a mano, timbri,
  adesivi). Logica pura: geometria, pittura su un buffer RGBA e ritocco dei
  blocchi OCR.

  Un'area è { x, y, w, h, kind } in frazioni (0–1) della pagina.
    - 'ignore' (predefinita): nulla di ciò che copre arriva nel documento;
    - 'image': il riquadro diventa una figura, il suo testo non si legge.

  Nell'anteprima le aree si tengono nelle coordinate della pagina ORIGINALE
  (prima di rotazione e divisione): così ruotare o dividere dopo aver disegnato
  non sposta nulla. Si convertono per pagina finale solo alla conferma.
*/

import { findRules } from './pageInk.js';
import { orderBlocks, pageFurnitureBlocks } from './assemble.js';

export const AREA_IGNORE = 'ignore';
export const AREA_IMAGE = 'image';

/** Lato minimo di un'area: sotto, è un tocco sbagliato. */
export const MIN_SIDE = 0.01;

export const areaCountLabel = (n) => (n === 1 ? '1 area' : `${n} aree`);

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Riporta un'area dentro la pagina, con lati non inferiori al minimo. */
export function clampRect(r) {
  const w = clamp(r.w, MIN_SIDE, 1);
  const h = clamp(r.h, MIN_SIDE, 1);
  return { ...r, w, h, x: clamp(r.x, 0, 1 - w), y: clamp(r.y, 0, 1 - h) };
}

/** Area fra due punti (trascinamento in qualsiasi direzione), tagliata sulla pagina. */
export function rectFromPoints(a, b) {
  const x0 = clamp(Math.min(a.x, b.x), 0, 1);
  const y0 = clamp(Math.min(a.y, b.y), 0, 1);
  const x1 = clamp(Math.max(a.x, b.x), 0, 1);
  const y1 = clamp(Math.max(a.y, b.y), 0, 1);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Sposta i lati indicati da `handle` (n, s, e, w e combinazioni) sul punto. */
export function resizeRect(r, handle, point) {
  let x0 = r.x;
  let y0 = r.y;
  let x1 = r.x + r.w;
  let y1 = r.y + r.h;
  const px = clamp(point.x, 0, 1);
  const py = clamp(point.y, 0, 1);
  if (handle.includes('w')) x0 = Math.min(px, x1 - MIN_SIDE);
  if (handle.includes('e')) x1 = Math.max(px, x0 + MIN_SIDE);
  if (handle.includes('n')) y0 = Math.min(py, y1 - MIN_SIDE);
  if (handle.includes('s')) y1 = Math.max(py, y0 + MIN_SIDE);
  return clampRect({ ...r, x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
}

/** Ruota un'area insieme alla pagina (gradi orari, multipli di 90). */
export function rotateRect(r, deg) {
  const turn = (((deg || 0) % 360) + 360) % 360;
  if (turn === 90) return { ...r, x: 1 - r.y - r.h, y: r.x, w: r.h, h: r.w };
  if (turn === 180) return { ...r, x: 1 - r.x - r.w, y: 1 - r.y - r.h };
  if (turn === 270) return { ...r, x: r.y, y: 1 - r.x - r.w, w: r.h, h: r.w };
  return { ...r };
}

/**
 * Assegna un'area alle due metà di una doppia pagina (sinistra, destra),
 * tagliando quella a cavallo della piega.
 * @returns {[object|null, object|null]}
 */
export function splitRect(r) {
  const half = (from) => {
    const x0 = Math.max(r.x, from);
    const x1 = Math.min(r.x + r.w, from + 0.5);
    // Una scheggia di pochi millesimi oltre la piega non è un'area.
    if (x1 - x0 < MIN_SIDE / 2) return null;
    return { ...r, x: (x0 - from) * 2, w: (x1 - x0) * 2 };
  };
  return [half(0), half(0.5)];
}

/**
 * Aree per pagina FINALE, nello stesso ordine di `pageTargets`.
 * @param {{rotate?:number, split?:boolean, areas?:object[]}[]} edits
 * @returns {Array<object[]|null>}
 */
export function finalPageAreas(edits, count = edits?.length || 0) {
  const out = [];
  const tidy = (list) => (list.length
    ? list.map(({ x, y, w, h, kind }) => ({ x, y, w, h, kind: kind || AREA_IGNORE }))
    : null);
  for (let i = 0; i < count; i++) {
    const edit = edits?.[i] || {};
    const turned = (edit.areas || []).map((a) => rotateRect(a, edit.rotate));
    if (!edit.split) {
      out.push(tidy(turned));
      continue;
    }
    const halves = turned.map(splitRect);
    out.push(tidy(halves.map((h) => h[0]).filter(Boolean)));
    out.push(tidy(halves.map((h) => h[1]).filter(Boolean)));
  }
  return out;
}

/** Area in pixel interi, mai vuota. */
export function pixelRect(r, width, height) {
  const x0 = clamp(Math.floor(r.x * width), 0, width - 1);
  const y0 = clamp(Math.floor(r.y * height), 0, height - 1);
  const x1 = clamp(Math.ceil((r.x + r.w) * width), x0 + 1, width);
  const y1 = clamp(Math.ceil((r.y + r.h) * height), y0 + 1, height);
  return { x0, y0, x1, y1 };
}

/**
 * Colore della carta attorno a un'area: mediana per canale dei pixel sul bordo
 * del riquadro. La mediana ignora i tratti d'inchiostro che lo attraversano.
 */
export function borderMedianColor(data, width, { x0, y0, x1, y1 }, thickness = 2) {
  const t = Math.max(1, Math.min(thickness, Math.ceil((x1 - x0) / 2), Math.ceil((y1 - y0) / 2)));
  const histograms = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  let count = 0;
  for (let y = y0; y < y1; y++) {
    const fullRow = y < y0 + t || y >= y1 - t;
    for (let x = x0; x < x1; x++) {
      if (!fullRow && x === x0 + t && x1 - t > x) x = x1 - t;
      const p = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) histograms[c][data[p + c]]++;
      count++;
    }
  }
  return histograms.map((histogram) => {
    let seen = 0;
    for (let v = 0; v < 256; v++) {
      seen += histogram[v];
      if (seen * 2 >= count) return v;
    }
    return 255;
  });
}

/**
 * Copre le aree con il colore della carta circostante (modifica il buffer).
 * Non bianco puro: un rettangolo più chiaro della carta disturberebbe il
 * raddrizzamento e la soglia del contrasto.
 */
export function paintAreas(data, width, height, areas) {
  const rules = ruledLinesUnder(data, width, height, (areas || []).filter((a) => a.kind !== AREA_IMAGE));
  // Tutti i colori si misurano PRIMA di dipingere: aree sovrapposte non si
  // contaminano fra loro.
  const jobs = (areas || []).map((area) => {
    const box = pixelRect(area, width, height);
    return { box, color: borderMedianColor(data, width, box) };
  });
  for (const { box, color } of jobs) {
    for (let y = box.y0; y < box.y1; y++) {
      for (let x = box.x0; x < box.x1; x++) {
        const p = (y * width + x) * 4;
        data[p] = color[0];
        data[p + 1] = color[1];
        data[p + 2] = color[2];
        data[p + 3] = 255;
      }
    }
  }
  const thickness = Math.max(2, Math.round(width * 0.0016));
  for (const { x0, x1, y } of rules) {
    for (let row = y; row < Math.min(height, y + thickness); row++) {
      for (let x = x0; x < x1; x++) data.fill(70, (row * width + x) * 4, (row * width + x) * 4 + 3);
    }
  }
  return data;
}

/**
 * Le righe stampate di una scheda che passano sotto le aree da ignorare: chi
 * toglie le risposte scritte a mano vuole indietro la scheda vuota, non un buco.
 */
function ruledLinesUnder(data, width, height, areas) {
  if (!areas.length) return [];
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = (data[i * 4] * 3 + data[i * 4 + 1] * 6 + data[i * 4 + 2]) / 10;
  const out = [];
  for (const rule of findRules(gray, width, height)) {
    const y = (rule.ymin + rule.ymax) / 2;
    for (const a of areas) {
      const from = Math.max(rule.xmin, a.x);
      const to = Math.min(rule.xmax, a.x + a.w);
      if (y > a.y && y < a.y + a.h && to > from) {
        out.push({ x0: Math.round(from * width), x1: Math.round(to * width), y: Math.round(y * height) });
      }
    }
  }
  return out;
}

/** True se un'area «ignora» copre in pratica tutta la pagina: non c'è nulla da leggere. */
export function coversWholePage(areas) {
  return (areas || []).some((a) => a.w >= 0.97 && a.h >= 0.97);
}

/** Frazione del riquadro di un blocco coperta dalle aree. */
function coveredShare(bbox, areas) {
  const size = (bbox.xmax - bbox.xmin) * (bbox.ymax - bbox.ymin);
  if (!(size > 0)) return 0;
  let covered = 0;
  for (const a of areas) {
    const w = Math.min(bbox.xmax, a.x + a.w) - Math.max(bbox.xmin, a.x);
    const h = Math.min(bbox.ymax, a.y + a.h) - Math.max(bbox.ymin, a.y);
    if (w > 0 && h > 0) covered += w * h;
  }
  return Math.min(1, covered / size);
}

// Margine attorno alla figura: il raddrizzamento sposta di poco i pixel.
const FIGURE_PAD = 0.008;

function pictureBlock(area) {
  return {
    type: 'Picture',
    text: '',
    bbox: {
      xmin: Math.max(0, area.x - FIGURE_PAD),
      ymin: Math.max(0, area.y - FIGURE_PAD),
      xmax: Math.min(1, area.x + area.w + FIGURE_PAD),
      ymax: Math.min(1, area.y + area.h + FIGURE_PAD),
    },
  };
}

const middle = (b) => (b.bbox.ymin + b.bbox.ymax) / 2;

/** Inserisce una figura nell'ordine di lettura, in base alla posizione verticale. */
function insertByPosition(blocks, picture) {
  if (blocks.every((b) => Number.isFinite(b?.order))) {
    const ordered = [...blocks].sort((a, b) => a.order - b.order);
    const boxed = ordered.filter((b) => b.bbox);
    // Su più colonne contano i blocchi della stessa colonna dell'area.
    const column = boxed.filter(
      (b) => b.bbox.xmin < picture.bbox.xmax && b.bbox.xmax > picture.bbox.xmin,
    );
    const peers = column.length ? column : boxed;
    const above = peers.filter((b) => middle(b) < middle(picture));
    const at = above.length
      ? ordered.indexOf(above[above.length - 1]) + 1
      : peers.length ? ordered.indexOf(peers[0]) : ordered.length;
    ordered.splice(at, 0, picture);
    return ordered.map((b, order) => ({ ...b, order }));
  }
  // Lettori senza riquadri (trascrizione in un blocco solo): la figura segue il testo.
  if (blocks.length && blocks.every((b) => !b?.bbox)) {
    return [...blocks, picture].map((b, order) => ({ ...b, order }));
  }
  // Senza `order` decide il riordino geometrico di assemblePage.
  return [...blocks, picture];
}

/**
 * Toglie dai blocchi letti ciò che sta dentro un'area e aggiunge le figure
 * richieste dall'utente.
 * @returns {{blocks:object[], userBlocks:object[]}}
 */
export function applyAreasToBlocks(blocks, areas) {
  if (!areas?.length) return { blocks: blocks || [], userBlocks: [] };
  const images = areas.filter((a) => a.kind === AREA_IMAGE);
  // Le righe vuote della scheda restano anche sotto un'area da ignorare: si è
  // tolta la risposta, non lo spazio per scriverla.
  let out = (blocks || []).filter((b) => !b?.bbox
    || coveredShare(b.bbox, b.type === 'Writing-lines' ? images : areas) < 0.6);
  const pictures = areas
    .filter((a) => a.kind === AREA_IMAGE)
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map(pictureBlock);
  for (const picture of pictures) out = insertByPosition(out, picture);
  return { blocks: out, userBlocks: out.filter((b) => pictures.some((p) => p.bbox === b.bbox)) };
}

/**
 * Le figure scelte a mano non sono mai «artefatti» da scartare, anche se
 * piccole (un timbro da tenere): la revisione le propone già selezionate.
 * L'ordine delle figure è quello con cui assemblePage percorre i blocchi.
 */
export function keepUserFigures(figures, blocks, userBlocks) {
  if (!userBlocks.length) return figures;
  const furniture = pageFurnitureBlocks(blocks);
  const pictures = orderBlocks(blocks.filter((b) => !furniture.has(b)))
    .filter((b) => /^(Picture|Figure|Image)$/.test(b.type) && b.bbox);
  if (pictures.length !== figures.length) return figures;
  return figures.map((f, i) => (
    userBlocks.some((u) => u.bbox === pictures[i].bbox) ? { ...f, junk: false } : f
  ));
}
