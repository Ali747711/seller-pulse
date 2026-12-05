import type { InquiryKind } from "@seller-pulse/core";
import { z } from "zod";
import { scrubForLlm } from "./scrubber.js";

export const PROMPT_VERSION = "v1";

export const StoreProfileSchema = z
  .object({
    tone: z.string().optional(),
    shippingPolicy: z.string().optional(),
    returnPolicy: z.string().optional(),
    storeName: z.string().optional(),
  })
  .passthrough();

export type StoreProfile = z.infer<typeof StoreProfileSchema>;

export interface OrderContextSnippet {
  status: string;
  statusGroup: string;
  productName: string | null;
  trackingCompany: string | null;
  trackingNo: string | null;
}

export interface DraftPromptInput {
  kind: InquiryKind;
  productName: string | null;
  platformOrderId: string | null;
  bodyText: string;
  storeProfile?: StoreProfile;
  orderContext?: OrderContextSnippet | null;
}

export interface BuiltDraftPrompt {
  promptVersion: string;
  systemInstruction: string;
  userPrompt: string;
  scrubbedBodyText: string;
}

/**
 * Builds the Korean CS reply prompt v1 after scrubbing PII from buyer text.
 */
export function buildDraftPrompt(input: DraftPromptInput): BuiltDraftPrompt {
  const scrubbedBodyText = scrubForLlm(input.bodyText);
  const profile = input.storeProfile ?? {};

  const systemInstruction = [
    "당신은 한국 온라인 쇼핑몰(스마트스토어/쿠팡) 판매자의 고객응대(CS) 답변 초안 작성 도우미입니다.",
    "반드시 정중한 한국어 해요체로 작성하고, 확인되지 않은 배송일정·환불 보장·개인정보는 임의로 지어내지 마세요.",
    "구매자 이름·전화번호·주소 등 개인정보를 묻거나 노출하지 마세요.",
    "응답은 반드시 아래 JSON 스키마만 출력하세요:",
    '{"draft_text": "판매자가 검토할 한국어 답변 초안 (150~500자)", "risk_flags": ["refund"|"legal"|"complaint"|"medical"|"unknown_policy"]}',
  ].join("\n");

  const contextLines: string[] = [
    `문의 채널: ${input.kind}`,
    `상품명: ${input.productName ?? "미확인"}`,
    `주문번호: ${input.platformOrderId ?? "없음"}`,
  ];

  if (input.orderContext) {
    contextLines.push(`주문상태: ${input.orderContext.status} (${input.orderContext.statusGroup})`);
    if (input.orderContext.trackingCompany || input.orderContext.trackingNo) {
      contextLines.push(
        `배송정보: ${input.orderContext.trackingCompany ?? ""} ${input.orderContext.trackingNo ?? ""}`.trim(),
      );
    }
  }

  if (profile.tone) contextLines.push(`판매자 말투 선호: ${profile.tone}`);
  if (profile.shippingPolicy) contextLines.push(`배송 정책: ${profile.shippingPolicy}`);
  if (profile.returnPolicy) contextLines.push(`교환/반품 정책: ${profile.returnPolicy}`);

  contextLines.push("--- 구매자 문의 본문 (개인정보 마스킹됨) ---");
  contextLines.push(scrubbedBodyText);

  return {
    promptVersion: PROMPT_VERSION,
    systemInstruction,
    userPrompt: contextLines.join("\n"),
    scrubbedBodyText,
  };
}
