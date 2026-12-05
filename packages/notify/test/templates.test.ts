import { describe, expect, it } from "vitest";
import { buildKakaoTemplateParams, renderFallbackMessage } from "../src/templates.js";

describe("AlimTalk and fallback templates", () => {
  it("formats all 4 SPEC section 3.7 templates without mixing PII", () => {
    const pending = buildKakaoTemplateParams({
      code: "SP_PENDING",
      vars: { store: "코튼샵", count: 3, url: "https://sp.example.com/a/tok123" },
    });
    expect(pending.variables).toEqual({ "#{store}": "코튼샵", "#{count}": "3" });
    expect(pending.buttonUrl).toBe("https://sp.example.com/a/tok123");

    const digest = buildKakaoTemplateParams({
      code: "SP_DIGEST",
      vars: {
        store: "코튼샵",
        date: "2026-12-05",
        orders: 12,
        revenue: "340,000원",
        unanswered: 2,
        url: "https://sp.example.com/dashboard",
      },
    });
    expect(digest.variables["#{revenue}"]).toBe("340,000원");

    const expiryFallback = renderFallbackMessage({
      code: "SP_KEY_EXPIRY",
      vars: { store: "코튼샵", days: 7, url: "https://sp.example.com/reconnect" },
    });
    expect(expiryFallback.subject).toContain("7일 전입니다");

    const failFallback = renderFallbackMessage({
      code: "SP_SYNC_FAIL",
      vars: {
        store: "코튼샵",
        platform: "네이버 스마트스토어",
        url: "https://sp.example.com/reconnect",
      },
    });
    expect(failFallback.textBody).toContain("네이버 스마트스토어");
  });
});
