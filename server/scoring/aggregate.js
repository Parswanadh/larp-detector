/**
 * Pure aggregation per PRD §8a.
 *
 * Over evaluated rules (present in the rubric, signal not 'video',
 * confidence >= 0.2):
 *   bluff_score = 100 * Σ(w·c·s) / Σ(w·c)     (rounded to 1 decimal)
 *   confidence  = Σ(w·c) / Σ(w)               (over evaluated rules)
 * Everything else (video rules, unknown rule ids, low-confidence or
 * missing scores) is excluded and listed in `not_evaluated`.
 * Verdict bands: <25 credible, <50 mixed, <75 suspicious, else
 * likely_larping; `insufficient_data` if wordCount < 25 or confidence < 0.3.
 */

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

function finiteOr(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * @param {{rule_scores?:Array, rubricRules?:Array, wordCount?:number}} args
 * @returns {{bluff_score:number, verdict:string, confidence:number, not_evaluated:string[]}}
 */
export function aggregate({ rule_scores = [], rubricRules = [], wordCount = 0 } = {}) {
  const scores = Array.isArray(rule_scores) ? rule_scores : [];
  const rubric = (Array.isArray(rubricRules) ? rubricRules : []).filter(
    (r) => r && typeof r.id === 'string',
  );
  const byId = new Map();
  for (const rule of rubric) {
    if (!byId.has(rule.id)) byId.set(rule.id, rule);
  }

  let weightedScore = 0; // Σ w·c·s
  let weightedConf = 0; // Σ w·c
  let evaluatedWeight = 0; // Σ w over evaluated
  const evaluated = new Set();
  const unknown = [];

  for (const entry of scores) {
    if (!entry || typeof entry.rule_id !== 'string') continue;
    const rule = byId.get(entry.rule_id);
    if (!rule) {
      if (!unknown.includes(entry.rule_id)) unknown.push(entry.rule_id);
      continue;
    }
    if (evaluated.has(rule.id)) continue; // first score wins
    if (rule.signal === 'video') continue;
    const confidence = clamp01(finiteOr(entry.confidence, 0));
    if (confidence < 0.2) continue;
    const score = clamp01(finiteOr(entry.score, 0));
    const weight = Math.max(0, finiteOr(rule.weight, 0));
    weightedScore += weight * confidence * score;
    weightedConf += weight * confidence;
    evaluatedWeight += weight;
    evaluated.add(rule.id);
  }

  const not_evaluated = [];
  for (const rule of rubric) {
    if (!evaluated.has(rule.id) && !not_evaluated.includes(rule.id)) {
      not_evaluated.push(rule.id);
    }
  }
  for (const id of unknown) {
    if (!not_evaluated.includes(id)) not_evaluated.push(id);
  }

  const bluff_score = weightedConf > 0 ? Math.round(((100 * weightedScore) / weightedConf) * 10) / 10 : 0;
  const confidence =
    evaluatedWeight > 0 ? Math.round((weightedConf / evaluatedWeight) * 1000) / 1000 : 0;

  let verdict;
  if (finiteOr(wordCount, 0) < 25 || confidence < 0.3) {
    verdict = 'insufficient_data';
  } else if (bluff_score < 25) {
    verdict = 'credible';
  } else if (bluff_score < 50) {
    verdict = 'mixed';
  } else if (bluff_score < 75) {
    verdict = 'suspicious';
  } else {
    verdict = 'likely_larping';
  }

  return { bluff_score, verdict, confidence, not_evaluated };
}
