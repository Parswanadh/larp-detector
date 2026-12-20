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
