import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ollamaOcrBlocks, ollamaRecognize } from '../src/lib/ollamaOcr.js';
import { ensureLlamacpp } from '../src/lib/llamacpp.js';

const require = createRequire(import.meta.url);
const { pickLlamaAsset, platformSupport, llamaEndpoint, serverArgs } = require('../electron/llamacpp.cjs');

const release = {
  tag_name: 'b9000',
  assets: [
    { name: 'llama-b9000-bin-win-cpu-x64.zip', browser_download_url: 'https://x/win.zip' },
    { name: 'llama-b9000-bin-macos-x64.zip', browser_download_url: 'https://x/x64.zip', size: 5 },
    { name: 'llama-b9000-bin-macos-arm64.zip', browser_download_url: 'https://x/arm.zip', size: 7 },
  ],
};

test('asset: macOS arm64 e x64, altre piattaforme no', () => {
  assert.equal(pickLlamaAsset(release, 'darwin', 'arm64').url, 'https://x/arm.zip');
  assert.equal(pickLlamaAsset(release, 'darwin', 'x64').url, 'https://x/x64.zip');
  assert.equal(pickLlamaAsset(release, 'darwin', 'arm64').tag, 'b9000');
  assert.equal(pickLlamaAsset(release, 'win32', 'x64'), null);
  assert.equal(platformSupport('linux', 'x64').supported, false);
  assert.equal(pickLlamaAsset({ assets: [] }, 'darwin', 'arm64'), null);
});

test('asset: elenco di release, la più recente con il pacchetto (anche pre-release)', () => {
  const releases = [
    { tag_name: 'v1.1.1', published_at: '2026-12-10T00:00:00Z', assets: [] },
    {
      tag_name: 'b12977',
      prerelease: true,
      published_at: '2026-12-09T00:00:00Z',
      assets: [
        { name: 'llama-b12977-bin-win-cpu-x64.zip', browser_download_url: 'https://x/win.zip' },
        { name: 'llama-b12977-bin-macos-x64.tar.gz', browser_download_url: 'https://x/x64.tar.gz', size: 5 },
        { name: 'llama-b12977-bin-macos-arm64.tar.gz', browser_download_url: 'https://x/arm.tar.gz', size: 7 },
      ],
    },
    { tag_name: 'b12900', published_at: '2026-12-01T00:00:00Z', assets: [{ name: 'llama-b12900-bin-macos-arm64.tar.gz', browser_download_url: 'https://x/old.tar.gz' }] },
  ];
  const a = pickLlamaAsset(releases, 'darwin', 'arm64');
  assert.equal(a.url, 'https://x/arm.tar.gz');
  assert.equal(a.tag, 'b12977');
  assert.equal(pickLlamaAsset(releases, 'darwin', 'x64').name, 'llama-b12977-bin-macos-x64.tar.gz');
  assert.equal(pickLlamaAsset([releases[0]], 'darwin', 'arm64'), null);
});

test('numero di build dai tag', () => {
  const { buildNumber, needsNewerServer } = require('../electron/llamacpp.cjs');
  assert.equal(buildNumber('b12977'), 12977);
  assert.ok(Number.isNaN(buildNumber('v1.1.1')));
  assert.equal(needsNewerServer({ minBuild: 12611 }, 'b12977'), false);
  assert.equal(needsNewerServer({ minBuild: 12611 }, 'b12000'), true);
});

test('endpoint e argomenti del server', () => {
  assert.equal(llamaEndpoint(11500), 'http://127.0.0.1:11500/v1/chat/completions');
  const a = serverArgs({ modelPath: 'm', mmprojPath: 'p', templatePath: 't', port: 11501 });
  assert.ok(a.includes('--mmproj') && a.includes('--jinja') && a.includes('127.0.0.1'));
  assert.equal(a[a.indexOf('--port') + 1], '11501');
});

test('skipEnsure: nessuna chiamata a Ollama, errori col nome del motore', async () => {
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'Ciao' } }] }) };
  };
  try {
    const blocks = await ollamaOcrBlocks({
      endpoint: 'http://127.0.0.1:11500/v1/chat/completions',
      model: 'PaddleOCR-VL-1.8',
      imageDataUrl: 'data:image/png;base64,AA',
      skipEnsure: true,
      serverLabel: 'llama.cpp',
    });
    assert.equal(blocks[0].text, 'Ciao');
    assert.deepEqual(urls, ['http://127.0.0.1:11500/v1/chat/completions']);
    globalThis.fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    await assert.rejects(
      ollamaRecognize({ endpoint: 'http://x/v1/chat/completions', imageDataUrl: 'd', serverLabel: 'llama.cpp' }),
      (e) => /llama\.cpp/.test(e.message) && !/Ollama/.test(e.message),
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('ensureLlamacpp: endpoint dal ponte, errore chiaro senza ponte', async () => {
  const bridge = { llamacppEnsure: async () => ({ ok: true, endpoint: 'http://e' }) };
  assert.equal(await ensureLlamacpp({ bridge }), 'http://e');
  await assert.rejects(ensureLlamacpp({ bridge: null }), /app per computer/);
  await assert.rejects(ensureLlamacpp({ bridge: { llamacppEnsure: async () => ({ ok: false, error: 'boom' }) } }), /boom/);
});

// --- Fase 2: catalogo, mappatura Ollama, file divisi, coda, runtime ---
import { llamacppIdFor, defaultLocalRuntime, resolveLocalTarget, llamacppActive, LLAMACPP_MODELS } from '../src/lib/llamacpp.js';
const { splitInfo, pickModelFiles, createSerialQueue, CATALOG } = require('../electron/llamacpp.cjs');

test('catalogo: id unici e mappatura dei vecchi tag Ollama', () => {
  assert.equal(new Set(LLAMACPP_MODELS.map((m) => m.id)).size, LLAMACPP_MODELS.length);
  assert.equal(CATALOG.length, LLAMACPP_MODELS.length);
  assert.equal(llamacppIdFor('hf.co/unsloth/Inkling-2-Mini-GGUF:UD-Q2_K_XL'), 'neutrino-2');
  assert.equal(llamacppIdFor('hf.co/unsloth/Inkling-2-Mini-GGUF:UD-IQ3_XXS'), 'neutrino-2');
  assert.equal(llamacppIdFor('gemma4:e4b'), 'gemma4-e4b');
  assert.equal(llamacppIdFor('gemma4:e4b:latest'), 'gemma4-e4b');
  assert.equal(llamacppIdFor('translategemma:4b'), 'translategemma-4b');
  assert.equal(llamacppIdFor('translategemma:12b'), 'translategemma-12b');
  assert.equal(llamacppIdFor('inkling-2-mini-q2'), 'neutrino-2');
  assert.equal(llamacppIdFor('qwen3:8b'), null);
  assert.equal(llamacppIdFor(''), null);
});

test('file divisi: riconoscimento e scelta delle parti', () => {
  assert.deepEqual(splitInfo('X-UD-Q2_K_XL-00001-of-00003.gguf'), { base: 'X-UD-Q2_K_XL', part: 1, total: 3 });
  assert.equal(splitInfo('X-Q4_K_M.gguf'), null);
  const tree = [
    { path: 'M-UD-Q2_K_XL-00002-of-00002.gguf', type: 'file' },
    { path: 'M-UD-Q2_K_XL-00001-of-00002.gguf', type: 'file' },
    { path: 'M-UD-IQ3_XXS.gguf', type: 'file' },
    { path: 'mmproj-F16.gguf', type: 'file' },
    { path: 'mmproj-Q8_0.gguf', type: 'file' },
    { path: 'README.md', type: 'file' },
  ];
  const q2 = pickModelFiles(tree, { quant: 'UD-Q2_K_XL' });
  assert.deepEqual(q2.main.map((f) => f.path), ['M-UD-Q2_K_XL-00001-of-00002.gguf', 'M-UD-Q2_K_XL-00002-of-00002.gguf']);
  assert.equal(q2.mmproj, null);
  assert.equal(pickModelFiles(tree, { quant: 'UD-IQ3_XXS', mmproj: true }).mmproj.path, 'mmproj-F16.gguf');
  assert.equal(pickModelFiles(tree, { quant: 'Q9' }), null);
  // parte mancante → non si scarica a metà
  assert.equal(pickModelFiles(tree.slice(1), { quant: 'UD-Q2_K_XL' }), null);
});

test('coda: le preparazioni sono seriali, anche se una fallisce', async () => {
  const enqueue = createSerialQueue();
  const log = [];
  const task = (name, ms, fail) => async () => {
    log.push(`${name}:start`);
    await new Promise((r) => setTimeout(r, ms));
    log.push(`${name}:end`);
    if (fail) throw new Error(name);
    return name;
  };
  const r = await Promise.allSettled([enqueue(task('a', 20, true)), enqueue(task('b', 5)), enqueue(task('c', 1))]);
  assert.deepEqual(log, ['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
  assert.equal(r[0].status, 'rejected');
  assert.equal(r[2].value, 'c');
});

test('runtime predefinito e scelta dell’endpoint locale', async () => {
  assert.equal(defaultLocalRuntime({ platform: 'darwin', llamacppEnsure() {} }), 'llamacpp');
  assert.equal(defaultLocalRuntime({ platform: 'win32', llamacppEnsure() {} }), 'ollama');
  assert.equal(defaultLocalRuntime(undefined), 'ollama');
  const bridge = { platform: 'darwin', llamacppEnsure() {} };
  const calls = [];
  const ensure = async ({ id }) => {
    calls.push(id);
    return { endpoint: 'http://127.0.0.1:11500/v1/chat/completions', apiName: id };
  };
  const on = { localRuntime: 'llamacpp', localEndpoint: 'http://localhost:11434/v1/chat/completions' };
  assert.ok(llamacppActive(on, bridge));
  const t = await resolveLocalTarget({ settings: on, model: 'gemma4:e4b', ensure, bridge });
  assert.deepEqual([t.runtime, t.model, calls], ['llamacpp', 'gemma4-e4b', ['gemma4-e4b']]);
  // modello sconosciuto, runtime ollama, o niente ponte → Ollama invariato
  assert.equal((await resolveLocalTarget({ settings: on, model: 'qwen3:8b', ensure, bridge })).runtime, 'ollama');
  assert.equal((await resolveLocalTarget({ settings: { ...on, localRuntime: 'ollama' }, model: 'gemma4:e4b', ensure, bridge })).runtime, 'ollama');
  assert.equal((await resolveLocalTarget({ settings: on, model: 'gemma4:e4b', ensure, bridge: null })).runtime, 'ollama');
  assert.equal(calls.length, 1);
});

const { buildNumber, needsNewerServer, fixedNames } = require('../electron/llamacpp.cjs');

test('catalogo: file fissi per ogni voce, Inkling su .gguf_file con build minima', () => {
  for (const m of CATALOG.filter((x) => x.runtime !== 'fermion')) {
    assert.ok(m.files?.length, `${m.id} senza file fissi`);
    assert.equal(fixedNames(m).length, m.files.length);
    assert.ok(fixedNames(m).every((n) => /\.(gguf|jinja)$/.test(n)), `${m.id}: nome locale non .gguf`);
  }
  const ink = CATALOG.find((m) => m.id === 'inkling-2-mini-q2');
  assert.equal(ink.files[0], 'Mainline_Support/Inkling-2-Mini-UD-Q2_K_XL.gguf_file');
  assert.deepEqual(fixedNames(ink), ['Inkling-2-Mini-UD-Q2_K_XL.gguf']);
  assert.equal(needsNewerServer(ink, 'b9000'), true);
  assert.equal(needsNewerServer(ink, 'b12611'), false);
  assert.equal(needsNewerServer(CATALOG[0], 'b1'), false);
  assert.equal(buildNumber('b12611'), 12611);
});

test('ripiego: mmproj ovunque nel nome, il modello principale li esclude', () => {
  const tree = ['LightOnOCR-3-1B.BF16.gguf', 'LightOnOCR-3-1B.Q8_0.gguf', 'LightOnOCR-3-1B.mmproj-bf16.gguf', 'LightOnOCR-3-1B.mmproj-q8_0.gguf']
    .map((path) => ({ path, type: 'file' }));
  const r = pickModelFiles(tree, { quant: 'Q8_0', mmproj: true });
  assert.equal(r.main[0].path, 'LightOnOCR-3-1B.Q8_0.gguf');
  assert.equal(r.mmproj.path, 'LightOnOCR-3-1B.mmproj-bf16.gguf');
});
