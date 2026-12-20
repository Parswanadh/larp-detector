import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadApiKey, resolveAiTimeouts } from './config.js';

test('loadApiKey: env wins and is trimmed', () => {
  assert.equal(loadApiKey({ env: { OPENAI_API_KEY: '  sk-env  ' }, cwd: '/nonexistent' }), 'sk-env');
});

test('loadApiKey: falls back to default secrets/openai_api_key under cwd', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cfg-test-'));
  try {
    await mkdir(join(dir, 'secrets'));
    await writeFile(join(dir, 'secrets/openai_api_key'), 'sk-file\n');
    assert.equal(loadApiKey({ env: {}, cwd: dir }), 'sk-file');
    assert.equal(loadApiKey({ env: { OPENAI_API_KEY: '   ' }, cwd: dir }), 'sk-file');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('loadApiKey: OPENAI_API_KEY_FILE absolute and relative paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cfg-test-'));
  try {
    const abs = join(dir, 'mykey.txt');
    await writeFile(abs, 'sk-abs');
    assert.equal(loadApiKey({ env: { OPENAI_API_KEY_FILE: abs }, cwd: '/nonexistent' }), 'sk-abs');
    await writeFile(join(dir, 'rel.txt'), 'sk-rel');
    assert.equal(loadApiKey({ env: { OPENAI_API_KEY_FILE: 'rel.txt' }, cwd: dir }), 'sk-rel');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('resolveAiTimeouts: defaults, env override, explicit wins, invalid falls back', () => {
  assert.deepEqual(resolveAiTimeouts({ env: {} }), { timeoutMs: 60000, totalTimeoutMs: 90000 });
  assert.deepEqual(
    resolveAiTimeouts({ env: { AI_TIMEOUT_MS: '1234', AI_TOTAL_TIMEOUT_MS: '5678' } }),
    { timeoutMs: 1234, totalTimeoutMs: 5678 },
  );
  assert.deepEqual(
    resolveAiTimeouts({ env: { AI_TIMEOUT_MS: '1234' }, timeoutMs: 42, totalTimeoutMs: 43 }),
    { timeoutMs: 42, totalTimeoutMs: 43 },
  );
  assert.deepEqual(resolveAiTimeouts({ env: { AI_TIMEOUT_MS: 'nope', AI_TOTAL_TIMEOUT_MS: '-5' } }), { timeoutMs: 60000, totalTimeoutMs: 90000 });
});

test('loadApiKey: null when absent or empty file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cfg-test-'));
  try {
    assert.equal(loadApiKey({ env: {}, cwd: dir }), null);
    await mkdir(join(dir, 'secrets'));
    await writeFile(join(dir, 'secrets/openai_api_key'), '  \n');
    assert.equal(loadApiKey({ env: {}, cwd: dir }), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
