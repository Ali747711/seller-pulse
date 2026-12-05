/**
 * Fixed-window in-memory per-IP rate limiter (default 60 req/min per SPEC.md section 8.9).
 */
export class PerIpRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly nowMs: () => number;
  private readonly buckets = new Map<string, { count: number; resetAtMs: number }>();

  constructor(
    options: {
      maxRequests?: number;
      windowMs?: number;
      maxEntries?: number;
      nowMs?: () => number;
    } = {},
  ) {
    this.maxRequests = options.maxRequests ?? 60;
    this.windowMs = options.windowMs ?? 60_000;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  allow(ip: string): boolean {
    const now = this.nowMs();
    const existing = this.buckets.get(ip);

    if (!existing || now >= existing.resetAtMs) {
      if (this.buckets.size >= this.maxEntries) {
        this.prune(now);
      }
      this.buckets.set(ip, { count: 1, resetAtMs: now + this.windowMs });
      return true;
    }

    if (existing.count >= this.maxRequests) {
      return false;
    }

    existing.count += 1;
    return true;
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now >= bucket.resetAtMs) {
        this.buckets.delete(key);
      }
    }
    while (this.buckets.size >= this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }
}
