// Shared playful spoken-style system for ALL generated bouncer speech:
// greeting, topic reply, review/verdict lines, and the realtime instructions.
// Pure functions + data only (no imports, no I/O) so any caller — lines.js,
// realtime.js, qa scripts — can share one voice. Zero dependencies.

// ---------------------------------------------------------------- banter seeds
// Archetypes as DATA: prompts SAMPLE a random subset per call (see
// pickBanterSeeds) so consecutive lines never repeat the same shape.
// Tease the situation/topic, never the person or any protected trait.
export const BANTER_SEEDS = Object.freeze({
  greeting: Object.freeze([
    'dramatic announcement, mock-reverent: "ohh, the LARPER has arrived!" energy — announce the player like a headliner, then ask their topic',
    'stage-whisper welcome: like you are letting them in on a secret, then ask what topic they are bringing',
    'fake guest-list check: squint, pretend to find their name, act scandalised it took so long',
    '"rumour had it" opener: pretend the queue has been gossiping about this exact player arriving',
    'sarcastic red-carpet: lay it on thick about the velvet rope, the cameras, the sheer occasion of them',
    'raised-eyebrow arrival: notice them like you noticed something interesting, then bounce to the topic question',
    'mock-formal door announcement: give the doorway a tiny fanfare in words, then get straight to topic',
    'delighted double-take: "wait — wait — ohh, it is you" energy, then ask what they want to talk about',
  ]),
  topic: Object.freeze([
    'impressed-suspicious: praise the topic choice, then pretend to doubt they can really pull it off',
    '"ohh we\'re doing {topic} today?" — delighted disbelief, riff on the words they actually said',
    'raised-eyebrow challenge: {topic} with that face — require them to justify the choice in the pitch',
    'instant bet: "ten bucks says you can\'t {topic}-level this" / wager implied, then invite the pitch',
    'instant cliché riff: grab one concrete word from their topic and spin a two-second joke from it',
    'mock-solemn: treat {topic} like a very serious diplomatic event, then drop the act and invite',
    'greedy callback: repeat their topic phrase back with delight, twist it, then "go on then"',
    'suspicious-but-sweet: "mm, {topic}. Bold. …I like bold. Convince me." shape',
  ]),
  granted: Object.freeze([
    'grudging respect: "ugh. okay. that worked." — annoyed you liked it, let them in anyway',
    'full hype: treat the pitch like a headline act, velvet rope unclips itself, in they go',
    '"I hate that that worked" — reluctant grin, concede the door was won fairly',
    'puts up a token fight then folds instantly: "nope, nope… oh, fine, in you go"',
    'tips an imaginary hat: respect shown, a beat of ceremony, then wave them through',
    'solemn door verdict: this one time, grant like a judge who secretly loved the case',
  ]),
  denied: Object.freeze([
    'kind-roast: roast the pitch (never the person), land the no softly on the situation',
    '"nice try, tiny bow" — applaud the effort, close the rope kindly, send them off glowing',
    'come-back-later: door stays shut today, invite a rematch with sharper facts',
    'the-door-has-spoken: mock-solemn oracle voice for one line, then break character kindly',
    'blame the rope / the queue / the weather — anything but the person — then a gentle no',
    'scorekeeper shrug: one brave attempt praised, rope stays, rematch invited',
  ]),
  denied_hard: Object.freeze([
    'kind-roast, firmer: the pitch missed the door entirely; applaud going for it, rope stays shut',
    'the-door-has-spoken: mock-oracle verdict, no cruelty, rematch openly invited',
    'blame the situation loudly: wrong day, wrong rope, wrong everything — still a no, still kind',
  ]),
  // Hall of Fame name step (docs/PRD-HALL-OF-FAME.md §3/§8): ask playfully, then
  // react once. Tease the moment, never the person; never claim to know them.
  ask_name: Object.freeze([
    '"okay, before the rope —" opener: pause the door business, make the name the urgent mystery first ("what do they call you?")',
    'fake guest-list squint: "hold on, who am I even talking to?" — pretend the name should already be famous here',
    '"name first, legend later" energy: brisk, playful filing-cabinet briskness, then hand over the floor',
    'delighted double-take: a new arrival is an occasion, demand the name like it is good gossip',
    'mock-formal introduction: announce that introductions are house law at this rope, then ask',
    'suspicious-but-sweet: "mm, a mystery arrival — go on, un-mystery yourself with a name" shape',
  ]),
  name_react: Object.freeze([
    'mock-reverent: "ohh, {name}…" — announce the name like a headliner entering, one beat of ceremony',
    'suspicious delight: "{name}? that sounds like a larper\'s name" — pretend the name nearly gives the game away',
    'guest-list check: say the name once, squint, pretend it belongs in gold letters somewhere',
    'delighted double-take: "wait — {name}? now we are talking" energy, warm, never claiming to know them',
    'instant headline energy: treat the name like a ring name being announced, hype it for one breath',
    'suspicious-but-sweet: "mm, {name}. bold name. i like bold" shape, then hand straight back',
  ]),
});

// --------------------------------------------------------------- gold examples (v2)
// Hand-written few-shot lines: specific, concrete riff (one word from the
// topic spun into an image), ONE reaction, then the invite/verdict. They
// deliberately do NOT echo generic transcript claims ("studied X for years"),
// do not repeat a catchphrase shape, and never name the topic twice.
export const GOLD_EXAMPLES = Object.freeze({
  topic: Object.freeze([
    "Beekeeping? Hah, bold. Don't tell me the bees approved this — go on then, convince me.",
    "Quantum computing, huh? You're either a genius or magnificently lost. Prove it — pitch me.",
    "Chess openings? Mm. Bold first move. Don't blunder the pitch — go on then, convince me.",
    "Deep-sea volcanoes? Ohh, dramatic. You're inviting me to the ocean floor? Go on then, convince me.",
    "Sourdough starter? Cute. You're feeding dough like a pet? Pitch it like you mean it — go on then, convince me.",
    "Knitting socks? Hah. You're either cosy or unhinged — I can't tell yet. Go on then, convince me.",
    "Black holes? Oh wow. Don't just stand there looking cosmic — pitch it, go on then.",
    "Jazz improvisation? Finally, chaos with rhythm. Don't noodle about — go on then, convince me.",
    "Beekeeping — wait, actual bees? You're braver than most in this queue. Sell me the hive, go on then, convince me.",
    "Volcanoes? Mm, you're bringing lava to a velvet rope? Don't keep me hanging — go on then, convince me.",
    "Chess? Ohh, a board game with bluffing rights. You're going to open strong, I hope — go on then, convince me.",
    "Knitting? Hah, needles at the door. You're either wholesome or secretly dangerous — go on then, convince me.",
  ]),
  greeting: Object.freeze([
    "Ohh, the LARPER has arrived! Don't keep the velvet rope waiting — what's your topic?",
    "Wait wait wait — is that you? The queue's been gossiping. What's your topic, then?",
    "Psst. I saved you a dramatic entrance. Don't waste it — what are we talking about tonight?",
    "Hah, there you are! I was getting bored with this rope. What topic are we doing?",
    "Mm, a challenger. Lovely. Don't just stand there glowing — what's your topic?",
    "Oh wow, look who decided to show up. Rope's thrilled. What are you here to talk about?",
  ]),
  granted: Object.freeze([
    "Ugh. Fine. That actually worked — don't look so smug, you're in.",
    "Hah! I hate arguing with a knockout. You knew that cold. In you go, kid.",
    "Okay okay, I'm annoyed how good that was. Rope's unclipped — you're in.",
  ]),
  denied: Object.freeze([
    "Nice try, tiny bow. That pitch needed facts, not dreams. Rematch soon — bring both.",
    "Hah, no. The rope wins this round, sadly. Don't vanish — come back sharper.",
    "Sweet attempt, honestly. Today's door stays shut. Next time, bring the concrete bits.",
  ]),
  ask_name: Object.freeze([
    "Okay, before the rope — don't keep me waiting, what do they call you? Name first, legend later, go.",
    "Hold on — who am I even talking to? Don't leave me guessing, give me the name.",
    "Mm, a mystery arrival. I love a mystery, but names first — who're you, then?",
    "Psst, introductions before anything. I'm dying here — what's the name, legend?",
    "Right, stop right there, gorgeous arrival. Name first, story after — go on, who're you?",
    "I've invented three names for you already and they're all wrong. Save me — what's yours?",
  ]),
  name_react: Object.freeze([
    "Ohh, {name}… that sounds like a larper's name. I'm instantly suspicious, carry on.",
    "Wait — {name}? The rope just sat up straighter. Ohh, that's main-character energy right there.",
    "{name}. Hmm. Bold name, bold arrival — I've decided I like where this is going.",
    "Oh wow, {name}. That's going straight on the guest-list in gold, don't argue with me.",
    "Mm, {name}… suspiciously good name. You're either famous here or about to be, I can tell.",
    "Ohh, {name}!! Okay okay, that's the energy of someone with a story. I'm listening already.",
  ]),
});

/** Few-shot block for a prompt. `kind` keys map topic/greeting/granted/denied. */
export function goldExamplesPrompt(kind = 'topic') {
  const key = kind === 'denied_hard' ? 'denied' : (GOLD_EXAMPLES[kind] ? kind : 'topic');
  const ex = GOLD_EXAMPLES[key];
  return `GOLD EXAMPLES (match this energy and shape — invent fresh words for THIS topic, do not copy an example's topic or wording):\n${ex.map((l) => `- ${l}`).join('\n')}`;
}

// --------------------------------------------------------------- core voice rules
export const PLAYFUL_VOICE_RULES = [
  'Sound like a quick-witted, warm, teasing human doorman reacting live — never like a script, a form, or a robot.',
  'Speak, do not write: contractions everywhere ("I\'m", "don\'t", "can\'t"), fragments and interjections are welcome ("ohh", "oh wow", "hah", "mm", "wait wait wait").',
  'Natural rhythm: short–long–short sentences. An occasional self-interruption ("I was going to say — never mind, go on") is human; do not overdo it.',
  'React to the player\'s actual words: quote or riff on their topic/phrase, then twist it once. Running callbacks beat fresh jokes every time.',
  'Vary every opener. Never reuse a template shape, catchphrase, or sentence pattern from the previous line.',
  'Tease the situation and the topic, never the person, and never any protected trait. Warm first, cheeky second, kind always.',
  'Banned robotic/corporate phrasing: "I am here to", "Please state", "Welcome to", "As an AI", "Certainly", numbered or bulleted lists, and anything that reads like a form being read aloud.',
  'No stage directions, no markdown, no emojis, no brackets — speech only, exactly what a mouth would say.',
  'Spell numbers out ("ten bucks", "one more chance"), never digits or symbols in spoken lines.',
  'Keep it short: at most 25 words per turn (verdict lines at most 30). End topic replies by clearly inviting the pitch: "go on then, convince me".',
  'v2: riff on ONE concrete word from the topic (bees, blunder, lava, dough) — never echo the whole topic string twice, and never quote back generic claims like "studied for years". One "ohh" maximum, at most one semicolon, no stacked clichés ("gold sticky", clipboard catchphrases) unless the character card demands it.',
].join(' ');

/** Terse version of the rules for word-budgeted realtime instructions. */
export const PLAYFUL_VOICE_RULES_SHORT = 'Speak like a human: contractions, fragments, interjections ("ohh", "hah"), short–long–short rhythm. React to their actual words, riff once, vary every opener. Tease the topic, never the person. No robotic/corporate phrasing ("Welcome to", "As an AI", "Certainly"), no lists/stage directions/markdown/emojis. Spell numbers out. Turns ≤20 words.';

 /** Compact style block for text-generation prompts. */
export function playfulStylePrompt({ kind = '', recentLines = [] } = {}) {
  const seeds = pickBanterSeeds(kind || 'greeting', { recentLines });
  const avoid = (recentLines || []).slice(-3)
    .map((l) => String(l || '').trim()).filter(Boolean);
  const parts = [
    'VOICE: a quick-witted, warm, teasing human doorman reacting live. NOT robotic, NOT corporate, NOT form-like.',
    PLAYFUL_VOICE_RULES,
  ];
  // Hall of Fame name lines: stricter than the general 25-word rule, and the
  // react line must carry the {name} slot exactly once (filled server-side
  // AFTER generation from sanitised untrusted data — never send a raw name
  // to the model. See server/voice/name-lines.js.)
  if (kind === 'ask_name') parts.push('NAME ASK: at most 18 words, playful and genuinely curious — never "what is your name", never "please state", never a form being read aloud. Contractions welcome.');
  if (kind === 'name_react') parts.push('NAME REACT: at most 18 words, ONE playful reaction containing the placeholder {name} EXACTLY once. Mock-reverent, suspicious or delighted is fine; never insulting, never about protected traits, never claim to know the person. Write no real name — only the {name} placeholder.');
  if (seeds.length) parts.push(`Use ONE of these opener shapes (pick the feel, invent the words — do not copy verbatim): ${seeds.map((s) => `"${s}"`).join(' | ')}`);
  if (avoid.length) parts.push(`Do NOT reuse these recent openers or shapes: ${avoid.map((s) => `"${s.slice(0, 40)}"`).join(' | ')}`);
  return parts.join('\n');
}

// ------------------------------------------------------------------ seed picker
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }

/**
 * Random subset of banter seeds for `kind`, honouring a rolling `recentLines`
 * window: a seed whose first-3-words signature already opened a recent line is
 * skipped, so the same pair never repeats twice in a row when history is given.
 * `rng` injectable for tests. Returns up to `count` seeds (1 if kind unknown).
 */
export function pickBanterSeeds(kind, { count = 2, rng = Math.random, recentLines = [] } = {}) {
  const poolAll = BANTER_SEEDS[kind] || BANTER_SEEDS.greeting;
  const recentOpeners = (recentLines || []).map((l) => String(l || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 3).join(' ')).filter(Boolean);
  const recentSet = new Set(recentOpeners);
  // Seeds are archetype descriptions; avoid ones whose signature words opened a recent line.
  const pool = poolAll.filter((seed) => {
    const sig = seed.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 3).join(' ');
    return !recentSet.has(sig);
  });
  const usable = pool.length ? pool : [...poolAll];
  const shuffled = [...usable];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor((rng() ?? Math.random()) * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, Math.min(Math.max(count, 1), shuffled.length));
}

// ------------------------------------------------------------------- TTS delivery
// Recommended expressiveness presets (see docs/voice/PLAYFUL.md). These are
// text/parameter judgements only — no audible-quality claim is made.
export const TTS_DELIVERY = Object.freeze({
  openai: Object.freeze({
    model: 'gpt-4o-mini-tts',
    instructions: 'Playful, quick, warm, slightly mischievous doorman. Smile in the voice: vary pace, land the tease, react like it just happened. Short bursts, natural pauses, never flat or announcer-like.',
  }),
  sarvam: Object.freeze({
    model: 'bulbul:v4-flash',
    speaker: 'dev_en_conversational',
    languageCode: 'en-IN',
    pace: 1.08,
    pitch: 0.05,
    loudness: undefined,
    note: 'Sarvam Bulbul exposes pace/pitch (this provider clamps pace 0.5-2.0, pitch -0.5..0.5); there is no reliable loudness control in the current provider — do not invent one. Slightly brisk pace reads as live reaction; pitch stays near neutral.',
  }),
});

// ---------------------------------------------------------------------- the lint
const BANNED_PHRASES = [
  'i am here to', 'please state', 'welcome to', 'as an ai', 'certainly',
  'at this time', 'due to', 'please be advised', 'kindly note', 'per my instructions',
  'i am designed to', 'as a language model', 'how may i assist', 'how can i help you today',
  'valued guest', 'esteemed guest', 'dear guest', 'thank you for your patience',
  'filed under synergy', 'solid pitch, right', 'headhunted from the queue',
  'personally headhunted', 'synergy, with a clipboard',
];
const CONTRACTION_RE = /\b\w+'(t|s|re|ve|ll|d|m)\b/i;
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{FE0F}]/u;

function wordsOf(text) { return String(text || '').replace(/[‘’]/g, "'").toLowerCase().match(/[a-z0-9']+/g) || []; }
function ngrams(words, n) { const out = new Set(); for (let i = 0; i + n <= words.length; i++) out.add(words.slice(i, i + n).join(' ')); return out; }
function sentencesOf(text) {
  return String(text || '').split(/[.!?]+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * Heuristic robotic/repetitive-output detector. Pure.
 * @param {string} text candidate spoken line
 * @param {{recentLines?:string[], maxWords?:number, kind?:string, playerName?:string}} [opts]
 *        recentLines = rolling window (last ones checked hardest); maxWords
 *        defaults by kind: verdict kinds 30, name kinds (ask_name/name_react)
 *        18, everything else 25. playerName = sanitised name already filled
 *        into the line (counted; >1 use is a repeat).
 * @returns {{ok:boolean, reasons:string[]}}
 */
const GENERIC_FILLER_RE = /\byears of (study|expertise|devotion|experience|passion)\b|\bstudied (it|them|that|this|for [a-z]+ years?)\b[^.!?]{0,24}\byears?\b|\bfor years\b[^.!?]{0,20}\b(study|studied|expertise|detail|devotion)\b/i;
// Verdict-direction contradictions (cheap coherence gate): a denied line must
// not wave the player in, a granted line must not slam any door shut.
const GRANTED_CONTRADICTION_RE = /\b(not tonight|rope stays|stays shut|door stays|access denied|denied|no entry|not today'?|turn you away|come back later|rope wins)\b/i;
const DENIED_CONTRADICTION_RE = /\b(you'?re in\b|you are in\b|come on in\b|in you go\b|you'?re granted\b|access granted|let you in\b|wave you through\b|rope'?s unclipped)\b/i;

export function antiRobotLint(text, { recentLines = [], maxWords, kind = '', topic = '', direction = '', playerName = '' } = {}) {
  const reasons = [];
  // Model output routinely uses curly apostrophes (can’t, What’s) — normalise
  // before any contraction/word checks or every real line false-positives.
  const raw = String(text ?? '').replace(/[‘’]/g, "'");
  const s = raw.trim();
  if (!s) return { ok: false, reasons: ['empty'] };
  const isNameKind = /ask_name|name_react/.test(kind);
  const limit = Number.isFinite(maxWords) ? maxWords : (isNameKind ? 18 : (/denied|granted|verdict|review/.test(kind) ? 30 : 25));
  const words = wordsOf(s);
  const lower = ` ${s.toLowerCase().replace(/[^a-z0-9']+/g, ' ')} `;

  if (/[*_`#>|[\]{}<>]/.test(raw) || /^\s*[-•·]\s/m.test(raw) || /^\s*\d+\s*[.)]\s/m.test(raw)) reasons.push('markdown_or_list');
  if (EMOJI_RE.test(raw)) reasons.push('emoji');
  if (/\{topic\}|<<[^>]*>>/.test(raw)) reasons.push('template_leak');
  // Hall of Fame name lines: a bare {name} slot is only legitimate BEFORE
  // server-side filling on name_react lines; anywhere else it is a leak.
  // Form-like name asks ("what is your name", "please state your name")
  // read as a form being read aloud — banned on name kinds.
  if (/\{\s*name\s*\}/i.test(raw) && kind !== 'name_react') reasons.push('template_leak');
  if (isNameKind && /\bwhat\s+(is|was)\s+your\s+name\b/i.test(s)) reasons.push('form_name_ask');
  if (isNameKind && /\bplease\s+(state|say|give|tell)\s+(me\s+)?your\s+name\b/i.test(s)) reasons.push('form_name_ask');
  if (isNameKind && /\byour\s+name\s*,\s*please\b/i.test(s)) reasons.push('form_name_ask');
  // A player's name may appear at most once in a line (opts.playerName).
  // Counted on word boundaries so "Al" inside "also" is not a use.
  const nameNorm = String(playerName || '').replace(/[‘’]/g, "'").trim();
  if (nameNorm && nameNorm.length >= 2) {
    let hits = 0;
    try {
      const esc = nameNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      hits = (s.match(new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'giu')) || []).length;
    } catch { hits = s.toLowerCase().split(nameNorm.toLowerCase()).length - 1; }
    if (hits > 1) reasons.push('repeated_name');
  }
  if (/\d/.test(s)) reasons.push('digit_number'); // spoken numbers should be spelled out
  if (words.length > limit) reasons.push(`too_long_${words.length}>${limit}`);
  if (words.length >= 10 && !CONTRACTION_RE.test(lower)) reasons.push('no_contraction');
  // Generic announcer/robot openers.
  const firstTwo = words.slice(0, 2).join(' ');
  if (words[0] === 'welcome' || words[0] === 'hello' || firstTwo === 'hi there') reasons.push('announcer_opener');
  if (words[0] === 'please' && words[1] === 'state') reasons.push('form_opener');
  for (const phrase of BANNED_PHRASES) {
    const norm = ` ${phrase.toLowerCase().replace(/[^a-z0-9']+/g, ' ').trim()} `;
    if (lower.includes(norm) || lower.trim().endsWith(norm.trim())) { reasons.push(`banned_phrase:${phrase}`); break; }
  }
  if (GENERIC_FILLER_RE.test(s)) reasons.push('generic_filler');
  // v2 cheap coherence: at most one "ohh", at most one semicolon.
  if ((s.match(/\bohh\b/gi) || []).length > 1) reasons.push('stacked_interjection');
  if ((s.match(/;/g) || []).length > 1) reasons.push('too_many_semicolons');
  // The topic string spliced in twice reads as a template, always.
  const topicNorm = String(topic || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim();
  if (topicNorm && topicNorm.length >= 4) {
    const hits = lower.split(topicNorm).length - 1;
    if (hits >= 2) reasons.push('repeated_topic');
  }
  // Verdict coherence vs the server's direction (kind wins, opts.direction too).
  const dir = (direction === 'granted' || direction === 'denied') ? direction : (/granted/.test(kind) ? 'granted' : /denied/.test(kind) ? 'denied' : '');
  if (dir === 'granted' && GRANTED_CONTRADICTION_RE.test(s)) reasons.push('verdict_contradiction');
  if (dir === 'denied' && DENIED_CONTRADICTION_RE.test(s)) reasons.push('verdict_contradiction');
  if (dir === 'denied' && /\bbut\b[^.!?]{0,40}\b(you'?re in|come on in|in you go)\b/i.test(s)) reasons.push('verdict_contradiction');
  if (dir === 'granted' && /\bbut\b[^.!?]{0,40}\b(not tonight|rope stays|denied)\b/i.test(s)) reasons.push('verdict_contradiction');
  // Monotone rhythm: 3+ sentences all within 1 word of each other.
  const sents = sentencesOf(s);
  if (sents.length >= 3) {
    const lens = sents.map((x) => wordsOf(x).length).filter((n) => n > 0);
    if (lens.length >= 3 && Math.max(...lens) - Math.min(...lens) <= 1) reasons.push('monotone_rhythm');
  }
  // Repetition vs the rolling window: same opener (first 2 words) or a shared
  // 4-gram (3-gram for very short lines) with any recent line.
  const recent = (recentLines || []).slice(-8).map((l) => String(l || '')).filter(Boolean);
  if (recent.length && words.length >= 2) {
    for (const r of recent) {
      const rw = wordsOf(r);
      if (rw.length >= 2 && rw.slice(0, 2).join(' ') === firstTwo) { reasons.push('repeated_opener'); break; }
    }
    const mine = ngrams(words, words.length < 8 ? 3 : 4);
    let dup = false;
    for (const r of recent) {
      const theirs = ngrams(wordsOf(r), words.length < 8 ? 3 : 4);
      for (const g of mine) if (theirs.has(g)) { dup = true; break; }
      if (dup) break;
    }
    if (dup) reasons.push('repeated_ngram');
  }
  // Same word-block repeated inside the line itself (template echo).
  if (words.length >= 8) {
    const seen = new Set(); let echo = false;
    for (let i = 0; i + 3 <= words.length; i++) {
      const g = words.slice(i, i + 3).join(' ');
      if (seen.has(g)) { echo = true; break; }
      seen.add(g);
    }
    if (echo) reasons.push('self_repeat');
  }
  return { ok: reasons.length === 0, reasons };
}

/** Variety stats for a set of lines (distinct-1/2, repeated openers). */
export function varietyStats(lines = []) {
  const all = (lines || []).map((l) => wordsOf(l)).filter((w) => w.length);
  const flat = all.flat();
  const uni = new Set(flat);
  const bi = new Set(); let biTotal = 0;
  const openers = new Map();
  for (const w of all) {
    for (let i = 0; i + 1 < w.length; i++) { bi.add(w.slice(i, i + 2).join(' ')); biTotal++; }
    const op = w.slice(0, 2).join(' ');
    if (op) openers.set(op, (openers.get(op) || 0) + 1);
  }
  const repeatedOpeners = [...openers.entries()].filter(([, n]) => n > 1);
  return {
    lines: all.length,
    distinct1: flat.length ? +(uni.size / flat.length).toFixed(3) : 0,
    distinct2: biTotal ? +(bi.size / biTotal).toFixed(3) : 0,
    repeatedOpeners: repeatedOpeners.length,
    repeatedOpenerLines: repeatedOpeners.reduce((a, [, n]) => a + n, 0),
  };
}

export { hashStr as _hashStrForTests };
