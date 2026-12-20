// qa/latency/wire — streaming speak wiring through createServer (offline
// fakes only; the provider fetch is stubbed, no network, no keys).
// Run: node --test "qa/latency/wire/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../../../server/index.js';
import { createFakeDeps } from '../../../server/game/fakes.js';
import { createTts } from '../../../server/voice/tts.js';
import { resetMetrics } from '../../../server/voice/metrics.js';

const TOKEN = 'wire-test-token-1234';
const te = (s) => new TextEncoder().encode(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Mutable stub provider fetch: mode 'fail' (warm attempts fail), 'ok'
// (chunks then EOF), 'hang' (first chunk then hang until abort).
function stubFetch(state) {
  return async (url, opts) => {
    state.calls++;
    state.lastSignal = opts?.signal || null;
    if (state.mode === 'fail') return { ok: false, status: 500, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0) };
    const chunks = state.mode === 'hang' ? [te('one-')] : state.chunks;
    let i = 0;
    const reader = {
      async read() {
        if (i < chunks.length) return { done: false, value: chunks[i++] };
        if (state.mode === 'hang') {
          return new Promise((_, reject) => {
            const sig = state.lastSignal;
            if (!sig) return;
            if (sig.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
            sig.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
          });
        }
        return { done: true, value: undefined };
      },
      cancel() { return Promise.resolve(); },
      releaseLock() {},
    };
    return { ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => reader }, arrayBuffer: async () => Buffer.concat(chunks.map((c) => Buffer.from(c))).buffer };
  };
}

async function start({ tts } = {}) {
  resetMetrics();
  const mediaDir = mkdtempSync(join(tmpdir(), 'wire-media-'));
  const fake = createFakeDeps({});
  const app = await createServer({
    adminToken: TOKEN, dbPath: ':memory:', port: 0, mediaDir,
    ai: fake.ai, deps: fake.deps, sweepIntervalMs: 600_000,
    ...(tts ? { tts } : {}),
  });
  return { app, fake, close: async () => { await app.close(); rmSync(mediaDir, { recursive: true, force: true }); } };
}

function httpPost(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function makeSession(app) {
  const r = await httpPost(app.port, '/api/sessions', {});
  assert.equal(r.status, 201, r.body.toString());
  return JSON.parse(r.body.toString()).session_id;
}

test('streaming speak: chunk order, chunked transfer, Server-Timing / X-TTS-Provider, cache hit on repeat', async () => {
  const state = { mode: 'fail', calls: 0, chunks: [te('aa-'), te('bb-'), te('cc')], lastSignal: null };
  const tts = createTts({ provider: 'openai', apiKey: 'sk-test', fetchImpl: stubFetch(state) });
  const { app, close } = await start({ tts });
  try {
    const id = await makeSession(app); // warm attempt fails (mode=fail) — swallowed, not cached
    state.mode = 'ok';
    const before = state.calls;
    const r1 = await httpPost(app.port, `/api/sessions/${id}/speak`, { kind: 'greeting' });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.toString(), 'aa-bb-cc', 'chunk order preserved');
    assert.equal(r1.headers['content-type'], 'audio/pcm');
    assert.equal(r1.headers['x-tts-provider'], 'openai');
    assert.match(r1.headers['server-timing'] || '', /^tts-ttfb;dur=\d+/);
    assert.equal(r1.headers['transfer-encoding'], 'chunked');
    assert.equal(r1.headers['content-length'], undefined, 'streaming must not set Content-Length');
    assert.equal(state.calls, before + 1);
    const r2 = await httpPost(app.port, `/api/sessions/${id}/speak`, { kind: 'greeting' });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.toString(), 'aa-bb-cc');
    assert.equal(state.calls, before + 1, 'repeat speak served from stream cache, no new provider fetch');
  } finally { await close(); }
});

test('streaming speak: client abort cancels the upstream provider fetch', async () => {
  const state = { mode: 'fail', calls: 0, chunks: [te('one-')], lastSignal: null };
  const tts = createTts({ provider: 'openai', apiKey: 'sk-test', fetchImpl: stubFetch(state) });
  const { app, close } = await start({ tts });
  try {
    const id = await makeSession(app);
    state.mode = 'hang';
    await new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify({ kind: 'greeting' }));
      const req = http.request({ host: '127.0.0.1', port: app.port, path: `/api/sessions/${id}/speak`, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length } }, (res) => {
        res.once('data', () => { req.destroy(); resolve(); });
        res.on('error', () => {});
      });
      req.on('error', () => {});
      req.setTimeout(5000, () => { req.destroy(); reject(new Error('timeout waiting first chunk')); });
      req.end(data);
    });
    // Abort propagation is event-loop driven, not wall-clock: poll immediate turns.
    let aborted = false;
    for (let i = 0; i < 500 && !aborted; i++) { await new Promise((r) => setImmediate(r)); aborted = state.lastSignal?.aborted === true; }
    assert.equal(aborted, true, 'upstream provider signal aborted after client disconnect');
  } finally { await close(); }
});

test('streaming speak: provider failure before first byte -> 503 tts_unavailable JSON; bad kind 400; missing line 404', async () => {
  const state = { mode: 'fail', calls: 0, chunks: [te('x')], lastSignal: null };
  const tts = createTts({ provider: 'openai', apiKey: 'sk-test', fetchImpl: stubFetch(state) });
  const { app, close } = await start({ tts });
  try {
    const id = await makeSession(app);
    const r = await httpPost(app.port, `/api/sessions/${id}/speak`, { kind: 'greeting' });
    assert.equal(r.status, 503);
    assert.equal(JSON.parse(r.body.toString()).error, 'tts_unavailable');
    const bad = await httpPost(app.port, `/api/sessions/${id}/speak`, { kind: 'nope' });
    assert.equal(bad.status, 400);
    const noLine = await httpPost(app.port, `/api/sessions/${id}/speak`, { kind: 'verdict' });
    assert.equal(noLine.status, 404);
    const noSession = await httpPost(app.port, '/api/sessions/unknownunknownunknown12/speak', { kind: 'greeting' });
    assert.equal(noSession.status, 404);
  } finally { await close(); }
});

test('legacy buffered path kept for synthesize-only fakes (audio/mpeg + Content-Length)', async () => {
  const { app, close } = await start({}); // default fake deps tts: synthesize only
  try {
    const id = await makeSession(app);
    const r = await httpPost(app.port, `/api/sessions/${id}/speak`, { kind: 'greeting' });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'audio/mpeg');
    assert.ok(Number(r.headers['content-length']) > 0);
  } finally { await close(); }
});

test('admin latency endpoint: auth required, wire shape {window, steps:{n,p50,p90,max}}, steps populated end-to-end', async () => {
  const state = { mode: 'ok', calls: 0, chunks: [te('aa')], lastSignal: null };
  const tts = createTts({ provider: 'openai', apiKey: 'sk-test', fetchImpl: stubFetch(state) });
  const { app, close } = await start({ tts });
  try {
    const id = await makeSession(app);
    const speak = await httpPost(app.port, `/api/sessions/${id}/speak`, { kind: 'greeting' });
    assert.equal(speak.status, 200);
    // topic (audio path, fake transcriber reads clip text) + submit + poll done
    const topicRes = await fetch(`${app.url}/api/sessions/${id}/topic`, { method: 'POST', headers: { 'content-type': 'audio/webm' }, body: 'quantum computing parsers detailed' });
    assert.equal(topicRes.status, 200, await topicRes.text().catch(() => ''));
    const subRes = await fetch(`${app.url}/api/sessions/${id}/submit`, { method: 'POST', headers: { 'content-type': 'audio/webm' }, body: 'parsers combinators error spans detailed discussion '.repeat(4) });
    assert.equal(subRes.status, 202);
    let done = null;
    for (let i = 0; i < 250 && !done; i++) {
      const rr = await fetch(`${app.url}/api/sessions/${id}/result`);
      const j = await rr.json().catch(() => null);
      if (j?.status === 'done') done = j;
      else await sleep(20);
    }
    assert.ok(done, 'judge job completes');

    const noAuth = await fetch(`${app.url}/api/admin/latency`);
    assert.equal(noAuth.status, 401);
    const wrong = await fetch(`${app.url}/api/admin/latency`, { headers: { authorization: 'Bearer wrong-token-1234' } });
    assert.equal(wrong.status, 401);
    const okRes = await fetch(`${app.url}/api/admin/latency`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(okRes.status, 200);
    const snap = await okRes.json();
    assert.equal(snap.window, 200);
    for (const step of ['session_create_ms', 'topic_total_ms', 'topic_stt_ms', 'topic_llm_ms', 'tts_ttfb_greeting_ms', 'judge_queue_ms', 'judge_transcribe_ms', 'judge_judge_ms', 'judge_total_ms', 'time_to_result_ms']) {
      const s = snap.steps[step];
      assert.ok(s, `missing step ${step} in ${Object.keys(snap.steps).join(',')}`);
      assert.ok(Number.isInteger(s.n) && s.n >= 1, step);
      assert.ok(Number.isFinite(s.p50) && Number.isFinite(s.p90) && Number.isFinite(s.max), step);
    }
    // health unchanged (no latency leak there)
    const health = await (await fetch(`${app.url}/api/health`)).json();
    assert.deepEqual(Object.keys(health).sort(), ['ai_configured', 'ok', 'rubric_version']);
  } finally { await close(); }
});
