import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, extname } from 'node:path';
import { MODELS } from './models.js';
import { resolveAiTimeouts } from './config.js';

/**
 * @typedef {{ input_tokens:number, output_tokens:number }} Usage
 * @typedef {Object} Ai
 *  @property {(o:{filePath:string, prompt?:string, keywords?:string[], languages?:string[], signal?:AbortSignal, timeoutMs?:number, totalTimeoutMs?:number}) => Promise<{text:string, languages:{code:string}[], latency_ms:number, model:string}>} transcribe
 *  @property {(o:{model:string, instructions:string, input:string, schema?:{name:string, schema:object}, reasoning_effort?:string, max_output_tokens?:number, service_tier?:string, signal?:AbortSignal, timeoutMs?:number, totalTimeoutMs?:number}) => Promise<{text:string, json:object|null, usage:Usage, latency_ms:number, model:string}>} respond
 */

export class AiError extends Error {
  /**
   * @param {string|{code?:string,message?:string,status?:number|null,retryable?:boolean,cause?:unknown}} [messageOrOpts]
   * @param {{code?:string,status?:number|null,retryable?:boolean,cause?:unknown}} [opts]
   */
  constructor(messageOrOpts = 'AI error', opts = {}) {
    let message = 'AI error';
    let merged = { ...(opts || {}) };
    if (typeof messageOrOpts === 'string') {
      message = messageOrOpts;
    } else if (messageOrOpts && typeof messageOrOpts === 'object') {
      merged = { ...messageOrOpts, ...merged };
      if (merged.message) message = merged.message;
    }
    super(message);
    this.name = 'AiError';
    this.code = merged.code || 'ai_error';
    this.status = merged.status ?? null;
    this.retryable = Boolean(merged.retryable);
    if (merged.cause !== undefined) this.cause = merged.cause;
  }
}

const MIME_BY_EXT = {
  '.wav': 'audio/wav', '.wave': 'audio/wav', '.mp3': 'audio/mpeg',
  '.mp4': 'audio/mp4', '.m4a': 'audio/mp4', '.webm': 'audio/webm',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.flac': 'audio/flac', '.mpeg': 'audio/mpeg', '.mpga': 'audio/mpeg',
};
const MAX_TRANSCRIBE_BYTES = 25 * 1024 * 1024;

function truncate(s, n = 300) {
  const str = String(s ?? '');
  return str.length > n ? str.slice(0, n) : str;
}

function parseRetryAfterMs(headers) {
  try {
    const get = headers?.get?.bind(headers);
    const v = get ? (get('retry-after') ?? get('Retry-After')) : null;
    if (v == null || v === '') return null;
    const secs = Number(v);
    if (Number.isFinite(secs)) return Math.max(0, Math.min(secs * 1000, 30_000));
    const t = Date.parse(v);
    if (Number.isFinite(t)) return Math.max(0, Math.min(t - Date.now(), 30_000));
  } catch { /* ignore */ }
  return null;
}

/**
 * Real OpenAI client (Responses API + audio transcriptions). Never logs keys/bodies.
 * Extra injectable options (`sleepImpl`, `randomImpl`, `backoffMs`) exist for tests;
 * callers using only the contract signature are unaffected.
 * @param {{apiKey:string, baseUrl?:string, fetchImpl?:typeof fetch, timeoutMs?:number, totalTimeoutMs?:number, retries?:number, backoffMs?:number, sleepImpl?:(ms:number,signal?:AbortSignal)=>Promise<void>, randomImpl?:()=>number}} opts
 * @returns {Ai}
 */
export function createAi({
  apiKey,
  baseUrl = 'https://api.openai.com/v1',
  fetchImpl = fetch,
  timeoutMs,
  totalTimeoutMs,
  retries = 2,
  backoffMs = 250,
  sleepImpl,
  randomImpl = Math.random,
} = {}) {
  // Env overrides (AI_TIMEOUT_MS / AI_TOTAL_TIMEOUT_MS) are read in config.js.
  const defaults = resolveAiTimeouts({ timeoutMs, totalTimeoutMs });
  const base = String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  // Never surface the key (or key-shaped strings the API may echo) in errors.
  const redact = (s) => {
    let out = String(s ?? '');
    if (apiKey && String(apiKey).length > 4) out = out.split(String(apiKey)).join('[redacted]');
    return out.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-[redacted]');
  };
  const safeMsg = (s, n = 300) => truncate(redact(s), n);
  const maxRetries = Number.isFinite(retries) ? Math.max(0, Math.floor(retries)) : 2;
  const sleep = sleepImpl || ((ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new AiError('aborted', { code: 'aborted', retryable: false })); return; }
    const onAbort = () => { if (timer) clearTimeout(timer); reject(new AiError('aborted', { code: 'aborted', retryable: false })); };
    // R2-05: Infinity means "no timeout": never schedule it (Node clamps
    // setTimeout(Infinity) to ~1ms, instantly timing out every attempt).
    // A non-finite sleep simply waits until the caller aborts.
    let timer = null;
    if (Number.isFinite(ms) && ms > 0) {
      timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
    } else if (Number.isFinite(ms)) {
      resolve(); return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  }));

  function backoffDelay(attempt, retryAfterMs) {
    if (retryAfterMs != null) return retryAfterMs;
    const exp = backoffMs * (2 ** attempt);
    const jittered = exp * (0.5 + randomImpl() * 0.5); // 50–100% of exponential
    return Math.min(jittered, 30_000);
  }

  function assertKey() {
    if (!apiKey || !String(apiKey).trim()) {
      throw new AiError('missing API key', { code: 'missing_api_key', retryable: false });
    }
  }

  // Identical-clip transcription cache (bounded, in-memory, per client):
  // replays/retries of the same audio bytes + prompt skip a ~1.5–3.5s API
  // round-trip. Keyed by content hash — only the transcript text is kept,
  // never the audio. Disable with AI_TRANSCRIBE_CACHE=0.
  const transcribeCacheOn = process.env.AI_TRANSCRIBE_CACHE !== '0';
  const transcribeCache = new Map();
  const TRANSCRIBE_CACHE_MAX = 16;
  function transcribeCacheKey(bytes, model, prompt, keywords, languages) {
    const h = createHash('sha256');
    h.update(model); h.update('\0');
    h.update(String(prompt ?? '')); h.update('\0');
    h.update(JSON.stringify(keywords ?? null)); h.update('\0');
    h.update(JSON.stringify(languages ?? null)); h.update('\0');
    h.update(bytes);
    return h.digest('hex');
  }

  const isAbortErr = (e) => e?.name === 'AbortError' || e?.code === 'aborted';
  async function readBodyText(res, shouldRethrow) {
    try {
      if (typeof res?.text === 'function') return await res.text();
    } catch (e) { if (shouldRethrow?.(e)) throw e; /* fall through */ }
    try {
      if (typeof res?.json === 'function') {
        const j = await res.json();
        return typeof j === 'string' ? j : JSON.stringify(j);
      }
    } catch (e) { if (shouldRethrow?.(e)) throw e; /* ignore */ }
    return '';
  }

  // Race a promise against an AbortSignal so even a fetch/body that ignores
  // the signal (never settles) cannot hang the caller past the timeout.
  function raceAbort(promise, signal) {
    if (!signal) return promise;
    let onAbort;
    const abortPromise = new Promise((_resolve, reject) => {
      if (signal.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
      onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      signal.addEventListener?.('abort', onAbort, { once: true });
    });
    abortPromise.catch(() => {}); // race subscribes too; avoid stray unhandled rejection
    return Promise.race([promise, abortPromise]).finally(() => {
      if (onAbort) signal.removeEventListener?.('abort', onAbort);
    });
  }

  /**
   * One logical request with retries, bounded by a per-attempt timeout
   * (covering headers AND body read) and a total deadline across retries.
   * `makeRequest(signal)` must return a fetch promise.
   */
  async function requestWithRetry({ makeRequest, externalSignal, timeoutMs: callTimeoutMs, totalTimeoutMs: callTotalMs }) {
    const resolved = resolveAiTimeouts({
      timeoutMs: callTimeoutMs !== undefined ? callTimeoutMs : defaults.timeoutMs,
      totalTimeoutMs: callTotalMs !== undefined ? callTotalMs : defaults.totalTimeoutMs,
    });
    const deadline = resolved.totalTimeoutMs === Infinity ? Infinity : Date.now() + resolved.totalTimeoutMs;
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (externalSignal?.aborted) {
        throw new AiError('aborted', { code: 'aborted', retryable: false });
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new AiError('request timed out', { code: 'timeout', retryable: true, cause: lastErr });
      }
      const attemptMs = Math.min(resolved.timeoutMs, remainingMs);
      const controller = new AbortController();
      let timedOut = false;
      // R2-05: attemptMs is Infinity when timeouts are disabled (explicit
      // Infinity timeout/totalTimeout). setTimeout(Infinity) is clamped to
      // ~1ms by Node, so only schedule a timer for finite budgets.
      const timer = Number.isFinite(attemptMs)
        ? setTimeout(() => { timedOut = true; controller.abort(); }, attemptMs)
        : null;
      const onExternalAbort = () => controller.abort();
      externalSignal?.addEventListener?.('abort', onExternalAbort, { once: true });
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return; cleaned = true;
        clearTimeout(timer);
        externalSignal?.removeEventListener?.('abort', onExternalAbort);
      };
      const shouldRethrow = (e) => timedOut || externalSignal?.aborted || isAbortErr(e);
      try {
        const res = await raceAbort(Promise.resolve().then(() => makeRequest(controller.signal)), controller.signal);
        if (timedOut) throw Object.assign(new Error('timed out'), { name: 'AbortError' });
        if (externalSignal?.aborted) throw new AiError('aborted', { code: 'aborted', retryable: false });
        const status = res?.status ?? (res?.ok ? 200 : 0);
        const ok = typeof res?.ok === 'boolean' ? res.ok : (status >= 200 && status < 300);
        // CR-08: timer stays alive until the body is FULLY read, not just headers.
        const raw = await raceAbort(readBodyText(res, shouldRethrow), controller.signal);
        if (timedOut) throw Object.assign(new Error('timed out'), { name: 'AbortError' });
        if (externalSignal?.aborted) throw new AiError('aborted', { code: 'aborted', retryable: false });
        let data = null;
        if (raw) { try { data = JSON.parse(raw); } catch { data = null; } }
        if (!ok) {
          const apiCode = data?.error?.code || data?.code || null;
          const apiMsg = data?.error?.message || data?.message || raw || `HTTP ${status}`;
          const err = new AiError(safeMsg(apiMsg) || `HTTP ${status}`, {
            code: apiCode ? String(apiCode) : `http_${status}`,
            status,
            retryable: status === 429 || status >= 500,
          });
          err.retryAfterMs = parseRetryAfterMs(res?.headers);
          throw err;
        }
        if (data === null && raw && raw.trim() !== '') {
          return { data: null, raw };
        }
        cleanup();
        return { data, raw };
      } catch (err) {
        cleanup(); // cleared before any backoff sleep — no leaked timers
        let aiErr;
        if (err instanceof AiError && err.code === 'aborted' && !externalSignal?.aborted && timedOut) {
          aiErr = new AiError('request timed out', { code: 'timeout', retryable: true, cause: err });
        } else if (err instanceof AiError) {
          aiErr = err;
        } else if (externalSignal?.aborted) {
          aiErr = new AiError('aborted', { code: 'aborted', retryable: false, cause: err });
        } else if (timedOut || isAbortErr(err)) {
          aiErr = new AiError('request timed out', { code: 'timeout', retryable: true, cause: err });
        } else {
          aiErr = new AiError(safeMsg(err?.message || 'network error'), { code: 'network_error', retryable: true, cause: err });
        }
        lastErr = aiErr;
        if (!aiErr.retryable || attempt >= maxRetries) throw aiErr;
        if (externalSignal?.aborted) throw new AiError('aborted', { code: 'aborted', retryable: false });
        const remainingAfter = deadline - Date.now();
        if (remainingAfter <= 0) throw aiErr.code === 'timeout' ? aiErr : new AiError('request timed out', { code: 'timeout', retryable: true, cause: aiErr });
        // Retry-After / backoff capped at remaining budget; never sleep past deadline.
        const delay = Math.min(backoffDelay(attempt, aiErr.retryAfterMs ?? null), remainingAfter);
        if (delay >= remainingAfter) throw aiErr;
        if (delay > 0) await sleep(delay, externalSignal); // throws 'aborted' if caller aborts
        else if (externalSignal?.aborted) throw new AiError('aborted', { code: 'aborted', retryable: false });
      } finally {
        cleanup();
      }
    }
    throw lastErr || new AiError('request failed', { code: 'ai_error', retryable: true });
  }

  function extractText(data) {
    if (!data || typeof data !== 'object') return '';
    let refusal = null;
    const parts = [];
    if (Array.isArray(data.output)) {
      for (const item of data.output) {
        const contents = Array.isArray(item?.content) ? item.content : [];
        for (const c of contents) {
          if (c?.type === 'refusal') refusal = c.refusal || 'model refused';
          else if (typeof c?.text === 'string') parts.push(c.text);
        }
      }
    }
    if (refusal) throw new AiError(safeMsg(refusal), { code: 'refusal', retryable: false });
    const joined = parts.join('');
    if (typeof data.output_text === 'string' && data.output_text.length > 0) return data.output_text;
    if (joined) return joined;
    return typeof data.output_text === 'string' ? data.output_text : '';
  }

  async function respond(args = {}) {
    assertKey();
    const {
      model, instructions, input, schema,
      reasoning_effort, max_output_tokens, service_tier, signal, timeoutMs, totalTimeoutMs,
    } = args || {};
    if (!model || typeof model !== 'string') {
      throw new AiError('respond requires a model', { code: 'invalid_argument', retryable: false });
    }
    if (input === undefined || input === null || input === '') {
      throw new AiError('respond requires input', { code: 'invalid_argument', retryable: false });
    }
    const started = Date.now();
    const body = { model, input };
    if (instructions !== undefined && instructions !== null && instructions !== '') body.instructions = instructions;
    if (schema) {
      if (!schema.name || !schema.schema || typeof schema.schema !== 'object') {
        throw new AiError('schema requires {name, schema}', { code: 'invalid_argument', retryable: false });
      }
      body.text = { format: { type: 'json_schema', name: schema.name, schema: schema.schema, strict: true } };
    }
    if (reasoning_effort !== undefined && reasoning_effort !== null) body.reasoning = { effort: reasoning_effort };
    if (max_output_tokens !== undefined && max_output_tokens !== null) body.max_output_tokens = max_output_tokens;
    if (service_tier !== undefined && service_tier !== null) body.service_tier = service_tier;

    const { data } = await requestWithRetry({
      externalSignal: signal, timeoutMs, totalTimeoutMs,
      makeRequest: (sig) => fetchImpl(`${base}/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: sig,
      }),
    });

    if (data?.status === 'failed' || data?.error) {
      const e = data?.error || {};
      throw new AiError(safeMsg(e.message || 'response failed'), {
        code: e.code ? String(e.code) : 'api_error', retryable: false,
      });
    }
    if (data?.status === 'incomplete') {
      throw new AiError('response incomplete', { code: 'incomplete', retryable: false });
    }
    const text = extractText(data);
    let json = null;
    if (schema) {
      try { json = JSON.parse(text); } catch (cause) {
        throw new AiError('model output is not valid JSON', { code: 'bad_json', retryable: false, cause });
      }
    }
    return {
      text,
      json,
      usage: {
        input_tokens: Number(data?.usage?.input_tokens ?? data?.usage?.prompt_tokens ?? 0) || 0,
        output_tokens: Number(data?.usage?.output_tokens ?? data?.usage?.completion_tokens ?? 0) || 0,
      },
      latency_ms: Date.now() - started,
      model: data?.model || model,
    };
  }

  async function transcribe(args = {}) {
    assertKey();
    const { filePath, prompt, keywords, languages, signal, timeoutMs, totalTimeoutMs } = args || {};
    if (!filePath || typeof filePath !== 'string') {
      throw new AiError('transcribe requires filePath', { code: 'invalid_argument', retryable: false });
    }
    let bytes;
    try {
      bytes = await readFile(filePath);
    } catch (cause) {
      throw new AiError(safeMsg(cause?.message || 'cannot read audio file'), {
        code: 'file_read_error', retryable: false, cause,
      });
    }
    if (bytes.byteLength > MAX_TRANSCRIBE_BYTES) {
      throw new AiError('audio file exceeds 25 MB limit', { code: 'file_too_large', retryable: false });
    }
    const started = Date.now();
    const mime = MIME_BY_EXT[extname(filePath).toLowerCase()] || 'application/octet-stream';
    const filename = basename(filePath) || 'audio.wav';
    const model = MODELS.transcribe;

    let cacheKey = null;
    if (transcribeCacheOn) {
      cacheKey = transcribeCacheKey(bytes, model, prompt, keywords, languages);
      const hit = transcribeCache.get(cacheKey);
      if (hit) {
        if (signal?.aborted) throw new AiError('aborted', { code: 'aborted', retryable: false });
        return { text: hit.text, languages: hit.languages.map((l) => ({ ...l })), latency_ms: Date.now() - started, model: hit.model };
      }
    }

    const makeForm = () => {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: mime }), filename);
      form.append('model', model);
      if (prompt) form.append('prompt', String(prompt));
      if (Array.isArray(keywords)) for (const k of keywords) form.append('keywords[]', String(k));
      if (Array.isArray(languages)) for (const l of languages) form.append('languages[]', String(l));
      return form;
    };

    const { data } = await requestWithRetry({
      externalSignal: signal, timeoutMs, totalTimeoutMs,
      makeRequest: (sig) => fetchImpl(`${base}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: makeForm(),
        signal: sig,
      }),
    });

    const text = typeof data?.text === 'string' ? data.text : '';
    let langs = [];
    if (Array.isArray(data?.languages)) {
      langs = data.languages
        .map((l) => (typeof l === 'string' ? { code: l } : (l && typeof l.code === 'string' ? { code: l.code } : null)))
        .filter(Boolean);
    } else if (typeof data?.language === 'string' && data.language) {
      langs = [{ code: data.language }];
    }
    const result = { text, languages: langs, latency_ms: Date.now() - started, model: data?.model || model };
    if (cacheKey && text.trim()) {
      transcribeCache.set(cacheKey, { text, languages: langs.map((l) => ({ ...l })), model: result.model });
      while (transcribeCache.size > TRANSCRIBE_CACHE_MAX) {
        transcribeCache.delete(transcribeCache.keys().next().value);
      }
    }
    return result;
  }

  return { transcribe, respond };
}
