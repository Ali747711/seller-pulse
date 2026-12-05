import type { InquiryKind, Platform, RiskFlag } from "@seller-pulse/core";

// All seller-facing Korean strings live here (AGENTS.md section 3.5).
// Polite register: 합쇼체 (-습니다/-입니다) [DECISION recorded in docs/SPEC.md].
export const ko = {
  serviceName: "셀러 펄스",
  healthOk: "정상 작동 중입니다.",
  approval: {
    pageTitle: "문의 답변 승인",
    resultTitle: "처리 결과",
    platformNames: {
      naver: "네이버 스마트스토어",
      coupang: "쿠팡",
    } satisfies Record<Platform, string>,
    kindNames: {
      naver_customer_inquiry: "고객 문의",
      naver_product_qna: "상품 Q&A",
      coupang_product_inquiry: "상품 문의",
      coupang_callcenter: "고객센터 문의",
    } satisfies Record<InquiryKind, string>,
    riskFlagNames: {
      refund: "환불/교환",
      legal: "법적 분쟁/신고",
      complaint: "불만/클레임",
      medical: "의료/부작용",
      unknown_policy: "정책 미확인",
    } satisfies Record<RiskFlag, string>,
    sectionQuestion: "구매자 문의",
    sectionOrder: "연결된 주문 정보",
    sectionDraft: "AI 초안 답변",
    noProductName: "상품명 정보 없음",
    orderNumberLabel: "주문번호",
    orderStatusLabel: "주문 상태",
    trackingLabel: "송장 정보",
    riskBannerTitle: "주의가 필요한 문의입니다",
    riskBannerBody:
      "위험 항목이 감지되어 초안 그대로 전송할 수 없습니다. 답변 내용을 직접 수정하신 후 승인해 주시기 바랍니다.",
    riskEditValidationError:
      "위험 항목이 포함된 문의는 내용을 수정하셔야만 승인 및 전송이 가능합니다.",
    emptyReplyValidationError: "전송할 답변 내용을 입력해 주시기 바랍니다.",
    coupangLengthError: "쿠팡 답변은 공백 제외 2자 이상 1,000자 이하로 작성해 주시기 바랍니다.",
    draftHint: "필요 시 문구를 수정하신 뒤 아래 버튼을 눌러 주시기 바랍니다.",
    btnApprove: "승인 후 전송",
    btnEditApprove: "수정 후 승인·전송",
    btnReject: "반려",
    footerNotice: "승인 버튼을 누르셔야만 마켓플레이스로 답변이 전송됩니다.",
    notFoundTitle: "승인 링크를 찾을 수 없습니다",
    notFoundBody: "유효하지 않거나 권한이 없는 승인 링크입니다.",
    expiredTitle: "만료된 승인 링크입니다",
    expiredBody:
      "유효기간(24시간)이 지나 사용할 수 없습니다. 새 알림톡 링크를 확인해 주시기 바랍니다.",
    alreadyDecidedTitle: "이미 처리된 문의입니다",
    alreadyDecidedBody:
      "이 승인 요청은 이미 처리되었습니다. 중복 전송을 방지하기 위해 추가 작업은 진행되지 않습니다.",
    sentTitle: "답변을 전송했습니다",
    sentBody: "마켓플레이스에 답변이 정상적으로 등록되었습니다.",
    answeredElsewhereTitle: "이미 마켓에서 답변되었습니다",
    answeredElsewhereBody:
      "마켓플레이스 판매자 센터에서 이미 답변이 완료되어 별도로 전송하지 않았습니다.",
    rejectedTitle: "초안을 반려했습니다",
    rejectedBody: "답변이 전송되지 않았으며, 필요 시 판매자 센터에서 직접 답변해 주시기 바랍니다.",
    sendFailedTitle: "답변 전송에 실패했습니다",
    sendFailedBody:
      "마켓플레이스 통신 중 오류가 발생했습니다. 판매자 센터 연동 상태를 확인하신 후 다시 시도해 주시기 바랍니다.",
    rateLimitedTitle: "요청이 너무 많습니다",
    rateLimitedBody: "잠시 후 다시 시도해 주시기 바랍니다.",
  },
} as const;
