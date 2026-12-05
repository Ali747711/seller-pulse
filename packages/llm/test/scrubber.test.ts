import { describe, expect, it } from "vitest";
import { ScrubBlockedError, scrubForLlm, scrubText } from "../src/scrubber.js";

describe("PII scrubber (30+ Korean fixture strings)", () => {
  const scrubCases: ReadonlyArray<{
    name: string;
    input: string;
    expectContains: string[];
    expectNotContains: string[];
  }> = [
    {
      name: "01. 010 mobile with hyphens",
      input: "연락처는 010-1234-5678 입니다.",
      expectContains: ["[전화번호]"],
      expectNotContains: ["010-1234-5678"],
    },
    {
      name: "02. 010 mobile without hyphens",
      input: "01098765432로 문자 주세요.",
      expectContains: ["[전화번호]"],
      expectNotContains: ["01098765432"],
    },
    {
      name: "03. 011 legacy mobile",
      input: "번호 변경되어 011-345-6789 로 연락 부탁드려요.",
      expectContains: ["[전화번호]"],
      expectNotContains: ["011-345-6789"],
    },
    {
      name: "04. 016 mobile with spaces",
      input: "급히 016 234 5678 전화 주세요.",
      expectContains: ["[전화번호]"],
      expectNotContains: ["016 234 5678"],
    },
    {
      name: "05. 019 mobile",
      input: "수령인 번호 019-5555-6666 확인 요청",
      expectContains: ["[전화번호]"],
      expectNotContains: ["019-5555-6666"],
    },
    {
      name: "06. Seoul 02 landline",
      input: "사무실 02-123-4567 으로 회신 부탁합니다.",
      expectContains: ["[전화번호]"],
      expectNotContains: ["02-123-4567"],
    },
    {
      name: "07. Gyeonggi 031 landline",
      input: "매장 031-789-0123 으로 보내주세요.",
      expectContains: ["[전화번호]"],
      expectNotContains: ["031-789-0123"],
    },
    {
      name: "08. Busan 051 landline",
      input: "051-222-3333 으로 전화주세요.",
      expectContains: ["[전화번호]"],
      expectNotContains: ["051-222-3333"],
    },
    {
      name: "09. 070 VoIP number",
      input: "070-4444-5555 수신 불가합니다.",
      expectContains: ["[전화번호]"],
      expectNotContains: ["070-4444-5555"],
    },
    {
      name: "10. 0505 safe number",
      input: "안심번호 0505-1234-5678 로 연결이 안 돼요.",
      expectContains: ["[전화번호]"],
      expectNotContains: ["0505-1234-5678"],
    },
    {
      name: "11. standard email",
      input: "영수증은 buyer.kim@example.co.kr 로 보내주세요.",
      expectContains: ["[이메일]"],
      expectNotContains: ["buyer.kim@example.co.kr"],
    },
    {
      name: "12. naver email",
      input: "세금계산서 test_seller99@naver.com 부탁드립니다.",
      expectContains: ["[이메일]"],
      expectNotContains: ["test_seller99@naver.com"],
    },
    {
      name: "13. gmail email with plus tag",
      input: "회신 메일: user+order1@gmail.com",
      expectContains: ["[이메일]"],
      expectNotContains: ["user+order1@gmail.com"],
    },
    {
      name: "14. Seoul road address with gu",
      input: "배송지를 서울시 강남구 테헤란로 152 로 변경해 주세요.",
      expectContains: ["[주소]"],
      expectNotContains: ["테헤란로 152"],
    },
    {
      name: "15. Gyeonggi city road address with apt dong/ho",
      input: "경기도 성남시 분당구 정자로 45 101동 202호 입니다.",
      expectContains: ["[주소]"],
      expectNotContains: ["정자로 45", "101동 202호"],
    },
    {
      name: "16. gil road address",
      input: "서울특별시 마포구 동교로19길 12 2층 으로 재배송 요청합니다.",
      expectContains: ["[주소]"],
      expectNotContains: ["동교로19길 12"],
    },
    {
      name: "17. dong lot address",
      input: "부산시 해운대구 우동 1234-5 번지로 보내주세요.",
      expectContains: ["[주소]"],
      expectNotContains: ["우동 1234-5"],
    },
    {
      name: "18. eup/myeon rural address",
      input: "경기도 남양주시 와부읍 덕소로 99 입니다.",
      expectContains: ["[주소]"],
      expectNotContains: ["덕소로 99"],
    },
    {
      name: "19. apt dong-ho alone",
      input: "공동현관 비밀번호 없고 302동 1504호 문 앞 놓아주세요.",
      expectContains: ["[주소]"],
      expectNotContains: ["302동 1504호"],
    },
    {
      name: "20. short road address without si/do",
      input: "판교역로 235 앞으로 배송 부탁드려요.",
      expectContains: ["[주소]"],
      expectNotContains: ["판교역로 235"],
    },
    {
      name: "21. mixed phone + email + address",
      input: "연락처 010-1111-2222, 메일 foo@bar.kr, 주소 서울시 송파구 올림픽로 300 입니다.",
      expectContains: ["[전화번호]", "[이메일]", "[주소]"],
      expectNotContains: ["010-1111-2222", "foo@bar.kr", "올림픽로 300"],
    },
    {
      name: "22. preserves Naver order number",
      input: "주문번호 2026120500010001 배송 조회가 안 됩니다.",
      expectContains: ["2026120500010001"],
      expectNotContains: ["[전화번호]", "[주소]"],
    },
    {
      name: "23. preserves Coupang order number + product specs",
      input: "주문번호 310001001 500ml 텀블러 2개 언제 오나요?",
      expectContains: ["310001001", "500ml", "2개"],
      expectNotContains: ["[전화번호]", "[주소]"],
    },
    {
      name: "24. preserves product dimensions (가로/세로)",
      input: "가로 30cm 세로 20cm 사이즈가 맞나요?",
      expectContains: ["가로 30cm 세로 20cm"],
      expectNotContains: ["[주소]"],
    },
    {
      name: "25. preserves price and dates",
      input: "12월 5일에 29,000원 결제했는데 오늘 출고되나요?",
      expectContains: ["12월 5일", "29,000원"],
      expectNotContains: ["[전화번호]", "[주소]", "[이메일]"],
    },
    {
      name: "26. preserves tracking number",
      input: "송장번호 680012345678 흐름이 멈춰있어요.",
      expectContains: ["680012345678"],
      expectNotContains: ["[전화번호]"],
    },
    {
      name: "27. two mobile numbers in one inquiry",
      input: "기존 010-2222-3333 말고 010-4444-5555 로 연락주세요.",
      expectContains: ["[전화번호]"],
      expectNotContains: ["010-2222-3333", "010-4444-5555"],
    },
    {
      name: "28. Sejong special self-governing city address",
      input: "세종특별자치시 한누리대로 2130 으로 배송변경 요청",
      expectContains: ["[주소]"],
      expectNotContains: ["한누리대로 2130"],
    },
    {
      name: "29. Jeju special self-governing province address",
      input: "제주특별자치도 제주시 연삼로 473 배송비 추가되나요?",
      expectContains: ["[주소]"],
      expectNotContains: ["연삼로 473"],
    },
    {
      name: "30. clean inquiry unchanged",
      input: "블랙 색상 재입고 일정 알려주실 수 있나요?",
      expectContains: ["블랙 색상 재입고 일정 알려주실 수 있나요?"],
      expectNotContains: ["[전화번호]", "[이메일]", "[주소]"],
    },
  ];

  for (const tc of scrubCases) {
    it(tc.name, () => {
      const res = scrubText(tc.input);
      expect(res.blocked).toBe(false);
      for (const expected of tc.expectContains) {
        expect(res.scrubbedText).toContain(expected);
      }
      for (const forbidden of tc.expectNotContains) {
        expect(res.scrubbedText).not.toContain(forbidden);
      }
    });
  }

  it("31. blocks resident registration number with hyphen", () => {
    const res = scrubText("본인확인용 주민번호 900101-1234567 보냅니다.");
    expect(res.blocked).toBe(true);
    expect(res.reason).toBe("resident_registration_number");
    expect(() => scrubForLlm("900101-1234567")).toThrow(ScrubBlockedError);
  });

  it("32. blocks resident registration number without hyphen", () => {
    const res = scrubText("주민등록번호 9512312345678 확인 부탁드립니다.");
    expect(res.blocked).toBe(true);
    expect(() => scrubForLlm("9512312345678")).toThrow(ScrubBlockedError);
  });
});
