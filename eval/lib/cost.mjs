import { clipDuration } from './manifest.mjs';
import { mean } from './stats.mjs';

export const TRANSCRIBE_USD_PER_MIN = 0.0045;
export const JUDGE_USD_PER_CLIP_ESTIMATE = 0.01;
export const COST_GATE_USD = 1;
export const COST_GATE_ITEMS = 30;

/** Estimate from manifest items only (no API calls made). */
export function estimateCost(items) {
  const list = items || [];
  const durations = list.map((i) => clipDuration(i)).filter((d) => d > 0);
  const avgSeconds = durations.length ? mean(durations) : 0;
  const transcribe = list.length * (avgSeconds / 60) * TRANSCRIBE_USD_PER_MIN;
  const judge = list.length * JUDGE_USD_PER_CLIP_ESTIMATE;
  return {
    clips: list.length,
    avgSeconds: Math.round(avgSeconds * 10) / 10,
    transcribeUsd: transcribe,
    judgeUsd: judge,
    totalUsd: transcribe + judge,
  };
}

export function requiresYes({ items, estimate } = {}) {
  const est = estimate || estimateCost(items || []);
  return est.totalUsd > COST_GATE_USD || est.clips > COST_GATE_ITEMS;
}

export function formatCostEstimate(est) {
  return `cost estimate: ${est.clips} clip(s) x avg ${est.avgSeconds}s x $${TRANSCRIBE_USD_PER_MIN}/min transcription ($${est.transcribeUsd.toFixed(4)}) + ~$${JUDGE_USD_PER_CLIP_ESTIMATE.toFixed(2)}/clip judge (~$${est.judgeUsd.toFixed(4)}) = ~$${est.totalUsd.toFixed(4)} total`;
}
