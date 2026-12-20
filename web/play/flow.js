// Pure conversation logic for the play page: no DOM, no fetch, no timers
// owned here. play.js drives side effects; this module decides state,
// voice-activity endpoints, judging poll timing and Server-Timing parsing.
// Unit-tested in qa/play/flow.test.mjs with synthetic samples.

export const STATES = [
  'idle', 'starting', 'greeting', 'listen_topic', 'topic_upload',
  'bouncer_reply', 'listen_larp', 'submitting', 'judging', 'verdict', 'done', 'error',
];

export const STATE_LABELS = {
  idle: 'Ready when you are',
  starting: 'Starting…',
  greeting: 'Bouncer talking…',
  listen_topic: 'Your turn — say your topic',
  topic_upload: 'Sending your topic…',
  bouncer_reply: 'Bouncer talking…',
  listen_larp: 'Pitch time — convince me',
  submitting: 'Sending your pitch…',
  judging: 'Thinking…',
  verdict: 'Verdict',
  done: 'Done',
  error: 'Something needs another try',
};

// event -> { fromState: toState }
export const TRANSITIONS = {
  START: { idle: 'starting', done: 'starting', error: 'starting' },
  SESSION_READY: { starting: 'greeting' },
  SPEECH_DONE: { greeting: 'listen_topic', bouncer_reply: 'listen_larp', verdict: 'done' },
  NUDGE: { listen_topic: 'listen_topic', greeting: 'listen_topic' },
  CLIP_READY: { listen_topic: 'topic_upload', listen_larp: 'submitting' },
  TOPIC_OK: { topic_upload: 'bouncer_reply' },
  NO_SPEECH: { topic_upload: 'greeting', listen_topic: 'greeting' },
  SUBMITTED: { submitting: 'judging' },
  RESULT_READY: { submitting: 'verdict', judging: 'verdict' },
  JUDGING: { submitting: 'judging' },
  ERROR: {
    starting: 'error', greeting: 'error', listen_topic: 'error', topic_upload: 'error',
    bouncer_reply: 'error', listen_larp: 'error', submitting: 'error', judging: 'error',
  },
  RETRY: { error: 'idle' },
  RESTART: { done: 'idle', verdict: 'idle', error: 'idle' },
  CANCEL: {
    starting: 'idle', greeting: 'idle', listen_topic: 'idle', topic_upload: 'idle',
    bouncer_reply: 'idle', listen_larp: 'idle', submitting: 'idle', judging: 'idle',
    verdict: 'idle', done: 'idle', error: 'idle',
  },
};

export function nextState(state, event) {
  return TRANSITIONS[event]?.[state] ?? state;
}
export function canTransition(state, event) {
  return Object.prototype.hasOwnProperty.call(TRANSITIONS[event] || {}, state);
}
export function createFlow(initial = 'idle') {
  let state = STATES.includes(initial) ? initial : 'idle';
  return {
    get state() { return state; },
    dispatch(event) { state = nextState(state, event); return state; },
    reset() { state = 'idle'; return state; },
  };
}

// ---------- VAD ----------
// RMS over a Float32Array / plain array of time-domain samples.
export function rmsOf(samples) {
  if (!samples || !samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}
// Byte time-domain data (AnalyserNode getByteTimeDomainData) -> RMS in 0..1.
export function rmsOfBytes(bytes) {
  if (!bytes || !bytes.length) return 0;
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) {
    const v = (bytes[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / bytes.length);
}

export const VAD_PRESETS = {
  topic: {
    silenceEndMs: 1200, minSpeechMs: 400, maxMs: 15000, noSpeechMs: 8000,
    startThreshold: 0.045, endThreshold: 0.028, minLevel: 0.012,
  },
  larp: {
    silenceEndMs: 2500, minSpeechMs: 5000, maxMs: 90000, noSpeechMs: 0,
    startThreshold: 0.045, endThreshold: 0.028, minLevel: 0.012,
  },
  // Test-only fast preset (?fast=1): same detector, shorter patience so a
  // synthetic tone-burst loop finishes a Playwright run in seconds.
  fastTopic: {
    silenceEndMs: 700, minSpeechMs: 300, maxMs: 8000, noSpeechMs: 5000,
    startThreshold: 0.03, endThreshold: 0.02, minLevel: 0.01,
  },
  fastLarp: {
    silenceEndMs: 1200, minSpeechMs: 1000, maxMs: 20000, noSpeechMs: 0,
    startThreshold: 0.03, endThreshold: 0.02, minLevel: 0.01,
  },
};

/**
 * Adaptive-noise-floor VAD with hysteresis.
 * push(level, nowMs) -> snapshot:
 *  { phase:'waiting'|'speaking'|'ended'|'no_speech'|'max',
 *    speechMs, silentMs, heardSpeech, shouldEnd, reason }
 * Speech starts when level clears startThreshold (raised above the adaptive
 * floor) and ends only after level stays under endThreshold for silenceEndMs
 * once minSpeechMs of speech has been heard. No speech for noSpeechMs (topic
 * only, when noSpeechMs>0) -> 'no_speech'. Overall maxMs -> 'max'.
 */
export function createVad(config = {}) {
  const cfg = { ...VAD_PRESETS.topic, ...config };
  let floor = cfg.minLevel;
  let startedAt = null;
  let speechMs = 0;
  let silentMs = 0;
  let speaking = false;
  let lastMs = null;
  let ended = null;

  function thresholds() {
    const start = Math.max(cfg.startThreshold, floor * 2.6, cfg.minLevel * 2);
    const end = Math.max(cfg.endThreshold, floor * 1.6, cfg.minLevel * 1.2);
    return { start: Math.min(start, 0.35), end: Math.min(Math.max(end, cfg.minLevel), 0.3) };
  }

  return {
    get config() { return cfg; },
    get floor() { return floor; },
    reset() {
      floor = cfg.minLevel; startedAt = null; speechMs = 0; silentMs = 0;
      speaking = false; lastMs = null; ended = null;
    },
    push(level, nowMs) {
      if (ended) return ended;
      const now = Number(nowMs) || 0;
      const lvl = Math.max(0, Number(level) || 0);
      if (startedAt === null) { startedAt = now; lastMs = now; }
      const dt = Math.max(0, Math.min(500, now - lastMs));
      lastMs = now;
      const { start, end } = thresholds();
      if (!speaking) {
        // Adapt floor slowly toward quiet input; ignore loud frames.
        if (lvl < start) floor = Math.max(cfg.minLevel * 0.5, floor * 0.92 + lvl * 0.08);
        if (lvl >= start) { speaking = true; speechMs += dt; silentMs = 0; }
      } else {
        if (lvl >= end) { speechMs += dt; silentMs = 0; }
        else { silentMs += dt; speechMs += dt * 0; }
      }
      const elapsed = now - startedAt;
      let phase = speaking ? 'speaking' : 'waiting';
      let reason = null;
      if (speaking && speechMs >= cfg.minSpeechMs && silentMs >= cfg.silenceEndMs) {
        phase = 'ended'; reason = 'silence';
      } else if (cfg.noSpeechMs > 0 && !speaking && elapsed >= cfg.noSpeechMs) {
        phase = 'no_speech'; reason = 'no_speech';
      } else if (elapsed >= cfg.maxMs) {
        phase = 'max'; reason = 'max';
      }
      const snap = {
        phase, reason, speechMs, silentMs, elapsedMs: elapsed,
        heardSpeech: speechMs > 0,
        shouldEnd: phase === 'ended' || phase === 'no_speech' || phase === 'max',
        level: lvl, floor, startThreshold: start, endThreshold: end,
      };
      if (snap.shouldEnd) ended = snap;
      return snap;
    },
  };
}

// ---------- judging poll schedule ----------
// First poll after 500 ms, then every 700 ms; 429 backs off honouring
// Retry-After (seconds or ms), capped.
export function pollDelayMs(attempt, retryAfterMs = 0) {
  if (retryAfterMs > 0) return Math.min(8000, Math.max(500, retryAfterMs));
  if (attempt <= 0) return 500;
  return 700;
}
export function parseRetryAfter(headerValue, nowMs = Date.now()) {
  if (!headerValue) return 0;
  const secs = Number(headerValue);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const when = Date.parse(headerValue);
  return Number.isFinite(when) ? Math.max(0, when - nowMs) : 0;
}

// ---------- Server-Timing ----------
// "extract;dur=12.3, stt;dur=456, total;dur=789" -> { extract:12.3, ... }
export function parseServerTiming(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(',')) {
    const m = part.trim().match(/^([\w-]+)\s*(?:;\s*dur=([0-9.]+))?/i);
    if (m) out[m[1]] = m[2] === undefined ? 0 : Number(m[2]);
  }
  return out;
}

// ---------- judging filler rotation ----------
// Picks the next filler line from scenario content (never hardcoded copy).
export function pickFiller(lines, index) {
  const arr = (Array.isArray(lines) ? lines : []).filter((x) => typeof x === 'string' && x.trim());
  if (!arr.length) return '';
  const i = ((Number(index) || 0) % arr.length + arr.length) % arr.length;
  return arr[i];
}
export function fillerLines(scenario) {
  const fromScript = [];
  const script = scenario?.script || {};
  if (Array.isArray(script.judging_lines)) fromScript.push(...script.judging_lines);
  if (typeof script.thinking === 'string' && script.thinking) fromScript.push(script.thinking);
  return fromScript.filter((x) => typeof x === 'string' && x.trim());
}

// Visual-only clamp for the score ring. This NEVER decides access —
// access comes only from the server response (see play.js).
export function clampScore(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}
export function scoreRingDash(score, radius) {
  const c = 2 * Math.PI * radius;
  const filled = c * (clampScore(score) / 100);
  return { circumference: c, dashOffset: c - filled };
}
