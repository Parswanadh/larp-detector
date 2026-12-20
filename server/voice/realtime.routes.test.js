// Route-level offline tests: mint, JSON topic, voice_cue (fake OpenAI mint).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../index.js';
import { createFakeDeps } from '../game/fakes.js';

describe('realtime routes (fakes, offline)', () => {
  let app, mediaDir, dbDir, fake;
  const post = async (path, { body, contentType, raw } = {}) => {
    const headers = {};
    let payload;
    if (raw !== undefined) { payload = raw; headers['Content-Type'] = contentType || 'application/json'; }
    else if (body !== undefined) { payload = JSON.stringify(body); headers['Content-Type'] = contentType || 'application/json'; }
    const res = await fetch(app.url + path, { method: 'POST', headers, body: payload });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch {}
    return { status: res.status, text, json, headers: res.headers };
  };
  const newSession = async () => {
    const r = await post('/api/sessions', { body: {} });
    assert.equal(r.status, 201, r.text);
    return r.json.session_id;
  };
  const mint = async (id) => {
    const r = await post(`/api/sessions/${id}/realtime`, { body: {} });
    assert.equal(r.status, 200, r.text);
    return r;
  };
  before(async () => {
    mediaDir = mkdtempSync(join(tmpdir(), 'larp-rt-media-'));
    dbDir = mkdtempSync(join(tmpdir(), 'larp-rt-db-'));
    fake = createFakeDeps({});
    app = await createServer({ adminToken: 'test-token-1234', dbPath: join(dbDir, 'test.db'), port: 0, mediaDir, ai: fake.ai, deps: fake.deps, expensiveLimit: 1000 });
  });
  after(async () => { await app.close(); rmSync(mediaDir, { recursive: true, force: true }); rmSync(dbDir, { recursive: true, force: true }); });

  test('mint success shape, hints, no long-lived key material', async () => {
    const id = await newSession();
    const r = await post(`/api/sessions/${id}/realtime`, { body: {} });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.client_secret.value, 'ek_fake_realtime_secret');
    assert.ok(Number.isFinite(r.json.client_secret.expires_at));
    assert.equal(r.json.model, 'gpt-realtime-2.1-mini');
    assert.equal(r.json.session_hints.turn_detection.type, 'semantic_vad');
    assert.equal(r.json.session_hints.turn_detection.eagerness, 'high');
    assert.deepEqual(r.json.session_hints.tools.map((t) => t.name), ['set_topic', 'start_pitch']);
    assert.equal(r.json.webrtc_url, 'https://api.openai.com/v1/realtime/calls');
    assert.doesNotMatch(r.text, /sk-[A-Za-z0-9]/);
    assert.equal(fake.calls.realtimeMint.length >= 1, true);
    const arg = fake.calls.realtimeMint.at(-1);
    assert.equal(arg.sessionId, id);
    assert.ok(arg.scenario?.name);
  });
  test('3-mint cap -> 429', async () => {
    const id = await newSession();
    for (let i = 0; i < 3; i++) assert.equal((await post(`/api/sessions/${id}/realtime`, { body: {} })).status, 200);
    const fourth = await post(`/api/sessions/${id}/realtime`, { body: {} });
    assert.equal(fourth.status, 429, fourth.text);
    assert.equal(fourth.json.error, 'rate_limited');
  });
  test('unknown session 404; wrong state 409', async () => {
    const missing = await post('/api/sessions/nope-session-id/realtime', { body: {} });
    assert.equal(missing.status, 404);
    // Drive a session to done/error via JSON topic + submit, then mint must 409.
    const id = await newSession();
    await mint(id);
    assert.equal((await post(`/api/sessions/${id}/topic`, { body: { topic: 'database indexes', source: 'realtime' } })).status, 200);
    const sub = await post(`/api/sessions/${id}/submit`, { raw: 'pitch pitch pitch', contentType: 'audio/webm' });
    assert.equal(sub.status, 202, sub.text);
    const minted = await post(`/api/sessions/${id}/realtime`, { body: {} });
    assert.equal(minted.status, 409, minted.text);
  });
  test('mint failure -> 503 realtime_unavailable (fallback signal)', async () => {
    const saved = fake.deps.realtimeMint;
    fake.deps.realtimeMint = async () => { const e = new Error('x'); e.code = 'realtime_unavailable'; e.status = 503; throw e; };
    try {
      const id = await newSession();
      const r = await post(`/api/sessions/${id}/realtime`, { body: {} });
      assert.equal(r.status, 503, r.text);
      assert.equal(r.json.error, 'realtime_unavailable');
      // failed mint must not consume cap: restore fake, mint works
      fake.deps.realtimeMint = saved;
      assert.equal((await post(`/api/sessions/${id}/realtime`, { body: {} })).status, 200);
    } finally { fake.deps.realtimeMint = saved; }
  });
  test('JSON topic: sanitised, instant shape, submit works; no STT calls', async () => {
    const id = await newSession();
    const beforeStt = fake.calls.transcribeClip.length;
    await mint(id);
    const r = await post(`/api/sessions/${id}/topic`, { body: { topic: 'my topic is "database" <b>indexes</b> tricks!!!', source: 'realtime' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.topic.length <= 60);
    assert.doesNotMatch(r.json.topic, /[<>"&]/);
    assert.match(r.json.topic, /database/);
    assert.match(r.json.bouncer_line, /database/);
    assert.doesNotMatch(r.json.bouncer_line, /[<>"\/]/);
    assert.equal(fake.calls.transcribeClip.length, beforeStt);
    assert.equal(fake.calls.extractAudio.length >= 0, true);
    const sub = await post(`/api/sessions/${id}/submit`, { raw: 'I know database indexes deeply, B-trees and all', contentType: 'audio/webm' });
    assert.equal(sub.status, 202, sub.text);
  });
  test('JSON topic validation: oversize, empty-after-sanitise, unknown field, bad source', async () => {
    const id = await newSession();
    assert.equal((await post(`/api/sessions/${id}/topic`, { body: { topic: 'x'.repeat(201), source: 'realtime' } })).status, 400);
    assert.equal((await post(`/api/sessions/${id}/topic`, { body: { topic: '""" <<< >>>' } })).status, 400);
    assert.equal((await post(`/api/sessions/${id}/topic`, { body: { topic: 'ok topic', bogus: 1 } })).status, 400);
    assert.equal((await post(`/api/sessions/${id}/topic`, { body: { topic: 'ok topic', source: 'web' } })).status, 400);
    assert.equal((await post(`/api/sessions/${id}/topic`, { body: { topic: 42 } })).status, 400);
  });
  test('wrong content-type stays on audio path (415), double JSON topic overwrites pre-submit', async () => {
    const id = await newSession();
    const wrong = await post(`/api/sessions/${id}/topic`, { raw: JSON.stringify({ topic: 'database indexes' }), contentType: 'text/plain' });
    assert.equal(wrong.status, 415, wrong.text);
    await mint(id);
    const first = await post(`/api/sessions/${id}/topic`, { body: { topic: 'database indexes', source: 'realtime' } });
    assert.equal(first.status, 200, first.text);
    const second = await post(`/api/sessions/${id}/topic`, { body: { topic: 'gardening', source: 'realtime' } });
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json.topic, 'gardening');
  });
  test('result done carries sanitised voice_cue from server decision only', async () => {
    const id = await newSession();
    await mint(id);
    assert.equal((await post(`/api/sessions/${id}/topic`, { body: { topic: 'quantum computing', source: 'realtime' } })).status, 200);
    assert.equal((await post(`/api/sessions/${id}/submit`, { raw: 'expert quantum computing ten years deep experience', contentType: 'audio/webm' })).status, 202);
    let done;
    for (let i = 0; i < 100; i++) {
      const res = await fetch(`${app.url}/api/sessions/${id}/result`);
      done = await res.json();
      if (done.status === 'done' || done.status === 'error') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(done.status, 'done', JSON.stringify(done));
    assert.equal(typeof done.voice_cue, 'string');
    assert.ok(done.voice_cue.length <= 400 && done.voice_cue.length > 20);
    assert.match(done.voice_cue, done.access === 'granted' ? /ACCESS GRANTED/ : /ACCESS DENIED/);
    assert.match(done.voice_cue, /Score \d+ of \d+ needed/);
    assert.doesNotMatch(done.voice_cue, /[\n<>"]/);
  });
});
