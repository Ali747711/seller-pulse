import { NormalizedInquirySchema, type NormalizedInquiry } from "@seller-pulse/core";
import { z } from "zod";

export const CoupangOnlineInquiryItemSchema = z
  .object({
    inquiryId: z.union([z.number().int(), z.string().min(1)]),
    productId: z.union([z.number().int(), z.string()]).optional().nullable(),
    sellerProductId: z.union([z.number().int(), z.string()]).optional().nullable(),
    sellerItemId: z.union([z.number().int(), z.string()]).optional().nullable(),
    vendorItemId: z.union([z.number().int(), z.string()]).optional().nullable(),
    productName: z.string().optional().nullable(),
    sellerProductName: z.string().optional().nullable(),
    content: z.string().min(1),
    inquiryAt: z.string().min(1),
    orderIds: z
      .array(z.union([z.number().int(), z.string()]))
      .optional()
      .default([]),
    commentDtoList: z.array(z.unknown()).optional().default([]),
  })
  .passthrough();

export type CoupangOnlineInquiryItem = z.infer<typeof CoupangOnlineInquiryItemSchema>;

/**
 * Maps a Coupang onlineInquiries item to NormalizedInquiry.
 */
export function mapCoupangOnlineInquiry(raw: CoupangOnlineInquiryItem): NormalizedInquiry {
  const firstOrderId = raw.orderIds[0];
  return NormalizedInquirySchema.parse({
    kind: "coupang_product_inquiry",
    platformInquiryId: String(raw.inquiryId),
    platformOrderId: firstOrderId !== undefined ? String(firstOrderId) : null,
    productName: raw.productName ?? raw.sellerProductName ?? null,
    bodyText: raw.content.trim(),
    askedAt: new Date(raw.inquiryAt),
    answeredOnPlatform: raw.commentDtoList.length > 0,
    dueAt: null,
  });
}
