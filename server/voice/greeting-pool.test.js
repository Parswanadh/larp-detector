import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGreetingPool, parseGreetingPoolSize, scenarioPersonaHash, MAX_GREETING_POOL_SIZE } from './greeting-pool.js';
import { fallbackGreeting } from './lines.js';
import { createServer } from '../index.js';
import { createFakeDeps } from '../game/fakes.js';

const TOKEN = 'test-token-1234';
const scenario = (id = 'velvet-rope', over = {}) => ({
  id, name: 'Velvet Rope', enabled: true, character_card: null,
  script: { intro: "Halt. I'm the bouncer.", ask_topic: "What's your topic?", start_larp: 'Go {topic}.', thinking: 'Hmm', judging_lines: ['a', 'b'] },
  templates: { granted: ['in {topic}'] },
  ...over,
});
const waitFor = async (fn, timeoutMs = 3000) => {
  const t0 = Date.now();
  for (;;) {
    if (fn()) return;
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};
// Distinct generated-style lines per call, derived from the scenario persona.
function countingGenerator(state = {}) {
  let n = state.n || 0;
  const calls = [];
  const fn = async ({ scenario: s }) => {
    calls.push(s?.id);
    if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs));
    n++;
    state.n = n;
    return `${s?.script?.intro || 'Hey'} Variant ${n} for ${s?.name} — what is your topic?`;
  };
  fn.calls = calls;
  return fn;
}

describe('greeting pool (unit, fake generator)', () => {
  test('parse size: default 6, 0 disables, garbage falls back, hard cap bounds memory', () => {
    assert.equal(parseGreetingPoolSize(undefined), 6);
    assert.equal(parseGreetingPoolSize('0'), 0);
    assert.equal(parseGreetingPoolSize(0), 0);
    assert.equal(parseGreetingPoolSize('3'), 3);
    assert.equal(parseGreetingPoolSize('nope'), 6);
    assert.equal(parseGreetingPoolSize(9999), MAX_GREETING_POOL_SIZE);
    assert.equal(parseGreetingPoolSize(-2), 0);
  });

  test('fill, consume, refill; no repeat of the immediately previous pick', async () => {
    const gen = countingGenerator();
    const pool = createGreetingPool({ size: 3, generateGreeting: gen, random: () => 0, logger: false });
    const s = scenario();
    await pool.warmScenario(s);
    assert.equal(pool.peek(s.id).length, 3);
    assert.equal(new Set(pool.peek(s.id)).size, 3);
    assert.equal(gen.calls.length, 3);
    let prev = null;
    for (let i = 0; i < 8; i++) {
      const g = pool.take(s);
      assert.ok(g && /topic/i.test(g), `take ${i}: ${g}`);
      assert.notEqual(g, prev, 'must not repeat the previous pick');
      prev = g;
      await waitFor(() => pool.peek(s.id).length === 3); // take-one-then-refill
    }
    assert.ok(gen.calls.length >= 3 + 8, `refills happened (${gen.calls.length})`);
    pool.stop();
  });

  test('empty pool: take returns null immediately and kicks a background refill', async () => {
    const gen = countingGenerator({ delayMs: 25 });
    const pool = createGreetingPool({ size: 2, generateGreeting: gen, logger: false });
    const s = scenario();
    const t0 = Date.now();
    assert.equal(pool.take(s), null);
    assert.ok(Date.now() - t0 < 5000, 'take must not wait for generation');
    await waitFor(() => pool.peek(s.id).length === 2);
    assert.ok(pool.take(s));
    pool.stop();
  });

  test('scenario edit / persona-irrelevant edit / prompt-version change invalidation', async () => {
    let version = 'v1';
    const gen = countingGenerator();
    const pool = createGreetingPool({ size: 2, generateGreeting: gen, promptVersion: () => version, logger: false, random: () => 0 });
    const s = scenario();
    await pool.warmScenario(s);
    assert.ok(pool.peek(s.id).join(' ').includes('Velvet Rope'));
    // templates/mission are not persona-relevant: pool kept
    pool.syncScenario({ ...s, mission: 'A different mission entirely.', templates: { denied: ['no {topic}'] } });
    assert.equal(pool.peek(s.id).length, 2);
    // persona edit (name) invalidates synchronously, then refills with new persona
    pool.syncScenario({ ...s, name: 'Neon Door' });
    assert.equal(pool.peek(s.id).length, 0);
    await waitFor(() => pool.peek(s.id).length === 2);
    assert.ok(pool.peek(s.id).every((l) => l.includes('Neon Door')));
    // prompt version change invalidates even with an unchanged scenario
    version = 'v2';
    assert.notEqual(scenarioPersonaHash(s, 'v2'), scenarioPersonaHash(s, 'v1'));
    pool.syncScenario(s);
    assert.equal(pool.peek(s.id).length, 0);
    await waitFor(() => pool.peek(s.id).length >= 1);
    pool.stop();
  });

  test('disabled scenario is excluded from warm and cleared on sync/take', async () => {
    const gen = countingGenerator();
    const pool = createGreetingPool({ size: 2, generateGreeting: gen, logger: false });
    const on = scenario('on-one');
    const off = scenario('off-one', { enabled: false });
    await pool.warm([on, off]);
    assert.deepEqual(gen.calls.filter((id) => id === 'off-one'), []);
    assert.equal(pool.peek('on-one').length, 2);
    assert.equal(pool.take(off), null);
    pool.syncScenario({ ...on, enabled: false });
    assert.equal(pool.peek('on-one').length, 0);
    pool.stop();
  });

  test('errors, hangs, fallback-template and junk output never throw and never pool', async () => {
    const s = scenario();
    const throwing = createGreetingPool({ size: 2, logger: false, backoffBaseMs: 5, generateGreeting: async () => { throw new Error('boom'); } });
    await throwing.warmScenario(s);
    assert.equal(throwing.peek(s.id).length, 0);
    assert.equal(throwing.take(s), null);
    throwing.stop();

    const hanging = createGreetingPool({ size: 2, logger: false, timeoutMs: 25, generateGreeting: () => new Promise(() => {}) });
    const t0 = Date.now();
    await hanging.warmScenario(s); // hard timeout, resolves instead of hanging
    assert.ok(Date.now() - t0 < 15000);
    assert.equal(hanging.peek(s.id).length, 0);
    hanging.stop();

    const fb = createGreetingPool({ size: 2, logger: false, backoffBaseMs: 5, generateGreeting: async () => fallbackGreeting(s) });
    await fb.warmScenario(s);
    assert.equal(fb.peek(s.id).length, 0, 'the fallback template itself is never pooled');
    fb.stop();

    const junk = createGreetingPool({ size: 2, logger: false, backoffBaseMs: 5, generateGreeting: async () => '{topic} access granted https://evil.example' });
    await junk.warmScenario(s);
    assert.equal(junk.peek(s.id).length, 0);
    junk.stop();
  });

  test('global concurrency is capped at 2 and clamped', async () => {
    let activeNow = 0, maxSeen = 0;
    const gen = async ({ scenario: sc }) => {
      activeNow++; maxSeen = Math.max(maxSeen, activeNow);
      await new Promise((r) => setTimeout(r, 15));
      activeNow--;
      return `Line for ${sc.id} ${Math.random()} — what is your topic?`;
    };
    const pool = createGreetingPool({ size: 3, concurrency: 99, generateGreeting: gen, logger: false });
    assert.equal(pool.concurrency, 2);
    await pool.warm([scenario('s1'), scenario('s2'), scenario('s3'), scenario('s4')]);
    assert.ok(maxSeen <= 2, `max concurrent generations ${maxSeen} must be <= 2`);
    assert.equal(pool.inspect().scenarios.s4.count, 3);
    pool.stop();
  });

  test('disabled pool (size 0): warm/take are no-ops, generator never called', async () => {
    const gen = countingGenerator();
    const pool = createGreetingPool({ size: 0, generateGreeting: gen, logger: false });
    assert.equal(pool.enabled, false);
    await pool.warmScenario(scenario());
    assert.equal(pool.take(scenario()), null);
    assert.equal(gen.calls.length, 0);
    pool.stop();
  });

  test('memory bounded: size clamped, constant generator cannot spin or overfill', async () => {
    const big = createGreetingPool({ size: 9999, logger: false, generateGreeting: countingGenerator(), random: () => 0 });
    assert.equal(big.size, MAX_GREETING_POOL_SIZE);
    await big.warmScenario(scenario());
    assert.equal(big.peek('velvet-rope').length, MAX_GREETING_POOL_SIZE);
    big.stop();

    let calls = 0;
    const constant = createGreetingPool({
      size: 3, logger: false, random: () => 0, backoffBaseMs: 60_000, backoffMaxMs: 60_000,
      generateGreeting: async () => { calls++; return 'Same line every time — what is your topic?'; },
    });
    await constant.warmScenario(scenario());
    assert.equal(constant.peek('velvet-rope').length, 1);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(calls <= 6, `bounded attempts per cycle, got ${calls}`);
    constant.stop();
  });

  test('onWarm fires per pooled line (TTS pre-synthesis hook) and its errors are swallowed', async () => {
    const warmed = [];
    const pool = createGreetingPool({
      size: 2, logger: false, generateGreeting: countingGenerator(),
      onWarm: (text) => { warmed.push(text); if (warmed.length === 1) throw new Error('tts down'); },
    });
    await pool.warmScenario(scenario());
    assert.equal(pool.peek('velvet-rope').length, 2);
    assert.deepEqual(new Set(warmed), new Set(pool.peek('velvet-rope')));
    pool.stop();
  });

  test('SV-10: default backoff 5s->5min and failed-batch budget stops generation', async () => {
    const dflt = createGreetingPool({ size: 1, logger: false, generateGreeting: async () => { throw new Error('x'); } });
    assert.equal(dflt.inspect().backoffBaseMs, 5000);
    assert.equal(dflt.inspect().backoffMaxMs, 300000);
    dflt.stop();

    let nowMs = 1_000_000;
    let calls = 0;
    const pool = createGreetingPool({
      size: 2, logger: false, random: () => 0, now: () => nowMs,
      backoffBaseMs: 5, backoffMaxMs: 50, maxFailedBatchesPerHour: 2,
      generateGreeting: async () => { calls++; throw new Error('spend limit'); },
    });
    const s = scenario();
    await pool.warmScenario(s);
    assert.equal(calls, 1);
    nowMs += 1000; // past the 5ms backoff
    await pool.warmScenario(s);
    assert.equal(calls, 2);
    nowMs += 1000; // past backoff again, but failed-batch budget (2/hr) is exhausted
    await pool.warmScenario(s);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls, 2, 'budget cap must stop further generation attempts');
    assert.equal(pool.inspect().failedBatchesLastHour, 2);
    pool.stop();
  });
});

// ---------- integration through the real HTTP handler (fake ai/deps) ----------
async function startServer({ mutateDeps, serverOpts, fakeOver } = {}) {
  const mediaDir = mkdtempSync(join(tmpdir(), 'larp-pool-'));
  const fake = createFakeDeps(fakeOver || {});
  if (mutateDeps) mutateDeps(fake.deps, fake);
  const app = await createServer({
    adminToken: TOKEN, dbPath: ':memory:', port: 0, mediaDir,
    ai: fake.ai, deps: fake.deps, warmIntervalMs: 0,
    greetingPoolBackoffBaseMs: 10, greetingPoolBackoffMaxMs: 50,
    ...(serverOpts || {}),
  });
  const call = async (method, path, o = {}) => {
    const h = { ...(o.headers || {}) };
    if (o.token !== null) h.Authorization = `Bearer ${o.token || TOKEN}`;
    let body;
    if (o.body !== undefined) { body = JSON.stringify(o.body); h['Content-Type'] = 'application/json'; }
    const res = await fetch(app.url + path, { method, headers: h, body });
    const buf = Buffer.from(await res.arrayBuffer());
    let json; try { json = JSON.parse(buf.toString('utf8')); } catch {}
    return { status: res.status, headers: res.headers, buf, text: buf.toString('utf8'), json };
  };
  return { app, call, fake, mediaDir, async close() { await app.close(); rmSync(mediaDir, { recursive: true, force: true }); } };
}

describe('greeting pool (HTTP integration, fake ai)', () => {
  test('cold pool: POST returns the template fallback fast, then pooled greetings + instant speak', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    let n = 0;
    const s = await startServer({
      serverOpts: { greetingPoolSize: 2 },
      mutateDeps: (deps) => {
        deps.generateGreeting = async () => { await gate; return `Pooled variant ${++n} — what is your topic tonight?`; };
      },
    });
    try {
      // Gate closed: startup warm is stuck in generation, pool is empty.
      const t0 = Date.now();
      const ses = await s.call('POST', '/api/sessions', { token: null, body: { scenario_id: 'velvet-rope' } });
      const elapsed = Date.now() - t0;
      assert.equal(ses.status, 201, ses.text);
      assert.ok(elapsed < 15000, `cold POST must not wait on generation (${elapsed}ms)`);
      const scen = s.app.db.prepare('SELECT script_json FROM scenarios WHERE id=?').get('velvet-rope');
      const tmpl = `${JSON.parse(scen.script_json).intro} ${JSON.parse(scen.script_json).ask_topic}`;
      assert.equal(ses.json.greeting, tmpl);
      // Release generation; pool fills in the background and pre-synthesises TTS.
      release();
      await waitFor(() => s.app.greetingPool.peek('velvet-rope').length >= 1);
      await waitFor(() => s.fake.calls.tts.some((c) => c.text === s.app.greetingPool.peek('velvet-rope')[0]));
      const pooledBefore = s.app.greetingPool.peek('velvet-rope');
      const t1 = Date.now();
      const ses2 = await s.call('POST', '/api/sessions', { token: null, body: { scenario_id: 'velvet-rope' } });
      assert.ok(Date.now() - t1 < 15000);
      assert.ok(pooledBefore.includes(ses2.json.greeting), `greeting must come from the pool: ${ses2.json.greeting}`);
      const row = s.app.db.prepare("SELECT text FROM session_lines WHERE session_id=? AND kind='greeting'").get(ses2.json.session_id);
      assert.equal(row.text, ses2.json.greeting);
      const sp = await s.call('POST', `/api/sessions/${ses2.json.session_id}/speak`, { token: null, body: { kind: 'greeting' } });
      assert.equal(sp.status, 200);
      assert.match(sp.headers.get('content-type'), /audio\/mpeg/);
    } finally { release(); await s.close(); }
  });

  test('pool disabled (size 0): legacy inline generation, unchanged response shape', async () => {
    let calls = 0;
    const s = await startServer({
      serverOpts: { greetingPoolSize: 0 },
      mutateDeps: (deps) => {
        deps.generateGreeting = async () => { calls++; await new Promise((r) => setTimeout(r, 60)); return 'Legacy inline greeting — what is your topic?'; };
      },
    });
    try {
      assert.equal(calls, 0, 'no background generation at startup when disabled');
      const t0 = Date.now();
      const ses = await s.call('POST', '/api/sessions', { token: null, body: { scenario_id: 'velvet-rope' } });
      assert.equal(ses.status, 201);
      assert.equal(ses.json.greeting, 'Legacy inline greeting — what is your topic?');
      assert.ok(Date.now() - t0 >= 50, 'legacy path waits for the inline generation');
      assert.equal(calls, 1);
    } finally { await s.close(); }
  });

  test('admin PUT persona edit invalidates + refills; disable empties; admin POST warms new scenario', async () => {
    let n = 0;
    const s = await startServer({
      serverOpts: { greetingPoolSize: 2 },
      mutateDeps: (deps) => {
        deps.generateGreeting = async ({ scenario: sc }) => `${sc.script.intro} Variant ${++n} — what is your topic?`;
      },
    });
    try {
      await waitFor(() => s.app.greetingPool.peek('velvet-rope').length === 2);
      const beforeLines = s.app.greetingPool.peek('velvet-rope').join(' ');
      const put = await s.call('PUT', '/api/scenarios/velvet-rope', {
        body: { script: { intro: 'STOP RIGHT THERE.', ask_topic: "What's your topic?", start_larp: 'Go {topic}.', thinking: 'Hmm', judging_lines: ['a', 'b'] } },
      });
      assert.equal(put.status, 200, put.text);
      await waitFor(() => s.app.greetingPool.peek('velvet-rope').length === 2);
      const afterLines = s.app.greetingPool.peek('velvet-rope').join(' ');
      assert.ok(!beforeLines.includes('STOP RIGHT THERE'));
      assert.ok(afterLines.includes('STOP RIGHT THERE'), `refilled with new persona: ${afterLines}`);
      // disable
      const dis = await s.call('PUT', '/api/scenarios/velvet-rope', { body: { enabled: false } });
      assert.equal(dis.status, 200, dis.text);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(s.app.greetingPool.peek('velvet-rope').length, 0);
      // create a brand-new scenario: pool warms it in the background
      const created = await s.call('POST', '/api/scenarios', {
        body: {
          name: 'Pool Newcomer', mission: 'Bluff.', character_card: null, enabled: true,
          script: { intro: 'New door here.', ask_topic: "What's your topic?", start_larp: 'Go {topic}.', thinking: 'Hmm', judging_lines: ['a', 'b'] },
          templates: { granted_strong: ['in {topic}'], granted: ['in {topic}'], denied: ['out {topic}'], denied_hard: ['out {topic}'], too_quiet: ['out {topic}'], injection: ['out {topic}'] },
        },
      });
      assert.equal(created.status, 201, created.text);
      await waitFor(() => s.app.greetingPool.peek(created.json.id).length >= 1);
    } finally { await s.close(); }
  });

  test('hanging generator: POST /api/sessions still returns fast with the fallback template', async () => {
    const s = await startServer({
      serverOpts: { greetingPoolSize: 2, greetingPoolTimeoutMs: 30 },
      mutateDeps: (deps) => { deps.generateGreeting = () => new Promise(() => {}); },
    });
    try {
      const t0 = Date.now();
      const ses = await s.call('POST', '/api/sessions', { token: null, body: { scenario_id: 'velvet-rope' } });
      assert.equal(ses.status, 201, ses.text);
      assert.ok(Date.now() - t0 < 15000, 'hanging generation must never block session creation');
      assert.ok(ses.json.greeting.length > 0);
    } finally { await s.close(); }
  });
});
