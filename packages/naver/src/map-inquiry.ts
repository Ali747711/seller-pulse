import { NormalizedInquirySchema, type NormalizedInquiry } from "@seller-pulse/core";
import { z } from "zod";

export const NaverCustomerInquiryItemSchema = z
  .object({
    inquiryNo: z.union([z.number().int(), z.string().min(1)]),
    category: z.string().optional().nullable(),
    title: z.string().optional().nullable(),
    inquiryContent: z.string().min(1),
    inquiryRegistrationDateTime: z.string().min(1),
    answered: z.boolean(),
    orderId: z.string().optional().nullable(),
    productName: z.string().optional().nullable(),
    // Explicitly ignored in mapper: customerId, customerName
  })
  .passthrough();

export type NaverCustomerInquiryItem = z.infer<typeof NaverCustomerInquiryItemSchema>;

export const NaverProductQnaItemSchema = z
  .object({
    questionId: z.union([z.number().int(), z.string().min(1)]),
    question: z.string().min(1),
    answered: z.boolean().optional().default(false),
    productName: z.string().optional().nullable(),
    createDate: z.string().min(1),
    // Explicitly ignored in mapper: maskedWriterId
  })
  .passthrough();

export type NaverProductQnaItem = z.infer<typeof NaverProductQnaItemSchema>;

/**
 * Maps a Naver /v1/pay-user/inquiries row to NormalizedInquiry.
 * Drops customerId and customerName per docs/INTEGRATIONS.md section 1.4.
 */
export function mapNaverCustomerInquiry(raw: NaverCustomerInquiryItem): NormalizedInquiry {
  const title = raw.title?.trim();
  const body = raw.inquiryContent.trim();
  const combinedBody =
    title && title.length > 0 && !body.startsWith(title) ? `${title}\n${body}` : body;

  return NormalizedInquirySchema.parse({
    kind: "naver_customer_inquiry",
    platformInquiryId: String(raw.inquiryNo),
    platformOrderId: raw.orderId ?? null,
    productName: raw.productName ?? null,
    bodyText: combinedBody,
    askedAt: new Date(raw.inquiryRegistrationDateTime),
    answeredOnPlatform: raw.answered,
    dueAt: null,
  });
}

/**
 * Maps a Naver /v1/contents/qnas row to NormalizedInquiry.
 * Drops maskedWriterId per docs/INTEGRATIONS.md section 1.4.
 */
export function mapNaverProductQna(raw: NaverProductQnaItem): NormalizedInquiry {
  return NormalizedInquirySchema.parse({
    kind: "naver_product_qna",
    platformInquiryId: String(raw.questionId),
    platformOrderId: null,
    productName: raw.productName ?? null,
    bodyText: raw.question.trim(),
    askedAt: new Date(raw.createDate),
    answeredOnPlatform: Boolean(raw.answered),
    dueAt: null,
  });
}
