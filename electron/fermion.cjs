/*
  Neutrino 2 (Fermion Research) con il suo motore accelerato per Apple Silicon.

  L'app installa tutto da sé, senza Terminale: `uv` (versione fissa, con
  impronta controllata), un Python gestito da uv, un ambiente virtuale con
  `fermion-research` e i pesi. Tutto sta in <llamacpp>/fermion/, così
  «Elimina» libera tutto in un colpo.

  Qui ci sono l'installazione e le funzioni pure; l'avvio condivide il posto
  unico dei modelli (llamacpp.cjs + model-slot.cjs).
*/
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const FERMION_VERSION = '0.3.40';
// Nessuna dipendenza pubblicata dopo questa data: stessa installazione per tutti.
const EXCLUDE_NEWER = '2026-12-27T00:00:00Z';
const PYTHON_VERSION = '3.12';
const UV = {
  version: '0.14.0',
  url: 'https://files.pythonhosted.org/packages/4f/b6/53273f03693939d28b735d44d37dadd578187efefab8f91e1b3fdfb5dbfe/uv-0.14.0-py3-none-macosx_11_0_arm64.whl',
  sha256: 'facb765f1064d5831935155ff350e181a691aeb57671edac3df03e4fc19c43ee',
};
// Nomi e impronte come in fermion/_neutrino2/profiles.py e models.
const WEIGHTS = [
  {
    file: 'neutrino-2-mac.weights',
    repo: 'FermionResearch/Neutrino-2',
    size: 4841920896,
    sha256: '08112f22b4d24b6e71f2ea0b5f7dc01f086deab90045c36d524f78ea3a92e1e2',
  },
  {
    file: 'neutrino-2-draft-mac-v4.weights',
    repo: 'FermionResearch/Neutrino-2-Draft',
    size: 137539456,
    sha256: '3e9c7f4fd60bd39d76e811ddfdb32371c8b693ee0a0947aad8f2c3b00f40ac69',
  },
];
const NEUTRINO_ID = 'neutrino-2';
/** Porta fissa: le altre app devono poterci contare. */
const NEUTRINO_PORT = 11510;
const NEUTRINO_BASE_URL = `http://127.0.0.1:${NEUTRINO_PORT}/v1`;
const KEY_ENV = 'SCANCONVERTER_FERMION_KEY';
// La chiave passa per l'ambiente e si aggiunge agli argomenti dentro Python:
// così non compare nell'elenco dei processi.
const SHIM = [
  'import os, sys',
  `sys.argv = ["fermion", *sys.argv[1:], "--api-key", os.environ.pop("${KEY_ENV}")]`,
  'from fermion.cli import main',
  'main()',
].join('\n');

/** Neutrino gira solo su Mac con chip Apple e macOS 15 o successivo (Darwin 24). */
function fermionSupport(platform = process.platform, arch = process.arch, release = os.release()) {
  if (platform !== 'darwin' || arch !== 'arm64') {
    return { supported: false, error: 'Neutrino 2 gira solo sui Mac con chip Apple.' };
  }
  if (!(Number.parseInt(release, 10) >= 24)) {
    return { supported: false, error: 'Neutrino 2 richiede macOS 15 o successivo (consigliato macOS 26).' };
  }
  return { supported: true, error: '' };
}

/** Argomenti di `fermion` (senza la chiave): ogni opzione è un elemento a sé. */
function serveArgs({ port = NEUTRINO_PORT, ctx = '32k', ceiling = 8192 } = {}) {
  return [
    'serve', NEUTRINO_ID,
    '--host', '127.0.0.1',
    '--port', String(port),
    '--ctx', ctx,
    '--max-new-ceiling', String(ceiling),
    '--served-model-name', NEUTRINO_ID,
  ];
}

function fermionPaths(dir) {
  const home = path.join(dir, 'home');
  return {
    dir,
    uv: path.join(dir, 'uv', `uv-${UV.version}`),
    venv: path.join(dir, 'venv'),
    python: path.join(dir, 'venv', 'bin', 'python'),
    home,
    models: path.join(home, 'models'),
    uvCache: path.join(dir, 'uv-cache'),
    manifest: path.join(dir, 'manifest.json'),
    pid: path.join(dir, 'server.pid'),
  };
}

/** Ambiente isolato: niente scritto fuori dalla cartella, niente ereditato dalle installazioni dell'utente. */
function fermionEnv(dir, base = process.env) {
  const p = fermionPaths(dir);
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (!/^(UV_|PIP_|PYTHON|FERMION_|COLLIDER_|HF_|HUGGING|VIRTUAL_ENV|CONDA|N2_|TRANSFORMERS_)/.test(k)) env[k] = v;
  }
  return {
    ...env,
    UV_CACHE_DIR: p.uvCache,
    UV_PYTHON_INSTALL_DIR: path.join(dir, 'python'),
    UV_PYTHON_BIN_DIR: path.join(dir, 'python-bin'),
    UV_PYTHON_INSTALL_BIN: '0',
    UV_TOOL_DIR: path.join(dir, 'tools'),
    UV_PYTHON_PREFERENCE: 'only-managed',
    UV_NO_CONFIG: '1',
    FERMION_HOME: p.home,
    FERMION_MODEL_DIR: p.models,
    FERMION_CACHE_DIR: path.join(dir, 'cache'),
    HF_HOME: path.join(dir, 'hf'),
    HF_HUB_DISABLE_TELEMETRY: '1',
    FERMION_NO_UPDATE_CHECK: '1',
    FERMION_NO_REQUEST_LOG: '1',
    // Testi clinici: niente copie dei prompt o delle conversazioni su disco.
    COLLIDER_NO_PREFIX_CACHE: '1',
    FERMION_CONV_SPILL_GB: '0',
  };
}

const sizeOf = (f) => {
  try {
    return fs.statSync(f).size;
  } catch {
    return -1;
  }
};
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

/** Installato solo se il manifesto (scritto per ultimo) c'è e i file pure. */
function isInstalled(dir, weights = WEIGHTS) {
  const p = fermionPaths(dir);
  return (
    readJson(p.manifest)?.version === FERMION_VERSION &&
    fs.existsSync(p.python) &&
    weights.every((w) => sizeOf(path.join(p.models, w.file)) === w.size)
  );
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Scarica riprendendo da dove si era fermato, e controlla l'impronta prima di dare il nome definitivo. */
async function downloadVerified(url, dest, { sha256, size = 0, signal, onBytes = () => {}, fetchImpl = fetch } = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  let have = Math.max(0, sizeOf(part));
  if (!(size && have >= size)) {
    const res = await fetchImpl(url, {
      redirect: 'follow',
      signal,
      headers: { 'User-Agent': 'ScanConverter', ...(have ? { Range: `bytes=${have}-` } : {}) },
    });
    if (!res.ok || !res.body) {
      if (res.status === 416) fs.rmSync(part, { force: true });
      throw new Error(`Download non riuscito (HTTP ${res.status}). Riprova: riparte da dove si è fermato.`);
    }
    if (res.status !== 206) have = 0;
    const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
    let failed = null;
    out.on('error', (e) => {
      failed = e;
    });
    try {
      for await (const chunk of res.body) {
        if (failed) throw failed;
        have += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r).once('error', r));
        onBytes(have);
      }
    } finally {
      // Il pezzo scaricato resta: serve per riprendere.
      await new Promise((r) => out.end(r));
    }
    if (failed) throw failed;
    if (size && have < size) throw new Error('Download interrotto. Riprova: riparte da dove si è fermato.');
  }
  onBytes(have);
  if ((await sha256File(part)) !== sha256) {
    fs.rmSync(part, { force: true });
    throw new Error(`Il file scaricato è danneggiato (impronta diversa): ${path.basename(dest)}. Riprova.`);
  }
  fs.renameSync(part, dest);
}

const runCommand = (cmd, args, { env, signal, cwd } = {}) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { env, signal, cwd, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error(String(stderr || err.message).trim().slice(-600))) : resolve(stdout),
    ),
  );

const gb = (b) => `${(b / 1e9).toFixed(1).replace('.', ',')} GB`;

/**
 * Installazione (una sola alla volta, riprendibile). Le dipendenze esterne si
 * possono sostituire per i test.
 */
function createInstaller({
  getDir,
  download = downloadVerified,
  run = runCommand,
  support = fermionSupport,
  weights = WEIGHTS,
  freeBytes = (d) => {
    const s = fs.statfsSync(d);
    return s.bavail * s.bsize;
  },
}) {
  let inflight = null;
  let abort = null;

  async function steps(dir, progress, signal) {
    const p = fermionPaths(dir);
    const env = fermionEnv(dir);
    const step = (text, pct) => {
      signal.throwIfAborted();
      progress({ id: NEUTRINO_ID, stage: 'runtime', pct, text });
    };
    fs.mkdirSync(p.models, { recursive: true });
    fs.rmSync(p.manifest, { force: true });
    const missing = weights.filter((w) => sizeOf(path.join(p.models, w.file)) !== w.size);
    const needed = missing.reduce((n, w) => n + w.size - Math.max(0, sizeOf(path.join(p.models, `${w.file}.part`))), 1e9);
    const free = freeBytes(dir);
    if (free < needed) throw new Error(`Spazio insufficiente: servono circa ${gb(needed)}, liberi ${gb(free)}.`);

    if (!fs.existsSync(p.uv)) {
      step('scarico l’installatore (uv)…');
      const whl = path.join(dir, 'uv', 'uv.whl');
      await download(UV.url, whl, { sha256: UV.sha256, signal });
      const unpacked = path.join(dir, 'uv', 'unpacked');
      fs.rmSync(unpacked, { recursive: true, force: true });
      await run('ditto', ['-x', '-k', whl, unpacked], { signal });
      fs.chmodSync(path.join(unpacked, `uv-${UV.version}.data`, 'scripts', 'uv'), 0o755);
      fs.renameSync(path.join(unpacked, `uv-${UV.version}.data`, 'scripts', 'uv'), p.uv);
      fs.rmSync(unpacked, { recursive: true, force: true });
      fs.rmSync(whl, { force: true });
      await run('xattr', ['-dr', 'com.apple.quarantine', p.uv]).catch(() => {});
    }

    const opts = { env, signal, cwd: dir };
    step('installo Python…');
    await run(p.uv, ['python', 'install', PYTHON_VERSION], opts);
    fs.rmSync(p.venv, { recursive: true, force: true });
    await run(p.uv, ['venv', '--python', PYTHON_VERSION, p.venv], opts);
    step('installo il motore di Neutrino…');
    await run(
      p.uv,
      ['pip', 'install', '--python', p.python, '--only-binary', ':all:', '--exclude-newer', EXCLUDE_NEWER, `fermion-research==${FERMION_VERSION}`],
      opts,
    );
    await run(p.python, ['-I', '-c', 'import fermion.cli'], opts);
    fs.rmSync(p.uvCache, { recursive: true, force: true });

    const total = weights.reduce((n, w) => n + w.size, 0);
    let done = weights.filter((w) => !missing.includes(w)).reduce((n, w) => n + w.size, 0);
    for (const w of missing) {
      signal.throwIfAborted();
      let last = -1;
      await download(`https://huggingface.co/${w.repo}/resolve/main/${w.file}`, path.join(p.models, w.file), {
        sha256: w.sha256,
        size: w.size,
        signal,
        onBytes: (got) => {
          const pct = Math.floor(((done + got) / total) * 100);
          if (pct === last) return;
          last = pct;
          progress({ id: NEUTRINO_ID, stage: 'model', pct: Math.min(99, pct), text: `scarico Neutrino 2: ${pct}% (${gb(done + got)} di ${gb(total)})` });
        },
      });
      done += w.size;
    }

    signal.throwIfAborted();
    fs.writeFileSync(`${p.manifest}.tmp`, JSON.stringify({ version: FERMION_VERSION, installedAt: Date.now() }));
    fs.renameSync(`${p.manifest}.tmp`, p.manifest);
    progress({ id: NEUTRINO_ID, stage: 'done', pct: 100, text: 'Neutrino 2 installato.' });
  }

  return {
    busy: () => Boolean(inflight),
    install(progress = () => {}) {
      if (inflight) return inflight;
      const dir = getDir();
      if (isInstalled(dir, weights)) return Promise.resolve();
      const s = support();
      if (!s.supported) return Promise.reject(new Error(s.error));
      abort = new AbortController();
      const { signal } = abort;
      inflight = steps(dir, progress, signal)
        .catch((e) => {
          throw signal.aborted ? new Error('Installazione annullata.') : e;
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },
    async cancel() {
      abort?.abort();
      await inflight?.catch(() => {});
    },
  };
}

/** Chiave casuale, generata una volta e tenuta leggibile solo dall'utente. */
function loadApiKey(file) {
  try {
    const key = fs.readFileSync(file, 'utf8').trim();
    if (/^sc-[\w-]{24,}$/.test(key)) return key;
  } catch {}
  const key = `sc-${crypto.randomBytes(24).toString('base64url')}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, key, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return key;
}

/** Occupata se qualcuno risponde o se non si riesce ad ascoltare (su macOS servono entrambe le prove). */
function portInUse(port) {
  const connects = new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
  return connects.then(
    (yes) =>
      yes ||
      new Promise((resolve) => {
        const srv = net.createServer();
        srv.once('error', () => resolve(true));
        srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(false)));
      }),
  );
}

/** Se l'app è stata chiusa male, il nostro server può essere rimasto acceso: lo si riconosce dal percorso e si spegne. */
async function killOrphan(dir) {
  const p = fermionPaths(dir);
  const pid = Number(readJson(p.pid));
  if (!pid) return;
  const command = await runCommand('ps', ['-ww', '-p', String(pid), '-o', 'command=']).catch(() => '');
  if (String(command).includes(p.python)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  fs.rmSync(p.pid, { force: true });
}

/** Avvia il server e aspetta /health. `onSpawn` consegna subito il processo a chi lo deve poter fermare. */
async function launchNeutrino({ dir, apiKey, progress = () => {}, onSpawn, timeoutMs = 240_000 }) {
  if (!isInstalled(dir)) throw new Error('Neutrino 2 non è installato.');
  await killOrphan(dir);
  if (await portInUse(NEUTRINO_PORT)) {
    throw new Error(
      `La porta ${NEUTRINO_PORT}, riservata a Neutrino 2, è occupata da un altro programma. Chiudilo e riprova.`,
    );
  }
  const p = fermionPaths(dir);
  progress({ id: NEUTRINO_ID, stage: 'start', pct: 0, text: 'avvio Neutrino 2…' });
  const proc = spawn(p.python, ['-I', '-c', SHIM, ...serveArgs()], {
    cwd: dir,
    env: { ...fermionEnv(dir), [KEY_ENV]: apiKey },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let tail = [];
  proc.stderr.on('data', (c) => {
    tail = [...tail, ...c.toString().split('\n').filter(Boolean)].slice(-12);
  });
  proc.on('error', (e) => tail.push(e.message));
  onSpawn(proc);
  if (proc.pid) fs.writeFileSync(p.pid, String(proc.pid));
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 1000));
    if (!proc.pid || proc.exitCode !== null || proc.signalCode) {
      throw new Error(`Neutrino 2 si è fermato subito. ${tail.slice(-4).join(' | ').slice(0, 400)}`);
    }
    if (await neutrinoHealthy()) {
      progress({ id: NEUTRINO_ID, stage: 'start', pct: 100, text: 'motore pronto' });
      return { port: NEUTRINO_PORT, endpoint: `${NEUTRINO_BASE_URL}/chat/completions` };
    }
    progress({ id: NEUTRINO_ID, stage: 'start', pct: Math.min(95, Math.round(((Date.now() - started) / 60_000) * 100)), text: 'carico Neutrino 2 in memoria…' });
  }
  throw new Error(`Neutrino 2 non risponde. ${tail.slice(-4).join(' | ').slice(0, 400)}`);
}

async function neutrinoHealthy() {
  try {
    const r = await fetch(`http://127.0.0.1:${NEUTRINO_PORT}/health`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

module.exports = {
  FERMION_VERSION,
  UV,
  WEIGHTS,
  NEUTRINO_ID,
  NEUTRINO_PORT,
  NEUTRINO_BASE_URL,
  SHIM,
  fermionSupport,
  serveArgs,
  fermionPaths,
  fermionEnv,
  isInstalled,
  downloadVerified,
  createInstaller,
  loadApiKey,
  portInUse,
  launchNeutrino,
  neutrinoHealthy,
};
