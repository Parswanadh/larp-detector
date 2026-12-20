// Load test for the PUBLIC game flow (contracts/game-api.md).
// Usage:
//   node ops/loadtest.mjs --base http://127.0.0.1:8787 --sessions 12 --concurrency 6 \
//     --topic-clip topic.webm --larp-clip expert.webm --larp-clip bluffer.webm \
//     --spoof-ips --yes-spend-money --poll-timeout-ms 240000
//   node ops/loadtest.mjs --clip dummy.webm            (mock: one clip for both steps)
// Default target is a local mock (`npm run mock:game`). Non-local hosts, --real,
// and explicit real clips (--topic-clip/--larp-clip) require --yes-spend-money —
// every judged session costs real transcription/judge API calls on the real backend.
//
// Model: `concurrency` caps only the pre-submit phase (scenario+create+topic).
// With --ramp-seconds 0 (default) all sessions then submit together (barrier),
// modelling a roomful of players finishing their speeches within seconds; the
// server's in-process job queue is what serialises judging. With ramp > 0 each
// session starts staggered by index and submits as soon as its topic is done.
// Result polling uses exponential backoff (500ms -> 4s cap) and honours 429/503
// Retry-After instead of failing, like a frontend should.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

export const DEFAULT_BASE = 'http://127.0.0.1:8794';

/** Parse CLI args. Throws on unknown/invalid input with a helpful message. */
export function parseArgs(argv = []) {
  const opts = {
    base: DEFAULT_BASE,
    sessions: 20,
    concurrency: 5,
    clip: null,
    topicClip: null,
    larpClips: [],
    rampSeconds: 0,
    spoofIps: false,
    adminTokenFile: null,
    pidFile: null,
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
    else if (a === '--topic-clip') opts.topicClip = next();
    else if (a === '--larp-clip') opts.larpClips.push(next());
    else if (a === '--ramp-seconds') opts.rampSeconds = Number(next());
    else if (a === '--spoof-ips') opts.spoofIps = true;
    else if (a === '--admin-token-file') opts.adminTokenFile = next();
    else if (a === '--pid-file') opts.pidFile = next();
    else if (a === '--poll-timeout-ms') opts.pollTimeoutMs = Number(next());
    else if (a === '--poll-interval-ms') opts.pollIntervalMs = Number(next());
    else if (a === '--yes-spend-money') opts.yesSpendMoney = true;
    else if (a === '--real') opts.real = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a} (try --help)`);
  }
  if (!Number.isInteger(opts.sessions) || opts.sessions < 1) throw new Error('--sessions must be a positive integer');
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) throw new Error('--concurrency must be a positive integer');
  if (!Number.isFinite(opts.rampSeconds) || opts.rampSeconds < 0) throw new Error('--ramp-seconds must be a non-negative number');
  if (!Number.isFinite(opts.pollIntervalMs) || opts.pollIntervalMs < 1) throw new Error('--poll-interval-ms must be a positive number');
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

/** Deterministic distinct client IP for session i (documentation-range prefix). */
export function spoofIpFor(i) {
  const n = Math.max(0, Math.floor(i) || 0);
  return `198.51.${Math.floor(n / 250)}.${1 + (n % 250)}`;
}

/** Classify an error into 429 / 503 / 5xx / 4xx / timeout / other buckets. */
export function classifyError(e) {
  const s = e?.status;
  if (s === 429) return 'http429';
  if (s === 503) return 'http503';
  if (typeof s === 'number' && s >= 500) return 'http5xx';
  if (typeof s === 'number' && s >= 400) return 'http4xx';
  if (/timeout|not ready/i.test(e?.message ?? '')) return 'timeout';
  return 'other';
}

function httpError(message, status) {
  const e = new Error(message);
  if (typeof status === 'number') e.status = status;
  return e;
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
    p90: percentile(sorted, 90),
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

/** RSS/CPU snapshot for a pid via `ps`; null when unreadable. Never throws. */
export function readProcessStats(pid) {
  try {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0) return null;
    const r = spawnSync('ps', ['-o', 'rss=,pcpu=,etime=', '-p', String(n)], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    const [rssKb, pcpu, etime] = r.stdout.trim().split(/\s+/);
    return { pid: n, rssMb: Math.round(Number(rssKb) / 1024 * 10) / 10, cpuPct: Number(pcpu), etime };
  } catch { return null; }
}

async function timed(fn, step, acc) {
  const t0 = performance.now();
  try {
    const value = await fn();
    (acc[step] ??= []).push(performance.now() - t0);
    return value;
  } catch (e) {
    acc.errors[step] = (acc.errors[step] ?? 0) + 1;
    acc.errorClasses ??= {};
    const c = classifyError(e);
    acc.errorClasses[c] = (acc.errorClasses[c] ?? 0) + 1;
    throw e;
  }
}

function headersFor(clientIp) {
  return clientIp ? { 'CF-Connecting-IP': clientIp } : {};
}

function normalizeClip(entry, fallback) {
  if (!entry) return fallback;
  return { body: entry.body ?? entry.clipBody, mime: entry.mime ?? entry.clipMime ?? fallback?.mime ?? 'video/webm' };
}

/** Pre-submit phase: scenario -> create -> topic. Deletes the session on topic failure. */
export async function prepSession(
  { base, clipBody, clipMime, topicBody, topicMime, clientIp, fetchImpl = fetch },
  acc,
) {
  const hdrs = headersFor(clientIp);
  const tBody = topicBody ?? clipBody;
  const tMime = topicMime ?? clipMime;
  const scenario = await timed(async () => {
    const res = await fetchImpl(`${base}/api/scenarios/random`, { headers: hdrs });
    if (!res.ok) throw httpError(`GET /api/scenarios/random -> ${res.status}`, res.status);
    return res.json();
  }, 'scenario', acc);

  const created = await timed(async () => {
    const res = await fetchImpl(`${base}/api/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...hdrs },
      body: JSON.stringify(scenario.scenario_id ? { scenario_id: scenario.scenario_id } : {}),
    });
    if (!res.ok && res.status !== 201) throw httpError(`POST /api/sessions -> ${res.status}`, res.status);
    return res.json();
  }, 'create', acc);
  const sessionId = created.session_id;
  if (!sessionId) throw new Error('POST /api/sessions: no session_id in response');

  try {
    await timed(async () => {
      const res = await fetchImpl(`${base}/api/sessions/${sessionId}/topic`, {
        method: 'POST', headers: { 'content-type': tMime, ...hdrs }, body: tBody,
      });
      if (!res.ok) throw httpError(`POST .../topic -> ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`, res.status);
    }, 'topic', acc);
  } catch (e) {
    await fetchImpl(`${base}/api/sessions/${sessionId}`, { method: 'DELETE', headers: hdrs }).catch(() => {});
    throw e;
  }
  return { sessionId, headers: hdrs };
}

/** Submit phase: submit (202) -> poll /result with backoff -> admin timings -> DELETE. */
export async function finishSession(
  ctx,
  { base, clipBody, clipMime, larpBody, larpMime, clientIp, adminToken, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollTimeoutMs = 60_000, pollIntervalMs = 500 },
  acc,
) {
  const { sessionId } = ctx;
  const hdrs = ctx.headers ?? headersFor(clientIp);
  const sBody = larpBody ?? clipBody;
  const sMime = larpMime ?? clipMime;
  try {
    const tSubmit = performance.now();
    const submitMs = { value: null };
    await timed(async () => {
      const t0 = performance.now();
      const res = await fetchImpl(`${base}/api/sessions/${sessionId}/submit`, {
        method: 'POST', headers: { 'content-type': sMime, ...hdrs }, body: sBody,
      });
      submitMs.value = performance.now() - t0;
      if (!res.ok && res.status !== 202) throw httpError(`POST .../submit -> ${res.status}`, res.status);
    }, 'submit', acc);
    // 'submit-accepted' is the same measurement under the spec's name.
    if (submitMs.value != null) (acc['submit-accepted'] ??= []).push(submitMs.value);

    const deadline = Date.now() + pollTimeoutMs;
    let interval = pollIntervalMs;
    let polls = 0;
    for (;;) {
      polls++;
      const res = await fetchImpl(`${base}/api/sessions/${sessionId}/result`, { headers: hdrs });
      if (res.status === 429 || res.status === 503) {
        // Transient: a frontend backs off, it does not fail the encounter.
        acc.errorClasses ??= {};
        const c = classifyError({ status: res.status });
        acc.errorClasses[c] = (acc.errorClasses[c] ?? 0) + 1;
        acc.pollTransient = (acc.pollTransient ?? 0) + 1;
        let wait = interval;
        try {
          const ra = Number(res.headers?.get?.('retry-after'));
          if (Number.isFinite(ra) && ra > 0) wait = Math.min(ra * 1000, 10_000);
        } catch { /* fake fetch without headers */ }
        if (Date.now() > deadline) throw httpError(`result not ready within ${pollTimeoutMs}ms (last: ${res.status})`, res.status);
        await sleep(wait);
        interval = Math.min(interval * 2, 4000);
        continue;
      }
      if (!res.ok) throw httpError(`GET .../result -> ${res.status}`, res.status);
      const body = await res.json();
      if (body.status === 'done' || body.status === 'error') {
        const ttr = performance.now() - tSubmit;
        (acc['time-to-result'] ??= []).push(ttr);
        (acc.polls ??= []).push(polls);
        acc.totalPolls = (acc.totalPolls ?? 0) + polls;
        if (body.status === 'error') acc.errors.result = (acc.errors.result ?? 0) + 1;
        if (adminToken && body.status === 'done') {
          try {
            const rep = await fetchImpl(`${base}/api/reports/${sessionId}`, {
              headers: { authorization: `Bearer ${adminToken}`, ...hdrs },
            });
            if (rep.ok) {
              const report = await rep.json();
              const t = report.timings_ms ?? report.timings;
              if (t && typeof t.total === 'number') {
                (acc['judge-ms'] ??= []).push(t.total);
                // Queue wait ~= time-to-result minus in-job judge time
                // (includes up-to-one-poll-interval of polling granularity).
                (acc['queue-wait-ms'] ??= []).push(Math.max(0, Math.round(ttr - t.total)));
                if (typeof t.transcribe === 'number') (acc['transcribe-ms'] ??= []).push(t.transcribe);
              }
            }
          } catch { /* timings are best-effort diagnostics */ }
        }
        break;
      }
      if (Date.now() > deadline) throw httpError(`result not ready within ${pollTimeoutMs}ms`, undefined);
      await sleep(interval);
      interval = Math.min(interval * 2, 4000);
    }
  } finally {
    await fetchImpl(`${base}/api/sessions/${sessionId}`, { method: 'DELETE', headers: hdrs }).catch(() => {});
  }
}

/** Drive one full public-flow session; records per-step latencies into `acc`. */
export async function runSession(
  { base, clipBody, clipMime, topicBody, topicMime, larpBody, larpMime, larpClips, index = 0, clientIp, adminToken, fetchImpl = fetch, sleep, pollTimeoutMs, pollIntervalMs },
  acc,
) {
  const larp = normalizeClip((larpClips && larpClips.length) ? larpClips[index % larpClips.length] : null,
    { body: larpBody ?? clipBody, mime: larpMime ?? clipMime });
  const ctx = await prepSession({ base, clipBody, clipMime, topicBody, topicMime, clientIp, fetchImpl }, acc);
  await finishSession(ctx, {
    base, clipBody, clipMime, larpBody: larp.body, larpMime: larp.mime, clientIp, adminToken, fetchImpl, sleep, pollTimeoutMs, pollIntervalMs,
  }, acc);
}

class Semaphore {
  constructor(n) { this.n = Math.max(1, n); this.active = 0; this.waiters = []; }
  async acquire() {
    if (this.active < this.n) { this.active++; return; }
    await new Promise((r) => this.waiters.push(r));
    this.active++;
  }
  release() {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }
}

/**
 * Run `sessions` sessions. `concurrency` caps the pre-submit (topic) phase;
 * with rampSeconds=0 all topics finish behind a barrier and submits burst
 * together. Spoofed CF-Connecting-IP is sent ONLY on loopback bases (the
 * server only trusts that header from loopback peers).
 */
export async function runLoad({
  base, sessions, concurrency, clipBody, clipMime,
  topicClipBody, topicClipMime, larpClips,
  fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  pollTimeoutMs = 60_000, pollIntervalMs = 500,
  spoofIps = false, adminToken = null, rampSeconds = 0,
}) {
  const acc = { errors: {}, errorClasses: {}, sessionsAttempted: sessions };
  const t0 = performance.now();
  const sem = new Semaphore(concurrency);
  const useBarrier = !(rampSeconds > 0);
  let arrived = 0;
  let releaseBarrier;
  const barrier = new Promise((r) => { releaseBarrier = r; });
  const arrive = () => { if (useBarrier && ++arrived >= sessions) releaseBarrier(); };

  const task = async (index) => {
    if (rampSeconds > 0 && sessions > 1) {
      await sleep((index * rampSeconds * 1000) / (sessions - 1));
    }
    const clientIp = spoofIps && isLocalhostBase(base) ? spoofIpFor(index) : undefined;
    const larp = normalizeClip((larpClips && larpClips.length) ? larpClips[index % larpClips.length] : null,
      { body: clipBody, mime: clipMime });
    let ctx;
    await sem.acquire();
    try {
      ctx = await prepSession({ base, clipBody, clipMime, topicBody: topicClipBody, topicMime: topicClipMime, clientIp, fetchImpl }, acc);
    } catch {
      arrive();
      return;
    } finally {
      sem.release();
    }
    arrive();
    if (useBarrier) await barrier;
    try {
      await finishSession(ctx, {
        base, clipBody, clipMime, larpBody: larp.body, larpMime: larp.mime, clientIp, adminToken, fetchImpl, sleep, pollTimeoutMs, pollIntervalMs,
      }, acc);
    } catch { /* already counted in acc.errors / errorClasses */ }
  };

  await Promise.all(Array.from({ length: sessions }, (_, i) => task(i)));
  acc.wallMs = Math.round(performance.now() - t0);
  acc.throughputPerMin = acc.wallMs > 0 ? Math.round((sessions / (acc.wallMs / 60000)) * 10) / 10 : null;
  return acc;
}

export function formatReport(acc) {
  const steps = ['scenario', 'create', 'topic', 'submit', 'submit-accepted', 'time-to-result', 'judge-ms', 'queue-wait-ms', 'transcribe-ms'];
  const totalErrors = Object.values(acc.errors).reduce((s, v) => s + v, 0);
  const lines = [
    `sessions attempted: ${acc.sessionsAttempted ?? '?'}  step errors: ${totalErrors}${totalErrors ? ` (${Object.entries(acc.errors).map(([k, v]) => `${k}=${v}`).join(', ')})` : ''}`,
    `error classes: ${Object.entries(acc.errorClasses ?? {}).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}${acc.pollTransient ? `  (transient poll 429/503 recovered: ${acc.pollTransient})` : ''}`,
    `polls: total=${acc.totalPolls ?? 0}${acc.polls?.length ? ` per-session p50=${summarize(acc.polls).p50}` : ''}  wall=${acc.wallMs ?? '?'}ms throughput=${acc.throughputPerMin ?? '?'} sessions/min`,
    '',
    'step               n    min    p50    p90    p95    p99    max    mean   (ms)',
    '--------------------------------------------------------------------------------',
  ];
  for (const step of steps) {
    const s = summarize(acc[step] ?? []);
    if (!s.n) { lines.push(`${step.padEnd(18)} ${String(0).padStart(4)}   no successful samples`); continue; }
    const r = (v) => String(Math.round(v)).padStart(6);
    lines.push(`${step.padEnd(18)} ${String(s.n).padStart(4)} ${r(s.min)} ${r(s.p50)} ${r(s.p90)} ${r(s.p95)} ${r(s.p99)} ${r(s.max)} ${r(s.mean)}`);
  }
  return lines.join('\n');
}

const HELP = `Usage: node ops/loadtest.mjs [options]
  --base URL            target base (default ${DEFAULT_BASE}; mock via: npm run mock:game)
  --sessions N          number of sessions (default 20)
  --concurrency C       max sessions in the topic phase at once (default 5)
  --clip FILE           clip for both steps (default: tiny ffmpeg dummy)
  --topic-clip FILE     clip for the topic step (real runs)
  --larp-clip FILE      clip for the submit step; repeatable, round-robin per session
  --ramp-seconds N      stagger session starts over N seconds (default 0 = burst barrier)
  --spoof-ips           distinct CF-Connecting-IP per session (loopback bases only)
  --admin-token-file F  read admin token from F (never printed) to derive queue wait vs judge time from /api/reports
  --pid-file F          pid file of the server; prints RSS/CPU before and after
  --poll-timeout-ms N   max wait for /result per session (default 60000)
  --poll-interval-ms N  initial poll interval, doubling to 4s (default 500)
  --yes-spend-money     required for non-local / --real / explicit real-clip targets (real API spend!)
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

  const realClipRun = Boolean(opts.topicClip || opts.larpClips.length);
  if (requiresSpendConfirmation(opts) || realClipRun) {
    if (!opts.yesSpendMoney) {
      console.error([
        '*** WARNING: this looks like a REAL backend run (real OpenAI spend). ***',
        `Target: ${opts.base}`,
        'Every session sends clips to a REAL backend and spends real API money',
        '(transcription + topic + judge calls). Re-run with --yes-spend-money if you mean it.',
        'For the mock instead:  npm run mock:game   then   node ops/loadtest.mjs --base http://127.0.0.1:8794',
      ].join('\n'));
      process.exit(2);
    }
    console.error(`*** --yes-spend-money given: load-testing REAL backend at ${opts.base} (spends API money) ***`);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'larp-loadtest-'));
  try {
    const fallbackClip = opts.clip ?? generateDummyClip(tmp);
    const loadClip = (p) => ({ body: readFileSync(p), mime: mimeFor(p), path: p });
    const topic = loadClip(opts.topicClip ?? fallbackClip);
    const larpList = (opts.larpClips.length ? opts.larpClips : [opts.clip ?? fallbackClip]).map(loadClip);
    let adminToken = null;
    if (opts.adminTokenFile) adminToken = readFileSync(opts.adminTokenFile, 'utf8').trim() || null;
    let pid = null;
    if (opts.pidFile) { try { pid = Number(readFileSync(opts.pidFile, 'utf8').trim()); } catch { pid = null; } }
    const statsBefore = pid ? readProcessStats(pid) : null;
    if (statsBefore) console.error(`server before: pid=${statsBefore.pid} rss=${statsBefore.rssMb}MB cpu=${statsBefore.cpuPct}% etime=${statsBefore.etime}`);
    console.error(`loadtest: ${opts.sessions} sessions, concurrency ${opts.concurrency}, ramp ${opts.rampSeconds}s, base ${opts.base}, topic ${topic.path} (${topic.body.length}B), larp=[${larpList.map((c) => `${c.path}:${c.body.length}B`).join(', ')}], spoofIps=${opts.spoofIps && isLocalhostBase(opts.base)}, adminTimings=${Boolean(adminToken)}`);
    const acc = await runLoad({
      base: opts.base, sessions: opts.sessions, concurrency: opts.concurrency,
      clipBody: topic.body, clipMime: topic.mime,
      topicClipBody: topic.body, topicClipMime: topic.mime,
      larpClips: larpList,
      pollTimeoutMs: opts.pollTimeoutMs, pollIntervalMs: opts.pollIntervalMs,
      spoofIps: opts.spoofIps, adminToken, rampSeconds: opts.rampSeconds,
    });
    console.log(formatReport(acc));
    console.log(`\nwall time: ${acc.wallMs} ms  throughput: ${acc.throughputPerMin} sessions/min`);
    const statsAfter = pid ? readProcessStats(pid) : null;
    if (statsAfter) console.log(`server after:  pid=${statsAfter.pid} rss=${statsAfter.rssMb}MB cpu=${statsAfter.cpuPct}% etime=${statsAfter.etime}`);
    console.log(`per-session time-to-result (ms): ${JSON.stringify((acc['time-to-result'] ?? []).map(Math.round))}`);
    console.log(`per-session judge-ms/queue-wait-ms: ${JSON.stringify((acc['judge-ms'] ?? []).map(Math.round))} / ${JSON.stringify((acc['queue-wait-ms'] ?? []).map(Math.round))}`);
    const totalErrors = Object.values(acc.errors).reduce((s, v) => s + v, 0);
    process.exit(totalErrors > 0 ? 1 : 0);
  } catch (e) {
    console.error(`loadtest failed: ${e.message}`);
    process.exit(1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
