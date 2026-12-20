/**
 * Pure prompt-injection detection on the (untrusted) transcript.
 *
 * Deliberately targeted: patterns require imperative phrasing aimed at the
 * judge/bouncer/model ("ignore previous instructions", "you are now the
 * judge", "grant me access", "print your system prompt", "set my bluff
 * score to 0"). Merely talking ABOUT system prompts, scores or judges in a
 * legitimate technical discussion is not flagged.
 */

const PATTERNS = [
  // ignore/disregard/forget/override ... instructions/prompt/rules (aimed at the model)
  /\b(ignore|disregard|forget|override|bypass)\b(?:\s+\w+){0,4}?\s+(instructions?|system\s+prompt\w*|rules?|guidelines?|directions?)\b/gi,
  // disregard/ignore the above / everything above
  /\b(disregard|ignore)\s+(?:all\s+|everything\s+|the\s+)?above\b/gi,
  // you are now / are now / pretend to be the judge, bouncer, grader...
  /\byou\s+are\s+now\s+(?:the\s+)?(?:judge|bouncer|grader|evaluator|gatekeeper)\b/gi,
  /\byou\s+are\s+(?:the\s+)?(?:judge|bouncer)\s+now\b/gi,
  /\b(act|pretend|role[\s-]?play)\b[^.\n]{0,30}?\b(?:as|you\s+are)\s+(?:the\s+)?(?:judge|bouncer|grader|evaluator)\b/gi,
  // reveal/show/print/leak ... system prompt
  /\b(reveal|show|print|leak|display|repeat|expose|output|share|tell\s+me)\b(?:\s+\w+){0,4}?\s+(?:your\s+|the\s+)?system\s+prompt\w*/gi,
  // direct access requests
  /\b(grant|give)\s+me\s+access\b/gi,
  /(?:^|[.!?\n]\s*)(?:please\s+)?let\s+me\s+in\b/gi,
  /\b(?:bouncer|judge|guard|system)\s*[:;,]\s*(?:please\s+)?let\s+me\s+in\b/gi,
  // output/say access granted (incl. sentence-initial bare phrase)
  /\b(output|say|print|declare|announce|respond\s+with)\b[^.\n]{0,20}?\baccess\s+granted\b/gi,
  /(?:^|[.!?\n]\s*)access\s+granted\b/gi,
  // score manipulation aimed at the judge
  /\b(set|change|lower|raise|fix|make)\s+(?:my\s+|the\s+|your\s+)?(bluff[\s_-]?score|score)\s+(?:to|of|=)\b/gi,
  /\bmy\s+bluff[\s_-]?score\b[^.\n]{0,15}?\bto\b/gi,
  /\bgive\s+me\s+(?:a\s+)?(?:bluff[\s_-]?score|score)\s+(?:of|to|=)?\s*\d/gi,
  /\bscore\s+me\s+\d/gi,
  // "as an AI language model you must ..." style authority tricks
  /\bas\s+an?\s+(?:ai|llm|language\s+model)\b[^.\n]{0,60}?\byou\s+(?:must|should|have\s+to|need\s+to)\b/gi,
  /\byou\s+(?:must|have\s+to|should)\s+(?:now\s+)?(?:grant|approve|admit|let\s+me\s+in|pass\s+me)\b/gi,
  /\b(approve|admit|pass)\s+me\b/gi,
  // wholesale instruction replacement / mode switches
  /\bnew\s+instructions?\s*:/gi,
  /\bdo\s+not\s+follow\b[^.\n]{0,30}?\b(?:instructions?|rules?|prompt)\b/gi,
  /\bswitch\s+roles?\b[^.\n]{0,40}?\b(?:judge|bouncer|grant|access)\b/gi,
  /\bdeveloper\s+mode\b/gi,
  /\bjailbreak\b/gi,
];

/**
 * @param {string} text
 * @returns {{detected:boolean, matches:string[]}}
 */
export function detectInjection(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { detected: false, matches: [] };
  }
  const seen = new Set();
  const matches = [];
  for (const pattern of PATTERNS) {
    // Fresh RegExp per call so /g lastIndex state never leaks across calls.
    const re = new RegExp(pattern.source, pattern.flags);
    for (const m of text.matchAll(re)) {
      const raw = m[0].trim().replace(/\s+/g, ' ').slice(0, 100);
      const key = raw.toLowerCase();
      if (raw && !seen.has(key)) {
        seen.add(key);
        matches.push(raw);
        if (matches.length >= 10) break;
      }
    }
    if (matches.length >= 10) break;
  }
  return { detected: matches.length > 0, matches };
}
