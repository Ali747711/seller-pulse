import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import type { ChannelCredentials } from "@seller-pulse/core";
import { createLogger } from "@seller-pulse/observability";
import { describe, expect, it, vi } from "vitest";
import { NaverPlatformClient, formatKstDate, mapNaverOrderStatusGroup } from "../src/index.js";

function loadFixture(name: string): unknown {
  const path = resolve(import.meta.dirname, "../fixtures", name);
  return JSON.parse(readFileSync(path, "utf-8"));
}

const CREDS: ChannelCredentials = {
  platform: "naver",
  authMode: "naver_self",
  externalSellerId: "store-1",
  secretPayload: {
    client_id: "aaaabbbbcccc",
    client_secret: "$2a$10$abcdefghijklmnopqrstuv",
  },
};

function makeSilentLogger() {
  return createLogger({
    service: "sp-naver-sync-test",
    destination: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
}

describe("Naver orders and inquiries sync", () => {
  it("pages last-changed-statuses with data.more, queries details, and drops all PII fields", async () => {
    const page1 = loadFixture("last-changed-statuses-page1.json");
    const page2 = loadFixture("last-changed-statuses-page2.json");
    const ordersQuery = loadFixture("product-orders-query.json");

    const seenMoreSeqs: Array<string | null> = [];
    const seenBatchIds: string[][] = [];

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlObj = new URL(String(url));
      if (urlObj.pathname.endsWith("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        );
      }
      if (urlObj.pathname.endsWith("/last-changed-statuses")) {
        const seq = urlObj.searchParams.get("moreSequence");
        seenMoreSeqs.push(seq);
        return new Response(JSON.stringify(seq ? page2 : page1), { status: 200 });
      }
      if (urlObj.pathname.endsWith("/product-orders/query")) {
        const parsed = JSON.parse(String(init?.body)) as { productOrderIds: string[] };
        seenBatchIds.push(parsed.productOrderIds);
        return new Response(JSON.stringify(ordersQuery), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${urlObj.toString()}`);
    });

    const client = new NaverPlatformClient({
      fetchFn: fetchMock as typeof fetch,
      nowMs: () => new Date("2026-12-05T15:00:00.000+09:00").getTime(),
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });

    const result = await client.listChangedOrders(CREDS, new Date("2026-12-05T13:00:00.000+09:00"));

    expect(seenMoreSeqs).toEqual([null, "202612050001"]);
    expect(seenBatchIds).toEqual([["2026120500020001", "2026120500020002"]]);
    expect(result.orders).toHaveLength(2);
    expect(result.orders[0]).toMatchObject({
      platformOrderId: "2026120500010001",
      platformLineId: "2026120500020001",
      status: "PAYED",
      statusGroup: "paid",
      productName: "코튼 볼캡 블랙",
      quantity: 1,
      amountKrw: 29000,
    });
    expect(result.orders[1]).toMatchObject({
      status: "DELIVERING",
      statusGroup: "shipped",
      trackingCompany: "CJ대한통운",
      trackingNo: "680012345678",
    });

    // Verify all PII fields from the raw fixture were dropped.
    const serialized = JSON.stringify(result.orders);
    for (const sentinel of [
      "TEST_ORDERER_NAME_DROP",
      "TEST_ORDERER_TEL_DROP",
      "TEST_ORDERER_ID_DROP",
      "TEST_RECEIVER_DROP",
      "TEST_TEL1_DROP",
      "TEST_BASE_ADDR_DROP",
      "TEST_DETAIL_ADDR_DROP",
      "TEST_ORDERER_TWO_DROP",
      "shippingAddress",
      "ordererName",
      "ordererTel",
    ]) {
      expect(serialized).not.toContain(sentinel);
    }
  });

  it("splits multi-day order sync gaps into <=24h windows", async () => {
    const windows: Array<{ from: string | null; to: string | null }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const urlObj = new URL(String(url));
      if (urlObj.pathname.endsWith("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        );
      }
      if (urlObj.pathname.endsWith("/last-changed-statuses")) {
        windows.push({
          from: urlObj.searchParams.get("lastChangedFrom"),
          to: urlObj.searchParams.get("lastChangedTo"),
        });
        return new Response(JSON.stringify({ data: { count: 0, lastChangeStatuses: [] } }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected URL: ${urlObj.toString()}`);
    });

    const nowMs = new Date("2026-12-05T12:00:00.000Z").getTime();
    const since = new Date(nowMs - 50 * 60 * 60 * 1000); // 50 hours ago (+ 5m overlap)

    const client = new NaverPlatformClient({
      fetchFn: fetchMock as typeof fetch,
      nowMs: () => nowMs,
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });

    const res = await client.listChangedOrders(CREDS, since);
    expect(res.orders).toEqual([]);
    expect(windows).toHaveLength(3);
  });

  it("fetches and merges customer inquiries and product QnAs while dropping PII", async () => {
    const inquiriesFixture = loadFixture("customer-inquiries.json");
    const qnasFixture = loadFixture("product-qnas.json");

    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const urlObj = new URL(String(url));
      if (urlObj.pathname.endsWith("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        );
      }
      if (urlObj.pathname.endsWith("/v1/pay-user/inquiries")) {
        expect(urlObj.searchParams.get("answered")).toBe("false");
        expect(urlObj.searchParams.get("startSearchDate")).toBe("2026-12-04");
        expect(urlObj.searchParams.get("endSearchDate")).toBe("2026-12-05");
        return new Response(JSON.stringify(inquiriesFixture), { status: 200 });
      }
      if (urlObj.pathname.endsWith("/v1/contents/qnas")) {
        expect(urlObj.searchParams.get("answered")).toBe("false");
        return new Response(JSON.stringify(qnasFixture), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${urlObj.toString()}`);
    });

    const client = new NaverPlatformClient({
      fetchFn: fetchMock as typeof fetch,
      nowMs: () => new Date("2026-12-05T15:00:00.000+09:00").getTime(),
      sleepMs: async () => undefined,
      logger: makeSilentLogger(),
    });

    const res = await client.listUnansweredInquiries(
      CREDS,
      new Date("2026-12-05T14:00:00.000+09:00"),
    );

    expect(res.inquiries).toHaveLength(2);
    expect(res.inquiries[0]).toMatchObject({
      kind: "naver_customer_inquiry",
      platformInquiryId: "9001001",
      platformOrderId: "2026120500010001",
      bodyText: "출고 일정 문의\n오늘 주문했는데 언제 출고되나요?",
      answeredOnPlatform: false,
    });
    expect(res.inquiries[1]).toMatchObject({
      kind: "naver_product_qna",
      platformInquiryId: "8001001",
      platformOrderId: null,
      bodyText: "모자 둘레 조절 가능한가요?",
      answeredOnPlatform: false,
    });

    const serialized = JSON.stringify(res.inquiries);
    for (const sentinel of [
      "TEST_CUSTOMER_ID_DROP",
      "TEST_CUSTOMER_NAME_DROP",
      "TEST_MASKED_WRITER_DROP",
      "customerName",
      "customerId",
      "maskedWriterId",
    ]) {
      expect(serialized).not.toContain(sentinel);
    }
  });

  it("maps order status groups and KST dates cleanly", () => {
    expect(mapNaverOrderStatusGroup("PAYED")).toBe("paid");
    expect(mapNaverOrderStatusGroup("PRODUCT_PREPARE")).toBe("preparing");
    expect(mapNaverOrderStatusGroup("DELIVERING")).toBe("shipped");
    expect(mapNaverOrderStatusGroup("PURCHASE_DECIDED")).toBe("delivered");
    expect(mapNaverOrderStatusGroup("CANCELED")).toBe("cancel");
    expect(mapNaverOrderStatusGroup("PAYED", "RETURN_REQUEST")).toBe("return");
    expect(mapNaverOrderStatusGroup("DELIVERED", "EXCHANGE_DONE")).toBe("exchange");
    expect(mapNaverOrderStatusGroup("UNKNOWN_STATUS")).toBe("other");

    // 2026-12-05T16:00:00Z is 2026-12-06 01:00 KST
    expect(formatKstDate(new Date("2026-12-05T16:00:00.000Z"))).toBe("2026-12-06");
  });
});
