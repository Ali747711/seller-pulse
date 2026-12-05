import { describe, expect, it } from "vitest";
import { detectRiskFlags } from "../src/risk-flags.js";

describe("detectRiskFlags", () => {
  it("flags refund, legal, complaint, medical, and unknown_policy inquiries", () => {
    expect(detectRiskFlags("단순 변심이라 반품 환불 요청합니다.")).toContain("refund");
    expect(detectRiskFlags("소비자원에 신고하고 내용증명 보내겠습니다.")).toEqual(
      expect.arrayContaining(["legal"]),
    );
    expect(detectRiskFlags("배송된 상품이 파손되어 불량입니다. 최악이네요.")).toContain(
      "complaint",
    );
    expect(detectRiskFlags("화장품 바르고 피부 알레르기 두드러기가 나서 병원 갔습니다.")).toContain(
      "medical",
    );
    expect(detectRiskFlags("해외배송이나 B2B 대량구매 견적 가능한가요?")).toContain(
      "unknown_policy",
    );
  });

  it("returns empty array for normal shipping/product questions", () => {
    expect(detectRiskFlags("오늘 주문하면 언제 출고되나요?")).toEqual([]);
  });
});
