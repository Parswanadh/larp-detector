// Offline tests for ops/latency-check.mjs against a fake chunked server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarize, evaluateBudgets, runLatencyCheck, formatTable, fetchAdminLatency, readAdminTokenFile, adminBudgetStats, formatAdminLatency } from './latency-check.mjs';

test('summarize/evaluateBudgets/formatTable math', () => {
  assert.deepEqual(summarize([100, 200, 300]), { n: 3, p50: 200, p90: 300, max: 300 });
  assert.deepEqual(summarize([]), { n: 0, p50: null, p90: null, max: null });
  const rows = evaluateBudgets(
    { a_ms: summarize([100, 100]), b_ms: summarize([9999]) },
    { a_ms: { p50: 150, p90: 150 }, b_ms: { p50: 100, p90: 100 } },
  );
  assert.equal(rows.find((r) => r.step === 'a_ms').status, 'PASS');
  assert.equal(rows.find((r) => r.step === 'b_ms').status, 'FAIL');
  assert.match(formatTable(rows), /PASS/);
  assert.match(formatTable(rows), /FAIL/);
});

let server; let base; let topicClip; let larpClip;
before(async () => {
  const sessions = new Map();
  server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const json = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    // drain body
    const chunks = []; for await (const c of req) chunks.push(c);
    if (p === '/api/admin/latency') {
      if (req.headers.authorization !== 'Bearer test-token-1234567890') return json(401, { error: 'unauthorized' });
      return json(200, { window: 200, steps: { tts_ttfb_greeting_ms: { n: 4, p50: 100, p90: 150, max: 900 }, topic_total_ms: { n: 2, p50: 3000, p90: 3000, max: 3000 } } });
    }
    if (p === '/api/sessions' && req.method === 'POST') {
      const id = 'fake-session-id-123456';
      sessions.set(id, { topic: false, done: false });
      return json(201, { session_id: id, greeting: 'hi there friend' });
    }
    const m = p.match(/^\/api\/sessions\/([^/]+)\/(speak|topic|submit|result)$/);
    const del = p.match(/^\/api\/sessions\/([^/]+)$/);
    if (del && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    if (!m) return json(404, { error: 'not_found' });
    const s = sessions.get(m[1]);
    if (!s) return json(404, { error: 'not_found' });
    if (m[2] === 'speak') {
      res.writeHead(200, { 'Content-Type': 'audio/pcm', 'Cache-Control': 'no-store', 'Server-Timing': 'tts-ttfb;dur=3' });
      res.write(Buffer.from('chunk1-'));
      setTimeout(() => { res.write(Buffer.from('chunk2')); res.end(); }, 15);
      return;
    }
    if (m[2] === 'topic') { s.topic = true; return json(200, { topic: 'fake topic', bouncer_line: 'fake topic? pitch it' }); }
    if (m[2] === 'submit') { s.done = true; return json(202, { status: 'processing' }); }
    if (m[2] === 'result') { return json(200, s.done ? { status: 'done', access: 'granted' } : { status: 'processing' }); }
    return json(404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), 'latency-check-'));
  topicClip = join(dir, 'topic.webm'); larpClip = join(dir, 'expert.webm');
  await writeFile(topicClip, Buffer.from('fake-topic-clip'));
  await writeFile(larpClip, Buffer.from('fake-larp-clip'));
});
after(() => new Promise((r) => server.close(r)));

test('runLatencyCheck against fake server measures all steps', async () => {
  const result = await runLatencyCheck({ base, runs: 2, topicClip, larpClip, pollIntervalMs: 10 });
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  for (const k of ['session_create_ms', 'greeting_tts_first_byte_ms', 'topic_reply_text_ms', 'topic_reply_ttfb_ms', 'verdict_text_ms', 'verdict_ttfb_ms']) {
    assert.equal(result.stats[k].n, 2, k);
    assert.ok(Number.isFinite(result.stats[k].p50), k);
  }
  assert.ok(result.stats.verdict_text_ms.p50 >= result.stats.topic_reply_text_ms.p50 - 200);
});

test('--admin-token-file mode reads server metrics, maps budgets, rejects bad tokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'latency-admin-'));
  const tokenPath = join(dir, 'admin_token');
  await writeFile(tokenPath, '  test-token-1234567890\n');
  assert.equal(await readAdminTokenFile(tokenPath), 'test-token-1234567890');
  await assert.rejects(() => readAdminTokenFile(join(dir, 'does-not-exist')), /not readable/);

  const payload = await fetchAdminLatency({ base, tokenFile: tokenPath });
  assert.equal(payload.steps.tts_ttfb_greeting_ms.p50, 100);
  assert.match(formatAdminLatency(payload), /tts_ttfb_greeting_ms/);

  const stats = adminBudgetStats(payload, {
    greeting_tts_first_byte_ms: { p50: 1000, p90: 2000 },
    topic_reply_ttfb_ms: { p50: 2500, p90: 4000 },
    verdict_ttfb_ms: { p50: 9000, p90: 13000 },
  });
  const rows = evaluateBudgets(stats, {
    greeting_tts_first_byte_ms: { p50: 1000, p90: 2000 },
    topic_reply_ttfb_ms: { p50: 2500, p90: 4000 },
    verdict_ttfb_ms: { p50: 9000, p90: 13000 },
  });
  assert.equal(rows.find((r) => r.step === 'greeting_tts_first_byte_ms').status, 'PASS');
  assert.equal(rows.find((r) => r.step === 'topic_reply_ttfb_ms').status, 'FAIL');
  assert.equal(rows.find((r) => r.step === 'verdict_ttfb_ms').status, 'no_data', 'unmapped budget step stays no_data, never fabricated');

  await assert.rejects(
    () => fetchAdminLatency({ base, token: 'wrong-token-value-0000' }),
    /admin latency HTTP 401/,
  );
});
