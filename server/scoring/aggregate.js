/**
 * Pure aggregation per PRD §8a (CR-01).
 *
 * Over evaluated rules (present in the rubric, signal not 'video',
 * enabled, confidence >= 0.2):
 *   bluff_score = 100 * Σ(w·c·s) / Σ(w·c)     (rounded to 1 decimal)
 *   confidence  = Σ(w·c over evaluated) / Σ(w over ALL enabled
 *                 non-video rules in the rubric)
 * A rule the scorer failed to return, or excluded for confidence < 0.2,
 * contributes 0 to the numerator but its full weight to the denominator,
 * so sparse evidence lowers confidence (1 of 10 equal rules scored at
 * c=1 => confidence 0.1 => insufficient_data). Video rules are excluded
 * from both sums. Disabled rules (enabled === false/0) are excluded from
 * the denominator and cannot be evaluated. Rules passed without an
 * `enabled` field are treated as enabled (routes already pass only the
 * active, enabled rubric).
 * Sanity vs default rubric (contracts/default-rules.json): enabled
 * non-video weight = 105 (95 transcript + 10 audio). A full run with
 * transcript c=0.9 and audio capped at 0.5 gives 90.5/105 = 0.862;
 * even transcript c=0.7 gives 71.5/105 = 0.681 -- both >= 0.6 and well
 * above the 0.3 gate, so no cap-adjusted denominator is needed.
 * Everything else (video/disabled rules, unknown rule ids, low-confidence
 * or missing scores) is excluded and listed in `not_evaluated`.
 * CR-17a: the FIRST score seen for a rule wins even when that first score is
 * itself excluded (low confidence / video / disabled) — `seen` is marked on
 * first sight, so a later duplicate never resurrects the rule. `evaluated`
 * (which drives `not_evaluated`) is set only for scores that actually count.
 * CR-17b: the no-verifiable-claims factual sentinel (score 0, confidence
 * exactly 0.2, emitted by server/claims/score.js for zero claims and for
 * all-unverifiable claims) is NOT evaluated: unverifiable never counts
 * (contracts/internal.md), so it must not pull bluff toward 0 or add
 * confidence. ClaimResult.factual still reports 0.2 per contract; only the
 * aggregate treatment changes. See docs/SCORING-EDGE.md for the replay.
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

  // CR-01 denominator: Σw over ALL enabled non-video rubric rules (unique ids).
  let totalWeight = 0;
  for (const rule of byId.values()) {
    if (rule.signal === 'video') continue;
    if (rule.enabled === false || rule.enabled === 0) continue;
    totalWeight += Math.max(0, finiteOr(rule.weight, 0));
  }

  let weightedScore = 0; // Σ w·c·s
  let weightedConf = 0; // Σ w·c
  const evaluated = new Set();
  const seen = new Set(); // CR-17a: first score per rule wins, even if excluded
  const unknown = [];

  for (const entry of scores) {
    if (!entry || typeof entry.rule_id !== 'string') continue;
    const rule = byId.get(entry.rule_id);
    if (!rule) {
      if (!unknown.includes(entry.rule_id)) unknown.push(entry.rule_id);
      continue;
    }
    if (seen.has(rule.id)) continue; // first score wins (CR-17a: even if excluded below)
    seen.add(rule.id);
    if (rule.signal === 'video') continue;
    if (rule.enabled === false || rule.enabled === 0) continue;
    const confidence = clamp01(finiteOr(entry.confidence, 0));
    if (confidence < 0.2) continue;
    const score = clamp01(finiteOr(entry.score, 0));
    // CR-17b: zero-claim / all-unverifiable factual sentinel never counts.
    if (rule.id === 'factual-errors' && score === 0 && confidence === 0.2) continue;
    const weight = Math.max(0, finiteOr(rule.weight, 0));
    weightedScore += weight * confidence * score;
    weightedConf += weight * confidence;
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
    totalWeight > 0 ? Math.round((weightedConf / totalWeight) * 1000) / 1000 : 0;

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
