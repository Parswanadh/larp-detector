// Whole-loop latency checker against any base URL (public API only).
// Usage:
//   node ops/latency-check.mjs --base http://127.0.0.1:8808 --runs 5 \
//     [--topic-clip /path/topic.webm] [--larp-clip /path/expert.webm] \
//     [--budgets ops/latency-budgets.json] [--out results.json] [--strict]
//   node ops/latency-check.mjs --base URL --admin-token-file F [--strict]
//     (read the server's own GET /api/admin/latency rolling metrics instead
//      of driving clip runs; token is read from F, trimmed, never printed)
// Env: BASE_URL, LATENCY_RUNS, TOPIC_CLIP, LARP_CLIP, LATENCY_BUDGETS,
// E2E_CACHE_DIR (default /tmp/opencode/e2e-cache).
// Steps per run: session create -> greeting speak first byte -> topic clip
// upload -> reply text -> topic_reply first byte -> LARP submit -> verdict
// text (poll) -> verdict speak first byte. Budgets live in the JSON config.
import { readFile } from 'node:fs/promises';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function summarize(values) {
  const clean = (values || []).filter((v) => Number.isFinite(v));
  const sorted = [...clean].sort((a, b) => a - b);
  return {
    n: clean.length,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    max: sorted.length ? sorted[sorted.length - 1] : null,
  };
}

export function evaluateBudgets(stats, budgets) {
  const rows = [];
  for (const [step, budget] of Object.entries(budgets || {})) {
    const s = stats[step];
    if (!s || s.n === 0) { rows.push({ step, status: 'no_data', p50: null, p90: null, max: null, budget }); continue; }
    const passP50 = budget.p50 == null || s.p50 <= budget.p50;
    const passP90 = budget.p90 == null || s.p90 <= budget.p90;
    rows.push({ step, status: passP50 && passP90 ? 'PASS' : 'FAIL', p50: s.p50, p90: s.p90, max: s.max, n: s.n, budget });
  }
  return rows;
}

export function formatTable(rows) {
  const lines = [];
  lines.push('step'.padEnd(34) + 'n'.padStart(4) + 'p50'.padStart(9) + 'p90'.padStart(9) + 'max'.padStart(9) + '  budget(p50/p90)  verdict');
  for (const r of rows) {
    const b = r.budget ? `${r.budget.p50 ?? '-'} / ${r.budget.p90 ?? '-'}` : '-';
    lines.push(
      String(r.step).padEnd(34) + String(r.n ?? 0).padStart(4)
      + String(r.p50 ?? '-').padStart(9) + String(r.p90 ?? '-').padStart(9) + String(r.max ?? '-').padStart(9)
      + `  ${b}`.padEnd(19) + ` ${r.status}`,
    );
  }
  return lines.join('\n');
}

async function timed(promiseFn) {
  const t0 = performance.now();
  const out = await promiseFn();
  return { out, ms: Math.round(performance.now() - t0) };
}

/** Time from request start to the first streamed body byte. */
export async function measureFirstByte(fetchPromiseFn) {
  const t0 = performance.now();
  const res = await fetchPromiseFn();
  if (!res?.ok) throw Object.assign(new Error(`speak HTTP ${res?.status || 0}`), { code: 'http' });
  const ct = res.headers?.get?.('content-type') || res.headers?.get?.('Content-Type') || '';
  if (!/^audio\//.test(ct)) throw Object.assign(new Error('speak non-audio'), { code: 'non_audio' });
  if (!res.body || typeof res.body.getReader !== 'function') throw Object.assign(new Error('no stream body'), { code: 'no_body' });
  const reader = res.body.getReader();
  const first = await reader.read();
  const firstByteMs = Math.round(performance.now() - t0);
  try { await reader.cancel(); } catch { /* ignore */ }
  if (first.done) throw Object.assign(new Error('empty stream'), { code: 'empty' });
  const serverTiming = res.headers?.get?.('server-timing') || res.headers?.get?.('Server-Timing') || null;
  return { firstByteMs, bytes: first.value?.length || 0, contentType: ct, serverTiming };
}

function clipContentType(path) {
  if (path.endsWith('.webm')) return 'audio/webm';
  if (path.endsWith('.mp3')) return 'audio/mpeg';
  if (path.endsWith('.mp4') || path.endsWith('.m4a')) return 'audio/mp4';
  if (path.endsWith('.ogg')) return 'audio/ogg';
  if (path.endsWith('.wav')) return 'audio/wav';
  return 'application/octet-stream';
}

export async function runLatencyCheck({
  base,
  runs = 5,
  topicClip,
  larpClip,
  fetchImpl = fetch,
  pollIntervalMs = 500,
  runTimeoutMs = 180000,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const root = String(base || 'http://127.0.0.1:8787').replace(/\/+$/, '');
  const topicBuf = await readFile(topicClip);
  const larpBuf = await readFile(larpClip);
  const steps = {
    session_create_ms: [], greeting_tts_first_byte_ms: [], topic_reply_text_ms: [],
    topic_reply_ttfb_ms: [], verdict_text_ms: [], verdict_ttfb_ms: [],
  };
  const errors = [];

  for (let run = 0; run < runs; run++) {
    const deadline = Date.now() + runTimeoutMs;
    let sid = null;
    try {
      const created = await timed(() => fetchImpl(`${root}/api/sessions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
      }).then(async (r) => { if (!r.ok) throw new Error(`session HTTP ${r.status}`); return r.json(); }));
      steps.session_create_ms.push(created.ms);
      sid = created.out.session_id;
      if (!sid) throw new Error('no session_id');

      const greet = await measureFirstByte(() => fetchImpl(`${root}/api/sessions/${sid}/speak`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'greeting' }),
        signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
      }));
      steps.greeting_tts_first_byte_ms.push(greet.firstByteMs);

      const topicStart = performance.now();
      const topicRes = await fetchImpl(`${root}/api/sessions/${sid}/topic`, {
        method: 'POST', headers: { 'Content-Type': clipContentType(topicClip) }, body: topicBuf,
        signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
      });
      const topicJson = await topicRes.json().catch(() => null);
      if (!topicRes.ok || !topicJson?.bouncer_line) throw new Error(`topic HTTP ${topicRes.status}`);
      steps.topic_reply_text_ms.push(Math.round(performance.now() - topicStart));

      const tReply = await timed(() => measureFirstByte(() => fetchImpl(`${root}/api/sessions/${sid}/speak`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'topic_reply' }),
        signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
      })));
      steps.topic_reply_ttfb_ms.push(Math.round(performance.now() - topicStart));
      void tReply;

      const submitStart = performance.now();
      const sub = await fetchImpl(`${root}/api/sessions/${sid}/submit`, {
        method: 'POST', headers: { 'Content-Type': clipContentType(larpClip) }, body: larpBuf,
        signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
      });
      if (sub.status !== 202 && sub.status !== 200) throw new Error(`submit HTTP ${sub.status}`);
      let verdict = null;
      while (Date.now() < deadline) {
        await sleepImpl(pollIntervalMs);
        const rr = await fetchImpl(`${root}/api/sessions/${sid}/result`, { signal: AbortSignal.timeout(10000) });
        if (!rr.ok) throw new Error(`result HTTP ${rr.status}`);
        const j = await rr.json();
        if (j.status === 'done') { verdict = j; break; }
        if (j.status === 'error') throw new Error('session error');
      }
      if (!verdict) throw new Error('verdict timeout');
      steps.verdict_text_ms.push(Math.round(performance.now() - submitStart));

      const vSpeak = await measureFirstByte(() => fetchImpl(`${root}/api/sessions/${sid}/speak`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'verdict' }),
        signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
      }));
      steps.verdict_ttfb_ms.push(Math.round(performance.now() - submitStart));
      void vSpeak;
    } catch (e) {
      errors.push({ run, message: String(e?.message || e).slice(0, 200) });
    } finally {
      if (sid) { try { await fetchImpl(`${root}/api/sessions/${sid}`, { method: 'DELETE' }); } catch { /* best effort */ } }
    }
  }

  const stats = {};
  for (const [k, v] of Object.entries(steps)) stats[k] = summarize(v);
  return { base: root, runs, steps, stats, errors };
}

/**
 * Server-side step names (GET /api/admin/latency) that correspond to the
 * client-measured budget steps in latency-budgets.json. Budgets without a
 * single server-side equivalent (verdict_ttfb_ms is judge + TTS) are
 * intentionally unmapped rather than approximated.
 */
export const ADMIN_STEP_ALIASES = {
  greeting_tts_first_byte_ms: 'tts_ttfb_greeting_ms',
  topic_reply_ttfb_ms: 'topic_total_ms',
  verdict_text_ms: 'time_to_result_ms',
};

/** Read an admin token from a file (trimmed). Never returns/logs contents on error. */
export async function readAdminTokenFile(path) {
  let raw;
  try { raw = await readFile(path, 'utf8'); }
  catch { throw new Error(`admin token file not readable: ${path}`); }
  const token = raw.trim();
  if (!token) throw new Error(`admin token file is empty: ${path}`);
  return token;
}

/** Normalise an /api/admin/latency payload to stats keyed by server step name. */
export function adminStepsToStats(payload) {
  const stats = {};
  for (const [step, s] of Object.entries(payload?.steps || {})) {
    stats[step] = {
      n: Number(s?.n) || 0,
      p50: Number.isFinite(s?.p50) ? s.p50 : null,
      p90: Number.isFinite(s?.p90) ? s.p90 : null,
      max: Number.isFinite(s?.max) ? s.max : null,
    };
  }
  return stats;
}

/** Budget stats for admin mode: budget steps filled from their server alias. */
export function adminBudgetStats(payload, budgets) {
  const serverStats = adminStepsToStats(payload);
  const stats = {};
  for (const step of Object.keys(budgets || {})) {
    const source = ADMIN_STEP_ALIASES[step] || step;
    if (serverStats[source]) stats[step] = serverStats[source];
  }
  return stats;
}

export function formatAdminLatency(payload) {
  const rows = Object.entries(payload?.steps || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([step, s]) => ({ step, n: s?.n ?? 0, p50: s?.p50 ?? null, p90: s?.p90 ?? null, max: s?.max ?? null, budget: null, status: '' }));
  return formatTable(rows);
}

/** Fetch GET /api/admin/latency. Token comes from `token` (already read) — never printed. */
export async function fetchAdminLatency({ base, token, tokenFile, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const root = String(base || 'http://127.0.0.1:8787').replace(/\/+$/, '');
  const bearer = token || (tokenFile ? await readAdminTokenFile(tokenFile) : null);
  if (!bearer) throw new Error('no admin token: pass tokenFile or token');
  const res = await fetchImpl(`${root}/api/admin/latency`, {
    headers: { Authorization: `Bearer ${bearer}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`admin latency HTTP ${res.status}`);
  const payload = await res.json().catch(() => null);
  if (!payload || typeof payload.steps !== 'object' || payload.steps === null) {
    throw new Error('admin latency: unexpected payload (no steps object)');
  }
  return payload;
}

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

async function main() {
  const cacheDir = process.env.E2E_CACHE_DIR || '/tmp/opencode/e2e-cache';
  const base = arg('base', process.env.BASE_URL || 'http://127.0.0.1:8787');
  const runs = Number(arg('runs', process.env.LATENCY_RUNS || '5')) || 5;
  const topicClip = arg('topic-clip', process.env.TOPIC_CLIP || join(cacheDir, 'topic.webm'));
  const larpClip = arg('larp-clip', process.env.LARP_CLIP || join(cacheDir, 'expert.webm'));
  const budgetsPath = arg('budgets', process.env.LATENCY_BUDGETS || new URL('./latency-budgets.json', import.meta.url).pathname);
  const outPath = arg('out', null);
  const strict = process.argv.includes('--strict');
  const budgets = (JSON.parse(await readFile(budgetsPath, 'utf8'))).budgets || {};
  const adminTokenFile = arg('admin-token-file', process.env.ADMIN_TOKEN_FILE || null);

  if (adminTokenFile) {
    const payload = await fetchAdminLatency({ base, tokenFile: adminTokenFile });
    console.log(formatAdminLatency(payload));
    const rows = evaluateBudgets(adminBudgetStats(payload, budgets), budgets)
      .map((r) => (r.status === 'no_data' ? { ...r, status: 'SKIP' } : r));
    console.log('budget steps (server-side aliases; unmapped steps are SKIP, not PASS):');
    console.log(formatTable(rows));
    const report = { generatedAt: new Date().toISOString(), base, mode: 'admin-latency', admin: payload, rows };
    if (outPath) await writeFile(outPath, JSON.stringify(report, null, 2));
    if (rows.some((r) => r.status === 'FAIL')) process.exit(1);
    return;
  }

  const result = await runLatencyCheck({ base, runs, topicClip, larpClip });
  const rows = evaluateBudgets(result.stats, budgets);
  console.log(formatTable(rows));
  if (result.errors.length) console.log(`run errors: ${result.errors.length} (first: ${result.errors[0].message})`);
  const report = { generatedAt: new Date().toISOString(), base: result.base, runs: result.runs, steps: result.steps, stats: result.stats, budgets, rows, errors: result.errors };
  if (outPath) await writeFile(outPath, JSON.stringify(report, null, 2));
  const failed = rows.some((r) => r.status === 'FAIL' || r.status === 'no_data') || result.errors.length > 0;
  if (failed && (strict || result.errors.length >= runs)) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
