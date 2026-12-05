import { describe, expect, it } from "vitest";
import {
  buildFixedDigestSummary,
  generateSafeDigestSummary,
  verifyDigestNumbers,
  type DigestMetrics,
} from "../src/digest-summary.js";

const SAMPLE_METRICS: DigestMetrics = {
  digestDate: "2026-12-05",
  ordersCount: 12,
  revenueKrw: 348000,
  cancelsCount: 1,
  returnsCount: 0,
  unansweredCount: 3,
  oldestUnansweredHours: 5,
};

describe("digest summary number check and fallback", () => {
  it("accepts formatted numbers present in metrics and rejects invented numbers", () => {
    const ok =
      "코튼샵의 2026-12-05 주문은 12건이며 매출은 348,000원입니다. 취소 1건, 반품 0건, 미답변 3건(최대 5시간)입니다.";
    expect(verifyDigestNumbers(ok, SAMPLE_METRICS)).toBe(true);

    const hallucinated = "코튼샵의 2026-12-05 주문은 99건이며 매출은 348,000원입니다.";
    expect(verifyDigestNumbers(hallucinated, SAMPLE_METRICS)).toBe(false);
  });

  it("falls back to fixed template when LLM hallucinates a number or throws", async () => {
    const expectedFixed = buildFixedDigestSummary("코튼샵", SAMPLE_METRICS);

    const halluRes = await generateSafeDigestSummary({
      storeName: "코튼샵",
      metrics: SAMPLE_METRICS,
      llmEnabled: true,
      generator: {
        generateDigestText: async () => ({
          summaryText: "어제 주문은 999건입니다.",
          model: "gemini-3.8-flash",
          tokensIn: 50,
          tokensOut: 20,
          estCostUsd: 0.0001,
        }),
      },
    });
    expect(halluRes.usedFallbackTemplate).toBe(true);
    expect(halluRes.summaryText).toBe(expectedFixed);

    const errRes = await generateSafeDigestSummary({
      storeName: "코튼샵",
      metrics: SAMPLE_METRICS,
      llmEnabled: true,
      generator: {
        generateDigestText: async () => {
          throw new Error("Vertex 503");
        },
      },
    });
    expect(errRes.usedFallbackTemplate).toBe(true);
    expect(errRes.summaryText).toBe(expectedFixed);

    const validRes = await generateSafeDigestSummary({
      storeName: "코튼샵",
      metrics: SAMPLE_METRICS,
      llmEnabled: true,
      generator: {
        generateDigestText: async () => ({
          summaryText: "12건(348,000원) 매출이 발생했고 미답변 3건이 확인되었습니다.",
          model: "gemini-3.8-flash",
          tokensIn: 50,
          tokensOut: 25,
          estCostUsd: 0.0002,
        }),
      },
    });
    expect(validRes.usedFallbackTemplate).toBe(false);
    expect(validRes.summaryText).toContain("348,000원");
  });
});
