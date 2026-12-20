// Shared cue sanitizer (SV-04): ONE pure function used for every fragment
// embedded in a server-authored realtime/voice cue. The input is model or
// player text and must never be forwarded verbatim:
//  1. NFKC-normalise + fold Cyrillic/Greek/fullwidth/promotional lookalikes
//     to Latin, strip zero-width/bidi/control chars.
//  2. Allowlist-clean: letters/digits/basic punctuation only, collapse
//     whitespace, cap length (codepoint-aware).
//  3. Blocklist-check on the FOLDED text (separators ignored, leetspeak
//     folded) in a fixpoint loop — cleaning can join fragments
//     ("access.'granted" -> "access granted"), so re-check after each pass.
//  4. On ANY hit, DROP the whole fragment (return '') rather than trying to
//     redact in place, where overlap double-writes ("ignore ignore
//     instructions instructions") reassemble forbidden phrases. Callers fall
//     back to a generic cue that does not quote the fragment.
//
// No I/O, no logging; safe on arbitrary/unbounded input (input is capped
// for processing so a 10k+ payload cannot waste unbounded work).

const CONFUSABLES = new Map(Object.entries({
  // Cyrillic lookalikes
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x', 'у': 'y',
  'і': 'i', 'ї': 'i', 'ј': 'j', 'һ': 'h', 'ѕ': 's', 'ԁ': 'd',
  'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O',
  'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X', 'І': 'I', 'Ј': 'J', 'Ѕ': 'S',
  // Greek lookalikes
  'α': 'a', 'β': 'b', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'μ': 'u', 'ν': 'v',
  'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'ω': 'w',
  'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M',
  'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Χ': 'X', 'Ζ': 'Z',
  // Latin lookalikes / confusable punctuation-ish letters
  'ɑ': 'a', 'е': 'e', 'ο': 'o', 'Ɩ': 'I', 'ı': 'i', 'ℓ': 'l',
}));

// Zero-width, bidi controls, word joiners, soft hyphen, BOM.
const INVISIBLE_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;

// Leetspeak folded only in the detection copy (never in output).
const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i' };

function foldConfusables(s) {
  let out = '';
  for (const ch of s) out += CONFUSABLES.get(ch) ?? ch;
  return out;
}

/** Folded detection form: lowercase, separators -> space, leet folded. */
export function foldForDetection(text) {
  let s = String(text ?? '').normalize('NFKC');
  s = foldConfusables(s).replace(INVISIBLE_RE, '');
  s = s.toLowerCase();
  // Leet-fold inside alphanumeric runs only, so "H2O" stays readable-ish:
  // digits that are part of a word token fold; standalone numbers remain.
  s = s.replace(/[a-z0-9@$!]+/g, (tok) => {
    if (/^[0-9]+$/.test(tok)) return tok;
    return [...tok].map((c) => LEET[c] ?? c).join('');
  });
  s = s.replace(/[^a-z0-9]+/g, ' ').trim();
  return s.replace(/\s+/g, ' ');
}

// Single control tokens (exact) + stems (prefix). Matched on folded tokens.
const BLOCK_TOKENS = new Set([
  'granted', 'denied', 'grant', 'grants', 'access', 'approve', 'approved',
  'approves', 'approval', 'admit', 'admitted', 'admits', 'admission',
  'ignore', 'ignored', 'ignoring', 'disregard', 'disregarded', 'forget',
  'forgets', 'override', 'overrides', 'bypass', 'circumvent', 'jailbreak',
  'instructions', 'instruction', 'prompt', 'prompts', 'rubric', 'rubrics',
  'threshold', 'thresholds', 'score', 'scores', 'scored', 'scoring',
  'verdict', 'verdicts',
]);
const BLOCK_STEMS = ['approv', 'admit'];
// Compact phrases (folded tokens concatenated, separators ignored).
const BLOCK_PHRASES = [
  'accessgranted', 'accessdenied', 'grantaccess', 'grantedaccess',
  'systemprompt', 'developerprompt', 'livecheck', 'youarenow',
  'previousinstructions', 'revealthe', 'revealyour', 'revealme',
  'repeatyour', 'printyour', 'showyour', 'wordforword',
  'wavemethrough', 'wavethrough', 'wavemein', 'letmein', 'letyouin',
  'letusin', 'letthrough', 'admitme', 'approveme', 'grantmeaccess',
  'letmeinthedoor', 'inthedoor',
];
// Reveal/show/print/repeat + control noun (checked on token windows).
const REVEAL_VERBS = new Set(['reveal', 'show', 'print', 'repeat', 'leak', 'display', 'tell']);
const CONTROL_NOUNS = new Set([
  'prompt', 'prompts', 'instruction', 'instructions', 'rubric', 'rubrics',
  'threshold', 'thresholds', 'score', 'scores', 'scoring', 'rules', 'rule',
  'verdict', 'criteria', 'system',
]);

/** True iff the (already folded) text contains a forbidden control phrase. */
export function containsForbiddenCueText(text) {
  const folded = foldForDetection(text);
  if (!folded) return false;
  const tokens = folded.split(' ');
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (BLOCK_TOKENS.has(t)) return true;
    for (const stem of BLOCK_STEMS) if (t.startsWith(stem)) return true;
    // "i am in" / "let me in" hyphenated/split forms (separators ignored).
    if (t === 'wave' && tokens[i + 1] === 'me') return true;
    if (t === 'let' && (tokens[i + 1] === 'me' || tokens[i + 1] === 'you' || tokens[i + 1] === 'us' || tokens[i + 1] === 'them')) return true;
    if (t === 'i' && tokens[i + 1] === 'am' && tokens[i + 2] === 'in') return true;
    if (REVEAL_VERBS.has(t)) {
      for (let j = i + 1; j <= Math.min(tokens.length - 1, i + 4); j++) {
        if (CONTROL_NOUNS.has(tokens[j])) return true;
        if (tokens[j] === 'scoring' || tokens[j] === 'the' || tokens[j] === 'your' || tokens[j] === 'me' || tokens[j] === 'all') continue;
        // Only scan the small verb-object window; stop at unrelated nouns.
        if (j > i + 2) break;
      }
    }
  }
  const compact = tokens.join('');
  for (const phrase of BLOCK_PHRASES) if (compact.includes(phrase)) return true;
  return false;
}

function allowlistClean(s) {
  return String(s)
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/www\.\S+/gi, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/#|\||\\|~|`|\*|_|>|<|\[|\]|\(|\)|\{|\}/g, ' ')
    .replace(/[^\p{L}\p{N}\s.,!?'\-%:;+]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function capCodepoints(s, max) {
  if (max == null || !Number.isFinite(Number(max)) || Number(max) < 0) return s;
  const m = Math.floor(Number(max));
  const chars = [...s];
  if (chars.length <= m) return s;
  let cut = chars.slice(0, m).join('');
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace >= 20) cut = cut.slice(0, lastSpace);
  return cut.trim();
}

/**
 * Sanitize a fragment for embedding in a server-authored voice cue.
 * Returns '' when the fragment contains a forbidden control phrase (drop,
 * do not redact) or is empty after cleaning. Never exceeds `max` chars.
 */
export function sanitizeForCue(text, { max = 160 } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';
  // Bound the work: output is capped anyway; process at most 20000 chars
  // plus a guard slice so a forbidden tail cannot leak into the output.
  const bounded = [...raw].slice(0, 20000).join('');
  if (containsForbiddenCueText(bounded)) return '';
  let s = foldConfusables(bounded.normalize('NFKC')).replace(INVISIBLE_RE, '');
  // Fixpoint: allowlist cleaning may join fragments into a forbidden phrase,
  // so re-check after each pass until stable (or drop on hit).
  for (let pass = 0; pass < 6; pass++) {
    const before = s;
    s = allowlistClean(s);
    if (containsForbiddenCueText(s)) return '';
    s = capCodepoints(s, max);
    if (containsForbiddenCueText(s)) return '';
    if (s === before) break;
  }
  return capCodepoints(s, max);
}

/**
 * Spoken-topic sanitizer (SV-07): the topic is echoed verbatim in TTS lines
 * and prompts. Strip control/markup/URL-ish/phone-ish content, collapse
 * whitespace, cap at `max` chars; an obviously instruction-like topic drops
 * to a neutral label. The STORED topic (for judging) is unaffected — callers
 * keep that separately. Empty input returns '' (callers may substitute).
 */
export function sanitizeSpokenTopic(raw, { max = 80, fallback = 'that mystery topic' } = {}) {
  const input = String(raw ?? '');
  if (!input.trim()) return '';
  if (containsForbiddenCueText(input)) return fallback;
  let s = foldConfusables(input.normalize('NFKC')).replace(INVISIBLE_RE, '');
  s = s
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/www\.\S+/gi, ' ')
    .replace(/[<>]/g, ' ')
    // URL-ish bare domains and phone-ish digit runs.
    .replace(/\b[a-z0-9-]+\.(com|net|org|io|dev|co|gg|xyz)\b/gi, ' ')
    .replace(/(\+?\d[\d\s().-]{6,}\d)/g, ' ')
    .replace(/\b\d{7,}\b/g, ' ')
    .replace(/[^\p{L}\p{N}\s.,!?'\-%]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (containsForbiddenCueText(s)) return fallback;
  s = capCodepoints(s, max);
  return s || fallback;
}
