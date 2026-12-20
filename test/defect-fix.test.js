// Defect-fix wave: CR-10, CR-12, CR-14, CR-17, CR-18, SEC-12, SEC-13.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RateLimiter } from '../server/game/limits.js';
import { assertValidAdminToken, isStrictSecurity, RECOMMENDED_TOKEN_LENGTH } from '../server/auth.js';
import { createServer } from '../server/index.js';
import { createFakeDeps } from '../server/game/fakes.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- CR-12: sliding-window limiter ----------
test('CR-12: no 2x burst straddling a window boundary', () => {
  const rl = new RateLimiter({ limit: 3, windowMs: 1000 });
  const t0 = 1_000_000;
  const accepted = [];
  for (const dt of [200, 1000, 1100, 1200]) if (rl.check('ip', t0 + dt).ok) accepted.push(dt);
  // In any 1000ms sliding span at most `limit` may be accepted. The first
  // request at t0+200 is still inside the window at t0+1200, so at most
  // 2 more fit after it... total accepted in [200,1200] must be <= 3, and
  // specifically the t0+1000 request (2nd) + 1100 would be 3rd, 1200 is 4th.
  assert.ok(accepted.length <= 3, `accepted=${accepted}`);
  assert.deepEqual(accepted, [200, 1000, 1100]);
});

test('CR-12: sliding window frees slots exactly as old hits age out', () => {
  const rl = new RateLimiter({ limit: 2, windowMs: 1000 });
  const t0 = 2_000_000;
  assert.equal(rl.check('a', t0).ok, true);
  assert.equal(rl.check('a', t0 + 100).ok, true);
  assert.equal(rl.check('a', t0 + 200).ok, false);
  assert.ok(rl.check('a', t0 + 200).retryAfter >= 1);
  assert.equal(rl.check('a', t0 + 1001).ok, true); // first hit aged out
  assert.equal(rl.check('a', t0 + 1002).ok, false); // hits at +100 and +1001 remain
  assert.equal(rl.check('other', t0 + 1002).ok, true); // per-key isolation
});

test('CR-12: memory stays bounded (prune drops aged buckets/timestamps)', () => {
  const rl = new RateLimiter({ limit: 2, windowMs: 1000 });
  const t0 = 3_000_000;
  for (let i = 0; i < 50; i++) rl.check('k' + i, t0);
  rl.prune(t0 + 5000);
  assert.equal(rl.buckets.size, 0);
  // rejected hits are not stored, so a flooded key cannot grow its log
  const rl2 = new RateLimiter({ limit: 2, windowMs: 60_000 });
  for (let i = 0; i < 500; i++) rl2.check('flood', t0 + i);
  const b = rl2.buckets.get('flood');
  const stored = Array.isArray(b) ? b.length : (b.times?.length ?? b.count ?? 0);
  assert.ok(stored <= 2, `stored=${stored}`);
});

// ---------- CR-17 / CR-18: owned by judge-speed -> todo, precise ----------
test('CR-17: low-confidence FIRST duplicate blocks later valid score (first wins)', { todo: 'CR-17 (judge-speed/server/scoring/aggregate.js:70-79): evaluated set only on success, so a first duplicate with confidence<0.2 does not block a later valid duplicate. Expected per "first wins" comment: later duplicate ignored => bluff 0, confidence 0, rule in not_evaluated. Zero-claim factual sub-case also needs integrator decision (see docs/CODE-REVIEW.md CR-17).' }, async () => {
  const { aggregate } = await import('../server/scoring/aggregate.js');
  const out = aggregate({ rubricRules: [{ id: 'a', weight: 10, signal: 'transcript' }], rule_scores: [{ rule_id: 'a', score: 0, confidence: 0.1 }, { rule_id: 'a', score: 1, confidence: 1 }], wordCount: 100 });
  assert.equal(out.bluff_score, 0);
  assert.equal(out.confidence, 0);
  assert.ok(out.not_evaluated.includes('a'));
});

test('CR-18: evidence quoted from beyond the 50000-char safeTranscript cap must be dropped', { todo: 'CR-18 (judge-speed/server/scoring/rules.js validateRuleScores/scoreRules): evidence is checked with text.includes(quote) against the ORIGINAL transcript, but the model saw safeTranscript (marker-stripped, slice(0,50000)). A quote only present after char 50000 validates today yet was never seen by the model. Expected: evidence filtered against safeTranscript => [].' }, async () => {
  const { scoreRules } = await import('../server/scoring/rules.js');
  const tail = 'TAILQUOTE_ONLY_BEYOND_CAP';
  const transcript = 'x'.repeat(60000) + tail;
  const ai = { async respond() { return { json: { rule_scores: [{ rule_id: 'r1', score: 0.5, confidence: 0.9, reasoning: 'r', why_not_higher: '', why_not_lower: '', evidence: [{ quote: tail }] }], summary: 's' }, usage: { input_tokens: 1, output_tokens: 1 } }; } };
  const out = await scoreRules({ ai, transcript, topic: 'chess', rules: [{ id: 'r1', signal: 'transcript', weight: 10 }] });
  assert.deepEqual(out.rule_scores[0].evidence, []);
});

// ---------- SEC-13: admin-token length hardening (additive) ----------
test('SEC-13: <24-char token accepted non-strict but warns loudly; >=24 clean', () => {
  const warnings = [];
  assertValidAdminToken('test-token-1234', { env: {}, warn: (m) => warnings.push(m) }); // 15 chars, legacy test token
  assert.equal(RECOMMENDED_TOKEN_LENGTH, 24);
  assert.match(warnings.join('\n'), /WARNING.*ADMIN_TOKEN.*24|ADMIN_TOKEN.*24/);
  assert.doesNotMatch(warnings.join('\n'), /test-token-1234/); // never print the token
  assert.doesNotThrow(() => assertValidAdminToken('x'.repeat(24), { env: {}, warn: (m) => warnings.push(m) }));
  assert.doesNotThrow(() => assertValidAdminToken('12345678', { env: {} })); // old 8-char floor still accepted non-strict
  assert.throws(() => assertValidAdminToken('1234567', { env: {} }), /ADMIN_TOKEN/); // 8-char floor unchanged
});

test('SEC-13: strict mode (STRICT_SECURITY=1 or NODE_ENV=production) refuses <24 chars', () => {
  assert.equal(isStrictSecurity({ STRICT_SECURITY: '1' }), true);
  assert.equal(isStrictSecurity({ NODE_ENV: 'production' }), true);
  assert.equal(isStrictSecurity({}), false);
  assert.throws(() => assertValidAdminToken('test-token-1234', { env: { STRICT_SECURITY: '1' } }), /ADMIN_TOKEN.*24/);
  assert.throws(() => assertValidAdminToken('test-token-1234', { env: { NODE_ENV: 'production' } }), /ADMIN_TOKEN.*24/);
  assert.doesNotThrow(() => assertValidAdminToken('x'.repeat(24), { env: { NODE_ENV: 'production' } }));
});

// ---------- SEC-12: CORS default hardening (additive) ----------
test('SEC-12: STRICT_SECURITY with CORS_ORIGINS unset defaults same-origin-only (not *)', async () => {
  const mediaDir = mkdtempSync(join(tmpdir(), 'larp-sec12-'));
  const fake = createFakeDeps({});
  const savedCors = process.env.CORS_ORIGINS; delete process.env.CORS_ORIGINS;
  let app;
  try {
    app = await createServer({ adminToken: 'test-token-1234', dbPath: ':memory:', port: 0, mediaDir, ai: fake.ai, deps: fake.deps, strictSecurity: true });
    const r = await fetch(app.url + '/api/health', { headers: { Origin: 'https://evil.example' } });
    assert.equal(r.status, 200);
    assert.notEqual(r.headers.get('access-control-allow-origin'), '*');
  } finally { if (savedCors !== undefined) process.env.CORS_ORIGINS = savedCors; if (app) await app.close(); rmSync(mediaDir, { recursive: true, force: true }); }
});

test('SEC-12: non-strict default remains * (contract behaviour unchanged)', async () => {
  const mediaDir = mkdtempSync(join(tmpdir(), 'larp-sec12b-'));
  const fake = createFakeDeps({});
  const savedCors = process.env.CORS_ORIGINS; delete process.env.CORS_ORIGINS;
  let app;
  try {
    app = await createServer({ adminToken: 'test-token-1234', dbPath: ':memory:', port: 0, mediaDir, ai: fake.ai, deps: fake.deps });
    const r = await fetch(app.url + '/api/health', { headers: { Origin: 'https://evil.example' } });
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
  } finally { if (savedCors !== undefined) process.env.CORS_ORIGINS = savedCors; if (app) await app.close(); rmSync(mediaDir, { recursive: true, force: true }); }
});

// ---------- CR-14: verdict-input snapshot at submit time (db part) ----------
async function freshDb(dbPath = ':memory:') {
  const { openDatabase } = await import('../server/db.js');
  const { initGameDb } = await import('../server/game/db.js');
  const db = openDatabase(dbPath);
  initGameDb(db);
  return db;
}
function insertSession(db, id = 'sess-cr14') {
  const sc = db.prepare('SELECT id FROM scenarios LIMIT 1').get().id;
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO sessions(id,scenario_id,rubric_version,status,created_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?)`)
    .run(id, sc, 3, 'processing', now, now, now);
  return sc;
}

test('CR-14: snapshot captures threshold+templates+rubric_version and survives later changes + restart', async () => {
  const { snapshotVerdictInputs, getVerdictSnapshot, setThreshold, getThreshold } = await import('../server/game/db.js');
  const dir = mkdtempSync(join(tmpdir(), 'larp-cr14-'));
  let db;
  try {
    const dbPath = join(dir, 't.sqlite');
    db = await freshDb(dbPath);
    const scId = insertSession(db);
    setThreshold(db, 42);
    const before = db.prepare('SELECT templates_json FROM scenarios WHERE id=?').get(scId).templates_json;
    const snap = snapshotVerdictInputs(db, 'sess-cr14');
    assert.equal(snap.threshold, 42);
    assert.equal(snap.scenario_id, scId);
    assert.equal(snap.rubric_version, 3);
    assert.equal(JSON.stringify(snap.templates), JSON.stringify(JSON.parse(before)));
    // Later admin edits must not change the snapshotted verdict inputs.
    setThreshold(db, 99);
    db.prepare('UPDATE scenarios SET templates_json=? WHERE id=?').run('{"denied":["changed"]}', scId);
    db.close();
    // Restart recovery: reopening the same DB file preserves the snapshot.
    db = await freshDb(dbPath);
    assert.equal(getThreshold(db), 99);
    const restored = getVerdictSnapshot(db, 'sess-cr14');
    assert.equal(restored.threshold, 42);
    assert.equal(JSON.stringify(restored.templates), JSON.stringify(JSON.parse(before)));
    assert.equal(restored.rubric_version, 3);
  } finally { try { db?.close(); } catch {} rmSync(dir, { recursive: true, force: true }); }
});

test('CR-14: migration is backward compatible with a pre-existing (old-schema) DB', async () => {
  const { openDatabase } = await import('../server/db.js');
  const { initGameDb, snapshotVerdictInputs, getVerdictSnapshot } = await import('../server/game/db.js');
  const { readFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'larp-cr14-old-'));
  let db;
  try {
    const dbPath = join(dir, 'old.sqlite');
    db = openDatabase(dbPath);
    db.exec(readFileSync(join(import.meta.dirname, '..', 'contracts', 'game.sql'), 'utf8')); // old schema, no snapshot column
    assert.ok(!db.prepare("PRAGMA table_info(sessions)").all().some((r) => r.name === 'verdict_snapshot_json'));
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO scenarios(id,name,mission,script_json,templates_json,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run('old-sc', 'Old', 'm', '{"intro":"i","ask_topic":"a","start_larp":"s {topic}","thinking":"t","judging_lines":[]}', '{"denied":["d"]}', 1, now, now);
    db.prepare(`INSERT INTO sessions(id,scenario_id,rubric_version,status,created_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?)`)
      .run('sess-old', 'old-sc', 1, 'processing', now, now, now);
    db.close();
    db = openDatabase(dbPath);
    initGameDb(db); // guarded ADD COLUMN migration must not wipe existing rows
    assert.ok(db.prepare("PRAGMA table_info(sessions)").all().some((r) => r.name === 'verdict_snapshot_json'));
    assert.equal(db.prepare('SELECT scenario_id FROM sessions WHERE id=?').get('sess-old').scenario_id, 'old-sc');
    assert.equal(getVerdictSnapshot(db, 'sess-old'), null); // pre-migration rows: no snapshot yet
    assert.equal(snapshotVerdictInputs(db, 'sess-old').threshold, 50); // default threshold, works after migration
  } finally { try { db?.close(); } catch {} rmSync(dir, { recursive: true, force: true }); }
});

// ---------- CR-10: per-route request timeouts ----------
test('CR-10: routeTimeoutMs classifies upload vs streaming vs default routes', async () => {
  const { routeTimeoutMs } = await import('../server/index.js');
  assert.equal(routeTimeoutMs('/api/health', {}), 30_000);
  assert.equal(routeTimeoutMs('/api/sessions', {}), 30_000);
  assert.equal(routeTimeoutMs('/api/sessions/abc/topic', {}), 120_000);
  assert.equal(routeTimeoutMs('/api/sessions/abc/submit', {}), 120_000);
  assert.equal(routeTimeoutMs('/api/sessions/abc/speak', {}), 180_000);
  assert.equal(routeTimeoutMs('/api/sessions/abc/topic', { requestTimeoutMs: 100, uploadRequestTimeoutMs: 5000 }), 5000);
  assert.equal(routeTimeoutMs('/api/health', { requestTimeoutMs: 100 }), 100);
});

test('CR-10: slow synchronous /topic is not cut by the (tiny) default request budget', async () => {
  const { readFile } = await import('node:fs/promises');
  const mediaDir = mkdtempSync(join(tmpdir(), 'larp-cr10-'));
  const fake = createFakeDeps({
    transcribeClip: async ({ filePath }) => { await sleep(350); const text = await readFile(filePath, 'utf8'); return { text, word_count: text.trim().split(/\s+/).length, latency_ms: 350 }; },
  });
  fake.deps.generateGreeting = async () => 'What topic tonight?';
  let app;
  try {
    app = await createServer({ adminToken: 'test-token-1234', dbPath: ':memory:', port: 0, mediaDir, ai: fake.ai, deps: fake.deps, greetingPoolSize: 0, requestTimeoutMs: 120, uploadRequestTimeoutMs: 5000 });
    assert.equal(app.server.headersTimeout, 15_000); // slowloris header bound stays low
    const cr = await fetch(app.url + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(cr.status, 201);
    const { session_id } = await cr.json();
    const t0 = Date.now();
    const tr = await fetch(`${app.url}/api/sessions/${session_id}/topic`, { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: 'chess deep strategy' });
    assert.equal(tr.status, 200, `topic status=${tr.status}`);
    assert.ok(Date.now() - t0 >= 300);
  } finally { if (app) await app.close(); rmSync(mediaDir, { recursive: true, force: true }); }
});

test('CR-10: slow streaming speak is not cut by the (tiny) default request budget', async () => {
  const mediaDir = mkdtempSync(join(tmpdir(), 'larp-cr10s-'));
  const fake = createFakeDeps({ ttsSynthesize: async () => { await sleep(350); return Buffer.from([0xff, 0xfb, 0x90, 0x00, 65, 66]); } });
  fake.deps.generateGreeting = async () => 'What topic tonight?';
  let app;
  try {
    app = await createServer({ adminToken: 'test-token-1234', dbPath: ':memory:', port: 0, mediaDir, ai: fake.ai, deps: fake.deps, greetingPoolSize: 0, requestTimeoutMs: 120, streamTimeoutMs: 5000 });
    const cr = await fetch(app.url + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const { session_id } = await cr.json();
    const sr = await fetch(`${app.url}/api/sessions/${session_id}/speak`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'greeting' }) });
    assert.equal(sr.status, 200, `speak status=${sr.status}`);
    const buf = Buffer.from(await sr.arrayBuffer());
    assert.ok(buf.length > 0);
  } finally { if (app) await app.close(); rmSync(mediaDir, { recursive: true, force: true }); }
});
