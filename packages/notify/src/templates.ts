import { z } from "zod";

export const TemplateCodeSchema = z.enum([
  "SP_PENDING",
  "SP_DIGEST",
  "SP_KEY_EXPIRY",
  "SP_SYNC_FAIL",
]);
export type TemplateCode = z.infer<typeof TemplateCodeSchema>;

export const SpPendingVarsSchema = z.object({
  store: z.string().min(1),
  count: z.union([z.string().min(1), z.number().int().positive()]),
  url: z.string().url(),
});

export const SpDigestVarsSchema = z.object({
  store: z.string().min(1),
  date: z.string().min(1),
  orders: z.union([z.string().min(1), z.number().int().nonnegative()]),
  revenue: z.string().min(1),
  unanswered: z.union([z.string().min(1), z.number().int().nonnegative()]),
  summary: z.string().min(1).optional(),
  url: z.string().url(),
});

export const SpKeyExpiryVarsSchema = z.object({
  store: z.string().min(1),
  days: z.union([z.string().min(1), z.number().int().nonnegative()]),
  url: z.string().url(),
});

export const SpSyncFailVarsSchema = z.object({
  store: z.string().min(1),
  platform: z.string().min(1),
  url: z.string().url(),
});

export type NotificationPayload =
  | { code: "SP_PENDING"; vars: z.infer<typeof SpPendingVarsSchema> }
  | { code: "SP_DIGEST"; vars: z.infer<typeof SpDigestVarsSchema> }
  | { code: "SP_KEY_EXPIRY"; vars: z.infer<typeof SpKeyExpiryVarsSchema> }
  | { code: "SP_SYNC_FAIL"; vars: z.infer<typeof SpSyncFailVarsSchema> };

export interface RenderedFallbackMessage {
  subject: string;
  textBody: string;
  actionUrl: string;
}

export interface RenderedKakaoParams {
  variables: Record<string, string>;
  buttonName: string;
  buttonUrl: string;
}

/**
 * Validates template variables and builds Solapi Kakao template params (`#{var}` keys)
 * per docs/SPEC.md section 3.7.
 */
export function buildKakaoTemplateParams(payload: NotificationPayload): RenderedKakaoParams {
  switch (payload.code) {
    case "SP_PENDING": {
      const v = SpPendingVarsSchema.parse(payload.vars);
      return {
        variables: {
          "#{store}": v.store,
          "#{count}": String(v.count),
        },
        buttonName: "답변 검토 및 승인",
        buttonUrl: v.url,
      };
    }
    case "SP_DIGEST": {
      const v = SpDigestVarsSchema.parse(payload.vars);
      return {
        variables: {
          "#{store}": v.store,
          "#{date}": v.date,
          "#{orders}": String(v.orders),
          "#{revenue}": v.revenue,
          "#{unanswered}": String(v.unanswered),
        },
        buttonName: "대시보드 보기",
        buttonUrl: v.url,
      };
    }
    case "SP_KEY_EXPIRY": {
      const v = SpKeyExpiryVarsSchema.parse(payload.vars);
      return {
        variables: {
          "#{store}": v.store,
          "#{days}": String(v.days),
        },
        buttonName: "API 키 재연결",
        buttonUrl: v.url,
      };
    }
    case "SP_SYNC_FAIL": {
      const v = SpSyncFailVarsSchema.parse(payload.vars);
      return {
        variables: {
          "#{store}": v.store,
          "#{platform}": v.platform,
        },
        buttonName: "연동 상태 확인",
        buttonUrl: v.url,
      };
    }
  }
}

/**
 * Renders Korean fallback notification copy (합쇼체) for email magic-link delivery
 * when Kakao AlimTalk templates are pending approval (BUILD-PLAN.md section 3 slip rule).
 */
export function renderFallbackMessage(payload: NotificationPayload): RenderedFallbackMessage {
  switch (payload.code) {
    case "SP_PENDING": {
      const v = SpPendingVarsSchema.parse(payload.vars);
      return {
        subject: `[셀러 펄스] ${v.store} 승인 대기 문의 ${v.count}건이 있습니다`,
        textBody: [
          `안녕하세요, ${v.store} 사장님.`,
          `현재 승인을 기다리는 고객 문의 초안 ${v.count}건이 준비되었습니다.`,
          `아래 링크에서 내용을 확인하신 후 승인해 주시기 바랍니다.`,
          v.url,
        ].join("\n"),
        actionUrl: v.url,
      };
    }
    case "SP_DIGEST": {
      const v = SpDigestVarsSchema.parse(payload.vars);
      return {
        subject: `[셀러 펄스] ${v.store} ${v.date} 오전 요약 리포트입니다`,
        textBody: [
          `[${v.store}] ${v.date} 운영 요약입니다.`,
          `- 주문 건수: ${v.orders}건`,
          `- 매출 금액: ${v.revenue}`,
          `- 미답변 문의: ${v.unanswered}건`,
          ...(v.summary ? ["", v.summary] : []),
          "",
          `상세 내역 확인: ${v.url}`,
        ].join("\n"),
        actionUrl: v.url,
      };
    }
    case "SP_KEY_EXPIRY": {
      const v = SpKeyExpiryVarsSchema.parse(payload.vars);
      return {
        subject: `[셀러 펄스] ${v.store} 쿠팡 API 키 만료 ${v.days}일 전입니다`,
        textBody: [
          `안녕하세요, ${v.store} 사장님.`,
          `쿠팡 WING API 키 만료일까지 ${v.days}일 남았습니다.`,
          `동기화가 중단되지 않도록 아래 링크에서 새 키를 연결해 주시기 바랍니다.`,
          v.url,
        ].join("\n"),
        actionUrl: v.url,
      };
    }
    case "SP_SYNC_FAIL": {
      const v = SpSyncFailVarsSchema.parse(payload.vars);
      return {
        subject: `[셀러 펄스] ${v.store} ${v.platform} 연동 확인이 필요합니다`,
        textBody: [
          `안녕하세요, ${v.store} 사장님.`,
          `${v.platform} 주문·문의 동기화가 3회 연속 실패했습니다.`,
          `아래 링크에서 API 인증 정보 및 IP 허용 목록을 확인해 주시기 바랍니다.`,
          v.url,
        ].join("\n"),
        actionUrl: v.url,
      };
    }
  }
}
