// Load test for the PUBLIC game flow (contracts/game-api.md).
// Usage:
//   node ops/loadtest.mjs --base http://127.0.0.1:8787 --sessions 20 --concurrency 5
//   node ops/loadtest.mjs --clip dummy.webm            (use your own clip instead of generating one)
//   node ops/loadtest.mjs --base https://api.example.com --yes-spend-money   (REAL backend: costs API money!)
// Default target is a local mock (`npm run mock:game`). Pointing at a non-local
// host (or --real) requires --yes-spend-money — every session costs real
// transcription/judge API calls on the real backend.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

export const DEFAULT_BASE = 'http://127.0.0.1:8787';

/** Parse CLI args. Throws on unknown/invalid input with a helpful message. */
export function parseArgs(argv = []) {
  const opts = {
    base: DEFAULT_BASE,
    sessions: 20,
    concurrency: 5,
    clip: null,
    pollTimeoutMs: 60_000,
    pollIntervalMs: 500,
    yesSpendMoney: false,
    real: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`);
      return argv[++i];
    };
    if (a === '--base') opts.base = next();
    else if (a === '--sessions') opts.sessions = Number(next());
    else if (a === '--concurrency') opts.concurrency = Number(next());
    else if (a === '--clip') opts.clip = next();
    else if (a === '--poll-timeout-ms') opts.pollTimeoutMs = Number(next());
    else if (a === '--yes-spend-money') opts.yesSpendMoney = true;
    else if (a === '--real') opts.real = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a} (try --help)`);
  }
  if (!Number.isInteger(opts.sessions) || opts.sessions < 1) throw new Error('--sessions must be a positive integer');
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) throw new Error('--concurrency must be a positive integer');
  if (opts.concurrency > opts.sessions) opts.concurrency = opts.sessions;
  try {
    const u = new URL(opts.base);
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('only http(s) bases are supported');
    opts.base = u.href.replace(/\/$/, '');
  } catch (e) {
    if (e.message.includes('only http')) throw e;
    throw new Error(`invalid --base URL: ${opts.base}`);
  }
  return opts;
}

export function isLocalhostBase(base) {
  try {
    const h = new URL(base).hostname;
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch { return false; }
}

/** Real backends cost money per session; require explicit confirmation. */
export function requiresSpendConfirmation(opts) {
  return Boolean(opts.real) || !isLocalhostBase(opts.base);
}

/** Nearest-rank percentile on an unsorted sample array. Empty -> null. */
export function percentile(samples, p) {
  if (!samples || samples.length === 0) return null;
  if (!(p > 0 && p <= 100)) throw new Error('percentile must be in (0, 100]');
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

export function summarize(samples) {
  if (!samples || samples.length === 0) return { n: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: samples.length,
    min: sorted[0],
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1],
    mean: Math.round((samples.reduce((s, v) => s + v, 0) / samples.length) * 10) / 10,
  };
}

const MIME_BY_EXT = {
  '.webm': 'video/webm', '.opus': 'audio/ogg', '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.mp3': 'audio/mpeg',
};

function mimeFor(path) {
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'video/webm';
}

/** Generate a tiny (few KB) dummy webm clip with ffmpeg; returns the file path inside `dir`. */
export function generateDummyClip(dir) {
  const out = join(dir, 'dummy.webm');
  const r = spawnSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:a', 'libopus', '-b:a', '16k', out,
  ], { encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    throw new Error(`failed to generate dummy clip with ffmpeg (needed for loadtest; or pass --clip): ${(r.stderr ?? r.error?.message ?? '').toString().slice(-300)}`);
  }
  return out;
}

async function timed(fn, step, acc) {
  const t0 = performance.now();
  try {
    const value = await fn();
    (acc[step] ??= []).push(performance.now() - t0);
    return value;
  } catch (e) {
    acc.errors[step] = (acc.errors[step] ?? 0) + 1;
    throw e;
  }
}

/** Drive one full public-flow session; records per-step latencies into `acc`. */
export async function runSession({ base, clipBody, clipMime, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollTimeoutMs = 60_000, pollIntervalMs = 500 }, acc) {
  const scenario = await timed(async () => {
    const res = await fetchImpl(`${base}/api/scenarios/random`);
    if (!res.ok) throw new Error(`GET /api/scenarios/random -> ${res.status}`);
    return res.json();
  }, 'scenario', acc);

  const created = await timed(async () => {
    const res = await fetchImpl(`${base}/api/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(scenario.scenario_id ? { scenario_id: scenario.scenario_id } : {}),
    });
    if (!res.ok && res.status !== 201) throw new Error(`POST /api/sessions -> ${res.status}`);
    return res.json();
  }, 'create', acc);
  const sessionId = created.session_id;
  if (!sessionId) throw new Error('POST /api/sessions: no session_id in response');

  try {
    await timed(async () => {
      const res = await fetchImpl(`${base}/api/sessions/${sessionId}/topic`, {
        method: 'POST', headers: { 'content-type': clipMime }, body: clipBody,
      });
      if (!res.ok) throw new Error(`POST .../topic -> ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    }, 'topic', acc);

    const tSubmit = performance.now();
    await timed(async () => {
      const res = await fetchImpl(`${base}/api/sessions/${sessionId}/submit`, {
        method: 'POST', headers: { 'content-type': clipMime }, body: clipBody,
      });
      if (!res.ok && res.status !== 202) throw new Error(`POST .../submit -> ${res.status}`);
    }, 'submit', acc);

    const deadline = Date.now() + pollTimeoutMs;
    for (;;) {
      const res = await fetchImpl(`${base}/api/sessions/${sessionId}/result`);
      if (!res.ok) throw new Error(`GET .../result -> ${res.status}`);
      const body = await res.json();
      if (body.status === 'done' || body.status === 'error') {
        (acc['time-to-result'] ??= []).push(performance.now() - tSubmit);
        if (body.status === 'error') acc.errors.result = (acc.errors.result ?? 0) + 1;
        break;
      }
      if (Date.now() > deadline) throw new Error(`result not ready within ${pollTimeoutMs}ms`);
      await sleep(pollIntervalMs);
    }
  } finally {
    await fetchImpl(`${base}/api/sessions/${sessionId}`, { method: 'DELETE' }).catch(() => {});
  }
}

/** Run `sessions` sessions with at most `concurrency` in flight. Returns the acc object. */
export async function runLoad({ base, sessions, concurrency, clipBody, clipMime, fetchImpl, sleep, pollTimeoutMs, pollIntervalMs }) {
  const acc = { errors: {} };
  let next = 0;
  const worker = async () => {
    while (next < sessions) {
      next++; // claimed below; sessions are independent so order does not matter
      try { await runSession({ base, clipBody, clipMime, fetchImpl, sleep, pollTimeoutMs, pollIntervalMs }, acc); }
      catch { /* already counted in acc.errors / step */ }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  acc.sessionsAttempted = sessions;
  return acc;
}

export function formatReport(acc) {
  const steps = ['scenario', 'create', 'topic', 'submit', 'time-to-result'];
  const totalErrors = Object.values(acc.errors).reduce((s, v) => s + v, 0);
  const lines = [
    `sessions attempted: ${acc.sessionsAttempted ?? '?'}  step errors: ${totalErrors}${totalErrors ? ` (${Object.entries(acc.errors).map(([k, v]) => `${k}=${v}`).join(', ')})` : ''}`,
    '',
    'step               n    min    p50    p95    p99    max    mean   (ms)',
    '--------------------------------------------------------------------------------',
  ];
  for (const step of steps) {
    const s = summarize(acc[step] ?? []);
    if (!s.n) { lines.push(`${step.padEnd(18)} ${String(0).padStart(4)}   no successful samples`); continue; }
    const r = (v) => String(Math.round(v)).padStart(6);
    lines.push(`${step.padEnd(18)} ${String(s.n).padStart(4)} ${r(s.min)} ${r(s.p50)} ${r(s.p95)} ${r(s.p99)} ${r(s.max)} ${r(s.mean)}`);
  }
  return lines.join('\n');
}

const HELP = `Usage: node ops/loadtest.mjs [options]
  --base URL            target base (default ${DEFAULT_BASE}; mock via: npm run mock:game)
  --sessions N          number of sessions (default 20)
  --concurrency C       max sessions in flight (default 5)
  --clip FILE           clip file to upload (default: generate a tiny ffmpeg dummy webm)
  --poll-timeout-ms N   max wait for /result per session (default 60000)
  --yes-spend-money     required for non-local / --real targets (real API spend!)
  --real                treat target as the real backend (requires --yes-spend-money)`;

const isMain = (() => {
  try { return process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
})();

if (isMain) {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error(`loadtest: ${e.message}\n\n${HELP}`); process.exit(2); }
  if (opts.help) { console.log(HELP); process.exit(0); }

  if (requiresSpendConfirmation(opts)) {
    if (!opts.yesSpendMoney) {
      console.error([
        '*** WARNING: this does NOT look like the local mock. ***',
        `Target: ${opts.base}`,
        'Every session sends clips to a REAL backend and spends real OpenAI API money',
        '(transcription + judge calls). Re-run with --yes-spend-money if you mean it.',
        'For the mock instead:  npm run mock:game   then   node ops/loadtest.mjs --base http://127.0.0.1:8787',
      ].join('\n'));
      process.exit(2);
    }
    console.error(`*** --yes-spend-money given: load-testing REAL backend at ${opts.base} (spends API money) ***`);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'larp-loadtest-'));
  try {
    const clipPath = opts.clip ?? generateDummyClip(tmp);
    const clipBody = readFileSync(clipPath);
    console.error(`loadtest: ${opts.sessions} sessions, concurrency ${opts.concurrency}, base ${opts.base}, clip ${clipPath} (${clipBody.length} bytes, ${mimeFor(clipPath)})`);
    const t0 = performance.now();
    const acc = await runLoad({
      base: opts.base, sessions: opts.sessions, concurrency: opts.concurrency,
      clipBody, clipMime: mimeFor(clipPath),
      pollTimeoutMs: opts.pollTimeoutMs, pollIntervalMs: opts.pollIntervalMs,
    });
    console.log(formatReport(acc));
    console.log(`\nwall time: ${Math.round(performance.now() - t0)} ms`);
    const totalErrors = Object.values(acc.errors).reduce((s, v) => s + v, 0);
    process.exit(totalErrors > 0 ? 1 : 0);
  } catch (e) {
    console.error(`loadtest failed: ${e.message}`);
    process.exit(1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
