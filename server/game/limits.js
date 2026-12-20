// In-memory per-IP rate limiter (sliding-window log, CR-12) for public routes.
// Stores only ACCEPTED hit timestamps per key, so a bucket holds at most
// `limit` entries and rejected floods cannot grow memory. A hit stays in
// the window while now - ts <= windowMs (so any windowMs-wide span, inclusive
// of both ends, holds at most `limit` accepts — no 2x boundary burst, CR-12).
const MAX_BUCKETS = 10_000;
export class RateLimiter {
  constructor({ limit = 120, windowMs = 60_000 } = {}) {
    this.limit = limit; this.windowMs = windowMs;
    this.buckets = new Map(); // key -> {times: number[]} accepted timestamps, ascending
    this.timer = null;
    this._lastPrune = 0;
  }
  _dropOld(b, now) {
    const cutoff = now - this.windowMs;
    let i = 0;
    while (i < b.times.length && b.times[i] < cutoff) i += 1;
    if (i) b.times.splice(0, i);
  }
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
    if (b.times.length >= this.limit) {
      const oldest = b.times[0];
      const waitMs = oldest === undefined ? this.windowMs : oldest + this.windowMs - now;
      return { ok: false, retryAfter: Math.max(1, Math.ceil(waitMs / 1000)) };
    }
    b.times.push(now);
    return { ok: true, retryAfter: 0 };
  }
  prune(now = Date.now()) {
    for (const [k, b] of this.buckets) {
      this._dropOld(b, now);
      if (!b.times.length) this.buckets.delete(k);
    }
  }
  start(intervalMs = 60_000) {
    this.stop();
    this.timer = setInterval(() => this.prune(), intervalMs);
    this.timer.unref?.();
    return this;
  }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
}
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
// The server binds to localhost only, so a loopback peer is the Cloudflare tunnel (cloudflared).
// Only then do we trust CF-Connecting-IP / X-Forwarded-For; otherwise a remote client could spoof its bucket.
export function clientIp(req) {
  const peer = req.socket?.remoteAddress || 'unknown';
  if (LOOPBACK.has(peer)) {
    const cf = String(req.headers?.['cf-connecting-ip'] || '').trim();
    if (cf && cf.length <= 64) return cf;
    const xff = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff && xff.length <= 64) return xff;
  }
  return peer;
}
