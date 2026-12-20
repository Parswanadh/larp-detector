// qa/security/blackbox.mjs — safe, non-destructive black-box security probes.
// Usage:  BASE_URL=http://127.0.0.1:8787 ADMIN_TOKEN_FILE=/path/to/token node qa/security/blackbox.mjs
//         (or ADMIN_TOKEN env; the token is never printed)
// Exit code 0 = all non-SKIP probes PASS, 1 = any FAIL.
import http from 'node:http';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function rawHttp({ base, method, path, headers = {}, chunkedBody = null, lieContentLength = null, timeoutMs = 8000 }) {
  return new Promise((resolve) => {
    const u = new URL(base);
    const req = http.request({ host: u.hostname, port: u.port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => { try { req.destroy(); } catch {} resolve({ status: 0, headers: {}, text: '(timeout)' }); });
    req.on('error', () => { /* response handler resolves; ignore socket errors after 413 aborts */ });
    if (chunkedBody != null) {
      // No Content-Length header => Transfer-Encoding: chunked from Node.
      const step = 16 * 1024;
      for (let i = 0; i < chunkedBody.length; i += step) {
        try { req.write(chunkedBody.subarray(i, i + step)); } catch { break; }
      }
      try { req.end(); } catch {}
    } else if (lieContentLength != null) {
      try { req.write(Buffer.alloc(0)); } catch {} // flush headers only, send no body
      setTimeout(() => { try { req.destroy(); } catch {} }, timeoutMs);
    } else {
      req.end();
    }
  });
}

export async function runProbes(baseUrl, { adminToken = null, realSaveBody = false } = {}) {
  const base = String(baseUrl).replace(/\/+$/, '');
  const results = [];
  const record = (name, ok, detail = '') => results.push({ name, status: ok === null ? 'SKIP' : ok ? 'PASS' : 'FAIL', detail });
  const hasStack = (t) => /at\s+.*\(.*:\d+:\d+\)/.test(t) || t.includes('node_modules') || /\.js:\d+/.test(t);
  async function call(method, path, o = {}) {
    const headers = { ...(o.headers || {}) };
    let body;
    if (o.raw !== undefined) body = o.raw;
    else if (o.body !== undefined) { body = JSON.stringify(o.body); headers['Content-Type'] = 'application/json'; }
    else if (o.clip !== undefined) { body = o.clip; headers['Content-Type'] = o.contentType || 'audio/webm'; }
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    const res = await fetch(base + path, { method, headers, body, redirect: 'manual' });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }

  // 1 health
  let r = await call('GET', '/api/health');
  record('health-ok-no-stack', r.status === 200 && r.json?.ok === true && !hasStack(r.text), `status=${r.status}`);

  // 2-5 auth
  r = await call('GET', '/api/settings');
  record('admin-no-auth-401', r.status === 401 && String(r.headers.get('www-authenticate') || '').includes('Bearer') && !hasStack(r.text), `status=${r.status}`);
  r = await call('GET', '/api/settings', { token: 'wrong-token-for-probe' });
  record('admin-wrong-token-401', r.status === 401, `status=${r.status}`);
  if (adminToken) {
    r = await call('GET', `/api/settings?token=${encodeURIComponent(adminToken)}`);
    record('admin-query-token-rejected', r.status === 401, `status=${r.status} (token must not work via query string)`);
    r = await call('GET', '/api/settings', { token: adminToken });
    record('admin-valid-token-200', r.status === 200, `status=${r.status}`);
  } else { record('admin-query-token-rejected', null, 'no token configured'); record('admin-valid-token-200', null, 'no token configured'); }

  // 6 unknown session (no enumeration oracle beyond capability id)
  r = await call('GET', '/api/sessions/AAAAAAAAAAAAAAAAAAAAAA/result');
  record('unknown-session-404', r.status === 404 && !hasStack(r.text), `status=${r.status}`);

  // 7 session id entropy + cleanup
  const s1 = await call('POST', '/api/sessions', { body: {} });
  const s2 = await call('POST', '/api/sessions', { body: {} });
  const idOk = (j) => j?.session_id && j.session_id.length >= 22 && /^[A-Za-z0-9_-]+$/.test(j.session_id);
  record('session-id-entropy', s1.status === 201 && s2.status === 201 && idOk(s1.json) && idOk(s2.json) && s1.json.session_id !== s2.json.session_id, `len=${s1.json?.session_id?.length}`);
  for (const j of [s1.json, s2.json]) if (j?.session_id) await call('DELETE', `/api/sessions/${j.session_id}`).catch(() => {});

  // 8-12 static traversal (expect 404/400, never source)
  const trav = [
    ['traversal-encoded', '/admin/%2e%2e%2fserver%2findex.js'],
    ['traversal-double-encoded', '/admin/%252e%252e%252fserver%252findex.js'],
    ['traversal-backslash', '/admin/%2e%2e%5cserver%5cindex.js'],
    ['traversal-null-byte', '/admin/index.html%00.png'],
    ['static-dotfile-blocked', '/admin/.env'],
  ];
  for (const [name, p] of trav) {
    r = await call('GET', p);
    record(name, (r.status === 400 || r.status === 404) && !r.text.includes('createServer') && !r.text.includes('ADMIN_TOKEN'), `status=${r.status}`);
  }

  // 13 CSP on admin HTML (SKIP if UI not built)
  r = await call('GET', '/admin/');
  if (r.status === 200) record('static-html-csp', !!r.headers.get('content-security-policy'), `csp=${(r.headers.get('content-security-policy') || '').slice(0, 60)}`);
  else record('static-html-csp', null, `admin UI status=${r.status} (not built?)`);

  // 14 security headers on API
  r = await call('GET', '/api/health');
  record('api-security-headers', r.headers.get('x-content-type-options') === 'nosniff' && r.headers.get('x-frame-options') === 'DENY' && !!r.headers.get('referrer-policy'), '');

  // 15-17 JSON body handling
  r = await call('POST', '/api/sessions', { raw: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }), headers: { 'Content-Type': 'application/json' } });
  record('oversize-json-content-length-413', r.status === 413, `status=${r.status}`);
  const chunked = await rawHttp({ base, method: 'POST', path: '/api/sessions', headers: { 'Content-Type': 'application/json' }, chunkedBody: Buffer.from(JSON.stringify({ pad: 'x'.repeat(70 * 1024) })) });
  record('oversize-json-chunked-413', chunked.status === 413, `status=${chunked.status} (chunked, no Content-Length)`);
  r = await call('POST', '/api/sessions', { raw: '{not json', headers: { 'Content-Type': 'application/json' } });
  record('malformed-json-400-no-stack', r.status === 400 && !hasStack(r.text), `status=${r.status}`);

  // 18-19 clip upload handling (needs a session; cleaned up after)
  const ses = await call('POST', '/api/sessions', { body: {} });
  if (ses.json?.session_id) {
    const sid = ses.json.session_id;
    r = await call('POST', `/api/sessions/${sid}/topic`, { clip: 'hello', contentType: 'text/plain' });
    record('clip-wrong-content-type-415', r.status === 415, `status=${r.status}`);
    if (realSaveBody) {
      const lie = await rawHttp({ base, method: 'POST', path: `/api/sessions/${sid}/topic`, headers: { 'Content-Type': 'audio/webm', 'Content-Length': '999999999' }, lieContentLength: 999999999, timeoutMs: 5000 });
      record('clip-oversize-content-length-413', lie.status === 413, `status=${lie.status} (headers only, server must reject from Content-Length before body)`);
    } else record('clip-oversize-content-length-413', null, 'skipped with fake saveBody (unit-tested in blackbox.test.mjs)');
    await call('DELETE', `/api/sessions/${sid}`).catch(() => {});
  } else record('clip-wrong-content-type-415', null, 'could not create session');

  // 20 CORS preflight
  r = await call('OPTIONS', '/api/sessions/abc/topic', { headers: { Origin: 'https://probe.example', 'Access-Control-Request-Method': 'POST' } });
  record('cors-preflight-public', r.status === 204 && !!r.headers.get('access-control-allow-origin'), `status=${r.status} acao=${r.headers.get('access-control-allow-origin')}`);

  // 21 method confusion
  const sid2 = (await call('POST', '/api/sessions', { body: {} })).json?.session_id;
  let m1 = await rawHttp({ base, method: 'TRACE', path: '/api/health' }); // fetch() refuses TRACE
  let m2 = sid2 ? await call('PUT', `/api/sessions/${sid2}/result`) : { status: 0 };
  record('method-confusion', m1.status !== 200 && (m2.status === 404 || m2.status === 405), `TRACE=${m1.status} PUT result=${m2.status}`);
  if (sid2) await call('DELETE', `/api/sessions/${sid2}`).catch(() => {});

  // 22 DELETE unknown idempotent (no oracle)
  r = await call('DELETE', '/api/sessions/AAAAAAAAAAAAAAAAAAAAAA');
  record('delete-unknown-idempotent-204', r.status === 204, `status=${r.status}`);

  // 23 unknown route no leak
  r = await call('GET', '/definitely-not-a-route');
  record('unknown-route-no-leak', r.status === 404 && !hasStack(r.text) && !r.text.includes('server/index'), `status=${r.status}`);

  // 24 CF header from direct peer must not crash routing (bucket logic unit-tested in-process)
  r = await call('GET', '/api/health', { headers: { 'CF-Connecting-IP': '203.0.113.99' } });
  record('cf-header-tolerated', r.status === 200, `status=${r.status}`);

  return results;
}

async function main() {
  const base = process.env.BASE_URL || 'http://127.0.0.1:8787';
  let token = process.env.ADMIN_TOKEN || null;
  if (!token && process.env.ADMIN_TOKEN_FILE) {
    try { token = readFileSync(process.env.ADMIN_TOKEN_FILE, 'utf8').trim(); } catch (e) { console.error(`cannot read ADMIN_TOKEN_FILE: ${e.message}`); }
  }
  const results = await runProbes(base, { adminToken: token, realSaveBody: true });
  let fails = 0;
  for (const x of results) {
    console.log(`${x.status.padEnd(4)} ${x.name}${x.detail ? ` — ${x.detail}` : ''}`);
    if (x.status === 'FAIL') fails++;
  }
  console.log(`\n${results.filter((x) => x.status === 'PASS').length} PASS, ${fails} FAIL, ${results.filter((x) => x.status === 'SKIP').length} SKIP (base=${base})`);
  process.exit(fails ? 1 : 0);
}

const isMain = (() => { try { return process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) main().catch((e) => { console.error(`probe error: ${e.message}`); process.exit(2); });
