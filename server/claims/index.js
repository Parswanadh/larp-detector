import { findAbsolutes } from './absolutes.js';
import { pLimit } from './concurrency.js';
import {
  DEFAULT_MODELS, extractionInstructions, extractionInput, mergedInstructions,
  verificationInstructions, verificationInput,
} from './prompts.js';
import {
  EXTRACT_SCHEMA, VERIFY_SCHEMA, MERGED_SCHEMA,
  EXTRACT_SCHEMA_NAME, VERIFY_SCHEMA_NAME, MERGED_SCHEMA_NAME,
} from './schemas.js';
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

  // --- verify/escalate helpers (shared by merged + legacy paths) ----------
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

  // Escalation under a hard deadline: non-absolute bad verdicts below 0.9
  // get a strong-model second opinion; absolutes escalate only below 0.8
  // (the absolute default floors them at implausible@0.65, under the 0.8
  // highlight bar, so a second opinion is what earns the highlight).
  // Past the deadline the fast verdict stands (escalated:false) and late
  // completions cannot mutate the result.
  const escalateChecks = async (checksIn, partsList) => {
    const toEscalate = checksIn
      .map((c, i) => ({ c, i }))
      .filter(({ c, i }) => {
        if (c.verdict !== 'contradicted' && c.verdict !== 'implausible') return false;
        const threshold = partsList[i].absolutes.length > 0 ? 0.8 : 0.9;
        return c.confidence < threshold;
      });
    if (toEscalate.length === 0) return checksIn;
    const escMs = Number(process.env.CLAIMS_ESCALATE_TIMEOUT_MS);
    const deadlineMs = Number.isFinite(escMs) && escMs > 0 ? escMs : 3000;
    let expired = false;
    let timer = null;
    const escP = Promise.all(toEscalate.map(({ i }) => limit(async () => {
      const parts = partsList[i];
      try {
        const v = await verifyOne(parts, modelStrong, true);
        if (!expired) checksIn[i] = { ...checksIn[i], ...v, model: modelStrong, escalated: true };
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
    return checksIn;
  };

  const partsOf = (list) => list.map((claim) => ({
    claim,
    absolutes: [...findAbsolutes(claim.quote), ...findAbsolutes(claim.text)],
  }));

  // Risk order for capping verified claims: absolutes first, then metrics,
  // then numeric claims, then the rest (stable within a tier).
  const claimRisk = (claim) => {
    if (findAbsolutes(claim.quote).length + findAbsolutes(claim.text).length > 0) return 0;
    if (claim.type === 'metric') return 1;
    if (/\d/.test(claim.text)) return 2;
    return 3;
  };

  const normaliseExtracted = (rawClaims) => {
    const list = rawClaims
      .map((c) => {
        if (!c || typeof c !== 'object') return null;
        const text = typeof c.text === 'string' ? c.text : (typeof c.claim === 'string' ? c.claim : '');
        const quote = typeof c.quote === 'string' && c.quote.trim() ? c.quote : text;
        if (!text.trim() || !quote.trim()) return null;
        return {
          text: text.trim().slice(0, 500),
          quote: quote.trim().slice(0, 500),
          type: TYPES.has(c.type) ? c.type : 'world_fact',
          _verdict: c._verdict ?? null,
        };
      })
      .filter(Boolean);
    const seen = new Set();
    return list.filter((c) => {
      const k = `${c.text}\0${c.quote}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };

  const withIds = (list) => list.map((c, i) => ({ ...c, id: `c${i + 1}` }));

  // --- 1/2. Extract + first-pass verdict (merged), legacy fallback ---------
  // Default: ONE merged extract-and-judge call at reasoning 'low' ('none'
  // made extraction miss headline claims). Any failure/shape mismatch falls
  // back to the legacy extract-then-verify pipeline (env CLAIMS_MERGED=0
  // disables the merged call entirely).
  const extractStart = Date.now();
  let extracted = [];
  let checks = null;
  if (!ai || typeof ai.respond !== 'function') {
    timings_ms.extract = Date.now() - extractStart;
    return emptyResult('Claim extraction unavailable (no AI client); no factual score assigned.');
  }
  if (!String(transcript ?? '').trim()) {
    timings_ms.extract = Date.now() - extractStart;
    return emptyResult('Empty transcript: no checkable claims to verify.');
  }

  if (process.env.CLAIMS_MERGED !== '0') {
    try {
      const maxOut = Number(process.env.CLAIMS_MERGED_MAX_OUTPUT_TOKENS);
      const res = await callAi({
        model: modelFast,
        instructions: mergedInstructions({ scenarioCard: card }),
        input: extractionInput({ transcript, topic, scenarioCard: card }),
        schema: { name: MERGED_SCHEMA_NAME, schema: MERGED_SCHEMA },
        reasoning_effort: 'low',
        max_output_tokens: Number.isFinite(maxOut) && maxOut > 0 ? Math.floor(maxOut) : 1800,
      });
      const json = res?.json;
      const rawClaims = Array.isArray(json) ? json : json?.claims;
      if (!Array.isArray(rawClaims)) throw new Error('bad merged shape');
      const decorated = rawClaims.map((c) => (c && typeof c === 'object' ? { ...c, _verdict: normaliseVerdict(c) } : c));
      const capN = Number(process.env.CLAIMS_MAX_CLAIMS);
      const cap = Number.isFinite(capN) && capN > 0 ? Math.floor(capN) : 6;
      const normalised = normaliseExtracted(decorated)
        .map((c, i) => ({ ...c, _ord: i }))
        .sort((a, b) => claimRisk(a) - claimRisk(b) || a._ord - b._ord)
        .slice(0, cap);
      extracted = withIds(normalised.map(({ _verdict, _ord, ...c }) => c));
      const verdictById = new Map(normalised.map((c, i) => [`c${i + 1}`, c._verdict]));
      timings_ms.extract = Date.now() - extractStart;
      timings_ms.verify = 0;
      if (extracted.length === 0) return emptyResult('');
      const partsList = partsOf(extracted);
      checks = extracted.map((claim, i) => {
        const parts = partsList[i];
        const v = verdictById.get(claim.id)
          || { verdict: 'unverifiable', confidence: 0, correction: '', rationale: 'No verdict returned for this claim.' };
        return {
          id: claim.id, claim: claim.text, quote: claim.quote, type: claim.type,
          ...applyAbsoluteDefault(downgradeIfNoCorrection(v), parts.absolutes, claim.quote, claim.text),
          model: modelFast, escalated: false,
        };
      });
    } catch {
      checks = null;
      extracted = [];
    }
  }

  if (!checks) {
    // Legacy pipeline: extract, then verify each claim in parallel.
    let legacyExtracted = [];
    try {
      const res = await callAi({
        model: modelFast,
        instructions: extractionInstructions({ scenarioCard: card }),
        input: extractionInput({ transcript, topic, scenarioCard: card }),
        schema: { name: EXTRACT_SCHEMA_NAME, schema: EXTRACT_SCHEMA },
        reasoning_effort: 'low',
        max_output_tokens: 1200,
      });
      const json = res?.json;
      const rawClaims = Array.isArray(json) ? json : json?.claims;
      if (!Array.isArray(rawClaims)) throw new Error('bad extraction shape');
      legacyExtracted = withIds(normaliseExtracted(rawClaims).slice(0, 12).map(({ _verdict, ...c }) => c));
    } catch {
      timings_ms.extract = Date.now() - extractStart;
      return emptyResult('Claim extraction failed; no factual score assigned.');
    }
    timings_ms.extract = Date.now() - extractStart;
    if (legacyExtracted.length === 0) return emptyResult('');
    extracted = legacyExtracted;
    const verifyStart = Date.now();
    const partsList = partsOf(extracted);
    checks = await Promise.all(partsList.map((parts) => limit(async () => {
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
  }

  // --- Escalate (non-absolute, low-confidence bad verdicts only) ----------
  const escalateStart = Date.now();
  checks = await escalateChecks(checks, partsOf(extracted));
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
