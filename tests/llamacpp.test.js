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
