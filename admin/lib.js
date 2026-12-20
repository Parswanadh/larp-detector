// Pure helpers (no DOM, no fetch) so they can be imported by Node tests too.
// Validation mirrors contracts/api.md "Validation".

export const LIMITS = Object.freeze({
  name: { min: 2, max: 60 },
  description: { max: 240 },
  prompt: { min: 10, max: 1000 },
  weight: { min: 1, max: 100 },
});
export const CATEGORIES = Object.freeze(['content', 'delivery', 'video']);
export const SIGNALS = Object.freeze(['transcript', 'audio', 'video']);
export const RULE_FIELDS = Object.freeze([
  'name', 'description', 'category', 'signal', 'weight', 'enabled', 'prompt',
]);

/** Best-effort mirror of the server's "id = slug of name" (contract does not spell out the algorithm). */
export function slugify(name) {
  return String(name)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

/** Validate a single field. Returns an error message string or null. */
export function validateField(field, value) {
  switch (field) {
    case 'name': {
      if (typeof value !== 'string') return 'must be text';
      const n = value.trim().length;
      if (n < LIMITS.name.min || n > LIMITS.name.max) {
        return `must be ${LIMITS.name.min}-${LIMITS.name.max} characters`;
      }
      return null;
    }
    case 'description':
      if (typeof value !== 'string') return 'must be text';
      return value.length > LIMITS.description.max
        ? `must be at most ${LIMITS.description.max} characters` : null;
    case 'prompt': {
      if (typeof value !== 'string') return 'must be text';
      const n = value.length;
      if (n < LIMITS.prompt.min || n > LIMITS.prompt.max) {
        return `must be ${LIMITS.prompt.min}-${LIMITS.prompt.max} characters`;
      }
      return null;
    }
    case 'category':
      return CATEGORIES.includes(value) ? null : `must be one of ${CATEGORIES.join(', ')}`;
    case 'signal':
      return SIGNALS.includes(value) ? null : `must be one of ${SIGNALS.join(', ')}`;
    case 'weight':
      return Number.isInteger(value) && value >= LIMITS.weight.min && value <= LIMITS.weight.max
        ? null : `must be a whole number ${LIMITS.weight.min}-${LIMITS.weight.max}`;
    case 'enabled':
      return typeof value === 'boolean' ? null : 'must be true or false';
    default:
      return 'unknown field';
  }
}

/**
 * Validate an object of rule fields.
 * partial=false: all required fields (name, category, signal, weight, prompt) must be present.
 * Returns [{field, message}] (empty when valid), same shape as server `details`.
 */
export function validateRule(input, { partial = false } = {}) {
  const errors = [];
  const required = ['name', 'category', 'signal', 'weight', 'prompt'];
  for (const key of Object.keys(input)) {
    if (!RULE_FIELDS.includes(key)) errors.push({ field: key, message: 'unknown field' });
  }
  if (partial && Object.keys(input).length === 0) {
    errors.push({ field: '', message: 'no fields to update' });
  }
  for (const field of RULE_FIELDS) {
    if (!(field in input)) {
      if (!partial && required.includes(field)) errors.push({ field, message: 'is required' });
      continue;
    }
    const msg = validateField(field, input[field]);
    if (msg) errors.push({ field, message: msg });
  }
  return errors;
}

/** Fields of `next` that differ from `orig` (name compared trimmed). Used so PUT sends only changes. */
export function diffRule(orig, next) {
  const out = {};
  for (const field of RULE_FIELDS) {
    if (!(field in next)) continue;
    let a = orig[field];
    let b = next[field];
    if (field === 'name') { a = String(a).trim(); b = String(b).trim(); }
    if (a !== b) out[field] = b;
  }
  return out;
}

/** Turn server `details[]` into {field: message} (first message per field wins). */
export function detailsToMap(details) {
  const map = {};
  if (!Array.isArray(details)) return map;
  for (const d of details) {
    if (!d || typeof d !== 'object') continue;
    const key = typeof d.field === 'string' ? d.field : '';
    if (!(key in map)) map[key] = String(d.message ?? 'invalid');
  }
  return map;
}

/**
 * Weight share of each enabled rule, as the server defines it:
 * weight / sum(enabled weights) * 100, one decimal. Disabled rules get null.
 */
export function computeShares(rules) {
  const enabled = rules.filter((r) => r.enabled);
  const totalWeight = enabled.reduce((s, r) => s + r.weight, 0);
  const shares = new Map();
  for (const r of rules) {
    shares.set(r.id, r.enabled && totalWeight > 0 ? Math.round((r.weight / totalWeight) * 1000) / 10 : null);
  }
  return { totalWeight, enabledCount: enabled.length, shares };
}

export function formatShare(n) {
  return n == null ? 'off' : `${n.toFixed(1)}%`;
}

/* ---------- Phase 2: settings / scenarios / reports ---------- */
export const TEMPLATE_BANDS = Object.freeze(['granted_strong', 'granted', 'denied', 'denied_hard', 'too_quiet', 'injection']);
export const SCENARIO_FIELDS = Object.freeze(['name', 'mission', 'character_card', 'enabled', 'script', 'templates']);
export const SCRIPT_FIELDS = Object.freeze(['intro', 'ask_topic', 'start_larp', 'thinking', 'judging_lines']);

export function validateThreshold(v) {
  return Number.isInteger(v) && v >= 1 && v <= 99 ? null : 'must be a whole number 1-99';
}

/** One string per line: trim each line, drop blank lines. */
export function parseLines(text) {
  return String(text ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}
export function linesToText(lines) {
  return Array.isArray(lines) ? lines.join('\n') : '';
}
/* ---------- Latency panel (admin-latency) ---------- */
// Mirror of ops/latency-budgets.json (the server does not serve that file);
// a `budgets` field on the latency response, when present, overrides these.
export const LATENCY_BUDGETS = Object.freeze({
  greeting_tts_first_byte_ms: Object.freeze({ p50: 1000, p90: 2000 }),
  topic_reply_ttfb_ms: Object.freeze({ p50: 2500, p90: 4000 }),
  verdict_text_ms: Object.freeze({ p50: 7000, p90: 11000 }),
  verdict_ttfb_ms: Object.freeze({ p50: 9000, p90: 13000 }),
});

/** Accept a budgets payload shaped like ops/latency-budgets.json ({budgets:{…}}) or a flat {key:{p50,p90}} map. */
export function normalizeBudgets(input) {
  const src = input && typeof input === 'object' && input.budgets && typeof input.budgets === 'object' ? input.budgets : input;
  const out = {};
  if (!src || typeof src !== 'object') return out;
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === 'object' && Number.isFinite(Number(v.p50)) && Number.isFinite(Number(v.p90))) {
      out[k] = { p50: Number(v.p50), p90: Number(v.p90) };
    }
  }
  return out;
}

/**
 * Budget for a latency step name, or null. Step names come from
 * server/voice/metrics.js (`tts_ttfb_<kind>_ms`, `judge_total_ms`, …);
 * any unknown step (e.g. a future `factcheck`) simply gets no budget here
 * and still renders. An exact budget-key match always wins.
 */
export function budgetForStep(step, budgets) {
  const table = { ...LATENCY_BUDGETS, ...normalizeBudgets(budgets) };
  const s = String(step || '').toLowerCase();
  if (table[s]) return { id: s, ...table[s] };
  const pick = (id) => (table[id] ? { id, ...table[id] } : null);
  // A budget key whose name (sans trailing _ms) prefixes the step, e.g. factcheck_ms -> factcheck.
  for (const id of Object.keys(table)) {
    const base = id.replace(/_ms$/, '');
    if (s === base || s.startsWith(`${base}_`)) return pick(id);
  }
  if (s.includes('greeting') && s.includes('tts')) return pick('greeting_tts_first_byte_ms');
  if (s.includes('topic_reply') && s.includes('tts')) return pick('topic_reply_ttfb_ms');
  if (s.includes('verdict') && s.includes('tts')) return pick('verdict_ttfb_ms');
  if (s.includes('verdict') && s.includes('text')) return pick('verdict_text_ms');
  if (['judge_total_ms', 'time_to_result_ms', 'judge_judge_ms'].includes(s)) return pick('verdict_text_ms');
  if (s === 'tts_first_byte_ms') return pick('greeting_tts_first_byte_ms');
  return null;
}

/**
 * Traffic-light status for one step vs its budget.
 * ok = p50 and p90 within budget · warn = p50 over, p90 within ·
 * bad = p90 over · none = no budget (or no samples).
 */
export function latencyStatus(stat, budget) {
  if (!budget || !stat || stat.n == null || stat.n === 0) return 'none';
  const p50 = Number(stat.p50); const p90 = Number(stat.p90);
  if (Number.isFinite(p90) && p90 > budget.p90) return 'bad';
  if (Number.isFinite(p50) && p50 > budget.p50) return 'warn';
  if (Number.isFinite(p50) || Number.isFinite(p90)) return 'ok';
  return 'none';
}

export const LATENCY_STATUS_LABEL = Object.freeze({
  ok: 'Within budget', warn: 'p50 over budget', bad: 'p90 over budget', none: 'No budget',
});

/** Preferred display order for known steps; unknown steps follow alphabetically. */
export const LATENCY_STEP_ORDER = Object.freeze([
  'session_create_ms', 'topic_extract_ms', 'topic_stt_ms', 'topic_llm_ms', 'topic_total_ms',
  'tts_ttfb_greeting_ms', 'tts_first_byte_ms', 'tts_ttfb_topic_reply_ms',
  'judge_queue_ms', 'judge_transcribe_ms', 'judge_judge_ms', 'factcheck', 'factcheck_ms',
  'judge_total_ms', 'time_to_result_ms', 'tts_ttfb_verdict_ms', 'verdict_ttfb_ms', 'verdict_text_ms',
]);

export function sortLatencySteps(steps) {
  const names = Object.keys(steps || {});
  const rank = (n) => { const i = LATENCY_STEP_ORDER.indexOf(String(n).toLowerCase()); return i === -1 ? LATENCY_STEP_ORDER.length : i; };
  return names.sort((a, b) => (rank(a) - rank(b)) || a.localeCompare(b));
}

/** 850 -> "850 ms", 2600 -> "2.6 s", null/NaN -> "–". */
export function formatMs(ms) {
  if (ms == null || ms === '') return '–';
  const n = Number(ms);
  if (!Number.isFinite(n)) return '–';
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(1)} s`;
}

/** Convincingness score shown to players: 100 − bluff (contracts/voice-api.md). */
export function scoreFromBluff(bluff) {
  const n = Number(bluff);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, 100 - Math.round(n)));
}
/** Minimum score to be let in: 100 − access_threshold. */
export function requiredFromThreshold(threshold) {
  const n = Number(threshold);
  return Number.isInteger(n) && n >= 1 && n <= 99 ? 100 - n : null;
}

/** Mask a session/report id for display: "abcdefghijklmnop" -> "abcdef…mnop". */
export function maskId(id) {
  const s = String(id ?? '');
  if (!s) return '–';
  if (s.length <= 10) return '•••';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

/** Client-side access filter for report rows: 'all' | 'granted' | 'denied'. */
export function filterReports(items, filter) {
  const list = Array.isArray(items) ? items : [];
  if (filter === 'granted' || filter === 'denied') return list.filter((r) => r && r.access === filter);
  return [...list];
}

export function formatScore(n) { return typeof n === 'number' && Number.isFinite(n) ? n.toFixed(1) : '–'; }
export function formatPercent01(n) { return typeof n === 'number' && Number.isFinite(n) ? `${Math.round(n * 100)}%` : '–'; }
export function countTemplates(templates) {
  if (!templates || typeof templates !== 'object') return 0;
  return Object.values(templates).reduce((s, v) => s + (Array.isArray(v) ? v.length : 0), 0);
}

function isNonEmptyString(v, max) {
  return typeof v === 'string' && v.trim().length > 0 && (max == null || v.length <= max);
}

/**
 * Validate a full AdminScenario (contracts/game-api.md).
 * Returns [{field,message}] with dotted fields e.g. script.start_larp, templates.granted.
 * judging_lines: 2-5 strings; each template band: 1-5 strings (<=240 chars each);
 * script.start_larp must contain {topic}; character_card null or object.
 */
export function validateScenario(input) {
  const errors = [];
  const add = (field, message) => errors.push({ field, message });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [{ field: '', message: 'scenario must be an object' }];
  for (const k of Object.keys(input)) if (!SCENARIO_FIELDS.includes(k) && k !== 'id') add(k, 'unknown field');
  if (!isNonEmptyString(input.name, 60) || input.name.trim().length < 2) add('name', 'must be 2-60 characters');
  if (!isNonEmptyString(input.mission, 500)) add('mission', 'must be 1-500 characters');
  if ('enabled' in input && typeof input.enabled !== 'boolean') add('enabled', 'must be true or false');
  if (input.character_card != null) {
    const cc = input.character_card;
    if (typeof cc !== 'object' || Array.isArray(cc)) add('character_card', 'must be an object or null');
    else {
      // Mirror server (server/game/routes.js): a present card needs name/invitation/reason
      // (non-empty, <=120/500/500) and facts as 1-10 non-empty strings. Previously empty
      // strings passed here and only failed on the server round-trip.
      const limits = { name: 120, invitation: 500, reason: 500 };
      for (const f of ['name', 'invitation', 'reason']) {
        if (typeof cc[f] !== 'string' || !cc[f].trim() || cc[f].length > limits[f]) add(`character_card.${f}`, `must be 1-${limits[f]} characters`);
      }
      if (!Array.isArray(cc.facts) || cc.facts.length < 1 || cc.facts.length > 10 || cc.facts.some((x) => typeof x !== 'string' || !x.trim())) add('character_card.facts', 'must be 1-10 non-empty strings');
    }
  }
  const script = input.script;
  if (!script || typeof script !== 'object') add('script', 'is required');
  else {
    for (const f of ['intro', 'ask_topic', 'thinking']) if (!isNonEmptyString(script[f])) add(`script.${f}`, 'is required');
    if (!isNonEmptyString(script.start_larp)) add('script.start_larp', 'is required');
    else if (!script.start_larp.includes('{topic}')) add('script.start_larp', 'must contain {topic}');
    const jl = script.judging_lines;
    if (!Array.isArray(jl) || jl.length < 2 || jl.length > 5 || jl.some((x) => !isNonEmptyString(x))) add('script.judging_lines', 'must be 2-5 non-empty lines');
  }
  const templates = input.templates;
  if (!templates || typeof templates !== 'object') add('templates', 'is required');
  else {
    for (const band of TEMPLATE_BANDS) {
      const arr = templates[band];
      if (!Array.isArray(arr) || arr.length < 1 || arr.length > 5 || arr.some((x) => !isNonEmptyString(x, 240))) {
        add(`templates.${band}`, 'must be 1-5 non-empty lines of at most 240 characters');
      }
    }
  }
  return errors;
}
