import type { RiskFlag } from "@seller-pulse/core";

const RISK_PATTERNS: ReadonlyArray<{ flag: RiskFlag; patterns: readonly RegExp[] }> = [
  {
    flag: "refund",
    patterns: [
      /환불/,
      /반품/,
      /결제\s*취소/,
      /카드\s*취소/,
      /계좌\s*환불/,
      /전체\s*취소/,
      /주문\s*취소/,
    ],
  },
  {
    flag: "legal",
    patterns: [
      /고소/,
      /고발/,
      /소송/,
      /변호사/,
      /내용증명/,
      /소비자원/,
      /공정위/,
      /공정거래위원회/,
      /경찰/,
      /법적/,
      /신고하/,
    ],
  },
  {
    flag: "complaint",
    patterns: [
      /사기/,
      /최악/,
      /불량/,
      /파손/,
      /훼손/,
      /오배송/,
      /누락/,
      /항의/,
      /민원/,
      /컴플레인/,
      /별점/,
      /리뷰\s*테러/,
    ],
  },
  {
    flag: "medical",
    patterns: [
      /알레르기/,
      /알러지/,
      /두드러기/,
      /발진/,
      /화상/,
      /부작용/,
      /병원/,
      /피부과/,
      /응급실/,
      /식중독/,
      /상처/,
      /통증/,
    ],
  },
  {
    flag: "unknown_policy",
    patterns: [/해외\s*배송/, /대량\s*구매/, /세금계산서/, /맞춤\s*제작/, /커스텀/, /B2B/i],
  },
];

export function detectRiskFlags(
  inquiryText: string,
  extraFlags: readonly RiskFlag[] = [],
): RiskFlag[] {
  const found = new Set<RiskFlag>(extraFlags);
  for (const rule of RISK_PATTERNS) {
    if (rule.patterns.some((re) => re.test(inquiryText))) {
      found.add(rule.flag);
    }
  }
  return Array.from(found);
}
