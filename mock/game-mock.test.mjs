// Tests for mock/game-mock.mjs — node:test, real HTTP on a random port, MOCK_FAST delays.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createMockServer, MOCK_SCENARIOS } from './game-mock.mjs';

let app;
let base;
before(async () => {
  app = await createMockServer({ fast: true });
  base = app.url;
});
after(async () => { await app.close(); });

const clip = (n = 2048, type = 'video/webm') => new Blob([new Uint8Array(n)], { type });

async function createSession(scenarioId) {
  const res = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(scenarioId ? { scenario_id: scenarioId } : {}),
  });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('x-mock'), 'true');
  return res.json();
}

async function postClip(path, blob, headers = {}) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': blob.type || 'video/webm', ...headers },
    body: blob,
  });
}

async function pollDone(id, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(`${base}/api/sessions/${id}/result`);
    assert.equal(res.status, 200);
    const body = await res.json();
    if (body.status === 'done' || body.status === 'error') return body;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('result never finished');
}

test('health returns ok with rubric_version and ai_configured', async () => {
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-mock'), 'true');
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.rubric_version, 'number');
  assert.equal(typeof body.ai_configured, 'boolean');
});

test('GET /api/scenarios/random returns the public shape (no templates/start_larp leak)', async () => {
  const res = await fetch(`${base}/api/scenarios/random`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-mock'), 'true');
  const s = await res.json();
  assert.ok(MOCK_SCENARIOS.some((m) => m.id === s.scenario_id));
  assert.equal(typeof s.name, 'string');
  assert.equal(typeof s.mission, 'string');
  assert.ok('character_card' in s);
  assert.ok(s.script.intro && s.script.ask_topic && s.script.thinking);
  assert.ok(Array.isArray(s.script.judging_lines) && s.script.judging_lines.length >= 2);
  assert.equal(s.script.start_larp, undefined);
  assert.equal(s.templates, undefined);
});

test('happy path: create -> topic -> submit -> polling -> done (alternating outcome)', async () => {
  const { session_id, scenario_id, expires_at } = await createSession('velvet-rope');
  assert.equal(scenario_id, 'velvet-rope');
  assert.ok(session_id.length >= 22);
  assert.ok(!Number.isNaN(Date.parse(expires_at)));

  const topicRes = await postClip(`/api/sessions/${session_id}/topic`, clip());
  assert.equal(topicRes.status, 200);
  const topicBody = await topicRes.json();
  assert.equal(topicBody.topic, 'quantum computing');
  assert.match(topicBody.bouncer_line, /quantum computing/);

  const submitRes = await postClip(`/api/sessions/${session_id}/submit`, clip());
  assert.equal(submitRes.status, 202);
  assert.deepEqual(await submitRes.json(), { status: 'processing' });

  const done = await pollDone(session_id);
  assert.equal(done.status, 'done');
  assert.ok(['granted', 'denied'].includes(done.access));
  assert.equal(typeof done.review_line, 'string');
  assert.ok(done.review_line.length > 0 && done.review_line.length <= 240);
  assert.ok(Array.isArray(done.highlights) && done.highlights.length <= 3);
  for (const h of done.highlights) {
    assert.ok(h.length <= 120);
    assert.match(h, /\(simulated\)$/);
  }

  // Result carries no-store.
  const res = await fetch(`${base}/api/sessions/${session_id}/result`);
  assert.match(res.headers.get('cache-control') || '', /no-store/);
});

test('X-Mock-Topic header controls the returned topic', async () => {
  const { session_id } = await createSession();
  const res = await postClip(`/api/sessions/${session_id}/topic`, clip(), { 'X-Mock-Topic': 'underwater basket weaving' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.topic, 'underwater basket weaving');
  assert.match(body.bouncer_line, /underwater basket weaving/);
});

test('topic may be overwritten while in created/topic_done', async () => {
  const { session_id } = await createSession();
  const r1 = await postClip(`/api/sessions/${session_id}/topic`, clip(), { 'X-Mock-Topic': 'chess' });
  assert.equal((await r1.json()).topic, 'chess');
  const r2 = await postClip(`/api/sessions/${session_id}/topic`, clip(), { 'X-Mock-Topic': 'sourdough' });
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).topic, 'sourdough');
});

test('error: unknown session -> 404 not_found on topic/submit/result', async () => {
  const id = 'no-such-session-000000';
  for (const [method, path, body] of [
    ['POST', `/api/sessions/${id}/topic`, clip()],
    ['POST', `/api/sessions/${id}/submit`, clip()],
    ['GET', `/api/sessions/${id}/result`, undefined],
  ]) {
    const res = body
      ? await postClip(path, body)
      : await fetch(`${base}${path}`, { method });
    assert.equal(res.status, 404, `${method} ${path}`);
    const j = await res.json();
    assert.equal(j.error, 'not_found');
    assert.equal(res.headers.get('x-mock'), 'true');
  }
});

test('error: unknown scenario_id on create -> 404', async () => {
  const res = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scenario_id: 'does-not-exist' }),
  });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not_found');
});

test('error: submit before topic -> 409 topic_required', async () => {
  const { session_id } = await createSession();
  const res = await postClip(`/api/sessions/${session_id}/submit`, clip());
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'topic_required');
});

test('error: second submit -> 409 already_submitted', async () => {
  const { session_id } = await createSession();
  await postClip(`/api/sessions/${session_id}/topic`, clip());
  const first = await postClip(`/api/sessions/${session_id}/submit`, clip());
  assert.equal(first.status, 202);
  const second = await postClip(`/api/sessions/${session_id}/submit`, clip());
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error, 'already_submitted');
});

test('error: topic body < 1 KB -> 422 no_speech (and session stays usable)', async () => {
  const { session_id } = await createSession();
  const res = await postClip(`/api/sessions/${session_id}/topic`, clip(100));
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error, 'no_speech');
  const retry = await postClip(`/api/sessions/${session_id}/topic`, clip(2048));
  assert.equal(retry.status, 200);
});

test('error: unsupported mime -> 415, empty body -> 400 validation_failed', async () => {
  const { session_id } = await createSession();
  const bad = await postClip(`/api/sessions/${session_id}/topic`, clip(2048, 'text/plain'));
  assert.equal(bad.status, 415);
  assert.equal((await bad.json()).error, 'unsupported_media_type');

  const empty = await fetch(`${base}/api/sessions/${session_id}/topic`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/webm' },
  });
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).error, 'validation_failed');
});

test('error: clip over limit -> 413 (small limit server)', async () => {
  const small = await createMockServer({ fast: true, maxClipBytes: 1024 });
  try {
    const res = await fetch(`${small.url}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const { session_id } = await res.json();
    // mime with codec parameter + over-limit body -> 413 (params allowed)
    const big = await fetch(`${small.url}/api/sessions/${session_id}/topic`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/webm;codecs=vp9' },
      body: new Uint8Array(2048),
    });
    assert.equal(big.status, 413);
    assert.equal((await big.json()).error, 'payload_too_large');
  } finally {
    await small.close();
  }
});

test('forced outcomes via X-Mock-Outcome: granted, denied, error', async () => {
  for (const forced of ['granted', 'denied']) {
    const { session_id } = await createSession();
    await postClip(`/api/sessions/${session_id}/topic`, clip());
    const sub = await postClip(`/api/sessions/${session_id}/submit`, clip(), { 'X-Mock-Outcome': forced });
    assert.equal(sub.status, 202);
    const done = await pollDone(session_id);
    assert.equal(done.status, 'done');
    assert.equal(done.access, forced);
  }
  const { session_id } = await createSession();
  await postClip(`/api/sessions/${session_id}/topic`, clip());
  await postClip(`/api/sessions/${session_id}/submit`, clip(), { 'X-Mock-Outcome': 'error' });
  const err = await pollDone(session_id);
  assert.equal(err.status, 'error');
  assert.equal(typeof err.message, 'string');
});

test('DELETE is always 204 (idempotent) and removes the session', async () => {
  const { session_id } = await createSession();
  const del = await fetch(`${base}/api/sessions/${session_id}`, { method: 'DELETE' });
  assert.equal(del.status, 204);
  assert.equal(del.headers.get('x-mock'), 'true');
  const gone = await fetch(`${base}/api/sessions/${session_id}/result`);
  assert.equal(gone.status, 404);
  const delAgain = await fetch(`${base}/api/sessions/${session_id}`, { method: 'DELETE' });
  assert.equal(delAgain.status, 204);
  const delUnknown = await fetch(`${base}/api/sessions/nope-nope-nope-0000`, { method: 'DELETE' });
  assert.equal(delUnknown.status, 204);
});

test('CORS: OPTIONS preflight is 204 with Allow-Origin/Methods/Headers; GET carries Allow-Origin', async () => {
  const pre = await fetch(`${base}/api/sessions`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('x-mock'), 'true');
  assert.ok(pre.headers.get('access-control-allow-origin'));
  assert.match(pre.headers.get('access-control-allow-methods') || '', /POST/);
  assert.match(pre.headers.get('access-control-allow-headers') || '', /Content-Type/);

  const res = await fetch(`${base}/api/health`, { headers: { Origin: 'http://localhost:5173' } });
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('unknown route -> 404 not_found JSON with X-Mock', async () => {
  const res = await fetch(`${base}/api/nope`);
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('x-mock'), 'true');
  assert.equal((await res.json()).error, 'not_found');
});
