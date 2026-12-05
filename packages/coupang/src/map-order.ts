import {
  NormalizedOrderSchema,
  type NormalizedOrder,
  type OrderStatusGroup,
} from "@seller-pulse/core";
import { z } from "zod";

const CoupangOrderItemSchema = z
  .object({
    vendorItemId: z.union([z.number().int(), z.string().min(1)]),
    sellerProductName: z.string().optional().nullable(),
    vendorItemName: z.string().optional().nullable(),
    shippingCount: z.number().int().nonnegative().optional().nullable(),
    orderPrice: z.number().optional().nullable(),
    salesPrice: z.number().optional().nullable(),
  })
  .passthrough();

export const CoupangOrdersheetSchema = z
  .object({
    shipmentBoxId: z.union([z.number().int(), z.string().min(1)]),
    orderId: z.union([z.number().int(), z.string().min(1)]),
    orderedAt: z.string().optional().nullable(),
    paidAt: z.string().optional().nullable(),
    status: z.string().min(1),
    deliveryCompanyName: z.string().optional().nullable(),
    invoiceNumber: z.string().optional().nullable(),
    orderItems: z.array(CoupangOrderItemSchema).default([]),
    // Explicitly dropped: orderer, receiver, overseaShippingInfoDto, deliveryMessage, parcelPrintMessage
  })
  .passthrough();

export type CoupangOrdersheet = z.infer<typeof CoupangOrdersheetSchema>;

export function mapCoupangOrderStatusGroup(status: string): OrderStatusGroup {
  switch (status.toUpperCase()) {
    case "ACCEPT":
      return "paid";
    case "INSTRUCT":
      return "preparing";
    case "DEPARTURE":
    case "DELIVERING":
      return "shipped";
    case "FINAL_DELIVERY":
      return "delivered";
    default:
      return "other";
  }
}

function parseOptionalDate(value?: string | null): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Maps a Coupang ordersheet to NormalizedOrder rows, dropping all receiver/orderer/address PII.
 */
export function mapCoupangOrdersheet(sheet: CoupangOrdersheet): NormalizedOrder[] {
  const orderedAt = parseOptionalDate(sheet.orderedAt);
  const statusChangedAt = parseOptionalDate(sheet.paidAt ?? sheet.orderedAt);
  const statusGroup = mapCoupangOrderStatusGroup(sheet.status);
  const trackingCompany =
    sheet.deliveryCompanyName && sheet.deliveryCompanyName.length > 0
      ? sheet.deliveryCompanyName
      : null;
  const trackingNo =
    sheet.invoiceNumber && sheet.invoiceNumber.length > 0 ? sheet.invoiceNumber : null;

  return sheet.orderItems.map((item) => {
    const rawPrice = item.orderPrice ?? item.salesPrice ?? null;
    return NormalizedOrderSchema.parse({
      platformOrderId: String(sheet.orderId),
      platformLineId: `${String(sheet.shipmentBoxId)}:${String(item.vendorItemId)}`,
      status: sheet.status,
      statusGroup,
      productName: item.sellerProductName ?? item.vendorItemName ?? null,
      quantity: item.shippingCount ?? null,
      amountKrw: rawPrice !== null ? Math.trunc(rawPrice) : null,
      orderedAt,
      statusChangedAt,
      trackingCompany,
      trackingNo,
    });
  });
}
