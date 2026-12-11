import test from 'node:test';
import assert from 'node:assert/strict';
import { removeSupersededModels, describeRemoved } from '../src/lib/ollamaModels.js';

const NEW = 'hf.co/PaddlePaddle/PaddleOCR-VL-1.8-GGUF';

function mockOllama(names, { failDelete = [] } = {}) {
  const deleted = [];
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/api/tags')) {
      return { ok: true, json: async () => ({ models: names.map((name) => ({ name, size: 1.5e9 })) }) };
    }
    const body = JSON.parse(init.body);
    assert.equal(init.method, 'DELETE');
    assert.equal(body.model, body.name);
    if (failDelete.includes(body.model)) return { ok: false, status: 500 };
    deleted.push(body.model);
    return { ok: true, status: 200 };
  };
  return deleted;
}

test('removeSupersededModels: toglie solo le vecchie, tiene la 1.8 e gli altri', async () => {
  const realFetch = globalThis.fetch;
  const deleted = mockOllama([
    'MedAIBase/PaddleOCR-VL:0.9b',
    'hf.co/PaddlePaddle/PaddleOCR-VL-1.5-GGUF:latest',
    'hf.co/PaddlePaddle/PaddleOCR-VL-1.6-GGUF:Q8_0',
    `${NEW}:latest`,
    'gemma4:e4b',
  ]);
  try {
    const { removed, failed } = await removeSupersededModels({ model: NEW });
    assert.deepEqual(deleted, [
      'MedAIBase/PaddleOCR-VL:0.9b',
      'hf.co/PaddlePaddle/PaddleOCR-VL-1.5-GGUF:latest',
      'hf.co/PaddlePaddle/PaddleOCR-VL-1.6-GGUF:Q8_0',
    ]);
    assert.equal(removed.length, 3);
    assert.equal(failed.length, 0);
    assert.match(describeRemoved(removed), /liberati circa 4,5 GB/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('removeSupersededModels: un errore di cancellazione non lancia', async () => {
  const realFetch = globalThis.fetch;
  mockOllama(['MedAIBase/PaddleOCR-VL:0.9b', 'hf.co/PaddlePaddle/PaddleOCR-VL-1.5-GGUF'], {
    failDelete: ['MedAIBase/PaddleOCR-VL:0.9b'],
  });
  try {
    const { removed, failed } = await removeSupersededModels({ model: NEW });
    assert.equal(removed.length, 1);
    assert.equal(failed.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('removeSupersededModels: per altri modelli non fa richieste', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('non doveva chiamare'); };
  try {
    const r = await removeSupersededModels({ model: 'gemma4:e4b' });
    assert.deepEqual(r, { removed: [], failed: [] });
  } finally {
    globalThis.fetch = realFetch;
  }
});
