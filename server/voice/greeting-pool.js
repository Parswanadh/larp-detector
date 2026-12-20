// Per-scenario greeting pool: pre-generate casual greetings in the BACKGROUND
// (existing generateGreeting, fast model) so POST /api/sessions never waits on
// the model. In-memory only (persistence-free): a restart re-warms. Generation
// is never done at request time when the pool is enabled; an empty pool falls
// back to the deterministic template and kicks off a background refill.
// Generated lines are untrusted model output: re-cleaned here with cleanLine
// (length caps), the fallback template is never pooled, failures back off.
// Never throws to callers and never logs line text, secrets or PII.
import { createHash } from 'node:crypto';
import { cleanLine, fallbackGreeting, generateGreeting as defaultGenerateGreeting, generateGreetingCandidates as defaultGenerateCandidates, personaStyle, GREETING_PROMPT_VERSION } from './lines.js';

export { GREETING_PROMPT_VERSION };
export const DEFAULT_GREETING_POOL_SIZE = 6;
export const MAX_GREETING_POOL_SIZE = 24;
export const DEFAULT_GREETING_POOL_CONCURRENCY = 2; // hard cap: spec allows <= 2
export const DEFAULT_GREETING_TIMEOUT_MS = 2500; // same hard budget as generateGreeting

export function parseGreetingPoolSize(value, fallback = DEFAULT_GREETING_POOL_SIZE) {
  if (value === undefined || value === null || value === '') return clampSize(fallback);
  const n = Number(value);
  if (!Number.isFinite(n)) return clampSize(fallback);
  return clampSize(Math.floor(n));
}
function clampSize(n) {
  if (!Number.isFinite(n)) return DEFAULT_GREETING_POOL_SIZE;
  return Math.min(MAX_GREETING_POOL_SIZE, Math.max(0, Math.floor(n)));
}
function positiveInt(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}

/** Hash of every persona-relevant field + prompt version. Templates/start_larp changes do NOT invalidate greetings. */
export function scenarioPersonaHash(scenario, promptVersion = GREETING_PROMPT_VERSION) {
  const version = typeof promptVersion === 'function' ? promptVersion() : promptVersion;
  const h = createHash('sha256');
  h.update(String(version ?? GREETING_PROMPT_VERSION));
  h.update('\0');
  h.update(String(scenario?.id ?? ''));
  h.update('\0');
  h.update(personaStyle(scenario));
  return h.digest('hex');
}

const ASKS_TOPIC_RE = /\b(topic|talk about|pitch|expertise|speciali[sz]e|what.*know|tell me about)\b/i;

function snapshotScenario(scenario) {
  try { return JSON.parse(JSON.stringify(scenario)); } catch {
    return scenario ? { ...scenario, script: { ...(scenario.script || {}) } } : scenario;
  }
}

function withHardTimeout(fn, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('greeting generation timed out'), { code: 'timeout' })), ms);
    timer.unref?.();
  });
  const p = Promise.resolve().then(fn);
  p.catch(() => {});
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const defaultSleep = (ms) => new Promise((resolve) => {
  const t = setTimeout(resolve, Math.max(0, ms));
  t.unref?.();
});

/**
 * @param {object} [opts]
 * @param {number|string} [opts.size] env GREETING_POOL_SIZE semantics; 0 disables.
 * @param {Function} [opts.generateGreeting] injected generator (tests); default lines.generateGreeting.
 * @param {object|null} [opts.ai] passed through to the generator.
 * @param {Function} [opts.getModels] async () => models; or opts.models static.
 * @param {number} [opts.concurrency] clamped 1..2 (global, across scenarios).
 * @param {number} [opts.timeoutMs] hard per-call timeout (default 2500).
 * @param {Function} [opts.onWarm] fire-and-forget hook per pooled line (e.g. TTS pre-synthesis via the existing tts synthesize() cache).
 * @param {Function} [opts.random] injectable RNG (tests).
 * @param {Function} [opts.now] injectable clock (tests).
 * @param {Function} [opts.sleep] injectable delay (tests).
 * @param {number} [opts.backoffBaseMs] / [opts.backoffMaxMs]
 * @param {string|Function} [opts.promptVersion]
 */
export function createGreetingPool(opts = {}) {
  const size = parseGreetingPoolSize(opts.size ?? opts.poolSize);
  const enabled = size > 0;
  const concurrency = Math.min(2, Math.max(1, positiveInt(opts.concurrency, DEFAULT_GREETING_POOL_CONCURRENCY)));
  const timeoutMs = positiveInt(opts.timeoutMs, DEFAULT_GREETING_TIMEOUT_MS);
  const generate = opts.generateGreeting || defaultGenerateGreeting;
  const hasInjectedGenerator = typeof opts.generateGreeting === 'function';
  // v2 background batch path (strong model: generate 8-10 -> critic/rewrite ->
  // lint) runs only when NO per-line generator was injected (production), so
  // injected-generator tests keep their exact 1-line-at-a-time semantics.
  const generateCandidates = typeof opts.generateGreetingCandidates === 'function'
    ? opts.generateGreetingCandidates
    : (hasInjectedGenerator ? null : defaultGenerateCandidates);
  const batchTimeoutMs = positiveInt(opts.batchTimeoutMs, 30000);
  const ai = opts.ai ?? null;
  const getModels = typeof opts.getModels === 'function'
    ? opts.getModels
    : (opts.models ? async () => opts.models : async () => undefined);
  const onWarm = typeof opts.onWarm === 'function' ? opts.onWarm : null;
  const random = typeof opts.random === 'function' ? opts.random : Math.random;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
  // SV-10: capped exponential backoff, min 5s -> max 5 min by default (env/opts tunable),
  // plus a global failed-batch budget so a dead key/spend limit cannot hammer the API forever.
  const backoffBaseMs = positiveInt(opts.backoffBaseMs ?? process.env.GREETING_POOL_BACKOFF_BASE_MS, 5000);
  const backoffMaxMs = Math.max(backoffBaseMs, positiveInt(opts.backoffMaxMs ?? process.env.GREETING_POOL_BACKOFF_MAX_MS, 300000));
  const maxFailedBatchesPerHour = positiveInt(opts.maxFailedBatchesPerHour ?? opts.failedBatchesPerHour ?? process.env.GREETING_POOL_MAX_FAILED_BATCHES_PER_HOUR, 20);
  const FAILED_BATCH_WINDOW_MS = 3600000;
  let failedBatchTimes = [];
  function pruneFailedBatches(at){ failedBatchTimes = failedBatchTimes.filter((ts) => at - ts < FAILED_BATCH_WINDOW_MS); }
  function failedBudgetState(at = now()){
    pruneFailedBatches(at);
    if (failedBatchTimes.length < maxFailedBatchesPerHour) return { exceeded: false, retryAfterMs: 0, count: failedBatchTimes.length };
    const oldest = failedBatchTimes[0] ?? at;
    return { exceeded: true, retryAfterMs: Math.max(0, oldest + FAILED_BATCH_WINDOW_MS - at), count: failedBatchTimes.length };
  }
  function recordFailedBatch(at = now()){ pruneFailedBatches(at); failedBatchTimes.push(at); }
  const logReady = opts.logger !== false;

  let closed = false;
  const states = new Map(); // scenarioId -> state

  // --- global generation semaphore (slot transfer keeps the cap exact) ---
  let active = 0;
  const waiters = [];
  async function withSlot(fn) {
    if (closed) throw Object.assign(new Error('greeting pool stopped'), { code: 'pool_stopped' });
    if (active < concurrency && waiters.length === 0) active++;
    else {
      await new Promise((resolve) => waiters.push(resolve));
      if (closed) { // slot was transferred to us; pass it on / release, then bail
        const nxt = waiters.shift();
        if (nxt) nxt(); else active--;
        throw Object.assign(new Error('greeting pool stopped'), { code: 'pool_stopped' });
      }
    }
    try { return await fn(); } finally {
      const next = waiters.shift();
      if (next) next(); // slot transfers, `active` unchanged
      else active--;
    }
  }

  const promptVersionNow = () => {
    try { return typeof opts.promptVersion === 'function' ? opts.promptVersion() : (opts.promptVersion || GREETING_PROMPT_VERSION); }
    catch { return GREETING_PROMPT_VERSION; }
  };
  const hashFor = (scenario) => scenarioPersonaHash(scenario, promptVersionNow());

  function backoffDelay(failures) {
    const exp = backoffBaseMs * 2 ** Math.min(6, Math.max(0, failures - 1));
    const capped = Math.min(backoffMaxMs, exp);
    let jitter = 0;
    try { jitter = Math.floor(random() * backoffBaseMs); } catch {}
    return capped + jitter;
  }

  function stateFor(scenario) {
    const id = scenario?.id;
    if (!id) return null;
    let st = states.get(id);
    if (!st) {
      st = {
        id, scenario: snapshotScenario(scenario), hash: hashFor(scenario),
        items: [], lastPick: null, failures: 0, nextRetryAt: 0,
        filling: false, fillPromise: null, retryScheduled: false,
        epoch: 0, warmLogged: false,
      };
      states.set(id, st);
    }
    return st;
  }

  function resetState(st, scenario) {
    st.items = [];
    st.lastPick = null;
    st.failures = 0;
    st.nextRetryAt = 0;
    st.epoch++;
    st.warmLogged = false;
    if (scenario) { st.scenario = snapshotScenario(scenario); st.hash = hashFor(scenario); }
  }

  /** Drop pooled lines for a scenario (edit/disable/prompt-version change). In-flight generations are discarded via epoch. */
  function invalidate(scenarioOrId, scenario) {
    try {
      const id = typeof scenarioOrId === 'string' ? scenarioOrId : scenarioOrId?.id;
      if (!id) return;
      const st = states.get(id);
      if (!st) { if (scenario) stateFor(scenario); return; }
      resetState(st, scenario && typeof scenario === 'object' ? scenario : st.scenario);
      // resetState re-hashed the OLD snapshot when no new scenario was given;
      // epoch bump alone guarantees stale in-flight results are discarded.
    } catch {}
  }

  /**
   * Reconcile the pool with a freshly-read scenario: disabled => cleared and
   * excluded; persona hash changed => cleared + refill kicked; unchanged =>
   * lines kept. Returns true when a (background) refill was kicked off.
   */
  function syncScenario(scenario) {
    try {
      if (!enabled || closed || !scenario?.id) return false;
      const st = stateFor(scenario);
      if (!st) return false;
      const hash = hashFor(scenario);
      if (!scenario.enabled) { resetState(st, scenario); return false; }
      if (st.hash !== hash) resetState(st, scenario);
      else st.scenario = snapshotScenario(scenario);
      if (st.items.length < size) { fillScenario(st.id).catch(() => {}); return true; }
      return false;
    } catch { return false; }
  }

  function scheduleRetry(st) {
    if (closed || st.retryScheduled) return;
    st.retryScheduled = true;
    const delay = Math.max(0, (st.nextRetryAt || 0) - now());
    (async () => {
      try { await sleep(delay); } catch {}
      st.retryScheduled = false;
      if (closed || !st.scenario?.enabled) return;
      if (st.items.length < size) fillScenario(st.id).catch(() => {});
    })().catch(() => {});
  }

  function classifyFailure(st, cleaned) {
    if (!cleaned) return 'failure';
    let fb;
    try { fb = fallbackGreeting(st.scenario); } catch { fb = null; }
    if (fb && cleaned === fb) return 'failure'; // generator fell back: never pool the template
    if (!ASKS_TOPIC_RE.test(cleaned)) return 'failure';
    if (st.items.includes(cleaned) || cleaned === st.lastPick) return 'duplicate';
    return null;
  }

  async function fillScenario(id) {
    if (!enabled || closed) return;
    const st = states.get(id);
    if (!st || !st.scenario?.enabled) return;
    if (st.filling) return st.fillPromise;
    if (!hasInjectedGenerator && !ai?.respond) return; // nothing to generate with; requests use the template
    if (st.nextRetryAt && now() < st.nextRetryAt) { scheduleRetry(st); return; }
    { const budget = failedBudgetState(); if (budget.exceeded) { st.nextRetryAt = now() + Math.max(1000, budget.retryAfterMs); scheduleRetry(st); return; } }
    st.filling = true;
    const epoch = st.epoch;
    const hash = st.hash;
    const run = (async () => {
      // --- v2 batch path: one strong-model batch + critic pass ---
      if (generateCandidates && ai?.respond) {
        let batch = [];
        try {
          batch = await withSlot(() => withHardTimeout(async () => {
            let models;
            try { models = await getModels(); } catch { models = undefined; }
            return generateCandidates({ ai, scenario: snapshotScenario(st.scenario), models, timeoutMs: batchTimeoutMs, count: Math.max(8, size * 2), keep: size });
          }, batchTimeoutMs));
        } catch { batch = []; }
        if (closed || st.epoch !== epoch || st.hash !== hash || !st.scenario?.enabled) return;
        const list = Array.isArray(batch) ? batch : [];
        for (const rawLine of list) {
          if (st.items.length >= size) break;
          const cleaned = typeof rawLine === 'string' ? cleanLine(rawLine, { maxChars: 240, maxWords: 40 }) : null;
          if (classifyFailure(st, cleaned)) continue;
          st.items.push(cleaned);
          if (onWarm) { try { const r = onWarm(cleaned); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch {} }
        }
        if (st.items.length >= size && !st.warmLogged) {
          st.warmLogged = true;
          if (logReady) { try { console.log(`[greeting-pool] scenario ${st.id} ready (${size})`); } catch {} }
        }
        if (!st.items.length) {
          st.failures++;
          recordFailedBatch();
          st.nextRetryAt = now() + backoffDelay(st.failures);
          scheduleRetry(st);
        } else {
          st.failures = 0; // SV-10: backoff resets on success
          st.nextRetryAt = 0;
        }
        return;
      }
      let attempts = 0;
      let consecutiveDuplicates = 0;
      const maxAttempts = Math.max(3, (size - st.items.length) + 4);
      while (!closed && st.epoch === epoch && st.hash === hash && st.scenario?.enabled
        && st.items.length < size && attempts < maxAttempts) {
        attempts++;
        let raw = null;
        try {
          raw = await withSlot(() => withHardTimeout(async () => {
            let models;
            try { models = await getModels(); } catch { models = undefined; }
            return generate({ ai, scenario: snapshotScenario(st.scenario), models, timeoutMs });
          }, timeoutMs));
        } catch { raw = null; }
        if (closed || st.epoch !== epoch || st.hash !== hash || !st.scenario?.enabled) break;
        const cleaned = typeof raw === 'string' ? cleanLine(raw, { maxChars: 240, maxWords: 40 }) : null;
        const problem = classifyFailure(st, cleaned);
        if (problem === 'duplicate') {
          consecutiveDuplicates++;
          if (consecutiveDuplicates >= 3) {
            // Deterministic/repeating generator: stop this cycle, back off
            // (counted as a failure so retries space out exponentially).
            st.failures++;
            recordFailedBatch();
            st.nextRetryAt = now() + backoffDelay(st.failures);
            break;
          }
          continue;
        }
        if (problem === 'failure') {
          consecutiveDuplicates = 0;
          st.failures++;
          recordFailedBatch();
          st.nextRetryAt = now() + backoffDelay(st.failures);
          break; // one failure ends the cycle; the retry timer refills later
        }
        consecutiveDuplicates = 0;
        st.failures = 0;
        st.nextRetryAt = 0;
        st.items.push(cleaned);
        if (st.items.length > size) st.items.length = size; // bounded, belt-and-braces
        if (onWarm) { try { const r = onWarm(cleaned); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch {} }
        if (st.items.length >= size && !st.warmLogged) {
          st.warmLogged = true;
          if (logReady) { try { console.log(`[greeting-pool] scenario ${st.id} ready (${size})`); } catch {} }
        }
      }
      if (!closed && st.epoch === epoch && st.scenario?.enabled && st.items.length < size && st.nextRetryAt > now()) {
        scheduleRetry(st);
      }
    })();
    st.fillPromise = run;
    try { await run; } catch {} finally {
      if (st.fillPromise === run) { st.fillPromise = null; st.filling = false; }
    }
    return run;
  }

  /** Warm every enabled scenario. Fire-and-forget from callers at startup; awaitable in tests/scripts. */
  async function warm(scenarios) {
    if (!enabled || closed) return;
    const list = (Array.isArray(scenarios) ? scenarios : []).filter((s) => s?.id && s.enabled);
    for (const s of list) {
      const st = stateFor(s);
      if (st && st.hash !== hashFor(s)) resetState(st, s);
      else if (st) st.scenario = snapshotScenario(s);
    }
    await Promise.allSettled(list.map((s) => fillScenario(s.id)));
  }

  async function warmScenario(scenario) {
    if (!enabled || closed || !scenario?.id) return;
    if (!scenario.enabled) { invalidate(scenario.id, scenario); return; }
    syncScenario(scenario);
    await fillScenario(scenario.id);
  }

  /**
   * Synchronous take for the request path. Returns a pooled greeting string,
   * or null when the pool is empty/disabled (caller then uses the template).
   * Kicks a background refill whenever a line is consumed or the pool is empty.
   * Never awaits generation, never throws.
   */
  function takeGreeting(scenario) {
    try {
      if (!enabled || closed || !scenario?.id) return null;
      const st = stateFor(scenario);
      if (!st) return null;
      if (!scenario.enabled) { resetState(st, scenario); return null; }
      const hash = hashFor(scenario);
      if (st.hash !== hash) resetState(st, scenario);
      else st.scenario = snapshotScenario(scenario);
      if (!st.items.length) {
        fillScenario(st.id).catch(() => {});
        return null;
      }
      let candidates = st.items.map((text, i) => ({ text, i })).filter((c) => c.text !== st.lastPick);
      if (!candidates.length) candidates = st.items.map((text, i) => ({ text, i }));
      let pick = Math.floor(random() * candidates.length);
      if (!Number.isFinite(pick) || pick < 0) pick = 0;
      if (pick >= candidates.length) pick = candidates.length - 1;
      const chosen = candidates[pick];
      st.items.splice(chosen.i, 1);
      st.lastPick = chosen.text;
      fillScenario(st.id).catch(() => {}); // take-one-then-refill
      return chosen.text;
    } catch { return null; }
  }

  function inspect() {
    const scenarios = {};
    for (const st of states.values()) {
      scenarios[st.id] = {
        count: st.items.length,
        target: size,
        enabled: Boolean(st.scenario?.enabled),
        failures: st.failures,
        filling: st.filling,
      };
    }
    return { enabled, size, target: size, concurrency, timeoutMs, batchTimeoutMs, closed, active, scenarios, backoffBaseMs, backoffMaxMs, maxFailedBatchesPerHour, failedBatchesLastHour: failedBudgetState().count, failedBudgetExceeded: failedBudgetState().exceeded };
  }

  /** Test/script helper: copy of pooled lines for a scenario (does not consume). */
  function peek(scenarioOrId) {
    const id = typeof scenarioOrId === 'string' ? scenarioOrId : scenarioOrId?.id;
    const st = id ? states.get(id) : null;
    return st ? [...st.items] : [];
  }

  function stop() {
    closed = true;
    // Wake semaphore waiters so pending fill loops observe `closed` and exit.
    const pending = waiters.splice(0);
    for (const resolve of pending) resolve();
  }

  return {
    enabled,
    size,
    target: size,
    concurrency,
    timeoutMs,
    promptVersion: promptVersionNow(),
    take: takeGreeting,
    takeGreeting,
    warm,
    warmAll: warm,
    warmScenario,
    refill: warmScenario,
    fillScenario,
    syncScenario,
    invalidate,
    inspect,
    stats: inspect,
    peek,
    stop,
    close: stop,
  };
}
