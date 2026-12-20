// In-memory per-IP rate limiter (sliding-window log, CR-12) for public routes.
// Stores only ACCEPTED hit timestamps per key, so a bucket holds at most
// `limit` entries and rejected floods cannot grow memory. A hit stays in
// the window while now - ts <= windowMs (so any windowMs-wide span, inclusive
// of both ends, holds at most `limit` accepts — no 2x boundary burst, CR-12).
import { isIP } from 'node:net';

const MAX_BUCKETS = 10_000;

function dropOldTimes(times, windowMs, now) {
  const cutoff = now - windowMs;
  let i = 0;
  while (i < times.length && times[i] < cutoff) i += 1;
  if (i) times.splice(0, i);
}

export class RateLimiter {
  constructor({ limit = 120, windowMs = 60_000, globalLimit } = {}) {
    this.limit = limit; this.windowMs = windowMs;
    // SV-08: IP-independent global ceiling (accepted hits across ALL keys in
    // the window). Defaults to 10x the per-IP limit, overridable per-limiter
    // via opts.globalLimit or for every limiter via env
    // GLOBAL_EXPENSIVE_RATE_LIMIT (see docs/DEPLOY.md). Rotating forged
    // CF-Connecting-IP values therefore cannot mint unlimited fresh buckets:
    // they still collide with this ceiling.
    const envGlobal = Number(process.env.GLOBAL_EXPENSIVE_RATE_LIMIT);
    this.globalLimit = globalLimit ??
      (Number.isFinite(envGlobal) && envGlobal > 0 ? Math.floor(envGlobal) : Math.max(1, Math.floor(limit) * 10));
    this.buckets = new Map(); // key -> {times: number[]} accepted timestamps, ascending
    this._globalTimes = []; // accepted timestamps across all keys, ascending, <= globalLimit entries
    this.timer = null;
    this._lastPrune = 0;
  }
  _dropOld(b, now) { dropOldTimes(b.times, this.windowMs, now); }
  check(key, now = Date.now()) {
    // Full-map prune at most once/second (a scan per request is O(n) amplifier
    // under many-IP floods); hard cap sheds oldest buckets beyond MAX_BUCKETS.
    if (now - this._lastPrune >= 1000) { this.prune(now); this._lastPrune = now; }
    if (this.buckets.size >= MAX_BUCKETS && !this.buckets.has(key)) {
      this.prune(now);
      while (this.buckets.size >= MAX_BUCKETS) {
        const oldest = this.buckets.keys().next().value;
        if (oldest === undefined) break;
        this.buckets.delete(oldest);
      }
    }
    let b = this.buckets.get(key);
    if (!b) { b = { times: [] }; this.buckets.set(key, b); }
    this._dropOld(b, now);
    dropOldTimes(this._globalTimes, this.windowMs, now);
    if (b.times.length >= this.limit) {
      const oldest = b.times[0];
      const waitMs = oldest === undefined ? this.windowMs : oldest + this.windowMs - now;
      return { ok: false, retryAfter: Math.max(1, Math.ceil(waitMs / 1000)) };
    }
    if (this._globalTimes.length >= this.globalLimit) {
      const oldestG = this._globalTimes[0];
      const waitMsG = oldestG === undefined ? this.windowMs : oldestG + this.windowMs - now;
      return { ok: false, retryAfter: Math.max(1, Math.ceil(waitMsG / 1000)) };
    }
    b.times.push(now);
    this._globalTimes.push(now);
    return { ok: true, retryAfter: 0 };
  }
  prune(now = Date.now()) {
    for (const [k, b] of this.buckets) {
      this._dropOld(b, now);
      if (!b.times.length) this.buckets.delete(k);
    }
    dropOldTimes(this._globalTimes, this.windowMs, now);
  }
  start(intervalMs = 60_000) {
    this.stop();
    this.timer = setInterval(() => this.prune(), intervalMs);
    this.timer.unref?.();
    return this;
  }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
}

// SV-08: validate/normalise an IP literal. Returns the canonical-ish string
// (IPv4-mapped IPv6 unwrapped to IPv4, IPv6 lower-cased) or null for anything
// that is not a bare IP literal (hostnames, bracketed forms, comma lists,
// whitespace/injection junk, out-of-range octets).
export function normalizeIp(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > 64 || /[\s,[\];'"<>\\/]/.test(v)) return null;
  const s = v.toLowerCase();
  if (s.startsWith('::ffff:')) {
    const rest = s.slice('::ffff:'.length);
    if (isIP(rest) === 4) return rest;
  }
  return isIP(s) ? s : null;
}

const LOOPBACK = new Set(['127.0.0.1', '::1']);
// The server binds to localhost only, so a loopback peer is the Cloudflare tunnel (cloudflared).
// Only then do we trust CF-Connecting-IP / X-Forwarded-For; otherwise a remote client could spoof its bucket.
// SV-08: even from loopback, the header value must be a real IP literal
// (normalised) — arbitrary strings no longer mint buckets — and RateLimiter's
// global ceiling caps the total regardless of rotation.
export function clientIp(req) {
  const rawPeer = req.socket?.remoteAddress || 'unknown';
  const peer = normalizeIp(rawPeer) || rawPeer;
  if (LOOPBACK.has(peer) || LOOPBACK.has(rawPeer)) {
    const cf = normalizeIp(req.headers?.['cf-connecting-ip']);
    if (cf) return cf;
    const xffFirst = String(req.headers?.['x-forwarded-for'] || '').split(',')[0];
    const xff = normalizeIp(xffFirst);
    if (xff) return xff;
  }
  return peer;
}

// SV-01 helper: per-IP admin-auth failure throttle with lockout.
// Usage (integrator wires it into the admin gates — see status/defect-fix.md):
//   const lock = authLimiter.check(clientIp(req));
//   if (!lock.ok) { res.setHeader('Retry-After', String(lock.retryAfter)); throw 429 rate_limited; }
//   if (!isAuthorized(req, token)) { const rl = authLimiter.recordFailure(clientIp(req));
//     if (!rl.ok) { res.setHeader('Retry-After', String(rl.retryAfter)); throw 429 rate_limited; } throw 401; }
//   authLimiter.reset(clientIp(req));
// After `max` failures inside `windowMs` the key locks for `lockMs`;
// failures during a lock do not extend it. Memory is bounded (10k keys,
// pruned). All methods accept an explicit `now` for tests.
export function createAuthFailureLimiter({ max = 10, windowMs = 60_000, lockMs = 300_000 } = {}) {
  const buckets = new Map(); // key -> {times: number[], lockedUntil: number}
  const drop = (b, now) => dropOldTimes(b.times, windowMs, now);
  function prune(now = Date.now()) {
    for (const [k, b] of buckets) {
      drop(b, now);
      if (b.lockedUntil && b.lockedUntil <= now) b.lockedUntil = 0;
      if (!b.lockedUntil && !b.times.length) buckets.delete(k);
    }
  }
  function ensure(key, now) {
    let b = buckets.get(key);
    if (b) return b;
    if (buckets.size >= MAX_BUCKETS) {
      prune(now);
      while (buckets.size >= MAX_BUCKETS) {
        const oldest = buckets.keys().next().value;
        if (oldest === undefined) break;
        buckets.delete(oldest);
      }
    }
    b = { times: [], lockedUntil: 0 };
    buckets.set(key, b);
    return b;
  }
  function state(b, now) {
    if (b.lockedUntil > now) return { ok: false, retryAfter: Math.max(1, Math.ceil((b.lockedUntil - now) / 1000)) };
    return { ok: true, retryAfter: 0 };
  }
  return {
    buckets,
    check(key, now = Date.now()) {
      const b = buckets.get(key);
      if (!b) return { ok: true, retryAfter: 0 };
      drop(b, now);
      if (b.lockedUntil && b.lockedUntil <= now) { b.lockedUntil = 0; b.times.length = 0; }
      return state(b, now);
    },
    recordFailure(key, now = Date.now()) {
      const b = ensure(key, now);
      if (b.lockedUntil > now) return state(b, now); // no extension while locked
      if (b.lockedUntil) { b.lockedUntil = 0; b.times.length = 0; }
      drop(b, now);
      b.times.push(now);
      if (b.times.length >= max) {
        b.lockedUntil = now + lockMs;
        b.times.length = 0;
      }
      return state(b, now);
    },
    reset(key) { buckets.delete(key); },
    clear() { buckets.clear(); },
    prune,
  };
}
