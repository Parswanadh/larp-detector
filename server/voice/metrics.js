// Tiny rolling server-side latency metrics (no I/O, no deps).
// Exposed admin-only at GET /api/admin/latency (server/game/routes.js).
// Bounded memory: at most MAX_PER_STEP samples per step and MAX_STEPS steps.
// Privacy: step names are sanitised to a fixed-shape token (no session ids,
// transcripts, or other PII can ever become a label); values are durations.

export const MAX_PER_STEP = 200;
const MAX_STEPS = 128;
const STEP_NAME = /^[a-z][a-z0-9_:-]{0,63}$/i;
const buckets = new Map(); // step -> number[] (oldest first)

/** Live factcheck step (POST /api/sessions/:id/factcheck total ms). */
export const FACTCHECK_STEP = 'factcheck';

export function recordFactcheck(ms) {
  record(FACTCHECK_STEP, ms);
}

/** Hall of Fame steps (PRD §10): hof_list / hof_entry / hof_photo. */
export const HOF_STEPS = { list: 'hof_list', entry: 'hof_entry', photo: 'hof_photo' };
export function recordHofList(ms) { record(HOF_STEPS.list, ms); }
export function recordHofEntry(ms) { record(HOF_STEPS.entry, ms); }
export function recordHofPhoto(ms) { record(HOF_STEPS.photo, ms); }

export function record(step, ms) {
  const name = String(step || '').trim().toLowerCase();
  const v = Number(ms);
  if (!STEP_NAME.test(name) || !Number.isFinite(v) || v < 0) return;
  let arr = buckets.get(name);
  if (!arr) {
    if (buckets.size >= MAX_STEPS) return;
    arr = []; buckets.set(name, arr);
  }
  arr.push(Math.round(v));
  if (arr.length > MAX_PER_STEP) arr.splice(0, arr.length - MAX_PER_STEP);
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarise(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  return {
    count: arr.length,
    n: arr.length,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    max: sorted.length ? sorted[sorted.length - 1] : null,
    last: arr.length ? arr[arr.length - 1] : null,
  };
}

/** Legacy shape: { "<step>": {count,n,p50,p90,max,last} }. */
export function snapshot() {
  const out = {};
  for (const [step, arr] of buckets) out[step] = summarise(arr);
  return out;
}

/** Wire shape for GET /api/admin/latency: {window, steps:{<step>:{n,p50,p90,max}}}. */
export function latencySnapshot() {
  const steps = {};
  for (const [step, arr] of buckets) {
    const s = summarise(arr);
    steps[step] = { n: s.n, p50: s.p50, p90: s.p90, max: s.max };
  }
  return { window: MAX_PER_STEP, steps };
}

export function resetMetrics() { buckets.clear(); }
