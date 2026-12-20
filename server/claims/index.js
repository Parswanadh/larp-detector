import { findAbsolutes } from './absolutes.js';
import { pLimit } from './concurrency.js';
import {
  DEFAULT_MODELS, extractionInstructions, extractionInput,
  verificationInstructions, verificationInput,
} from './prompts.js';
import { EXTRACT_SCHEMA, VERIFY_SCHEMA, EXTRACT_SCHEMA_NAME, VERIFY_SCHEMA_NAME } from './schemas.js';
import { clamp01, computeFactual, buildHighlights } from './score.js';

export { findAbsolutes } from './absolutes.js';
export { pLimit, mapWithConcurrency } from './concurrency.js';
export { DEFAULT_MODELS } from './prompts.js';
export { computeFactual, buildHighlights, highlightRank, HIGHLIGHT_MIN_CONFIDENCE } from './score.js';

const VERDICTS = new Set(['supported', 'contradicted', 'implausible', 'unverifiable']);
const TYPES = new Set(['world_fact', 'metric', 'scenario_fact']);
const PERCENT_ABSOLUTE = /\b100\s*(?:%|percent\b)|\bhundred\s+percent\b|\bperfect(?:ly)?\s+(?:accuracy|score|reliab\w*)\b/i;

function absoluteRationaleNote(absolutes, quote, text) {
  const hay = `${quote} ${text}`;
  if (PERCENT_ABSOLUTE.test(hay)) {
    return 'Absolute metric claim: accuracy/perfection depends on the task or benchmark, '
      + 'no open-ended LLM task reaches 100%, and the benchmark should be asked about.';
  }
  const sample = absolutes[0]?.quote;
  return `Absolute claim${sample ? ` ("${sample}")` : ''}: absolutes like this rarely hold without exception and need qualification.`;
}

function appendNote(rationale, note) {
  const r = String(rationale ?? '').trim();
  if (!r) return note;
  if (r.toLowerCase().includes(note.slice(0, 40).toLowerCase())) return r;
  return `${r} ${note}`;
}

/** Apply the absolute-metric default: implausible unless supported with confidence >= 0.8. */
function applyAbsoluteDefault(result, absolutes, quote, text) {
  if (!absolutes.length) return result;
  if (result.verdict === 'supported' && result.confidence >= 0.8) return result;
  if (result.verdict === 'contradicted') {
    return { ...result, rationale: appendNote(result.rationale, absoluteRationaleNote(absolutes, quote, text)) };
  }
  // supported (<0.8) or unverifiable absolute -> implausible (floor confidence so it can count / escalate)
  return {
    ...result,
    verdict: 'implausible',
    confidence: Math.max(result.confidence, 0.65),
    rationale: appendNote(result.rationale, absoluteRationaleNote(absolutes, quote, text)),
  };
}

function truncateWords(s, maxWords) {
  const words = String(s ?? '').trim().split(/\s+/).filter(Boolean);
  return words.length > maxWords ? words.slice(0, maxWords).join(' ') : words.join(' ');
}

function normaliseVerdict(json) {
  if (!json || typeof json !== 'object' || !VERDICTS.has(json.verdict)) return null;
  return {
    verdict: json.verdict,
    confidence: clamp01(json.confidence),
    correction: truncateWords(typeof json.correction === 'string' ? json.correction : '', 12),
    rationale: truncateWords(typeof json.rationale === 'string' ? json.rationale : '', 15),
  };
}

/**
 * Precision guard (cheap): a contradicted/implausible verdict without an
 * explicit correction is a guess — downgrade it to unverifiable (which never
 * counts and never highlights). Absolute claims are exempt in effect:
 * applyAbsoluteDefault runs afterwards and re-promotes real absolutes.
 */
function downgradeIfNoCorrection(v) {
  if ((v.verdict === 'contradicted' || v.verdict === 'implausible') && !String(v.correction ?? '').trim()) {
    return {
      ...v,
      verdict: 'unverifiable',
      rationale: appendNote(v.rationale, 'No correction provided, so this cannot be counted against the claim.'),
    };
  }
  return v;
}

/**
 * verifyClaims per contracts/internal.md.
 * Never throws for AI errors: extraction failure -> empty result (confidence 0.2);
 * a single verification failure degrades that claim to unverifiable (confidence 0).
 *
 * @param {{ai:object, transcript:string, topic?:string, scenarioCard?:object|string|null,
 *          concurrency?:number, models?:{fast?:string, strong?:string}}} opts
 */
export async function verifyClaims({
  ai, transcript, topic = '', scenarioCard = null, concurrency = 12, models,
  characterCard = null, scenario_card = null, scenario = null, // tolerated aliases
} = {}) {
  const card = scenarioCard ?? characterCard ?? scenario_card ?? scenario?.character_card ?? scenario ?? null;
  const modelFast = models?.fast || DEFAULT_MODELS.fast;
  const modelStrong = models?.strong || DEFAULT_MODELS.strong;
  const limit = pLimit(concurrency);

  const usage = { calls: 0, input_tokens: 0, output_tokens: 0 };
  const timings_ms = { extract: 0, verify: 0, escalate: 0 };

  const callAi = async (args) => {
    usage.calls++;
    const res = await ai.respond(args);
    const u = res?.usage ?? {};
    usage.input_tokens += Number(u.input_tokens) || 0;
    usage.output_tokens += Number(u.output_tokens) || 0;
    return res;
  };

  const emptyResult = (note) => ({
    claims: [],
    factual: computeFactual([], { note }),
    highlights: [],
    usage,
    timings_ms,
  });

  // --- 1. Extract ---------------------------------------------------------
  const extractStart = Date.now();
  let extracted = [];
  if (!ai || typeof ai.respond !== 'function') {
    timings_ms.extract = Date.now() - extractStart;
    return emptyResult('Claim extraction unavailable (no AI client); no factual score assigned.');
  }
  if (!String(transcript ?? '').trim()) {
    timings_ms.extract = Date.now() - extractStart;
    return emptyResult('Empty transcript: no checkable claims to verify.');
  }
  try {
    const res = await callAi({
      model: modelFast,
      instructions: extractionInstructions({ scenarioCard: card }),
      input: extractionInput({ transcript, topic, scenarioCard: card }),
      schema: { name: EXTRACT_SCHEMA_NAME, schema: EXTRACT_SCHEMA },
      // Keep 'low': 'none' made extraction miss headline claims (e.g. "100% accuracy").
      reasoning_effort: 'low',
      max_output_tokens: 1200,
    });
    const json = res?.json;
    const rawClaims = Array.isArray(json) ? json : json?.claims;
    if (!Array.isArray(rawClaims)) throw new Error('bad extraction shape');
    extracted = rawClaims
      .map((c) => {
        if (!c || typeof c !== 'object') return null;
        const text = typeof c.text === 'string' ? c.text : (typeof c.claim === 'string' ? c.claim : '');
        const quote = typeof c.quote === 'string' && c.quote.trim() ? c.quote : text;
        if (!text.trim() || !quote.trim()) return null;
        return {
          id: typeof c.id === 'string' && c.id.trim() ? c.id.trim().slice(0, 80) : null,
          text: text.trim().slice(0, 500),
          quote: quote.trim().slice(0, 500),
          type: TYPES.has(c.type) ? c.type : 'world_fact',
        };
      })
      .filter(Boolean)
      .slice(0, 12);
    // Dedupe identical text+quote, keeping first (deterministic order);
    // preserve a provider-supplied id, otherwise assign c1, c2, ...
    const seen = new Set();
    const usedIds = new Set();
    extracted = extracted.filter((c) => {
      const k = `${c.text}\0${c.quote}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).map((c, i) => {
      let { id } = c;
      if (!id || usedIds.has(id)) id = `c${i + 1}`;
      let n = i + 1;
      while (usedIds.has(id)) { id = `c${++n}`; }
      usedIds.add(id);
      return { ...c, id };
    });
  } catch {
    timings_ms.extract = Date.now() - extractStart;
    return emptyResult('Claim extraction failed; no factual score assigned.');
  }
  timings_ms.extract = Date.now() - extractStart;

  if (extracted.length === 0) return emptyResult('');

  // --- 2/3. Pre-filter + verify in parallel -------------------------------
  const verifyOne = async (parts, model, isEscalation) => {
    const res = await callAi({
      model,
      instructions: verificationInstructions({
        type: parts.claim.type, isAbsolute: parts.absolutes.length > 0, hasScenarioCard: card != null,
      }),
      input: verificationInput({ claim: parts.claim, topic, scenarioCard: card }),
      schema: { name: VERIFY_SCHEMA_NAME, schema: VERIFY_SCHEMA },
      reasoning_effort: 'low',
      max_output_tokens: 600,
    });
    const v = normaliseVerdict(res?.json);
    if (!v) throw new Error('bad verification shape');
    return applyAbsoluteDefault(downgradeIfNoCorrection(v), parts.absolutes, parts.claim.quote, parts.claim.text);
  };

  const verifyStart = Date.now();
  const partsList = extracted.map((claim) => ({
    claim,
    absolutes: [...findAbsolutes(claim.quote), ...findAbsolutes(claim.text)],
  }));

  let checks = await Promise.all(partsList.map((parts) => limit(async () => {
    const base = {
      id: parts.claim.id, claim: parts.claim.text, quote: parts.claim.quote,
      type: parts.claim.type, verdict: 'unverifiable', confidence: 0,
      correction: '', rationale: 'Verification failed for this claim.', model: modelFast, escalated: false,
    };
    try {
      const v = await verifyOne(parts, modelFast, false);
      return { ...base, ...v, model: modelFast };
    } catch {
      return base; // degrade this claim only; never fail the whole run
    }
  })));
  timings_ms.verify = Date.now() - verifyStart;

  // --- 4. Escalate low-confidence bad verdicts to the strong model --------
  const escalateStart = Date.now();
  // Escalation: non-absolute bad verdicts below 0.9 get a strong-model second
  // opinion (precision); absolutes keep the stricter 0.8 bar because the
  // absolute default already forces implausible unless clearly supported.
  const toEscalate = checks
    .map((c, i) => ({ c, i }))
    .filter(({ c, i }) => {
      if (c.verdict !== 'contradicted' && c.verdict !== 'implausible') return false;
      const threshold = partsList[i].absolutes.length > 0 ? 0.8 : 0.9;
      return c.confidence < threshold;
    });
  if (toEscalate.length > 0) {
    // Hard deadline: escalation is a precision second opinion, never worth
    // blocking the verdict. Past the deadline the fast verdict stands
    // (escalated:false) and late completions must not mutate the result.
    const escMs = Number(process.env.CLAIMS_ESCALATE_TIMEOUT_MS);
    const deadlineMs = Number.isFinite(escMs) && escMs > 0 ? escMs : 4000;
    let expired = false;
    let timer = null;
    const escP = Promise.all(toEscalate.map(({ i }) => limit(async () => {
      const parts = partsList[i];
      try {
        const v = await verifyOne(parts, modelStrong, true);
        if (!expired) checks[i] = { ...checks[i], ...v, model: modelStrong, escalated: true };
      } catch {
        // keep original verdict; escalated stays false
      }
    })));
    try {
      await Promise.race([
        escP,
        new Promise((resolve) => { timer = setTimeout(() => { expired = true; resolve(); }, deadlineMs); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  timings_ms.escalate = Date.now() - escalateStart;

  const factual = computeFactual(checks);
  return {
    claims: checks,
    factual,
    highlights: buildHighlights(checks),
    usage,
    timings_ms,
  };
}
