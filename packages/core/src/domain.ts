import { z } from "zod";

export const PlatformSchema = z.enum(["naver", "coupang"]);
export type Platform = z.infer<typeof PlatformSchema>;

export const AuthModeSchema = z.enum(["naver_self", "naver_solution", "coupang_hmac"]);
export type AuthMode = z.infer<typeof AuthModeSchema>;

export const OrderStatusGroupSchema = z.enum([
  "paid",
  "preparing",
  "shipped",
  "delivered",
  "cancel",
  "return",
  "exchange",
  "other",
]);
export type OrderStatusGroup = z.infer<typeof OrderStatusGroupSchema>;

export const InquiryKindSchema = z.enum([
  "naver_product_qna",
  "naver_customer_inquiry",
  "coupang_product_inquiry",
  "coupang_callcenter",
]);
export type InquiryKind = z.infer<typeof InquiryKindSchema>;

export const InquiryStateSchema = z.enum([
  "new",
  "drafting",
  "draft_failed",
  "awaiting_approval",
  "approved",
  "sending",
  "sent",
  "rejected",
  "answered_elsewhere",
  "expired",
  "send_failed",
]);
export type InquiryState = z.infer<typeof InquiryStateSchema>;

export const RiskFlagSchema = z.enum(["refund", "legal", "complaint", "medical", "unknown_policy"]);
export type RiskFlag = z.infer<typeof RiskFlagSchema>;

/**
 * Normalized order row matching `orders` DDL without any buyer PII fields.
 */
export const NormalizedOrderSchema = z.object({
  platformOrderId: z.string().min(1),
  platformLineId: z.string().min(1),
  status: z.string().min(1),
  statusGroup: OrderStatusGroupSchema,
  productName: z.string().nullable(),
  quantity: z.number().int().nonnegative().nullable(),
  amountKrw: z.number().int().nullable(),
  orderedAt: z.date().nullable(),
  statusChangedAt: z.date().nullable(),
  trackingCompany: z.string().nullable(),
  trackingNo: z.string().nullable(),
});
export type NormalizedOrder = z.infer<typeof NormalizedOrderSchema>;

/**
 * Normalized inquiry row matching `inquiries` DDL without buyer identity fields.
 */
export const NormalizedInquirySchema = z.object({
  kind: InquiryKindSchema,
  platformInquiryId: z.string().min(1),
  platformOrderId: z.string().nullable(),
  productName: z.string().nullable(),
  bodyText: z.string().min(1),
  askedAt: z.date(),
  answeredOnPlatform: z.boolean(),
  dueAt: z.date().nullable(),
});
export type NormalizedInquiry = z.infer<typeof NormalizedInquirySchema>;

export interface ChannelCredentials {
  platform: Platform;
  authMode: AuthMode;
  externalSellerId: string;
  replyBy?: string | null;
  secretPayload: Record<string, string>;
}

export interface ListOrdersResult {
  orders: NormalizedOrder[];
  nextCursor: Date;
}

export interface ListInquiriesResult {
  inquiries: NormalizedInquiry[];
  nextCursor: Date;
}

export interface CheckInquiryAnsweredParams {
  kind: InquiryKind;
  platformInquiryId: string;
  askedAt: Date;
}

export interface SendReplyParams {
  kind: InquiryKind;
  platformInquiryId: string;
  replyText: string;
  replyBy?: string | null;
}

export interface SendReplyResult {
  platformStatus: number;
  platformCode?: string;
}

/**
 * Common marketplace contract implemented by `packages/naver` and `packages/coupang`.
 */
export interface PlatformClient {
  validateCredentials(creds: ChannelCredentials): Promise<void>;
  listChangedOrders(creds: ChannelCredentials, since: Date): Promise<ListOrdersResult>;
  listUnansweredInquiries(creds: ChannelCredentials, since: Date): Promise<ListInquiriesResult>;
  isInquiryAnswered(
    creds: ChannelCredentials,
    params: CheckInquiryAnsweredParams,
  ): Promise<boolean>;
  sendReply(creds: ChannelCredentials, params: SendReplyParams): Promise<SendReplyResult>;
}
