// qa/review2 — second-pass review of the fix wave (#26 scoring, #27 ai timeouts, #28 game).
// Offline fakes only (no OpenAI, no ffmpeg, no real ports beyond ephemeral loopback).
// Passing tests pin behaviour verified CORRECT. { todo } tests assert the expected
// behaviour for a suspected defect and are EXPECTED TO FAIL until fixed (suite stays green).
// Run: node --test "qa/review2/*.test.mjs"
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../../server/index.js';
import { createFakeDeps } from '../../server/game/fakes.js';
import { aggregate } from '../../server/scoring/aggregate.js';
import { pickBand } from '../../server/scoring/decide.js';
import { accessFor, withTimeout } from '../../server/game/pipeline.js';
import { createAi } from '../../server/lib/ai.js';
import { ApiError } from '../../server/rules/http.js';

const TOKEN = 'review2-token-1234';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLIP = 'parsers combinators error spans resync behaviour detailed discussion '.repeat(4);
const TOPIC_CLIP = 'parsers';

async function start(over = {}, serverOpts = {}) {
  const mediaDir = mkdtempSync(join(tmpdir(), 'review2-media-'));
  const fake = createFakeDeps(over);
  const app = await createServer({
    adminToken: TOKEN, dbPath: serverOpts.dbPath || ':memory:', port: 0, mediaDir,
    ai: fake.ai, deps: fake.deps, sweepIntervalMs: 600_000, ...serverOpts,
  });
  if (serverOpts.dbPath) delete app._x;
  const close = async () => { await app.close(); rmSync(mediaDir, { recursive: true, force: true }); };
  return { app, fake, close, mediaDir };
}
async function jpost(app, path, body, ct = 'audio/webm', headers = {}) {
  const res = await fetch(app.url + path, { method: 'POST', headers: { 'content-type': ct, ...headers }, body });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function makeSession(app) {
  const r = await jpost(app, '/api/sessions', JSON.stringify({}));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.session_id;
}
async function doTopic(app, id) {
  const r = await jpost(app, `/api/sessions/${id}/topic`, TOPIC_CLIP);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
async function poll(app, id) {
  const res = await fetch(`${app.url}/api/sessions/${id}/result`);
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function pollUntil(app, id, pred, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const r = await poll(app, id);
    if (pred(r.body)) return r.body;
    if (Date.now() - t0 > ms) throw new Error(`pollUntil timeout, last=${JSON.stringify(r.body)}`);
    await sleep(20);
  }
}
const judgeOk = () => ({
  bluff_score: 10, verdict: 'credible', confidence: 0.9, access: 'granted', band: 'granted_strong',
  highlights: [], summary: 'ok', rule_scores: [], not_evaluated: [], claim_checks: [],
  injection: { detected: false, matches: [] },
  models: { transcribe: 't', fast: 'f', strong: 's' },
  usage: { calls: 1, input_tokens: 1, output_tokens: 1, audio_seconds: 1 },
  timings_ms: { extract: 1, transcribe: 1, claims: 1, rules: 1, total: 5 },
});

// ---------- #26 scoring: aggregate denominator edges (verified correct) ----------
test('aggregate: zero weights / no enabled / video-only / NaN -> finite 0, insufficient_data (no NaN->null)', () => {
  const cases = [
    aggregate({ rubricRules: [{ id: 'a', weight: 0, signal: 'transcript' }], rule_scores: [{ rule_id: 'a', score: 1, confidence: 1 }], wordCount: 500 }),
    aggregate({ rubricRules: [], rule_scores: [], wordCount: 500 }),
    aggregate({ rubricRules: [{ id: 'v', weight: 10, signal: 'video' }], rule_scores: [{ rule_id: 'v', score: 1, confidence: 1 }], wordCount: 500 }),
    aggregate({ rubricRules: [{ id: 'a', weight: NaN, signal: 'transcript' }], rule_scores: [{ rule_id: 'a', score: NaN, confidence: NaN }], wordCount: NaN }),
    aggregate({ rubricRules: [{ id: 'a', weight: -5, signal: 'transcript' }], rule_scores: [{ rule_id: 'a', score: 1, confidence: 1 }], wordCount: 500 }),
  ];
  for (const out of cases) {
    assert.equal(typeof out.bluff_score, 'number'); assert.ok(Number.isFinite(out.bluff_score));
    assert.equal(typeof out.confidence, 'number'); assert.ok(Number.isFinite(out.confidence));
    assert.equal(out.verdict, 'insufficient_data', JSON.stringify(out));
    assert.equal(JSON.parse(JSON.stringify(out)).confidence, out.confidence); // survives JSON (never null)
  }
});
test('pickBand (scoring/decide) is threshold-first at extremes', () => {
  const inj = { detected: false };
  assert.equal(pickBand({ bluff_score: 12, verdict: 'mixed', threshold: 10, injection: inj }), 'denied');
  assert.equal(pickBand({ bluff_score: 80, verdict: 'likely_larping', threshold: 99, injection: inj }), 'granted');
  assert.equal(pickBand({ bluff_score: 9.9, verdict: 'credible', threshold: 10, injection: inj }), 'granted_strong');
});
test('R2-01 fallback band uses the single scoring pickBand (threshold-first)', () => {
  const inj = { detected: false };
  const expected = new Map([['12,10', 'denied'], ['80,99', 'granted'], ['14.9,10', 'denied'], ['75,99', 'granted'], ['5,50', 'granted_strong'], ['80,50', 'denied_hard']]);
  for (const [score, th] of [[12, 10], [80, 99], [14.9, 10], [75, 99], [5, 50], [80, 50]]) {
    assert.equal(
      pickBand({ bluff_score: score, verdict: 'suspicious', threshold: th, injection: inj }),
      expected.get(`${score},${th}`),
      `score=${score} th=${th}`);
  }
});

// ---------- #27 ai.js timeouts ----------
test('ai: total deadline caps Retry-After sleep (no 30s hang)', async () => {
  const ai = createAi({
    apiKey: 'sk-test', retries: 2, backoffMs: 10, timeoutMs: 1000, totalTimeoutMs: 250,
    fetchImpl: async () => ({ ok: false, status: 429, headers: { get: () => '30' }, text: async () => '{"error":{"message":"slow down"}}' }),
  });
  const t0 = Date.now();
  await assert.rejects(ai.respond({ model: 'm', input: 'x' }));
  assert.ok(Date.now() - t0 < 15000, `elapsed ${Date.now() - t0}ms`);
});
test('ai: per-attempt timeout covers hung BODY read (fix verified)', async () => {
  const ai = createAi({
    apiKey: 'sk-test', retries: 0, timeoutMs: 60, totalTimeoutMs: 300,
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, text: () => new Promise(() => {}) }),
  });
  const t0 = Date.now();
  await assert.rejects(ai.respond({ model: 'm', input: 'x' }), (e) => e.code === 'timeout');
  assert.ok(Date.now() - t0 < 15000);
});
test('R2-05 ai: explicit Infinity timeouts must disable, not instantly time out', { todo: 'R2-05 parseTimeoutMs allows Infinity; setTimeout(Infinity) is clamped to ~1ms (TimeoutOverflowWarning) so every attempt instantly times out' }, async () => {
  // Deterministic (no wall-clock race): fake timers control every timeout
  // the client can schedule, and the fetch hangs forever. Flush microtasks
  // only, then advance the fake clock far past any real budget — with
  // timeouts correctly disabled nothing can fire, so the hanging fetch
  // simply has not answered. (Previously: Promise.race vs sleep(400),
  // which flaked yielding 'timeout' under CPU load.)
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const ai = createAi({
      apiKey: 'sk-test', retries: 0, timeoutMs: Infinity, totalTimeoutMs: Infinity,
      fetchImpl: () => new Promise(() => {}),
    });
    let settled = null;
    void ai.respond({ model: 'm', input: 'x' }).then(() => { settled = 'resolved'; }, (e) => { settled = e.code; });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(settled, null, 'hanging fetch must not have answered yet');
    mock.timers.tick(60_000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(settled, null, 'with no timeout configured a hanging fetch simply has not answered');
  } finally { mock.timers.reset(); }
});

// ---------- #28 withTimeout cancellation semantics ----------
test('withTimeout: late completion of the underlying step still runs in the background (characterisation)', async () => {
  let late = false;
  const step = (async () => { await sleep(120); late = true; return 'done'; })();
  await assert.rejects(withTimeout(step, 30, 'step'), /timed out/);
  assert.equal(late, false);
  { const t0 = Date.now(); while (!late && Date.now() - t0 < 15000) await sleep(10); }
  assert.equal(late, true); // nothing cancelled the work; only the race was abandoned
});

// ---------- #28 submit claim / rollback / queue ----------
test('submit saveBody failure rolls claim back to topic_done and retry succeeds', async () => {
  const { app, fake, close } = await start();
  try {
    const orig = fake.deps.saveBody; let failNext = false;
    fake.deps.saveBody = async (req, o) => { if (failNext) { failNext = false; throw new ApiError(400, 'validation_failed', 'bad clip', [{ field: '(body)', message: 'clip body is required' }]); } return orig(req, o); };
    const id = await makeSession(app); await doTopic(app, id);
    failNext = true;
    const bad = await jpost(app, `/api/sessions/${id}/submit`, CLIP);
    assert.equal(bad.status, 400);
    const row = app.db.prepare('SELECT status FROM sessions WHERE id=?').get(id);
    assert.equal(row.status, 'topic_done', 'claim must be rolled back');
    const ok = await jpost(app, `/api/sessions/${id}/submit`, CLIP);
    assert.equal(ok.status, 202);
    const done = await pollUntil(app, id, (b) => b.status === 'done' || b.status === 'error');
    assert.equal(done.status, 'done');
  } finally { await close(); }
});
test('queue_position/stage under concurrency 1 (verified)', async () => {
  let release; const gateP = new Promise((r) => { release = r; }); let judgeCalls = 0;
  const { app, close } = await start({
    judgeResult: async () => { judgeCalls++; if (judgeCalls === 1) await gateP; return judgeOk(); },
  }, { jobConcurrency: 1 });
  try {
    const s1 = await makeSession(app); await doTopic(app, s1);
    const s2 = await makeSession(app); await doTopic(app, s2);
    const s3 = await makeSession(app); await doTopic(app, s3);
    assert.equal((await jpost(app, `/api/sessions/${s1}/submit`, CLIP)).status, 202);
    assert.equal((await jpost(app, `/api/sessions/${s2}/submit`, CLIP)).status, 202);
    assert.equal((await jpost(app, `/api/sessions/${s3}/submit`, CLIP)).status, 202);
    await pollUntil(app, s1, (b) => b.stage === 'transcribing' || b.stage === 'judging', 15000);
    const p2 = (await poll(app, s2)).body; const p3 = (await poll(app, s3)).body;
    assert.equal(p2.stage, 'queued'); assert.equal(p2.queue_position, 1, JSON.stringify(p2));
    assert.equal(p3.stage, 'queued'); assert.equal(p3.queue_position, 2, JSON.stringify(p3));
    release();
    for (const s of [s1, s2, s3]) assert.equal((await pollUntil(app, s, (b) => b.status === 'done' || b.status === 'error')).status, 'done');
  } finally { release?.(); await close(); }
});
test('queue full on submit -> 503 busy and claim rolled back to topic_done (verified)', async () => {
  let release; const gateP = new Promise((r) => { release = r; }); let judgeCalls = 0;
  const { app, close } = await start({
    judgeResult: async () => { judgeCalls++; if (judgeCalls === 1) await gateP; return judgeOk(); },
  }, { jobConcurrency: 1, jobQueueMax: 1 });
  try {
    const s1 = await makeSession(app); await doTopic(app, s1);
    const s2 = await makeSession(app); await doTopic(app, s2);
    assert.equal((await jpost(app, `/api/sessions/${s1}/submit`, CLIP)).status, 202);
    await pollUntil(app, s1, (b) => b.stage === 'transcribing' || b.stage === 'judging', 15000);
    const busy = await jpost(app, `/api/sessions/${s2}/submit`, CLIP);
    assert.equal(busy.status, 503); assert.equal(busy.body.error, 'busy');
    assert.equal(app.db.prepare('SELECT status FROM sessions WHERE id=?').get(s2).status, 'topic_done');
    release();
    assert.equal((await pollUntil(app, s1, (b) => b.status === 'done' || b.status === 'error')).status, 'done');
  } finally { release?.(); await close(); }
});
test('step timeout: session -> error, late judge result does NOT overwrite with done (verified)', async () => {
  // Controllable gate instead of sleep(300)+sleep(450) wall-clock waits:
  // the judge completes exactly when released, whenever that is.
  let lateDone = false; let release; const gateP = new Promise((r) => { release = r; });
  const { app, close } = await start({
    judgeResult: async () => { await gateP; lateDone = true; return judgeOk(); },
  }, { stepTimeoutMs: 60, jobTimeoutMs: 5000 });
  try {
    const id = await makeSession(app); await doTopic(app, id);
    assert.equal((await jpost(app, `/api/sessions/${id}/submit`, CLIP)).status, 202);
    const err = await pollUntil(app, id, (b) => b.status === 'error' || b.status === 'done', 15000);
    assert.equal(err.status, 'error');
    assert.equal(lateDone, false, 'judge still gated at timeout');
    release();
    { const t0 = Date.now(); while (!lateDone && Date.now() - t0 < 15000) await sleep(10); }
    assert.equal(lateDone, true, 'underlying judge kept running after the timeout (background work)')
    assert.equal((await poll(app, id)).body.status, 'error', 'late result must not publish over error');
  } finally { release?.(); await close(); }
});
test('R2-04 step timeout should cancel/abandon background work, not just free the queue slot', { todo: 'R2-04 withTimeout is Promise.race only; no AbortSignal is passed to extract/transcribe/judge, so timed-out AI work continues (cost + overshoot past JOB_CONCURRENCY) and late file writes can resurrect deleted temp files' }, async () => {
  let lateDone = false; let release; const gateP = new Promise((r) => { release = r; });
  const { app, close } = await start({
    judgeResult: async () => { await gateP; lateDone = true; return judgeOk(); },
  }, { stepTimeoutMs: 60, jobTimeoutMs: 5000 });
  try {
    const id = await makeSession(app); await doTopic(app, id);
    assert.equal((await jpost(app, `/api/sessions/${id}/submit`, CLIP)).status, 202);
    await pollUntil(app, id, (b) => b.status === 'error', 15000);
    release(); // let the abandoned judge run to completion, whenever that is
    { const t0 = Date.now(); while (!lateDone && Date.now() - t0 < 15000) await sleep(10); }
    assert.equal(lateDone, false, 'timed-out step should have been cancelled');
  } finally { release?.(); await close(); }
});

// ---------- #28 processing-session lifecycle ----------
test('R2-02 expired processing session must reach a terminal state (sweeper/requireSession skip processing forever)', async () => {
  const { app, close } = await start();
  try {
    const id = await makeSession(app); await doTopic(app, id);
    app.db.prepare("UPDATE sessions SET status='processing', expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(id);
    const p = (await poll(app, id)).body;
    assert.equal(p.status, 'processing'); // characterisation of current behaviour
    await app.sweepNow();
    const row = app.db.prepare('SELECT status FROM sessions WHERE id=?').get(id);
    assert.equal(row, undefined, 'expired processing row should be swept/terminal');
  } finally { await close(); }
});
test('startup recovery marks leftover processing sessions error (intended case verified)', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'review2-db-')), 'test.db');
  const a = await start({}, { dbPath });
  const id = await makeSession(a.app); await doTopic(a.app, id);
  a.app.db.prepare("UPDATE sessions SET status='processing' WHERE id=?").run(id);
  await a.close(); // simulate process death with a job in flight
  const b = await start({}, { dbPath });
  try {
    const r = await poll(b.app, id);
    assert.equal(r.body.status, 'error', JSON.stringify(r.body));
  } finally { await b.close(); rmSync(join(dbPath, '..'), { recursive: true, force: true }); }
});

// ---------- #28 result-poll bucket separation (verified) ----------
test('result polling uses its own bucket, not the general limiter (verified)', async () => {
  const { app, close } = await start({}, {
    rateLimit: { limit: 2, windowMs: 60_000 }, resultRateLimit: { limit: 1000, windowMs: 60_000 },
  });
  try {
    const id = await makeSession(app); // general bucket: 1
    for (let i = 0; i < 5; i++) assert.equal((await poll(app, id)).status, 200);
    assert.equal((await jpost(app, '/api/sessions', JSON.stringify({}))).status, 201); // general: 2
    assert.equal((await jpost(app, '/api/sessions', JSON.stringify({}))).status, 429); // general exhausted
    assert.equal((await poll(app, id)).status, 200); // poll bucket unaffected
  } finally { await close(); }
});

// ---------- #28 before= tie-break (verified composite; legacy documented) ----------
test('reports before=ISO|session_id pages through created_at ties without skips (verified)', async () => {
  const { app, close } = await start();
  try {
    const scen = app.db.prepare('SELECT id FROM scenarios LIMIT 1').get().id;
    const ts = '2026-01-01T00:00:00.000Z';
    const insS = app.db.prepare("INSERT INTO sessions(id,scenario_id,rubric_version,status,created_at,expires_at,updated_at) VALUES(?,?,0,'done',?,?,?)");
    const insR = app.db.prepare("INSERT INTO reports(session_id,scenario_id,topic,created_at,rubric_version,bluff_score,verdict,confidence,access,review_line,report_json) VALUES(?,?,?,?,0,10,'credible',0.9,'granted','x','{}')");
    for (const sid of ['tie-a', 'tie-b', 'tie-c']) { insS.run(sid, scen, ts, '2999-01-01T00:00:00.000Z', ts); insR.run(sid, scen, 't', ts); }
    const H = { authorization: `Bearer ${TOKEN}` };
    const page1 = await (await fetch(`${app.url}/api/reports?limit=2`, { headers: H })).json();
    assert.deepEqual(page1.map((r) => r.session_id), ['tie-c', 'tie-b']);
    const page2 = await (await fetch(`${app.url}/api/reports?limit=2&before=${encodeURIComponent(ts + '|tie-b')}`, { headers: H })).json();
    assert.deepEqual(page2.map((r) => r.session_id), ['tie-a']);
    const legacy = await (await fetch(`${app.url}/api/reports?limit=2&before=${encodeURIComponent(ts)}`, { headers: H })).json();
    assert.deepEqual(legacy, [], 'legacy ISO-only cursor still skips tie rows (documented legacy behaviour)');
  } finally { await close(); }
});

// ---------- env parsing (#28) ----------
test('R2-06 negative JOB_TIMEOUT_MS env must not make every job time out', { todo: 'R2-06 routes.js:114 Number(env)||120000 passes negatives through; checkJobDeadline (routes.js:249) then fires immediately for every job. STEP_TIMEOUT_MS<0 likewise disables step timeouts (withTimeout ms<=0). Validate env as positive-or-default like config.parseTimeoutMs' }, async () => {
  const prev = process.env.JOB_TIMEOUT_MS; process.env.JOB_TIMEOUT_MS = '-5';
  try {
    const { app, close } = await start();
    try {
      const id = await makeSession(app); await doTopic(app, id);
      assert.equal((await jpost(app, `/api/sessions/${id}/submit`, CLIP)).status, 202);
      const done = await pollUntil(app, id, (b) => b.status === 'done' || b.status === 'error', 15000);
      assert.equal(done.status, 'done');
    } finally { await close(); }
  } finally { if (prev === undefined) delete process.env.JOB_TIMEOUT_MS; else process.env.JOB_TIMEOUT_MS = prev; }
});
