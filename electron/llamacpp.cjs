/*
  Motore di lettura locale: llama.cpp (`llama-server`) con PaddleOCR-VL 1.8.

  Qui vive anche Neutrino 2 (vedi fermion.cjs): stesso posto in memoria e
  stessa coda dei modelli di llama.cpp.

  Per llama.cpp niente Python, niente Ollama: l'app scarica il binario precompilato di
  llama.cpp e i file GGUF ufficiali, avvia llama-server su 127.0.0.1 con la
  parte visiva (--mmproj) caricata esplicitamente, così le immagini arrivano
  sempre al modello. Le funzioni pure (scelta dell'asset, argomenti, URL) sono
  esportate per i test; il resto parla con Electron e il file system.
*/
const path = require('path');
const fs = require('fs');
const net = require('net');
const { spawn, execFile } = require('child_process');
const { createSlot, createSerialQueue } = require('./model-slot.cjs');
const fermion = require('./fermion.cjs');

const RELEASES_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=30';
const hfFileUrl = (repo, file) => `https://huggingface.co/${repo}/resolve/main/${file.split('/').map(encodeURIComponent).join('/')}`;
const hfTreeUrl = (repo) => `https://huggingface.co/api/models/${repo}/tree/main?recursive=true`;
const CATALOG = require('./llamacpp-catalog.json').models;
const MODEL_ID = 'paddleocr-vl-1.8';
/** Nomi locali dei file fissi: `saveAs` se c'è (es. .gguf_file → .gguf), altrimenti il nome nel repo. */
const fixedNames = (entry) => entry.files.map((f, i) => entry.saveAs?.[i] || f.split('/').pop());
/** Numero di build dal tag di llama.cpp («b12611» → 12611); NaN se non è nel formato. */
const buildNumber = (tag) => Number(/^b(\d+)$/.exec(String(tag || ''))?.[1]);
const needsNewerServer = (entry, tag) => Boolean(entry?.minBuild) && !(buildNumber(tag) >= entry.minBuild);
const catalogEntry = (id) => CATALOG.find((m) => m.id === id) || null;
const PREFERRED_PORT = 11500;

/** Piattaforme per cui esiste un pacchetto (altre, es. Windows CUDA, in arrivo). */
function platformSupport(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return { supported: true, pattern: arch === 'arm64' ? /bin-macos-arm64\.(tar\.gz|zip)$/ : /bin-macos-x64\.(tar\.gz|zip)$/ };
  }
  return { supported: false, pattern: null };
}

/** Da una singola release sceglie l'asset giusto (null se non c'è). */
function pickAssetFromRelease(release, pattern) {
  const asset = (release?.assets || []).find((a) => pattern.test(String(a?.name || '')));
  if (!asset?.browser_download_url) return null;
  return { tag: String(release.tag_name || ''), name: asset.name, url: asset.browser_download_url, size: asset.size || 0 };
}

/**
 * Dall'elenco delle release di llama.cpp (anche pre-release: i binari stanno
 * nei tag «bNNNN», mentre «latest» può non avere file) prende la più recente
 * che ha il pacchetto per questo computer. Accetta anche una sola release.
 */
function pickLlamaAsset(releases, platform = process.platform, arch = process.arch) {
  const { supported, pattern } = platformSupport(platform, arch);
  if (!supported) return null;
  const list = (Array.isArray(releases) ? releases : [releases]).filter((r) => r && !r.draft);
  const time = (r) => Date.parse(r.published_at || r.created_at || '') || 0;
  const sorted = [...list].sort((a, b) => time(b) - time(a));
  for (const r of sorted) {
    const found = pickAssetFromRelease(r, pattern);
    if (found) return found;
  }
  return null;
}

function llamaEndpoint(port) {
  return `http://127.0.0.1:${port}/v1/chat/completions`;
}

function serverArgs({ modelPath, mmprojPath, templatePath, port, ctx = 16384 }) {
  const args = ['-m', modelPath, '--host', '127.0.0.1', '--port', String(port), '-c', String(ctx), '-ngl', '99'];
  if (mmprojPath) args.push('--mmproj', mmprojPath);
  args.push('--jinja');
  if (templatePath) args.push('--chat-template-file', templatePath);
  return args;
}

const SPLIT_RE = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;

/** «nome-00001-of-00003.gguf» → {base, part, total}; null se il file è intero. */
function splitInfo(name) {
  const m = SPLIT_RE.exec(String(name || '').split('/').pop());
  return m ? { base: m[1], part: Number(m[2]), total: Number(m[3]) } : null;
}

/**
 * Dall'elenco dei file di un repository Hugging Face sceglie quelli del
 * modello con quella quantizzazione (tutte le parti, in ordine: la prima va a
 * -m) e, se serve, la parte visiva. Pura: si prova senza rete.
 * @param {Array<{path:string,type?:string,size?:number}>} tree
 */
function pickModelFiles(tree, { quant, mmproj = false }) {
  const files = (tree || []).filter((f) => (f.type || 'file') === 'file' && /\.gguf$/i.test(f.path));
  const depth = (p) => p.split('/').length;
  const q = String(quant || '').toLowerCase();
  const isProj = (f) => /mmproj/i.test(f.path);
  const cands = files
    .filter((f) => !isProj(f) && f.path.toLowerCase().includes(q))
    .sort((a, b) => depth(a.path) - depth(b.path) || a.path.localeCompare(b.path));
  if (!cands.length) return null;
  const first = cands[0];
  const info = splitInfo(first.path);
  let main = [first];
  if (info) {
    const dir = first.path.slice(0, first.path.length - first.path.split('/').pop().length);
    main = cands
      .filter((f) => {
        const i = splitInfo(f.path);
        return i && i.base === info.base && i.total === info.total && f.path.startsWith(dir);
      })
      .sort((a, b) => splitInfo(a.path).part - splitInfo(b.path).part);
    if (main.length !== info.total) return null; // parti mancanti
  }
  let proj = null;
  if (mmproj) {
    const projs = files.filter(isProj).sort((a, b) => {
      const score = (f) => (/f16|bf16/i.test(f.path) ? 0 : 1);
      return score(a) - score(b) || depth(a.path) - depth(b.path) || a.path.localeCompare(b.path);
    });
    proj = projs[0] || null;
    if (!proj) return null;
  }
  return { main, mmproj: proj };
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function pickPort(preferred = PREFERRED_PORT) {
  for (let p = preferred; p < preferred + 20; p++) if (p !== fermion.NEUTRINO_PORT && (await portFree(p))) return p;
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function register({ app, ipcMain, assertTrustedRenderer, getRoot = () => '' }) {
  const legacyRoot = () => path.join(app.getPath('userData'), 'llamacpp');
  // Cartella scelta dall'utente (setup locale) se c'è, altrimenti userData;
  // un'installazione già fatta in userData resta dov'è.
  const root = () => {
    const legacy = legacyRoot();
    if (fs.existsSync(legacy)) return legacy;
    const chosen = getRoot();
    return chosen ? path.join(chosen, 'llamacpp') : legacy;
  };
  const binRoot = () => path.join(root(), 'bin');
  const modelDir = (id) => path.join(root(), 'models', id);
  const versionFile = () => path.join(root(), 'version.json');
  const manifestFile = (id) => path.join(modelDir(id), 'manifest.json');

  const fermionDir = () => path.join(root(), 'fermion');
  const keyFile = () => path.join(app.getPath('userData'), 'neutrino-api-key');
  const settingsFile = () => path.join(app.getPath('userData'), 'neutrino.json');
  const neutrinoEntry = catalogEntry(fermion.NEUTRINO_ID);
  const installer = fermion.createInstaller({ getDir: fermionDir });
  let serverInstall = null;
  const downloads = new Map();

  const readJson = (f) => {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      return null;
    }
  };
  const readVersion = () => readJson(versionFile());

  function findServer(dir) {
    const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
    const walk = (d, depth) => {
      let entries = [];
      try {
        entries = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return null;
      }
      for (const e of entries) if (e.isFile() && e.name === exe) return path.join(d, e.name);
      if (depth > 0) {
        for (const e of entries) {
          if (e.isDirectory()) {
            const r = walk(path.join(d, e.name), depth - 1);
            if (r) return r;
          }
        }
      }
      return null;
    };
    return walk(dir, 4);
  }

  function serverPath() {
    const v = readVersion();
    return v?.tag ? findServer(path.join(binRoot(), v.tag)) : null;
  }

  const dirSize = (d) => {
    let total = 0;
    try {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        total += e.isDirectory() ? dirSize(p) : fs.lstatSync(p).size; // lstat: i collegamenti dell'ambiente Python non si contano due volte
      }
    } catch {}
    return total;
  };

  /** File del modello già risolti: dal manifest, o dal catalogo per i modelli a file fissi. */
  function installedFiles(entry) {
    const dir = modelDir(entry.id);
    let man = readJson(manifestFile(entry.id));
    if (!man && entry.files) {
      man = { main: fixedNames(entry), mmproj: entry.mmproj || null, template: entry.template || null, remote: entry.files };
    }
    if (!man) return null;
    const abs = (n) => (n ? path.join(dir, path.basename(n)) : null);
    const out = { main: abs(man.main[0]), parts: man.main.map(abs), mmproj: abs(man.mmproj), template: abs(man.template) };
    const all = [...out.parts, out.mmproj, out.template].filter(Boolean);
    return all.every((f) => fs.existsSync(f)) ? out : null;
  }

  async function download(url, dest, onPct) {
    const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'ScanConverter' } });
    if (!res.ok || !res.body) throw new Error(`Download non riuscito (HTTP ${res.status}).`);
    const total = Number(res.headers.get('content-length')) || 0;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const part = `${dest}.part`;
    const out = fs.createWriteStream(part);
    let got = 0;
    let last = -1;
    try {
      for await (const chunk of res.body) {
        got += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
        if (total) {
          const pct = Math.floor((got / total) * 100);
          if (pct !== last) {
            last = pct;
            onPct?.(pct);
          }
        }
      }
      await new Promise((resolve, reject) => {
        out.once('error', reject);
        out.end(resolve);
      });
    } catch (e) {
      out.destroy();
      fs.rmSync(part, { force: true });
      throw e;
    }
    fs.renameSync(part, dest);
  }

  const run = (cmd, args) =>
    new Promise((resolve, reject) =>
      execFile(cmd, args, (err, _o, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve())),
    );

  async function installServer(progress) {
    if (serverPath()) return;
    if (!serverInstall) {
      serverInstall = (async () => {
        progress({ stage: 'server', pct: 0, text: 'cerco l’ultima versione del motore…' });
        const res = await fetch(RELEASES_API, {
          headers: { 'User-Agent': 'ScanConverter', Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) throw new Error(`Impossibile leggere le versioni di llama.cpp (HTTP ${res.status}).`);
        const asset = pickLlamaAsset(await res.json());
        if (!asset) throw new Error('Non trovo un pacchetto llama.cpp per questo computer.');
        const dir = path.join(binRoot(), asset.tag);
        const zip = path.join(binRoot(), asset.name);
        await download(asset.url, zip, (pct) => progress({ stage: 'server', pct, text: `scarico il motore (${asset.tag}): ${pct}%` }));
        progress({ stage: 'server', pct: 100, text: 'installo il motore…' });
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        if (/\.zip$/i.test(asset.name)) await run('ditto', ['-x', '-k', zip, dir]);
        else await run('tar', ['-xzf', zip, '-C', dir]);
        fs.rmSync(zip, { force: true });
        const bin = findServer(dir);
        if (!bin) throw new Error('Il pacchetto scaricato non contiene llama-server.');
        fs.chmodSync(bin, 0o755);
        await run('xattr', ['-dr', 'com.apple.quarantine', dir]).catch(() => {});
        fs.mkdirSync(root(), { recursive: true });
        fs.writeFileSync(versionFile(), JSON.stringify({ tag: asset.tag, installedAt: Date.now(), checked: true }));
      })().finally(() => {
        serverInstall = null;
      });
    }
    return serverInstall;
  }

  /** Quali file scaricare per un modello (fissi dal catalogo, o dal repository). */
  async function resolveFiles(entry) {
    if (entry.files) {
      return { main: fixedNames(entry), remote: entry.files, mmproj: entry.mmproj || null, template: entry.template || null };
    }
    const res = await fetch(hfTreeUrl(entry.repo), {
      headers: { 'User-Agent': 'ScanConverter' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`Non trovo il modello «${entry.label}» su Hugging Face (${entry.repo}, HTTP ${res.status}).`);
    const picked = pickModelFiles(await res.json(), { quant: entry.quant, mmproj: Boolean(entry.mmproj) });
    if (!picked) throw new Error(`Nel repository ${entry.repo} non trovo i file ${entry.quant}${entry.mmproj ? ' (con parte visiva)' : ''}.`);
    return { main: picked.main.map((f) => f.path), mmproj: picked.mmproj?.path || null, template: null };
  }

  async function installModel(entry, progress) {
    if (installedFiles(entry)) return;
    const man = await resolveFiles(entry);
    const remote = man.remote || man.main;
    // [percorso nel repo, nome locale] per modello (tutte le parti), parte visiva e template.
    const jobs = [
      ...man.main.map((local, k) => [remote[k] || local, local]),
      ...(man.mmproj ? [[man.mmproj, man.mmproj]] : []),
      ...(man.template ? [[man.template, man.template]] : []),
    ];
    const names = jobs.map((j) => j[1]);
    let i = 0;
    for (const [repoPath, local] of jobs) {
      const name = local;
      const dest = path.join(modelDir(entry.id), path.basename(local));
      i++;
      if (fs.existsSync(dest)) continue;
      await download(hfFileUrl(entry.repo, repoPath), dest, (pct) =>
        progress({
          id: entry.id,
          stage: name === man.mmproj ? 'mmproj' : 'model',
          pct: Math.round(((i - 1 + pct / 100) / names.length) * 100),
          text: `scarico ${entry.label} (${i}/${names.length}): ${pct}%`,
        }),
      );
    }
    fs.mkdirSync(modelDir(entry.id), { recursive: true });
    fs.writeFileSync(manifestFile(entry.id), JSON.stringify({ main: man.main.map((n) => path.basename(n)), mmproj: man.mmproj ? path.basename(man.mmproj) : null, template: man.template || null }));
  }

  async function healthy(port) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
      return r.ok;
    } catch {
      return false;
    }
  }

  async function launchLlama(entry, progress, onSpawn) {
    const files = installedFiles(entry);
    if (!files) throw new Error('Modello non installato.');
    const bin = serverPath();
    if (!bin) throw new Error('Motore llama.cpp non installato.');
    const port = await pickPort();
    let lastErr = [];
    progress({ id: entry.id, stage: 'start', pct: 0, text: `avvio ${entry.label}…` });
    const proc = spawn(
      bin,
      serverArgs({ modelPath: files.main, mmprojPath: files.mmproj, templatePath: files.template, port, ctx: entry.ctx }),
      {
        cwd: path.dirname(bin),
        // Le librerie (.dylib) stanno accanto al binario: @rpath le trova, la variabile è una rete di sicurezza.
        env: { ...process.env, DYLD_LIBRARY_PATH: [path.dirname(bin), process.env.DYLD_LIBRARY_PATH].filter(Boolean).join(path.delimiter) },
        stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    proc.stderr.on('data', (c) => {
      lastErr.push(...c.toString().split('\n').filter(Boolean));
      lastErr = lastErr.slice(-12);
    });
    proc.on('error', (e) => lastErr.push(e.message));
    onSpawn(proc);
    const started = Date.now();
    const deadline = started + 120000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      if (proc.exitCode !== null || proc.signalCode || !proc.pid) break;
      if (await healthy(port)) {
        progress({ id: entry.id, stage: 'start', pct: 100, text: 'motore pronto' });
        return { port, endpoint: llamaEndpoint(port) };
      }
      progress({ id: entry.id, stage: 'start', pct: Math.min(95, Math.round(((Date.now() - started) / 120000) * 100)), text: 'carico il modello in memoria…' });
    }
    const tail = lastErr.slice(-4).join(' | ').slice(0, 400);
    throw new Error(
      proc.exitCode !== null || proc.signalCode || !proc.pid
        ? `Il motore llama.cpp si è fermato subito. ${tail}`
        : `Il motore llama.cpp non risponde dopo 2 minuti. ${tail}`,
    );
  }

  // «Tieni acceso per le altre app»: l'impostazione vive nel processo principale.
  let exposed = Boolean(readJson(settingsFile())?.exposed);
  const setExposed = (on) => {
    exposed = Boolean(on);
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify({ exposed }));
  };
  const neutrinoInstalled = () => fermion.fermionSupport().supported && fermion.isInstalled(fermionDir());

  const slot = createSlot({
    launch: (entry, progress, onSpawn) =>
      entry.runtime === 'fermion'
        ? fermion.launchNeutrino({ dir: fermionDir(), apiKey: fermion.loadApiKey(keyFile()), progress, onSpawn })
        : launchLlama(entry, progress, onSpawn),
    healthy: (info, entry) => (entry.runtime === 'fermion' ? fermion.neutrinoHealthy() : healthy(info.port)),
    resident: () => (exposed && neutrinoInstalled() ? neutrinoEntry : null),
    stopsWhenIdle: (id) => id === fermion.NEUTRINO_ID,
  });

  const progressTo = (event) => (p) => {
    if (!event.sender.isDestroyed()) event.sender.send('desktop:llamacpp:progress', p);
  };

  const prepare = async (entry, progress) => {
    if (entry.runtime === 'fermion') return installer.install(progress);
    // Alcuni modelli (Inkling) chiedono un llama.cpp recente: se quello
    // installato è più vecchio si riscarica l'ultima versione.
    // Se il tag installato non è «bNNNN» si riscarica una volta e poi lo si accetta.
    const v = readVersion();
    if (v?.tag && (needsNewerServer(entry, v.tag) && !(Number.isNaN(buildNumber(v.tag)) && v.checked))) {
      fs.rmSync(versionFile(), { force: true });
    }
    await installServer(progress);
    await installModel(entry, progress);
  };

  const unavailable = (entry) => {
    if (entry.retired) return `${entry.label} è stato sostituito da Neutrino 2.`;
    if (entry.runtime === 'fermion') return fermion.fermionSupport().error;
    return platformSupport().supported ? '' : 'Il motore llama.cpp non è ancora disponibile su questo sistema.';
  };
  const runningNow = () => {
    const s = slot.state();
    return s.ready ? { id: s.id, endpoint: s.info.endpoint } : null;
  };

  // I prestiti di una finestra chiusa o ricaricata si restituiscono da soli.
  const owners = new Map(); // id della finestra → numero di ricarica
  function watchOwner(sender) {
    if (owners.has(sender.id)) return;
    const { id } = sender;
    owners.set(id, 0);
    const drop = () => {
      owners.set(id, (owners.get(id) || 0) + 1);
      slot.releaseOwner(id);
    };
    sender.on('destroyed', drop);
    sender.on('render-process-gone', drop);
    sender.on('did-start-navigation', (_e, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) drop();
    });
  }

  ipcMain.handle('desktop:llamacpp:status', async (event) => {
    assertTrustedRenderer(event);
    const entry = catalogEntry(MODEL_ID);
    return {
      supported: platformSupport().supported,
      installed: { server: Boolean(serverPath()), model: Boolean(installedFiles(entry)) },
      running: Boolean(runningNow()),
      endpoint: runningNow()?.endpoint || null,
      version: readVersion()?.tag || null,
      sizes: { total: dirSize(root()), model: dirSize(modelDir(MODEL_ID)), server: dirSize(binRoot()), expected: entry.size },
    };
  });

  ipcMain.handle('desktop:llamacpp:catalog-status', async (event) => {
    assertTrustedRenderer(event);
    const models = {};
    for (const m of CATALOG) {
      models[m.id] =
        m.runtime === 'fermion'
          ? { installed: neutrinoInstalled(), size: dirSize(fermionDir()), downloading: installer.busy(), unsupported: fermion.fermionSupport().error }
          : { installed: Boolean(installedFiles(m)), size: dirSize(modelDir(m.id)), downloading: downloads.has(m.id) };
    }
    return {
      supported: platformSupport().supported,
      serverInstalled: Boolean(serverPath()),
      version: readVersion()?.tag || null,
      running: runningNow(),
      total: dirSize(root()),
      models,
    };
  });

  ipcMain.handle('desktop:llamacpp:download', async (event, request) => {
    assertTrustedRenderer(event);
    const entry = catalogEntry(String(request?.id || ''));
    if (!entry) return { ok: false, error: 'Modello sconosciuto.' };
    if (unavailable(entry)) return { ok: false, error: unavailable(entry) };
    if (!downloads.has(entry.id)) {
      downloads.set(entry.id, prepare(entry, progressTo(event)).finally(() => downloads.delete(entry.id)));
    }
    try {
      await downloads.get(entry.id);
      slot.poke();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  });

  ipcMain.handle('desktop:llamacpp:delete', async (event, request) => {
    assertTrustedRenderer(event);
    const entry = catalogEntry(String(request?.id || ''));
    if (!entry) return { ok: false, error: 'Modello sconosciuto.' };
    try {
      if (entry.runtime === 'fermion') {
        // Prima si annulla l'installazione e si toglie il manifesto, così niente lo riaccende.
        setExposed(false);
        await installer.cancel();
        fs.rmSync(fermion.fermionPaths(fermionDir()).manifest, { force: true });
      }
      await slot.stop(entry.id);
      const dir = entry.runtime === 'fermion' ? fermionDir() : modelDir(entry.id);
      const freed = dirSize(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      return { ok: true, freed };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  });

  ipcMain.handle('desktop:llamacpp:ensure', async (event, request) => {
    assertTrustedRenderer(event);
    const entry = catalogEntry(String(request?.id || request?.model || MODEL_ID));
    if (!entry) return { ok: false, error: 'Modello non supportato.' };
    if (unavailable(entry)) return { ok: false, error: unavailable(entry) };
    const { sender } = event;
    watchOwner(sender);
    const epoch = owners.get(sender.id);
    const progress = progressTo(event);
    // In coda: due fasi che chiedono modelli diversi si alternano, mai insieme.
    try {
      const r = await slot.ensure(entry, {
        progress,
        owner: sender.id,
        hold: Boolean(request?.lease),
        stale: () => sender.isDestroyed() || owners.get(sender.id) !== epoch,
        prepare: () => downloads.get(entry.id) || prepare(entry, progress),
      });
      return {
        ok: true,
        endpoint: r.endpoint,
        id: entry.id,
        apiName: entry.apiName || entry.id,
        lease: r.lease,
        ...(entry.runtime === 'fermion' ? { apiKey: fermion.loadApiKey(keyFile()) } : {}),
      };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  });

  ipcMain.handle('desktop:llamacpp:release', async (event, request) => {
    assertTrustedRenderer(event);
    slot.release(Number(request?.lease));
    return { ok: true };
  });

  const neutrinoStatus = () => {
    const s = slot.state();
    const installed = neutrinoInstalled();
    let state = 'spento';
    if (s.id === fermion.NEUTRINO_ID) state = s.ready ? 'acceso' : 'avvio';
    else if (exposed && installed && !s.gaveUp) state = s.id ? 'pausa' : 'avvio';
    return {
      supported: fermion.fermionSupport().supported,
      installed,
      exposed,
      state,
      error: s.error,
      address: fermion.NEUTRINO_BASE_URL,
      model: fermion.NEUTRINO_ID,
    };
  };

  ipcMain.handle('desktop:neutrino:status', async (event) => {
    assertTrustedRenderer(event);
    return neutrinoStatus();
  });

  ipcMain.handle('desktop:neutrino:key', async (event) => {
    assertTrustedRenderer(event);
    return fermion.loadApiKey(keyFile());
  });

  ipcMain.handle('desktop:neutrino:expose', async (event, request) => {
    assertTrustedRenderer(event);
    setExposed(request?.on);
    slot.poke();
    return neutrinoStatus();
  });

  ipcMain.handle('desktop:llamacpp:remove', async (event) => {
    assertTrustedRenderer(event);
    try {
      setExposed(false);
      await installer.cancel();
      await slot.stop();
      fs.rmSync(root(), { recursive: true, force: true });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  });

  // Chiusura: si aspetta che il server sia uscito davvero.
  let quitting = false;
  app.on('will-quit', (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    Promise.all([installer.cancel(), slot.shutdown()]).finally(() => app.quit());
  });
  process.on('exit', () => slot.killNow());

  slot.poke(); // se era «acceso per le altre app», riparte ora
}

module.exports = {
  register,
  pickLlamaAsset,
  platformSupport,
  llamaEndpoint,
  serverArgs,
  splitInfo,
  buildNumber,
  needsNewerServer,
  fixedNames,
  pickModelFiles,
  createSerialQueue,
  CATALOG,
  PREFERRED_PORT,
};
