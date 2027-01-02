import test from 'node:test';
import assert from 'node:assert/strict';
import { fastScale } from '../src/lib/figures.js';

test('lettura veloce: riduce le pagine grandi, non ingrandisce le piccole', () => {
  assert.ok(Math.abs(fastScale(1938, 2718) - 2050 / 2718) < 1e-9);
  assert.ok(Math.abs(fastScale(2718, 1938) - 2050 / 2718) < 1e-9);
  assert.equal(fastScale(1407, 1989), 1);
});

test('lettura veloce: spenta di base, la scelta resta salvata', async () => {
  const data = new Map();
  const before = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
  };
  try {
    const { loadSettings, saveSettings } = await import('../src/lib/storage.js');
    const first = loadSettings();
    assert.equal(first.fastReading, false);
    saveSettings({ ...first, fastReading: true });
    assert.equal(loadSettings().fastReading, true);
    saveSettings({ ...first, fastReading: false });
    assert.equal(loadSettings().fastReading, false);
  } finally {
    globalThis.localStorage = before;
  }
});
