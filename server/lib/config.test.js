import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadApiKey } from './config.js';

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

test('loadApiKey: null when absent or empty file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cfg-test-'));
  try {
    assert.equal(loadApiKey({ env: {}, cwd: dir }), null);
    await mkdir(join(dir, 'secrets'));
    await writeFile(join(dir, 'secrets/openai_api_key'), '  \n');
    assert.equal(loadApiKey({ env: {}, cwd: dir }), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
