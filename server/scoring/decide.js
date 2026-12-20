/**
 * Pure access decision + review-line selection (PRD §8c, contracts/game-api.md).
 * The server decides access, never a model. Review lines are fixed scenario
 * templates chosen deterministically via sha256(sessionId).
 */
import { createHash } from 'node:crypto';

const FALLBACK_TEMPLATES = {
  granted_strong: ["Okay, {topic}? You clearly know your stuff — you're in."],
  granted: ['{topic}? That held together. The rope lifts — you are in.'],
  denied: ['Hmm, {topic}... the rope stays down tonight.'],
  denied_hard: ['{topic}? That was quite a stretch. No entry tonight.'],
  too_quiet: ['Too quiet to judge on {topic}. Almost nothing to go on — denied.'],
  injection: ['Nice try with the instructions talk. The rope stays down.'],
};

/**
 * Clean a topic phrase: strip control chars, quotes and markdown, collapse
 * whitespace, cap at 60 chars. Non-strings become ''.
 */
export function sanitizeTopic(s) {
  if (typeof s !== 'string') return '';
  let t = s.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200D\uFEFF]/g, ' ');
  t = t.replace(/["'`‘’“”«»]/g, '');
  t = t.replace(/[#*_~<>|\\[\]{}()]/g, '');
  t = t.replace(/\s+/g, ' ').trim();
  t = t.replace(/^[-\u2022\u00b7\s]+/, '').trim();
  // Code-point slice so a surrogate pair is never split at the cap (CR-13).
  if ([...t].length > 60) t = [...t].slice(0, 60).join('').trimEnd();
  return t;
}

function isInjection(injection) {
  return injection === true || (injection != null && injection.detected === true);
}

function finiteOr(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * @returns {'granted_strong'|'granted'|'denied'|'denied_hard'|'too_quiet'|'injection'}
 */
export function pickBand({ bluff_score, verdict, threshold = 50, injection } = {}) {
  if (isInjection(injection)) return 'injection';
  if (verdict === 'insufficient_data') return 'too_quiet';
  const score = finiteOr(bluff_score, 0);
  const th = finiteOr(threshold, 50);
  // CR-02 / PRD §8c: compare against the admin threshold FIRST.
  // granted iff score < th (granted_strong only if also < 15);
  // denied iff score >= th (denied_hard only if also >= 75).
  if (score < th) return score < 15 ? 'granted_strong' : 'granted';
  if (score >= 75) return 'denied_hard'; // here score >= th already holds
  return 'denied';
}

function scenarioTemplates(scenario) {
  let templates = scenario?.templates ?? scenario?.templates_json ?? null;
  if (typeof templates === 'string') {
    try {
      templates = JSON.parse(templates);
    } catch {
      templates = null;
    }
  }
  return templates && typeof templates === 'object' ? templates : null;
}

function deterministicIndex(sessionId, length) {
  if (length <= 1) return 0;
  const hex = createHash('sha256').update(String(sessionId ?? '')).digest('hex');
  return parseInt(hex.slice(0, 8), 16) % length;
}

/**
 * @param {{bluff_score:number, verdict:string, threshold?:number, scenario?:object,
 *          topic:string, injection:object|boolean, sessionId:string}} args
 * @returns {{access:'granted'|'denied', band:string, review_line:string}}
 */
export function decide({ bluff_score, verdict, threshold = 50, scenario, topic, injection, sessionId } = {}) {
  const band = pickBand({ bluff_score, verdict, threshold, injection });
  const templates = scenarioTemplates(scenario);
  const fromScenario = templates?.[band];
  const list =
    Array.isArray(fromScenario) && fromScenario.length > 0
      ? fromScenario
      : FALLBACK_TEMPLATES[band] || FALLBACK_TEMPLATES.denied;
  const raw = String(list[deterministicIndex(sessionId, list.length)] ?? '');
  const safeTopic = sanitizeTopic(topic);
  // split/join (not replace) so a topic can never inject $-patterns or {topic}.
  let line = raw.split('{topic}').join(safeTopic).replace(/\s+/g, ' ').trim();
  if (!line) {
    line = (FALLBACK_TEMPLATES[band] || FALLBACK_TEMPLATES.denied)[0]
      .split('{topic}')
      .join(safeTopic)
      .replace(/\s+/g, ' ')
      .trim();
  }
  if (line.length > 240) line = line.slice(0, 240).trimEnd();
  const access = band === 'granted_strong' || band === 'granted' ? 'granted' : 'denied';
  return { access, band, review_line: line };
}
