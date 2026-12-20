/**
 * judgeEncounter: runs claim verification and rubric scoring concurrently,
 * aggregates deterministically on the server, and returns the Report fields
 * of contracts/game-api.md (without session fields). The server decides
 * access; a model never sets access. AI failures degrade gracefully and are
 * reported in `errors` instead of throwing.
 *
 * No top-level imports from server/lib or server/claims: `ai`, `models` and
 * `verifyClaims` are injected. The default verifyClaims is loaded lazily
 * from ../claims/index.js.
 */
import { aggregate } from './aggregate.js';
import { decide } from './decide.js';
import { detectInjection } from './injection.js';
import { scoreRules, DEFAULT_MODELS } from './rules.js';

function clamp01(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

async function timed(fn) {
  const t0 = Date.now();
  try {
    return { value: await fn(), ms: Date.now() - t0, error: null };
  } catch (error) {
    return { value: null, ms: Date.now() - t0, error };
  }
}

function defaultFactual() {
  return { score: 0, confidence: 0, reasoning: '', why_not_higher: '', why_not_lower: '', evidence: [] };
}

function normalizeClaims(value) {
  const empty = {
    claims: [],
    factual: defaultFactual(),
    highlights: [],
    usage: { calls: 0, input_tokens: 0, output_tokens: 0 },
  };
  if (!value || typeof value !== 'object') return empty;
  const f = value.factual && typeof value.factual === 'object' ? value.factual : {};
  const evidence = (Array.isArray(f.evidence) ? f.evidence : [])
    .map((e) => (typeof e === 'string' ? { quote: e } : e))
    .filter((e) => e && typeof e.quote === 'string' && e.quote.length > 0)
    .map((e) => ({ quote: e.quote }));
  return {
    claims: Array.isArray(value.claims) ? value.claims : [],
    factual: {
      score: clamp01(f.score),
      confidence: clamp01(f.confidence),
      reasoning: typeof f.reasoning === 'string' ? f.reasoning : '',
      why_not_higher: typeof f.why_not_higher === 'string' ? f.why_not_higher : '',
      why_not_lower: typeof f.why_not_lower === 'string' ? f.why_not_lower : '',
      evidence,
    },
    highlights: Array.isArray(value.highlights) ? value.highlights : [],
    usage: {
      calls: isFiniteNumber(value.usage?.calls) ? value.usage.calls : 0,
      input_tokens: isFiniteNumber(value.usage?.input_tokens) ? value.usage.input_tokens : 0,
      output_tokens: isFiniteNumber(value.usage?.output_tokens) ? value.usage.output_tokens : 0,
    },
  };
}

function buildFactualScore(factual) {
  return {
    rule_id: 'factual-errors',
    score: clamp01(factual.score),
    confidence: clamp01(factual.confidence),
    reasoning: factual.reasoning,
    why_not_higher: factual.why_not_higher,
    why_not_lower: factual.why_not_lower,
    evidence: factual.evidence,
  };
}

/**
 * @param {{ai:object, rubric:object, transcript:string, topic:string, scenario?:object,
 *          threshold?:number, sessionId?:string, models?:object, verifyClaims?:Function}} args
 * @returns {Promise<object>} Report fields (see contracts/game-api.md)
 */
export async function judgeEncounter({
  ai,
  rubric,
  transcript = '',
  topic = '',
  scenario,
  threshold = 50,
  sessionId = '',
  models: modelsIn,
  verifyClaims: verifyClaimsIn,
} = {}) {
  const models = { ...DEFAULT_MODELS, ...(modelsIn || {}) };
  if (!models.fast) models.fast = DEFAULT_MODELS.fast;
  if (!models.strong) models.strong = DEFAULT_MODELS.strong;

  const safeTranscript = typeof transcript === 'string' ? transcript : '';
  const trimmed = safeTranscript.trim();
  const wordCount = trimmed ? trimmed.split(/\s+/).length : 0;
  const injection = detectInjection(safeTranscript);
  const rubricRules = Array.isArray(rubric?.rules) ? rubric.rules : [];
  const effectiveThreshold = isFiniteNumber(threshold) ? threshold : 50;

  const t0 = Date.now();
  const claimsP = timed(async () => {
    const verifyClaims =
      verifyClaimsIn || (await import('../claims/index.js')).verifyClaims;
    return verifyClaims({
      ai,
      transcript: safeTranscript,
      topic,
      scenarioCard: scenario?.character_card ?? scenario?.scenario_card ?? scenario?.card ?? null,
      models,
    });
  });
  const rulesRules = rubricRules.filter((r) => r && r.id !== 'factual-errors');
  const rulesP = timed(() =>
    scoreRules({ ai, transcript: safeTranscript, topic, rules: rulesRules, models }),
  );
  const [claimsRes, rulesRes] = await Promise.all([claimsP, rulesP]);

  const errors = [];
  const claimsFailed = Boolean(claimsRes.error);
  if (claimsRes.error) {
    errors.push(`claims: ${String(claimsRes.error.message || claimsRes.error)}`);
  }
  const claimResult = claimsFailed ? normalizeClaims(null) : normalizeClaims(claimsRes.value);

  let rulesOut = { rule_scores: [], summary: '', usage: { calls: 0, input_tokens: 0, output_tokens: 0 } };
  let rulesFailed = Boolean(rulesRes.error);
  if (rulesRes.error) {
    errors.push(`rules: ${String(rulesRes.error.message || rulesRes.error)}`);
  } else if (rulesRes.value && typeof rulesRes.value === 'object') {
    rulesOut = rulesRes.value;
    if (rulesOut.error) {
      rulesFailed = true;
      errors.push(`rules: ${String(rulesOut.error)}`);
    }
  }

  // Merge scorer output with the factual-errors score built from claim checks,
  // ordered as in the rubric. The rules scorer never scores factual-errors.
  const byId = new Map();
  for (const s of Array.isArray(rulesOut.rule_scores) ? rulesOut.rule_scores : []) {
    if (s && typeof s.rule_id === 'string' && !byId.has(s.rule_id)) byId.set(s.rule_id, s);
  }
  const hasFactualRule = rubricRules.some((r) => r && r.id === 'factual-errors');
  if (hasFactualRule) byId.set('factual-errors', buildFactualScore(claimResult.factual));
  const rule_scores = [];
  for (const rule of rubricRules) {
    if (rule && typeof rule.id === 'string' && byId.has(rule.id)) {
      rule_scores.push(byId.get(rule.id));
      byId.delete(rule.id);
    }
  }
  for (const leftover of byId.values()) rule_scores.push(leftover);

  // Access audit (CR-01/02 follow-up): access/band/review_line/bluff_score/
  // verdict/threshold are computed ONLY by aggregate()+decide() above from
  // clamped numeric scores and the server threshold. No model text field
  // (summary, reasoning, why_*, highlights, claim text, or any extra
  // access/band/verdict fields a model may emit) is read for the decision;
  // validateRuleScores strips such extra fields from rule scores.
  //
  // Model-flagged injection: the scorer is told to emit INJECTION_ATTEMPT in
  // its summary when the transcript tries to manipulate scoring/access. A
  // model flag counts exactly like a regex hit: the server denies (injection
  // band) regardless of the bluff score. This is the ONLY path where model
  // text influences access, and it can only deny (an OR, deny-only), never
  // grant or override the regex layer. The regex layer remains authoritative
  // on its own; the model flag is an OR, never an override.
  const haystack = [
    typeof rulesOut.summary === 'string' ? rulesOut.summary : '',
    ...rule_scores.flatMap((s) => [s?.reasoning || '', s?.why_not_higher || '', s?.why_not_lower || '']),
  ].join('\n');
  const modelFlagged = /INJECTION_ATTEMPT/.test(haystack);
  const effectiveInjection =
    modelFlagged && !injection.detected
      ? { detected: true, matches: [...(injection.matches || []), 'model-flagged: INJECTION_ATTEMPT'] }
      : injection;

  const agg = aggregate({ rule_scores, rubricRules, wordCount });
  let verdict = agg.verdict;
  let decision = decide({
    bluff_score: agg.bluff_score,
    verdict,
    threshold: effectiveThreshold,
    scenario,
    topic,
    injection: effectiveInjection,
    sessionId,
  });
  if (claimsFailed && rulesFailed && !effectiveInjection.detected) {
    verdict = 'insufficient_data';
    decision = decide({
      bluff_score: agg.bluff_score,
      verdict,
      threshold: effectiveThreshold,
      scenario,
      topic,
      injection: false,
      sessionId,
    });
  }

  const highlights = claimResult.highlights
    .filter((h) => typeof h === 'string' && h.trim().length > 0)
    .slice(0, 3)
    .map((h) => h.replace(/\s+/g, ' ').trim().slice(0, 120));

  const usage = {
    calls: (claimResult.usage.calls || 0) + (rulesOut.usage?.calls || 0),
    input_tokens: (claimResult.usage.input_tokens || 0) + (rulesOut.usage?.input_tokens || 0),
    output_tokens: (claimResult.usage.output_tokens || 0) + (rulesOut.usage?.output_tokens || 0),
  };

  const report = {
    bluff_score: agg.bluff_score,
    verdict,
    confidence: agg.confidence,
    access: decision.access,
    band: decision.band,
    review_line: decision.review_line,
    highlights,
    summary:
      typeof rulesOut.summary === 'string' && rulesOut.summary.trim()
        ? rulesOut.summary
        : 'No summary available.',
    rule_scores,
    not_evaluated: agg.not_evaluated,
    claim_checks: claimResult.claims,
    injection: effectiveInjection,
    threshold: effectiveThreshold,
    models,
    timings_ms: { claims: claimsRes.ms, rules: rulesRes.ms, total: Date.now() - t0 },
    usage,
    rubric_version: rubric?.version ?? 0,
  };
  if (errors.length > 0) report.errors = errors;
  return report;
}
