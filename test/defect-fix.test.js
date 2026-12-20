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

// ---------- CR-17 / CR-18 (agg-fix): flipped from todo to real tests ----------
test('CR-17: low-confidence FIRST duplicate blocks later valid score (first wins)', async () => {
  const { aggregate } = await import('../server/scoring/aggregate.js');
  const out = aggregate({ rubricRules: [{ id: 'a', weight: 10, signal: 'transcript' }], rule_scores: [{ rule_id: 'a', score: 0, confidence: 0.1 }, { rule_id: 'a', score: 1, confidence: 1 }], wordCount: 100 });
  assert.equal(out.bluff_score, 0);
  assert.equal(out.confidence, 0);
  assert.ok(out.not_evaluated.includes('a'));
});

test('CR-17b: zero-claim factual sentinel (score 0, confidence 0.2) is not evaluated', async () => {
  const { aggregate } = await import('../server/scoring/aggregate.js');
  const only = aggregate({ rubricRules: [{ id: 'factual-errors', weight: 20, signal: 'transcript' }], rule_scores: [{ rule_id: 'factual-errors', score: 0, confidence: 0.2 }], wordCount: 100 });
  assert.equal(only.bluff_score, 0);
  assert.equal(only.confidence, 0);
  assert.deepEqual(only.not_evaluated, ['factual-errors']);
  // A non-sentinel factual score (score > 0 at the same confidence) still counts.
  const mixed = aggregate({
    rubricRules: [{ id: 'a', weight: 10, signal: 'transcript' }, { id: 'factual-errors', weight: 20, signal: 'transcript' }],
    rule_scores: [{ rule_id: 'a', score: 1, confidence: 1 }, { rule_id: 'factual-errors', score: 0.5, confidence: 0.2 }],
    wordCount: 100,
  });
  assert.equal(mixed.bluff_score, 85.7); // 100*(10*1*1 + 20*0.2*0.5)/(10 + 4)
  assert.equal(mixed.confidence, 0.467); // 14/30
});

test('CR-18: evidence quoted from beyond the 50000-char safeTranscript cap must be dropped', async () => {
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

// ---------- SV-08: CF-Connecting-IP validation + global ceiling ----------
test('SV-08: clientIp validates IP literals and normalises forms', async () => {
  const { clientIp, normalizeIp } = await import('../server/game/limits.js');
  const mk = (peer, headers) => ({ socket: { remoteAddress: peer }, headers });
  assert.equal(clientIp(mk('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' })), '203.0.113.7');
  assert.equal(clientIp(mk('127.0.0.1', { 'cf-connecting-ip': 'not-an-ip' })), '127.0.0.1');
  assert.equal(clientIp(mk('127.0.0.1', { 'cf-connecting-ip': '1.2.3.4, 5.6.7.8' })), '127.0.0.1');
  assert.equal(clientIp(mk('127.0.0.1', { 'cf-connecting-ip': '::ffff:203.0.113.7' })), '203.0.113.7');
  assert.equal(clientIp(mk('::ffff:127.0.0.1', { 'cf-connecting-ip': '2001:DB8::1' })), '2001:db8::1');
  assert.equal(clientIp(mk('::1', { 'x-forwarded-for': '198.51.100.9, 10.0.0.1' })), '198.51.100.9');
  assert.equal(clientIp(mk('192.0.2.50', { 'cf-connecting-ip': '203.0.113.7' })), '192.0.2.50'); // non-loopback: never trusted
  assert.equal(normalizeIp('::FFFF:10.0.0.1'), '10.0.0.1');
  assert.equal(normalizeIp('[::1]'), null);
  assert.equal(normalizeIp('999.1.1.1'), null);
  assert.equal(normalizeIp(':::'), null);
});

test('SV-08: global (IP-independent) ceiling stops rotated-IP burn', () => {
  const rl = new RateLimiter({ limit: 2, windowMs: 60_000, globalLimit: 3 });
  const t0 = 5_000_000;
  assert.equal(rl.check('a', t0).ok, true);
  assert.equal(rl.check('a', t0 + 1).ok, true);
  assert.equal(rl.check('b', t0 + 2).ok, true); // fresh bucket, still under global ceiling
  const rotated = rl.check('c', t0 + 3); // fresh bucket but global ceiling hit
  assert.equal(rotated.ok, false);
  assert.ok(rotated.retryAfter >= 1);
  assert.equal(rl.check('c', t0 + 60_001).ok, true); // window slides, budget returns
});

test('SV-08: GLOBAL_EXPENSIVE_RATE_LIMIT env sets the global ceiling (default 10x per-IP)', () => {
  const t0 = 6_000_000;
  const saved = process.env.GLOBAL_EXPENSIVE_RATE_LIMIT;
  try {
    delete process.env.GLOBAL_EXPENSIVE_RATE_LIMIT;
    assert.equal(new RateLimiter({ limit: 20, windowMs: 1000 }).globalLimit, 200);
    process.env.GLOBAL_EXPENSIVE_RATE_LIMIT = '3';
    const rl = new RateLimiter({ limit: 100, windowMs: 60_000 });
    assert.equal(rl.globalLimit, 3);
    assert.deepEqual(['k1', 'k2', 'k3', 'k4'].map((k) => rl.check(k, t0).ok), [true, true, true, false]);
  } finally { if (saved === undefined) delete process.env.GLOBAL_EXPENSIVE_RATE_LIMIT; else process.env.GLOBAL_EXPENSIVE_RATE_LIMIT = saved; }
});

// ---------- SV-01 helper: admin auth-failure limiter ----------
test('SV-01: createAuthFailureLimiter locks after max failures, resets on success, slides by window', async () => {
  const { createAuthFailureLimiter } = await import('../server/game/limits.js');
  const lim = createAuthFailureLimiter({ max: 3, windowMs: 1000, lockMs: 5000 });
  const t0 = 7_000_000;
  assert.equal(lim.check('1.2.3.4', t0).ok, true);
  lim.recordFailure('1.2.3.4', t0);
  lim.recordFailure('1.2.3.4', t0 + 1);
  assert.equal(lim.check('1.2.3.4', t0 + 2).ok, true);
  lim.recordFailure('1.2.3.4', t0 + 3); // 3rd failure -> lock
  const locked = lim.check('1.2.3.4', t0 + 4);
  assert.equal(locked.ok, false);
  assert.ok(locked.retryAfter >= 4 && locked.retryAfter <= 5, `retryAfter=${locked.retryAfter}`);
  assert.equal(lim.check('5.6.7.8', t0 + 4).ok, true); // per-IP isolation
  assert.equal(lim.check('1.2.3.4', t0 + 4 + 5001).ok, true); // lock expired
  lim.recordFailure('1.2.3.4', t0 + 6000);
  lim.reset('1.2.3.4', t0 + 6001);
  lim.recordFailure('1.2.3.4', t0 + 6002);
  lim.recordFailure('1.2.3.4', t0 + 6003);
  assert.equal(lim.check('1.2.3.4', t0 + 6004).ok, true); // reset cleared the count
  lim.recordFailure('9.9.9.9', t0);
  lim.recordFailure('9.9.9.9', t0 + 2000); // first failure aged out of the window
  lim.recordFailure('9.9.9.9', t0 + 2001);
  assert.equal(lim.check('9.9.9.9', t0 + 2002).ok, true);
});

test('SV-01: auth failure limiter is memory-bounded', async () => {
  const { createAuthFailureLimiter } = await import('../server/game/limits.js');
  const lim = createAuthFailureLimiter({ max: 10, windowMs: 1000, lockMs: 1000 });
  const t0 = 8_000_000;
  for (let i = 0; i < 20_000; i++) lim.recordFailure('k' + i, t0);
  assert.ok(lim.buckets.size <= 10_000, `buckets=${lim.buckets.size}`);
  lim.prune(t0 + 5000);
  assert.equal(lim.buckets.size, 0);
});

// ---------- SV-09: sourcemaps + connect-src sanitizer ----------
test('SV-09: sanitizeConnectSrcExtra rejects *, data:, blob:, http wildcards, injection, non-https/wss', async () => {
  const { sanitizeConnectSrcExtra } = await import('../server/static.js');
  const origWarn = console.warn; const warnings = [];
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    assert.equal(sanitizeConnectSrcExtra('*'), '');
    assert.equal(sanitizeConnectSrcExtra('data:'), '');
    assert.equal(sanitizeConnectSrcExtra('blob:'), '');
    assert.equal(sanitizeConnectSrcExtra('http://api.example.com'), '');
    assert.equal(sanitizeConnectSrcExtra('http://*.example.com'), '');
    assert.equal(sanitizeConnectSrcExtra('https://*.example.com'), '');
    assert.equal(sanitizeConnectSrcExtra('ws://api.example.com'), '');
    assert.equal(sanitizeConnectSrcExtra('https://api.example.com;drop'), '');
    assert.equal(sanitizeConnectSrcExtra("https://api.example.com'"), '');
    assert.equal(sanitizeConnectSrcExtra('javascript:alert(1)'), '');
    assert.equal(sanitizeConnectSrcExtra('https://api.example.com/path'), '');
    assert.equal(sanitizeConnectSrcExtra('https://api.example.com:8443 wss://api.example.com'), 'https://api.example.com:8443 wss://api.example.com');
    assert.equal(sanitizeConnectSrcExtra('https://ok.example * http://bad.example'), 'https://ok.example');
  } finally { console.warn = origWarn; }
  assert.ok(warnings.length >= 1, 'invalid entries are logged');
});

test('SV-09: .map files are 404 unless SERVE_SOURCEMAPS=1', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const dist = mkdtempSync(join(tmpdir(), 'larp-sv09-'));
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><div id="root"></div>');
  writeFileSync(join(dist, 'assets', 'app.js.map'), '{"sourcesContent":["SECRET_SOURCE"]}');
  const savedEnv = process.env.SERVE_SOURCEMAPS; delete process.env.SERVE_SOURCEMAPS;
  let app;
  try {
    app = await createServer({ adminToken: 'test-token-1234', dbPath: ':memory:', port: 0, frontendDir: dist });
    const blocked = await fetch(app.url + '/assets/app.js.map');
    assert.equal(blocked.status, 404);
    assert.doesNotMatch(await blocked.text(), /SECRET_SOURCE/);
    process.env.SERVE_SOURCEMAPS = '1';
    const allowed = await fetch(app.url + '/assets/app.js.map');
    assert.equal(allowed.status, 200);
    assert.match(await allowed.text(), /SECRET_SOURCE/);
  } finally {
    if (savedEnv === undefined) delete process.env.SERVE_SOURCEMAPS; else process.env.SERVE_SOURCEMAPS = savedEnv;
    if (app) await app.close(); rmSync(dist, { recursive: true, force: true });
  }
});
