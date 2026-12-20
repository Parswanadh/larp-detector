import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { createServer } from '../index.js';
import { createFakeDeps, createFakePhotoProcessor } from '../game/fakes.js';
import { purgeExpired } from './retention.js';

const TOKEN = 'test-token-1234';
const SECRET = 'hof-test-secret-hof-test-secret';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(extra = {}) {
  const mediaDir = mkdtempSync(join(tmpdir(), 'hof-media-'));
  const photosDir = mkdtempSync(join(tmpdir(), 'hof-photos-'));
  const fake = createFakeDeps({ processPhoto: createFakePhotoProcessor() });
  const app = await createServer({
    adminToken: TOKEN, dbPath: ':memory:', port: 0, mediaDir, ai: fake.ai, deps: fake.deps,
    warmIntervalMs: 0, hofSecret: SECRET, hofPhotosDir: photosDir,
    hofProcessPhoto: fake.deps.processPhoto, ...extra,
  });
  const call = async (method, path, o = {}) => {
    const h = { ...(o.headers || {}) };
    if (o.token !== null && o.token !== undefined) h.Authorization = `Bearer ${o.token === true ? TOKEN : o.token}`;
    else if (o.token === undefined && o.admin) h.Authorization = `Bearer ${TOKEN}`;
    if (o.owner) h['X-Owner-Token'] = o.owner;
    let body;
    if (o.raw !== undefined) { body = o.raw; if (o.contentType) h['Content-Type'] = o.contentType; }
    else if (o.body !== undefined) { body = JSON.stringify(o.body); h['Content-Type'] = 'application/json'; }
    const res = await fetch(app.url + path, { method, headers: h, body });
    const text = await res.text();
    let json; try { json = text ? JSON.parse(text) : undefined; } catch {}
    return { status: res.status, headers: res.headers, text, json };
  };
  return { app, call, fake, mediaDir, photosDir, cleanup: async () => { await app.close().catch(() => {}); rmSync(mediaDir, { recursive: true, force: true }); rmSync(photosDir, { recursive: true, force: true }); } };
}

let seq = 0;
function insertDoneSession(db, { bluff = 10, access = 'granted', band = 'granted', injection = false, ageMin = 2, threshold = 50, topic = 'quantum computing', verdict } = {}) {
  const id = `sess-${(++seq).toString(36)}-${randomBytes(6).toString('hex')}`;
  const created = new Date(Date.now() - ageMin * 60000).toISOString();
  const exp = new Date(Date.now() + 30 * 60000).toISOString();
  db.prepare(`INSERT INTO sessions(id,scenario_id,rubric_version,status,topic,created_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`)
    .run(id, 'velvet-rope', 1, 'done', topic, created, exp, created);
  const report = {
    session_id: id, scenario_id: 'velvet-rope', topic, created_at: created, rubric_version: 1,
    bluff_score: bluff, verdict: verdict || (band === 'too_quiet' ? 'insufficient_data' : 'credible'), confidence: 0.9,
    access, band, review_line: 'You LARPed that like you lived it.', highlights: [],
    injection: { detected: injection, matches: injection ? ['x'] : [] }, threshold,
    transcripts: { topic: 'quantum computing', larp: 'pitch' },
  };
  db.prepare(`INSERT INTO reports(session_id,scenario_id,topic,created_at,rubric_version,bluff_score,verdict,confidence,access,review_line,report_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, 'velvet-rope', topic, created, 1, bluff, report.verdict, 0.9, access, report.review_line, JSON.stringify(report));
  return id;
}
function insertEntry(db, { name = 'Tester', score = 80, status = 'approved', createdMs = Date.now(), isSeed = 0, photo = false, topic = 'quantum computing' } = {}) {
  const id = randomBytes(16).toString('base64url');
  const ts = new Date(createdMs).toISOString();
  const sha = photo ? createHash('sha256').update(`photo-${id}`).digest('hex') : null;
  db.prepare(`INSERT INTO hof_entries(id,claim_hash,display_name,topic,score,required,review_line,scenario_id,scenario_name,avatar_seed,photo_path,photo_sha256,status,is_seed,consent_json,created_at,approved_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, createHash('sha256').update(randomBytes(8)).digest('hex'), name, topic, score, 50, 'Nice pitch.', 'velvet-rope', 'Velvet Rope',
      `seed-${id.slice(0, 6)}`, photo ? `${sha}.jpg` : null, sha, status, isSeed, JSON.stringify({ display: true, photo, age18: photo }), ts, status === 'approved' ? ts : null);
  return { id, sha };
}

describe('hof full flow (enabled, fakes)', () => {
  let ctx;
  before(async () => { ctx = await boot({ hofEnabled: true }); });
  after(async () => { await ctx.cleanup(); });

  test('door check: PUT player + POST name + speak ask_name/name_react', async () => {
    const s = await ctx.call('POST', '/api/sessions', { body: {}, token: null });
    assert.equal(s.status, 201);
    const sid = s.json.session_id;
    ctx.sid = sid;
    const p = await ctx.call('PUT', `/api/sessions/${sid}/player`, { body: { name: 'PRIYA' }, token: null });
    assert.equal(p.status, 200); assert.deepEqual(p.json, { name: 'Priya', spoken_name: 'Priya', flagged: false });
    const badLen = await ctx.call('PUT', `/api/sessions/${sid}/player`, { body: { name: 'x'.repeat(25) }, token: null });
    assert.equal(badLen.status, 400);
    const n = await ctx.call('POST', `/api/sessions/${sid}/name`, { raw: Buffer.from('Priya'), contentType: 'audio/webm', token: null });
    assert.equal(n.status, 200, n.text);
    assert.equal(n.json.name, 'Priya'); assert.ok(n.json.confidence >= 0 && n.json.confidence <= 1);
    const ask = await ctx.call('POST', `/api/sessions/${sid}/speak`, { body: { kind: 'ask_name' }, token: null });
    assert.equal(ask.status, 200);
    const react = await ctx.call('POST', `/api/sessions/${sid}/speak`, { body: { kind: 'name_react' }, token: null });
    assert.equal(react.status, 200);
  });

  test('game completes, result carries hof claim, entry lifecycle', async () => {
    const sid = ctx.sid;
    const t = await ctx.call('POST', `/api/sessions/${sid}/topic`, { raw: Buffer.from('quantum computing'), contentType: 'audio/webm', token: null });
    assert.equal(t.status, 200, t.text);
    const sub = await ctx.call('POST', `/api/sessions/${sid}/submit`, { raw: Buffer.from('a credible expert pitch about quantum computing'), contentType: 'audio/webm', token: null });
    assert.equal(sub.status, 202, sub.text);
    let done;
    for (let i = 0; i < 100; i++) {
      const r = await ctx.call('GET', `/api/sessions/${sid}/result`, { token: null });
      if (r.json?.status === 'done') { done = r; break; }
      await sleep(10);
    }
    assert.ok(done, 'result done');
    assert.equal(done.json.access, 'granted');
    assert.equal(done.json.hof.eligible, true);
    assert.equal(done.json.hof.min_score, 65);
    assert.equal(typeof done.json.hof.claim, 'string');

    // no PII in logs while creating an entry under a unique name
    const logs = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = (...a) => logs.push(a.join(' '));
    let created;
    try {
      created = await ctx.call('POST', '/api/hof/entries', {
        body: { session_id: sid, claim: done.json.hof.claim, display_name: 'ZebraUnique', consent: { display: true, photo: false, age18: false } }, token: null,
      });
    } finally { console.log = orig.log; console.warn = orig.warn; console.error = orig.error; }
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.status, 'approved');
    assert.equal(created.json.photo_upload, false);
    assert.ok(created.json.owner_token.length >= 32);
    assert.ok(!logs.join('\n').includes('ZebraUnique'));
    assert.ok(!logs.join('\n').includes(created.json.owner_token));
    ctx.entry = created.json;

    const dup = await ctx.call('POST', '/api/hof/entries', {
      body: { session_id: sid, claim: done.json.hof.claim, consent: { display: true, photo: false, age18: false } }, token: null,
    });
    assert.equal(dup.status, 409);

    const board = await ctx.call('GET', '/api/hof?board=alltime', { token: null });
    assert.equal(board.status, 200);
    assert.equal(board.json.entries.length, 1);
    assert.equal(board.json.entries[0].rank, 1);
    assert.equal(board.headers.get('cache-control'), 'public, max-age=10');
    const etag = board.headers.get('etag');
    const cached = await fetch(`${ctx.app.url}/api/hof?board=alltime`, { headers: { 'If-None-Match': etag } });
    assert.equal(cached.status, 304);

    const one = await ctx.call('GET', `/api/hof/${created.json.entry_id}`, { token: null });
    assert.equal(one.status, 200); assert.equal(one.json.display_name, 'ZebraUnique');

    const stats = await ctx.call('GET', '/api/hof/stats', { token: null });
    assert.equal(stats.json.total, 1); assert.equal(stats.json.enabled, true);
    assert.equal(stats.json.retention_days, 180); assert.equal(stats.json.image_moderation, false);
    assert.equal(stats.json.photos_enabled, true); assert.equal(stats.json.contact, null);

    const metrics = await ctx.call('GET', '/api/admin/latency', { token: true });
    assert.ok(metrics.json.steps.hof_list, JSON.stringify(metrics.json.steps));
    assert.ok(metrics.json.steps.hof_entry);
  });

  test('photo flow: consent gate, owner token, pending -> approved, upload cap', async () => {
    const sid = insertDoneSession(ctx.app.db, { bluff: 5 });
    const res = await ctx.call('GET', `/api/sessions/${sid}/result`, { token: null });
    assert.equal(res.json.hof.eligible, true);
    const created = await ctx.call('POST', '/api/hof/entries', {
      body: { session_id: sid, claim: res.json.hof.claim, display_name: 'Photo Fan', consent: { display: true, photo: true, age18: true } }, token: null,
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.status, 'pending');
    assert.equal(created.json.photo_upload, true);
    const eid = created.json.entry_id; const owner = created.json.owner_token;
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fakejpegdata'), Buffer.from([0xff, 0xd9])]);
    const noTok = await ctx.call('POST', `/api/hof/entries/${eid}/photo`, { raw: jpeg, contentType: 'image/jpeg', token: null });
    assert.equal(noTok.status, 403);
    const wrongCt = await ctx.call('POST', `/api/hof/entries/${eid}/photo`, { raw: jpeg, contentType: 'text/plain', token: null, owner });
    assert.equal(wrongCt.status, 415);
    const up = await ctx.call('POST', `/api/hof/entries/${eid}/photo`, { raw: jpeg, contentType: 'image/jpeg', token: null, owner });
    assert.equal(up.status, 200, up.text);
    assert.equal(up.json.status, 'pending');
    const pubPhoto = await ctx.call('GET', up.json.photo_url, { token: null });
    assert.equal(pubPhoto.status, 404); // pending: public cannot see it
    const approve = await ctx.call('POST', `/api/admin/hof/${eid}/approve`, { body: {}, token: true });
    assert.equal(approve.status, 200, approve.text);
    assert.equal(approve.json.status, 'approved');
    assert.ok(!('owner_token_hash' in approve.json));
    const photo = await fetch(`${ctx.app.url}${up.json.photo_url}`);
    assert.equal(photo.status, 200);
    assert.equal(photo.headers.get('x-content-type-options'), 'nosniff');
    assert.match(photo.headers.get('cache-control') || '', /max-age=300/);
    assert.ok(!(photo.headers.get('cache-control') || '').includes('immutable'));
    await photo.arrayBuffer();
    // uploads 2 and 3 ok (each returns to pending under admin review), 4th capped
    for (const expect of [200, 200]) {
      const u = await ctx.call('POST', `/api/hof/entries/${eid}/photo`, { raw: jpeg, contentType: 'image/jpeg', token: null, owner });
      assert.equal(u.status, expect, u.text);
      const a = await ctx.call('POST', `/api/admin/hof/${eid}/approve`, { body: {}, token: true });
      assert.equal(a.status, 200);
    }
    const fourth = await ctx.call('POST', `/api/hof/entries/${eid}/photo`, { raw: jpeg, contentType: 'image/jpeg', token: null, owner });
    assert.equal(fourth.status, 429);
    ctx.photoEntry = { eid, owner };
  });

  test('entry validation: consent 400, ineligible 403 (entry limiter budget)', async () => {
    const sid = insertDoneSession(ctx.app.db, { bluff: 5 });
    const res = await ctx.call('GET', `/api/sessions/${sid}/result`, { token: null });
    const noConsent = await ctx.call('POST', '/api/hof/entries', {
      body: { session_id: sid, claim: res.json.hof.claim, consent: { display: false, photo: false, age18: false } }, token: null,
    });
    assert.equal(noConsent.status, 400);
    const deniedSid = insertDoneSession(ctx.app.db, { bluff: 90, access: 'denied', band: 'denied' });
    const dres = await ctx.call('GET', `/api/sessions/${deniedSid}/result`, { token: null });
    assert.equal(dres.json.hof.eligible, false);
    assert.equal(dres.json.hof.claim, undefined);
    const deniedPost = await ctx.call('POST', '/api/hof/entries', {
      body: { session_id: deniedSid, claim: 'v1.9999999999999.bogus', consent: { display: true, photo: false, age18: false } }, token: null,
    });
    assert.equal(deniedPost.status, 403);
  });

  test('admin: settings validate/update, list, seed+purge, export csv, owner delete', async () => {
    const s0 = await ctx.call('GET', '/api/admin/hof/settings', { token: true });
    assert.equal(s0.status, 200); assert.equal(s0.json.min_score, 65); assert.equal(s0.json.retention_days, 180);
    assert.equal(s0.json.photos_enabled, true); assert.equal(s0.json.persist_owner_token, true); assert.equal(s0.json.contact, null);
    const bada = await ctx.call('PUT', '/api/admin/hof/settings', { body: { min_score: 101 }, token: true });
    assert.equal(bada.status, 400);
    const ok = await ctx.call('PUT', '/api/admin/hof/settings', { body: { min_score: 70, name_blocklist: ['zorpblat'] }, token: true });
    assert.equal(ok.status, 200); assert.equal(ok.json.min_score, 70);
    const unauth = await ctx.call('GET', '/api/admin/hof/settings', { token: 'wrong-token-1234' });
    assert.equal(unauth.status, 401);
    const list = await ctx.call('GET', '/api/admin/hof?status=approved&limit=50', { token: true });
    assert.equal(list.status, 200); assert.ok(list.json.total >= 2);
    for (const e of list.json.entries) { assert.ok(!('claim_hash' in e)); assert.ok(!('ip_hash' in e)); assert.ok(!('owner_token_hash' in e)); }

    const seed = await ctx.call('POST', '/api/admin/hof/seed', { body: { count: 3 }, token: true });
    assert.equal(seed.status, 201); assert.equal(seed.json.created, 3);
    const board = await ctx.call('GET', '/api/hof?limit=100', { token: null });
    assert.ok(board.json.entries.some((e) => e.is_seed));
    const exp = await ctx.call('GET', '/api/admin/hof/export', { token: true });
    assert.equal(exp.status, 200);
    assert.match(exp.headers.get('content-type') || '', /text\/csv/);
    assert.ok(exp.text.startsWith('id,display_name,topic,'));
    assert.ok(!exp.text.includes('owner_token_hash'));
    const delSeed = await ctx.call('DELETE', '/api/admin/hof/seed', { token: true });
    assert.equal(delSeed.status, 204);
    const board2 = await ctx.call('GET', '/api/hof?limit=100', { token: null });
    assert.ok(!board2.json.entries.some((e) => e.is_seed));

    // owner delete of photo entry removes its file
    const { eid, owner } = ctx.photoEntry;
    const row = ctx.app.db.prepare('SELECT photo_path FROM hof_entries WHERE id=?').get(eid);
    assert.ok(existsSync(join(ctx.photosDir, row.photo_path)));
    const wrong = await ctx.call('DELETE', `/api/hof/entries/${eid}`, { token: null, owner: 'nope' });
    assert.equal(wrong.status, 403);
    const del = await ctx.call('DELETE', `/api/hof/entries/${eid}`, { token: null, owner });
    assert.equal(del.status, 204);
    assert.ok(!existsSync(join(ctx.photosDir, row.photo_path)));
  });
});

describe('ranking boards, cursor, cache, retention', () => {
  let ctx;
  before(async () => { ctx = await boot({ hofEnabled: true }); });
  after(async () => { await ctx.cleanup(); });
  test('dense rank + ties + boards + cursor + etag + cache invalidation', async () => {
    const now = Date.now();
    insertEntry(ctx.app.db, { name: 'Top', score: 98, createdMs: now - 3000 });
    insertEntry(ctx.app.db, { name: 'TieA', score: 90, createdMs: now - 2000 });
    insertEntry(ctx.app.db, { name: 'TieB', score: 90, createdMs: now - 1000 });
    insertEntry(ctx.app.db, { name: 'Low', score: 80, createdMs: now - 500 });
    insertEntry(ctx.app.db, { name: 'TwoDays', score: 99, createdMs: now - 2 * 86400000 });
    insertEntry(ctx.app.db, { name: 'EightDays', score: 99, createdMs: now - 8 * 86400000 });
    insertEntry(ctx.app.db, { name: 'PendingOne', score: 100, status: 'pending', createdMs: now - 100 });

    const page1 = await ctx.call('GET', '/api/hof?board=alltime&limit=2', { token: null });
    assert.equal(page1.status, 200, page1.text);
    assert.equal(page1.json.entries.length, 2);
    assert.ok(page1.json.next_cursor);
    const page2 = await ctx.call('GET', `/api/hof?board=alltime&limit=2&cursor=${encodeURIComponent(page1.json.next_cursor)}`, { token: null });
    assert.equal(page2.json.entries.length, 2);
    const all = [...page1.json.entries, ...page2.json.entries].map((e) => [e.display_name, e.rank]);
    // two 99s (dense rank 1, older first), then 98 rank2
    assert.deepEqual(all.slice(0, 3), [['EightDays', 1], ['TwoDays', 1], ['Top', 2]]);
    const today = await ctx.call('GET', '/api/hof?board=today&limit=100', { token: null });
    assert.ok(!today.json.entries.some((e) => e.display_name === 'TwoDays'));
    const week = await ctx.call('GET', '/api/hof?board=week&limit=100', { token: null });
    assert.ok(week.json.entries.some((e) => e.display_name === 'TwoDays'));
    assert.ok(!week.json.entries.some((e) => e.display_name === 'EightDays'));
    const badBoard = await ctx.call('GET', '/api/hof?board=nope', { token: null });
    assert.equal(badBoard.status, 400);
    const badCursor = await ctx.call('GET', '/api/hof?cursor=garbage!!', { token: null });
    assert.equal(badCursor.status, 400);

    // cache: insert directly, board still serves cached payload...
    const beforeTotal = page1.json.total;
    insertEntry(ctx.app.db, { name: 'CacheBust', score: 97, createdMs: now });
    const cached = await ctx.call('GET', '/api/hof?board=alltime&limit=2', { token: null });
    assert.equal(cached.json.total, beforeTotal);
    // ...admin mutation invalidates
    const seedDel = await ctx.call('DELETE', '/api/admin/hof/seed', { token: true });
    assert.equal(seedDel.status, 204);
    const fresh = await ctx.call('GET', '/api/hof?board=alltime&limit=2', { token: null });
    assert.equal(fresh.json.total, beforeTotal + 1);
  });
  test('retention purge deletes old entries + photo files only', async () => {
    const old = insertEntry(ctx.app.db, { name: 'OldOne', score: 70, createdMs: Date.now() - 200 * 86400000, photo: true });
    mkdirSync(ctx.photosDir, { recursive: true });
    writeFileSync(join(ctx.photosDir, `${old.sha}.jpg`), Buffer.from('x'));
    const keep = insertEntry(ctx.app.db, { name: 'KeepMe', score: 70, createdMs: Date.now() - 1000 });
    // §16.2: pending 14d / rejected 7d purged even though retention is 180d; approved 100d kept, ip nulled at 30d
    const pend = insertEntry(ctx.app.db, { name: 'PendOld', score: 70, status: 'pending', createdMs: Date.now() - 15 * 86400000 });
    const rej = insertEntry(ctx.app.db, { name: 'RejOld', score: 70, status: 'rejected', createdMs: Date.now() - 8 * 86400000 });
    const appr100 = insertEntry(ctx.app.db, { name: 'Appr100', score: 70, createdMs: Date.now() - 100 * 86400000 });
    ctx.app.db.prepare('UPDATE hof_entries SET ip_hash=? WHERE id=?').run('somehash', appr100.id);
    ctx.app.db.prepare("INSERT INTO hof_audit(at,actor,action,entry_id,reason) VALUES(?,?,?,?,?)")
      .run(new Date(Date.now() - 400 * 86400000).toISOString(), 'admin', 'entry_approved', null, null);
    const r = await purgeExpired(ctx.app.db, { retentionDays: 180, photosDir: ctx.photosDir });
    assert.equal(ctx.app.db.prepare('SELECT COUNT(*) n FROM hof_entries WHERE id=?').get(pend.id).n, 0);
    assert.equal(ctx.app.db.prepare('SELECT COUNT(*) n FROM hof_entries WHERE id=?').get(rej.id).n, 0);
    assert.equal(ctx.app.db.prepare('SELECT COUNT(*) n FROM hof_entries WHERE id=?').get(appr100.id).n, 1);
    assert.equal(ctx.app.db.prepare('SELECT ip_hash FROM hof_entries WHERE id=?').get(appr100.id).ip_hash, null);
    assert.ok((r.audit_purged ?? 0) >= 1);
    assert.ok(r.purged >= 1);
    assert.ok(!existsSync(join(ctx.photosDir, `${old.sha}.jpg`)));
    assert.equal(ctx.app.db.prepare('SELECT COUNT(*) n FROM hof_entries WHERE id=?').get(old.id).n, 0);
    assert.equal(ctx.app.db.prepare('SELECT COUNT(*) n FROM hof_entries WHERE id=?').get(keep.id).n, 1);
  });
  test('oversize photo -> 413, bad image -> 415 (fake processor)', async () => {
    // Entry with photo consent via direct insert, then upload attacks.
    const { id } = insertEntry(ctx.app.db, { name: 'AttackTarget', score: 85, status: 'pending', photo: false });
    ctx.app.db.prepare("UPDATE hof_entries SET owner_token_hash=?, consent_json=? WHERE id=?")
      .run(createHash('sha256').update('owner-abc').digest('hex'), JSON.stringify({ display: true, photo: true, age18: true }), id);
    const big = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(401 * 1024)]);
    const tooBig = await ctx.call('POST', `/api/hof/entries/${id}/photo`, { raw: big, contentType: 'image/jpeg', token: null, owner: 'owner-abc' });
    assert.equal(tooBig.status, 413);
    const notImg = await ctx.call('POST', `/api/hof/entries/${id}/photo`, { raw: Buffer.from('MZ executable polyglot'), contentType: 'image/jpeg', token: null, owner: 'owner-abc' });
    assert.equal(notImg.status, 415);
  });
});

describe('flag off: 404 everywhere, result shape unchanged, no tables', () => {
  let ctx;
  before(async () => { ctx = await boot({ hofEnabled: false }); });
  after(async () => { await ctx.cleanup(); });
  test('golden result + 404s', async () => {
    const s = await ctx.call('POST', '/api/sessions', { body: {}, token: null });
    const sid = s.json.session_id;
    const p = await ctx.call('PUT', `/api/sessions/${sid}/player`, { body: { name: 'Priya' }, token: null });
    assert.equal(p.status, 404);
    await ctx.call('POST', `/api/sessions/${sid}/topic`, { raw: Buffer.from('quantum computing'), contentType: 'audio/webm', token: null });
    await ctx.call('POST', `/api/sessions/${sid}/submit`, { raw: Buffer.from('credible pitch'), contentType: 'audio/webm', token: null });
    let done;
    for (let i = 0; i < 100; i++) {
      const r = await ctx.call('GET', `/api/sessions/${sid}/result`, { token: null });
      if (r.json?.status === 'done') { done = r; break; }
      await sleep(10);
    }
    assert.ok(done);
    assert.deepEqual(Object.keys(done.json).sort(), ['access', 'decision_reason', 'highlights', 'required', 'review_line', 'score', 'status', 'voice_cue']);
    assert.equal((await ctx.call('GET', '/api/hof', { token: null })).status, 404);
    assert.equal((await ctx.call('GET', '/api/hof/stats', { token: null })).status, 404);
    assert.equal((await ctx.call('POST', '/api/hof/entries', { body: { session_id: sid, claim: 'x', consent: { display: true, photo: false, age18: false } }, token: null })).status, 404);
    assert.equal((await ctx.call('GET', '/api/admin/hof/settings', { token: true })).status, 404);
    const tables = ctx.app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'hof%'").all();
    assert.deepEqual(tables, []);
  });
});

describe('§16 consent + photos_enabled', () => {
  test('age18 iff photo (400 per field); photo without consent 403; photos_enabled=false 403', async () => {
    const ctx = await boot({ hofEnabled: true });
    try {
      const sid = insertDoneSession(ctx.app.db, { bluff: 5 });
      const res = await ctx.call('GET', `/api/sessions/${sid}/result`, { token: null });
      assert.equal(res.json.hof.image_moderation, false);
      const claim = res.json.hof.claim;
      const iffBad = await ctx.call('POST', '/api/hof/entries', { body: { session_id: sid, claim, consent: { display: true, photo: false, age18: true } }, token: null });
      assert.equal(iffBad.status, 400);
      assert.equal(iffBad.json.details[0].field, 'consent.age18');
      const created = await ctx.call('POST', '/api/hof/entries', { body: { session_id: sid, claim, consent: { display: true, photo: false, age18: false } }, token: null });
      assert.equal(created.status, 201, created.text);
      const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('x'), Buffer.from([0xff, 0xd9])]);
      const noConsentUpload = await ctx.call('POST', `/api/hof/entries/${created.json.entry_id}/photo`, { raw: jpeg, contentType: 'image/jpeg', token: null, owner: created.json.owner_token });
      assert.equal(noConsentUpload.status, 403);
      // reporting endpoint is NOT built (§16.7)
      const report = await ctx.call('POST', `/api/hof/entries/${created.json.entry_id}/report`, { body: {}, token: null });
      assert.equal(report.status, 404);

      const sid2 = insertDoneSession(ctx.app.db, { bluff: 5 });
      const res2 = await ctx.call('GET', `/api/sessions/${sid2}/result`, { token: null });
      const c2 = await ctx.call('POST', '/api/hof/entries', { body: { session_id: sid2, claim: res2.json.hof.claim, consent: { display: true, photo: true, age18: true } }, token: null });
      assert.equal(c2.status, 201, c2.text);
      const off = await ctx.call('PUT', '/api/admin/hof/settings', { body: { photos_enabled: false, contact: 'events@example.com', persist_owner_token: false }, token: true });
      assert.equal(off.status, 200); assert.equal(off.json.photos_enabled, false); assert.equal(off.json.contact, 'events@example.com');
      const up = await ctx.call('POST', `/api/hof/entries/${c2.json.entry_id}/photo`, { raw: jpeg, contentType: 'image/jpeg', token: null, owner: c2.json.owner_token });
      assert.equal(up.status, 403);
      const stats = await ctx.call('GET', '/api/hof/stats', { token: null });
      assert.equal(stats.json.photos_enabled, false); assert.equal(stats.json.contact, 'events@example.com');
    } finally { await ctx.cleanup(); }
  });
});

describe('cors + admin throttle', () => {
  test('cross-origin state-changing POST -> 403 when CORS_ORIGINS set', async () => {
    const ctx = await boot({ hofEnabled: true, corsOrigins: 'https://good.example' });
    try {
      const r = await ctx.call('POST', '/api/hof/entries', {
        body: { session_id: 'x', claim: 'y', consent: { display: true, photo: false, age18: false } },
        token: null, headers: { Origin: 'https://evil.example' },
      });
      assert.equal(r.status, 403);
      assert.equal(r.json.error, 'origin_not_allowed');
    } finally { await ctx.cleanup(); }
  });
  test('admin auth failures throttle to 429', async () => {
    const ctx = await boot({ hofEnabled: true });
    try {
      let last;
      for (let i = 0; i < 10; i++) last = await ctx.call('GET', '/api/admin/hof/settings', { token: 'wrong-wrong-wrong' });
      assert.equal(last.status, 429);
      assert.equal(last.json.error, 'rate_limited');
    } finally { await ctx.cleanup(); }
  });
});
