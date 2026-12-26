import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanReaderText, cropPlan, parseLayoutOutput, planRegion, joinRegionLines, LAYOUT_LABELS,
} from '../src/lib/layoutRegions.js';
import { regionToBlock } from '../src/lib/layoutOcr.js';

const L = (name) => LAYOUT_LABELS.indexOf(name);

const row = (label, score, x0, y0, x1, y1) => [L(label), score, x0, y0, x1, y0, x1, y1, x0, y1];

test('uscita del modello: soglia, doppioni, ordine di lettura, coordinate in frazioni', () => {
  // Dalla pagina 21 del Manuale SST: «CAPITOLO» proposto due volte.
  const rows = [
    row('doc_title', 0.92, 463, 638, 1040, 864),
    row('text', 0.48, 645, 284, 862, 338),
    row('header', 0.36, 645, 284, 862, 338),
    row('text', 0.2, 0, 0, 100, 100),
  ].flat();
  const regions = parseLayoutOutput(rows, 4, 1600, 2600);
  assert.deepEqual(regions.map((r) => r.label), ['text', 'doc_title']);
  assert.ok(Math.abs(regions[1].bbox.xmin - 463 / 1600) < 1e-6);
});

test('ordine di lettura dalla matrice del modello, non dalla posizione', () => {
  const rows = [row('text', 0.9, 800, 100, 1500, 900), row('text', 0.9, 100, 200, 700, 900)].flat();
  const before = new Float32Array(9);
  before[2 * 3 + 0] = 4; // la zona della query 2 (sinistra) si legge prima della 0
  before[0 * 3 + 2] = -4;
  const regions = parseLayoutOutput(rows, 2, 1600, 1000, { queries: [0, 2], before });
  assert.deepEqual(regions.map((r) => r.bbox.xmin < 0.4), [true, false]);
  assert.deepEqual(regions.map((r) => r.order), [0, 1]);
});

test('zone annidate: niente viene letto due volte e niente si perde', () => {
  // Titolo dentro il paragrafo che lo contiene: al paragrafo resta il resto.
  const rows = [row('paragraph_title', 0.9, 100, 100, 600, 140), row('text', 0.6, 90, 95, 1500, 500)].flat();
  const [title, body] = parseLayoutOutput(rows, 2, 1600, 1000);
  assert.equal(title.label, 'paragraph_title');
  assert.ok(body.bbox.ymin >= title.bbox.ymax);
  // Frammento dentro un paragrafo più sicuro: già letto, si toglie.
  const inner = [row('text', 0.9, 90, 95, 1500, 500), row('text', 0.5, 100, 200, 700, 240)].flat();
  assert.equal(parseLayoutOutput(inner, 2, 1600, 1000).length, 1);
});

test('bibliografia: si leggono le voci, non il contenitore', () => {
  const all = [row('reference', 0.98, 100, 80, 900, 500), row('reference_content', 0.9, 100, 80, 900, 280), row('reference_content', 0.9, 100, 300, 900, 500)];
  assert.deepEqual(parseLayoutOutput(all.flat(), 3, 1000, 1000).map((r) => r.label), ['reference_content', 'reference_content']);
  assert.deepEqual(parseLayoutOutput(all[0], 1, 1000, 1000).map((r) => r.label), ['reference']);
});

test('una scala vista a caselle resta una riga sola', () => {
  const cells = Array.from({ length: 9 }, (_, i) => row('text', 0.5, 200 + i * 130, 160, 250 + i * 130, 175));
  const rows = [...cells, row('text', 0.38, 190, 158, 1400, 178), row('text', 0.9, 100, 80, 1500, 140)];
  const regions = parseLayoutOutput(rows.flat(), rows.length, 1600, 1000);
  assert.deepEqual(regions.map((r) => r.label), ['text', 'table']);
});

test('titolo centrato su più righe', () => {
  const title = 'RIVALUTAZIONE traccia di lavoro da utilizzare per rivalutare il ricordo con il protocollo standard successivamente a SEDUTA COMPLETA (target chiuso in seduta precedente)';
  assert.equal(regionToBlock({ bbox: {}, order: 0 }, { type: 'Title', action: 'read', task: 'text' }, title).type, 'Title');
});

test('il margine del ritaglio non prende mezze righe delle zone vicine', () => {
  const zone = (xmin, ymin, xmax, ymax) => ({ bbox: { xmin, ymin, xmax, ymax } });
  const above = zone(0.1, 0.1, 0.9, 0.2);
  const own = zone(0.1, 0.202, 0.9, 0.3);
  const { box } = cropPlan(own, [above, own]);
  assert.ok(box.ymin > 0.2 && box.ymin < 0.202);
  const left = zone(0.1, 0.5, 0.5, 0.52);
  const right = zone(0.503, 0.5, 0.9, 0.52);
  assert.equal(cropPlan(left, [left, right]).hide.length, 1);
});

test('via ciò che il lettore aggiunge e sulla pagina non c’è', () => {
  assert.equal(cleanReaderText('### Table - Percentage Scale Type: other\n0% 10%'), '0% 10%');
  assert.equal(cleanReaderText('<figure>A logo with letters</figure>testo'), 'testo');
  assert.equal(cleanReaderText('\\( \\square \\) Sì \\( \\bullet \\) No'), '☐ Sì • No');
  assert.equal(cleanReaderText('Vada avanti su questo. '.repeat(30)), 'Vada avanti su questo.');
  assert.equal(joinRegionLines(cleanReaderText('8. Hai vissuto con lui? SI NO se sì segna 1'), 'Text'), '8. Hai vissuto con lui?\nSI NO se sì segna 1');
  assert.equal(cleanReaderText('molto molto bene'), 'molto molto bene');
});

test('«DES» centrato e grande è un titolo; una testatina normale no', () => {
  const z = (label, xmin, ymin, xmax, ymax) => ({ label, bbox: { xmin, ymin, xmax, ymax } });
  const body = [z('text', 0.1, 0.13, 0.3, 0.145), z('text', 0.1, 0.2, 0.9, 0.3), z('paragraph_title', 0.4, 0.17, 0.6, 0.185)];
  const des = z('header', 0.47, 0.08, 0.53, 0.1);
  assert.equal(planRegion(des, [des, ...body]).type, 'Title');
  const doubtful = { ...z('header', 0.47, 0.08, 0.53, 0.095), maybeTitle: true };
  assert.equal(planRegion(doubtful, [doubtful, ...body]).type, 'Title');
  const running = z('header', 0.35, 0.05, 0.65, 0.063);
  assert.equal(planRegion(running, [running, ...body]).action, 'skip');
});

test('un periodo intero non diventa un titolo', () => {
  const block = (text) => regionToBlock({ bbox: {}, order: 0 }, { type: 'Section-header', action: 'read', task: 'text' }, text);
  assert.equal(block('Espressione tipica della madre/padre - Quale immagine di suo padre/madre potrebbe rappresentare il suo disagio verso di lui?').type, 'Text');
  assert.equal(block('Quali fattori hanno contribuito alla patologia?').type, 'Section-header');
});

test('piano per zona: testatine saltate, immagini piccole controllate', () => {
  assert.equal(planRegion({ label: 'header', bbox: {} }).action, 'skip');
  assert.equal(planRegion({ label: 'paragraph_title', bbox: {} }).type, 'Section-header');
  assert.equal(planRegion({ label: 'image', bbox: { xmin: 0.4, ymin: 0.1, xmax: 0.5, ymax: 0.2 } }).action, 'probe');
  assert.equal(planRegion({ label: 'image', bbox: { xmin: 0.1, ymin: 0.1, xmax: 0.9, ymax: 0.6 } }).action, 'keep');
  assert.equal(planRegion({ label: 'table', bbox: {} }).task, 'table');
});

test('righe della zona unite, sillabazione sciolta, elenchi separati', () => {
  assert.equal(joinRegionLines('Si affrontano le aspet-\ntative dei partecipanti\nnel gruppo.', 'Text'), 'Si affrontano le aspettative dei partecipanti nel gruppo.');
  assert.equal(joinRegionLines('• uno\n• due', 'Text'), '• uno\n• due');
});

test('apertura di capitolo: il «3» nel cerchio diventa testo, gli autori non sono un titolo', () => {
  const box = { xmin: 0.4, ymin: 0.1, xmax: 0.5, ymax: 0.2 };
  assert.equal(regionToBlock({ bbox: box, order: 1 }, { type: 'Picture', action: 'probe' }, '3').type, 'Text');
  assert.equal(regionToBlock({ bbox: box, order: 1 }, { type: 'Picture', action: 'probe' }, 'nastro adesivo').type, 'Picture');
  const authors = regionToBlock({ bbox: box, order: 2 }, { type: 'Title', action: 'read', task: 'text' }, 'R. Castaldo, S. Bari, G. Tocchi, R. Keller');
  assert.equal(authors.type, 'Text');
  const title = regionToBlock({ bbox: box, order: 3 }, { type: 'Title', action: 'read', task: 'text' }, 'Dalla teoria\nalla pratica');
  assert.deepEqual([title.type, title.text], ['Title', 'Dalla teoria alla pratica']);
});
