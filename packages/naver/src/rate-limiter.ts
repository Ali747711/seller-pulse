export interface RateLimiterOptions {
  requestsPerSecond?: number;
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Per-account, per-endpoint-path client-side rate limiter (default 1.5 req/s)
 * that also honors GNCP-GW-RateLimit-Remaining: 0 (docs/INTEGRATIONS.md 1.7).
 */
export class NaverRateLimiter {
  private readonly minIntervalMs: number;
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly nextAllowedAtMs = new Map<string, number>();

  constructor(options: RateLimiterOptions = {}) {
    const rps = options.requestsPerSecond ?? 1.5;
    this.minIntervalMs = Math.ceil(1000 / rps);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleepMs = options.sleepMs ?? defaultSleep;
  }

  private bucketKey(accountKey: string, endpointPath: string): string {
    return `${accountKey}:${endpointPath}`;
  }

  async waitTurn(accountKey: string, endpointPath: string): Promise<void> {
    const key = this.bucketKey(accountKey, endpointPath);
    const now = this.nowMs();
    const earliest = this.nextAllowedAtMs.get(key) ?? now;
    if (earliest > now) {
      await this.sleepMs(earliest - now);
    }
    const afterWait = Math.max(now, earliest);
    this.nextAllowedAtMs.set(key, afterWait + this.minIntervalMs);
  }

  recordHeaders(accountKey: string, endpointPath: string, headers: Headers): void {
    const remaining = headers.get("GNCP-GW-RateLimit-Remaining");
    if (remaining !== null && Number(remaining) <= 0) {
      const key = this.bucketKey(accountKey, endpointPath);
      const now = this.nowMs();
      const nextSecondMs = (Math.floor(now / 1000) + 1) * 1000;
      const existing = this.nextAllowedAtMs.get(key) ?? 0;
      this.nextAllowedAtMs.set(key, Math.max(existing, nextSecondMs));
    }
  }
}
