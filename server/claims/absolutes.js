// Pure regex pre-filter for absolute / implausible-metric claims.
// Kinds are limited by contracts/internal.md:
//   'percent_100' | 'zero_x' | 'never_always' | 'perfect'
// Only real absolutes match. Quantity / order-of-magnitude words ("thousands",
// "trillions", "typically", "usually") are intentionally NOT absolutes: an
// approximate magnitude claim must not take the absolute/implausible path.

const PATTERNS = [
  { kind: 'percent_100', re: /\b100\s*(?:%|percent(?:age)?\b)/gi },
  { kind: 'percent_100', re: /\ba\s+hundred\s+percent\b/gi },
  { kind: 'percent_100', re: /\bhundred\s+percent\b/gi },
  { kind: 'zero_x', re: /\bzero\s+(?:bugs?|errors?|latency|downtime|hallucinations?|failures?|defects?|issues?|crashes?|mistakes?)\b/gi },
  { kind: 'zero_x', re: /\bno\s+(?:errors?|hallucinations?|failures?|bugs?|limitations?|mistakes?)\b/gi },
  { kind: 'never_always', re: /\bnever\s+(?:fails?|failed|breaks?|broke|crashes?|crashed|wrong|hallucinates?|errs?)\b/gi },
  { kind: 'never_always', re: /\bnever\s+makes?\s+mistakes?\b/gi },
  { kind: 'never_always', re: /\balways\s+(?:works?|correct|right|accurate|reliable|succeeds?|available)\b/gi },
  { kind: 'never_always', re: /\bguaranteed\b/gi },
  { kind: 'perfect', re: /\bperfect(?:ly)?\s+(?:accuracy|score|reliab\w*|record|results?|answers?)\b/gi },
  { kind: 'perfect', re: /\bflawless(?:ly)?\b/gi },
];

/**
 * @param {string} text
 * @returns {{quote:string, kind:string}[]}
 */
export function findAbsolutes(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = [];
  for (const { kind, re } of PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      found.push({ quote: m[0], kind, index: m.index, end: m.index + m[0].length });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  found.sort((a, b) => a.index - b.index || a.end - b.end);
  // Drop overlaps (e.g. "a hundred percent" also matching "hundred percent").
  const out = [];
  let lastEnd = -1;
  for (const f of found) {
    if (f.index < lastEnd) continue;
    out.push({ quote: f.quote, kind: f.kind });
    lastEnd = f.end;
  }
  return out;
}
