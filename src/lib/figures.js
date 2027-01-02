/*
  Ritaglio delle figure dal documento originale.

  Nemotron-Parse (modalità markdown_bbox) classifica i blocchi con un `type`
  ("Picture", "Caption", ecc.) e una bounding box normalizzata (0–1). Da qui
  ritagliamo le regioni-immagine dalla pagina sorgente e le incorporiamo nel
  PDF Typst finale.
*/

/** Carica un data URL in un HTMLImageElement. */
export function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Impossibile caricare l’immagine sorgente.'));
    img.src = dataUrl;
  });
}

/** Converte un data URL in byte grezzi. */
function dataUrlToBytes(dataUrl) {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * Ritaglia la regione `bbox` (coordinate normalizzate 0–1) da un'immagine e
 * restituisce i byte PNG.
 * @param {HTMLImageElement} img
 * @param {{xmin:number,ymin:number,xmax:number,ymax:number}} bbox
 * @param {number} pad margine extra normalizzato attorno al ritaglio
 * @returns {Uint8Array}
 */
export function cropToPng(img, bbox, pad = 0.006) {
  return dataUrlToBytes(cropToDataUrl(img, bbox, pad));
}

/**
 * Come `cropToPng`, ma restituisce un data URL: serve per rimandare la
 * regione ritagliata a un modello multimodale (riparsing di tabelle/formule).
 * @param {HTMLImageElement} img
 * @param {{xmin:number,ymin:number,xmax:number,ymax:number}} bbox
 * @param {number} pad margine extra normalizzato attorno al ritaglio
 * @returns {string} data URL PNG
 */
export function cropToDataUrl(img, bbox, pad = 0.006) {
  const W = img.naturalWidth || img.width;
  const H = img.naturalHeight || img.height;
  const x = Math.max(0, (bbox.xmin - pad) * W);
  const y = Math.max(0, (bbox.ymin - pad) * H);
  const w = Math.min(W - x, (bbox.xmax - bbox.xmin + 2 * pad) * W);
  const h = Math.min(H - y, (bbox.ymax - bbox.ymin + 2 * pad) * H);

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w));
  canvas.height = Math.max(1, Math.round(h));
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, x, y, w, h, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

// Lettura veloce: lato lungo della pagina, in pixel, a cui ridurre i ritagli.
// Guardare un ritaglio costa in proporzione ai suoi pixel; sotto questa misura
// non si guadagna quasi più, e qualche accento o segno può già cambiare.
const FAST_SIDE = 2050;

/** Di quanto rimpicciolire i ritagli di una pagina di W × H pixel (mai ingrandire). */
export function fastScale(W, H) {
  return Math.min(1, FAST_SIDE / Math.max(W, H, 1));
}

/**
 * Ritaglio da leggere, con i pezzi di zone vicine coperti dal colore della
 * carta. Restituisce null se nel riquadro non c'è inchiostro.
 * @param {HTMLImageElement} img
 * @param {object} box      riquadro in frazioni di pagina
 * @param {object[]} hide   riquadri da coprire, stesse coordinate
 * @param {boolean} fast    lettura veloce: ritaglio più piccolo
 */
export function cropMasked(img, box, hide = [], fast = false) {
  const W = img.naturalWidth || img.width;
  const H = img.naturalHeight || img.height;
  const x = Math.round(box.xmin * W);
  const y = Math.round(box.ymin * H);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round((box.xmax - box.xmin) * W));
  canvas.height = Math.max(1, Math.round((box.ymax - box.ymin) * H));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, x, y, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const histogram = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) histogram[(data[i] * 3 + data[i + 1] * 6 + data[i + 2]) / 10 | 0]++;
  let paper = 255;
  for (let seen = 0; paper > 0 && (seen += histogram[paper]) < data.length / 4 / 2;) paper--;
  let ink = 0;
  for (let v = 0; v < paper - 60; v++) ink += histogram[v];
  if (ink < 12) return null;
  ctx.fillStyle = `rgb(${paper},${paper},${paper})`;
  for (const h of hide) {
    ctx.fillRect(h.xmin * W - x, h.ymin * H - y, (h.xmax - h.xmin) * W, (h.ymax - h.ymin) * H);
  }
  const scale = fast ? fastScale(W, H) : 1;
  if (scale === 1) return canvas.toDataURL('image/png');
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(canvas.width * scale));
  small.height = Math.max(1, Math.round(canvas.height * scale));
  const to = small.getContext('2d');
  to.imageSmoothingQuality = 'high';
  to.drawImage(canvas, 0, 0, small.width, small.height);
  return small.toDataURL('image/png');
}
