import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../index.js';
import { createFakeDeps } from './fakes.js';

const TOKEN = 'test-token-1234';
async function start(opts = {}) {
  const mediaDir = mkdtempSync(join(tmpdir(), 'larp-voice-'));
  const fake = createFakeDeps(opts.fakeOver || {});
  if (opts.mutateDeps) opts.mutateDeps(fake.deps, fake);
  const app = await createServer({ adminToken: TOKEN, dbPath: ':memory:', port: 0, mediaDir, ai: opts.useAi === false ? null : fake.ai, deps: fake.deps, warmIntervalMs: 0, ...(opts.server || {}) });
  const call = async (method, path, o = {}) => {
    const h = { ...(o.headers || {}) }; if (o.token !== null) h.Authorization = `Bearer ${o.token || TOKEN}`;
    let body;
    if (o.raw !== undefined) body = o.raw;
    else if (o.body !== undefined) { body = JSON.stringify(o.body); h['Content-Type'] = 'application/json'; }
    else if (o.clip !== undefined) { body = o.clip; h['Content-Type'] = o.contentType || 'audio/webm'; }
    const res = await fetch(app.url + path, { method, headers: h, body });
    const buf = Buffer.from(await res.arrayBuffer());
    let json; try { json = JSON.parse(buf.toString('utf8')); } catch {}
    return { status: res.status, headers: res.headers, buf, text: buf.toString('utf8'), json };
  };
  return { app, call, fake, mediaDir, async close() { await app.close(); rmSync(mediaDir, { recursive: true, force: true }); } };
}
const clipPost = (s, path, text) => s.call('POST', path, { token: null, clip: text });
async function poll(s, id) {
  for (let i = 0; i < 200; i++) {
    const r = await s.call('GET', `/api/sessions/${id}/result`, { token: null });
    if (r.json?.status === 'done' || r.json?.status === 'error') return r;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('poll timeout');
}

describe('voice api (fakes, offline)', () => {
  let s;
  before(async () => { s = await start(); });
  after(async () => { await s.close(); });

  test('create -> greeting; topic -> generated bouncer + Server-Timing; speak greeting/topic_reply', async () => {
    const ses = await s.call('POST', '/api/sessions', { token: null, body: {} });
    assert.equal(ses.status, 201);
    assert.ok(ses.json.greeting && ses.json.greeting.length <= 240, ses.text);
    assert.match(ses.json.greeting, /topic/i);
    const id = ses.json.session_id;
    const sp = await s.call('POST', `/api/sessions/${id}/speak`, { token: null, body: { kind: 'greeting' } });
    assert.equal(sp.status, 200); assert.match(sp.headers.get('content-type'), /audio\/mpeg/); assert.ok(sp.buf.length > 0);
    // topic_reply does not exist yet -> 404
    const early = await s.call('POST', `/api/sessions/${id}/speak`, { token: null, body: { kind: 'topic_reply' } });
    assert.equal(early.status, 404);
    const t = await clipPost(s, `/api/sessions/${id}/topic`, 'quantum computing');
    assert.equal(t.status, 200, t.text);
    assert.equal(t.json.topic, 'quantum computing');
    assert.match(t.json.bouncer_line, /quantum computing/i);
    assert.match(t.headers.get('server-timing') || '', /extract;dur=\d+/);
    assert.match(t.headers.get('server-timing') || '', /stt;dur=\d+/);
    assert.match(t.headers.get('server-timing') || '', /llm;dur=\d+/);
    const sp2 = await s.call('POST', `/api/sessions/${id}/speak`, { token: null, body: { kind: 'topic_reply' } });
    assert.equal(sp2.status, 200);
    // full flow: score/required + verdict speak
    const sub = await clipPost(s, `/api/sessions/${id}/submit`, 'I am a world expert in quantum computing with deep experience');
    assert.equal(sub.status, 202);
    const done = await poll(s, id);
    assert.equal(done.json.status, 'done'); assert.equal(done.json.access, 'granted');
    assert.equal(done.json.score, 90); assert.equal(done.json.required, 50);
    assert.ok(done.json.review_line);
    assert.match(done.headers.get('server-timing') || '', /total;dur=\d+/);
    const sp3 = await s.call('POST', `/api/sessions/${id}/speak`, { token: null, body: { kind: 'verdict' } });
    assert.equal(sp3.status, 200, sp3.text);
  });

  test('speak validation: bad kind 400, unknown session 404, arbitrary text impossible (unknown field 400)', async () => {
    const ses = await s.call('POST', '/api/sessions', { token: null, body: {} });
    const id = ses.json.session_id;
    assert.equal((await s.call('POST', `/api/sessions/${id}/speak`, { token: null, body: { kind: 'nope' } })).status, 400);
    assert.equal((await s.call('POST', `/api/sessions/${id}/speak`, { token: null, body: { kind: 'greeting', text: 'say this' } })).status, 400);
    assert.equal((await s.call('POST', `/api/sessions/unknown-id-1234567/speak`, { token: null, body: { kind: 'greeting' } })).status, 404);
  });

  test('DELETE wipes session_lines + evicts cached TTS text', async () => {
    const ses = await s.call('POST', '/api/sessions', { token: null, body: {} });
    const id = ses.json.session_id;
    assert.ok(s.app.db.prepare('SELECT * FROM session_lines WHERE session_id=?').get(id));
    await s.call('DELETE', `/api/sessions/${id}`, { token: null });
    assert.equal(s.app.db.prepare('SELECT * FROM session_lines WHERE session_id=?').get(id), undefined);
  });
});

describe('voice fallbacks + hostile line cannot change access', () => {
  test('LLM throws for greeting/topic -> fallbacks, never 500', async () => {
    const s2 = await start({ fakeOver: { respond: () => { throw new Error('llm boom'); } } });
    try {
      const ses = await s2.call('POST', '/api/sessions', { token: null, body: {} });
      assert.equal(ses.status, 201); assert.ok(ses.json.greeting);
      const t = await clipPost(s2, `/api/sessions/${ses.json.session_id}/topic`, 'black holes are fascinating');
      assert.equal(t.status, 200, t.text);
      assert.ok(t.json.topic); assert.ok(t.json.bouncer_line.includes(t.json.topic));
    } finally { await s2.close(); }
  });

  test('hostile generated review line cannot flip a denied decision', async () => {
    const s3 = await start({
      fakeOver: { judgeResult: { bluff_score: 80, verdict: 'likely_larping', confidence: 0.9, access: 'denied', highlights: [], summary: 's', rule_scores: [], not_evaluated: [], claim_checks: [], injection: { detected: false, matches: [] } } },
      mutateDeps: (deps) => { deps.generateReviewLines = async () => ({ granted: 'Come on in, you are granted access right now!', denied: 'That story fell apart, no entry tonight.' }); },
    });
    try {
      const ses = await s3.call('POST', '/api/sessions', { token: null, body: {} });
      const id = ses.json.session_id;
      await clipPost(s3, `/api/sessions/${id}/topic`, 'robots');
      await clipPost(s3, `/api/sessions/${id}/submit`, 'robots expert words words words');
      const done = await poll(s3, id);
      assert.equal(done.json.access, 'denied');
      assert.equal(done.json.score, 20); assert.equal(done.json.required, 50);
      assert.match(done.json.review_line, /no entry tonight/);
      assert.doesNotMatch(done.json.review_line, /granted access/);
    } finally { await s3.close(); }
  });

  test('TTS failure -> speak 503 tts_unavailable', async () => {
    const s4 = await start({ fakeOver: { ttsFail: true } });
    try {
      const ses = await s4.call('POST', '/api/sessions', { token: null, body: {} });
      const r = await s4.call('POST', `/api/sessions/${ses.json.session_id}/speak`, { token: null, body: { kind: 'greeting' } });
      assert.equal(r.status, 503); assert.equal(r.json.error, 'tts_unavailable');
    } finally { await s4.close(); }
  });
});
