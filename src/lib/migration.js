/*
  Trasferimento dei documenti dall'app Electron a quella Tauri.

  Le due app hanno origini diverse: IndexedDB e localStorage di
  `app://scanconverter` non sono visibili alla nuova. La vecchia scrive tutto
  su disco (un file per store + manifest.json), la nuova lo rilegge.

  Formato di un record dentro un file:
    [u32 LE lunghezza JSON][JSON][u32 numero binari]( [u32 lunghezza][byte] )*

  Due regole: un tipo che non si sa scrivere FA FALLIRE tutto (mai perdere in
  silenzio), e in importazione ciò che esiste già non si sovrascrive mai.
*/
import { persistenceAvailable } from './store.js';

export const SCHEMA = 1;
export const DB_NAME = 'scanconverter';
export const DB_VERSION = 5;
/*
  L'ordine conta: `session` e `summary` (ciò che fa comparire un documento in
  elenco) vanno per ultimi, così un'importazione interrotta non mostra
  documenti a metà.
*/
export const STORES = ['figure', 'page', 'part', 'block', 'translation', 'session', 'summary'];
const KEY_PATH = { session: 'id', summary: 'id', figure: 'key', page: 'key', part: 'key', block: 'key', translation: 'key' };

export const FILE_LIMIT = 256 * 1024 * 1024;
export const CHUNK_SIZE = 4 * 1024 * 1024;

const TYPED = {
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
  Float32Array, Float64Array,
  BigInt64Array: globalThis.BigInt64Array,
  BigUint64Array: globalThis.BigUint64Array,
};
const tagOf = (v) => Object.prototype.toString.call(v).slice(8, -1);

/* ------------------------------------------------------------ codifica */

export async function encodeRecord(record) {
  const bins = [];
  const path = new Set();
  const bin = (bytes, t, extra) => ({ $bin: bins.push(bytes) - 1, t, ...extra });

  async function walk(v) {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (v === undefined) return { $sc: 'u' };
    if (typeof v === 'number') {
      if (Object.is(v, -0)) return { $sc: 'n', v: '-0' };
      return Number.isFinite(v) ? v : { $sc: 'n', v: String(v) };
    }
    if (typeof v === 'bigint') return { $sc: 'bi', v: String(v) };
    if (typeof v !== 'object') throw new Error(`Tipo non trasferibile: ${typeof v}`);

    const tag = tagOf(v);
    if (tag === 'Date') {
      const time = v.getTime();
      return { $sc: 'date', v: Number.isNaN(time) ? null : time };
    }
    if (tag === 'RegExp') return { $sc: 're', s: v.source, f: v.flags };
    if (tag === 'ArrayBuffer') return bin(new Uint8Array(v), 'ArrayBuffer');
    if (ArrayBuffer.isView(v)) {
      const type = tag === 'DataView' ? 'DataView' : tag;
      if (type !== 'DataView' && !TYPED[type]) throw new Error(`Tipo non trasferibile: ${type}`);
      return bin(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), type);
    }
    if (tag === 'Blob' || tag === 'File') {
      const bytes = new Uint8Array(await v.arrayBuffer());
      return tag === 'File'
        ? bin(bytes, 'File', { m: v.type, n: v.name, d: v.lastModified })
        : bin(bytes, 'Blob', { m: v.type });
    }

    if (path.has(v)) throw new Error('Tipo non trasferibile: riferimento circolare');
    path.add(v);
    try {
      if (Array.isArray(v)) {
        let present = 0;
        const out = [];
        for (let i = 0; i < v.length; i += 1) {
          if (i in v) {
            present += 1;
            out.push(await walk(v[i]));
          } else out.push({ $sc: 'hole' });
        }
        if (Object.keys(v).length !== present) throw new Error('Tipo non trasferibile: array con proprietà extra');
        return out;
      }
      if (tag === 'Map') {
        const e = [];
        for (const [k, val] of v) e.push([await walk(k), await walk(val)]);
        return { $sc: 'map', e };
      }
      if (tag === 'Set') {
        const out = [];
        for (const item of v) out.push(await walk(item));
        return { $sc: 'set', v: out };
      }
      const proto = Object.getPrototypeOf(v);
      if (tag !== 'Object' || (proto !== null && Object.getPrototypeOf(proto) !== null)) {
        throw new Error(`Tipo non trasferibile: ${v.constructor?.name || tag}`);
      }
      const entries = [];
      for (const key of Object.keys(v)) entries.push([key, await walk(v[key])]);
      // Un oggetto dell'utente con le chiavi riservate non va scambiato per un marcatore.
      if (entries.some(([k]) => k === '$sc' || k === '$bin' || k === '__proto__')) return { $sc: 'obj', e: entries };
      return Object.fromEntries(entries);
    } finally {
      path.delete(v);
    }
  }

  const json = JSON.stringify(await walk(record));
  return { json, bins };
}

export function decodeRecord(json, bins) {
  const define = (target, key, value) => Object.defineProperty(target, key, {
    value, enumerable: true, writable: true, configurable: true,
  });

  function walk(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) {
      const out = new Array(v.length);
      v.forEach((item, i) => { if (item?.$sc !== 'hole' || Object.keys(item).length !== 1) out[i] = walk(item); });
      return out;
    }
    if (Object.hasOwn(v, '$bin')) {
      const bytes = bins[v.$bin];
      if (!bytes) throw new Error('File di trasferimento danneggiato: dati binari mancanti.');
      // Copia in un buffer proprio: allineato per gli array tipizzati.
      const buffer = bytes.slice().buffer;
      if (v.t === 'ArrayBuffer') return buffer;
      if (v.t === 'DataView') return new DataView(buffer);
      if (v.t === 'Blob') return new Blob([buffer], { type: v.m });
      if (v.t === 'File') return new File([buffer], v.n, { type: v.m, lastModified: v.d });
      if (!TYPED[v.t]) throw new Error(`Tipo non riconosciuto: ${v.t}`);
      return new TYPED[v.t](buffer);
    }
    if (Object.hasOwn(v, '$sc')) {
      switch (v.$sc) {
        case 'u': return undefined;
        case 'n': return Number(v.v);
        case 'bi': return BigInt(v.v);
        case 'date': return new Date(v.v === null ? NaN : v.v);
        case 're': return new RegExp(v.s, v.f);
        case 'map': return new Map(v.e.map(([k, val]) => [walk(k), walk(val)]));
        case 'set': return new Set(v.v.map(walk));
        case 'obj': {
          const out = {};
          for (const [k, val] of v.e) define(out, k, walk(val));
          return out;
        }
        default: throw new Error(`Tipo non riconosciuto: ${v.$sc}`);
      }
    }
    const out = {};
    for (const key of Object.keys(v)) define(out, key, walk(v[key]));
    return out;
  }

  return walk(JSON.parse(json));
}

function u32(value) {
  if (value > 0xffffffff) throw new Error('Record troppo grande da trasferire.');
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

/** I pezzi di un record incorniciato, senza copiare i binari. */
export function frameParts({ json, bins }) {
  const text = new TextEncoder().encode(json);
  const parts = [u32(text.length), text, u32(bins.length)];
  for (const b of bins) parts.push(u32(b.length), b);
  return parts;
}

/* ------------------------------------------------------------- sha-256 */

// crypto.subtle non calcola a pezzi, e un file può essere di centinaia di MB.
export function sha256Stream() {
  const primes = [];
  for (let n = 2; primes.length < 64; n += 1) if (primes.every((p) => n % p)) primes.push(n);
  const frac = (x) => Math.floor((x - Math.floor(x)) * 4294967296) >>> 0;
  const K = Uint32Array.from(primes, (p) => frac(Math.cbrt(p)));
  const H = Uint32Array.from(primes.slice(0, 8), (p) => frac(Math.sqrt(p)));
  const W = new Uint32Array(64);
  const block = new Uint8Array(64);
  let used = 0;
  let total = 0;
  const rot = (x, n) => (x >>> n) | (x << (32 - n));

  function compress(data, offset) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      W[i] = (data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3];
    }
    for (let i = 16; i < 64; i += 1) {
      const a = W[i - 15];
      const b = W[i - 2];
      W[i] = W[i - 16] + (rot(a, 7) ^ rot(a, 18) ^ (a >>> 3)) + W[i - 7] + (rot(b, 17) ^ rot(b, 19) ^ (b >>> 10));
    }
    let a = H[0]; let b = H[1]; let c = H[2]; let d = H[3];
    let e = H[4]; let f = H[5]; let g = H[6]; let h = H[7];
    for (let i = 0; i < 64; i += 1) {
      const t1 = (h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
      const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }

  return {
    update(data) {
      total += data.length;
      let i = 0;
      if (used) {
        i = Math.min(64 - used, data.length);
        block.set(data.subarray(0, i), used);
        used += i;
        if (used < 64) return;
        compress(block, 0);
        used = 0;
      }
      for (; i + 64 <= data.length; i += 64) compress(data, i);
      block.set(data.subarray(i), 0);
      used = data.length - i;
    },
    hex() {
      const bits = BigInt(total) * 8n;
      const pad = new Uint8Array(((used + 9 > 64 ? 128 : 64) - used));
      pad[0] = 0x80;
      new DataView(pad.buffer).setBigUint64(pad.length - 8, bits);
      this.update(pad);
      return Array.from(H, (x) => x.toString(16).padStart(8, '0')).join('');
    },
  };
}

/* -------------------------------------------------------------- database */

async function openDatabase() {
  // Lo schema lo crea (o aggiorna) solo store.js: qui ci si aggancia a quello.
  if (!(await persistenceAvailable())) throw new Error('Archivio dei documenti non disponibile.');
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function transaction(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const result = fn(t.objectStore(store));
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transazione annullata.'));
  });
}

const request = async (db, store, fn) => (await transaction(db, store, 'readonly', fn)).result;

/* ---------------------------------------------------------- esportazione */

/**
 * Scrive l'intero archivio attraverso `write(nomeFile, pezzo)`: un record per
 * volta, quindi a memoria costante.
 */
export async function exportDocuments({ write, onProgress, fileLimit = FILE_LIMIT, chunkSize = CHUNK_SIZE }) {
  const db = await openDatabase();
  try {
    const unknown = [...db.objectStoreNames].filter((name) => !STORES.includes(name));
    if (unknown.length) throw new Error(`Archivio non previsto: ${unknown.join(', ')}.`);
    let total = 0;
    for (const name of STORES) total += await request(db, name, (os) => os.count());
    let done = 0;
    const stores = {};
    for (const name of STORES) {
      const files = [];
      let count = 0;
      let file = null;
      let last;
      for (;;) {
        // Una transazione per record: non resterebbe aperta durante la scrittura.
        const range = last === undefined ? undefined : IDBKeyRange.lowerBound(last, true);
        const cursor = await request(db, name, (os) => os.openCursor(range));
        if (!cursor) break;
        last = cursor.key;
        const parts = frameParts(await encodeRecord(cursor.value));
        const length = parts.reduce((sum, p) => sum + p.length, 0);
        if (!file || (file.size > 0 && file.size + length > fileLimit)) {
          file = { name: `${name}-${String(files.length).padStart(3, '0')}.bin`, size: 0 };
          files.push(file);
        }
        const buffer = new Uint8Array(Math.min(chunkSize, length));
        let used = 0;
        for (const part of parts) {
          for (let offset = 0; offset < part.length;) {
            const n = Math.min(part.length - offset, buffer.length - used);
            buffer.set(part.subarray(offset, offset + n), used);
            used += n;
            offset += n;
            if (used === buffer.length) {
              await write(file.name, buffer.slice());
              used = 0;
            }
          }
        }
        if (used) await write(file.name, buffer.slice(0, used));
        file.size += length;
        count += 1;
        done += 1;
        onProgress?.({ done, total });
      }
      if ((await request(db, name, (os) => os.count())) !== count) {
        throw new Error('I documenti sono cambiati durante la copia: riprova.');
      }
      stores[name] = { count, files };
    }
    const settings = {};
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      settings[key] = localStorage.getItem(key);
    }
    return { stores, localStorage: settings, dbVersion: db.version };
  } finally {
    db.close();
  }
}

/** Esportazione completa attraverso il ponte Electron, con verifica su disco. */
export async function runDesktopExport(bridge, onProgress) {
  if (!bridge?.migrationBegin) throw new Error('Questa versione non sa copiare i documenti.');
  const must = (result) => {
    if (!result?.ok) throw new Error(result?.error || 'Scrittura non riuscita.');
    return result;
  };
  let estimatedBytes = 0;
  try {
    estimatedBytes = (await navigator.storage?.estimate?.())?.usage || 0;
  } catch {
    /* stima non disponibile: il processo principale tiene comunque un margine */
  }
  must(await bridge.migrationBegin({ estimatedBytes }));
  try {
    const data = await exportDocuments({
      write: async (file, chunk) => must(await bridge.migrationWrite({ file, chunk })),
      onProgress,
    });
    must(await bridge.migrationFinish(data));
  } catch (error) {
    await bridge.migrationAbort?.().catch?.(() => {});
    throw error;
  }
}

/* ---------------------------------------------------------- importazione */

/** Legge un file a pezzi e restituisce esattamente i byte richiesti. */
function fileReader(read, name, size) {
  let offset = 0;
  let chunk = new Uint8Array(0);
  let at = 0;
  async function next() {
    const data = await read({ file: name, offset, length: Math.min(CHUNK_SIZE, size - offset) });
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!bytes.length || bytes.length > size - offset) throw new Error(`File danneggiato o incompleto: ${name}.`);
    offset += bytes.length;
    return bytes;
  }
  const remaining = () => size - offset + chunk.length - at;
  return {
    remaining,
    next,
    async take(n) {
      if (n > remaining()) throw new Error(`File danneggiato: ${name}.`);
      const out = new Uint8Array(n);
      for (let filled = 0; filled < n;) {
        if (at === chunk.length) {
          chunk = await next();
          at = 0;
        }
        const step = Math.min(n - filled, chunk.length - at);
        out.set(chunk.subarray(at, at + step), filled);
        filled += step;
        at += step;
      }
      return out;
    },
    async u32() {
      const b = await this.take(4);
      return new DataView(b.buffer).getUint32(0, true);
    },
  };
}

async function verifyFile(read, file) {
  const reader = fileReader(read, file.name, file.size);
  const hash = sha256Stream();
  for (let done = 0; done < file.size;) {
    const bytes = await reader.next();
    hash.update(bytes);
    done += bytes.length;
  }
  if (hash.hex() !== file.sha256) throw new Error(`File danneggiato: ${file.name} non corrisponde all’originale.`);
}

async function sameRecord(a, b) {
  let x;
  let y;
  try {
    [x, y] = [await encodeRecord(a), await encodeRecord(b)];
  } catch {
    return false;
  }
  return x.json === y.json
    && x.bins.length === y.bins.length
    && x.bins.every((bytes, i) => bytes.length === y.bins[i].length && bytes.every((v, j) => v === y.bins[i][j]));
}

function checkManifest(manifest) {
  if (manifest?.schema !== SCHEMA) throw new Error('Formato di trasferimento non riconosciuto.');
  if (!(manifest.dbVersion <= DB_VERSION)) throw new Error('I documenti vengono da una versione più nuova: aggiorna l’app.');
  const names = Object.keys(manifest.stores || {});
  if (names.length !== STORES.length || !STORES.every((s) => names.includes(s))) {
    throw new Error('Elenco degli archivi incompleto o non previsto.');
  }
}

/**
 * Importa il contenuto descritto dal manifest. Ripetibile: i record identici
 * si saltano; quelli diversi restano com'erano (contati in `conflicts`).
 */
export async function importDocuments({ manifest, read, onProgress }) {
  checkManifest(manifest);
  // Prima si controllano TUTTI i file: un byte sbagliato scritto nell'archivio
  // poi «vincerebbe» su quello buono al tentativo successivo.
  const files = STORES.flatMap((name) => manifest.stores[name].files);
  for (let i = 0; i < files.length; i += 1) {
    await verifyFile(read, files[i]);
    onProgress?.({ stage: 'verify', done: i + 1, total: files.length });
  }

  const total = STORES.reduce((sum, name) => sum + manifest.stores[name].count, 0);
  const result = { added: 0, identical: 0, conflicts: 0 };
  let done = 0;
  const db = await openDatabase();
  try {
    for (const name of STORES) {
      const keyPath = KEY_PATH[name];
      const keys = [];
      let batch = [];
      let weight = 0;
      const flush = async () => {
        if (!batch.length) return;
        const lookups = await transaction(db, name, 'readonly', (os) => batch.map((r) => os.get(r[keyPath])));
        const missing = [];
        for (let i = 0; i < batch.length; i += 1) {
          const existing = lookups[i].result;
          if (existing === undefined) missing.push(batch[i]);
          else if (await sameRecord(existing, batch[i])) result.identical += 1;
          else result.conflicts += 1;
        }
        // `add` e non `put`: non può sovrascrivere nemmeno per errore.
        if (missing.length) await transaction(db, name, 'readwrite', (os) => missing.forEach((r) => os.add(r)));
        result.added += missing.length;
        done += batch.length;
        onProgress?.({ stage: 'write', done, total });
        batch = [];
        weight = 0;
      };

      for (const file of manifest.stores[name].files) {
        const reader = fileReader(read, file.name, file.size);
        while (reader.remaining() > 0) {
          const jsonBytes = await reader.take(await reader.u32());
          const bins = [];
          let size = jsonBytes.length;
          for (let n = await reader.u32(); n > 0; n -= 1) {
            const bytes = await reader.take(await reader.u32());
            size += bytes.length;
            bins.push(bytes);
          }
          const record = decodeRecord(new TextDecoder('utf-8', { fatal: true }).decode(jsonBytes), bins);
          keys.push(record[keyPath]);
          batch.push(record);
          weight += size;
          if (batch.length >= 25 || weight >= 16 * 1024 * 1024) await flush();
        }
      }
      await flush();

      if (keys.length !== manifest.stores[name].count) throw new Error(`Numero di elementi inatteso in «${name}».`);
      const present = await transaction(db, name, 'readonly', (os) => keys.map((k) => os.count(k)));
      if (present.some((r) => r.result !== 1)) throw new Error(`Verifica non riuscita: mancano elementi in «${name}».`);
    }
  } finally {
    db.close();
  }

  // Solo le impostazioni non ancora scelte nella nuova app.
  for (const [key, value] of Object.entries(manifest.localStorage || {})) {
    if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
  }
  return result;
}

/** Il primo avvio della nuova app: importa e, solo a verifica riuscita, segna fatto. */
export async function runImport(bridge, status, onProgress) {
  const manifest = typeof status.manifest === 'string' ? JSON.parse(status.manifest) : status.manifest;
  const result = await importDocuments({
    manifest,
    read: (req) => bridge.migrationRead(req),
    onProgress,
  });
  await bridge.migrationDone();
  return result;
}
