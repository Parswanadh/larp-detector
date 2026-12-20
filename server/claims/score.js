// Factual scoring + highlights. Pure functions, deterministic.

export function clamp01(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0;
  return Math.min(1, Math.max(0, x));
}

const BAD = new Set(['contradicted', 'implausible']);
const SHRINKAGE_WEIGHT = 0.5; // pseudo-weight shrinking toward 0 for tiny samples

/**
 * factual.score = confidence-weighted share of >=0.6-confidence
 * contradicted|implausible among verifiable claims, shrunk for small samples.
 * unverifiable NEVER counts (excluded from numerator and denominator).
 * Zero claims -> score 0, confidence 0.2.
 */
export function computeFactual(claims = [], { note = '' } = {}) {
  const list = Array.isArray(claims) ? claims : [];
  if (list.length === 0) {
    return {
      score: 0,
      confidence: 0.2,
      reasoning: note || 'No checkable claims were found, so there is no factual evidence of bluffing.',
      why_not_higher: 'No verifiable contradicted or implausible claims were found; a higher score would need evidence.',
      why_not_lower: 'The score is already at the floor (0); it cannot go lower.',
      evidence: [],
    };
  }

  const verifiable = list.filter((c) => c.verdict !== 'unverifiable');
  const unverifiableCount = list.length - verifiable.length;
  const bad = verifiable.filter((c) => BAD.has(c.verdict) && clamp01(c.confidence) >= 0.6);
  const badAny = verifiable.filter((c) => BAD.has(c.verdict));

  if (verifiable.length === 0) {
    return {
      score: 0,
      confidence: 0.2,
      reasoning: `${list.length} claim(s) were extracted but none could be verified; unverifiable claims never count as bluffing.`,
      why_not_higher: 'A higher score would require verified contradicted or implausible claims, and none were established.',
      why_not_lower: 'The score is already 0; unverifiable claims are not penalised.',
      evidence: [],
    };
  }

  const numerator = bad.reduce((s, c) => s + clamp01(c.confidence), 0);
  const denominator = verifiable.reduce((s, c) => s + clamp01(c.confidence), 0);
  // Shrinkage: one weak claim cannot produce 1.0.
  const score = clamp01(denominator > 0 ? numerator / (denominator + SHRINKAGE_WEIGHT) : 0);
  const avgConf = denominator / verifiable.length;
  const confidence = clamp01((verifiable.length / (verifiable.length + 2)) * 0.4 + avgConf * 0.6);

  const reasoningParts = [];
  reasoningParts.push(
    `${bad.length} of ${verifiable.length} verifiable claim(s) were contradicted or implausible with confidence >= 0.6`
    + (unverifiableCount ? ` (${unverifiableCount} unverifiable claim(s) excluded — unverifiable never counts)` : '')
    + '.',
  );
  if (note) reasoningParts.push(note);
  if (verifiable.length <= 2) reasoningParts.push('Small sample, so the score is shrunk toward 0.');

  const whyNotHigher = badAny.length === 0
    ? 'No contradicted or implausible claims were established, so there is nothing to raise the score on '
      + '(low-confidence bad verdicts below 0.6 do not count).'
    : bad.length < badAny.length
      ? 'Some bad verdicts were below the 0.6 confidence threshold and were not counted; stronger verification would be needed to raise the score.'
      : 'Supported claims among the verifiable set and the small-sample shrinkage keep the score below the raw share.';

  const whyNotLower = bad.length === 0
    ? 'The score is already 0 and cannot go lower; low-confidence or unverifiable claims are not penalised.'
    : `${bad.length} claim(s) were contradicted/implausible at confidence >= 0.6, so a lower score would ignore verified evidence.`;

  const evidence = bad.slice(0, 5).map((c) => ({ quote: String(c.quote ?? c.claim ?? '').slice(0, 300) }))
    .filter((e) => e.quote);

  return {
    score,
    confidence,
    reasoning: reasoningParts.join(' '),
    why_not_higher: whyNotHigher,
    why_not_lower: whyNotLower,
    evidence,
  };
}

// --- Highlights -------------------------------------------------------------

export function sanitizeHighlightText(s) {
  return String(s ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/<[^>]*>/g, ' ')          // strip HTML tags
    .replace(/[<>\[\]{}*_`~#>]/g, ' ')  // strip markdown / angle-bracket chars
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateTo(s, max) {
  if (s.length <= max) return s;
  if (max <= 1) return '…';
  return s.slice(0, max - 1).trimEnd() + '…';
}

function fit(inner, prefix, suffix) {
  const budget = 120 - prefix.length - suffix.length;
  return prefix + truncateTo(inner, Math.max(0, budget)) + suffix;
}

/**
 * <=3 playful plain-text highlights (<=120 chars, no HTML/markdown),
 * derived deterministically from the top (bad, highest-confidence) claim checks.
 */
export function buildHighlights(claimChecks = []) {
  const bad = (Array.isArray(claimChecks) ? claimChecks : [])
    .filter((c) => BAD.has(c.verdict))
    .sort((a, b) => clamp01(b.confidence) - clamp01(a.confidence)
      || String(a.id ?? '').localeCompare(String(b.id ?? '')));
  const out = [];
  for (const c of bad.slice(0, 3)) {
    const quoteRaw = sanitizeHighlightText(c.quote || c.claim || '');
    if (!quoteRaw) continue;
    const absolutes = findQuoteAbsolutes(c);
    let text;
    if (c.verdict === 'contradicted' && sanitizeHighlightText(c.correction)) {
      // Said "X"… experts say "Y" — split the 120-char budget between X and Y.
      const correctionRaw = sanitizeHighlightText(c.correction);
      const prefix = 'Said "';
      const middle = '"… experts say "';
      const suffix = '"';
      const avail = 120 - prefix.length - middle.length - suffix.length;
      const qBudget = Math.min(quoteRaw.length, Math.max(10, Math.floor(avail * 0.55)));
      const cBudget = Math.max(0, avail - qBudget);
      text = prefix + truncateTo(quoteRaw, qBudget) + middle + truncateTo(correctionRaw, cBudget) + suffix;
    } else if (absolutes.length > 0 || /100\s*%|hundred percent|perfect|flawless|never|always|zero|guaranteed/i.test(quoteRaw)) {
      text = fit(quoteRaw, 'Claimed "', '" — bold!');
    } else if (c.verdict === 'implausible') {
      text = fit(quoteRaw, 'Claimed "', '" — that sounds fishy');
    } else {
      text = fit(quoteRaw, 'Claimed "', '" — experts disagree');
    }
    text = truncateTo(sanitizeHighlightText(text).replace(/\s+/g, ' '), 120);
    // sanitizeHighlightText strips nothing of the quotes we added, but re-check length after cleaning:
    text = text.slice(0, 120);
    if (text && !out.includes(text)) out.push(text);
  }
  return out.slice(0, 3);
}

// Local absolute check without a circular import burden (score.js stays pure/standalone):
function findQuoteAbsolutes(c) {
  const hay = `${c.quote ?? ''} ${c.claim ?? ''}`;
  return /\b100\s*%|\bhundred\s+percent\b|\bzero\s+(?:bugs?|errors?|latency|downtime)\b|\bnever\s+(?:fails?|breaks?|crashes?|wrong)\b|\balways\s+(?:works?|correct|right)\b|\bperfect(?:ly)?\s+(?:accuracy|score|reliab\w*)\b|\bno\s+errors?\b|\bflawless\b|\bguaranteed\b/i.test(hay)
    ? [hay] : [];
}
