// TTS with provider selection (OpenAI | Sarvam), continuous streaming,
// complete-audio LRU cache, and a before-first-byte fallback chain.
// Backward compatible: `synthesize(text) -> Buffer` (MP3) is unchanged for
// existing callers/tests. New: `synthesizeStream(text, {signal, onMeta})`
// yields Uint8Array chunks as the provider produces them (first chunk is
// yielded as soon as it exists — nothing waits for the whole file).
// Privacy: API keys are resolved at call time from explicit options or key
// files, are sent only in provider auth headers, and are never logged or
// echoed in errors. Caller text goes only in the JSON body, never headers.
import { createHash } from 'node:crypto';
import { loadApiKey } from '../lib/config.js';
import { createSarvamProvider, loadSarvamApiKey, SarvamTtsError } from './tts-sarvam.js';
import { TTS_DELIVERY } from './persona.js';

// Persona v2 delivery wiring: OpenAI instructions default to the playful
// preset from persona.js; TTS_INSTRUCTIONS (env, at import or via the
// provider `env`/`instructions` opt) overrides it.
export const TTS_INSTRUCTIONS = (typeof process.env.TTS_INSTRUCTIONS === 'string' && process.env.TTS_INSTRUCTIONS.trim())
  ? process.env.TTS_INSTRUCTIONS.trim() : TTS_DELIVERY.openai.instructions;
export class TtsError extends Error {
  constructor(message = 'tts_unavailable') { super(message); this.name = 'TtsError'; this.code = 'tts_unavailable'; this.status = 503; }
}

function envInt(name, dflt, env = process.env) {
  const raw = env?.[name];
  const v = Number(raw);
  return raw !== undefined && String(raw).trim() !== '' && Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt;
}
function envStr(name, dflt, env = process.env) {
  const v = typeof env?.[name] === 'string' ? env[name].trim() : '';
  return v || dflt;
}

// ---------- generic streaming helpers (shared by providers below) ----------
function raceAbort(promise, controller) {
  if (!controller?.signal) return promise;
  const sig = controller.signal;
  let onAbort;
  const p = Promise.resolve(promise);
  p.catch(() => {});
  const abortP = new Promise((_, reject) => {
    if (sig.aborted) { reject(new TtsError()); return; }
    onAbort = () => reject(new TtsError());
    sig.addEventListener('abort', onAbort, { once: true });
  });
  abortP.catch(() => {});
  return Promise.race([p, abortP]).finally(() => { if (onAbort) sig.removeEventListener?.('abort', onAbort); });
}

async function* iterateBody(res, controller) {
  const body = res?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    try {
      for (;;) {
        if (controller.signal.aborted) throw new TtsError();
        let out;
        try { out = await raceAbort(reader.read(), controller); }
        catch (e) { try { reader.cancel().catch(() => {}); } catch { /* ignore */ } throw e instanceof TtsError ? e : new TtsError(); }
        if (out.done) break;
        if (out.value && out.value.length) yield out.value instanceof Uint8Array ? out.value : new Uint8Array(out.value);
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    return;
  }
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) {
      if (controller.signal.aborted) throw new TtsError();
      if (chunk && chunk.length) yield chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    }
    return;
  }
  if (typeof res?.arrayBuffer === 'function') {
    const buf = new Uint8Array(await raceAbort(res.arrayBuffer(), controller));
    if (buf.length) yield buf;
    return;
  }
  throw new TtsError();
}

// ---------- OpenAI provider (internal factory, same shape as Sarvam) ----------
function createOpenAiProvider({
  apiKey, baseUrl, fetchImpl = fetch, model, voice, instructions,
  streamFormat, env = process.env,
} = {}) {
  const base = String(baseUrl || env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const mdl = String(model || env.TTS_MODEL || TTS_DELIVERY.openai.model).trim() || TTS_DELIVERY.openai.model;
  const vc = String(voice || env.TTS_VOICE || 'marin').trim() || 'marin';
  const fmtRaw = String(streamFormat || env.TTS_STREAM_FORMAT || 'pcm').trim().toLowerCase();
  const allowed = new Set(['pcm', 'aac', 'opus', 'mp3', 'wav', 'flac']);
  const fmt = allowed.has(fmtRaw) ? fmtRaw : 'pcm';
  const CT = { pcm: 'audio/pcm', aac: 'audio/aac', opus: 'audio/opus', mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac' };
  const streamMeta = {
    provider: 'openai', model: mdl, voice: vc, codec: fmt,
    contentType: CT[fmt], sampleRate: fmt === 'pcm' ? 24000 : undefined, channels: fmt === 'pcm' ? 1 : undefined,
  };
  const bufferMeta = { provider: 'openai', model: mdl, voice: vc, codec: 'mp3', contentType: 'audio/mpeg', sampleRate: undefined };
  const envInstr = (typeof env?.TTS_INSTRUCTIONS === 'string' && env.TTS_INSTRUCTIONS.trim()) ? env.TTS_INSTRUCTIONS.trim() : null;
  const instr = instructions !== undefined ? instructions : (envInstr ?? TTS_INSTRUCTIONS);

  async function resolveKey() {
    if (apiKey) return apiKey;
    try { return loadApiKey({ env }) || null; } catch { return null; }
  }
  function bodyFor(text, format) {
    const body = { model: mdl, voice: vc, input: String(text).slice(0, 4096), response_format: format };
    if (instr) body.instructions = instr;
    return body;
  }
  async function open(path, text, format, signal) {
    const key = await resolveKey();
    if (!key && fetchImpl === fetch) throw new TtsError();
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key || ''}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyFor(text, format)),
        signal,
      });
    } catch { throw new TtsError(); }
    if (!res?.ok) throw new TtsError();
    return res;
  }
  return {
    name: 'openai', model: mdl, voice: vc, streamMeta, bufferMeta,
    // Delivery params are part of the identity: changing instructions must
    // never serve audio synthesized under the old delivery.
    cacheScope: `openai|${mdl}|${vc}|${instr || ''}`,
    openStream: (text, { signal } = {}) => open('/audio/speech', text, fmt, signal),
    openBuffer: (text, { signal } = {}) => open('/audio/speech', text, 'mp3', signal),
  };
}

export function createTts(opts = {}) {
  const env = opts.env || process.env;
  const fetchImpl = opts.fetchImpl || fetch;
  const sarvamFetch = opts.sarvamFetchImpl || fetchImpl;
  const timeoutMs = opts.timeoutMs ?? envInt('TTS_TIMEOUT_MS', 6000, env);
  const firstByteMsDefault = opts.firstByteTimeoutMs ?? envInt('TTS_FIRST_BYTE_TIMEOUT_MS', 5000, env);
  const streamTotalMs = opts.streamTimeoutMs ?? envInt('TTS_STREAM_TIMEOUT_MS', 20000, env);
  const sarvamBudgetMs = opts.sarvamFirstByteBudgetMs ?? envInt('SARVAM_FIRST_BYTE_BUDGET_MS', 1500, env);
  const maxEntries = opts.maxEntries ?? envInt('TTS_CACHE_MAX_ENTRIES', 200, env);
  const maxBytes = opts.maxBytes ?? envInt('TTS_CACHE_MAX_BYTES', 32 * 1024 * 1024, env);

  const openai = opts.openaiProvider || createOpenAiProvider({
    apiKey: opts.apiKey || opts.openaiApiKey,
    baseUrl: opts.baseUrl || opts.openaiBaseUrl,
    fetchImpl,
    model: opts.model || opts.openaiModel,
    voice: opts.voice || opts.openaiVoice,
    instructions: opts.instructions,
    streamFormat: opts.streamFormat,
    env,
  });
  const sarvam = opts.sarvamProvider || createSarvamProvider({
    apiKey: opts.sarvamApiKey,
    apiKeyFile: opts.sarvamApiKeyFile,
    fetchImpl: sarvamFetch,
    baseUrl: opts.sarvamBaseUrl,
    model: opts.sarvamModel,
    speaker: opts.sarvamSpeaker,
    languageCode: opts.sarvamLanguageCode || opts.sarvamLang,
    pace: opts.sarvamPace,
    pitch: opts.sarvamPitch,
    codec: opts.sarvamCodec,
    sampleRate: opts.sarvamSampleRate,
    env,
  });

  const cache = new Map(); // key -> {buf, meta, textHash}
  const inflight = new Map();
  let cacheBytes = 0;

  const textHashOf = (text) => createHash('sha256').update(String(text)).digest('hex');
  function keyFor(provider, meta, text) {
    return createHash('sha256').update(`${provider.cacheScope}|${meta.codec}|${meta.sampleRate || ''}|${text}`).digest('hex');
  }
  function getCached(key) {
    const v = cache.get(key); if (!v) return null;
    cache.delete(key); cache.set(key, v); return v;
  }
  function putCache(key, buf, meta, textHash) {
    if (!buf || !buf.length) return;
    if (cache.has(key)) cacheBytes -= cache.get(key).buf.length;
    cache.set(key, { buf: Buffer.from(buf), meta, textHash });
    cacheBytes += buf.length;
    while ((cache.size > maxEntries || cacheBytes > maxBytes) && cache.size > 0) {
      const [k, v] = cache.entries().next().value; cache.delete(k); cacheBytes -= v.buf.length;
    }
  }

  function sarvamConfigured() {
    if (opts.sarvamProvider || opts.sarvamApiKey) return true;
    try { return !!loadSarvamApiKey({ env }); } catch { return false; }
  }
  function providerMode() {
    // Explicit choice (opts.provider / TTS_PROVIDER) always wins. Unset ⇒
    // `auto` (Sarvam first within its first-byte budget, then OpenAI) ONLY
    // when a Sarvam key is configured; otherwise `openai` so a default
    // deployment never depends on Sarvam being set up.
    const explicit = String(opts.provider || (typeof env?.TTS_PROVIDER === 'string' ? env.TTS_PROVIDER : '')).trim().toLowerCase();
    if (explicit) return explicit === 'sarvam' || explicit === 'auto' ? explicit : 'openai';
    return sarvamConfigured() ? 'auto' : 'openai';
  }
  function orderedProviders() {
    const mode = providerMode();
    if (mode === 'sarvam') return [sarvam];
    if (mode === 'auto') return [sarvam, openai];
    return [openai];
  }
  function primaryProvider() { return orderedProviders()[0]; }

  /** Stream chunks until abort/timeout; onMeta fires right before chunk #1. */
  async function* streamChunks(provider, text, { signal, onMeta, firstByteMs, totalMs, meta }) {
    const controller = new AbortController();
    let timedOut = false;
    const onExternal = () => controller.abort();
    if (signal) {
      if (signal.aborted) throw new TtsError();
      signal.addEventListener?.('abort', onExternal, { once: true });
    }
    const firstTimer = setTimeout(() => { timedOut = true; controller.abort(); }, firstByteMs);
    firstTimer.unref?.();
    const totalTimer = setTimeout(() => { timedOut = true; controller.abort(); }, totalMs);
    totalTimer.unref?.();
    let first = true;
    try {
      let res;
      try { res = await raceAbort(provider.openStream(text, { signal: controller.signal }), controller); }
      catch (e) { throw e instanceof TtsError ? e : new TtsError(); }
      const it = iterateBody(res, controller);
      for (;;) {
        let step;
        try { step = await it.next(); }
        catch (e) { throw e instanceof TtsError ? e : new TtsError(); }
        if (step.done) break;
        if (first) {
          first = false;
          clearTimeout(firstTimer);
          onMeta?.(meta);
        }
        yield step.value;
        if (controller.signal.aborted) throw new TtsError();
      }
      if (first) throw new TtsError(); // empty stream
    } finally {
      clearTimeout(firstTimer); clearTimeout(totalTimer);
      if (signal) signal.removeEventListener?.('abort', onExternal);
      try { controller.abort(); } catch { /* ignore */ }
    }
  }

  async function* synthesizeStream(text, { signal, onMeta } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw new TtsError();
    if (signal?.aborted) throw new TtsError();
    const th = textHashOf(clean);
    const mode = providerMode();
    const providers = orderedProviders();
    // Instant cache hits first (Sarvam cache preferred in auto mode).
    for (const p of providers) {
      const hit = getCached(keyFor(p, p.streamMeta, clean));
      if (hit) { onMeta?.(hit.meta); yield new Uint8Array(hit.buf); return; }
    }
    let lastErr = null;
    for (const p of providers) {
      const isSarvamAuto = mode === 'auto' && p === sarvam;
      const firstByteMs = isSarvamAuto ? Math.min(firstByteMsDefault, sarvamBudgetMs) : firstByteMsDefault;
      let yielded = false;
      const accumulated = [];
      let gen = null;
      try {
        gen = streamChunks(p, clean, {
          signal, firstByteMs, totalMs: streamTotalMs, meta: p.streamMeta,
          onMeta: (m) => { if (!yielded) onMeta?.(m); },
        });
        for (;;) {
          const step = await gen.next();
          if (step.done) break;
          yielded = true;
          accumulated.push(Buffer.from(step.value));
          yield step.value;
          if (signal?.aborted) throw new TtsError();
        }
        putCache(keyFor(p, p.streamMeta, clean), Buffer.concat(accumulated), p.streamMeta, th);
        return;
      } catch (e) {
        if (signal?.aborted) throw new TtsError();
        if (yielded) throw e instanceof TtsError ? e : new TtsError();
        lastErr = e instanceof TtsError ? e : new TtsError();
        // Before-first-byte failure only: safe to switch codec/provider.
        continue;
      } finally {
        // Cancellation/disconnect: returning the inner generator runs its
        // finally, which aborts the upstream fetch (frees the provider).
        if (gen) { try { await gen.return(); } catch { /* already finished */ } }
      }
    }
    throw lastErr || new TtsError();
  }

  async function collectBuffer(provider, text, { signal } = {}) {
    const controller = new AbortController();
    const onExternal = () => controller.abort();
    if (signal) {
      if (signal.aborted) throw new TtsError();
      signal.addEventListener?.('abort', onExternal, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs); timer.unref?.();
    try {
      let res;
      try { res = await raceAbort(provider.openBuffer(text, { signal: controller.signal }), controller); }
      catch (e) { throw e instanceof TtsError ? e : new TtsError(); }
      const parts = [];
      const it = iterateBody(res, controller);
      for (;;) {
        let step;
        try { step = await it.next(); }
        catch (e) { throw e instanceof TtsError ? e : new TtsError(); }
        if (step.done) break;
        parts.push(Buffer.from(step.value));
      }
      const buf = Buffer.concat(parts);
      if (!buf.length) throw new TtsError();
      return buf;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener?.('abort', onExternal);
      try { controller.abort(); } catch { /* ignore */ }
    }
  }

  async function synthesize(text, { signal } = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw new TtsError();
    const th = textHashOf(clean);
    for (const p of orderedProviders()) {
      const hit = getCached(keyFor(p, p.bufferMeta, clean));
      if (hit) return hit.buf;
    }
    const mode = providerMode();
    const primary = primaryProvider();
    const dedupKey = `${mode}|${th}`;
    if (inflight.has(dedupKey)) return inflight.get(dedupKey);
    const p = (async () => {
      let lastErr = null;
      for (const provider of orderedProviders()) {
        try {
          const buf = await collectBuffer(provider, clean, { signal });
          putCache(keyFor(provider, provider.bufferMeta, clean), buf, provider.bufferMeta, th);
          return buf;
        } catch (e) {
          if (signal?.aborted) throw new TtsError();
          lastErr = e instanceof TtsError ? e : new TtsError();
        }
      }
      throw lastErr || new TtsError();
    })();
    inflight.set(dedupKey, p);
    try { return await p; } finally { inflight.delete(dedupKey); }
  }

  return {
    synthesize,
    synthesizeStream,
    evictText(text) {
      const th = textHashOf(String(text || ''));
      for (const [k, v] of [...cache.entries()]) if (v.textHash === th) { cache.delete(k); cacheBytes -= v.buf.length; }
    },
    cacheSize: () => cache.size,
    clear() { cache.clear(); cacheBytes = 0; },
    providerMode,
    getStreamMeta: () => ({ ...primaryProvider().streamMeta }),
    getBufferMeta: () => ({ ...primaryProvider().bufferMeta }),
    meta: () => ({
      providerMode: providerMode(),
      stream: { ...primaryProvider().streamMeta },
      buffer: { ...primaryProvider().bufferMeta },
      openai: { ...openai.streamMeta },
      sarvam: { ...sarvam.streamMeta },
    }),
  };
}

export { createOpenAiProvider, loadSarvamApiKey, SarvamTtsError };
