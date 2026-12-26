import test from 'node:test';
import assert from 'node:assert/strict';
import { findRules, insertByPosition, missedLines, onlyRules, writingLines } from '../src/lib/pageInk.js';
import { pairColumns } from '../src/lib/pairedColumns.js';
import { applyAreasToBlocks, paintAreas, AREA_IGNORE, AREA_IMAGE } from '../src/lib/pageAreas.js';
import { cleanReaderText, joinRegionLines } from '../src/lib/layoutRegions.js';
import { completeRegions } from '../src/lib/layoutOcr.js';
import { levelBullets, levelLists, levelNumberedItems, levelSiblingTitles } from '../src/lib/levelBlocks.js';
import { buildStrictDocument } from '../src/lib/strict.js';
import { assemblePage, makeFigureCounter } from '../src/lib/assemble.js';

const W = 600;
const H = 800;
/** Foglio con righe (anche un po' storte) e finte righe di testo. */
function sheet({ rules = [], texts = [] }) {
  const gray = new Uint8Array(W * H).fill(235);
  for (const [x0, x1, y, tilt = 0] of rules) {
    for (let x = x0; x < x1; x++) for (let k = 0; k < 2; k++) gray[(Math.round(y + ((x - x0) / (x1 - x0)) * tilt) + k) * W + x] = 40;
  }
  // Lettere: aste alte 10 punti ogni 6.
  for (const [x0, x1, y] of texts) for (let x = x0; x < x1; x += 6) for (let k = 0; k < 10; k++) for (let d = 0; d < 2; d++) gray[(y + k) * W + x + d] = 30;
  return { gray, w: W, h: H };
}
const box = (x0, y0, x1, y1) => ({ xmin: x0 / W, ymin: y0 / H, xmax: x1 / W, ymax: y1 / H });

test('righe da compilare: gruppi contati, separatori ignorati', () => {
  const { gray } = sheet({ rules: [[60, 540, 200, 5], [60, 540, 225, 5], [60, 500, 250, 4], [60, 540, 500]] });
  const rules = findRules(gray, W, H);
  assert.equal(rules.length, 4);
  assert.deepEqual(writingLines(rules).map((g) => g.count), [3]);
  // La riga sola conta se sta sotto una domanda e la pagina è una scheda.
  assert.deepEqual(writingLines(rules, [box(60, 470, 400, 485)]).map((g) => g.count), [3, 1]);
  // Senza gruppi è un separatore.
  assert.deepEqual(writingLines(rules.slice(3), [box(60, 470, 400, 485)]), []);
});

test('le righe di una tabella non sono righe da compilare', () => {
  const { gray } = sheet({ rules: [[60, 540, 200], [60, 540, 225], [60, 540, 250]] });
  assert.deepEqual(writingLines(findRules(gray, W, H), [box(55, 195, 545, 255)]), []);
});

test('una riga di testo fuori da ogni riquadro si recupera al suo posto', () => {
  const page = sheet({ texts: [[60, 300, 100], [60, 300, 130], [60, 300, 160]] });
  const regions = [
    { label: 'text', score: 0.9, order: 0, bbox: box(55, 96, 305, 114) },
    { label: 'text', score: 0.9, order: 1, bbox: box(55, 156, 305, 174) },
  ];
  assert.equal(missedLines(page.gray, W, H, regions.map((r) => r.bbox)).length, 1);
  const all = completeRegions(regions, page);
  assert.deepEqual(all.map((r) => r.order), [0, 1, 2]);
  assert.ok(Math.abs(all[1].bbox.ymin * H - 130) < 3);
});

test('zona fatta solo di righe: niente da leggere, resta la scheda', () => {
  const page = sheet({ rules: [[60, 540, 200], [60, 540, 225]], texts: [[60, 400, 170]] });
  const question = { label: 'text', score: 0.9, bbox: box(55, 166, 405, 184) };
  const blank = { label: 'text', score: 0.8, bbox: box(55, 194, 545, 232) };
  assert.ok(onlyRules(page.gray, W, H, blank.bbox, findRules(page.gray, W, H)));
  assert.deepEqual(completeRegions([question, blank], page).map((r) => [r.label, r.count]), [['text', undefined], ['writing_lines', 2]]);
});

test('escludere la scrittura a mano lascia le righe della scheda', () => {
  const page = sheet({ rules: [[60, 540, 200], [60, 540, 225]], texts: [[100, 300, 186]] });
  const rgba = () => Uint8ClampedArray.from({ length: W * H * 4 }, (_, i) => (i % 4 === 3 ? 255 : page.gray[i >> 2]));
  const area = { x: 0.05, y: 0.22, w: 0.9, h: 0.08 };
  const grayOf = (d) => Uint8Array.from({ length: W * H }, (_, i) => d[i * 4]);
  const ignored = grayOf(paintAreas(rgba(), W, H, [{ ...area, kind: AREA_IGNORE }]));
  assert.equal(findRules(ignored, W, H).length, 2);
  assert.equal(missedLines(ignored, W, H, [box(50, 100, 545, 110), box(50, 300, 545, 310)], findRules(ignored, W, H)).length, 0);
  assert.equal(findRules(grayOf(paintAreas(rgba(), W, H, [{ ...area, kind: AREA_IMAGE }])), W, H).length, 0);
});

test('elenchi affiancati: ogni voce resta accanto alla sua', () => {
  const t = (order, x0, y0, x1, y1, text) => ({ type: 'Text', order, bbox: box(x0, y0, x1, y1), text });
  const paired = pairColumns([
    t(0, 60, 100, 250, 160, 'Io sono incapace\nIo sono indegno\nIo sono debole'),
    t(1, 320, 100, 500, 160, 'Io sono capace\nIo sono degno\nIo sono forte'),
    t(2, 60, 200, 500, 260, 'Un paragrafo normale, lungo abbastanza da riempire la riga da un margine all’altro.'),
  ]);
  assert.deepEqual(paired.map((b) => b.type), ['Table', 'Text']);
  assert.match(paired[0].text, /\| Io sono indegno \| Io sono degno \|/);
  // Le colonne di un libro restano colonne.
  const prose = 'Una riga di testo che riempie la colonna fino in fondo e poi va a capo ancora.';
  assert.equal(pairColumns([t(0, 60, 100, 290, 400, prose), t(1, 310, 100, 540, 400, prose)]).length, 2);
});

test('a capo voluti e a capo di giustezza', () => {
  assert.equal(joinRegionLines('Io sono incapace\nIo sono indegno\nIo non posso proteggere me stesso\na proteggermi', 'Text'),
    'Io sono incapace\nIo sono indegno\nIo non posso proteggere me stesso a proteggermi');
  assert.equal(joinRegionLines('Questa è una frase che arriva fino in fondo alla\nRiga e prosegue con un nome proprio qui\nsotto.', 'Text'),
    'Questa è una frase che arriva fino in fondo alla Riga e prosegue con un nome proprio qui sotto.');
});

test('la scheda in Typst: righe, scala a tutta larghezza, spazi, caselle, domande non in nota', async () => {
  const at = (order, y) => ({ order, bbox: { xmin: 0.1, xmax: 0.9, ymin: y, ymax: y + 0.02 } });
  const { markdown } = await assemblePage([
    { ...at(0, 0.1), type: 'Text', text: 'Data ______ Sesso: M ☐ F ☐' },
    { ...at(1, 0.2), type: 'Table', text: '|  |  |  |  |\n| --- | --- | --- | --- |\n| 0% | 10% | 20% | 30% |' },
    { ...at(2, 0.3), type: 'Writing-lines', count: 3, text: '' },
    { ...at(3, 0.85), type: 'Text', text: '5. Ad alcune persone capita di trovare oggetti.' },
  ], '', makeFigureCounter());
  assert.doesNotMatch(markdown, /footnote/);
  const { body } = buildStrictDocument(markdown);
  assert.match(body, /Data #box\(width: 3em, stroke: \(bottom: 0\.6pt\)\) Sesso: M #box\(width: 0\.75em/);
  assert.match(body, /columns: \(1fr,\) \* 4, align: center/);
  assert.match(body, /range\(3\)\.map\(_ => line/);
  assert.match(body, /^5\. Ad alcune/m);
});

test('coppie anche fra blocchi divisi e voci andate a capo', () => {
  const t = (order, x0, y0, x1, y1, text) => ({ type: 'Text', order, bbox: box(x0, y0, x1, y1), text });
  const [table, ...rest] = pairColumns([
    t(0, 60, 100, 250, 118, '• Io non ho il controllo'),
    t(1, 60, 140, 250, 200, 'Io sono impotente\nIo sono in balia\nIo devo subire'),
    t(2, 320, 100, 500, 200, 'Io ho il controllo, posso concedermi di non avere il controllo\nIo posso fare delle scelte\nIo ho il controllo\nIo sono libero di scegliere'),
  ]);
  assert.equal(rest.length, 0);
  assert.match(table.text, /\| Io non ho il controllo \| Io ho il controllo, posso/);
  assert.match(table.text, /\| Io devo subire \| Io sono libero di scegliere \|/);
  assert.equal(joinRegionLines('Io sono colpevole\nÈ colpa mia', 'Text'), 'Io sono colpevole\nÈ colpa mia');
});

test('inserimento per posizione', () => {
  const r = (n, y) => ({ n, bbox: box(60, y, 300, y + 10) });
  assert.deepEqual(insertByPosition([r('a', 100), r('b', 200)], r('x', 150)).map((v) => v.n), ['a', 'x', 'b']);
  assert.deepEqual(insertByPosition([r('a', 100), r('b', 200)], r('x', 50)).map((v) => v.n), ['x', 'a', 'b']);
});

test('trattini bassi, asterischi e barre soli non rompono il documento', () => {
  const { body } = buildStrictDocument('se sì segna 1 _\n\n5 * 3 e un ` solo, a // b, https://esempio.it');
  assert.match(body, /segna 1 \\_/);
  assert.match(body, /5 \\\* 3 e un \\` solo, a \\\/\/ b, https:\/\/esempio\.it/);
});

test('un’area da ignorare toglie il testo ma non lo spazio per rispondere', () => {
  const blocks = [
    { type: 'Text', order: 0, bbox: box(60, 200, 540, 240), text: 'scritto a mano' },
    { type: 'Writing-lines', order: 1, count: 2, bbox: box(60, 200, 540, 240), text: '' },
  ];
  const area = { x: 0.05, y: 0.2, w: 0.9, h: 0.15 };
  assert.deepEqual(applyAreasToBlocks(blocks, [{ ...area, kind: AREA_IGNORE }]).blocks.map((b) => b.type), ['Writing-lines']);
  assert.deepEqual(applyAreasToBlocks(blocks, [{ ...area, kind: AREA_IMAGE }]).blocks.map((b) => b.type), ['Picture']);
});

test('i titoli gemelli sono titoli tutti', () => {
  const b = (type, text) => ({ type, text });
  const days = [b('Section-header', 'Prima giornata'), b('Section-header', 'Seconda giornata')];
  assert.equal(levelSiblingTitles([...days, b('Text', 'Terza giornata')])[2].type, 'Section-header');
  assert.equal(levelSiblingTitles([...days, b('Text', 'Una frase qualunque.')])[2].type, 'Text');
  const phases = [b('Text', 'FASE 4 - DESENSIBILIZZAZIONE: nuovi canali'), b('Section-header', 'FASE 5 - INSTALLAZIONE:'), b('Section-header', 'FASE 6')];
  assert.equal(levelSiblingTitles(phases)[0].type, 'Section-header');
});

test('segni d’elenco letti in modi diversi diventano lo stesso elenco', () => {
  const item = (text, i, x = 60) => ({ type: 'Text', order: i, text, bbox: box(x, 100 + i * 20, 300, 112 + i * 20) });
  const read = levelBullets([item('Sintomi', 0), item('Caratteristiche', 1), item('a mano', 2, 400), item('& Insorgenza', 3), item('☑ L’ultima volta', 4)]);
  assert.deepEqual(read.map((x) => x.text), ['• Sintomi', '• Caratteristiche', 'a mano', '• Insorgenza', '• L’ultima volta']);
  const plain = ['Rapporto tra genitori', 'Scena tipica', 'Altro'].map((t, i) => item(t, i));
  assert.deepEqual(levelBullets(plain), plain);
  assert.equal(joinRegionLines('segua le mie dita (set di\n25-35 SBL) e poi', 'Text'), 'segua le mie dita (set di 25-35 SBL) e poi');
});

test('le domande numerate restano tutte testo; i capitoli numerati restano titoli', () => {
  const b = (type, text) => ({ type, text });
  const quiz = [b('Text', '3. Un adulto…'), b('Section-header', '4. Hai spesso…'), b('Section-header', '5. Hai spesso…')];
  assert.deepEqual(levelNumberedItems(quiz).map((x) => x.type), ['Text', 'Text', 'Text']);
  const book = [b('Section-header', '1. Introduzione'), b('Text', 'Prosa.'), b('Section-header', '2. Metodo')];
  assert.deepEqual(levelNumberedItems(book).map((x) => x.type), ['Section-header', 'Text', 'Section-header']);
});

test('una parentesi dopo uno spazio da compilare o un apice resta testo', () => {
  const { body } = buildStrictDocument('Cosa ne dice di fare ______(un esempio) e poi² (ecc.) e²(altro)');
  assert.match(body, /0\.6pt\)\);\(un esempio\)/);
  assert.match(body, /#super\[2\];\(altro\)/);
});

test('testo scritto come formula torna testo, le formule restano', () => {
  assert.equal(cleanReaderText(String.raw`\(^{2}\)Shapiro, F.`), '²Shapiro, F.');
  assert.equal(cleanReaderText(String.raw`punteggio \(\geqslant 4\) e $\mathrm{0,1\circ2}$`), 'punteggio ≥ 4 e 0,1 o 2');
  assert.equal(cleanReaderText(String.raw`\(\underline{\text{Behavioural Psychotherapy 21, 157-160.}}\)`), 'Behavioural Psychotherapy 21, 157-160.');
  assert.equal(cleanReaderText('A\uFFFDalto'), 'Aalto');
  for (const same of [String.raw`$x^{2} + y$`, String.raw`\(\frac{a}{b}\)`, 'costa $5, poi $6']) assert.equal(cleanReaderText(same), same);
});

test('virgolette, elenchi col trattino e pallini vuoti', () => {
  assert.equal(joinRegionLines('Se 0 "stia sul ricordo " dare 1 Set e "poi"', 'Text'), 'Se 0 "stia sul ricordo" dare 1 Set e "poi"');
  assert.equal(joinRegionLines('un 5" e basta', 'Text'), 'un 5" e basta');
  const t = (text) => ({ type: 'Text', text });
  assert.deepEqual(levelLists([t('1- uno'), t('2- due'), t('3- tre'), t('o Primi traumi'), t('o Situazioni')]).map((b) => b.text),
    ['1. uno', '2. due', '3. tre', '• Primi traumi', '• Situazioni']);
  assert.deepEqual(levelLists([t('25- anni'), t('o Maria')]).map((b) => b.text), ['25- anni', 'o Maria']);
});

test('la prima e l’ultima coppia in riquadri separati entrano nella tabella', () => {
  const t = (order, x0, y0, x1, y1, text) => ({ type: 'Text', order, bbox: box(x0, y0, x1, y1), text });
  const blocks = pairColumns([
    t(0, 60, 80, 140, 92, 'Sbaglio sempre'), t(1, 60, 100, 200, 160, 'Sono sensibile\nDevo farcela\nNessuno capisce'),
    t(2, 60, 168, 150, 180, 'Sono strano'), t(3, 320, 80, 420, 92, 'Sto imparando'),
    t(4, 320, 100, 500, 160, 'È una risorsa\nPosso chiedere\nQualcuno può'), t(5, 320, 168, 480, 180, 'Funziono a modo mio'),
    t(6, 60, 220, 400, 232, 'Altro testo'),
  ]);
  assert.deepEqual(blocks.map((b) => b.type), ['Table', 'Text']);
  assert.deepEqual(blocks[0].text.split('\n').slice(2).map((l) => l.split('|')[1].trim()),
    ['Sbaglio sempre', 'Sono sensibile', 'Devo farcela', 'Nessuno capisce', 'Sono strano']);
  assert.match(blocks[0].text, /Sono strano \| Funziono a modo mio/);
});

test('la riga sotto la scrittura a mano si conta con le altre', () => {
  const rules = [200, 225, 250].map((y) => box(60, y, 540, y + 2));
  assert.deepEqual(writingLines(rules, [box(80, 180, 300, 210)]).map((g) => g.count), [3]);
  assert.deepEqual(writingLines(rules, [box(60, 100, 300, 110)]).map((g) => g.count), [3]);
});
