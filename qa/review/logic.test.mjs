// Code-review regression tests (docs/CODE-REVIEW.md).
// Passing tests pin behaviour that is CORRECT today. Tests marked { todo }
// assert the CORRECT behaviour for a confirmed bug on current code; they are
// expected to fail until the fix lands (suite stays green via `todo`).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aggregate } from '../../server/scoring/aggregate.js';
import { pickBand, decide, sanitizeTopic } from '../../server/scoring/decide.js';
import { sanitizeTopicLocal, wordCount } from '../../server/game/pipeline.js';
import { RateLimiter } from '../../server/game/limits.js';
import { createAi } from '../../server/lib/ai.js';
import { createServer } from '../../server/index.js';
import { createFakeDeps } from '../../server/game/fakes.js';

const TOKEN = 'test-token-1234';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Event-based waits with generous deadlines (resolve as soon as the condition
// holds) instead of fixed sleeps / fixed attempt counts that CPU load breaks.
async function waitFor(pred, ms = 15000, label = 'condition') {
  const t0 = Date.now();
  for (;;) {
    if (await pred()) return;
    if (Date.now() - t0 > ms) throw new Error(`waitFor(${label}) timed out after ${ms}ms`);
    await sleep(10);
  }
}
async function pollDone(s, id) {
  await waitFor(async () => (await s.get(`/api/sessions/${id}/result`)).json.status === 'done', 15000, 'result done');
}
const rule = (id, weight, signal = 'transcript') => ({ id, weight, signal });
const score = (rule_id, s, c) => ({ rule_id, score: s, confidence: c });

// ---------- aggregate: hand-calculated examples (PRD §8a) ----------
test('aggregate ex1: a w10 c1 s0.5, b w10 c0.5 s1 -> 66.7 / 0.75 / suspicious', () => {
  const out = aggregate({ rubricRules: [rule('a', 10), rule('b', 10)], rule_scores: [score('a', 0.5, 1), score('b', 1, 0.5)], wordCount: 120 });
  // by hand: 100*(10*1*0.5 + 10*0.5*1) / (10*1 + 10*0.5) = 100*10/15 = 66.7; conf = 15/20 = 0.75
  assert.equal(out.bluff_score, 66.7);
  assert.equal(out.confidence, 0.75);
  assert.equal(out.verdict, 'suspicious');
});

test('aggregate ex3: all rules video / none evaluated -> 0 / insufficient_data', () => {
  const out = aggregate({ rubricRules: [rule('vid', 5, 'video')], rule_scores: [score('vid', 1, 1)], wordCount: 500 });
  assert.equal(out.bluff_score, 0);
  assert.equal(out.confidence, 0);
  assert.equal(out.verdict, 'insufficient_data');
});

test('aggregate: sparse evidence must not read as full confidence (CR-01)', () => { // fixed in PR #26 (was todo)
  const rules = [rule('a', 10)]; for (let i = 1; i < 10; i++) rules.push(rule('r' + i, 10));
  const out = aggregate({ rubricRules: rules, rule_scores: [score('a', 0, 1)], wordCount: 200 });
  // PRD §8a as written: confidence = Σ(w·c)/Σ(w over enabled) = 10/100 = 0.1 -> insufficient_data
  assert.equal(out.confidence, 0.1);
  assert.equal(out.verdict, 'insufficient_data');
});

// ---------- band / threshold ----------
test('pickBand edges at default threshold 50 (correct today)', () => {
  const base = { verdict: 'suspicious', threshold: 50, injection: { detected: false } };
  assert.equal(pickBand({ ...base, bluff_score: 14.9 }), 'granted_strong');
  assert.equal(pickBand({ ...base, bluff_score: 15 }), 'granted');
  assert.equal(pickBand({ ...base, bluff_score: 50 }), 'denied');
  assert.equal(pickBand({ ...base, bluff_score: 75 }), 'denied_hard');
});

test('threshold below 15 must deny bluff_score >= threshold (CR-02)', () => { // fixed in PR #26 (was todo)
  const d = decide({ bluff_score: 12, verdict: 'mixed', threshold: 10, topic: 'chess', injection: false, sessionId: 's' });
  assert.equal(d.access, 'denied'); // PRD §8c: granted iff bluff_score < threshold
});

// ---------- sanitising / unicode ----------
test('sanitizeTopic must not split a surrogate pair at the 60-char cap (CR-13)', () => { // fixed in PR #26 (was todo)
  const s = sanitizeTopic('x'.repeat(59) + '😀😀😀');
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s), false);
});

test('pipeline sanitizeTopicLocal must strip {topic} braces like decide.sanitizeTopic (CR-13)', () => {
  assert.equal(sanitizeTopicLocal('{topic} is great').includes('{'), false);
});

test('wordCount: emoji/punctuation-only clip is not speech (CR-19)', () => {
  assert.equal(wordCount('😀 😀'), 0);
});

// ---------- rate limiter ----------
test('rate limiter: limit + retryAfter within a window (correct today)', () => {
  const rl = new RateLimiter({ limit: 3, windowMs: 1000 });
  const t0 = 1_000_000;
  assert.deepEqual([0, 100, 200].map((dt) => rl.check('ip', t0 + dt).ok), [true, true, true]);
  assert.equal(rl.check('ip', t0 + 300).ok, false);
});

test('rate limiter: no 2x burst across a fixed-window boundary (CR-12)', { todo: 'CR-12 STILL OPEN: server/game/limits.js:23-27 fixed window resets count at window boundary, allowing 2*limit straddling it (still fails 2026 fix wave)' }, () => {
  const rl = new RateLimiter({ limit: 3, windowMs: 1000 });
  const t0 = 1_000_000;
  const accepted = [];
  for (const dt of [200, 1000, 1100, 1200]) if (rl.check('ip', t0 + dt).ok) accepted.push(dt);
  assert.ok(accepted.filter((dt) => dt >= 200 && dt <= 1200).length <= 3);
});

// ---------- AI client timeout ----------
test('ai client: timeout covers response BODY read, not just headers (CR-08)', async () => { // fixed in PR #27 (was todo)
  // Deterministic (no wall-clock race): fake timers drive the client's 80ms
  // budget against a hung body read. (Previously: Promise.race vs sleep(400),
  // which flaked under CPU load — same pattern review2's R2-05 had.)
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const hangingFetch = async () => ({ ok: true, status: 200, headers: new Map(), text: () => new Promise(() => {}), json: async () => ({}) });
    const ai = createAi({ apiKey: 'sk-test-test', fetchImpl: hangingFetch, timeoutMs: 80, retries: 0 });
    let settled = null;
    void ai.respond({ model: 'm', input: 'hi' }).then(() => { settled = 'resolved'; }, (e) => { settled = 'rejected:' + e.code; });
    for (let i = 0; i < 200 && settled === null; i++) await Promise.resolve();
    assert.equal(settled, null, 'must still be pending before the budget elapses');
    mock.timers.tick(5000);
    for (let i = 0; i < 200 && settled === null; i++) await Promise.resolve();
    assert.equal(settled, 'rejected:timeout');
  } finally { mock.timers.reset(); }
});

// ---------- in-process server tests ----------
async function start(over = {}, serverOver = {}, dbPath = ':memory:') {
  const mediaDir = mkdtempSync(join(tmpdir(), 'larp-rev-'));
  const fake = createFakeDeps(over);
  const app = await createServer({ adminToken: TOKEN, dbPath, port: 0, mediaDir, ai: fake.ai, deps: fake.deps, ...serverOver });
  const postClip = async (p, text) => { const r = await fetch(app.url + p, { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: text }); return { status: r.status, json: await r.json().catch(() => ({})) }; };
  const get = async (p) => { const r = await fetch(app.url + p); return { status: r.status, json: await r.json().catch(() => ({})) }; };
  return { app, fake, mediaDir, postClip, get, async close() { await app.close(); rmSync(mediaDir, { recursive: true, force: true }); } };
}
async function newSession(s) {
  const r = await fetch(s.app.url + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  return (await r.json()).session_id;
}
const judgeOk = (delay = 0, extra = {}) => async () => {
  if (delay) await sleep(delay);
  return { bluff_score: 10, verdict: 'credible', confidence: 0.9, access: 'granted', band: 'granted_strong', review_line: 'in', highlights: [], summary: 's', rule_scores: [], not_evaluated: [], claim_checks: [], injection: { detected: false, matches: [] }, ...extra };
};

test('DELETE during processing: no resurrection, no report (correct today)', async () => {
  // Gate-based instead of sleep(60)+sleep(450) wall-clock waits: the judge is
  // provably in flight at DELETE time and provably settled afterwards (its
  // finally deletes the media files) whenever load lets it run.
  let entered = false; let release; const gateP = new Promise((r) => { release = r; });
  const s = await start({ judgeResult: async () => { entered = true; await gateP; return judgeOk(0)(); } });
  try {
    const id = await newSession(s);
    await s.postClip(`/api/sessions/${id}/topic`, 'chess');
    await s.postClip(`/api/sessions/${id}/submit`, 'chess expert words here now');
    await waitFor(() => entered, 15000, 'judge entered');
    assert.equal((await fetch(s.app.url + `/api/sessions/${id}`, { method: 'DELETE' })).status, 204);
    release();
    await waitFor(() => readdirSync(s.mediaDir).length === 0, 15000, 'media cleaned (job settled)');
    assert.equal(s.app.db.prepare('SELECT * FROM sessions WHERE id=?').get(id), undefined);
    assert.equal(s.app.db.prepare('SELECT COUNT(*) n FROM reports WHERE session_id=?').get(id).n, 0);
  } finally { release(); await s.close(); }
});

test('sequential second submit -> 409 already_submitted (correct today)', async () => {
  const s = await start({ judgeResult: judgeOk(80) });
  try {
    const id = await newSession(s);
    await s.postClip(`/api/sessions/${id}/topic`, 'chess');
    assert.equal((await s.postClip(`/api/sessions/${id}/submit`, 'chess expert words here now')).status, 202);
    const again = await s.postClip(`/api/sessions/${id}/submit`, 'chess expert words here now');
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'already_submitted');
    await pollDone(s, id);
  } finally { await s.close(); }
});

test('concurrent double submit: exactly one 202, one judging, one claim row (CR-05)', async () => {
  let judgeCalls = 0;
  const claim = { id: 'c1', claim: 'x', quote: 'x', type: 'world_fact', verdict: 'contradicted', confidence: 0.9, correction: '', rationale: 'r', model: 'm', escalated: false };
  const s = await start({ judgeResult: async () => { judgeCalls++; await sleep(120); return { bluff_score: 80, verdict: 'likely_larping', confidence: 0.9, access: 'denied', band: 'denied_hard', review_line: 'out', highlights: [], summary: 's', rule_scores: [], not_evaluated: [], claim_checks: [claim], injection: { detected: false, matches: [] } }; } });
  try {
    const id = await newSession(s);
    await s.postClip(`/api/sessions/${id}/topic`, 'chess');
    const [a, b] = await Promise.all([
      s.postClip(`/api/sessions/${id}/submit`, 'chess expert words here now'),
      s.postClip(`/api/sessions/${id}/submit`, 'chess expert words here now'),
    ]);
    await pollDone(s, id);
    assert.equal([a.status, b.status].filter((x) => x === 202).length, 1);
    assert.equal(judgeCalls, 1);
    assert.equal(s.app.db.prepare('SELECT COUNT(*) n FROM claim_checks WHERE session_id=?').get(id).n, 1);
  } finally { await s.close(); }
});

test('topic finishing after submit must not rewind done -> topic_done (CR-04)', async () => {
  let topic2Entered = false;
  const over = {
    transcribeClip: async ({ filePath }) => { const text = readFileSync(filePath, 'utf8'); if (text.includes('TOPIC2')) { topic2Entered = true; await sleep(400); } return { text, word_count: text.trim().split(/\s+/).length, latency_ms: 1 }; },
    judgeResult: judgeOk(60),
  };
  const s = await start(over);
  try {
    const id = await newSession(s);
    await s.postClip(`/api/sessions/${id}/topic`, 'chess');
    const topic2 = s.postClip(`/api/sessions/${id}/topic`, 'TOPIC2 topic');
    await waitFor(() => topic2Entered, 15000, 'topic2 transcribe entered');
    await s.postClip(`/api/sessions/${id}/submit`, 'chess expert words here now');
    await topic2;
    await pollDone(s, id);
    assert.equal(s.app.db.prepare('SELECT status FROM sessions WHERE id=?').get(id).status, 'done');
    assert.equal((await s.get(`/api/sessions/${id}/result`)).json.status, 'done');
  } finally { await s.close(); }
});

test('sweeper must not expire a session whose job is running (CR-07)', async () => {
  // Gate-based instead of sleep(320)+sleep(500): sweep only once the job is
  // provably running AND the (claim-extended) expiry has provably passed.
  let entered = false; let release; const gateP = new Promise((r) => { release = r; });
  const s = await start({ judgeResult: async () => { entered = true; await gateP; return judgeOk(0)(); } }, { sessionTtlMs: 250 });
  try {
    const id = await newSession(s);
    await s.postClip(`/api/sessions/${id}/topic`, 'chess');
    await s.postClip(`/api/sessions/${id}/submit`, 'chess expert words here now');
    await waitFor(() => entered, 15000, 'judge entered');
    await waitFor(() => { const row = s.app.db.prepare('SELECT expires_at FROM sessions WHERE id=?').get(id); return !!row && new Date(row.expires_at).getTime() <= Date.now(); }, 15000, 'session expiry passed');
    await s.app.sweepNow();
    assert.notEqual(s.app.db.prepare('SELECT * FROM sessions WHERE id=?').get(id), undefined, 'sweeper deleted a live processing session');
    release();
    await pollDone(s, id);
    assert.equal((await s.get(`/api/sessions/${id}/result`)).json.status, 'done');
  } finally { release(); await s.close(); }
});

test('restart: sessions left processing are recovered, not stuck (CR-03)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'larp-db-'));
  const dbPath = join(dir, 't.sqlite');
  const s1 = await start({}, {}, dbPath);
  const id = await newSession(s1);
  await s1.postClip(`/api/sessions/${id}/topic`, 'chess');
  s1.app.db.prepare("UPDATE sessions SET status='processing', larp_clip_path='/tmp/nope.ogg' WHERE id=?").run(id);
  await s1.close();
  const s2 = await start({}, {}, dbPath);
  try {
    const res = await s2.get(`/api/sessions/${id}/result`);
    assert.notEqual(res.json.status, 'processing');
  } finally { await s2.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('result after admin deletes the report must not say processing forever (CR-06)', async () => {
  const s = await start({ judgeResult: judgeOk(0) });
  try {
    const id = await newSession(s);
    await s.postClip(`/api/sessions/${id}/topic`, 'chess');
    await s.postClip(`/api/sessions/${id}/submit`, 'chess expert words here now');
    await pollDone(s, id);
    await fetch(s.app.url + `/api/reports/${id}`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + TOKEN } });
    const res = await s.get(`/api/sessions/${id}/result`);
    assert.notEqual(res.json.status, 'processing');
  } finally { await s.close(); }
});

test('sweeper eventually removes expired error sessions + transcripts (CR-11)', async () => {
  const s = await start({}, { sessionTtlMs: 100 });
  try {
    const id = await newSession(s);
    s.app.db.prepare("UPDATE sessions SET status='error', expires_at=? WHERE id=?").run(new Date(Date.now() - 1000).toISOString(), id);
    s.app.db.prepare("INSERT INTO transcripts(session_id,phase,text) VALUES(?,?,?)").run(id, 'larp', 'some transcript');
    await s.app.sweepNow();
    assert.equal(s.app.db.prepare('SELECT * FROM sessions WHERE id=?').get(id), undefined);
  } finally { await s.close(); }
});
