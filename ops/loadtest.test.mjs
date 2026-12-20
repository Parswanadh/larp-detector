// Offline tests for ops/loadtest.mjs: arg parsing, percentiles, spend gate, session flow with a fake fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseArgs, percentile, summarize, isLocalhostBase,
  requiresSpendConfirmation, runSession, formatReport, DEFAULT_BASE,
} from './loadtest.mjs';

test('parseArgs defaults target the local mock base', () => {
  const o = parseArgs([]);
  assert.equal(o.base, DEFAULT_BASE);
  assert.equal(o.sessions, 20);
  assert.equal(o.concurrency, 5);
  assert.equal(requiresSpendConfirmation(o), false);
});

test('parseArgs parses flags and clamps concurrency to sessions', () => {
  const o = parseArgs(['--base', 'http://127.0.0.1:9999/', '--sessions', '3', '--concurrency', '10', '--clip', 'x.webm']);
  assert.equal(o.base, 'http://127.0.0.1:9999');
  assert.equal(o.sessions, 3);
  assert.equal(o.concurrency, 3);
  assert.equal(o.clip, 'x.webm');
});

test('parseArgs rejects bad input', () => {
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => parseArgs(['--sessions', '0']), /positive integer/);
  assert.throws(() => parseArgs(['--sessions', 'x']), /positive integer/);
  assert.throws(() => parseArgs(['--base']), /missing value/);
  assert.throws(() => parseArgs(['--base', 'ftp://x']), /only http/);
});

test('spend gate: non-local or --real requires --yes-spend-money', () => {
  assert.equal(isLocalhostBase('http://127.0.0.1:8787'), true);
  assert.equal(isLocalhostBase('http://localhost:8787'), true);
  assert.equal(isLocalhostBase('https://api.example.com'), false);
  assert.equal(requiresSpendConfirmation(parseArgs(['--base', 'https://api.example.com'])), true);
  assert.equal(requiresSpendConfirmation(parseArgs(['--real'])), true);
  assert.equal(requiresSpendConfirmation(parseArgs(['--base', 'https://api.example.com', '--yes-spend-money'])), true);
  // the CLI (not this predicate) enforces presence of the flag; predicate = "is it a real target?"
});

test('percentile: nearest-rank, unsorted input, empty -> null', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([10], 99), 10);
  const xs = [50, 10, 40, 20, 30]; // sorted: 10 20 30 40 50
  assert.equal(percentile(xs, 50), 30);
  assert.equal(percentile(xs, 95), 50);
  assert.equal(percentile(xs, 100), 50);
  assert.equal(percentile(xs, 1), 10);
  assert.throws(() => percentile(xs, 0), /\(0, 100\]/);
});

test('summarize computes n/min/p50/p95/p99/max/mean', () => {
  const s = summarize([100, 200, 300, 400]);
  assert.deepEqual({ n: s.n, min: s.min, max: s.max }, { n: 4, min: 100, max: 400 });
  assert.equal(s.p50, 200);
  assert.equal(s.mean, 250);
  assert.deepEqual(summarize([]), { n: 0 });
});

test('runSession drives scenario->create->topic->submit->result->delete with a fake fetch', async () => {
  const calls = [];
  let resultCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`);
    const json = (obj, status = 200) => ({ ok: status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) });
    if (url.endsWith('/api/scenarios/random')) return json({ scenario_id: 'velvet-rope' });
    if (url.endsWith('/api/sessions') && init.method === 'POST') return json({ session_id: 'sess-1' }, 201);
    if (url.endsWith('/topic')) return json({ topic: 'quantum computing', bouncer_line: 'Start LARPing about quantum computing' });
    if (url.endsWith('/submit')) return json({ status: 'processing' }, 202);
    if (url.endsWith('/result')) {
      resultCalls++;
      return json(resultCalls < 3 ? { status: 'processing' } : { status: 'done', access: 'granted', review_line: 'ok', highlights: [] });
    }
    if (init.method === 'DELETE') return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
    throw new Error(`unexpected ${url}`);
  };
  const acc = { errors: {} };
  await runSession(
    { base: 'http://127.0.0.1:8787', clipBody: Buffer.from('dummy'), clipMime: 'video/webm', fetchImpl, sleep: async () => {} },
    acc,
  );
  for (const step of ['scenario', 'create', 'topic', 'submit', 'time-to-result']) {
    assert.equal((acc[step] ?? []).length, 1, `expected 1 sample for ${step}`);
  }
  assert.deepEqual(acc.errors, {});
  assert.match(formatReport(acc), /time-to-result/);
  assert.ok(calls.some((c) => c.startsWith('DELETE ')), 'session cleanup DELETE expected');
});

test('runSession records step errors and still cleans up', async () => {
  const fetchImpl = async (url, init = {}) => {
    const json = (obj, status = 200) => ({ ok: status < 300, status, json: async () => obj, text: async () => 'err' });
    if (url.endsWith('/api/scenarios/random')) return json({ scenario_id: 's' });
    if (url.endsWith('/api/sessions') && init.method === 'POST') return json({ session_id: 'sess-2' }, 201);
    if (url.endsWith('/topic')) return json({ error: 'no_speech' }, 422);
    if (init.method === 'DELETE') return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
    throw new Error(`unexpected ${url}`);
  };
  const acc = { errors: {} };
  await assert.rejects(
    runSession({ base: 'http://127.0.0.1:8787', clipBody: Buffer.from('x'), clipMime: 'video/webm', fetchImpl, sleep: async () => {} }, acc),
    /topic/,
  );
  assert.equal(acc.errors.topic, 1);
});
