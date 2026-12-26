/*
  Quello che il modello di impaginazione non vede, letto direttamente
  dall'inchiostro della pagina. Funzioni pure su un'immagine in grigi.

  - RIGHE DA COMPILARE: nelle schede di lavoro sono contenuto quanto il testo,
    ma nessun lettore le trascrive.
  - RIGHE DI TESTO SALTATE: capita che una riga resti fuori da ogni riquadro
    («io non posso fidarmi di nessuno», in mezzo a un elenco): senza controllo
    sparirebbe dal documento senza che nessuno se ne accorga.
*/

/** Valore di grigio sotto cui un punto è inchiostro: relativo alla carta, che in foto non è bianca. */
function inkLevel(gray) {
  const histogram = new Uint32Array(256);
  for (const v of gray) histogram[v]++;
  let paper = 255;
  for (let seen = 0; paper > 0 && (seen += histogram[paper]) < gray.length / 2;) paper--;
  return paper - 60;
}

/**
 * Tratti orizzontali lunghi e sottili, anche un po' curvi o storti.
 * @returns {{xmin:number,xmax:number,ymin:number,ymax:number}[]} frazioni di pagina, dall'alto
 */
export function findRules(gray, w, h, { minWidth = 0.2 } = {}) {
  const ink = inkLevel(gray);
  const thick = Math.max(3, Math.round(w * 0.006));
  // Un punto è «di riga» se in verticale l'inchiostro è sottile: le lettere no.
  const thin = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let start = -1;
    for (let y = 0; y <= h; y++) {
      const on = y < h && gray[y * w + x] < ink;
      if (on && start < 0) start = y;
      if (!on && start >= 0) {
        if (y - start <= thick) for (let k = start; k < y; k++) thin[k * w + x] = 1;
        start = -1;
      }
    }
  }
  const minRun = Math.max(8, Math.round(w * 0.012));
  const maxGap = Math.round(w * 0.025);
  const open = [];
  const runs = [];
  for (let y = 0; y < h; y++) {
    let start = -1;
    for (let x = 0; x <= w; x++) {
      const on = x < w && thin[y * w + x];
      if (on && start < 0) start = x;
      if (!on && start >= 0) {
        if (x - start >= minRun) runs.push({ x0: start, x1: x, y });
        start = -1;
      }
    }
  }
  // Da sinistra a destra ogni tratto si attacca alla riga che prosegue.
  runs.sort((a, b) => a.x0 - b.x0);
  for (const r of runs) {
    let best = null;
    for (const line of open) {
      const gap = r.x0 - line.x1;
      const dy = Math.abs(r.y - line.y);
      if (gap <= maxGap && dy <= 2 + Math.max(0, gap) * 0.12 && (!best || dy < Math.abs(r.y - best.y))) best = line;
    }
    if (best) {
      best.covered += Math.max(0, r.x1 - Math.max(best.x1, r.x0));
      if (r.x1 > best.x1) Object.assign(best, { x1: r.x1, y: r.y });
      best.y0 = Math.min(best.y0, r.y);
      best.y1 = Math.max(best.y1, r.y + 1);
    } else open.push({ ...r, y0: r.y, y1: r.y + 1, covered: r.x1 - r.x0 });
  }
  // La scrittura a mano spezza una riga in due o tre: i pezzi alla stessa altezza tornano insieme.
  open.sort((a, b) => a.x0 - b.x0);
  for (let i = 0; i < open.length; i++) {
    for (let j = i + 1; j < open.length; j++) {
      const [a, b] = [open[i], open[j]];
      const wide = a.x1 - a.x0 > 0.08 * w && b.x1 - b.x0 > 0.08 * w;
      if (!wide || b.x0 < a.x1 || b.x0 - a.x1 > 0.12 * w || Math.abs(a.y - b.y) > 0.004 * h) continue;
      Object.assign(a, {
        x1: b.x1, y: b.y, y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1), covered: a.covered + b.covered,
      });
      open.splice(j--, 1);
    }
  }
  return open
    .filter((l) => l.y0 > 0.012 * h && l.y1 < 0.988 * h) // il bordo del foglio non è una riga
    .filter((l) => l.x1 - l.x0 >= minWidth * w && l.covered >= 0.7 * (l.x1 - l.x0) && l.y1 - l.y0 < 0.02 * h)
    .map((l) => ({ xmin: l.x0 / w, xmax: l.x1 / w, ymin: l.y0 / h, ymax: l.y1 / h }))
    .sort((a, b) => a.ymin - b.ymin);
}

const mid = (r) => (r.ymin + r.ymax) / 2;
const shared = (a, b) => Math.min(a.xmax, b.xmax) - Math.max(a.xmin, b.xmin);

/**
 * Tratti → gruppi di righe da compilare. Una riga sola può essere un
 * separatore: vale solo se la pagina ha anche gruppi veri e se sta subito
 * sotto una domanda.
 * @param {object[]} rules   da findRules
 * @param {object[]} texts   riquadri delle zone lette (testo, tabelle, figure)
 */
export function writingLines(rules, texts = []) {
  const covered = (r) => texts.some((t) => mid(r) > t.ymin && mid(r) < t.ymax && shared(r, t) > 0.3 * (r.xmax - r.xmin));
  const free = rules.filter((r) => r.xmax - r.xmin < 0.93 && !covered(r));
  const groups = [];
  for (const r of free) {
    const last = groups.at(-1);
    const prev = last?.at(-1);
    const gap = prev ? mid(r) - mid(prev) : 1;
    const between = prev && texts.some((t) => mid(t) > mid(prev) && mid(t) < mid(r) && shared(t, r) > 0);
    if (prev && gap > 0.008 && gap < 0.055 && !between && shared(prev, r) > 0.5 * (r.xmax - r.xmin)) last.push(r);
    else groups.push([r]);
  }
  const real = groups.some((g) => g.length > 1);
  // La prima riga con sopra la scrittura a mano è coperta da una zona di testo: stessa
  // larghezza e stessa distanza delle altre, quindi va contata.
  const hidden = (g) => {
    if (g.length < 2) return 0;
    const step = (mid(g.at(-1)) - mid(g[0])) / (g.length - 1);
    return rules.some((r) => covered(r) && Math.abs(mid(g[0]) - mid(r) - step) < 0.25 * step
      && Math.abs(r.xmin - g[0].xmin) < 0.02 && Math.abs(r.xmax - g[0].xmax) < 0.02) ? 1 : 0;
  };
  return groups
    .filter((g) => g.length > 1 || (real && texts.some((t) => g[0].ymin - t.ymax > -0.005 && g[0].ymin - t.ymax < 0.05 && shared(t, g[0]) > 0)))
    .map((g) => ({
      count: g.length + hidden(g),
      bbox: {
        xmin: Math.min(...g.map((r) => r.xmin)), xmax: Math.max(...g.map((r) => r.xmax)),
        ymin: g[0].ymin, ymax: g.at(-1).ymax,
      },
    }));
}

/** Una zona senza altro inchiostro che le sue righe non ha niente da leggere. */
export function onlyRules(gray, w, h, box, rules) {
  const inside = rules.filter((r) => mid(r) > box.ymin - 0.004 && mid(r) < box.ymax + 0.004 && shared(r, box) > 0.3 * (box.xmax - box.xmin));
  if (!inside.length) return false;
  const ink = inkLevel(gray);
  let rest = 0;
  let area = 0;
  for (let y = Math.floor(box.ymin * h); y < box.ymax * h; y++) {
    if (inside.some((r) => y >= r.ymin * h - 3 && y <= r.ymax * h + 3)) continue;
    for (let x = Math.floor(box.xmin * w); x < box.xmax * w; x++) {
      area++;
      if (gray[y * w + x] < ink) rest++;
    }
  }
  return rest < Math.max(6, area * 0.004);
}

/**
 * Righe di testo rimaste fuori da ogni riquadro, solo in mezzo al contenuto
 * già riconosciuto (sopra e sotto ci sono testatine, timbri, bordi).
 * @param {object[]} boxes   tutti i riquadri del modello, anche quelli scartati
 */
export function missedLines(gray, w, h, boxes, rules = []) {
  if (!boxes.length) return [];
  const ink = inkLevel(gray);
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) mask[i] = gray[i] < ink ? 1 : 0;
  const clear = (b, px, py) => {
    for (let y = Math.max(0, Math.floor(b.ymin * h) - py); y < Math.min(h, b.ymax * h + py); y++) {
      mask.fill(0, y * w + Math.max(0, Math.floor(b.xmin * w) - px), y * w + Math.min(w, Math.ceil(b.xmax * w) + px));
    }
  };
  for (const b of boxes) clear(b, 4, 1);
  for (const r of rules) clear(r, 2, 3);
  const top = Math.min(...boxes.map((b) => b.ymin));
  const bottom = Math.max(...boxes.map((b) => b.ymax));
  const left = Math.min(...boxes.map((b) => b.xmin));
  const right = Math.max(...boxes.map((b) => b.xmax));
  const x0 = Math.floor(left * w);
  const x1 = Math.ceil(right * w);
  const rows = [];
  let band = null;
  for (let y = Math.floor(top * h); y <= bottom * h; y++) {
    let n = 0;
    for (let x = x0; x < x1 && y < h; x++) n += mask[y * w + x];
    if (n >= 3 && !band) band = { y0: y };
    if (n < 3 && band) {
      rows.push({ ...band, y1: y });
      band = null;
    }
  }
  const gap = Math.round(w * 0.035);
  const found = [];
  for (const { y0, y1 } of rows) {
    if (y1 - y0 < 0.006 * h || y1 - y0 > 0.035 * h) continue;
    let run = null;
    for (let x = x0; x <= x1; x++) {
      let n = 0;
      if (x < x1) for (let y = y0; y < y1; y++) n += mask[y * w + x];
      if (n) {
        if (run && x - run.x1 <= gap) Object.assign(run, { x1: x, ink: run.ink + n });
        else {
          if (run) found.push({ ...run, y0, y1 });
          run = { x0: x, x1: x, ink: n };
        }
      }
    }
    if (run) found.push({ ...run, y0, y1 });
  }
  return found
    .filter((f) => {
      const density = f.ink / ((f.x1 - f.x0 + 1) * (f.y1 - f.y0));
      return f.x1 - f.x0 > 0.07 * w && density > 0.06 && density < 0.6;
    })
    .map((f) => ({ xmin: f.x0 / w, xmax: (f.x1 + 1) / w, ymin: f.y0 / h, ymax: f.y1 / h }));
}

/** Inserisce una zona trovata a mano nell'ordine di lettura, dopo quella che le sta sopra. */
export function insertByPosition(ordered, extra) {
  const { bbox } = extra;
  let at = -1;
  let best = Infinity;
  ordered.forEach((r, i) => {
    const d = bbox.ymin - mid(r.bbox);
    if (d > 0 && d < best && shared(r.bbox, bbox) > 0) {
      best = d;
      at = i;
    }
  });
  if (at < 0) {
    at = ordered.findIndex((r) => r.bbox.ymin >= bbox.ymin);
    at = at < 0 ? ordered.length - 1 : at - 1;
  }
  return [...ordered.slice(0, at + 1), extra, ...ordered.slice(at + 1)];
}

/** Immagine → grigi ridotti a `side` punti di larghezza. */
export function grayOf(img, side = 1100) {
  const W = img.naturalWidth || img.width;
  const H = img.naturalHeight || img.height;
  const w = Math.min(side, W);
  const h = Math.max(1, Math.round((H * w) / W));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  const gray = new Uint8Array(w * h);
  for (let i = 0; i < gray.length; i++) gray[i] = (data[i * 4] * 3 + data[i * 4 + 1] * 6 + data[i * 4 + 2]) / 10;
  return { gray, w, h };
}
