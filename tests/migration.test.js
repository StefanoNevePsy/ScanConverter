import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  STORES, encodeRecord, decodeRecord, exportDocuments, importDocuments, runImport,
  runDesktopExport, sha256Stream,
} from '../src/lib/migration.js';
import { persistenceAvailable } from '../src/lib/store.js';

const require = createRequire(import.meta.url);
const { createExporter } = require('../electron/migration-export.cjs');
const { pickUpdateAsset } = require('../electron/update-asset.cjs');

const memory = new Map();
globalThis.localStorage = {
  get length() { return memory.size; },
  key: (i) => [...memory.keys()][i] ?? null,
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
  clear: () => memory.clear(),
};

async function withStore(name, mode, fn) {
  await persistenceAvailable();
  const db = await new Promise((resolve) => { const r = indexedDB.open('scanconverter'); r.onsuccess = () => resolve(r.result); });
  return new Promise((resolve, reject) => {
    const t = db.transaction(name, mode);
    const req = fn(t.objectStore(name));
    t.oncomplete = () => { db.close(); resolve(req?.result); };
    t.onerror = () => reject(t.error);
  });
}
const all = (name) => withStore(name, 'readonly', (s) => s.getAll());
const put = (name, value) => withStore(name, 'readwrite', (s) => s.put(value));
async function wipe() {
  for (const name of STORES) await withStore(name, 'readwrite', (s) => s.clear());
  memory.clear();
}
async function snapshot() {
  const out = {};
  for (const name of STORES) out[name] = await all(name);
  return out;
}

const noise = (n) => new Uint8Array(crypto.randomBytes(n));

async function seed() {
  await wipe();
  const sparse = ['a'];
  sparse[2] = 'c';
  await put('session', {
    id: '1-aaaaa', fileName: 'libro.pdf', when: new Date(5), nothing: undefined, nan: NaN, inf: -Infinity,
    nested: [[1, [2, undefined]], sparse, -0], reserved: { $bin: 0, $sc: 'x' },
    map: new Map([[1, new Set(['x'])]]), text: 'è \ud800 "\u0000"', chunks: [{ body: '= A', status: 'done' }],
  });
  await put('summary', { id: '1-aaaaa', fileName: 'libro.pdf', status: 'done' });
  await put('figure', { key: '1-aaaaa::a.png', bytes: noise(70_000), widthPct: 50 });
  await put('figure', { key: '1-aaaaa::b.png', bytes: noise(10).buffer, view: new Float32Array([1.5, 2]), blob: new Blob(['ciao'], { type: 'text/plain' }) });
  for (let i = 0; i < 40; i += 1) await put('page', { key: `1-aaaaa::${i}`, id: '1-aaaaa', index: i, dataUrl: `data:,${'x'.repeat(500)}${i}` });
  await put('part', { key: '1-aaaaa::0', text: 'uno' });
  await put('block', { key: '1-aaaaa::0', blocks: [{ type: 'Text', bbox: null }] });
  await put('translation', { key: '1-aaaaa::j::00000000', index: 0 });
  memory.set('sc.googleApiKey', 'segreta');
  memory.set('scanconverter:theme', 'light');
}

/** Esporta con il vero scrittore di Electron su una cartella temporanea. */
async function exportToDisk({ fileLimit, chunkSize } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-mig-'));
  const exporter = createExporter({ userData, appVersion: '1.2.3' });
  assert.equal((await exporter.begin({})).ok, true);
  const data = await exportDocuments({
    write: (file, chunk) => exporter.write({ file, chunk }), fileLimit, chunkSize,
  }).catch(async (error) => { await exporter.abort(); throw error; });
  await exporter.finish(data);
  const directory = exporter.directory;
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  const read = async ({ file, offset, length }) => fs.readFileSync(path.join(directory, file)).subarray(offset, offset + length);
  return { userData, directory, manifest, read, exporter };
}

test('sha256 a pezzi coincide con quello di Node', () => {
  for (const size of [0, 1, 55, 56, 63, 64, 65, 100_003]) {
    const data = noise(size);
    const hash = sha256Stream();
    for (let i = 0; i < size; i += 977) hash.update(data.subarray(i, i + 977));
    assert.equal(hash.hex(), crypto.createHash('sha256').update(data).digest('hex'), `lunghezza ${size}`);
  }
});

test('andata e ritorno di tutti i sette archivi e delle impostazioni', async () => {
  await seed();
  const before = await snapshot();
  const { manifest, read, directory } = await exportToDisk({ fileLimit: 4000, chunkSize: 512 });
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.dbVersion, 5);
  assert.equal(manifest.appVersion, '1.2.3');
  assert.ok(manifest.stores.page.files.length > 1, 'file spezzati');
  assert.ok(manifest.stores.figure.files.some((f) => f.size > 70_000), 'record grande in un solo file');
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(directory, 'manifest.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(directory, manifest.stores.page.files[0].name)).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(`${directory}.tmp`), false);

  await wipe();
  let done = 0;
  const result = await runImport({ migrationRead: read, migrationDone: async () => { done += 1; } }, { manifest });
  assert.equal(done, 1);
  assert.equal(result.conflicts, 0);
  const after = await snapshot();
  assert.deepStrictEqual(after, before);
  const session = after.session[0];
  assert.equal(1 in session.nested[1], false);
  assert.ok(Object.is(session.nested[2], -0));
  assert.equal(await after.figure[1].blob.text(), 'ciao');
  assert.equal(memory.get('sc.googleApiKey'), 'segreta');
  assert.equal(memory.get('scanconverter:theme'), 'light');
});

test('un file alterato viene rifiutato prima di scrivere qualunque cosa', async () => {
  await seed();
  const { manifest, read, directory } = await exportToDisk();
  const target = path.join(directory, manifest.stores.session.files[0].name);
  const bytes = fs.readFileSync(target);
  bytes[bytes.length - 3] ^= 1;
  fs.writeFileSync(target, bytes);
  await wipe();
  let done = 0;
  await assert.rejects(runImport({ migrationRead: read, migrationDone: () => { done += 1; } }, { manifest }), /danneggiato/);
  assert.equal(done, 0);
  for (const name of STORES) assert.deepEqual(await all(name), []);
  assert.equal(memory.size, 0);
  fs.writeFileSync(target, bytes.subarray(0, 10));
  await assert.rejects(importDocuments({ manifest, read }), /danneggiato|incompleto/);
});

test('importazione interrotta, poi ripresa', async () => {
  await seed();
  const before = await snapshot();
  const { manifest, read } = await exportToDisk();
  await wipe();
  let interrupted = false;
  await assert.rejects(importDocuments({
    manifest,
    read,
    onProgress: (p) => { if (p.stage === 'write' && p.done > 25) { interrupted = true; throw new Error('stop'); } },
  }), /stop/);
  assert.ok(interrupted);
  assert.deepEqual(await all('summary'), [], 'nessun documento a metà in elenco');
  const result = await importDocuments({ manifest, read });
  assert.ok(result.identical > 0 && result.added > 0);
  assert.equal(result.conflicts, 0);
  assert.deepStrictEqual(await snapshot(), before);
});

test('ciò che esiste già non viene sovrascritto', async () => {
  await seed();
  const { manifest, read } = await exportToDisk();
  await wipe();
  await put('part', { key: '1-aaaaa::0', text: 'nuovo' });
  await put('session', { id: 'mio', fileName: 'mio.pdf' });
  memory.set('scanconverter:theme', 'dark');
  const result = await importDocuments({ manifest, read });
  assert.equal(result.conflicts, 1);
  assert.equal((await all('part'))[0].text, 'nuovo');
  assert.equal((await all('session')).length, 2);
  assert.equal(memory.get('scanconverter:theme'), 'dark');
  assert.equal(memory.get('sc.googleApiKey'), 'segreta');
});

test('un tipo sconosciuto fa fallire, non sparisce', async () => {
  class Strano { constructor() { this.a = 1; } }
  for (const value of [{ f: () => 1 }, { s: Symbol('x') }, { c: new Strano() }, { e: new Error('x') }]) {
    await assert.rejects(encodeRecord(value), /non trasferibile/);
  }
  const loop = {};
  loop.self = loop;
  await assert.rejects(encodeRecord(loop), /circolare/);
  assert.throws(() => decodeRecord('{"$sc":"boh"}', []), /non riconosciuto/);
  await seed();
  await put('session', { id: 'e', bad: new Error('x') });
  await assert.rejects(exportToDisk(), /non trasferibile/);
});

test('copia fallita: niente cartella, niente permesso di installare', async () => {
  await seed();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-mig-'));
  const full = createExporter({ userData, appVersion: '1', statfs: async () => ({ bavail: 10, bsize: 4096 }) });
  assert.match((await full.begin({})).error, /Spazio su disco/);
  assert.equal(full.consumeFresh(), false);

  let clock = 0;
  const exporter = createExporter({ userData, appVersion: '1', now: () => clock });
  const bridge = {
    migrationBegin: (r) => exporter.begin(r),
    migrationWrite: (r) => exporter.write(r),
    migrationFinish: (r) => exporter.finish(r),
    migrationAbort: () => exporter.abort(),
  };
  clock = 1000;
  await runDesktopExport(bridge);
  assert.equal(exporter.consumeFresh(), true);
  assert.equal(exporter.consumeFresh(), false, 'vale una volta sola');
  await runDesktopExport(bridge);
  clock += 6 * 60 * 1000;
  assert.equal(exporter.consumeFresh(), false, 'copia vecchia');

  const good = fs.readFileSync(path.join(exporter.directory, 'manifest.json'), 'utf8');
  // Un byte cambiato sul disco fra scrittura e rilettura.
  await assert.rejects(runDesktopExport({
    ...bridge,
    migrationFinish: (r) => {
      const file = path.join(`${exporter.directory}.tmp`, r.stores.part.files[0].name);
      const bytes = fs.readFileSync(file);
      bytes[bytes.length - 1] ^= 1;
      fs.writeFileSync(file, bytes);
      return exporter.finish(r);
    },
  }), /diverso/);
  assert.equal(exporter.consumeFresh(), false);
  assert.equal(fs.existsSync(`${exporter.directory}.tmp`), false);
  assert.equal(fs.readFileSync(path.join(exporter.directory, 'manifest.json'), 'utf8'), good, 'la copia buona resta');
});

test('scelta del file di aggiornamento', () => {
  const asset = (name) => ({ name, browser_download_url: `u/${name}`, size: 1 });
  const zip = asset('ScanConverter-2.0.0-arm64-mac.zip');
  const tar = asset('ScanConverter-2.0.0-arm64-app.tar.gz');
  const pick = (list, platform = 'darwin', arch = 'arm64') => pickUpdateAsset(list, platform, arch)?.name;
  assert.equal(pick([zip]), zip.name);
  assert.equal(pick([zip, tar]), tar.name);
  assert.equal(pick([tar]), tar.name);
  assert.equal(pick([tar], 'darwin', 'x64'), undefined, 'mai l’architettura sbagliata');
  assert.equal(pick([tar], 'win32', 'x64'), undefined);
  assert.equal(pick([asset('llama-b1-macos-arm64.tar.gz')]), undefined);
});
