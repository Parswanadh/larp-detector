// Offline tests for ops/live-verify.mjs against a fake upstream.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLiveVerifyArgs, evaluateStreaming, runLiveVerify, formatLiveTable } from './live-verify.mjs';

test('parseLiveVerifyArgs defaults and overrides', () => {
  const d = parseLiveVerifyArgs([]);
  assert.equal(d.base, 'https://localhost.parswanadh.dev');
  assert.equal(d.loopback, 'http://127.0.0.1:8787');
  assert.equal(d.sessionCreateMaxMs, 300);
  const o = parseLiveVerifyArgs(['--base', 'https://x.example/', '--loopback', 'http://127.0.0.1:8822', '--admin-token-file', '/tmp/tok']);
  assert.equal(o.base, 'https://x.example');
  assert.equal(o.loopback, 'http://127.0.0.1:8822');
  assert.equal(o.adminTokenFile, '/tmp/tok');
  assert.throws(() => parseLiveVerifyArgs(['--nope']), /unknown argument/);
});

test('evaluateStreaming: buffered public stream fails, same-order passes', () => {
  assert.equal(evaluateStreaming({ loopbackTtfbMs: 10, publicTtfbMs: 4000, publicTotalMs: 4100 }).status, 'FAIL');
  assert.equal(evaluateStreaming({ loopbackTtfbMs: 10, publicTtfbMs: 60, publicTotalMs: 4100 }).status, 'PASS');
  assert.equal(evaluateStreaming({ loopbackTtfbMs: 200, publicTtfbMs: 90, publicTotalMs: 3000 }).status, 'PASS');
  assert.equal(evaluateStreaming({}).status, 'FAIL');
});

let server; let base; let tokenFile;
before(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const json = (s, o, extra = {}) => { res.writeHead(s, { 'Content-Type': 'application/json', ...extra }); res.end(JSON.stringify(o)); };
    const chunks = []; for await (const c of req) chunks.push(c);
    if (p === '/api/health') return json(200, { ok: true, ai_configured: true });
    if (p === '/' || p === '/play/' || p === '/admin/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'self'" });
      return res.end('<html>ok</html>');
    }
    if (p === '/api/scenarios/random') return json(200, { name: 'Fake Scenario', character_card: { name: 'Fake Bouncer' } });
    if (p === '/api/admin/latency') {
      if (req.headers.authorization !== 'Bearer test-token-1234567890') return json(401, { error: 'unauthorized' });
      return json(200, { window: 200, steps: { tts_ttfb_greeting_ms: { n: 3, p50: 120, p90: 240, max: 240 } } });
    }
    if (p === '/api/sessions' && req.method === 'POST') return json(201, { session_id: 'fake-session-1', greeting: 'hello there' });
    const speak = p.match(/^\/api\/sessions\/([^/]+)\/speak$/);
    if (speak && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'audio/pcm' });
      res.write(Buffer.from('chunk1-'));
      setTimeout(() => { res.write(Buffer.from('chunk2')); res.end(); }, 15);
      return undefined;
    }
    const del = p.match(/^\/api\/sessions\/([^/]+)$/);
    if (del && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    return json(404, { error: 'not_found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), 'live-verify-'));
  tokenFile = join(dir, 'admin_token');
  await writeFile(tokenFile, 'test-token-1234567890\n');
});
after(() => new Promise((r) => server.close(r)));

test('runLiveVerify passes against fake upstream incl. admin latency', async () => {
  const { rows, exitCode } = await runLiveVerify({ base, loopback: base, adminTokenFile: tokenFile, sessionCreateMaxMs: 5000 });
  assert.equal(exitCode, 0, formatLiveTable(rows));
  for (const check of ['health', 'page-root', 'page-play', 'page-admin', 'csp-header', 'scenario-random', 'session-create', 'speak-loopback', 'speak-public', 'streaming-no-buffer', 'admin-latency']) {
    const row = rows.find((r) => r.check === check);
    assert.ok(row, `row ${check}`);
    assert.equal(row.status, 'PASS', `${check}: ${row.detail}`);
  }
  assert.match(rows.adminLatencyTable, /tts_ttfb_greeting_ms/);
});

test('runLiveVerify skips admin-latency without a token file and fails health on dead base', async () => {
  const ok = await runLiveVerify({ base, loopback: base, sessionCreateMaxMs: 5000 });
  assert.equal(ok.rows.find((r) => r.check === 'admin-latency').status, 'SKIP');
  const dead = await runLiveVerify({ base: 'http://127.0.0.1:1', loopback: base, timeoutMs: 1000, sessionCreateMaxMs: 5000 });
  assert.equal(dead.exitCode, 1);
  assert.equal(dead.rows.find((r) => r.check === 'health').status, 'FAIL');
});
