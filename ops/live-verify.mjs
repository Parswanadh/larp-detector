// Post-restart / post-deploy smoke check (read-mostly: creates at most one
// session, speaks its greeting, then deletes that session).
// Usage:
//   node ops/live-verify.mjs [--base URL] [--loopback URL] \
//     [--admin-token-file F] [--session-create-max-ms N]
// Defaults: --base https://localhost.parswanadh.dev
//           --loopback http://127.0.0.1:8787
//           --session-create-max-ms 300 (pooled greeting budget)
// Checks: /api/health, /, /play/, /admin/ (status + content-type), CSP
// header, scenarios/random named character, session-create greeting timing,
// streaming speak-greeting TTFB on loopback vs public domain (the "tunnel
// does not buffer" check from docs/DEPLOY.md), and — if --admin-token-file
// is given — GET /api/admin/latency summarised as p50/p90.
// Exit code is non-zero iff any check FAILs. Prints a concise table.
import { fetchAdminLatency, formatAdminLatency } from './latency-check.mjs';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function parseLiveVerifyArgs(argv) {
  const out = { base: 'https://localhost.parswanadh.dev', loopback: 'http://127.0.0.1:8787', adminTokenFile: null, sessionCreateMaxMs: 300 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--base') out.base = next();
    else if (a === '--loopback') out.loopback = next();
    else if (a === '--admin-token-file') out.adminTokenFile = next();
    else if (a === '--session-create-max-ms') out.sessionCreateMaxMs = Number(next()) || 300;
    else if (a === '-h' || a === '--help') out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  out.base = String(out.base).replace(/\/+$/, '');
  out.loopback = String(out.loopback).replace(/\/+$/, '');
  return out;
}

/**
 * Buffering verdict for the streaming check. PASS when the public-domain
 * first byte arrives in the same order of magnitude as loopback, or well
 * before the public stream finishes; FAIL when the public first byte only
 * arrives with (almost) the whole utterance while loopback streamed early.
 */
export function evaluateStreaming({ loopbackTtfbMs, publicTtfbMs, publicTotalMs } = {}) {
  if (!Number.isFinite(loopbackTtfbMs) || !Number.isFinite(publicTtfbMs) || !Number.isFinite(publicTotalMs)) {
    return { status: 'FAIL', detail: 'missing timing measurement' };
  }
  const bufferedLike = publicTtfbMs >= 0.85 * publicTotalMs && publicTtfbMs > loopbackTtfbMs * 2 + 500;
  const sameOrder = publicTtfbMs <= Math.max(loopbackTtfbMs * 3, loopbackTtfbMs + 2000);
  return {
    status: bufferedLike && !sameOrder ? 'FAIL' : 'PASS',
    detail: `loopback ttfb=${loopbackTtfbMs}ms public ttfb=${publicTtfbMs}ms public total=${publicTotalMs}ms`,
  };
}

export function formatLiveTable(rows) {
  const lines = ['check'.padEnd(26) + 'status'.padEnd(8) + 'detail'];
  for (const r of rows) lines.push(String(r.check).padEnd(26) + String(r.status).padEnd(8) + String(r.detail));
  return lines.join('\n');
}

async function timedFetch(fetchImpl, url, opts, timeoutMs) {
  const t0 = performance.now();
  const res = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  return { res, ms: Math.round(performance.now() - t0) };
}

/** POST speak {kind:greeting}; measure first byte and (drained) total. */
async function measureSpeak(fetchImpl, target, sid, timeoutMs) {
  const t0 = performance.now();
  const res = await fetchImpl(`${target}/api/sessions/${sid}/speak`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'greeting' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`speak HTTP ${res.status}`);
  const ct = res.headers?.get?.('content-type') || '';
  if (!/^audio\//.test(ct)) throw new Error(`speak non-audio content-type: ${ct || '(none)'}`);
  if (!res.body?.getReader) throw new Error('speak has no stream body');
  const reader = res.body.getReader();
  let firstByteMs = null; let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (firstByteMs === null) firstByteMs = Math.round(performance.now() - t0);
    bytes += value?.length || 0;
  }
  if (firstByteMs === null) throw new Error('speak stream was empty');
  return { firstByteMs, totalMs: Math.round(performance.now() - t0), bytes, contentType: ct };
}

export async function runLiveVerify({
  base = 'https://localhost.parswanadh.dev',
  loopback = 'http://127.0.0.1:8787',
  adminTokenFile = null,
  sessionCreateMaxMs = 300,
  fetchImpl = fetch,
  timeoutMs = 15000,
  speakTimeoutMs = 30000,
} = {}) {
  const root = String(base).replace(/\/+$/, '');
  const local = String(loopback).replace(/\/+$/, '');
  const rows = [];
  const add = (check, status, detail) => rows.push({ check, status, detail: String(detail).slice(0, 240) });

  // /api/health
  try {
    const { res, ms } = await timedFetch(fetchImpl, `${root}/api/health`, {}, timeoutMs);
    const body = await res.json().catch(() => null);
    add('health', res.ok && body?.ok === true ? 'PASS' : 'FAIL',
      `GET /api/health ${res.status} ${ms}ms ok=${body?.ok ?? '?'} ai_configured=${body?.ai_configured ?? '?'}`);
  } catch (e) { add('health', 'FAIL', `/api/health error: ${e.message}`); }

  // Pages: status + content-type; CSP captured from `/`.
  let csp = null;
  for (const path of ['/', '/play/', '/admin/']) {
    const name = path === '/' ? 'root' : path.slice(1, -1);
    try {
      const { res, ms } = await timedFetch(fetchImpl, `${root}${path}`, {}, timeoutMs);
      const ct = res.headers?.get?.('content-type') || '';
      if (path === '/') csp = res.headers?.get?.('content-security-policy') || null;
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      add(`page-${name}`, res.ok && /text\/html/.test(ct) ? 'PASS' : 'FAIL', `GET ${path} ${res.status} ${ct} ${ms}ms`);
    } catch (e) { add(`page-${name}`, 'FAIL', `GET ${path} error: ${e.message}`); }
  }
  add('csp-header', csp ? 'PASS' : 'FAIL', csp ? 'Content-Security-Policy present on /' : 'no Content-Security-Policy header on /');

  // scenarios/random -> named character
  try {
    const { res } = await timedFetch(fetchImpl, `${root}/api/scenarios/random`, {}, timeoutMs);
    const body = await res.json().catch(() => null);
    const named = body?.character_card?.name || body?.name || null;
    add('scenario-random', res.ok && named ? 'PASS' : 'FAIL',
      res.ok && named ? `200 named character: ${named}` : `GET /api/scenarios/random ${res.status} (no character name)`);
  } catch (e) { add('scenario-random', 'FAIL', `error: ${e.message}`); }

  // One session, created on loopback: the 300 ms budget measures the pooled
  // greeting path at the origin (DB insert), excluding tunnel transit. The
  // same session is then used for speak on both loopback and public targets.
  let sid = null;
  try {
    const { res, ms } = await timedFetch(fetchImpl, `${local}/api/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }, timeoutMs);
    const body = await res.json().catch(() => null);
    sid = body?.session_id || null;
    const hasGreeting = typeof body?.greeting === 'string' && body.greeting.trim().length > 0;
    add('session-create', res.ok && sid && hasGreeting && ms <= sessionCreateMaxMs ? 'PASS' : 'FAIL',
      `POST /api/sessions (loopback) ${res.status} ${ms}ms (budget ${sessionCreateMaxMs}ms) greeting=${hasGreeting ? 'yes' : 'no'}`);
  } catch (e) { add('session-create', 'FAIL', `error: ${e.message}`); }

  if (sid) {
    let loopbackSpeak = null;
    try {
      loopbackSpeak = await measureSpeak(fetchImpl, local, sid, speakTimeoutMs);
      add('speak-loopback', 'PASS', `ttfb=${loopbackSpeak.firstByteMs}ms total=${loopbackSpeak.totalMs}ms bytes=${loopbackSpeak.bytes} ${loopbackSpeak.contentType}`);
    } catch (e) { add('speak-loopback', 'FAIL', `error: ${e.message}`); }
    try {
      const pub = await measureSpeak(fetchImpl, root, sid, speakTimeoutMs);
      add('speak-public', 'PASS', `ttfb=${pub.firstByteMs}ms total=${pub.totalMs}ms bytes=${pub.bytes} ${pub.contentType}`);
      const verdict = evaluateStreaming({
        loopbackTtfbMs: loopbackSpeak?.firstByteMs, publicTtfbMs: pub.firstByteMs, publicTotalMs: pub.totalMs,
      });
      add('streaming-no-buffer', verdict.status, `tunnel TTFB vs loopback: ${verdict.detail}`);
    } catch (e) {
      add('speak-public', 'FAIL', `error: ${e.message}`);
      add('streaming-no-buffer', 'FAIL', 'public speak failed; cannot compare TTFB');
    }
    try { await fetchImpl(`${local}/api/sessions/${sid}`, { method: 'DELETE', signal: AbortSignal.timeout(10000) }); }
    catch { /* best-effort cleanup */ }
  } else {
    add('speak-loopback', 'SKIP', 'no session created');
    add('speak-public', 'SKIP', 'no session created');
    add('streaming-no-buffer', 'SKIP', 'no session created');
  }

  // Admin latency (optional)
  if (adminTokenFile) {
    try {
      const payload = await fetchAdminLatency({ base: root, tokenFile: adminTokenFile, fetchImpl, timeoutMs });
      const nSteps = Object.keys(payload.steps || {}).length;
      const greet = payload.steps?.tts_ttfb_greeting_ms;
      add('admin-latency', nSteps > 0 ? 'PASS' : 'FAIL',
        nSteps > 0
          ? `${nSteps} steps; tts_ttfb_greeting_ms ${greet ? `n=${greet.n} p50=${greet.p50}ms p90=${greet.p90}ms` : 'no samples yet'} (full table below)`
          : 'admin latency returned zero steps');
      rows.adminLatencyTable = formatAdminLatency(payload);
    } catch (e) { add('admin-latency', 'FAIL', `error: ${e.message}`); }
  } else {
    add('admin-latency', 'SKIP', 'no --admin-token-file given');
  }

  return { rows, exitCode: rows.some((r) => r.status === 'FAIL') ? 1 : 0 };
}

async function main() {
  let opts;
  try { opts = parseLiveVerifyArgs(process.argv.slice(2)); }
  catch (e) { console.error(e.message); process.exit(2); }
  if (opts.help || process.argv.includes('--help')) {
    console.log('Usage: ops/live-verify.sh [--base URL] [--loopback URL] [--admin-token-file F] [--session-create-max-ms N]');
    return;
  }
  const { rows, exitCode } = await runLiveVerify(opts);
  console.log(formatLiveTable(rows));
  if (rows.adminLatencyTable) { console.log(rows.adminLatencyTable); }
  process.exit(exitCode);
}

const isMain = (() => {
  try { return process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
})();
if (isMain) main().catch((e) => { console.error(e.message); process.exit(1); });
