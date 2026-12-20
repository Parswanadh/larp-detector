// Tiny rolling server-side latency metrics (no I/O, no deps).
// Wiring (GET /api/admin/latency) is documented in docs/voice/WIRING.md —
// routes.js is owned by another agent in this wave.

const MAX_PER_STEP = 200;
const buckets = new Map(); // step -> number[] (oldest first)

export function record(step, ms) {
  const name = String(step || '').trim();
  const v = Number(ms);
  if (!name || !Number.isFinite(v) || v < 0) return;
  let arr = buckets.get(name);
  if (!arr) { arr = []; buckets.set(name, arr); }
  arr.push(Math.round(v));
  if (arr.length > MAX_PER_STEP) arr.splice(0, arr.length - MAX_PER_STEP);
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function snapshot() {
  const out = {};
  for (const [step, arr] of buckets) {
    const sorted = [...arr].sort((a, b) => a - b);
    out[step] = {
      count: arr.length,
      p50: percentile(sorted, 50),
      p90: percentile(sorted, 90),
      max: sorted.length ? sorted[sorted.length - 1] : null,
      last: arr.length ? arr[arr.length - 1] : null,
    };
  }
  return out;
}

export function resetMetrics() { buckets.clear(); }
