import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTts } from './tts.js';

test('tts caches by (voice,text), evicts, and passes model/voice/instructions', async () => {
  let calls = 0; let lastBody = null;
  const fakeFetch = async (url, opts) => {
    calls++; lastBody = JSON.parse(opts.body);
    assert.match(url, /\/audio\/speech$/);
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(Buffer.from('MP3DATA')).buffer };
  };
  const tts = createTts({ apiKey: 'sk-test-not-real', fetchImpl: fakeFetch, model: 'gpt-4o-mini-tts', voice: 'marin' });
  const a = await tts.synthesize('hello there friend');
  const b = await tts.synthesize('hello there friend');
  assert.equal(calls, 1); assert.equal(a.toString(), 'MP3DATA'); assert.equal(b.toString(), 'MP3DATA');
  assert.equal(lastBody.model, 'gpt-4o-mini-tts'); assert.equal(lastBody.voice, 'marin');
  assert.equal(lastBody.response_format, 'mp3'); assert.ok(lastBody.instructions);
  tts.evictText('hello there friend');
  await tts.synthesize('hello there friend');
  assert.equal(calls, 2);
});

test('tts failure/timeout/empty -> tts_unavailable (503)', async () => {
  const fail = createTts({ apiKey: 'k', fetchImpl: async () => ({ ok: false, status: 500, arrayBuffer: async () => new ArrayBuffer(0) }) });
  await assert.rejects(() => fail.synthesize('hello there'), (e) => e.code === 'tts_unavailable' && e.status === 503);
  const hang = createTts({ apiKey: 'k', timeoutMs: 30, fetchImpl: () => new Promise(() => {}) });
  await assert.rejects(() => hang.synthesize('hello there'), (e) => e.code === 'tts_unavailable');
  const empty = createTts({ apiKey: 'k', fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) }) });
  await assert.rejects(() => empty.synthesize('hello there'), (e) => e.code === 'tts_unavailable');
});
