// In-memory per-IP rate limiter (fixed window) for public routes.
export class RateLimiter {
  constructor({ limit = 120, windowMs = 60_000 } = {}) {
    this.limit = limit; this.windowMs = windowMs;
    this.buckets = new Map(); // key -> {start, count}
    this.timer = null;
  }
  check(key, now = Date.now()) {
    this.prune(now);
    let b = this.buckets.get(key);
    if (!b || now - b.start >= this.windowMs) {
      b = { start: now, count: 0 }; this.buckets.set(key, b);
    }
    b.count += 1;
    if (b.count > this.limit) {
      const retryAfter = Math.max(1, Math.ceil((b.start + this.windowMs - now) / 1000));
      return { ok: false, retryAfter };
    }
    return { ok: true, retryAfter: 0 };
  }
  prune(now = Date.now()) {
    for (const [k, b] of this.buckets) if (now - b.start >= this.windowMs) this.buckets.delete(k);
  }
  start(intervalMs = 60_000) {
    this.stop();
    this.timer = setInterval(() => this.prune(), intervalMs);
    this.timer.unref?.();
    return this;
  }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
}
export function clientIp(req) {
  return req.socket?.remoteAddress || req.headers?.['x-forwarded-for'] || 'unknown';
}
