/*
  Motore di lettura locale: llama.cpp (`llama-server`) con PaddleOCR-VL 1.8.

  Niente Python, niente Ollama: l'app scarica il binario precompilato di
  llama.cpp e i file GGUF ufficiali, avvia llama-server su 127.0.0.1 con la
  parte visiva (--mmproj) caricata esplicitamente, così le immagini arrivano
  sempre al modello. Le funzioni pure (scelta dell'asset, argomenti, URL) sono
  esportate per i test; il resto parla con Electron e il file system.
*/
const path = require('path');
const fs = require('fs');
const net = require('net');
const { spawn, execFile } = require('child_process');

const RELEASES_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases/latest';
const HF_BASE = 'https://huggingface.co/PaddlePaddle/PaddleOCR-VL-1.8-GGUF/resolve/main/';
const MODEL_ID = 'paddleocr-vl-1.8';
const MODEL_FILES = [
  { stage: 'model', name: 'PaddleOCR-VL-1.8-GGUF.gguf', label: 'modello di lettura', size: 936e6 },
  { stage: 'mmproj', name: 'PaddleOCR-VL-1.8-GGUF-mmproj.gguf', label: 'parte visiva', size: 882e6 },
  { stage: 'model', name: 'chat_template.jinja', label: 'modello di dialogo', size: 1e4, small: true },
];
const PREFERRED_PORT = 11500;

/** Piattaforme per cui esiste un pacchetto (altre, es. Windows CUDA, in arrivo). */
function platformSupport(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return { supported: true, pattern: arch === 'arm64' ? /bin-macos-arm64\.zip$/ : /bin-macos-x64\.zip$/ };
  }
  return { supported: false, pattern: null };
}

/** Dall'elenco della release di llama.cpp sceglie l'asset giusto. */
function pickLlamaAsset(release, platform = process.platform, arch = process.arch) {
  const { supported, pattern } = platformSupport(platform, arch);
  if (!supported) return null;
  const asset = (release?.assets || []).find((a) => pattern.test(String(a?.name || '')));
  if (!asset?.browser_download_url) return null;
  return { tag: String(release.tag_name || ''), name: asset.name, url: asset.browser_download_url, size: asset.size || 0 };
}

function llamaEndpoint(port) {
  return `http://127.0.0.1:${port}/v1/chat/completions`;
}

function serverArgs({ modelPath, mmprojPath, templatePath, port }) {
  const args = ['-m', modelPath, '--mmproj', mmprojPath, '--host', '127.0.0.1', '--port', String(port), '-c', '16384', '-ngl', '99'];
  if (templatePath) args.push('--jinja', '--chat-template-file', templatePath);
  return args;
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function pickPort(preferred = PREFERRED_PORT) {
  for (let p = preferred; p < preferred + 20; p++) if (await portFree(p)) return p;
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function register({ app, ipcMain, assertTrustedRenderer }) {
  const root = () => path.join(app.getPath('userData'), 'llamacpp');
  const binRoot = () => path.join(root(), 'bin');
  const modelDir = () => path.join(root(), 'models', MODEL_ID);
  const versionFile = () => path.join(root(), 'version.json');

  let child = null;
  let running = null; // { port, model, endpoint }
  let lastErr = [];
  let busy = null;

  const readVersion = () => {
    try {
      return JSON.parse(fs.readFileSync(versionFile(), 'utf8'));
    } catch {
      return null;
    }
  };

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

  const modelPaths = () => MODEL_FILES.map((f) => ({ ...f, file: path.join(modelDir(), f.name) }));
  const modelInstalled = () => modelPaths().every((f) => fs.existsSync(f.file));

  function sizes() {
    const dirSize = (d) => {
      let total = 0;
      try {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          total += e.isDirectory() ? dirSize(p) : fs.statSync(p).size;
        }
      } catch {}
      return total;
    };
    return { total: dirSize(root()), model: dirSize(modelDir()), server: dirSize(binRoot()) };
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
    await run('ditto', ['-x', '-k', zip, dir]);
    fs.rmSync(zip, { force: true });
    const bin = findServer(dir);
    if (!bin) throw new Error('Il pacchetto scaricato non contiene llama-server.');
    fs.chmodSync(bin, 0o755);
    await run('xattr', ['-dr', 'com.apple.quarantine', dir]).catch(() => {});
    fs.mkdirSync(root(), { recursive: true });
    fs.writeFileSync(versionFile(), JSON.stringify({ tag: asset.tag, installedAt: Date.now() }));
  }

  async function installModel(progress) {
    for (const f of modelPaths()) {
      if (fs.existsSync(f.file)) continue;
      await download(HF_BASE + f.name, f.file, (pct) =>
        progress({ stage: f.stage, pct, text: `scarico ${f.label}: ${pct}%` }),
      );
    }
  }

  async function healthy(port) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
      return r.ok;
    } catch {
      return false;
    }
  }

  function stop() {
    if (child && child.exitCode === null) child.kill();
    child = null;
    running = null;
  }

  async function startServer(progress) {
    if (running && child && child.exitCode === null && (await healthy(running.port))) return running;
    stop();
    const bin = serverPath();
    if (!bin) throw new Error('Motore llama.cpp non installato.');
    const [model, mmproj, template] = modelPaths().map((f) => f.file);
    const port = await pickPort();
    lastErr = [];
    progress({ stage: 'start', pct: 0, text: 'avvio il motore di lettura…' });
    const proc = spawn(bin, serverArgs({ modelPath: model, mmprojPath: mmproj, templatePath: template, port }), {
      cwd: path.dirname(bin),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    child = proc;
    proc.stderr.on('data', (c) => {
      lastErr.push(...c.toString().split('\n').filter(Boolean));
      lastErr = lastErr.slice(-12);
    });
    proc.on('exit', () => {
      if (child === proc) {
        child = null;
        running = null;
      }
    });
    proc.on('error', (e) => lastErr.push(e.message));
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      if (proc.exitCode !== null) break;
      if (await healthy(port)) {
        running = { port, model: MODEL_ID, endpoint: llamaEndpoint(port) };
        progress({ stage: 'start', pct: 100, text: 'motore pronto' });
        return running;
      }
      progress({ stage: 'start', pct: Math.min(95, Math.round(((Date.now() - (deadline - 120000)) / 120000) * 100)), text: 'carico il modello in memoria…' });
    }
    const tail = lastErr.slice(-4).join(' | ').slice(0, 400);
    stop();
    throw new Error(
      proc.exitCode !== null
        ? `Il motore llama.cpp si è fermato subito. ${tail}`
        : `Il motore llama.cpp non risponde dopo 2 minuti. ${tail}`,
    );
  }

  ipcMain.handle('desktop:llamacpp:status', async (event) => {
    assertTrustedRenderer(event);
    const { supported } = platformSupport();
    return {
      supported,
      installed: { server: Boolean(serverPath()), model: modelInstalled() },
      running: Boolean(running && child && child.exitCode === null),
      endpoint: running?.endpoint || null,
      version: readVersion()?.tag || null,
      sizes: { ...sizes(), expected: MODEL_FILES.reduce((s, f) => s + f.size, 0) },
    };
  });

  ipcMain.handle('desktop:llamacpp:ensure', async (event, request) => {
    assertTrustedRenderer(event);
    if (!platformSupport().supported) {
      return { ok: false, error: 'Il motore llama.cpp non è ancora disponibile su questo sistema.' };
    }
    if ((request?.model || MODEL_ID) !== MODEL_ID) return { ok: false, error: 'Modello non supportato.' };
    const progress = (p) => {
      if (!event.sender.isDestroyed()) event.sender.send('desktop:llamacpp:progress', p);
    };
    // Una sola preparazione alla volta: le pagine in parallelo aspettano la stessa.
    if (!busy) {
      busy = (async () => {
        await installServer(progress);
        await installModel(progress);
        return startServer(progress);
      })().finally(() => {
        busy = null;
      });
    }
    try {
      const r = await busy;
      return { ok: true, endpoint: r.endpoint };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  });

  ipcMain.handle('desktop:llamacpp:remove', async (event) => {
    assertTrustedRenderer(event);
    stop();
    try {
      fs.rmSync(root(), { recursive: true, force: true });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  });

  app.on('before-quit', stop);
  app.on('will-quit', stop);
}

module.exports = { register, pickLlamaAsset, platformSupport, llamaEndpoint, serverArgs, MODEL_FILES, PREFERRED_PORT };
