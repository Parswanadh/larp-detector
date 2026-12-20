// Bearer-token auth with constant-time comparison.
import { createHash, timingSafeEqual } from 'node:crypto';

export const MIN_TOKEN_LENGTH = 8;
// SEC-13 (additive hardening): configured tokens below this still work in
// normal mode (contract/test compatibility) but warn loudly at startup, and
// are refused outright in production / STRICT_SECURITY=1 mode.
export const RECOMMENDED_TOKEN_LENGTH = 24;

export function isStrictSecurity(env = process.env) {
  return env?.STRICT_SECURITY === '1' || env?.NODE_ENV === 'production';
}

let _shortTokenWarned = false;

export function assertValidAdminToken(token, opts = {}) {
  if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `ADMIN_TOKEN is required and must be at least ${MIN_TOKEN_LENGTH} characters long. Refusing to start.`,
    );
  }
  const strict = typeof opts.strict === 'boolean' ? opts.strict : isStrictSecurity(opts.env ?? process.env);
  if (token.length < RECOMMENDED_TOKEN_LENGTH) {
    if (strict) {
      throw new Error(
        `ADMIN_TOKEN must be at least ${RECOMMENDED_TOKEN_LENGTH} characters long when NODE_ENV=production or STRICT_SECURITY=1 (SEC-13). Refusing to start.`,
      );
    }
    if (!_shortTokenWarned) {
      _shortTokenWarned = true;
      const warn = opts.warn ?? console.warn;
      // Length only — never print the token itself.
      warn(`[security] WARNING: ADMIN_TOKEN is only ${token.length} characters (< ${RECOMMENDED_TOKEN_LENGTH} recommended, >=32 random chars advised — SEC-13). It is still accepted, but set a longer token; with STRICT_SECURITY=1 or NODE_ENV=production a token this short refuses to start.`);
    }
  }
}

const digest = (s) => createHash('sha256').update(s, 'utf8').digest();

/** Constant-time string equality (hashes first so lengths never leak). */
export function safeEqual(a, b) {
  return timingSafeEqual(digest(a), digest(b));
}

export function extractBearer(req) {
  const header = req.headers['authorization'];
  if (typeof header !== 'string') return null;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return m ? m[1] : null;
}

export function isAuthorized(req, adminToken) {
  const presented = extractBearer(req);
  if (presented === null) return false;
  return safeEqual(presented, adminToken);
}
