import { Writable } from "node:stream";
import { ConfigError, RateLimitError, TimeoutError, UpstreamError } from "@seller-pulse/core";
import { createLogger } from "@seller-pulse/observability";
import { describe, expect, it, vi } from "vitest";
import { estimateVertexCostUsd } from "../src/pricing.js";
import { ScrubBlockedError } from "../src/scrubber.js";
import { VertexGeminiClient, generateDraftWithThreeAttemptLimit } from "../src/vertex.js";

function makeSilentLogger() {
  return createLogger({
    service: "sp-llm-test",
    destination: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
}

describe("VertexGeminiClient", () => {
  it("forbids the global endpoint per SPEC 3.4", () => {
    expect(
      () =>
        new VertexGeminiClient({
          projectId: "seller-516816",
          location: "global",
          getAccessToken: async () => "tok",
        }),
    ).toThrow(ConfigError);
  });

  it("scrubs PII before calling Vertex, parses JSON draft, merges risk flags, and computes cost", async () => {
    let sentBody = "";
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(
        "https://asia-northeast1-aiplatform.googleapis.com/v1/projects/seller-516816/locations/asia-northeast1/publishers/google/models/gemini-3.8-flash:generateContent",
      );
      sentBody = String(init?.body);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      draft_text: "안녕하세요, 고객님. 확인 후 안내드리겠습니다.",
                      risk_flags: [],
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 1500,
            candidatesTokenCount: 400,
            thoughtsTokenCount: 200,
          },
        }),
        { status: 200 },
      );
    });

    const client = new VertexGeminiClient({
      projectId: "seller-516816",
      location: "asia-northeast1",
      model: "gemini-3.8-flash",
      fetchFn: fetchMock as typeof fetch,
      getAccessToken: async () => "adc-token",
      logger: makeSilentLogger(),
      now: () => new Date("2026-12-06T00:00:00.000Z"),
    });

    const res = await client.generateDraft({
      kind: "naver_customer_inquiry",
      productName: "코튼 볼캡",
      platformOrderId: "2026120500010001",
      bodyText: "환불 문의합니다. 연락처 010-1234-5678, 주소 서울시 강남구 테헤란로 152 입니다.",
    });

    expect(sentBody).not.toContain("010-1234-5678");
    expect(sentBody).not.toContain("테헤란로 152");
    expect(sentBody).toContain("[전화번호]");
    expect(sentBody).toContain("[주소]");
    expect(sentBody).toContain("2026120500010001");

    expect(res.draftText).toBe("안녕하세요, 고객님. 확인 후 안내드리겠습니다.");
    expect(res.riskFlags).toContain("refund");
    expect(res.tokensIn).toBe(1500);
    expect(res.tokensOut).toBe(600);
    expect(res.estCostUsd).toBe(
      estimateVertexCostUsd({
        model: "gemini-3.8-flash",
        tokensIn: 1500,
        tokensOut: 600,
        at: new Date("2026-12-06T00:00:00.000Z"),
      }),
    );
  });

  it("blocks resident registration numbers before any HTTP call", async () => {
    const fetchMock = vi.fn();
    const client = new VertexGeminiClient({
      projectId: "seller-516816",
      fetchFn: fetchMock as typeof fetch,
      getAccessToken: async () => "adc-token",
      logger: makeSilentLogger(),
    });

    await expect(
      generateDraftWithThreeAttemptLimit(client, {
        kind: "naver_product_qna",
        productName: "모자",
        platformOrderId: null,
        bodyText: "제 주민번호는 900101-1234567 입니다.",
      }),
    ).rejects.toThrow(ScrubBlockedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops on 429 and stops after 3 consecutive errors", async () => {
    const fetch429 = vi.fn(async () => new Response("{}", { status: 429 }));
    const client429 = new VertexGeminiClient({
      projectId: "seller-516816",
      fetchFn: fetch429 as typeof fetch,
      getAccessToken: async () => "adc-token",
      logger: makeSilentLogger(),
    });

    await expect(
      generateDraftWithThreeAttemptLimit(client429, {
        kind: "naver_product_qna",
        productName: "모자",
        platformOrderId: null,
        bodyText: "배송 문의",
      }),
    ).rejects.toThrow(RateLimitError);
    expect(fetch429).toHaveBeenCalledTimes(1);

    const fetch500 = vi.fn(async () => new Response("{}", { status: 500 }));
    const client500 = new VertexGeminiClient({
      projectId: "seller-516816",
      fetchFn: fetch500 as typeof fetch,
      getAccessToken: async () => "adc-token",
      logger: makeSilentLogger(),
    });

    await expect(
      generateDraftWithThreeAttemptLimit(
        client500,
        {
          kind: "naver_product_qna",
          productName: "모자",
          platformOrderId: null,
          bodyText: "배송 문의",
        },
        { sleepMs: async () => undefined },
      ),
    ).rejects.toThrow(UpstreamError);
    expect(fetch500).toHaveBeenCalledTimes(3);

    const fetchAbort = vi.fn(async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    const clientAbort = new VertexGeminiClient({
      projectId: "seller-516816",
      fetchFn: fetchAbort as typeof fetch,
      getAccessToken: async () => "adc-token",
      logger: makeSilentLogger(),
    });
    await expect(
      generateDraftWithThreeAttemptLimit(
        clientAbort,
        {
          kind: "naver_product_qna",
          productName: "모자",
          platformOrderId: null,
          bodyText: "배송 문의",
        },
        { sleepMs: async () => undefined },
      ),
    ).rejects.toThrow(TimeoutError);
    expect(fetchAbort).toHaveBeenCalledTimes(3);
  });
});
