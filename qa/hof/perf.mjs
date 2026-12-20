// qa/hof/perf.mjs — HoF performance probes (PRD §10 budgets), autocannon-free.
// Usage: node qa/hof/perf.mjs --base http://127.0.0.1:8835 [--admin-token-file F]
//          [--count 500] [--runs 50] [--concurrency 5] [--out perf.json]
//          [--base-off URL --base-on URL]   (existing-endpoint ±5% regression)
import { readFile, writeFile } from 'node:fs/promises';
export const HOF_BUDGETS = {
  hof_list_ms: { p50: 50, label: 'GET /api/hof (PRD §10 p50 ≤ 50 ms)' },
  hof_photo_ms: { p50: 30, label: 'GET photo (PRD §10 ≤ 30 ms)' },
  hof_entry_create_ms: { p50: 150, label: 'Entry create (PRD §10 ≤ 150 ms)' },
  hof_photo_upload_ms: { p50: 800, label: 'Photo upload+re-encode (PRD §10 ≤ 800 ms)' },
};
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
export function summarize(values) {
  const clean = (values || []).filter((v) => Number.isFinite(v)); const sorted = [...clean].sort((a, b) => a - b);
  return { n: clean.length, p50: percentile(sorted, 50), p90: percentile(sorted, 90), max: sorted.length ? sorted[sorted.length - 1] : null };
}
/** ±5% regression verdict for p50 (null-safe; small-n noise is reported, not hidden). */
export function compareLatency(before, after, tolerancePct = 5) {
  if (!before || !after || !before.p50) return { status: 'SKIP', deltaPct: null, note: 'missing p50' };
  const deltaPct = ((after.p50 - before.p50) / before.p50) * 100;
  return { status: Math.abs(deltaPct) <= tolerancePct ? 'PASS' : 'FAIL', deltaPct: Math.round(deltaPct * 10) / 10, beforeP50: before.p50, afterP50: after.p50 };
}
export function evaluatePerf(stats) {
  return Object.entries(HOF_BUDGETS).map(([step, b]) => {
    const s = stats?.[step];
    if (!s || s.n === 0) return { step, label: b.label, status: 'SKIP', p50: null, p90: null, budgetP50: b.p50 };
    return { step, label: b.label, status: s.p50 <= b.p50 ? 'PASS' : 'FAIL', p50: s.p50, p90: s.p90, n: s.n, budgetP50: b.p50 };
  });
}
async function timedLoop(fn, runs, concurrency) {
  const times = []; let i = 0;
  async function worker() { while (i < runs) { const k = i++; const t0 = performance.now(); const ok = await fn(k).catch(() => false); if (ok !== false) times.push(Math.round(performance.now() - t0)); } }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return times;
}
async function jfetch(url, opts = {}) {
  const res = await fetch(url, opts); const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text, headers: res.headers };
}
/**
 * Probe a HoF base. Entry-create/photo-upload steps need eligible sessions:
 * uses the fake-only hook when present, otherwise SKIP (honest provenance).
 */
export async function runPerfProbe({ base, adminToken = null, count = 500, runs = 30, concurrency = 5, fetchImpl = fetch } = {}) {
  const root = String(base).replace(/\/$/, '');
  const stats = {}; const notes = [];
  const auth = adminToken ? { Authorization: 'Bearer ' + adminToken } : {};
  let seeded = 0;
  if (adminToken) {
    const r = await jfetch(root + '/api/admin/hof/seed', { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify({ count }) });
    if (r.status === 201 || r.status === 200) { seeded = r.json?.seeded ?? count; notes.push(`seeded=${seeded} via admin endpoint`); }
    else notes.push(`seed endpoint HTTP ${r.status} — assuming pre-seeded data`);
  } else notes.push('no admin token — assuming pre-seeded data');
  const listTimes = await timedLoop(async () => { const r = await fetchImpl(root + '/api/hof?board=alltime&limit=100'); await r.text?.().catch(() => ''); return r.ok; }, runs, concurrency);
  stats.hof_list_ms = summarize(listTimes);
  // photo: first approved entry with a photo
  let photoPath = null;
  try {
    const list = await jfetch(root + '/api/hof?limit=100');
    const withPhoto = (list.json?.entries || []).find((e) => e.photo_url);
    if (withPhoto) photoPath = withPhoto.photo_url;
  } catch { /* */ }
  if (photoPath) {
    const t = await timedLoop(async () => { const r = await fetchImpl(root + photoPath); await r.arrayBuffer?.().catch(() => null); return r.ok; }, runs, concurrency);
    stats.hof_photo_ms = summarize(t);
  } else { stats.hof_photo_ms = summarize([]); notes.push('photo GET SKIP: no approved entry with photo_url in first page'); }
  // entry create + photo upload via fake hook if available
  const probe = await jfetch(root + '/__hof_test__/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ score: 90 }) }).catch(() => null);
  if (probe && (probe.status === 200 || probe.status === 201)) {
    const createTimes = []; const uploadTimes = [];
    const { makeTinyJpeg } = await import('./fixtures.mjs');
    for (let i = 0; i < Math.min(runs, 20); i++) {
      const s = await jfetch(root + '/__hof_test__/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ score: 90 }) });
      const t0 = performance.now();
      const e = await jfetch(root + '/api/hof/entries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: s.json.session_id, claim: s.json.claim, consent: { display: true, photo: true, age18: true } }) });
      createTimes.push(Math.round(performance.now() - t0));
      if (e.status === 201) {
        const t1 = performance.now();
        await jfetch(root + '/api/hof/entries/' + e.json.entry_id + '/photo', { method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'X-Owner-Token': e.json.owner_token }, body: makeTinyJpeg() });
        uploadTimes.push(Math.round(performance.now() - t1));
      }
    }
    stats.hof_entry_create_ms = summarize(createTimes);
    stats.hof_photo_upload_ms = summarize(uploadTimes);
  } else {
    stats.hof_entry_create_ms = summarize([]); stats.hof_photo_upload_ms = summarize([]);
    notes.push('entry-create/photo-upload SKIP: no eligible-session fixture hook on this server (integrator: seed sessions, then re-run)');
  }
  return { base: root, seeded, count, runs, concurrency, stats, rows: evaluatePerf(stats), notes, provenance: 'measured' };
}
/** Existing-endpoint latency on two bases (flag off vs on), ±5% p50 comparison. */
export async function flagRegressionProbe({ baseOff, baseOn, runs = 30, concurrency = 5 } = {}) {
  async function probe(base) {
    const root = String(base).replace(/\/$/, '');
    const health = summarize(await timedLoop(async () => { const r = await fetch(root + '/api/health'); await r.text?.().catch(() => ''); return r.ok; }, runs, concurrency));
    const scenarios = summarize(await timedLoop(async () => { const r = await fetch(root + '/api/scenarios/random'); await r.text?.().catch(() => ''); return r.ok; }, runs, concurrency));
    return { health, scenarios };
  }
  const off = await probe(baseOff); const on = await probe(baseOn);
  return {
    off, on,
    health: compareLatency(off.health, on.health),
    scenarios: compareLatency(off.scenarios, on.scenarios),
    note: 'p50 within ±5% required (PRD §10); small samples are noisy — treat borderline as signal to re-run, not proof.',
  };
}
function argVal(name, dflt) { const i = process.argv.indexOf('--' + name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt; }
async function main() {
  const base = argVal('base', process.env.HOF_BASE_URL || 'http://127.0.0.1:8835');
  const tokenFile = argVal('admin-token-file', null);
  const adminToken = tokenFile ? (await readFile(tokenFile, 'utf8')).trim() : (process.env.HOF_ADMIN_TOKEN || null);
  const result = await runPerfProbe({ base, adminToken, count: Number(argVal('count', '500')) || 500, runs: Number(argVal('runs', '30')) || 30, concurrency: Number(argVal('concurrency', '5')) || 5 });
  for (const r of result.rows) console.log(`${r.status.padEnd(4)} ${r.step.padEnd(24)} p50=${r.p50 ?? '-'}ms p90=${r.p90 ?? '-'}ms budgetP50=${r.budgetP50}ms ${r.label}`);
  for (const n of result.notes) console.log('NOTE ' + n);
  let report = result;
  const baseOff = argVal('base-off', null); const baseOn = argVal('base-on', null);
  if (baseOff && baseOn) { report = { ...result, flagRegression: await flagRegressionProbe({ baseOff, baseOn }) }; console.log(JSON.stringify(report.flagRegression, null, 2)); }
  const out = argVal('out', null);
  if (out) await writeFile(out, JSON.stringify(report, null, 2));
  if (result.rows.some((r) => r.status === 'FAIL')) process.exit(1);
}
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
