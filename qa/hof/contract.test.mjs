// qa/hof/contract.test.mjs — black-box PRD §6 conformance.
// Default: boots qa/hof/fake-api.mjs in-process (ephemeral port).
// Real server: HOF_BASE_URL=http://127.0.0.1:PORT HOF_ADMIN_TOKEN=... node --test qa/hof/contract.test.mjs
//   (tests needing the fake-only seeding hook SKIP honestly when it is absent).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeHofServer } from './fake-api.mjs';
import { makeTinyJpeg, makeExifJpeg, makeOversizePng, makePolyglot, makeBombPngHeader, makeValidPng } from './fixtures.mjs';

const EXTERNAL = process.env.HOF_BASE_URL || '';
const ADMIN = process.env.HOF_ADMIN_TOKEN || 'hof-test-admin-token';
let fake = null, BASE = EXTERNAL.replace(/\/$/, '');
before(async () => {
  if (!BASE) { fake = createFakeHofServer({ enabled: true, settings: { per_ip_daily_cap: 100000 } }); BASE = 'http://127.0.0.1:' + await fake.listen(0); }
});
after(async () => { if (fake) await fake.close(); });

async function req(method, path, { body, headers = {}, raw } = {}) {
  const res = await fetch(BASE + path, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text, headers: res.headers };
}
const admin = { Authorization: 'Bearer ' + ADMIN };
async function seedSession(fields = {}) {
  const r = await req('POST', '/__hof_test__/sessions', { body: fields });
  if (r.status === 404) return null;
  assert.equal(r.status, 201, r.text);
  return r.json;
}
async function eligibleSession(t, fields = {}) {
  const s = await seedSession({ access: 'granted', score: 90, required: 50, decision_reason: 'score', ...fields });
  if (!s) { t.skip('fake seeding hook unavailable on this server (HOF_BASE_URL mode)'); return null; }
  return s;
}
async function createEntry(t, fields = {}, consent = { display: true, photo: false, age18: false }) {
  const s = await eligibleSession(t, fields);
  if (!s) return null;
  const r = await req('POST', '/api/hof/entries', { body: { session_id: s.session_id, claim: s.claim, consent } });
  assert.equal(r.status, 201, r.text);
  return { ...r.json, session_id: s.session_id, claim: s.claim };
}

test('flag OFF: all HoF routes 404, /result golden shape unchanged (no hof key)', async (t) => {
  if (EXTERNAL) return t.skip('flag-off needs a controllable server instance');
  const off = createFakeHofServer({ enabled: false }); const port = await off.listen(0); const b = 'http://127.0.0.1:' + port;
  try {
    const s = off.newSession({ access: 'granted', score: 90 });
    const result = await (await fetch(b + '/api/sessions/' + s.id + '/result')).json();
    assert.deepEqual(Object.keys(result).sort(), ['access', 'highlights', 'required', 'review_line', 'score', 'status'], 'golden /result keys');
    for (const [method, path] of [['GET', '/api/hof'], ['GET', '/api/hof/stats'], ['POST', '/api/hof/entries'], ['GET', '/api/admin/hof/settings'], ['PUT', '/api/sessions/' + s.id + '/player']]) {
      const r = await fetch(b + path, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
      assert.equal(r.status, 404, method + ' ' + path);
      assert.equal((await r.json()).error, 'not_found');
    }
  } finally { await off.close(); }
});

test('PUT player: sanitisation (NFKC/markup/bidi/zw/NUL/digit-runs), title-case, blocklist', async (t) => {
  const s = await eligibleSession(t); if (!s) return;
  const cases = [
    ['PRIYA SHARMA', { name: 'Priya Sharma', flagged: false }],
    ['priya sharma', { name: 'Priya Sharma', flagged: false }],
    ['<b>Priya</b>', { name: 'Priya', flagged: false }], // markup stripped
    ['<script>x</script>Al', null], // >24 raw or stripped clean — never raw markup
    ['Priya\u202e\u200b\u0000X', null],
    ['call 123456789 now', null], // digit run removed
    ['spam casino king', { name: 'Mystery Guest', flagged: true }],
    ['admin', { name: 'Mystery Guest', flagged: true }],
    ['😀ok', null],
  ];
  for (const [input, expect] of cases) {
    const r = await req('PUT', '/api/sessions/' + s.session_id + '/player', { body: { name: input } });
    assert.equal(r.status, 200, input + ' -> ' + r.text);
    assert.equal(typeof r.json.spoken_name, 'string');
    assert.equal(typeof r.json.flagged, 'boolean');
    assert.ok(!r.json.name.includes('<'), 'no markup in name: ' + input);
    assert.ok(!/[\0-\x1f\u200b-\u200f\u202a-\u202e\ufeff]/.test(r.json.name), 'no ctrl/bidi/zw in name');
    if (expect) assert.deepEqual({ name: r.json.name, flagged: r.json.flagged }, expect, input);
  }
  const long = await req('PUT', '/api/sessions/' + s.session_id + '/player', { body: { name: 'x'.repeat(40) } });
  assert.equal(long.status, 400); assert.equal(long.json.error, 'validation_failed');
  const empty = await req('PUT', '/api/sessions/' + s.session_id + '/player', { body: { name: '' } });
  assert.equal(empty.status, 400);
  const missing = await req('PUT', '/api/sessions/nope/player', { body: { name: 'Priya' } });
  assert.equal(missing.status, 404);
});

test('POST session name (raw audio): shape, confidence range, empty 400, oversize 413', async (t) => {
  const s = await eligibleSession(t); if (!s) return;
  const ok = await req('POST', '/api/sessions/' + s.session_id + '/name', { raw: Buffer.from('fake-audio-bytes'), headers: { 'Content-Type': 'audio/webm' } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(typeof ok.json.heard, 'string'); assert.equal(typeof ok.json.name, 'string');
  assert.ok(ok.json.confidence >= 0 && ok.json.confidence <= 1);
  const empty = await req('POST', '/api/sessions/' + s.session_id + '/name', { raw: Buffer.alloc(0) });
  assert.equal(empty.status, 400);
  const big = await req('POST', '/api/sessions/' + s.session_id + '/name', { raw: Buffer.alloc(1024 * 1024 + 10, 0x41) });
  assert.equal(big.status, 413, big.text.slice(0, 120));
});

test('/result hof block: eligible / denied / low-score / injection / no-speech / stale', async (t) => {
  const table = [
    [{}, true], [{ access: 'denied' }, false], [{ score: 60 }, false],
    [{ injection: true }, false], [{ no_speech: true }, false],
    [{ decision_reason: 'other' }, false], [{ age_ms: 20 * 60 * 1000 }, false], [{ score: 65 }, true],
  ];
  for (const [fields, exp] of table) {
    const s = await seedSession({ access: 'granted', score: 90, ...fields });
    if (!s) return t.skip('hook unavailable');
    const r = await req('GET', '/api/sessions/' + s.session_id + '/result');
    assert.equal(r.status, 200);
    assert.equal(r.json.hof?.eligible, exp, JSON.stringify(fields) + ' -> ' + r.text);
    assert.equal(typeof r.json.hof.min_score, 'number');
    if (exp) assert.equal(typeof r.json.hof.claim, 'string'); else assert.equal(r.json.hof.claim, undefined);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
});

test('entry create: text auto-approved, photo pending, owner_token once, shapes', async (t) => {
  const text = await createEntry(t, { score: 88 }); if (!text) return;
  assert.equal(text.status, 'approved'); assert.equal(text.photo_upload, false);
  assert.match(text.entry_id, /^hof_/); assert.ok(text.owner_token.length >= 20); assert.ok(Number.isInteger(text.rank_estimate));
  const photo = await createEntry(t, { score: 91 }, { display: true, photo: true, age18: true }); if (!photo) return;
  assert.equal(photo.status, 'pending'); assert.equal(photo.photo_upload, true);
});

test('entry create: consent validation, wrong claim, unknown session', async (t) => {
  const s = await eligibleSession(t); if (!s) return;
  for (const [body, status, code] of [
    [{ session_id: s.session_id, claim: s.claim }, 400, 'validation_failed'],
    [{ session_id: s.session_id, claim: s.claim, consent: { display: false, photo: false, age18: false } }, 400, 'validation_failed'],
    [{ session_id: s.session_id, claim: s.claim, consent: { display: true, photo: true, age18: false } }, 400, 'validation_failed'],
    [{ session_id: s.session_id, claim: 'wrong-claim', consent: { display: true, photo: false, age18: false } }, 403, 'not_eligible'],
    [{ session_id: 'nope', claim: 'x', consent: { display: true, photo: false, age18: false } }, 404, 'not_found'],
  ]) {
    const r = await req('POST', '/api/hof/entries', { body });
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 80) + ' -> ' + r.text);
    assert.equal(r.json.error, code);
  }
});

test('entry create: ineligible sessions 403 (denied/low/injection/no-speech/stale)', async (t) => {
  for (const fields of [{ access: 'denied' }, { score: 40 }, { injection: true }, { no_speech: true }, { age_ms: 16 * 60 * 1000 }]) {
    const s = await seedSession({ access: 'granted', score: 90, ...fields });
    if (!s) return t.skip('hook unavailable');
    const r = await req('POST', '/api/hof/entries', { body: { session_id: s.session_id, claim: s.claim, consent: { display: true, photo: false, age18: false } } });
    assert.equal(r.status, 403, JSON.stringify(fields));
    assert.equal(r.json.error, 'not_eligible');
  }
});

test('claim single-use: sequential 409 and concurrent exactly-one-201', async (t) => {
  const s = await eligibleSession(t); if (!s) return;
  const body = { session_id: s.session_id, claim: s.claim, consent: { display: true, photo: false, age18: false } };
  const [a, b] = await Promise.all([req('POST', '/api/hof/entries', { body }), req('POST', '/api/hof/entries', { body })]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409], a.text + ' / ' + b.text);
  const again = await req('POST', '/api/hof/entries', { body });
  assert.equal(again.status, 409); assert.equal(again.json.error, 'conflict');
});

test('photo upload: token, consent, mime mismatch, oversize, polyglot, bomb, non-image', async (t) => {
  const e = await createEntry(t, { score: 95 }, { display: true, photo: true, age18: true }); if (!e) return;
  const url = '/api/hof/entries/' + e.entry_id + '/photo';
  const noTok = await req('POST', url, { raw: makeTinyJpeg(), headers: { 'Content-Type': 'image/jpeg' } });
  assert.ok([401, 403].includes(noTok.status), 'no token -> ' + noTok.status);
  const ok = await req('POST', url, { raw: makeValidPng(), headers: { 'Content-Type': 'image/png', 'X-Owner-Token': e.owner_token } });
  assert.equal(ok.status, 200, ok.text); assert.equal(ok.json.photo_url, '/api/hof/photos/' + e.entry_id + '.jpg');
  const mismatch = await req('POST', url, { raw: makeTinyJpeg(), headers: { 'Content-Type': 'image/png', 'X-Owner-Token': e.owner_token } });
  assert.equal(mismatch.status, 415);
  const over = await req('POST', url, { raw: makeOversizePng(), headers: { 'Content-Type': 'image/png', 'X-Owner-Token': e.owner_token } });
  assert.equal(over.status, 413, over.text.slice(0, 150));
  const poly = await req('POST', url, { raw: makePolyglot(), headers: { 'Content-Type': 'image/jpeg', 'X-Owner-Token': e.owner_token } });
  assert.ok(poly.status >= 400, 'polyglot rejected or neutralised, got ' + poly.status);
  const bomb = await req('POST', url, { raw: makeBombPngHeader(), headers: { 'Content-Type': 'image/png', 'X-Owner-Token': e.owner_token } });
  assert.ok(bomb.status >= 400, 'bomb header rejected, got ' + bomb.status);
  const text = await req('POST', url, { raw: Buffer.from('<html>hi</html>'), headers: { 'Content-Type': 'image/jpeg', 'X-Owner-Token': e.owner_token } });
  assert.ok(text.status >= 400);
  // entry without photo consent cannot upload
  const noConsent = await createEntry(t, { score: 96 }); if (!noConsent) return;
  const r = await req('POST', '/api/hof/entries/' + noConsent.entry_id + '/photo', { raw: makeTinyJpeg(), headers: { 'Content-Type': 'image/jpeg', 'X-Owner-Token': noConsent.owner_token } });
  assert.equal(r.status, 400);
});

test('photo served only after approval; EXIF stripped; nosniff + immutable cache', async (t) => {
  const e = await createEntry(t, { score: 97 }, { display: true, photo: true, age18: true }); if (!e) return;
  await req('POST', '/api/hof/entries/' + e.entry_id + '/photo', { raw: makeExifJpeg(), headers: { 'Content-Type': 'image/jpeg', 'X-Owner-Token': e.owner_token } });
  const before = await fetch(BASE + '/api/hof/photos/' + e.entry_id + '.jpg');
  assert.equal(before.status, 404, 'pending photo must not be served');
  const appr = await req('POST', '/api/admin/hof/' + e.entry_id + '/approve', { body: {}, headers: admin });
  assert.equal(appr.status, 200, appr.text);
  const after = await fetch(BASE + '/api/hof/photos/' + e.entry_id + '.jpg');
  assert.equal(after.status, 200);
  assert.equal(after.headers.get('x-content-type-options'), 'nosniff');
  assert.match(after.headers.get('cache-control') || '', /max-age=3600/);
  assert.match(after.headers.get('cache-control') || '', /immutable/);
  const bytes = Buffer.from(await after.arrayBuffer());
  assert.ok(!bytes.includes(Buffer.from('GPS-MARKER')), 'GPS marker stripped');
  assert.ok(!bytes.includes(Buffer.from('Exif')), 'EXIF stripped');
});

test('list: shape, approved-only, ranks/ties dense, pagination cursor, boards, ETag/304, cache headers', async (t) => {
  const a = await createEntry(t, { score: 80 }); const b = await createEntry(t, { score: 80 }); const c = await createEntry(t, { score: 70 });
  if (!a || !b || !c) return;
  const list = await req('GET', '/api/hof?board=alltime&limit=100');
  assert.equal(list.status, 200); assert.equal(list.headers.get('cache-control'), 'public, max-age=10');
  assert.ok(list.headers.get('etag'));
  const byId = Object.fromEntries(list.json.entries.map((x) => [x.id, x]));
  assert.ok(byId[a.entry_id] && byId[b.entry_id] && byId[c.entry_id], 'all three approved text entries listed');
  assert.equal(byId[a.entry_id].rank, byId[b.entry_id].rank, 'tie shares dense rank');
  assert.ok(byId[c.entry_id].rank > byId[a.entry_id].rank);
  const keys = ['id', 'rank', 'display_name', 'topic', 'score', 'required', 'review_line', 'photo_url', 'avatar_seed', 'scenario', 'is_seed', 'created_at'];
  for (const k of keys) assert.ok(k in byId[a.entry_id], 'entry key ' + k);
  // pagination walk covers list without duplicates
  const seen = []; let cursor = null; let pages = 0;
  do {
    const r = await req('GET', '/api/hof?limit=2' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    assert.equal(r.status, 200); seen.push(...r.json.entries.map((x) => x.id)); cursor = r.json.next_cursor; pages++;
    assert.ok(pages < 50);
  } while (cursor);
  assert.equal(new Set(seen).size, seen.length, 'no duplicates across pages');
  assert.ok(seen.length >= 3);
  const badCursor = await req('GET', '/api/hof?cursor=garbage!!!');
  assert.equal(badCursor.status, 400);
  const badBoard = await req('GET', '/api/hof?board=nope');
  assert.equal(badBoard.status, 400);
  const etag = list.headers.get('etag');
  const notMod = await fetch(BASE + '/api/hof?board=alltime&limit=100', { headers: { 'If-None-Match': etag } });
  assert.equal(notMod.status, 304);
  for (const board of ['week', 'today']) {
    const r = await req('GET', '/api/hof?board=' + board);
    assert.equal(r.status, 200); assert.ok(r.json.entries.some((x) => x.id === a.entry_id), board + ' includes fresh entry');
  }
  const stats = await req('GET', '/api/hof/stats');
  assert.equal(stats.json.enabled, true); assert.ok(stats.json.total >= 3); assert.ok(stats.json.top_score >= 80);
  const one = await req('GET', '/api/hof/' + a.entry_id);
  assert.equal(one.status, 200); assert.equal(one.json.id, a.entry_id);
});

test('owner delete: wrong token 403, correct token 204, then gone', async (t) => {
  const e = await createEntry(t, { score: 85 }); if (!e) return;
  const bad = await req('DELETE', '/api/hof/entries/' + e.entry_id, { headers: { 'X-Owner-Token': 'wrong' } });
  assert.equal(bad.status, 403);
  const good = await req('DELETE', '/api/hof/entries/' + e.entry_id, { headers: { 'X-Owner-Token': e.owner_token } });
  assert.equal(good.status, 204);
  const gone = await req('GET', '/api/hof/' + e.entry_id);
  assert.equal(gone.status, 404);
});

test('admin: auth 401, settings GET/PUT validation, approve/reject/remove, seed/purge, export CSV no photos', async (t) => {
  const noAuth = await req('GET', '/api/admin/hof/settings');
  assert.equal(noAuth.status, 401);
  const badAuth = await req('GET', '/api/admin/hof/settings', { headers: { Authorization: 'Bearer wrong' } });
  assert.equal(badAuth.status, 401);
  const settings = await req('GET', '/api/admin/hof/settings', { headers: admin });
  assert.equal(settings.status, 200);
  for (const k of ['enabled', 'min_score', 'board_size', 'photo_review', 'auto_approve_text', 'retention_days', 'per_ip_daily_cap', 'name_blocklist']) assert.ok(k in settings.json, k);
  const badPut = await req('PUT', '/api/admin/hof/settings', { body: { nope: 1 }, headers: admin });
  assert.equal(badPut.status, 400);
  const badScore = await req('PUT', '/api/admin/hof/settings', { body: { min_score: 999 }, headers: admin });
  assert.equal(badScore.status, 400);
  const e = await createEntry(t, { score: 93 }, { display: true, photo: true, age18: true }); if (!e) return;
  const rej = await req('POST', '/api/admin/hof/' + e.entry_id + '/reject', { body: { reason: 'test' }, headers: admin });
  assert.equal(rej.status, 200); assert.equal(rej.json.status, 'rejected');
  const rem = await req('POST', '/api/admin/hof/' + e.entry_id + '/remove', { body: { reason: 'test2' }, headers: admin });
  assert.equal(rem.status, 200); assert.equal(rem.json.status, 'removed');
  const seed = await req('POST', '/api/admin/hof/seed', { body: { count: 3 }, headers: admin });
  assert.ok([200, 201].includes(seed.status), seed.text);
  const list = await req('GET', '/api/hof?limit=100');
  assert.ok(list.json.entries.some((x) => x.is_seed), 'seed entries visible & flagged');
  const exp = await fetch(BASE + '/api/admin/hof/export', { headers: admin });
  assert.equal(exp.status, 200); assert.match(exp.headers.get('content-type') || '', /text\/csv/);
  const csv = await exp.text();
  assert.ok(!csv.includes('photo_url') && !csv.toLowerCase().includes('.jpg'), 'export carries no photo references');
  const purge = await req('DELETE', '/api/admin/hof/seed', { headers: admin });
  assert.equal(purge.status, 200);
  const afterPurge = await req('GET', '/api/hof?limit=100');
  assert.ok(!afterPurge.json.entries.some((x) => x.is_seed), 'seed purged');
});

test('admin throttle: repeated bad auth from one IP -> 429', async (t) => {
  if (EXTERNAL) return t.skip('throttle test uses fake XFF bucketing');
  let last = null;
  for (let i = 0; i < 7; i++) last = await req('GET', '/api/admin/hof/settings', { headers: { Authorization: 'Bearer wrong', 'X-Forwarded-For': '9.9.9.9' } });
  assert.equal(last.status, 429, 'expected throttle, got ' + last.status + ' ' + last.text);
});

test('no PII/hashes leak to non-admin (list/detail/stats/admin-list shapes)', async (t) => {
  const e = await createEntry(t, { score: 89 }); if (!e) return;
  for (const path of ['/api/hof?limit=100', '/api/hof/' + e.entry_id, '/api/hof/stats']) {
    const r = await req('GET', path);
    const blob = JSON.stringify(r.json);
    for (const leak of ['ip_hash', 'owner_token_hash', 'claim_hash', 'owner_token', '"session_id"']) assert.ok(!blob.includes(leak), path + ' leaks ' + leak);
    assert.ok(!blob.includes(e.owner_token), path + ' leaks owner token value');
  }
  const adm = await req('GET', '/api/admin/hof?limit=5', { headers: admin });
  const blob = JSON.stringify(adm.json);
  for (const leak of ['ip_hash', 'owner_token_hash', 'claim_hash', '"owner_token"']) assert.ok(!blob.includes(leak), 'admin list leaks ' + leak);
});

test('hostile inputs: JSON bomb 413, XSS name stored escaped-free, very long display_name 400', async (t) => {
  const bomb = await req('POST', '/api/hof/entries', { raw: Buffer.alloc(200 * 1024, 0x61), headers: { 'Content-Type': 'application/json' } });
  assert.ok([400, 413].includes(bomb.status), 'JSON bomb rejected, got ' + bomb.status);
  const s = await eligibleSession(t); if (!s) return;
  const r = await req('POST', '/api/hof/entries', { body: { session_id: s.session_id, claim: s.claim, display_name: '<img src=x onerror=alert(1)>', consent: { display: true, photo: false, age18: false } } });
  // display_name >24 chars or sanitised to safe; either way no raw markup if created
  if (r.status === 201) {
    const one = await req('GET', '/api/hof/' + r.json.entry_id);
    assert.ok(!one.json.display_name.includes('<img'), 'XSS display name not stored raw');
  } else assert.equal(r.status, 400, r.text);
  const s2 = await eligibleSession(t); if (!s2) return;
  const longName = await req('POST', '/api/hof/entries', { body: { session_id: s2.session_id, claim: s2.claim, display_name: 'x'.repeat(100), consent: { display: true, photo: false, age18: false } } });
  assert.ok([400, 201].includes(longName.status));
  if (longName.status === 201) { const one = await req('GET', '/api/hof/' + longName.json.entry_id); assert.ok(one.json.display_name.length <= 24); }
});

test('CORS: preflight 204 with allow headers; foreign Origin mutation rejected when allowlist set', async (t) => {
  const pre = await fetch(BASE + '/api/hof/entries', { method: 'OPTIONS', headers: { Origin: 'https://play.example', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(pre.status, 204);
  assert.ok((pre.headers.get('access-control-allow-methods') || '').includes('POST'));
  if (EXTERNAL) return t.skip('allowlist instance needed');
  const scoped = createFakeHofServer({ enabled: true, corsOrigins: 'https://play.example' }); const port = await scoped.listen(0); const b = 'http://127.0.0.1:' + port;
  try {
    const evil = await fetch(b + '/api/hof/entries', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' });
    assert.equal(evil.status, 403, await evil.text());
    assert.equal((await (await fetch(b + '/api/hof/entries', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' })).json()).error, 'origin_not_allowed');
    const good = await fetch(b + '/api/hof', { headers: { Origin: 'https://play.example' } });
    assert.equal(good.headers.get('access-control-allow-origin'), 'https://play.example');
    const foreign = await fetch(b + '/api/hof', { headers: { Origin: 'https://evil.example' } });
    assert.notEqual(foreign.headers.get('access-control-allow-origin'), 'https://evil.example');
  } finally { await scoped.close(); }
});

test('rate limit: per-IP daily entry cap -> 429 (scoped fake)', async (t) => {
  if (EXTERNAL) return t.skip('scoped fake needed');
  const scoped = createFakeHofServer({ enabled: true, settings: { per_ip_daily_cap: 1 } }); const port = await scoped.listen(0); const b = 'http://127.0.0.1:' + port;
  try {
    async function one() {
      const s = await (await fetch(b + '/__hof_test__/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"score":90}' })).json();
      return fetch(b + '/api/hof/entries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: s.session_id, claim: s.claim, consent: { display: true, photo: false, age18: false } }) });
    }
    assert.equal((await one()).status, 201);
    const second = await one();
    assert.equal(second.status, 429, await second.text());
  } finally { await scoped.close(); }
});
