import { Writable } from "node:stream";
import {
  AlreadyAnsweredError,
  AuthError,
  IpNotAllowedError,
  RateLimitError,
  TimeoutError,
  UpstreamError,
} from "@seller-pulse/core";
import { createLogger } from "@seller-pulse/observability";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { NaverHttpClient, NaverPlatformClient, NaverRateLimiter } from "../src/index.js";

const SAMPLE_CREDS = {
  clientId: "aaaabbbbcccc",
  clientSecret: "$2a$10$abcdefghijklmnopqrstuv",
};

const OkSchema = z.object({ ok: z.boolean() });

function makeSilentLogger() {
  return createLogger({
    service: "sp-naver-test",
    destination: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
}

describe("NaverHttpClient", () => {
  it("refreshes token and retries once on 401 GW.AUTHN", async () => {
    let tokenCounter = 0;
    let apiCounter = 0;

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/v1/oauth2/token")) {
        tokenCounter += 1;
        return new Response(
          JSON.stringify({
            access_token: `tok-${tokenCounter}`,
            expires_in: 3600,
            token_type: "Bearer",
          }),
          { status: 200 },
        );
      }

      apiCounter += 1;
      const authHeader = (init?.headers as Record<string, string>)["Authorization"];
      if (apiCounter === 1) {
        expect(authHeader).toBe("Bearer tok-1");
        return new Response(JSON.stringify({ code: "GW.AUTHN", traceId: "trace-1" }), {
          status: 401,
          headers: { "GNCP-GW-Trace-ID": "trace-1" },
        });
      }

      expect(authHeader).toBe("Bearer tok-2");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const client = new NaverHttpClient({
      fetchFn: fetchMock as typeof fetch,
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });

    const res = await client.requestJson(SAMPLE_CREDS, {
      method: "GET",
      path: "/v1/pay-user/inquiries",
      schema: OkSchema,
    });

    expect(res).toEqual({ ok: true });
    expect(tokenCounter).toBe(2);
    expect(apiCounter).toBe(2);
  });

  it("throws AuthError after a second consecutive 401 without looping", async () => {
    let apiCalls = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        );
      }
      apiCalls += 1;
      return new Response(JSON.stringify({ code: "GW.AUTHN" }), { status: 401 });
    });

    const client = new NaverHttpClient({
      fetchFn: fetchMock as typeof fetch,
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });

    await expect(
      client.requestJson(SAMPLE_CREDS, {
        method: "GET",
        path: "/v1/contents/qnas",
        schema: OkSchema,
      }),
    ).rejects.toThrow(AuthError);
    expect(apiCalls).toBe(2);
  });

  it("stops immediately on 429 GW.RATE_LIMIT without retrying", async () => {
    let apiCalls = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        );
      }
      apiCalls += 1;
      return new Response(JSON.stringify({ code: "GW.RATE_LIMIT" }), { status: 429 });
    });

    const client = new NaverHttpClient({
      fetchFn: fetchMock as typeof fetch,
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });

    await expect(
      client.requestJson(SAMPLE_CREDS, {
        method: "GET",
        path: "/v1/pay-user/inquiries",
        schema: OkSchema,
      }),
    ).rejects.toThrow(RateLimitError);
    expect(apiCalls).toBe(1);
  });

  it("maps 403 GW.IP_NOT_ALLOWED and 400 ERR-NC-101010 without retrying", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        );
      }
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ code: "GW.IP_NOT_ALLOWED" }), { status: 403 });
      }
      return new Response(JSON.stringify({ code: "ERR-NC-101010" }), { status: 400 });
    });

    const client = new NaverHttpClient({
      fetchFn: fetchMock as typeof fetch,
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });

    await expect(
      client.requestJson(SAMPLE_CREDS, { method: "GET", path: "/v1/x", schema: OkSchema }),
    ).rejects.toThrow(IpNotAllowedError);

    await expect(
      client.requestJson(SAMPLE_CREDS, {
        method: "POST",
        path: "/v1/pay-merchant/inquiries/1/answer",
        body: { answerComment: "hi" },
        schema: OkSchema,
        context: "reply",
      }),
    ).rejects.toThrow(AlreadyAnsweredError);
  });

  it("retries 5xx up to 3 attempts with backoff then succeeds or throws UpstreamError", async () => {
    let apiCalls = 0;
    const sleeps: number[] = [];

    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        );
      }
      apiCalls += 1;
      if (apiCalls < 3) {
        return new Response(JSON.stringify({ code: "GW.INTERNAL_SERVER_ERROR" }), { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const client = new NaverHttpClient({
      fetchFn: fetchMock as typeof fetch,
      sleepMs: async (ms) => {
        sleeps.push(ms);
      },
      jitterFactor: () => 0.5,
      logger: makeSilentLogger(),
    });

    const res = await client.requestJson(SAMPLE_CREDS, {
      method: "GET",
      path: "/v1/contents/qnas",
      schema: OkSchema,
    });
    expect(res).toEqual({ ok: true });
    expect(apiCalls).toBe(3);
    expect(sleeps.length).toBeGreaterThanOrEqual(2);

    const always500 = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ code: "GW.BLOCK.01" }), { status: 503 });
    });
    const failingClient = new NaverHttpClient({
      fetchFn: always500 as typeof fetch,
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });
    await expect(
      failingClient.requestJson(SAMPLE_CREDS, { method: "GET", path: "/v1/x", schema: OkSchema }),
    ).rejects.toThrow(UpstreamError);
  });

  it("throws TimeoutError when requests time out", async () => {
    const abortFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        );
      }
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    });

    const client = new NaverHttpClient({
      fetchFn: abortFetch as typeof fetch,
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });

    await expect(
      client.requestJson(SAMPLE_CREDS, { method: "GET", path: "/v1/x", schema: OkSchema }),
    ).rejects.toThrow(TimeoutError);
  });

  it("validates credentials via NaverPlatformClient", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        ),
    );
    const platform = new NaverPlatformClient({
      fetchFn: fetchMock as typeof fetch,
      logger: makeSilentLogger(),
    });

    await expect(
      platform.validateCredentials({
        platform: "naver",
        authMode: "naver_self",
        externalSellerId: "store-1",
        secretPayload: {
          client_id: SAMPLE_CREDS.clientId,
          client_secret: SAMPLE_CREDS.clientSecret,
        },
      }),
    ).resolves.toBeUndefined();
  });
});

describe("NaverRateLimiter", () => {
  it("enforces 1.5 req/s pacing and pauses until next second when Remaining is 0", async () => {
    let now = 10_200;
    const sleeps: number[] = [];
    const limiter = new NaverRateLimiter({
      requestsPerSecond: 1.5,
      nowMs: () => now,
      sleepMs: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    await limiter.waitTurn("acct", "/v1/contents/qnas");
    await limiter.waitTurn("acct", "/v1/contents/qnas");
    expect(sleeps[0]).toBe(667);

    // Now simulate GNCP-GW-RateLimit-Remaining: 0 at 10_867ms -> wait until 11_000ms (or 11_534ms)
    limiter.recordHeaders(
      "acct",
      "/v1/contents/qnas",
      new Headers({ "GNCP-GW-RateLimit-Remaining": "0" }),
    );
    await limiter.waitTurn("acct", "/v1/contents/qnas");
    expect(now).toBeGreaterThanOrEqual(11_000);
  });
});
