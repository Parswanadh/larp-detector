// Offline tests for the voice extensions in scripts/fake-backend.mjs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeBackend, scoreFor, FAKE_REQUIRED } from '../../scripts/fake-backend.mjs';

let server, base;
before(async () => {
  ({ server } = createFakeBackend({ judgeDelayMs: 250 }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

async function session() {
  const r = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 201);
  return r.json();
}
const clip = (text, ct = 'audio/webm;codecs=opus') => ({ method: 'POST', headers: { 'Content-Type': ct }, body: Buffer.from(text) });

test('session carries a greeting the client can speak', async () => {
  const s = await session();
  assert.ok(s.greeting && s.greeting.length <= 240);
  const sp = await fetch(`${base}/api/sessions/${s.session_id}/speak`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'greeting' }),
  });
  assert.equal(sp.status, 200);
  assert.match(sp.headers.get('content-type') || '', /^audio\//);
  const buf = Buffer.from(await sp.arrayBuffer());
  assert.equal(buf.subarray(0, 4).toString(), 'RIFF'); // tiny valid wav
  // unknown kind / no line yet -> 404
  const no = await fetch(`${base}/api/sessions/${s.session_id}/speak`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'verdict' }),
  });
  assert.equal(no.status, 404);
});

test('speak 503 toggle (?fail=1) drives the browser-voice fallback', async () => {
  const s = await session();
  const r = await fetch(`${base}/api/sessions/${s.session_id}/speak?fail=1`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'greeting' }),
  });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, 'tts_unavailable');
});

test('topic returns bouncer_line + Server-Timing and records an audio-only upload', async () => {
  const s = await session();
  const r = await fetch(`${base}/api/sessions/${s.session_id}/topic`, clip('quantum computing please'));
  assert.equal(r.status, 200);
  assert.match(r.headers.get('server-timing') || '', /total;dur=/);
  const j = await r.json();
  assert.equal(j.topic, 'quantum computing');
  assert.ok(j.bouncer_line.includes('quantum computing'));
  assert.ok(j.bouncer_line.split(' ').length <= 25);
  const sp = await fetch(`${base}/api/sessions/${s.session_id}/speak`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'topic_reply' }),
  });
  assert.equal(sp.status, 200);
});

test('topic no_speech -> 422 with a re-ask message', async () => {
  const s = await session();
  const r = await fetch(`${base}/api/sessions/${s.session_id}/topic`, clip('NO_SPEECH'));
  assert.equal(r.status, 422);
  const j = await r.json();
  assert.equal(j.error, 'no_speech');
  assert.ok(j.message.length > 0);
});

test('result carries score/required consistent with access; polling shows stages first', async () => {
  const s = await session();
  await fetch(`${base}/api/sessions/${s.session_id}/topic`, clip('large language models'));
  const sub = await fetch(`${base}/api/sessions/${s.session_id}/submit`, clip('transformers attention GPUs', 'video/webm;codecs=vp8,opus'));
  assert.equal(sub.status, 202);
  const early = await (await fetch(`${base}/api/sessions/${s.session_id}/result`)).json();
  assert.equal(early.status, 'processing');
  assert.ok(['queued', 'transcribing', 'judging'].includes(early.stage));
  // Poll for the terminal result with a generous deadline (was a fixed 350ms
  // sleep that CPU load could exceed) instead of sleeping a guessed duration.
  let res; let j;
  { const t0 = Date.now(); for (;;) { res = await fetch(`${base}/api/sessions/${s.session_id}/result`); j = await res.json(); if (j.status === 'done' || j.status === 'error') break; if (Date.now() - t0 > 15000) throw new Error(`result not terminal after 15000ms: ${JSON.stringify(j)}`); await new Promise((r) => setTimeout(r, 20)); } }
  assert.match(res.headers.get('server-timing') || '', /dur=/);
  assert.equal(j.status, 'done');
  assert.equal(j.required, FAKE_REQUIRED);
  assert.ok(Number.isInteger(j.score) && j.score >= 0 && j.score <= 100);
  assert.equal(j.access === 'granted', j.score >= j.required);
  // verdict line is speakable now
  const sp = await fetch(`${base}/api/sessions/${s.session_id}/speak`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'verdict' }),
  });
  assert.equal(sp.status, 200);
});

test('scoreFor mapping', () => {
  assert.equal(scoreFor({ bluff_score: 20, band: 'granted' }), 80);
  assert.equal(scoreFor({ bluff_score: 82, band: 'denied_hard' }), 18);
  assert.equal(scoreFor({ bluff_score: 50, band: 'too_quiet' }), 40);
});
