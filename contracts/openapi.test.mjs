// Offline conformance test for contracts/openapi.yaml (JSON-superset YAML: parsed with JSON.parse).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server/index.js';
import { createFakeDeps } from '../server/game/fakes.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const spec = JSON.parse(readFileSync(join(HERE, 'openapi.yaml'), 'utf8'));
const TOKEN = 'test-token-1234';
const ADMIN_PATHS = ['/api/settings', '/api/scenarios', '/api/scenarios/{scenarioId}', '/api/reports', '/api/reports/{sessionId}', '/api/rules', '/api/rules/{ruleId}', '/api/rules/{ruleId}/reset', '/api/rubric/active', '/api/rubric/versions', '/api/rubric/versions/{version}', '/api/admin/latency', '/api/admin/hof', '/api/admin/hof/settings', '/api/admin/hof/seed', '/api/admin/hof/export', '/api/admin/hof/{entryId}/{action}'];

// ---------- tiny JSON-schema subset validator ----------
function resolveRef(ref) {
  assert.ok(ref.startsWith('#/'), `non-local ref ${ref}`);
  let cur = spec;
  for (const seg of ref.slice(2).split('/')) cur = cur?.[seg.replace(/~1/g, '/').replace(/~0/g, '~')];
  assert.ok(cur !== undefined, `unresolved $ref ${ref}`);
  return cur;
}
function typeOf(v) { return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' && Number.isInteger(v) ? 'integer' : typeof v; }
function validate(value, schema, path = '$', errs = []) {
  if (schema.$ref) return validate(value, resolveRef(schema.$ref), path, errs);
  if (schema.oneOf) {
    const ok = schema.oneOf.filter((s) => validate(value, s, path, []).length === 0);
    if (ok.length !== 1) errs.push(`${path}: oneOf matched ${ok.length} (expected 1)`);
    return errs;
  }
  if (schema.anyOf) {
    if (!schema.anyOf.some((s) => validate(value, s, path, []).length === 0)) errs.push(`${path}: anyOf matched none`);
    return errs;
  }
  if ('const' in schema && value !== schema.const) errs.push(`${path}: const ${JSON.stringify(schema.const)} != ${JSON.stringify(value)}`);
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${path}: ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const t = typeOf(value);
    const ok = types.includes(t) || (types.includes('number') && t === 'integer');
    if (!ok) { errs.push(`${path}: type ${t} not in ${types}`); return errs; }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errs.push(`${path}: length < ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errs.push(`${path}: length > ${schema.maxLength}`);
    if (schema.pattern && !(new RegExp(schema.pattern)).test(value)) errs.push(`${path}: pattern ${schema.pattern}`);
    if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) errs.push(`${path}: bad date-time`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${path}: < minimum`);
    if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${path}: > maximum`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errs.push(`${path}: items < ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errs.push(`${path}: items > ${schema.maxItems}`);
    if (schema.items) value.forEach((v, i) => validate(v, schema.items, `${path}[${i}]`, errs));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) errs.push(`${path}: properties < ${schema.minProperties}`);
    for (const r of schema.required ?? []) if (!(r in value)) errs.push(`${path}: missing ${r}`);
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (k in props) validate(v, props[k], `${path}.${k}`, errs);
      else if (schema.additionalProperties === false) errs.push(`${path}.${k}: additional property`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validate(v, schema.additionalProperties, `${path}.${k}`, errs);
    }
  }
  return errs;
}
function assertValid(value, schema, label) {
  const errs = validate(value, schema);
  assert.deepEqual(errs, [], `${label} failed schema:\n${errs.join('\n')}\nvalue=${JSON.stringify(value)}`);
}
function responseSchema(pathTemplate, method, status) {
  const op = spec.paths[pathTemplate]?.[method];
  assert.ok(op, `no operation ${method} ${pathTemplate}`);
  const r = op.responses[String(status)];
  assert.ok(r, `no response ${status} for ${method} ${pathTemplate}; have ${Object.keys(op.responses)}`);
  return r.content?.['application/json']?.schema;
}

// ---------- structural ----------
describe('openapi.yaml structural sanity', () => {
  const ops = [];
  for (const [p, item] of Object.entries(spec.paths)) for (const [m, op] of Object.entries(item)) if (['get', 'post', 'put', 'delete', 'patch', 'options'].includes(m)) ops.push([p, m, op]);
  test('is OpenAPI 3.1', () => assert.equal(spec.openapi, '3.1.0'));
  test('every $ref resolves', () => {
    const refs = new Set();
    (function walk(v) { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { if (v.$ref) refs.add(v.$ref); Object.values(v).forEach(walk); } })(spec);
    assert.ok(refs.size > 10, `only ${refs.size} refs`);
    for (const r of refs) resolveRef(r);
  });
  test('every operation has responses and unique operationId', () => {
    const ids = new Set();
    for (const [p, m, op] of ops) {
      assert.ok(op.operationId, `${m} ${p} missing operationId`);
      assert.ok(!ids.has(op.operationId), `dup ${op.operationId}`); ids.add(op.operationId);
      assert.ok(op.responses && Object.keys(op.responses).length >= 1, `${m} ${p} no responses`);
      for (const r of Object.values(op.responses)) assert.ok(r.description, `${m} ${p} response missing description`);
    }
    assert.ok(ids.size >= 20, `ops=${ids.size}`);
  });
  test('security on admin ops, none on public ops, bearerAuth scheme', () => {
    assert.equal(spec.components.securitySchemes.bearerAuth.type, 'http');
    assert.equal(spec.components.securitySchemes.bearerAuth.scheme, 'bearer');
    for (const [p, m, op] of ops) {
      if (m === 'options') assert.deepEqual(op.security, [], `${m} ${p} preflight is unauthenticated`);
      else if (ADMIN_PATHS.includes(p)) assert.deepEqual(op.security, [{ bearerAuth: [] }], `${m} ${p} must require bearerAuth`);
      else assert.deepEqual(op.security, [], `${m} ${p} must be explicit no-auth`);
    }
  });
  test('documented routes cover required set', () => {
    for (const p of ['/api/health', '/api/scenarios/random', '/api/sessions', '/api/sessions/{sessionId}/topic', '/api/sessions/{sessionId}/submit', '/api/sessions/{sessionId}/result', '/api/sessions/{sessionId}/speak', '/api/sessions/{sessionId}/realtime', '/api/sessions/{sessionId}/factcheck', '/api/sessions/{sessionId}', '/api/settings', '/api/scenarios', '/api/reports', '/api/rules', '/api/rubric/active', '/api/rubric/versions']) assert.ok(spec.paths[p], `missing ${p}`);
    assert.ok(spec.components.schemas.FactcheckRequest, 'missing FactcheckRequest');
    assert.ok(spec.components.schemas.FactcheckResponse, 'missing FactcheckResponse');
    assert.ok(spec.components.schemas.SpeakRequest, 'missing SpeakRequest');
    assert.ok(spec.components.schemas.RealtimeResponse, 'missing RealtimeResponse');
    assert.ok(spec.components.schemas.JsonTopicRequest, 'missing JsonTopicRequest');
    for (const s of ['Rule', 'PublicScenario', 'AdminScenario', 'Report', 'ClaimCheck', 'RuleScore', 'Error']) assert.ok(spec.components.schemas[s], `missing schema ${s}`);
  });
  test('clip bodies list each allowed media type individually', () => {
    for (const p of ['/api/sessions/{sessionId}/topic', '/api/sessions/{sessionId}/submit']) {
      const types = Object.keys(spec.paths[p].post.requestBody.content);
      for (const t of ['audio/webm', 'video/webm', 'audio/mp4', 'video/mp4', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/mpeg']) assert.ok(types.includes(t), `${p} missing ${t}`);
    }
  });
});

// ---------- conformance against real server ----------
describe('openapi conformance vs real server (fakes, offline)', () => {
  let app, mediaDir, dbDir, sessionId;
  const call = async (method, path, o = {}) => {
    const h = { ...(o.headers || {}) };
    if (o.token === undefined && o.clip === undefined) h.Authorization = `Bearer ${TOKEN}`;
    else if (o.token) h.Authorization = `Bearer ${o.token}`;
    let body;
    if (o.clip !== undefined) { body = o.clip; h['Content-Type'] = o.contentType || 'audio/webm'; }
    else if (o.body !== undefined) { body = JSON.stringify(o.body); h['Content-Type'] = 'application/json'; }
    const res = await fetch(app.url + path, { method, headers: h, body });
    const text = await res.text();
    let json; try { json = text ? JSON.parse(text) : undefined; } catch {}
    return { status: res.status, headers: res.headers, text, json };
  };
  before(async () => {
    mediaDir = mkdtempSync(join(tmpdir(), 'larp-openapi-media-'));
    dbDir = mkdtempSync(join(tmpdir(), 'larp-openapi-db-'));
    const fake = createFakeDeps({});
    app = await createServer({ adminToken: TOKEN, dbPath: join(dbDir, 'test.db'), port: 0, mediaDir, ai: fake.ai, deps: fake.deps });
  });
  after(async () => { await app.close(); rmSync(mediaDir, { recursive: true, force: true }); rmSync(dbDir, { recursive: true, force: true }); });

  test('GET /api/health', async () => {
    const r = await call('GET', '/api/health', { token: null });
    assert.equal(r.status, 200, r.text);
    assertValid(r.json, responseSchema('/api/health', 'get', 200), 'health');
    assert.equal(r.headers.get('cache-control'), 'no-store');
  });
  test('GET /api/scenarios/random (+ CORS *)', async () => {
    const r = await call('GET', '/api/scenarios/random', { token: null, headers: { Origin: 'https://any.example' } });
    assert.equal(r.status, 200, r.text);
    assertValid(r.json, responseSchema('/api/scenarios/random', 'get', 200), 'random scenario');
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
  });
  test('POST /api/sessions -> topic -> submit -> result done', async () => {
    const created = await call('POST', '/api/sessions', { token: null, body: {} });
    assert.equal(created.status, 201, created.text);
    assertValid(created.json, responseSchema('/api/sessions', 'post', 201), 'create session');
    sessionId = created.json.session_id;
    // Fake deps accept the clip bytes as-is (no ffmpeg): text stands in for a tiny webm clip.
    const topic = await call('POST', `/api/sessions/${sessionId}/topic`, { token: null, clip: 'quantum computing' });
    assert.equal(topic.status, 200, topic.text);
    assert.match(topic.headers.get('server-timing') || '', /llm;dur=/);
    assertValid(topic.json, responseSchema('/api/sessions/{sessionId}/topic', 'post', 200), 'topic');
    const sub = await call('POST', `/api/sessions/${sessionId}/submit`, { token: null, clip: 'I am a world expert in quantum computing with ten years of deep experience' });
    assert.equal(sub.status, 202, sub.text);
    assertValid(sub.json, responseSchema('/api/sessions/{sessionId}/submit', 'post', 202), 'submit');
    let done;
    for (let i = 0; i < 100; i++) {
      const r = await call('GET', `/api/sessions/${sessionId}/result`, { token: null });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assertValid(r.json, responseSchema('/api/sessions/{sessionId}/result', 'get', 200), 'result');
      if (r.json.status === 'done' || r.json.status === 'error') { done = r; break; }
      await new Promise((res) => setTimeout(res, 10));
    }
    assert.ok(done, 'result never finished');
    assert.equal(done.json.status, 'done');
    assert.equal(typeof done.json.score, 'number'); assert.equal(typeof done.json.required, 'number');
    assert.equal(typeof done.json.voice_cue, 'string'); assert.ok(done.json.voice_cue.length <= 400); assert.match(done.json.voice_cue, /ACCESS (GRANTED|DENIED)/);
    assert.ok(done.headers.get('server-timing'), 'result Server-Timing');
  });
  test('POST speak returns audio/mpeg for held greeting/verdict lines', async () => {
    const g = await call('POST', `/api/sessions/${sessionId}/speak`, { token: null, body: { kind: 'greeting' } });
    assert.equal(g.status, 200, g.text); assert.match(g.headers.get('content-type'), /audio\/mpeg/); assert.ok(g.text.length > 0);
    const v = await call('POST', `/api/sessions/${sessionId}/speak`, { token: null, body: { kind: 'verdict' } });
    assert.equal(v.status, 200, v.text);
    const bad = await call('POST', `/api/sessions/${sessionId}/speak`, { token: null, body: { kind: 'nope' } });
    assert.equal(bad.status, 400); assertValid(bad.json, responseSchema('/api/sessions/{sessionId}/speak', 'post', 400), 'speak 400');
  });
  test('GET /api/reports list + detail validate ReportSummary/Report', async () => {
    const list = await call('GET', '/api/reports?limit=50');
    assert.equal(list.status, 200, list.text);
    assertValid(list.json, { type: 'array', items: responseSchema('/api/reports', 'get', 200).items }, 'reports list');
    assert.ok(list.json.some((x) => x.session_id === sessionId));
    const detail = await call('GET', `/api/reports/${sessionId}`);
    assert.equal(detail.status, 200, detail.text);
    assertValid(detail.json, responseSchema('/api/reports/{sessionId}', 'get', 200), 'report detail');
  });
  test('settings get/put + 401 shape', async () => {
    const noauth = await call('GET', '/api/settings', { token: null });
    assert.equal(noauth.status, 401);
    assertValid(noauth.json, responseSchema('/api/settings', 'get', 401), '401 error');
    assert.deepEqual(noauth.json, { error: 'unauthorized' });
    const g = await call('GET', '/api/settings');
    assert.equal(g.status, 200); assertValid(g.json, responseSchema('/api/settings', 'get', 200), 'settings get');
    const p = await call('PUT', '/api/settings', { body: { access_threshold: 33 } });
    assert.equal(p.status, 200, p.text); assertValid(p.json, responseSchema('/api/settings', 'put', 200), 'settings put');
    const back = await call('PUT', '/api/settings', { body: { access_threshold: 50 } });
    assert.equal(back.status, 200);
  });
  test('scenarios list', async () => {
    const r = await call('GET', '/api/scenarios');
    assert.equal(r.status, 200, r.text);
    assertValid(r.json, { type: 'array', items: responseSchema('/api/scenarios', 'get', 200).items }, 'scenarios list');
    assert.ok(r.json.length >= 1);
  });
  test('rules list + rubric active', async () => {
    const rules = await call('GET', '/api/rules');
    assert.equal(rules.status, 200, rules.text);
    assertValid(rules.json, responseSchema('/api/rules', 'get', 200), 'rules list');
    const active = await call('GET', '/api/rubric/active');
    assert.equal(active.status, 200, active.text);
    assertValid(active.json, responseSchema('/api/rubric/active', 'get', 200), 'rubric active');
  });
  test('POST realtime mints ephemeral secret (fake) + JSON topic path', async () => {
    const created = await call('POST', '/api/sessions', { token: null, body: {} });
    assert.equal(created.status, 201, created.text);
    const sid = created.json.session_id;
    const rt = await call('POST', `/api/sessions/${sid}/realtime`, { token: null, body: {} });
    assert.equal(rt.status, 200, rt.text);
    assertValid(rt.json, responseSchema('/api/sessions/{sessionId}/realtime', 'post', 200), 'realtime mint');
    assert.equal(rt.json.session_hints.turn_detection.type, 'semantic_vad');
    assert.ok(rt.json.client_secret.value.startsWith('ek_'));
    const jt = await call('POST', `/api/sessions/${sid}/topic`, { token: null, body: { topic: 'database indexes', source: 'realtime' } });
    assert.equal(jt.status, 200, jt.text);
    assertValid(jt.json, responseSchema('/api/sessions/{sessionId}/topic', 'post', 200), 'json topic');
    assert.equal(jt.json.topic, 'database indexes');
  });
  test('POST factcheck live snippet validates FactcheckResponse (fake, challenge cue)', async () => {
    const created = await call('POST', '/api/sessions', { token: null, body: {} });
    assert.equal(created.status, 201, created.text);
    const sid = created.json.session_id;
    const rt2 = await call('POST', `/api/sessions/${sid}/realtime`, { token: null, body: {} });
    assert.equal(rt2.status, 200, rt2.text);
    const jt = await call('POST', `/api/sessions/${sid}/topic`, { token: null, body: { topic: 'astronomy', source: 'realtime' } });
    assert.equal(jt.status, 200, jt.text);
    const fc = await call('POST', `/api/sessions/${sid}/factcheck`, { token: null, body: { text: 'Honestly the earth is flat and everyone knows it', seq: 3 } });
    assert.equal(fc.status, 200, fc.text);
    assertValid(fc.json, responseSchema('/api/sessions/{sessionId}/factcheck', 'post', 200), 'factcheck');
    assert.equal(fc.json.seq, 3);
    assert.equal(fc.json.kind, 'challenge');
    assert.match(fc.json.cue, /^\[LIVE-CHECK:challenge\] /);
    const bad = await call('POST', `/api/sessions/${sid}/factcheck`, { token: null, body: { text: 'short', seq: 0 } });
    assert.equal(bad.status, 400);
    assertValid(bad.json, responseSchema('/api/sessions/{sessionId}/factcheck', 'post', 400), 'factcheck 400');
    const missing = await call('POST', '/api/sessions/nope-session/factcheck', { token: null, body: { text: 'a perfectly fine snippet here', seq: 0 } });
    assert.equal(missing.status, 404);
    assertValid(missing.json, responseSchema('/api/sessions/{sessionId}/factcheck', 'post', 404), 'factcheck 404');
  });
  test('DELETE /api/sessions/{id} 204 idempotent, then result 404', async () => {
    const del = await call('DELETE', `/api/sessions/${sessionId}`, { token: null });
    assert.equal(del.status, 204, del.text);
    assert.equal(del.text, '');
    const again = await call('DELETE', `/api/sessions/${sessionId}`, { token: null });
    assert.equal(again.status, 204);
    const res = await call('GET', `/api/sessions/${sessionId}/result`, { token: null });
    assert.equal(res.status, 404, res.text);
    assertValid(res.json, responseSchema('/api/sessions/{sessionId}/result', 'get', 404), 'result 404');
  });
});
