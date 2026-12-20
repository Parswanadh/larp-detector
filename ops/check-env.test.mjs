// Offline tests for ops/check-env.mjs using injected fakes (no real fs/env/ffmpeg).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runChecks, describeSecret, gitignoreCovers, parseNodeMajor, EXAMPLE_ADMIN_TOKEN } from './check-env.mjs';

const FAKE_KEY = 'sk-' + 'x'.repeat(40); // fake; must never appear in output

function allGoodDeps(overrides = {}) {
  const deps = {
    nodeVersion: 'v24.1.0',
    commandOutput(name, args) {
      if (name === 'ffmpeg' && args.includes('-encoders')) return ' A..X.D libopus  Opus\n';
      if (name === 'ffmpeg') return 'ffmpeg version 6.1.1\n';
      if (name === 'ffprobe') return 'ffprobe version 6.1.1\n';
      if (name === 'cloudflared') return 'cloudflared version 2026.1.0\n';
      return null;
    },
    readText(p) {
      if (p === '.gitignore') return '.env\n.env.*\nsecrets/\ndata/\n';
      if (p === 'secrets/openai_api_key') return FAKE_KEY + '\n';
      return null;
    },
    statMode(p) {
      if (p === 'secrets') return 0o40700;
      if (p === 'secrets/openai_api_key') return 0o100600;
      return null;
    },
    fileExists: () => true,
    isWritableDir: () => true,
    isPortFree: async () => true,
  };
  return { ...deps, ...overrides };
}

const goodEnv = { ADMIN_TOKEN: 'a-long-random-admin-token-123', PORT: '8787', CORS_ORIGINS: 'http://frontend.example' };

const byName = (checks, name) => checks.find((c) => c.name === name);

test('all-good injected env passes', async () => {
  const { checks, ok } = await runChecks({ env: goodEnv, deps: allGoodDeps() });
  assert.equal(ok, true, JSON.stringify(checks.filter((c) => c.status === 'fail')));
  assert.equal(byName(checks, 'node-version').status, 'pass');
  assert.equal(byName(checks, 'ffmpeg-libopus').status, 'pass');
  assert.equal(byName(checks, 'openai-key').status, 'pass');
});

test('never prints any part of the OpenAI key', async () => {
  const { checks } = await runChecks({ env: { ...goodEnv, OPENAI_API_KEY: FAKE_KEY }, deps: allGoodDeps() });
  const rendered = JSON.stringify(checks);
  assert.ok(!rendered.includes(FAKE_KEY), 'full key leaked');
  assert.ok(!rendered.includes('xxxx'), 'key fragment leaked');
  const d = describeSecret(FAKE_KEY);
  assert.deepEqual(d, { present: true, length: FAKE_KEY.length, startsWithSk: true });
  assert.ok(!JSON.stringify(d).includes('x'.repeat(10)));
});

test('openai key from env wins and is described by length + sk- prefix only', async () => {
  const { checks } = await runChecks({ env: { ...goodEnv, OPENAI_API_KEY: 'notask-key-value' }, deps: allGoodDeps() });
  const c = byName(checks, 'openai-key');
  assert.equal(c.status, 'pass');
  assert.match(c.detail, /env OPENAI_API_KEY/);
  assert.match(c.detail, /starts-with-sk-: no/);
  assert.ok(!c.detail.includes('notask'));
});

test('missing openai key fails unless allowMissingOpenAI', async () => {
  const deps = allGoodDeps({ readText: (p) => (p === '.gitignore' ? '.env\nsecrets/\n' : null) });
  const strict = await runChecks({ env: goodEnv, deps });
  assert.equal(strict.ok, false);
  assert.equal(byName(strict.checks, 'openai-key').status, 'fail');
  const lenient = await runChecks({ env: goodEnv, deps, allowMissingOpenAI: true });
  assert.equal(byName(lenient.checks, 'openai-key').status, 'warn');
});

test('node < 24, short token, and example token all fail', async () => {
  const old = await runChecks({ env: goodEnv, deps: allGoodDeps({ nodeVersion: 'v22.0.0' }) });
  assert.equal(byName(old.checks, 'node-version').status, 'fail');

  const short = await runChecks({ env: { ...goodEnv, ADMIN_TOKEN: 'short' }, deps: allGoodDeps() });
  assert.equal(byName(short.checks, 'admin-token').status, 'fail');

  const example = await runChecks({ env: { ...goodEnv, ADMIN_TOKEN: EXAMPLE_ADMIN_TOKEN }, deps: allGoodDeps() });
  assert.equal(byName(example.checks, 'admin-token').status, 'fail');
  assert.match(byName(example.checks, 'admin-token').detail, /example/);

  const missing = await runChecks({ env: { PORT: '8787' }, deps: allGoodDeps() });
  assert.equal(byName(missing.checks, 'admin-token').status, 'fail');
});

test('missing ffmpeg / libopus / cloudflared handling', async () => {
  const noFfmpeg = await runChecks({
    env: goodEnv,
    deps: allGoodDeps({ commandOutput: (n) => (n === 'cloudflared' ? 'cloudflared version 1\n' : null) }),
  });
  assert.equal(byName(noFfmpeg.checks, 'ffmpeg').status, 'fail');
  assert.equal(byName(noFfmpeg.checks, 'ffprobe').status, 'fail');

  const noOpus = await runChecks({
    env: goodEnv,
    deps: allGoodDeps({ commandOutput: (n, a) => (a.includes('-encoders') ? 'aac only\n' : 'ffmpeg version 6\n') }),
  });
  assert.equal(byName(noOpus.checks, 'ffmpeg-libopus').status, 'fail');

  const noCf = await runChecks({
    env: goodEnv,
    deps: allGoodDeps({ commandOutput: (n, a) => (n === 'cloudflared' ? null : 'x\n') }),
  });
  // cloudflared absence is a WARN (server runs locally without a tunnel), not a fail.
  assert.equal(byName(noCf.checks, 'cloudflared').status, 'warn');
});

test('secrets perms, port busy, unwritable dir, and gitignore gaps fail', async () => {
  const loose = await runChecks({
    env: goodEnv,
    deps: allGoodDeps({ statMode: (p) => (p === 'secrets' ? 0o40755 : 0o100644) }),
  });
  assert.equal(byName(loose.checks, 'secrets-dir').status, 'fail');
  assert.equal(byName(loose.checks, 'openai-key-file-perms').status, 'fail');

  const busy = await runChecks({ env: goodEnv, deps: allGoodDeps({ isPortFree: async () => false }) });
  assert.equal(byName(busy.checks, 'port-free').status, 'fail');

  const unwritable = await runChecks({ env: goodEnv, deps: allGoodDeps({ isWritableDir: () => false }) });
  assert.ok(unwritable.checks.filter((c) => c.name.startsWith('writable:')).every((c) => c.status === 'fail'));

  const badGi = await runChecks({
    env: goodEnv,
    deps: allGoodDeps({ readText: (p) => (p === '.gitignore' ? 'node_modules/\n' : null) }),
  });
  assert.equal(byName(badGi.checks, 'gitignore-secrets').status, 'fail');
  assert.equal(byName(badGi.checks, 'gitignore-env').status, 'fail');
});

test('invalid PORT fails and skips the port-free probe', async () => {
  let probed = false;
  const { checks } = await runChecks({
    env: { ...goodEnv, PORT: 'banana' },
    deps: allGoodDeps({ isPortFree: async () => { probed = true; return true; } }),
  });
  assert.equal(byName(checks, 'port-valid').status, 'fail');
  assert.equal(probed, false);
});

test('helpers: parseNodeMajor / gitignoreCovers / describeSecret(empty)', () => {
  assert.equal(parseNodeMajor('v24.18.0'), 24);
  assert.equal(parseNodeMajor('v9'), 9);
  assert.ok(Number.isNaN(parseNodeMajor('nope')));
  assert.equal(gitignoreCovers('.env\nsecrets/\n', 'secrets/'), true);
  assert.equal(gitignoreCovers('# secrets/\n', 'secrets/'), false);
  assert.equal(gitignoreCovers(null, '.env'), false);
  assert.deepEqual(describeSecret(''), { present: false, length: 0, startsWithSk: false });
  assert.deepEqual(describeSecret(undefined), { present: false, length: 0, startsWithSk: false });
});
