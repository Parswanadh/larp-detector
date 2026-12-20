import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server/index.js';
import { slugify } from '../server/rules/validate.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'test-token-1234';
const defaults = JSON.parse(readFileSync(join(ROOT, 'contracts', 'default-rules.json'), 'utf8')).rules;

// ---------- helpers ----------
async function start(opts = {}) {
  const app = await createServer({ adminToken: TOKEN, dbPath: ':memory:', port: 0, ...opts });
  const call = async (method, path, { body, token = TOKEN, raw, headers = {} } = {}) => {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    let payload;
    if (raw !== undefined) payload = raw;
    else if (body !== undefined) payload = JSON.stringify(body);
    if (payload !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(app.url + path, { method, headers: h, body: payload });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, headers: res.headers, text, json };
  };
  return { app, call };
}

/** Raw request that does NOT normalise the path (fetch would resolve ../). */
function rawGet(app, path) {
  return new Promise((resolveP, reject) => {
    const req = http.request({ host: '127.0.0.1', port: app.port, path, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolveP({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

const validRule = (over = {}) => ({
  name: 'My Custom Rule',
  description: 'desc',
  category: 'content',
  signal: 'transcript',
  weight: 10,
  prompt: 'Score how much this is true, 0 to 1.',
  ...over,
});

const versionCount = async (call) => (await call('GET', '/api/rubric/versions')).json.length;

// ---------- startup ----------
describe('startup', () => {
  test('server process refuses to start without ADMIN_TOKEN', () => {
    const env = { ...process.env, PORT: '0', DB_PATH: ':memory:' };
    delete env.ADMIN_TOKEN;
    const r = spawnSync(process.execPath, [join(ROOT, 'server', 'index.js')], { env, encoding: 'utf8', timeout: 15000 });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /ADMIN_TOKEN/);
  });

  test('server process refuses a token shorter than 8 chars', () => {
    const env = { ...process.env, PORT: '0', DB_PATH: ':memory:', ADMIN_TOKEN: 'short' };
    const r = spawnSync(process.execPath, [join(ROOT, 'server', 'index.js')], { env, encoding: 'utf8', timeout: 15000 });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /ADMIN_TOKEN/);
  });

  test('createServer rejects missing/short token', async () => {
    await assert.rejects(createServer({ dbPath: ':memory:', port: 0 }), /ADMIN_TOKEN/);
    await assert.rejects(createServer({ adminToken: '1234567', dbPath: ':memory:', port: 0 }), /ADMIN_TOKEN/);
  });

  test('persists to a temp-dir DB file and does not re-seed on restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'larp-rules-'));
    try {
      const dbPath = join(dir, 'nested', 'larp.sqlite');
      let s = await start({ dbPath });
      await s.call('POST', '/api/rules', { body: validRule() });
      await s.app.close();
      s = await start({ dbPath });
      const r = await s.call('GET', '/api/rules');
      assert.equal(r.json.rules.length, 12);
      assert.equal(r.json.version, 2);
      await s.app.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------- auth + seed + headers ----------
describe('auth, seed and headers', () => {
  let s;
  before(async () => { s = await start(); });
  after(async () => { await s.app.close(); });

  test('health works without auth', async () => {
    const r = await s.call('GET', '/api/health', { token: null });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, rubric_version: 1, ai_configured: false });
  });

  test('missing, wrong, malformed and right token', async () => {
    const missing = await s.call('GET', '/api/rules', { token: null });
    assert.equal(missing.status, 401);
    assert.deepEqual(missing.json, { error: 'unauthorized' });
    const wrong = await s.call('GET', '/api/rules', { token: 'nope-nope-nope' });
    assert.equal(wrong.status, 401);
    const prefix = await s.call('GET', '/api/rules', { token: TOKEN.slice(0, -1) });
    assert.equal(prefix.status, 401);
    const basic = await s.call('GET', '/api/rules', { token: null, headers: { Authorization: `Basic ${TOKEN}` } });
    assert.equal(basic.status, 401);
    const ok = await s.call('GET', '/api/rules');
    assert.equal(ok.status, 200);
  });

  test('every protected route rejects without a token', async () => {
    const routes = [
      ['GET', '/api/rules'], ['POST', '/api/rules'], ['PUT', '/api/rules/x'], ['DELETE', '/api/rules/x'],
      ['POST', '/api/rules/x/reset'], ['GET', '/api/rubric/active'], ['GET', '/api/rubric/versions'],
      ['GET', '/api/rubric/versions/1'], ['GET', '/api/nothing-here'],
    ];
    for (const [m, p] of routes) {
      const r = await s.call(m, p, { token: null, body: m === 'POST' || m === 'PUT' ? {} : undefined });
      assert.equal(r.status, 401, `${m} ${p}`);
    }
  });

  test('seeds 11 built-in rules from default-rules.json at version 1', async () => {
    const r = await s.call('GET', '/api/rules');
    assert.equal(r.json.version, 1);
    assert.equal(r.json.rules.length, 11);
    assert.equal(defaults.length, 11);
    assert.deepEqual(r.json.rules.map((x) => x.id), defaults.map((x) => x.id));
    for (const rule of r.json.rules) {
      assert.equal(rule.builtin, true);
      assert.equal(typeof rule.enabled, 'boolean');
      assert.match(rule.created_at, /^\d{4}-\d\d-\d\dT.*Z$/);
    }
    const facial = r.json.rules.find((x) => x.id === 'facial-incongruence');
    assert.equal(facial.enabled, false);
    const versions = await s.call('GET', '/api/rubric/versions');
    assert.equal(versions.json.length, 1);
    assert.equal(versions.json[0].version, 1);
    assert.equal(versions.json[0].change, 'seed');
  });

  test('security headers on API, 404 and errors', async () => {
    for (const p of ['/api/health', '/api/rules', '/api/unknown', '/nope']) {
      const r = await s.call('GET', p);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff', p);
    }
    const api = await s.call('GET', '/api/rules');
    assert.equal(api.headers.get('cache-control'), 'no-store');
    const health = await s.call('GET', '/api/health');
    assert.equal(health.headers.get('cache-control'), 'no-store');
  });

  test('unknown authorised routes are 404 not_found JSON', async () => {
    const r = await s.call('GET', '/api/nothing-here');
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 'not_found');
  });
});

// ---------- create ----------
describe('POST /api/rules', () => {
  let s;
  before(async () => { s = await start(); });
  after(async () => { await s.app.close(); });

  test('creates a custom rule with slug id, defaults and a new version', async () => {
    const r = await s.call('POST', '/api/rules', { body: validRule({ name: '  Café -- Talk!!  ' }) });
    assert.equal(r.status, 201);
    assert.equal(r.json.id, 'cafe-talk');
    assert.equal(r.json.name, 'Café -- Talk!!');
    assert.equal(r.json.builtin, false);
    assert.equal(r.json.enabled, true);
    assert.equal(r.json.weight, 10);
    const health = await s.call('GET', '/api/health', { token: null });
    assert.equal(health.json.rubric_version, 2);
    const list = await s.call('GET', '/api/rules');
    assert.equal(list.json.rules.length, 12);
    assert.equal(list.json.rules.at(-1).id, 'cafe-talk', 'custom rules come after built-ins');
    assert.equal(list.json.version, 2);
  });

  test('enabled:false and description default', async () => {
    const r = await s.call('POST', '/api/rules', { body: (() => { const b = validRule({ name: 'Quiet one', enabled: false }); delete b.description; return b; })() });
    assert.equal(r.status, 201);
    assert.equal(r.json.enabled, false);
    assert.equal(r.json.description, '');
  });

  test('duplicate name -> 409 conflict, no new version', async () => {
    const before = await versionCount(s.call);
    const r = await s.call('POST', '/api/rules', { body: validRule({ name: 'my custom rule' }) });
    assert.equal(r.status, 201);
    const dup = await s.call('POST', '/api/rules', { body: validRule({ name: 'My  Custom  Rule' }) });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error, 'conflict');
    assert.equal(await versionCount(s.call), before + 1);
  });

  test('name colliding with a built-in id -> 409', async () => {
    const r = await s.call('POST', '/api/rules', { body: validRule({ name: 'Buzzword stacking' }) });
    assert.equal(r.status, 409);
    assert.equal(r.json.error, 'conflict');
  });

  test('empty slug -> 400 validation_failed', async () => {
    const r = await s.call('POST', '/api/rules', { body: validRule({ name: '!!' }) });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'validation_failed');
    assert.equal(r.json.details[0].field, 'name');
  });

  test('slug never exceeds 64 chars and has no trailing dash', async () => {
    // 60-char name that slugs to 60 chars; and one where the name limit (60) < 64 so the cap is a safety net
    const r = await s.call('POST', '/api/rules', { body: validRule({ name: `${'a'.repeat(58)} b` }) });
    assert.equal(r.status, 201);
    assert.equal(r.json.id, `${'a'.repeat(58)}-b`);
    const r2 = await s.call('POST', '/api/rules', { body: validRule({ name: '--Trim-- me --' }) });
    assert.equal(r2.json.id, 'trim-me');
    const long = slugify(`${'a'.repeat(63)} b`);
    assert.ok(long.length <= 64);
    assert.equal(long, 'a'.repeat(63));
    assert.equal(slugify('!!'), '');
  });

  const bad = (label, body, field) =>
    test(`validation: ${label}`, async () => {
      const before = await versionCount(s.call);
      const r = await s.call('POST', '/api/rules', { body });
      assert.equal(r.status, 400);
      assert.equal(r.json.error, 'validation_failed');
      assert.ok(typeof r.json.message === 'string');
      assert.ok(Array.isArray(r.json.details));
      assert.ok(r.json.details.some((d) => d.field === field && typeof d.message === 'string'), JSON.stringify(r.json.details));
      assert.equal(await versionCount(s.call), before);
    });

  bad('missing name', (() => { const b = validRule(); delete b.name; return b; })(), 'name');
  bad('name too short (after trim)', validRule({ name: ' a ' }), 'name');
  bad('name too long', validRule({ name: 'x'.repeat(61) }), 'name');
  bad('name not a string', validRule({ name: 42 }), 'name');
  bad('description too long', validRule({ description: 'd'.repeat(241) }), 'description');
  bad('prompt too short', validRule({ prompt: 'short' }), 'prompt');
  bad('prompt too long', validRule({ prompt: 'p'.repeat(1001) }), 'prompt');
  bad('bad category', validRule({ category: 'other' }), 'category');
  bad('bad signal', validRule({ signal: 'smell' }), 'signal');
  bad('weight 0', validRule({ weight: 0 }), 'weight');
  bad('weight 101', validRule({ weight: 101 }), 'weight');
  bad('weight fractional', validRule({ weight: 5.5 }), 'weight');
  bad('weight as string', validRule({ weight: '5' }), 'weight');
  bad('enabled not boolean', validRule({ enabled: 'yes' }), 'enabled');
  bad('unknown field', validRule({ colour: 'red' }), 'colour');
  bad('id is not settable', validRule({ id: 'custom-id' }), 'id');
  bad('builtin is not settable', validRule({ builtin: true }), 'builtin');

  test('accepts boundary values', async () => {
    const r = await s.call('POST', '/api/rules', {
      body: validRule({ name: 'ab', weight: 100, description: 'd'.repeat(240), prompt: 'p'.repeat(1000) }),
    });
    assert.equal(r.status, 201);
    const r2 = await s.call('POST', '/api/rules', { body: validRule({ name: 'x'.repeat(60), weight: 1, prompt: 'p'.repeat(10) }) });
    assert.equal(r2.status, 201);
  });

  test('invalid JSON / non-object / empty body -> 400 validation_failed', async () => {
    for (const raw of ['{not json', '[]', 'null', '"str"', '']) {
      const r = await s.call('POST', '/api/rules', { raw });
      assert.equal(r.status, 400, raw);
      assert.equal(r.json.error, 'validation_failed', raw);
    }
  });

  test('oversize body -> 413', async () => {
    const r = await s.call('POST', '/api/rules', { raw: JSON.stringify(validRule({ description: 'x'.repeat(70 * 1024) })) });
    assert.equal(r.status, 413);
  });

  test('validation errors are all reported at once', async () => {
    const r = await s.call('POST', '/api/rules', { body: { name: 'a', weight: 0 } });
    assert.equal(r.status, 400);
    const fields = r.json.details.map((d) => d.field);
    for (const f of ['name', 'weight', 'category', 'signal', 'prompt']) assert.ok(fields.includes(f), f);
  });
});

// ---------- update ----------
describe('PUT /api/rules/:id', () => {
  let s;
  before(async () => { s = await start(); });
  after(async () => { await s.app.close(); });

  test('partial update of a built-in changes only given fields and adds a version', async () => {
    const before = (await s.call('GET', '/api/rules')).json.rules.find((r) => r.id === 'shallow-depth');
    const r = await s.call('PUT', '/api/rules/shallow-depth', { body: { weight: 33, enabled: false } });
    assert.equal(r.status, 200);
    assert.equal(r.json.weight, 33);
    assert.equal(r.json.enabled, false);
    assert.equal(r.json.name, before.name);
    assert.equal(r.json.prompt, before.prompt);
    assert.equal(r.json.builtin, true);
    assert.equal(r.json.created_at, before.created_at);
    assert.ok(r.json.updated_at >= before.updated_at);
    const versions = await s.call('GET', '/api/rubric/versions');
    assert.equal(versions.json.length, 2);
    assert.equal(versions.json[0].change, 'update rule shallow-depth');
  });

  test('renaming keeps the id', async () => {
    const c = await s.call('POST', '/api/rules', { body: validRule({ name: 'Rename me' }) });
    const r = await s.call('PUT', `/api/rules/${c.json.id}`, { body: { name: '  Renamed  ', description: 'new d' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.id, 'rename-me');
    assert.equal(r.json.name, 'Renamed');
    assert.equal(r.json.description, 'new d');
  });

  test('no-op update (same values) creates no version and returns the rule', async () => {
    const before = await versionCount(s.call);
    const cur = (await s.call('GET', '/api/rules')).json.rules.find((r) => r.id === 'shallow-depth');
    const r = await s.call('PUT', '/api/rules/shallow-depth', { body: { weight: cur.weight, name: ` ${cur.name} ` } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, cur);
    assert.equal(await versionCount(s.call), before);
  });

  test('empty body -> 400', async () => {
    const r = await s.call('PUT', '/api/rules/shallow-depth', { body: {} });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'validation_failed');
  });

  test('id / builtin / timestamps are immutable (rejected as unknown fields)', async () => {
    for (const body of [{ id: 'x-y' }, { builtin: false }, { created_at: '2020-01-01T00:00:00Z' }, { weight: 5, id: 'zzz' }]) {
      const r = await s.call('PUT', '/api/rules/shallow-depth', { body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.json.error, 'validation_failed');
    }
    const cur = (await s.call('GET', '/api/rules')).json.rules.find((r) => r.id === 'shallow-depth');
    assert.equal(cur.builtin, true);
  });

  test('invalid values -> 400 with field details; nothing changes', async () => {
    const before = await versionCount(s.call);
    for (const [body, field] of [
      [{ weight: 0 }, 'weight'], [{ weight: 1.5 }, 'weight'], [{ category: 'x' }, 'category'],
      [{ signal: 'x' }, 'signal'], [{ enabled: 1 }, 'enabled'], [{ name: 'a' }, 'name'],
      [{ prompt: 'tiny' }, 'prompt'], [{ description: 'd'.repeat(241) }, 'description'], [{ nope: 1 }, 'nope'],
    ]) {
      const r = await s.call('PUT', '/api/rules/shallow-depth', { body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.ok(r.json.details.some((d) => d.field === field), JSON.stringify(r.json));
    }
    assert.equal(await versionCount(s.call), before);
  });

  test('invalid JSON -> 400; unknown id -> 404', async () => {
    const bad = await s.call('PUT', '/api/rules/shallow-depth', { raw: '{oops' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'validation_failed');
    const nf = await s.call('PUT', '/api/rules/does-not-exist', { body: { weight: 5 } });
    assert.equal(nf.status, 404);
    assert.equal(nf.json.error, 'not_found');
  });
});

// ---------- delete + reset ----------
describe('DELETE and reset', () => {
  let s;
  before(async () => { s = await start(); });
  after(async () => { await s.app.close(); });

  test('delete custom rule -> 204, snapshot excludes it, new version', async () => {
    await s.call('POST', '/api/rules', { body: validRule({ name: 'Doomed' }) });
    const r = await s.call('DELETE', '/api/rules/doomed');
    assert.equal(r.status, 204);
    assert.equal(r.text, '');
    const list = await s.call('GET', '/api/rules');
    assert.equal(list.json.rules.length, 11);
    const versions = (await s.call('GET', '/api/rubric/versions')).json;
    assert.equal(versions[0].change, 'delete rule doomed');
    const snap = await s.call('GET', `/api/rubric/versions/${versions[0].version}`);
    assert.ok(!snap.json.rules.some((x) => x.id === 'doomed'));
    const prev = await s.call('GET', `/api/rubric/versions/${versions[1].version}`);
    assert.ok(prev.json.rules.some((x) => x.id === 'doomed'));
  });

  test('delete unknown -> 404', async () => {
    const r = await s.call('DELETE', '/api/rules/nope');
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 'not_found');
  });

  test('delete built-in -> 409 builtin_cannot_be_deleted, no version', async () => {
    const before = await versionCount(s.call);
    const r = await s.call('DELETE', '/api/rules/shallow-depth');
    assert.equal(r.status, 409);
    assert.equal(r.json.error, 'builtin_cannot_be_deleted');
    assert.equal(await versionCount(s.call), before);
    assert.equal((await s.call('GET', '/api/rules')).json.rules.length, 11);
  });

  test('reset built-in restores defaults (incl. enabled) and adds a version', async () => {
    await s.call('PUT', '/api/rules/facial-incongruence', { body: { enabled: true, weight: 99, name: 'Hacked', prompt: 'something else entirely' } });
    const before = await versionCount(s.call);
    const r = await s.call('POST', '/api/rules/facial-incongruence/reset');
    assert.equal(r.status, 200);
    const def = defaults.find((d) => d.id === 'facial-incongruence');
    for (const k of ['name', 'description', 'category', 'signal', 'weight', 'enabled', 'builtin', 'prompt']) {
      assert.equal(r.json[k], def[k], k);
    }
    assert.equal(await versionCount(s.call), before + 1);
    assert.equal((await s.call('GET', '/api/rubric/versions')).json[0].change, 'reset rule facial-incongruence');
  });

  test('reset of an unmodified built-in is a no-op (no version)', async () => {
    const before = await versionCount(s.call);
    const r = await s.call('POST', '/api/rules/factual-errors/reset');
    assert.equal(r.status, 200);
    assert.equal(await versionCount(s.call), before);
  });

  test('reset custom -> 409 not_builtin; unknown -> 404', async () => {
    await s.call('POST', '/api/rules', { body: validRule({ name: 'Custom A' }) });
    const r = await s.call('POST', '/api/rules/custom-a/reset');
    assert.equal(r.status, 409);
    assert.equal(r.json.error, 'not_builtin');
    const nf = await s.call('POST', '/api/rules/ghost/reset');
    assert.equal(nf.status, 404);
  });
});

// ---------- rubric ----------
describe('rubric endpoints', () => {
  let s;
  before(async () => { s = await start(); });
  after(async () => { await s.app.close(); });

  test('active rubric: enabled only, total_weight and weight_share', async () => {
    const r = await s.call('GET', '/api/rubric/active');
    assert.equal(r.status, 200);
    const enabled = defaults.filter((d) => d.enabled);
    const total = enabled.reduce((a, d) => a + d.weight, 0);
    assert.equal(r.json.version, 1);
    assert.equal(r.json.total_weight, total);
    assert.equal(r.json.rules.length, 10);
    assert.ok(!r.json.rules.some((x) => x.id === 'facial-incongruence'));
    for (const rule of r.json.rules) {
      assert.equal(rule.weight_share, Math.round((rule.weight / total) * 1000) / 10);
    }
    const sum = r.json.rules.reduce((a, x) => a + x.weight_share, 0);
    assert.ok(Math.abs(sum - 100) < 0.6, `shares sum to ~100, got ${sum}`);
  });

  test('active rubric reflects changes immediately', async () => {
    await s.call('PUT', '/api/rules/facial-incongruence', { body: { enabled: true } });
    await s.call('PUT', '/api/rules/factual-errors', { body: { enabled: false } });
    const c = await s.call('POST', '/api/rules', { body: validRule({ name: 'Weighty', weight: 50 }) });
    assert.equal(c.status, 201);
    const r = await s.call('GET', '/api/rubric/active');
    assert.equal(r.json.version, 4);
    assert.ok(r.json.rules.some((x) => x.id === 'facial-incongruence'));
    assert.ok(!r.json.rules.some((x) => x.id === 'factual-errors'));
    const total = 15 + 12 + 12 + 10 + 10 + 8 + 8 + 5 + 5 + 3 + 50;
    assert.equal(r.json.total_weight, total);
    assert.equal(r.json.rules.find((x) => x.id === 'weighty').weight_share, Math.round((50 / total) * 1000) / 10);
  });

  test('active rubric with nothing enabled is empty (no NaN)', async () => {
    const t = await start();
    try {
      for (const d of defaults.filter((x) => x.enabled)) await t.call('PUT', `/api/rules/${d.id}`, { body: { enabled: false } });
      const r = await t.call('GET', '/api/rubric/active');
      assert.equal(r.status, 200);
      assert.equal(r.json.total_weight, 0);
      assert.deepEqual(r.json.rules, []);
    } finally {
      await t.app.close();
    }
  });

  test('version list is newest first; snapshots are immutable and complete', async () => {
    const list = (await s.call('GET', '/api/rubric/versions')).json;
    assert.deepEqual(list.map((v) => v.version), [4, 3, 2, 1]);
    for (const v of list) {
      assert.ok(typeof v.created_at === 'string' && typeof v.change === 'string');
      assert.equal('rules' in v, false);
    }
    assert.deepEqual(list.map((v) => v.change), ['create rule weighty', 'update rule factual-errors', 'update rule facial-incongruence', 'seed']);

    const v1 = (await s.call('GET', '/api/rubric/versions/1')).json;
    assert.equal(v1.version, 1);
    assert.equal(v1.change, 'seed');
    assert.equal(v1.rules.length, 11);
    assert.equal(v1.rules.find((x) => x.id === 'facial-incongruence').enabled, false, 'booleans, not 0/1');
    assert.equal(v1.rules.find((x) => x.id === 'factual-errors').enabled, true);

    const v4 = (await s.call('GET', '/api/rubric/versions/4')).json;
    assert.equal(v4.rules.length, 12);
    assert.equal(v4.rules.find((x) => x.id === 'facial-incongruence').enabled, true);
    assert.equal(v4.rules.at(-1).id, 'weighty');
    assert.equal(v4.rules.at(-1).builtin, false);
    // old snapshot untouched by later changes
    assert.equal((await s.call('GET', '/api/rubric/versions/1')).json.rules.length, 11);
  });

  test('unknown / malformed version -> 404', async () => {
    for (const v of ['99', '0', 'abc', '-1', '1.5']) {
      const r = await s.call('GET', `/api/rubric/versions/${v}`);
      assert.equal(r.status, 404, v);
      assert.equal(r.json.error, 'not_found');
    }
  });

  test('a failed mutation leaves no partial version (atomicity)', async () => {
    const before = await versionCount(s.call);
    // conflict path happens after transaction start; version count must not change
    await s.call('POST', '/api/rules', { body: validRule({ name: 'Atomic' }) });
    const dup = await s.call('POST', '/api/rules', { body: validRule({ name: 'Atomic' }) });
    assert.equal(dup.status, 409);
    assert.equal(await versionCount(s.call), before + 1);
    const v = (await s.call('GET', '/api/rubric/versions')).json[0].version;
    const snap = (await s.call('GET', `/api/rubric/versions/${v}`)).json.rules;
    const live = (await s.call('GET', '/api/rules')).json.rules;
    assert.deepEqual(snap, live, 'latest snapshot equals live rules');
  });
});

// ---------- static ----------
describe('static admin files', () => {
  let s;
  let dir;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'larp-static-'));
    mkdirSync(join(dir, 'admin', 'assets'), { recursive: true });
    writeFileSync(join(dir, 'admin', 'index.html'), '<!doctype html><title>admin</title>');
    writeFileSync(join(dir, 'admin', 'app.js'), 'console.log(1)');
    writeFileSync(join(dir, 'admin', 'style.css'), 'body{}');
    writeFileSync(join(dir, 'admin', 'assets', 'logo.svg'), '<svg/>');
    writeFileSync(join(dir, 'secret.txt'), 'TOP-SECRET');
    writeFileSync(join(dir, 'admin-evil.txt'), 'SIBLING-SECRET'); // shares the "admin" prefix
    try { symlinkSync(join(dir, 'secret.txt'), join(dir, 'admin', 'link.txt')); } catch { /* ignore */ }
    s = await start({ adminDir: join(dir, 'admin') });
  });
  after(async () => {
    await s.app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('/admin redirects to /admin/', async () => {
    const r = await fetch(`${s.app.url}/admin`, { redirect: 'manual' });
    assert.ok([301, 302, 307, 308].includes(r.status));
    assert.equal(r.headers.get('location'), '/admin/');
  });

  test('serves index.html by default with correct types and no auth', async () => {
    const idx = await fetch(`${s.app.url}/admin/`);
    assert.equal(idx.status, 200);
    assert.match(idx.headers.get('content-type'), /^text\/html/);
    assert.equal(idx.headers.get('x-content-type-options'), 'nosniff');
    assert.match(await idx.text(), /<title>admin<\/title>/);
    const js = await fetch(`${s.app.url}/admin/app.js`);
    assert.match(js.headers.get('content-type'), /^text\/javascript/);
    const css = await fetch(`${s.app.url}/admin/style.css`);
    assert.match(css.headers.get('content-type'), /^text\/css/);
    const svg = await fetch(`${s.app.url}/admin/assets/logo.svg`);
    assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
    const missing = await fetch(`${s.app.url}/admin/nope.js`);
    assert.equal(missing.status, 404);
  });

  test('path traversal is blocked (raw, encoded, double-encoded, sibling prefix, backslash, NUL)', async () => {
    const paths = [
      '/admin/../secret.txt',
      '/admin/../../etc/passwd',
      '/admin/%2e%2e/secret.txt',
      '/admin/%2e%2e%2fsecret.txt',
      '/admin/..%2fsecret.txt',
      '/admin/%252e%252e/secret.txt',
      '/admin/../admin-evil.txt',
      '/admin/..%5csecret.txt',
      '/admin/assets/../../secret.txt',
      '/admin//../secret.txt',
      '/admin/%00',
      '/admin/index.html%00.png',
      '/admin/link.txt', // symlink escaping the root
    ];
    for (const p of paths) {
      const r = await rawGet(s.app, p);
      assert.ok(r.status === 404 || r.status === 400, `${p} -> ${r.status}`);
      assert.doesNotMatch(r.text, /SECRET/, p);
      assert.doesNotMatch(r.text, /root:/, p);
    }
  });

  test('traversal cannot reach server source or package.json with the default admin dir', async () => {
    const t = await start();
    try {
      for (const p of ['/admin/../package.json', '/admin/%2e%2e/server/db.js', '/admin/../../etc/passwd']) {
        const r = await rawGet(t.app, p);
        assert.ok(r.status === 404 || r.status === 400, `${p} -> ${r.status}`);
        assert.doesNotMatch(r.text, /"name": "larp-detector"|DatabaseSync/);
      }
    } finally {
      await t.app.close();
    }
  });

  test('missing admin/ dir -> 404', async () => {
    const t = await start({ adminDir: join(dir, 'does-not-exist') });
    try {
      const r = await fetch(`${t.app.url}/admin/`);
      assert.equal(r.status, 404);
    } finally {
      await t.app.close();
    }
  });

  test('static is GET/HEAD only', async () => {
    const r = await fetch(`${s.app.url}/admin/`, { method: 'POST', body: 'x' });
    assert.equal(r.status, 405);
    const h = await fetch(`${s.app.url}/admin/`, { method: 'HEAD' });
    assert.equal(h.status, 200);
  });
});
