export function mean(xs) {
  const v = (xs || []).filter((x) => Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}
export function median(xs) {
  const v = (xs || []).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
/** Nearest-rank percentile. p in (0,100]. */
export function percentile(xs, p) {
  const v = (xs || []).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  if (!(p > 0 && p <= 100)) throw new Error('percentile must be in (0, 100]');
  const idx = Math.max(0, Math.ceil((p / 100) * v.length) - 1);
  return v[idx];
}
export function summarizeScores(xs) {
  const v = (xs || []).filter((x) => Number.isFinite(x));
  if (!v.length) return { n: 0, mean: null, median: null, min: null, max: null };
  return { n: v.length, mean: mean(v), median: median(v), min: Math.min(...v), max: Math.max(...v) };
}
/**
 * AUC for separating positive group (higher score = positive) from negative.
 * AUC = P(pos > neg) + 0.5 * P(tie), computed from all pairs.
 */
export function aucPairwise(positive, negative) {
  const pos = (positive || []).filter((x) => Number.isFinite(x));
  const neg = (negative || []).filter((x) => Number.isFinite(x));
  if (!pos.length || !neg.length) return null;
  let score = 0;
  for (const p of pos) for (const n of neg) score += p > n ? 1 : p === n ? 0.5 : 0;
  return score / (pos.length * neg.length);
}
