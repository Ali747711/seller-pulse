import { AlreadyAnsweredError, ValidationError, type ChannelCredentials } from "@seller-pulse/core";
import { describe, expect, it, vi } from "vitest";
import { CoupangPlatformClient } from "../src/index.js";

const CREDS: ChannelCredentials = {
  platform: "coupang",
  authMode: "coupang_hmac",
  externalSellerId: "A00012345",
  replyBy: "wing-user",
  secretPayload: {
    access_key: "ak",
    secret_key: "sk",
  },
};

function okResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Coupang replies & pre-send re-check", () => {
  it("checks answered state and sends onlineInquiry reply with replyBy", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method, body });

      if (url.includes("/onlineInquiries?") && url.includes("answeredType=ANSWERED")) {
        return okResponse({
          code: 200,
          data: {
            content: [
              {
                inquiryId: 9001,
                content: "이미 답변된 문의",
                inquiryAt: "2026-12-05 10:00:00",
                commentDtoList: [{ commentContent: "완료" }],
              },
            ],
            pagination: { currentPage: 1, totalPages: 1 },
          },
        });
      }

      if (url.includes("/onlineInquiries/846/replies")) {
        return okResponse({ code: 200, message: "OK" });
      }

      return okResponse({ code: 200 });
    }) as unknown as typeof fetch;

    const client = new CoupangPlatformClient({
      fetchFn,
      sleepMs: async () => undefined,
      nowMs: () => Date.parse("2026-12-05T12:00:00Z"),
    });

    expect(
      await client.isInquiryAnswered(CREDS, {
        kind: "coupang_product_inquiry",
        platformInquiryId: "9001",
        askedAt: new Date("2026-12-05T01:00:00Z"),
      }),
    ).toBe(true);

    expect(
      await client.isInquiryAnswered(CREDS, {
        kind: "coupang_product_inquiry",
        platformInquiryId: "846",
        askedAt: new Date("2026-12-05T01:00:00Z"),
      }),
    ).toBe(false);

    const res = await client.sendReply(CREDS, {
      kind: "coupang_product_inquiry",
      platformInquiryId: "846",
      replyText: "안녕하세요, 블랙 색상은 내일 재입고 예정입니다.",
    });
    expect(res.platformStatus).toBe(200);
    expect(res.platformCode).toBe("200");

    const postCall = calls.find((c) => c.method === "POST");
    expect(postCall?.url).toContain("/vendors/A00012345/onlineInquiries/846/replies");
    expect(JSON.parse(postCall?.body ?? "{}")).toEqual({
      content: "안녕하세요, 블랙 색상은 내일 재입고 예정입니다.",
      vendorId: "A00012345",
      replyBy: "wing-user",
    });
  });

  it("maps 'The same answer exists' to AlreadyAnsweredError and enforces 2..1000 char range", async () => {
    const fetchFn = vi.fn(async () =>
      okResponse({ code: 400, message: "The same answer exists" }, 400),
    ) as unknown as typeof fetch;

    const client = new CoupangPlatformClient({
      fetchFn,
      sleepMs: async () => undefined,
    });

    await expect(
      client.sendReply(CREDS, {
        kind: "coupang_product_inquiry",
        platformInquiryId: "846",
        replyText: "네",
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      client.sendReply(CREDS, {
        kind: "coupang_product_inquiry",
        platformInquiryId: "846",
        replyText: "가".repeat(1001),
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      client.sendReply(CREDS, {
        kind: "coupang_product_inquiry",
        platformInquiryId: "846",
        replyText: "이미 답변 완료된 내용입니다.",
      }),
    ).rejects.toBeInstanceOf(AlreadyAnsweredError);
  });
});
