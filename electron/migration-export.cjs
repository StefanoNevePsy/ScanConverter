/*
  Scrittura su disco dei documenti da passare alla nuova app (vedi
  src/lib/migration.js). Si scrive in `migrazione.tmp`, si RILEGGE tutto
  (impronte e conteggi), si scrive il manifest per ultimo e solo allora la
  cartella prende il nome `migrazione`. Contiene le chiavi API: 0700/0600.
*/
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE_NAME = /^[a-z]+-\d{3,}\.bin$/;
const MARGIN = 200 * 1024 * 1024;
const FRESH_MS = 5 * 60 * 1000;

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Conta i record di un file scorrendone le cornici, a memoria costante. */
async function countRecords(file) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    let position = 0;
    let count = 0;
    const take = async (length) => {
      if (length > size - position) throw new Error(`File incompleto: ${path.basename(file)}.`);
      const out = Buffer.alloc(length);
      for (let done = 0; done < length;) {
        const { bytesRead } = await handle.read(out, done, length - done, position + done);
        if (!bytesRead) throw new Error(`Lettura non riuscita: ${path.basename(file)}.`);
        done += bytesRead;
      }
      position += length;
      return out;
    };
    const u32 = async () => (await take(4)).readUInt32LE(0);
    while (position < size) {
      JSON.parse((await take(await u32())).toString('utf8'));
      for (let n = await u32(); n > 0; n -= 1) {
        const length = await u32();
        if (length > size - position) throw new Error(`File incompleto: ${path.basename(file)}.`);
        position += length;
      }
      count += 1;
    }
    return count;
  } finally {
    await handle.close();
  }
}

async function writeSynced(file, data) {
  const handle = await fs.promises.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function createExporter({ userData, appVersion, statfs = fs.promises.statfs, now = Date.now }) {
  const final = path.join(userData, 'migrazione');
  const temporary = `${final}.tmp`;
  const previous = `${final}.old`;
  let files = null; // nome → { handle, hash, size }
  let verifiedAt = 0;

  async function closeAll() {
    for (const file of files?.values() || []) await file.handle.close().catch(() => {});
    files = null;
  }

  async function abort() {
    await closeAll();
    await fs.promises.rm(temporary, { recursive: true, force: true });
    return { ok: true };
  }

  async function begin({ estimatedBytes = 0 } = {}) {
    verifiedAt = 0;
    await abort();
    await fs.promises.mkdir(userData, { recursive: true });
    const disk = await statfs(userData);
    const free = Number(disk.bavail) * Number(disk.bsize);
    const needed = Math.ceil((Number(estimatedBytes) || 0) * 1.5) + MARGIN;
    if (free < needed) {
      return {
        ok: false,
        error: `Spazio su disco insufficiente per copiare i documenti: servono circa ${Math.ceil(needed / 1e6)} MB, liberi ${Math.floor(free / 1e6)} MB.`,
      };
    }
    await fs.promises.mkdir(temporary, { mode: 0o700 });
    await fs.promises.chmod(temporary, 0o700);
    files = new Map();
    return { ok: true };
  }

  async function write({ file, chunk }) {
    if (!files) throw new Error('Copia non avviata.');
    if (!FILE_NAME.test(file) || !(chunk instanceof Uint8Array)) throw new Error('Dati di copia non validi.');
    let entry = files.get(file);
    if (!entry) {
      entry = { handle: await fs.promises.open(path.join(temporary, file), 'wx', 0o600), hash: crypto.createHash('sha256'), size: 0 };
      files.set(file, entry);
    }
    await entry.handle.writeFile(chunk);
    entry.hash.update(chunk);
    entry.size += chunk.length;
    return { ok: true };
  }

  async function finish({ stores, localStorage, dbVersion }) {
    if (!files) throw new Error('Copia non avviata.');
    const manifest = { schema: 1, appVersion, createdAt: new Date(now()).toISOString(), dbVersion, stores: {}, localStorage };
    let listed = 0;
    for (const [name, store] of Object.entries(stores)) {
      let count = 0;
      const out = [];
      for (const { name: fileName, size } of store.files) {
        const entry = files.get(fileName);
        if (!entry || entry.size !== size) throw new Error(`Copia incompleta: ${fileName}.`);
        await entry.handle.sync();
        const sha256 = entry.hash.digest('hex');
        const target = path.join(temporary, fileName);
        if ((await fs.promises.stat(target)).size !== size || (await hashFile(target)) !== sha256) {
          throw new Error(`Verifica non riuscita: ${fileName} sul disco è diverso da quanto scritto.`);
        }
        count += await countRecords(target);
        out.push({ name: fileName, size, sha256 });
        listed += 1;
      }
      if (count !== store.count) throw new Error(`Verifica non riuscita: in «${name}» ${count} elementi invece di ${store.count}.`);
      manifest.stores[name] = { count, files: out };
    }
    if (listed !== files.size) throw new Error('Copia incoerente: file non elencati.');
    await closeAll();
    await writeSynced(path.join(temporary, 'manifest.json'), JSON.stringify(manifest));
    // La copia precedente si toglie solo quando quella nuova è al suo posto.
    await fs.promises.rm(previous, { recursive: true, force: true });
    if (fs.existsSync(final)) await fs.promises.rename(final, previous);
    await fs.promises.rename(temporary, final);
    await fs.promises.rm(previous, { recursive: true, force: true }).catch(() => {});
    verifiedAt = now();
    return { ok: true };
  }

  /** Vale una volta sola, e solo per pochi minuti dalla verifica. */
  function consumeFresh() {
    const fresh = verifiedAt > 0 && now() - verifiedAt <= FRESH_MS;
    verifiedAt = 0;
    return fresh;
  }

  return { begin, write, finish, abort, consumeFresh, directory: final };
}

module.exports = { createExporter };
