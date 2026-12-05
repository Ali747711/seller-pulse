export interface CoupangRateLimiterOptions {
  requestsPerSecond?: number;
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Per-vendorId client-side rate limiter (default 3 req/s; platform limit is 5 req/s)
 * per docs/INTEGRATIONS.md section 2.5.
 */
export class CoupangRateLimiter {
  private readonly minIntervalMs: number;
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly nextAllowedAtMs = new Map<string, number>();

  constructor(options: CoupangRateLimiterOptions = {}) {
    const rps = options.requestsPerSecond ?? 3;
    this.minIntervalMs = Math.ceil(1000 / rps);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleepMs = options.sleepMs ?? defaultSleep;
  }

  async waitTurn(vendorId: string): Promise<void> {
    const now = this.nowMs();
    const earliest = this.nextAllowedAtMs.get(vendorId) ?? now;
    if (earliest > now) {
      await this.sleepMs(earliest - now);
    }
    const afterWait = Math.max(now, earliest);
    this.nextAllowedAtMs.set(vendorId, afterWait + this.minIntervalMs);
  }
}
