import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

/**
 * Load the OpenAI API key. Never logs the key.
 * Order: trimmed OPENAI_API_KEY env, else file at OPENAI_API_KEY_FILE
 * (default `secrets/openai_api_key`, relative to `cwd`).
 * @param {{env?: Record<string,string|undefined>, cwd?: string}} [opts]
 * @returns {string|null} trimmed key, or null if absent/empty
 */
export function loadApiKey({ env = process.env, cwd = process.cwd() } = {}) {
  const fromEnv = typeof env?.OPENAI_API_KEY === 'string' ? env.OPENAI_API_KEY.trim() : '';
  if (fromEnv) return fromEnv;

  const file = (typeof env?.OPENAI_API_KEY_FILE === 'string' && env.OPENAI_API_KEY_FILE.trim())
    ? env.OPENAI_API_KEY_FILE.trim()
    : 'secrets/openai_api_key';
  const path = isAbsolute(file) ? file : join(cwd || process.cwd(), file);

  try {
    const content = readFileSync(path, 'utf8').trim();
    if (!content) return null;
    // Key files hold a single token; if extra lines/words exist, take the first token.
    const token = content.split(/\s+/)[0];
    return token ? token : null;
  } catch {
    return null;
  }
}

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_TOTAL_TIMEOUT_MS = 90_000;

function parseTimeoutMs(value, fallback) {
  if (value === Infinity) return Infinity;
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * Resolve AI timeouts. Explicit options win; otherwise env overrides are read
 * here (config only — ai.js/tests do not read process.env directly):
 * AI_TIMEOUT_MS (per attempt, default 60s), AI_TOTAL_TIMEOUT_MS (all retries,
 * default 90s). Invalid/non-positive values fall back to the defaults.
 * @param {{env?:Record<string,string|undefined>, timeoutMs?:number, totalTimeoutMs?:number}} [opts]
 * @returns {{timeoutMs:number, totalTimeoutMs:number}}
 */
export function resolveAiTimeouts({ env = process.env, timeoutMs, totalTimeoutMs } = {}) {
  return {
    timeoutMs: timeoutMs !== undefined
      ? parseTimeoutMs(timeoutMs, DEFAULT_TIMEOUT_MS)
      : parseTimeoutMs(env?.AI_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    totalTimeoutMs: totalTimeoutMs !== undefined
      ? parseTimeoutMs(totalTimeoutMs, DEFAULT_TOTAL_TIMEOUT_MS)
      : parseTimeoutMs(env?.AI_TOTAL_TIMEOUT_MS, DEFAULT_TOTAL_TIMEOUT_MS),
  };
}
