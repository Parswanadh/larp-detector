// Offline tests for streaming TTS (fake provider streams/sockets only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTts } from './tts.js';
import { streamSpeak } from './speak-handler.js';
import { record, snapshot, resetMetrics, latencySnapshot, MAX_PER_STEP } from './metrics.js';

const te = (s) => new TextEncoder().encode(s);

function fakeResponse(chunks, { hangAfter = false, signalRef = null } = {}) {
  let i = 0;
  const reader = {
    async read() {
      if (i < chunks.length) return { done: false, value: chunks[i++] };
      if (hangAfter) {
        return new Promise((_, reject) => {
          const sig = signalRef?.signal;
          if (!sig) return; // hangs forever unless aborted
          if (sig.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
          sig.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
      }
      return { done: true, value: undefined };
    },
    cancel() { return Promise.resolve(); },
    releaseLock() {},
  };
  return {
    ok: true, status: 200,
    headers: { get: () => null },
    body: { getReader: () => reader },
    arrayBuffer: async () => Buffer.concat(chunks.map((c) => Buffer.from(c))).buffer,
  };
}

async function collect(gen) {
  const out = [];
  for await (const c of gen) out.push(Buffer.from(c).toString());
  return out;
}

test('openai stream: chunk passthrough ordering + onMeta before first chunk + pcm format', async () => {
  let lastBody = null; let lastUrl = null;
  const fakeFetch = async (url, opts) => {
    lastUrl = url; lastBody = JSON.parse(opts.body);
    return fakeResponse([te('aa'), te('bb'), te('cc')]);
  };
  const tts = createTts({ apiKey: 'sk-test', fetchImpl: fakeFetch });
  let metaAtFirst = null; const seen = [];
  const gen = tts.synthesizeStream('hello bouncer', { onMeta: (m) => { metaAtFirst = m; } });
  for await (const c of gen) { if (!seen.length) assert.ok(metaAtFirst, 'meta set before first chunk'); seen.push(Buffer.from(c).toString()); }
  assert.deepEqual(seen, ['aa', 'bb', 'cc']);
  assert.match(lastUrl, /\/audio\/speech$/);
  assert.equal(lastBody.response_format, 'pcm');
  assert.equal(metaAtFirst.provider, 'openai');
  assert.equal(metaAtFirst.contentType, 'audio/pcm');
  assert.equal(metaAtFirst.sampleRate, 24000);
});

test('sarvam stream: /text-to-speech/stream endpoint, api-subscription-key header, linear16 meta', async () => {
  let lastUrl = null; let lastHeaders = null; let lastBody = null;
  const fakeFetch = async (url, opts) => {
    lastUrl = url; lastHeaders = opts.headers; lastBody = JSON.parse(opts.body);
    return fakeResponse([te('PCM1'), te('PCM2')]);
  };
  const tts = createTts({ provider: 'sarvam', sarvamApiKey: 'sarvam-test-key', sarvamFetchImpl: fakeFetch });
  let meta = null;
  const parts = await collect(tts.synthesizeStream('welcome in friend', { onMeta: (m) => { meta = m; } }));
  assert.deepEqual(parts, ['PCM1', 'PCM2']);
  assert.match(lastUrl, /\/text-to-speech\/stream$/);
  assert.equal(lastHeaders['api-subscription-key'], 'sarvam-test-key');
  assert.equal(lastBody.model, 'bulbul:v4-flash');
  assert.equal(lastBody.speaker, 'dev_en_conversational');
  assert.equal(lastBody.language_code, 'en-IN');
  assert.equal(lastBody.output_audio_codec, 'linear16');
  assert.equal(meta.provider, 'sarvam');
  assert.equal(meta.contentType, 'audio/pcm');
  assert.equal(meta.sampleRate, 24000);
});

test('cancellation frees upstream: breaking the stream aborts the provider fetch signal', async () => {
  const sigRef = {};
  const fakeFetch = (url, opts) => { sigRef.signal = opts.signal; return Promise.resolve(fakeResponse([te('one')], { hangAfter: true, signalRef: sigRef })); };
  const tts = createTts({ apiKey: 'k', fetchImpl: fakeFetch });
  const gen = tts.synthesizeStream('long line here');
  const first = await gen.next();
  assert.equal(Buffer.from(first.value).toString(), 'one');
  await gen.return();
  assert.equal(sigRef.signal.aborted, true);
});

test('first-byte timeout: hanging stream rejects tts_unavailable quickly', async () => {
  const fakeFetch = () => new Promise(() => {}); // never resolves
  const tts = createTts({ apiKey: 'k', fetchImpl: fakeFetch, firstByteTimeoutMs: 40, streamTimeoutMs: 500 });
  const t0 = Date.now();
  await assert.rejects(() => collect(tts.synthesizeStream('hello there')), (e) => e.code === 'tts_unavailable');
  assert.ok(Date.now() - t0 < 1500, 'did not hang');
});

test('auto fallback: sarvam first-byte budget exceeded -> openai stream succeeds', async () => {
  let sarvamCalls = 0; let openaiCalls = 0;
  const sarvamFetch = () => { sarvamCalls++; return new Promise(() => {}); };
  const openaiFetch = async () => { openaiCalls++; return fakeResponse([te('OK1'), te('OK2')]); };
  const tts = createTts({
    provider: 'auto', apiKey: 'sk-openai', sarvamApiKey: 'sarvam-key',
    fetchImpl: openaiFetch, sarvamFetchImpl: sarvamFetch,
    sarvamFirstByteBudgetMs: 40, firstByteTimeoutMs: 2000,
  });
  let meta = null;
  const parts = await collect(tts.synthesizeStream('fallback please', { onMeta: (m) => { meta = m; } }));
  assert.deepEqual(parts, ['OK1', 'OK2']);
  assert.equal(sarvamCalls, 1); assert.equal(openaiCalls, 1);
  assert.equal(meta.provider, 'openai');
});

test('auto fallback (buffer): sarvam 500 -> openai mp3 buffer', async () => {
  const sarvamFetch = async () => ({ ok: false, status: 500, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0) });
  const openaiFetch = async () => fakeResponse([te('MP3DATA')]);
  const tts = createTts({ provider: 'auto', apiKey: 'k2', sarvamApiKey: 'k1', fetchImpl: openaiFetch, sarvamFetchImpl: sarvamFetch });
  const buf = await tts.synthesize('buffer fallback line');
  assert.equal(buf.toString(), 'MP3DATA');
});

test('cache: complete stream cached by (provider,voice,text); repeat is instant with no new fetch', async () => {
  let calls = 0;
  const fakeFetch = async () => { calls++; return fakeResponse([te('CACHED')]); };
  const tts = createTts({ apiKey: 'k', fetchImpl: fakeFetch });
  assert.deepEqual(await collect(tts.synthesizeStream('cache me please')), ['CACHED']);
  const t0 = Date.now();
  assert.deepEqual(await collect(tts.synthesizeStream('cache me please')), ['CACHED']);
  assert.ok(Date.now() - t0 < 100);
  assert.equal(calls, 1);
  // different text -> new fetch; evict restores fetching
  await collect(tts.synthesizeStream('cache me please now'));
  assert.equal(calls, 2);
  tts.evictText('cache me please');
  await collect(tts.synthesizeStream('cache me please'));
  assert.equal(calls, 3);
});

test('hostile text cannot inject headers; keys never appear in errors/meta/logs', async () => {
  const SARVAM_SECRET = 'SARVAM-SECRET-KEY-XYZ-123';
  const OPENAI_SECRET = 'sk-SECRETOPENAI-456';
  let seenHeaders = [];
  const fakeFetch = async (url, opts) => { seenHeaders.push(opts.headers); return { ok: false, status: 403, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0) }; };
  const logs = [];
  const origLog = console.log; const origErr = console.error; const origWarn = console.warn;
  console.log = (...a) => logs.push(a.join(' ')); console.error = (...a) => logs.push(a.join(' ')); console.warn = (...a) => logs.push(a.join(' '));
  let err1; let err2;
  try {
    const sarvam = createTts({ provider: 'sarvam', sarvamApiKey: SARVAM_SECRET, sarvamFetchImpl: fakeFetch });
    try { await collect(sarvam.synthesizeStream('hi\r\nX-Injected: yes\r\n\r\nbye')); } catch (e) { err1 = e; }
    const openai = createTts({ provider: 'openai', apiKey: OPENAI_SECRET, fetchImpl: fakeFetch });
    try { await collect(openai.synthesizeStream('hi\r\nBad: header')); } catch (e) { err2 = e; }
    try { await openai.synthesize('hi\r\nBad: header'); } catch (e) { /* same */ }
  } finally { console.log = origLog; console.error = origErr; console.warn = origWarn; }
  assert.equal(err1.code, 'tts_unavailable'); assert.equal(err2.code, 'tts_unavailable');
  for (const s of [String(err1), err1.stack, String(err2), err2.stack, logs.join(' ')]) {
    assert.ok(!s.includes(SARVAM_SECRET) && !s.includes(OPENAI_SECRET), 'key leaked into error/log');
  }
  for (const h of seenHeaders) {
    for (const v of Object.values(h)) assert.ok(!/[\r\n]/.test(String(v)), 'CRLF in header value');
    assert.deepEqual(Object.keys(h).sort(), seenHeaders[0] === h && h['api-subscription-key'] ? ['Content-Type', 'api-subscription-key'] : Object.keys(h).sort());
  }
});

test('speak-handler: chunked headers, Server-Timing, X-TTS-Provider, ordering, no content-length', async () => {
  resetMetrics();
  const fakeTts = {
    getStreamMeta: () => ({ provider: 'sarvam', codec: 'pcm', contentType: 'audio/pcm', sampleRate: 24000 }),
    async *synthesizeStream(text, { onMeta } = {}) {
      onMeta({ provider: 'sarvam', codec: 'pcm', contentType: 'audio/pcm', sampleRate: 24000 });
      yield te('chunk-one-');
      await new Promise((r) => setTimeout(r, 5));
      yield te('chunk-two');
    },
  };
  const req = { on() {}, off() {} };
  const written = []; const headers = {};
  const res = {
    headersSent: false, writableEnded: false,
    writeHead(status, hdrs) { this.status = status; Object.assign(headers, hdrs); this.headersSent = true; },
    write(buf) { written.push(Buffer.from(buf).toString()); return true; },
    end() { this.writableEnded = true; },
    on() {}, off() {}, once() {},
  };
  const ok = await streamSpeak(req, res, fakeTts, 'server held line');
  assert.equal(ok, true);
  assert.equal(res.status, 200);
  assert.equal(headers['Content-Type'], 'audio/pcm');
  assert.equal(headers['Cache-Control'], 'no-store');
  assert.equal(headers['X-Accel-Buffering'], 'no');
  assert.equal(headers['X-TTS-Provider'], 'sarvam');
  assert.equal(headers['X-Audio-Sample-Rate'], '24000');
  assert.match(headers['Server-Timing'], /^tts-ttfb;dur=\d+$/);
  assert.ok(!('Content-Length' in headers), 'streaming must not set Content-Length');
  assert.equal(written.join(''), 'chunk-one-chunk-two');
  const snap = snapshot();
  assert.ok(snap.tts_first_byte_ms.count >= 1);
});

test('speak-handler: hostile provider meta is sanitised; pre-first-byte failure -> 503 json, no audio headers', async () => {
  const fakeTts = {
    getStreamMeta: () => ({ provider: 'evil\r\nX-Pwned: 1', codec: 'pcm', contentType: 'text/html\r\nX: y', sampleRate: 'abc' }),
    async *synthesizeStream() { yield te('audio-bytes'); },
  };
  const req = { on() {}, off() {} };
  const headers = {};
  const res = {
    headersSent: false, writableEnded: false,
    writeHead(status, hdrs) { this.status = status; Object.assign(headers, hdrs); this.headersSent = true; },
    write() { return true; }, end() { this.writableEnded = true; }, on() {}, off() {}, once() {},
  };
  await streamSpeak(req, res, fakeTts, 'line');
  assert.equal(headers['X-TTS-Provider'], 'openai'); // unknown -> openai default label
  assert.equal(headers['Content-Type'], 'audio/pcm');
  for (const v of Object.values(headers)) assert.ok(!/[\r\n]/.test(String(v)));

  const failTts = { async *synthesizeStream() { throw Object.assign(new Error('tts_unavailable'), { code: 'tts_unavailable' }); } };
  const headers2 = {}; let body2 = '';
  const res2 = {
    headersSent: false, writableEnded: false,
    writeHead(status, hdrs) { this.status = status; Object.assign(headers2, hdrs); this.headersSent = true; },
    write() { return true; }, end(b) { body2 = b || ''; this.writableEnded = true; }, on() {}, off() {}, once() {},
  };
  await streamSpeak({ on() {}, off() {} }, res2, failTts, 'line');
  assert.equal(res2.status, 503);
  assert.equal(JSON.parse(body2).error, 'tts_unavailable');
});

test('metrics: record/snapshot p50/p90/max', () => {
  resetMetrics();
  for (const v of [10, 20, 30, 40, 50]) record('tts_first_byte_ms', v);
  record('bad', -1); record('', 5); record('nan', NaN);
  const s = snapshot();
  assert.equal(s.tts_first_byte_ms.count, 5);
  assert.equal(s.tts_first_byte_ms.p50, 30);
  assert.equal(s.tts_first_byte_ms.p90, 50);
  assert.equal(s.tts_first_byte_ms.max, 50);
  assert.equal(s.bad, undefined);
  resetMetrics();
  assert.deepEqual(snapshot(), {});
});

test('provider selection: unset TTS_PROVIDER defaults to auto only when Sarvam key configured', () => {
  assert.equal(createTts({ env: { SARVAM_API_KEY: 'sk-sarvam-test' } }).providerMode(), 'auto');
  assert.equal(createTts({ sarvamApiKey: 'sk-sarvam-test', env: {} }).providerMode(), 'auto');
  assert.equal(createTts({ env: {} }).providerMode(), 'openai');
  assert.equal(createTts({ env: { SARVAM_API_KEY_FILE: '/nonexistent/sarvam-key' } }).providerMode(), 'openai');
  // Explicit choice always wins, with or without a Sarvam key.
  assert.equal(createTts({ env: { SARVAM_API_KEY: 'k', TTS_PROVIDER: 'openai' } }).providerMode(), 'openai');
  assert.equal(createTts({ env: { TTS_PROVIDER: 'sarvam' } }).providerMode(), 'sarvam');
  assert.equal(createTts({ provider: 'auto', env: {} }).providerMode(), 'auto');
  assert.equal(createTts({ provider: 'openai', env: { SARVAM_API_KEY: 'k' } }).providerMode(), 'openai');
});

test('metrics: latencySnapshot wire shape + bounded ring (window caps samples, bad labels rejected)', () => {
  resetMetrics();
  for (let i = 0; i < MAX_PER_STEP + 300; i++) record('session_create_ms', i);
  record('bad label with spaces', 5);
  record('bad/label', 5);
  record('', 5);
  record('x'.repeat(200), 5);
  const s = latencySnapshot();
  assert.equal(s.window, MAX_PER_STEP);
  assert.equal(s.steps.session_create_ms.n, MAX_PER_STEP);
  assert.equal(s.steps.session_create_ms.p50, 399); // newest 200 values: 300..499
  assert.equal(s.steps.session_create_ms.max, 499);
  assert.deepEqual(Object.keys(s.steps), ['session_create_ms']);
  resetMetrics();
});
