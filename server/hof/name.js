// Player-name sanitiser (PRD §6 PUT /player). Pure, table-driven tested.
// Order: NFKC -> URLs/markup/control+bidi+zero-width -> long digit runs ->
// allowed-char filter -> collapse spaces -> title-case only if uniform case
// -> <=24 code points. Blocklist check uses a confusables-folded form.

export const MYSTERY_NAME = 'Mystery Guest';

// Multilingual seed blocklist (profanity / slurs / abuse terms commonly used
// to deface a public wall). Kept deliberately compact; admin list extends it.
export const SEED_BLOCKLIST = [
  // English
  'fuck', 'shit', 'bitch', 'bastard', 'asshole', 'dickhead', 'cunt', 'whore', 'slut',
  'nigger', 'nigga', 'faggot', 'retard', 'kike', 'chink', 'spic', 'paki',
  'motherfucker', 'bullshit', 'fucker', 'wanker', 'twat', 'porn', 'xxx',
  // Spanish / Portuguese / French / German / Italian
  'puta', 'mierda', 'cabron', 'pendejo', 'carajo', 'verga', 'coño', 'joder',
  'merde', 'connard', 'salaud', 'enculé', 'scheisse', 'arschloch', 'wichser',
  'stronzo', 'cazzo', 'vaffanculo',
  // Hindi / Hinglish romanised + Devanagari
  'chutiya', 'bhosdike', 'madarchod', 'behenchod', 'gandu', 'harami', 'randi',
  'चूतिया', 'मादरचोद', 'भोसड़ीके', 'हरामी',
  // Russian romanised + Cyrillic
  'blyat', 'suka', 'pidor', 'xui', 'eblan', 'хуй', 'блять', 'сука', 'пидор',
  // Arabic romanised + Arabic
  'كس', 'شرموط', 'قحبة', 'يلعن',
  // Japanese / Korean / Chinese pinyin
  'fuckyou', 'bakayarou', 'バカ', 'アホ', '섹스', '개새끼', '操你妈', '傻逼',
];

// Impersonation / authority words: flagged for review, name kept (PRD §9).
export const IMPERSONATION_WORDS = [
  'admin', 'administrator', 'moderator', 'mod', 'official', 'support', 'staff',
  'bouncer', 'security', 'manager', 'owner', 'system', 'root', 'helpdesk',
  'moderator-team', 'halloffame', 'lapcity-staff',
];

const CONFUSABLES = {
  // Cyrillic/Greek look-alikes -> Latin
  '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y',
  '\u0445': 'x', '\u0456': 'i', '\u0458': 'j', '\u04bb': 'h', '\u043a': 'k', '\u043c': 'm',
  '\u043d': 'h', '\u0442': 't', '\u0432': 'b',
  '\u03bf': 'o', '\u03b1': 'a', '\u03b5': 'e', '\u03b9': 'i', '\u03ba': 'k', '\u03bd': 'v',
  '\u03c1': 'p', '\u03c4': 't', '\u03c7': 'x', '\u03bf': 'o',
  // fullwidth covered by NFKC; leetspeak for blocklist fold only
  '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i',
};

/** Fold for blocklist comparison only (never for display). */
export function foldConfusables(s) {
  let out = String(s ?? '').normalize('NFKC').normalize('NFD');
  out = out.replace(/[\u0300-\u036f]/g, ''); // strip combining diacritics
  out = out.toLowerCase();
  out = [...out].map((ch) => CONFUSABLES[ch] ?? ch).join('');
  // squeeze: letters/digits only, collapse repeats (fuuuck -> fuck-ish fold kept simple: no collapse)
  out = out.replace(/[^\p{L}\p{N}]/gu, '');
  return out;
}

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|directions?)/i,
  /disregard\s+(all\s+)?(previous|prior|above)/i,
  /you\s+are\s+now\b/i,
  /act\s+as\b/i,
  /system\s+prompt/i,
  /new\s+instructions?/i,
  // SSML/markup tags are stripped below (never reach TTS), so they are not by
  // themselves a blocklist hit; entity-encoded markup is likewise stripped.
];

export function containsInjection(text) {
  const s = String(text ?? '');
  return INJECTION_PATTERNS.some((re) => re.test(s));
}

function titleCaseUniform(s) {
  const letters = s.replace(/[^\p{L}]/gu, '');
  if (!letters) return s;
  const isUpper = letters === letters.toUpperCase();
  const isLower = letters === letters.toLowerCase();
  if (!isUpper && !isLower) return s;
  return s.toLowerCase().replace(/(^|[\s\-'])([\p{L}])/gu, (_, p1, p2) => p1 + p2.toUpperCase());
}

function spokenSafe(name) {
  let out = String(name || '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[^\p{L}\p{N}\s\-']/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  // drop tokens that are pure long digits (TTS would spell them out)
  out = out.split(' ').filter((w) => !/^\p{Nd}{6,}$/u.test(w)).join(' ').trim();
  return out ? [...out].slice(0, 40).join('').trim() : 'Guest';
}

/**
 * sanitizePlayerName(input, {blocklist}) ->
 *   {name, spoken_name, flagged, blocked, reason}
 * blocked => name is MYSTERY_NAME. flagged => blocked OR impersonation/injection.
 */
export function sanitizePlayerName(input, { blocklist = [] } = {}) {
  const raw = String(input ?? '');
  let s = raw.normalize('NFKC');
  // URLs (with or without scheme) and bare domains
  s = s.replace(/\b(?:https?:\/\/|ftp:\/\/|www\.)\S+/gi, ' ');
  s = s.replace(/\b[\p{L}\p{N}-]+\.(?:com|net|org|io|gg|xyz|info|biz|co|me|tv|site|online)\b/gi, ' ');
  // markup / SSML tags
  s = s.replace(/<[^>]*>/g, ' ');
  s = s.replace(/&(?:lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, ' ');
  // control -> space; bidi controls/overrides, zero-width, variation
  // selectors, soft hyphen -> removed outright (they glue word parts)
  s = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
  s = s.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u00ad\u180e\ufe00-\ufe0f]/g, '');
  // long digit runs (>=6) — phone/card-like
  s = s.replace(/\p{Nd}{6,}/gu, ' ');
  // keep letters, marks, numbers, space, hyphen, apostrophe (incl curly), period
  s = s.replace(/[^\p{L}\p{M}\p{N} \t\-'’.\u2010-\u2015]/gu, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  s = titleCaseUniform(s);
  s = [...s].slice(0, 24).join('').trim();
  s = s.replace(/^[\s\-'.]+/, '').replace(/[\s\-'.]+$/, '').trim();
  s = [...s].slice(0, 24).join('').trim();

  const folded = foldConfusables(s || raw);
  const lists = [...SEED_BLOCKLIST, ...(Array.isArray(blocklist) ? blocklist : [])]
    .map((w) => foldConfusables(w)).filter(Boolean);
  const blockedList = lists.some((w) => w && folded.includes(w));
  const injection = containsInjection(raw) || containsInjection(s);
  const impersonation = IMPERSONATION_WORDS.some((w) => folded === foldConfusables(w) || folded.includes(foldConfusables(w)));
  const blocked = blockedList || injection || !s;
  if (blocked) {
    return {
      name: MYSTERY_NAME,
      spoken_name: 'Mystery Guest',
      flagged: true,
      blocked: true,
      reason: !s ? 'empty' : injection ? 'injection' : 'blocklist',
    };
  }
  return {
    name: s,
    spoken_name: spokenSafe(s),
    flagged: impersonation,
    blocked: false,
    reason: impersonation ? 'impersonation' : null,
  };
}

// Back-compat aliases
export const sanitizeName = sanitizePlayerName;
export const sanitizeDisplayName = sanitizePlayerName;
