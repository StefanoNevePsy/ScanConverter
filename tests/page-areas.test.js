import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAreasToBlocks, borderMedianColor, coversWholePage, finalPageAreas, keepUserFigures,
  paintAreas, pixelRect, rectFromPoints, resizeRect, rotateRect, splitRect,
} from '../src/lib/pageAreas.js';
import { pageTargets } from '../src/lib/pagePrep.js';
import { createProjectArchive, inspectProjectArchive } from '../src/lib/projectArchive.js';
import { getSession, saveSession } from '../src/lib/store.js';

const near = (actual, expected) => {
  for (const [key, value] of Object.entries(expected)) {
    if (typeof value === 'number') {
      assert.ok(Math.abs(actual[key] - value) < 1e-9, `${key}: ${actual[key]} ≠ ${value}`);
    } else assert.equal(actual[key], value, key);
  }
};
const rect = { x: 0.1, y: 0.2, w: 0.3, h: 0.1, kind: 'ignore' };

test('le aree ruotano con la pagina (90, 180, 270)', () => {
  near(rotateRect(rect, 90), { x: 0.7, y: 0.1, w: 0.1, h: 0.3, kind: 'ignore' });
  near(rotateRect(rect, 180), { x: 0.6, y: 0.7, w: 0.3, h: 0.1 });
  near(rotateRect(rect, 270), { x: 0.2, y: 0.6, w: 0.1, h: 0.3 });
  near(rotateRect(rotateRect(rect, 90), -90), rect);
  near(rotateRect(rect, 360), rect);
});

test('la divisione assegna le aree alle metà e taglia quelle a cavallo', () => {
  const [left, none] = splitRect(rect);
  near(left, { x: 0.2, w: 0.6, y: 0.2, h: 0.1 });
  assert.equal(none, null);
  const [no, right] = splitRect({ x: 0.6, y: 0, w: 0.2, h: 1 });
  assert.equal(no, null);
  near(right, { x: 0.2, w: 0.4 });
  const [a, b] = splitRect({ x: 0.4, y: 0.5, w: 0.3, h: 0.2 });
  near(a, { x: 0.8, w: 0.2 });
  near(b, { x: 0, w: 0.4 });
});

test('le aree finali seguono le stesse posizioni di pageTargets', () => {
  const edits = [
    { rotate: 0, split: true, areas: [{ x: 0.6, y: 0.1, w: 0.2, h: 0.1, kind: 'image' }] },
    { rotate: 0, split: false, areas: [] },
    // ruotata E divisa: prima la rotazione, poi la piega
    { rotate: 90, split: true, areas: [rect] },
  ];
  const out = finalPageAreas(edits, 3);
  assert.equal(out.length, pageTargets(3, edits).total);
  assert.equal(out[0], null);
  near(out[1][0], { x: 0.2, w: 0.4, kind: 'image' });
  assert.equal(out[2], null);
  assert.equal(out[3], null);
  near(out[4][0], { x: 0.4, y: 0.1, w: 0.2, h: 0.3, kind: 'ignore' });
});

test('trascinamento in qualsiasi direzione e maniglie restano nella pagina', () => {
  near(rectFromPoints({ x: 0.5, y: 1.4 }, { x: -0.2, y: 0.5 }), { x: 0, y: 0.5, w: 0.5, h: 0.5 });
  near(resizeRect(rect, 'se', { x: 0.9, y: 0.9 }), { x: 0.1, y: 0.2, w: 0.8, h: 0.7 });
  const crushed = resizeRect(rect, 'w', { x: 0.99, y: 0 });
  assert.ok(crushed.w >= 0.0099 && crushed.x < 0.4);
});

test('si dipinge con la mediana del bordo, non con il bianco', () => {
  const width = 20;
  const height = 20;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set([231, 225, 210, 255], i);
  const set = (x, y, v) => data.set([v, v, v, 255], (y * width + x) * 4);
  const area = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
  for (let x = 6; x < 14; x++) set(x, 10, 20); // scrittura dentro l'area
  set(5, 5, 0); // un tratto che tocca il bordo non cambia la mediana
  const box = pixelRect(area, width, height);
  assert.deepEqual(box, { x0: 5, y0: 5, x1: 15, y1: 15 });
  assert.deepEqual(borderMedianColor(data, width, box), [231, 225, 210]);
  paintAreas(data, width, height, [area]);
  for (let y = 5; y < 15; y++) {
    for (let x = 5; x < 15; x++) assert.equal(data[(y * width + x) * 4], 231);
  }
});

const block = (order, ymin, ymax, text, xmin = 0.1, xmax = 0.9) => ({
  type: 'Text', order, text, bbox: { xmin, xmax, ymin, ymax },
});

test('i blocchi nelle aree spariscono e la figura entra in ordine di lettura', () => {
  const blocks = [
    block(0, 0.05, 0.1, 'titolo'),
    block(1, 0.32, 0.38, 'scritto a mano'),
    block(2, 0.8, 0.9, 'fine'),
  ];
  const areas = [
    { x: 0.05, y: 0.3, w: 0.9, h: 0.1, kind: 'ignore' },
    { x: 0.1, y: 0.5, w: 0.5, h: 0.2, kind: 'image' },
  ];
  const { blocks: out, userBlocks } = applyAreasToBlocks(blocks, areas);
  assert.deepEqual(out.map((b) => b.text || b.type), ['titolo', 'Picture', 'fine']);
  assert.deepEqual(out.map((b) => b.order), [0, 1, 2]);
  assert.equal(userBlocks.length, 1);
  assert.ok(userBlocks[0].bbox.xmin < 0.1 && userBlocks[0].bbox.ymax > 0.7);
  // un paragrafo grande toccato solo di striscio resta
  assert.equal(applyAreasToBlocks([block(0, 0.1, 0.9, 'lungo')], areas).blocks[0].text, 'lungo');
});

test('lettore senza riquadri: la figura segue il testo', () => {
  const { blocks } = applyAreasToBlocks(
    [{ type: 'Text', bbox: null, text: 'tutto' }],
    [{ x: 0, y: 0, w: 0.5, h: 0.2, kind: 'image' }],
  );
  assert.deepEqual([...blocks].sort((a, b) => a.order - b.order).map((b) => b.type), ['Text', 'Picture']);
});

test('una figura scelta a mano non è mai un artefatto', () => {
  const { blocks, userBlocks } = applyAreasToBlocks(
    [block(0, 0.5, 0.6, 'x')],
    [{ x: 0.1, y: 0.1, w: 0.05, h: 0.03, kind: 'image' }],
  );
  assert.equal(keepUserFigures([{ path: 'a', junk: true }], blocks, userBlocks)[0].junk, false);
  assert.equal(coversWholePage([{ x: 0, y: 0, w: 1, h: 1 }]), true);
  assert.equal(coversWholePage([rect]), false);
});

test('le aree della sessione OCR sopravvivono a salvataggio ed esportazione', async () => {
  const session = {
    id: '1752230000000-areas',
    fileName: 'dispensa.pdf',
    status: 'ocr',
    ocr: { total: 2, done: 1, areas: [null, [rect]] },
  };
  await saveSession(session);
  const stored = await getSession(session.id);
  assert.deepEqual(stored.ocr.areas, [null, [rect]]);
  const archive = await createProjectArchive({ session: stored });
  const imported = await inspectProjectArchive(archive.bytes);
  assert.deepEqual(imported.session.ocr.areas, [null, [rect]]);
});
