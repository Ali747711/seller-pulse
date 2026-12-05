import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import {
  AlreadyAnsweredError,
  AuthError,
  RateLimitError,
  TimeoutError,
  UpstreamError,
  ValidationError,
  type ChannelCredentials,
} from "@seller-pulse/core";
import { createLogger } from "@seller-pulse/observability";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  COUPANG_POLL_ORDER_STATUSES,
  CoupangHttpClient,
  CoupangPlatformClient,
  CoupangRateLimiter,
  fetchCoupangProductInquiries,
} from "../src/index.js";

function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures", name), "utf-8"));
}

const CREDS: ChannelCredentials = {
  platform: "coupang",
  authMode: "coupang_hmac",
  externalSellerId: "A00012345",
  replyBy: "wing_user",
  secretPayload: {
    access_key: "cp-access",
    secret_key: "cp-secret",
  },
};

function makeSilentLogger() {
  return createLogger({
    service: "sp-coupang-test",
    destination: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
}

describe("CoupangPlatformClient orders & inquiries sync", () => {
  it("polls all 5 order statuses with nextToken paging and drops all receiver/orderer PII", async () => {
    const page1 = loadFixture("ordersheets-accept-page1.json");
    const page2 = loadFixture("ordersheets-accept-page2.json");
    const empty = loadFixture("ordersheets-empty.json");

    const seenStatuses: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlObj = new URL(String(url));
      const headers = init?.headers as Record<string, string>;
      expect(headers["Authorization"]).toContain("CEA algorithm=HmacSHA256");
      expect(headers["Content-Type"]).toBe("application/json;charset=UTF-8");

      const status = urlObj.searchParams.get("status") ?? "";
      const nextToken = urlObj.searchParams.get("nextToken");
      seenStatuses.push(`${status}:${nextToken ?? "1"}`);

      if (status === "ACCEPT") {
        return new Response(JSON.stringify(nextToken === "cp-page-2" ? page2 : page1), {
          status: 200,
        });
      }
      return new Response(JSON.stringify(empty), { status: 200 });
    });

    const client = new CoupangPlatformClient({
      fetchFn: fetchMock as typeof fetch,
      nowMs: () => new Date("2026-12-05T15:00:00.000+09:00").getTime(),
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });

    const res = await client.listChangedOrders(CREDS, new Date("2026-12-05T14:00:00.000+09:00"));

    expect(seenStatuses).toEqual([
      "ACCEPT:1",
      "ACCEPT:cp-page-2",
      "INSTRUCT:1",
      "DEPARTURE:1",
      "DELIVERING:1",
      "FINAL_DELIVERY:1",
    ]);
    expect(COUPANG_POLL_ORDER_STATUSES).toHaveLength(5);
    expect(res.orders).toHaveLength(2);
    expect(res.orders[0]).toMatchObject({
      platformOrderId: "310001001",
      platformLineId: "190001001:77001001",
      status: "ACCEPT",
      statusGroup: "paid",
      amountKrw: 24900,
    });
    expect(res.orders[1]).toMatchObject({
      platformLineId: "190001002:77001002",
      statusGroup: "shipped",
      trackingCompany: "로젠택배",
      trackingNo: "99001234567",
    });

    const serialized = JSON.stringify(res.orders);
    for (const sentinel of [
      "TEST_CP_ORDERER_DROP",
      "TEST_CP_SAFE_NUM_DROP",
      "TEST_CP_RECEIVER_DROP",
      "TEST_CP_ADDR1_DROP",
      "TEST_CP_DELIVERY_MSG_DROP",
      "TEST_CP_RECEIVER_2_DROP",
      "drop-orderer@example.com",
      "receiver",
      "orderer",
    ]) {
      expect(serialized).not.toContain(sentinel);
    }
  });

  it("chunks onlineInquiries into <=7 day ranges and falls back to 1-day/pageSize=10 on Read timed out", async () => {
    const inquiriesFixture = loadFixture("online-inquiries.json");
    const calls: Array<{ start: string | null; end: string | null; pageSize: string | null }> = [];
    let firstTimedOut = false;

    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const urlObj = new URL(String(url));
      const start = urlObj.searchParams.get("inquiryStartAt");
      const end = urlObj.searchParams.get("inquiryEndAt");
      const pageSize = urlObj.searchParams.get("pageSize");
      calls.push({ start, end, pageSize });

      if (!firstTimedOut) {
        firstTimedOut = true;
        return new Response(JSON.stringify({ message: "Read timed out" }), { status: 400 });
      }
      return new Response(JSON.stringify(inquiriesFixture), { status: 200 });
    });

    const http = new CoupangHttpClient({
      fetchFn: fetchMock as typeof fetch,
      nowMs: () => new Date("2026-12-05T15:00:00.000+09:00").getTime(),
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });

    const res = await fetchCoupangProductInquiries(
      http,
      { vendorId: "A00012345", accessKey: "a", secretKey: "s" },
      new Date("2026-12-03T15:00:00.000+09:00"),
      { now: new Date("2026-12-05T15:00:00.000+09:00") },
    );

    // First attempt failed with "Read timed out" (pageSize=50), then fell back to 1-day windows with pageSize=10
    expect(calls[0]?.pageSize).toBe("50");
    expect(calls.slice(1).every((c) => c.pageSize === "10")).toBe(true);
    expect(res.inquiries).toHaveLength(2);
    expect(res.inquiries[0]).toMatchObject({
      kind: "coupang_product_inquiry",
      platformInquiryId: "5001001",
      platformOrderId: "310001001",
      productName: "쿠팡 보온 텀블러 500ml",
    });
  });
});

describe("CoupangHttpClient error mapping and rate limiter", () => {
  const OkSchema = z.object({ ok: z.boolean() });
  const rawCreds = { vendorId: "A00012345", accessKey: "a", secretKey: "s" };

  it("stops immediately on 429 and maps 401/403/400 errors without retrying", async () => {
    let calls = 0;
    const fetch429 = vi.fn(async () => {
      calls += 1;
      return new Response(JSON.stringify({ message: "Too Many Requests" }), { status: 429 });
    });
    const client429 = new CoupangHttpClient({
      fetchFn: fetch429 as typeof fetch,
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });

    await expect(
      client429.requestJson(rawCreds, { method: "GET", path: "/v2/test", schema: OkSchema }),
    ).rejects.toThrow(RateLimitError);
    expect(calls).toBe(1);

    const fetchInvalidVendor = vi.fn(
      async () => new Response(JSON.stringify({ message: "Invalid vendor ID" }), { status: 400 }),
    );
    const clientVendor = new CoupangHttpClient({
      fetchFn: fetchInvalidVendor as typeof fetch,
      logger: makeSilentLogger(),
    });
    await expect(
      clientVendor.requestJson(rawCreds, { method: "GET", path: "/v2/test", schema: OkSchema }),
    ).rejects.toThrow(AuthError);

    const fetchDupReply = vi.fn(
      async () =>
        new Response(JSON.stringify({ message: "The same answer exists" }), { status: 400 }),
    );
    const clientReply = new CoupangHttpClient({
      fetchFn: fetchDupReply as typeof fetch,
      logger: makeSilentLogger(),
    });
    await expect(
      clientReply.requestJson(rawCreds, {
        method: "POST",
        path: "/v2/reply",
        schema: OkSchema,
        context: "reply",
      }),
    ).rejects.toThrow(AlreadyAnsweredError);

    const fetchBadReplyBy = vi.fn(
      async () => new Response(JSON.stringify({ message: "replyBy is invalid" }), { status: 400 }),
    );
    const clientReplyBy = new CoupangHttpClient({
      fetchFn: fetchBadReplyBy as typeof fetch,
      logger: makeSilentLogger(),
    });
    await expect(
      clientReplyBy.requestJson(rawCreds, {
        method: "POST",
        path: "/v2/reply",
        schema: OkSchema,
        context: "reply",
      }),
    ).rejects.toThrow(ValidationError);
  });

  it("retries 5xx/timeout up to 3 times then throws UpstreamError/TimeoutError", async () => {
    let calls = 0;
    const fetch500 = vi.fn(async () => {
      calls += 1;
      return new Response(JSON.stringify({ message: "Internal error" }), { status: 500 });
    });
    const client = new CoupangHttpClient({
      fetchFn: fetch500 as typeof fetch,
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });
    await expect(
      client.requestJson(rawCreds, { method: "GET", path: "/v2/test", schema: OkSchema }),
    ).rejects.toThrow(UpstreamError);
    expect(calls).toBe(3);

    const fetchAbort = vi.fn(async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    const clientAbort = new CoupangHttpClient({
      fetchFn: fetchAbort as typeof fetch,
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });
    await expect(
      clientAbort.requestJson(rawCreds, { method: "GET", path: "/v2/test", schema: OkSchema }),
    ).rejects.toThrow(TimeoutError);
  });

  it("enforces 3 req/s per vendorId in CoupangRateLimiter", async () => {
    let now = 5_000;
    const sleeps: number[] = [];
    const limiter = new CoupangRateLimiter({
      requestsPerSecond: 3,
      nowMs: () => now,
      sleepMs: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    await limiter.waitTurn("A00012345");
    await limiter.waitTurn("A00012345");
    expect(sleeps[0]).toBe(334);
  });
});
