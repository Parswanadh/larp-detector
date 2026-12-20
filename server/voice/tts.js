// OpenAI TTS with in-memory LRU cache. Never logs keys/text bodies at info level.
import { createHash } from 'node:crypto';

export const TTS_INSTRUCTIONS = 'Speak casually like a laid-back nightclub bouncer: friendly, unhurried, a little playful.';
export class TtsError extends Error {
  constructor(message = 'tts_unavailable') { super(message); this.name = 'TtsError'; this.code = 'tts_unavailable'; this.status = 503; }
}
function envInt(name, dflt) { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt; }

export function createTts({
  apiKey,
  baseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
  fetchImpl = fetch,
  model = process.env.TTS_MODEL || 'gpt-4o-mini-tts',
  voice = process.env.TTS_VOICE || 'marin',
  timeoutMs = envInt('TTS_TIMEOUT_MS', 6000),
  instructions = TTS_INSTRUCTIONS,
  maxEntries = envInt('TTS_CACHE_MAX_ENTRIES', 200),
  maxBytes = envInt('TTS_CACHE_MAX_BYTES', 32 * 1024 * 1024),
} = {}) {
  const cache = new Map(); // key -> Buffer (insertion order = LRU)
  const inflight = new Map();
  let cacheBytes = 0;

  function keyFor(text) { return createHash('sha256').update(`${model}|${voice}|${text}`).digest('hex'); }
  function getCached(key) {
    const v = cache.get(key); if (!v) return null;
    cache.delete(key); cache.set(key, v); return v;
  }
  function putCache(key, buf) {
    if (cache.has(key)) cacheBytes -= cache.get(key).length;
    cache.set(key, buf); cacheBytes += buf.length;
    while ((cache.size > maxEntries || cacheBytes > maxBytes) && cache.size > 0) {
      const [k, v] = cache.entries().next().value; cache.delete(k); cacheBytes -= v.length;
    }
  }
  async function resolveKey() {
    if (apiKey) return apiKey;
    try { const cfg = await import('../lib/config.js'); return cfg.loadApiKey ? cfg.loadApiKey() : null; } catch { return null; }
  }
  async function synthesize(text) {
    const clean = String(text || '').trim();
    if (!clean) throw new TtsError();
    const key = keyFor(clean);
    const hit = getCached(key); if (hit) return hit;
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      const keyVal = await resolveKey();
      if (!keyVal && fetchImpl === fetch) throw new TtsError();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs); timer.unref?.();
      try {
        const body = { model, voice, input: clean.slice(0, 4096), response_format: 'mp3' };
        if (instructions) body.instructions = instructions;
        const resP = fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/audio/speech`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${keyVal || ''}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body), signal: controller.signal,
        });
        const abortP = new Promise((_, rej) => controller.signal.addEventListener('abort', () => rej(new TtsError()), { once: true }));
        let res;
        try { res = await Promise.race([resP, abortP]); } catch { throw new TtsError(); }
        if (!res.ok) throw new TtsError();
        let buf;
        try {
          const arrP = res.arrayBuffer();
          buf = Buffer.from(await Promise.race([arrP, abortP]));
        } catch { throw new TtsError(); }
        if (!buf.length) throw new TtsError();
        putCache(key, buf);
        return buf;
      } finally { clearTimeout(timer); }
    })();
    inflight.set(key, p);
    try { return await p; } finally { inflight.delete(key); }
  }
  return {
    synthesize,
    evictText(text) { const k = keyFor(String(text || '')); const v = cache.get(k); if (v) { cache.delete(k); cacheBytes -= v.length; } },
    cacheSize: () => cache.size,
    clear() { cache.clear(); cacheBytes = 0; },
  };
}
