// Bearer-token auth with constant-time comparison.
import { createHash, timingSafeEqual } from 'node:crypto';

export const MIN_TOKEN_LENGTH = 8;

export function assertValidAdminToken(token) {
  if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `ADMIN_TOKEN is required and must be at least ${MIN_TOKEN_LENGTH} characters long. Refusing to start.`,
    );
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
