import type { ListOrdersResult, NormalizedOrder } from "@seller-pulse/core";
import { z } from "zod";
import type { NaverCredentials } from "./auth.js";
import type { NaverHttpClient } from "./client.js";
import { NaverProductOrderDetailSchema, mapNaverProductOrder } from "./map-order.js";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const MAX_BATCH_IDS = 300;

const LastChangedStatusItemSchema = z
  .object({
    productOrderId: z.string().min(1),
    orderId: z.string().optional(),
    lastChangedDate: z.string().optional(),
    lastChangedType: z.string().optional(),
    productOrderStatus: z.string().optional(),
  })
  .passthrough();

export const LastChangedStatusesResponseSchema = z.object({
  data: z
    .object({
      count: z.number().int().nonnegative().optional(),
      more: z
        .object({
          moreFrom: z.string().min(1),
          moreSequence: z.string().min(1),
        })
        .optional()
        .nullable(),
      lastChangeStatuses: z.array(LastChangedStatusItemSchema).default([]),
    })
    .nullable()
    .optional(),
});

export const ProductOrdersQueryResponseSchema = z.object({
  data: z.array(NaverProductOrderDetailSchema).default([]),
});

export async function fetchNaverChangedOrders(
  http: NaverHttpClient,
  creds: NaverCredentials,
  since: Date,
  options: { now?: Date; tenantHash?: string } = {},
): Promise<ListOrdersResult> {
  const now = options.now ?? new Date();
  // Overlap by 5 minutes per docs/INTEGRATIONS.md section 1.3.
  let windowStartMs = Math.min(since.getTime() - FIVE_MINUTES_MS, now.getTime());
  const endMs = now.getTime();

  const productOrderIds = new Set<string>();
  let maxChangedAtMs = since.getTime();

  while (windowStartMs < endMs) {
    const windowEndMs = Math.min(windowStartMs + ONE_DAY_MS, endMs);
    let pageFromIso = new Date(windowStartMs).toISOString();
    const pageToIso = new Date(windowEndMs).toISOString();
    let moreSequence: string | undefined;

    for (;;) {
      const query = new URLSearchParams({
        lastChangedFrom: pageFromIso,
        lastChangedTo: pageToIso,
        limitCount: String(MAX_BATCH_IDS),
      });
      if (moreSequence) {
        query.set("moreSequence", moreSequence);
      }

      const res = await http.requestJson(creds, {
        method: "GET",
        path: "/v1/pay-order/seller/product-orders/last-changed-statuses",
        query,
        schema: LastChangedStatusesResponseSchema,
        tenantHash: options.tenantHash,
      });

      const statuses = res.data?.lastChangeStatuses ?? [];
      for (const item of statuses) {
        productOrderIds.add(item.productOrderId);
        if (item.lastChangedDate) {
          const ts = new Date(item.lastChangedDate).getTime();
          if (!Number.isNaN(ts) && ts > maxChangedAtMs) {
            maxChangedAtMs = ts;
          }
        }
      }

      const more = res.data?.more;
      if (!more) {
        break;
      }
      pageFromIso = more.moreFrom;
      moreSequence = more.moreSequence;
    }

    windowStartMs = windowEndMs;
  }

  const allIds = Array.from(productOrderIds);
  const orders: NormalizedOrder[] = [];

  for (let i = 0; i < allIds.length; i += MAX_BATCH_IDS) {
    const batch = allIds.slice(i, i + MAX_BATCH_IDS);
    const detailRes = await http.requestJson(creds, {
      method: "POST",
      path: "/v1/pay-order/seller/product-orders/query",
      body: { productOrderIds: batch },
      schema: ProductOrdersQueryResponseSchema,
      tenantHash: options.tenantHash,
    });

    for (const detail of detailRes.data) {
      const mapped = mapNaverProductOrder(detail);
      if (mapped.statusChangedAt && mapped.statusChangedAt.getTime() > maxChangedAtMs) {
        maxChangedAtMs = mapped.statusChangedAt.getTime();
      }
      orders.push(mapped);
    }
  }

  return {
    orders,
    nextCursor: new Date(maxChangedAtMs),
  };
}
