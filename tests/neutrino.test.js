import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { llamacppIdFor, llamacppByRole, resolveLocalTarget } from '../src/lib/llamacpp.js';
import { engineChat } from '../src/lib/engines.js';

const require = createRequire(import.meta.url);
const fermion = require('../electron/fermion.cjs');
const { createSlot, stopProcess } = require('../electron/model-slot.cjs');

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sc-fermion-'));
const INKLING = 'hf.co/unsloth/Inkling-2-Mini-GGUF:UD-Q2_K_XL';

test('supporto: solo Mac Apple con macOS 15+', () => {
  assert.equal(fermion.fermionSupport('darwin', 'arm64', '24.0.0').supported, true);
  assert.equal(fermion.fermionSupport('darwin', 'arm64', '25.1.0').supported, true);
  assert.match(fermion.fermionSupport('darwin', 'arm64', '23.6.0').error, /macOS 15/);
  assert.match(fermion.fermionSupport('darwin', 'x64', '24.0.0').error, /chip Apple/);
  assert.equal(fermion.fermionSupport('win32', 'x64', '10.0').supported, false);
});

test('argomenti del server: opzioni separate, solo 127.0.0.1, chiave fuori dagli argomenti', () => {
  const a = fermion.serveArgs();
  assert.deepEqual(a.slice(0, 2), ['serve', 'neutrino-2']);
  for (const [flag, value] of [['--host', '127.0.0.1'], ['--port', '11510'], ['--ctx', '32k'], ['--max-new-ceiling', '8192']]) {
    assert.equal(a[a.indexOf(flag) + 1], value);
  }
  assert.ok(!a.includes('--api-key') && a.every((x) => !x.includes('=')));
  assert.match(fermion.SHIM, /--api-key.*os\.environ\.pop/);
  const env = fermion.fermionEnv('/x', { HF_TOKEN: 't', PYTHONPATH: 'p', PATH: '/bin' });
  assert.equal(env.HF_TOKEN, undefined);
  assert.equal(env.PYTHONPATH, undefined);
  assert.equal(env.PATH, '/bin');
  assert.equal(env.FERMION_HOME, path.join('/x', 'home'));
  assert.equal(env.COLLIDER_NO_PREFIX_CACHE, '1');
});

test('chiave: generata una volta, file leggibile solo dall’utente', () => {
  const file = path.join(tmp(), 'key');
  const key = fermion.loadApiKey(file);
  assert.match(key, /^sc-[\w-]{32}$/);
  assert.equal(fermion.loadApiKey(file), key);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('installazione interrotta: non risulta installata e riprende', async () => {
  const dir = tmp();
  const weights = [{ file: 'w.weights', repo: 'r', size: 3, sha256: 'x' }];
  const p = fermion.fermionPaths(dir);
  const calls = [];
  let failPip = true;
  const touch = (f, data = '') => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, data);
  };
  const installer = fermion.createInstaller({
    getDir: () => dir,
    weights,
    support: () => ({ supported: true }),
    freeBytes: () => 1e12,
    download: async (url, dest) => {
      calls.push(path.basename(dest));
      touch(dest, 'abc');
    },
    run: async (cmd, args) => {
      if (cmd === 'ditto') touch(path.join(args[3], `uv-${fermion.UV.version}.data`, 'scripts', 'uv'));
      if (args[0] === 'venv') touch(p.python);
      if (args[0] === 'pip' && failPip) throw new Error('rete caduta');
    },
  });
  await assert.rejects(installer.install(), /rete caduta/);
  assert.equal(fermion.isInstalled(dir, weights), false);
  failPip = false;
  await installer.install();
  assert.equal(fermion.isInstalled(dir, weights), true);
  assert.deepEqual(calls, ['uv.whl', 'w.weights'], 'uv non si riscarica');
});

test('download: riprende dal pezzo già scaricato e controlla l’impronta', async () => {
  const dest = path.join(tmp(), 'f');
  const sha256 = crypto.createHash('sha256').update('abcdef').digest('hex');
  fs.writeFileSync(`${dest}.part`, 'abc');
  let range;
  const fetchImpl = async (_url, o) => {
    range = o.headers.Range;
    return { ok: true, status: 206, body: [Buffer.from('def')] };
  };
  await fermion.downloadVerified('u', dest, { sha256, size: 6, fetchImpl });
  assert.equal(range, 'bytes=3-');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'abcdef');
  const bad = path.join(tmp(), 'g');
  await assert.rejects(fermion.downloadVerified('u', bad, { sha256, fetchImpl }), /impronta/);
  assert.ok(!fs.existsSync(bad) && !fs.existsSync(`${bad}.part`));
});

// --- Posto unico, con un processo finto ---
let pid = 100;
function fakeProc({ stubborn = false } = {}) {
  const proc = new EventEmitter();
  Object.assign(proc, { pid: pid++, exitCode: null, signalCode: null, signals: [] });
  proc.kill = (signal) => {
    proc.signals.push(signal);
    if (stubborn && signal !== 'SIGKILL') return;
    setTimeout(() => {
      proc.signalCode = signal;
      proc.emit('exit');
    }, 5);
  };
  return proc;
}

function harness(extra = {}) {
  const log = [];
  const procs = [];
  const live = () => procs.filter((x) => x.exitCode === null && !x.signalCode).length;
  const slot = createSlot({
    launch: async (entry, _progress, onSpawn) => {
      assert.equal(live(), 0, 'mai due modelli insieme');
      const proc = fakeProc();
      procs.push(proc);
      onSpawn(proc);
      log.push(entry.id);
      return { endpoint: entry.id };
    },
    healthy: async () => true,
    graceMs: 20,
    ...extra,
  });
  return { slot, log, procs, live };
}

test('chi non esce con SIGTERM riceve SIGKILL', async () => {
  const proc = fakeProc({ stubborn: true });
  await stopProcess(proc, 10);
  assert.deepEqual(proc.signals, ['SIGTERM', 'SIGKILL']);
});

test('il modello in prestito non si spegne; il cambio aspetta la restituzione', async () => {
  const { slot, log, live } = harness();
  const a = await slot.ensure({ id: 'a' }, { hold: true, owner: 1 });
  let switched = false;
  const b = slot.ensure({ id: 'b' }, { hold: true, owner: 1 }).then((r) => {
    switched = true;
    return r;
  });
  await tick(30);
  assert.equal(switched, false);
  assert.deepEqual(log, ['a']);
  slot.release(a.lease);
  await b;
  assert.deepEqual(log, ['a', 'b']);
  assert.equal(live(), 1);
  // finestra sparita: i suoi prestiti si restituiscono
  slot.releaseOwner(1);
  assert.equal(slot.state().leases, 0);
  await slot.shutdown();
  assert.equal(live(), 0);
});

test('inattività: spento solo senza prestiti', async () => {
  const { slot, live } = harness({ stopsWhenIdle: () => true, idleStopMs: 30 });
  const r = await slot.ensure({ id: 'neutrino-2' }, { hold: true });
  await tick(70);
  assert.equal(live(), 1);
  slot.release(r.lease);
  await tick(90);
  assert.equal(live(), 0);
  await slot.shutdown();
});

test('residente: in pausa mentre lavora un altro, poi torna; riparte se cade', async () => {
  const keep = { id: 'neutrino-2' };
  let exposed = true;
  const { slot, log, procs } = harness({ resident: () => (exposed ? keep : null), resumeMs: 40, retryMs: 10 });
  slot.poke();
  await tick(30);
  assert.deepEqual(log, ['neutrino-2']);
  const ocr = await slot.ensure({ id: 'ocr' }, { hold: true });
  await tick(80);
  assert.equal(slot.state().id, 'ocr');
  slot.release(ocr.lease);
  await tick(15);
  assert.equal(slot.state().id, 'ocr', 'non prima del tempo');
  await tick(90);
  assert.equal(slot.state().id, 'neutrino-2');
  procs.at(-1).exitCode = 75;
  procs.at(-1).emit('exit');
  await tick(60);
  assert.equal(log.length, 4);
  exposed = false;
  await slot.shutdown();
});

// --- Interfaccia ---
test('Inkling ritirato: sul Mac porta a Neutrino, altrimenti a Gemma', () => {
  const ok = { platform: 'darwin', arch: 'arm64', systemVersion: '26.1' };
  for (const name of [INKLING, 'inkling-2-mini-q2', 'inkling-2-mini-iq3', 'hf.co/unsloth/Inkling-2-Mini-GGUF:UD-IQ3_XXS']) {
    assert.equal(llamacppIdFor(name, ok), 'neutrino-2');
    assert.equal(llamacppIdFor(name, { ...ok, arch: 'x64' }), 'gemma4-e4b');
    assert.equal(llamacppIdFor(name, { ...ok, systemVersion: '14.7' }), 'gemma4-e4b');
  }
  assert.ok(!llamacppByRole('text').some((m) => m.id.startsWith('inkling')));
});

test('solo Neutrino riceve Authorization e reasoning_effort «none», una richiesta alla volta', async () => {
  const released = [];
  let lease = 0;
  globalThis.window = {
    scanConverterDesktop: {
      platform: 'darwin',
      arch: 'arm64',
      llamacppEnsure: async ({ id }) => ({
        ok: true, endpoint: `http://x/${id}`, apiName: id, lease: ++lease,
        ...(id === 'neutrino-2' ? { apiKey: 'sc-segreta' } : {}),
      }),
      llamacppRelease: async ({ lease: l }) => released.push(l),
    },
  };
  const realFetch = globalThis.fetch;
  const seen = [];
  let busy = 0;
  let peak = 0;
  globalThis.fetch = async (url, o) => {
    seen.push({ url, headers: o.headers, body: JSON.parse(o.body) });
    peak = Math.max(peak, ++busy);
    await tick(10);
    busy--;
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
  };
  try {
    const settings = { localRuntime: 'llamacpp' };
    const ask = (model) => engineChat({ settings, phase: 'fix', engine: 'local', model, user: 'x' });
    await Promise.all([ask(INKLING), ask('neutrino-2')]);
    assert.equal(peak, 1);
    for (const r of seen) {
      assert.equal(r.url, 'http://x/neutrino-2');
      assert.equal(r.headers.Authorization, 'Bearer sc-segreta');
      assert.equal(r.body.reasoning_effort, 'none');
      assert.equal(r.body.temperature, 0.1);
    }
    await ask('gemma4:e4b');
    assert.equal(seen.at(-1).headers.Authorization, undefined);
    assert.equal(seen.at(-1).body.reasoning_effort, undefined);
    assert.equal(released.length, 3);
    const off = await resolveLocalTarget({ settings: { localRuntime: 'ollama' }, model: INKLING });
    assert.equal(off.model, INKLING);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.window;
  }
});
