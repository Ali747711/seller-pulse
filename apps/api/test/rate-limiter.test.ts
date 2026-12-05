import { describe, expect, it } from "vitest";
import { PerIpRateLimiter } from "../src/rate-limiter.js";

describe("PerIpRateLimiter", () => {
  it("allows up to 60 requests per minute per IP and blocks the 61st", () => {
    let now = 1_000_000;
    const limiter = new PerIpRateLimiter({
      maxRequests: 60,
      windowMs: 60_000,
      nowMs: () => now,
    });

    for (let i = 0; i < 60; i += 1) {
      expect(limiter.allow("203.0.113.10")).toBe(true);
    }
    expect(limiter.allow("203.0.113.10")).toBe(false);
    expect(limiter.allow("203.0.113.11")).toBe(true);

    now += 60_000;
    expect(limiter.allow("203.0.113.10")).toBe(true);
  });
});
