import {
  NormalizedOrderSchema,
  type NormalizedOrder,
  type OrderStatusGroup,
} from "@seller-pulse/core";
import { z } from "zod";

export const NaverProductOrderDetailSchema = z
  .object({
    order: z
      .object({
        orderId: z.string().min(1),
        orderDate: z.string().optional(),
        paymentDate: z.string().optional(),
      })
      .passthrough()
      .optional(),
    productOrder: z
      .object({
        productOrderId: z.string().min(1),
        productOrderStatus: z.string().min(1),
        claimStatus: z.string().optional(),
        productName: z.string().optional(),
        quantity: z.number().int().nonnegative().optional(),
        totalPaymentAmount: z.number().int().optional(),
        initialPaymentAmount: z.number().int().optional(),
        lastChangedDate: z.string().optional(),
      })
      .passthrough(),
    delivery: z
      .object({
        deliveryCompany: z.string().optional(),
        trackingNumber: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type NaverProductOrderDetail = z.infer<typeof NaverProductOrderDetailSchema>;

export function mapNaverOrderStatusGroup(status: string, claimStatus?: string): OrderStatusGroup {
  const effective = (claimStatus && claimStatus.length > 0 ? claimStatus : status).toUpperCase();

  if (effective.startsWith("CANCEL")) return "cancel";
  if (effective.startsWith("RETURN")) return "return";
  if (effective.startsWith("EXCHANGE")) return "exchange";

  switch (status.toUpperCase()) {
    case "PAYMENT_WAITING":
    case "PAYED":
      return "paid";
    case "PRODUCT_PREPARE":
    case "DELIVERING_PREPARE":
      return "preparing";
    case "DELIVERING":
    case "DISPATCHED":
      return "shipped";
    case "DELIVERED":
    case "PURCHASE_DECIDED":
      return "delivered";
    case "CANCELED":
    case "CANCELED_BY_NOPAYMENT":
      return "cancel";
    case "RETURNED":
      return "return";
    case "EXCHANGED":
      return "exchange";
    default:
      return "other";
  }
}

function parseOptionalDate(value?: string): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Maps a Naver product-orders/query element to NormalizedOrder.
 * Explicitly picks only non-PII order fields and drops buyer/receiver/address/payment data.
 */
export function mapNaverProductOrder(raw: NaverProductOrderDetail): NormalizedOrder {
  const { order, productOrder, delivery } = raw;
  const orderId = order?.orderId ?? productOrder.productOrderId;
  const amount = productOrder.totalPaymentAmount ?? productOrder.initialPaymentAmount ?? null;

  return NormalizedOrderSchema.parse({
    platformOrderId: orderId,
    platformLineId: productOrder.productOrderId,
    status: productOrder.productOrderStatus,
    statusGroup: mapNaverOrderStatusGroup(
      productOrder.productOrderStatus,
      productOrder.claimStatus,
    ),
    productName: productOrder.productName ?? null,
    quantity: productOrder.quantity ?? null,
    amountKrw: amount !== null ? Math.trunc(amount) : null,
    orderedAt: parseOptionalDate(order?.orderDate),
    statusChangedAt: parseOptionalDate(productOrder.lastChangedDate ?? order?.paymentDate),
    trackingCompany: delivery?.deliveryCompany ?? null,
    trackingNo: delivery?.trackingNumber ?? null,
  });
}
