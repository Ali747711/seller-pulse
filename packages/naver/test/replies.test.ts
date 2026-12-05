import { AlreadyAnsweredError, ValidationError, type ChannelCredentials } from "@seller-pulse/core";
import { describe, expect, it, vi } from "vitest";
import { NaverPlatformClient } from "../src/index.js";

const CREDS: ChannelCredentials = {
  platform: "naver",
  authMode: "naver_self",
  externalSellerId: "nv-seller-1",
  secretPayload: {
    client_id: "cid",
    client_secret: "$2a$10$abcdefghijklmnopqrstuv",
  },
};

function okResponse(body: unknown, status = 200): Response {
  const rawText = typeof body === "string" ? body : JSON.stringify(body);
  return new Response(rawText, {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Naver replies & pre-send re-check", () => {
  it("sends customer inquiry answer (POST) and Q&A reply (PUT) and checks answered state", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/v1/oauth2/token")) {
        return okResponse({ access_token: "tok-1", expires_in: 3600, token_type: "Bearer" });
      }
      if (url.includes("/v1/pay-user/inquiries")) {
        return okResponse({
          totalPages: 1,
          last: true,
          content: [
            {
              inquiryNo: 1001,
              inquiryContent: "언제 오나요?",
              inquiryRegistrationDateTime: "2026-12-05T10:00:00+09:00",
              answered: false,
            },
          ],
        });
      }
      if (url.includes("/v1/pay-merchant/inquiries/1001/answer")) {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/v1/contents/qnas/555")) {
        return okResponse({ questionId: 555 });
      }
      if (url.includes("/v1/contents/qnas")) {
        return okResponse({
          totalPages: 1,
          last: true,
          contents: [
            {
              questionId: 555,
              question: "색상 문의",
              answered: true,
              createDate: "2026-12-05T10:00:00+09:00",
            },
          ],
        });
      }
      return okResponse({});
    }) as unknown as typeof fetch;

    const client = new NaverPlatformClient({
      fetchFn,
      sleepMs: async () => undefined,
      nowMs: () => Date.parse("2026-12-05T12:00:00Z"),
    });

    const isAnsweredCustomer = await client.isInquiryAnswered(CREDS, {
      kind: "naver_customer_inquiry",
      platformInquiryId: "1001",
      askedAt: new Date("2026-12-05T01:00:00Z"),
    });
    expect(isAnsweredCustomer).toBe(false);

    const resCustomer = await client.sendReply(CREDS, {
      kind: "naver_customer_inquiry",
      platformInquiryId: "1001",
      replyText: "오늘 발송 예정입니다.",
    });
    expect(resCustomer.platformStatus).toBe(204);

    const isAnsweredQna = await client.isInquiryAnswered(CREDS, {
      kind: "naver_product_qna",
      platformInquiryId: "555",
      askedAt: new Date("2026-12-05T01:00:00Z"),
    });
    expect(isAnsweredQna).toBe(true);

    const resQna = await client.sendReply(CREDS, {
      kind: "naver_product_qna",
      platformInquiryId: "555",
      replyText: "블랙 색상 재고 있습니다.",
    });
    expect(resQna.platformStatus).toBe(200);

    const postCall = calls.find(
      (c) => c.method === "POST" && c.url.includes("/inquiries/1001/answer"),
    );
    expect(JSON.parse(postCall?.body ?? "{}")).toEqual({ answerComment: "오늘 발송 예정입니다." });

    const putCall = calls.find((c) => c.method === "PUT" && c.url.includes("/contents/qnas/555"));
    expect(JSON.parse(putCall?.body ?? "{}")).toEqual({
      commentContent: "블랙 색상 재고 있습니다.",
    });
  });

  it("maps ERR-NC-101010 to AlreadyAnsweredError and rejects empty reply text", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/oauth2/token")) {
        return okResponse({ access_token: "tok-1", expires_in: 3600, token_type: "Bearer" });
      }
      return okResponse({ code: "ERR-NC-101010", message: "Already answered" }, 400);
    }) as unknown as typeof fetch;

    const client = new NaverPlatformClient({
      fetchFn,
      sleepMs: async () => undefined,
    });

    await expect(
      client.sendReply(CREDS, {
        kind: "naver_customer_inquiry",
        platformInquiryId: "1001",
        replyText: "   ",
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      client.sendReply(CREDS, {
        kind: "naver_customer_inquiry",
        platformInquiryId: "1001",
        replyText: "답변드립니다.",
      }),
    ).rejects.toBeInstanceOf(AlreadyAnsweredError);
  });
});
