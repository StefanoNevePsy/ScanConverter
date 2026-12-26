/*
  Elenchi affiancati che si leggono in orizzontale: «Io sono incapace» accanto
  a «Io sono capace». Letti una colonna dopo l'altra perdono il senso, che sta
  nell'accoppiamento: diventano una tabella, riga per riga.

  Le colonne di un libro non c'entrano: lì le righe riempiono la colonna e
  proseguono una nell'altra, qui ogni riga è una voce che sta in piedi da sola.
*/

const height = (b) => b.ymax - b.ymin;

/** Righe del blocco con la loro altezza sulla pagina, se è un elenco di voci. */
function entries(block) {
  if (block?.type !== 'Text' || !block.bbox) return null;
  const lines = String(block.text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => l.length > 90)) return null;
  // Un pallino solo in tutta la colonna è un segno della fotocopia, non un elenco.
  const marked = lines.filter((l) => /^[•·]\s/.test(l)).length;
  if (marked && marked < 0.5 * lines.length) lines.forEach((l, i) => { lines[i] = l.replace(/^[•·]\s+/, ''); });
  const step = height(block.bbox) / lines.length;
  return lines.map((text, i) => ({ text, y: block.bbox.ymin + step * (i + 0.5) }));
}

const cell = (text) => text.replace(/\|/g, '\\|');

/**
 * La prima o l'ultima coppia può restare fuori dalla tabella, in due riquadri
 * suoi: due voci di una riga sola, alla stessa altezza, attaccate alla tabella.
 */
function growPairs(blocks) {
  let out = blocks;
  const middle = (b) => (b.bbox.ymin + b.bbox.ymax) / 2;
  const single = (b) => b.type === 'Text' && b.bbox && b.text.length <= 90 && !b.text.includes('\n');
  for (const { bbox, text } of blocks.filter((b) => b.type === 'Table' && b.bbox && /^\|\s*\|\s*\|\n/.test(b.text))) {
    const [blank, dashes, ...rows] = text.split('\n');
    const box = { ...bbox };
    const pitch = height(box) / rows.length;
    if (rows.length < 2) continue;
    const taken = [];
    for (let grown = true; grown;) {
      grown = false;
      for (const a of out.filter((b) => single(b) && !taken.includes(b) && Math.abs(b.bbox.xmin - box.xmin) < 0.02)) {
        const above = box.ymin - middle(a);
        const below = middle(a) - box.ymax;
        if (!((above > 0 && above < pitch) || (below > 0 && below < pitch))) continue;
        const b = out.find((c) => c !== a && single(c) && !taken.includes(c) && c.bbox.xmin > a.bbox.xmax
          && c.bbox.xmin > box.xmin + 0.25 * (box.xmax - box.xmin) && c.bbox.xmin < box.xmax && Math.abs(middle(c) - middle(a)) < 0.4 * pitch);
        if (!b) continue;
        rows[above > 0 ? 'unshift' : 'push'](`| ${cell(a.text)} | ${cell(b.text)} |`);
        taken.push(a, b);
        box.ymin = Math.min(box.ymin, a.bbox.ymin, b.bbox.ymin);
        box.ymax = Math.max(box.ymax, a.bbox.ymax, b.bbox.ymax);
        grown = true;
      }
    }
    if (!taken.length) continue;
    out = out.filter((b) => !taken.includes(b))
      .map((b) => (b.text === text && b.bbox === bbox ? { ...b, bbox: box, text: [blank, dashes, ...rows].join('\n') } : b));
  }
  return out;
}

/** @param {object[]} blocks in ordine di lettura */
export function pairColumns(blocks) {
  const out = [...blocks];
  for (const right of blocks) {
    const rightLines = entries(right);
    if (!rightLines || rightLines.length < 2) continue;
    const { bbox: r } = right;
    const lefts = out.filter((b) => b !== right && b.type === 'Text' && b.bbox && b.bbox.xmax <= r.xmin + 0.01
      && Math.min(b.bbox.ymax, r.ymax) - Math.max(b.bbox.ymin, r.ymin) > 0.6 * height(b.bbox));
    const leftLines = lefts.map(entries);
    if (!lefts.length || leftLines.some((l) => !l)) continue;
    const left = leftLines.flat().sort((a, b) => a.y - b.y)
      .map((l, i, all) => (all.filter((x) => /^[•·]\s/.test(x.text)).length < 0.5 * all.length
        ? { ...l, text: l.text.replace(/^[•·]\s+/, '') } : l));
    if (left.length < 2) continue;
    const span = Math.max(...lefts.map((b) => b.bbox.ymax)) - Math.min(...lefts.map((b) => b.bbox.ymin));
    if (Math.min(span, height(r)) < 0.75 * Math.max(span, height(r))) continue;
    if (Math.min(left.length, rightLines.length) < 0.6 * Math.max(left.length, rightLines.length)) continue;

    const same = left.length === rightLines.length;
    const tolerance = 0.6 * Math.min(span / left.length, height(r) / rightLines.length);
    const rows = [];
    let i = 0;
    let j = 0;
    while (i < left.length || j < rightLines.length) {
      const a = left[i];
      const b = rightLines[j];
      if (a && b && (same || Math.abs(a.y - b.y) <= tolerance)) rows.push([left[i++].text, rightLines[j++].text]);
      else if (a && (!b || a.y < b.y)) rows.push([left[i++].text, '']);
      else rows.push(['', rightLines[j++].text]);
    }
    const box = {
      xmin: Math.min(...lefts.map((b) => b.bbox.xmin)), xmax: r.xmax,
      ymin: Math.min(r.ymin, ...lefts.map((b) => b.bbox.ymin)), ymax: Math.max(r.ymax, ...lefts.map((b) => b.bbox.ymax)),
    };
    const table = {
      type: 'Table',
      order: Math.min(...lefts.map((b) => b.order ?? 0)),
      bbox: box,
      text: ['|  |  |', '| --- | --- |', ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`)].join('\n'),
    };
    out.splice(out.indexOf(lefts[0]), 1, table);
    for (const b of [...lefts.slice(1), right]) out.splice(out.indexOf(b), 1);
  }
  return growPairs(out);
}
