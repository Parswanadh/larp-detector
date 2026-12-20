import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODELS } from './models.js';

test('MODELS has fast/strong/transcribe string ids', () => {
  assert.equal(typeof MODELS.fast, 'string'); assert.ok(MODELS.fast.length > 0);
  assert.equal(typeof MODELS.strong, 'string'); assert.ok(MODELS.strong.length > 0);
  assert.equal(typeof MODELS.transcribe, 'string'); assert.ok(MODELS.transcribe.length > 0);
});

test('MODELS defaults (when env unset) are gpt-6-luna/gpt-6-sol/gpt-transcribe', () => {
  // Only assert the documented defaults when the runner env does not override them.
  if (!process.env.MODEL_FAST) assert.equal(MODELS.fast, 'gpt-6-luna');
  if (!process.env.MODEL_STRONG) assert.equal(MODELS.strong, 'gpt-6-sol');
  if (!process.env.MODEL_TRANSCRIBE) assert.equal(MODELS.transcribe, 'gpt-transcribe');
});

test('MODELS env overrides are honoured on fresh import', async () => {
  const prev = { MODEL_FAST: process.env.MODEL_FAST, MODEL_STRONG: process.env.MODEL_STRONG, MODEL_TRANSCRIBE: process.env.MODEL_TRANSCRIBE };
  process.env.MODEL_FAST = 'fast-x'; process.env.MODEL_STRONG = 'strong-y'; process.env.MODEL_TRANSCRIBE = 'tr-z';
  try {
    const url = new URL(`./models.js?envtest=${Date.now()}`, import.meta.url);
    const fresh = await import(url.href);
    assert.equal(fresh.MODELS.fast, 'fast-x');
    assert.equal(fresh.MODELS.strong, 'strong-y');
    assert.equal(fresh.MODELS.transcribe, 'tr-z');
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
