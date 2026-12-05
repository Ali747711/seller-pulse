import type { ListOrdersResult, NormalizedOrder } from "@seller-pulse/core";
import { z } from "zod";
import type { CoupangCredentials, CoupangHttpClient } from "./client.js";
import { CoupangOrdersheetSchema, mapCoupangOrdersheet } from "./map-order.js";

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_PER_PAGE = 50;

export const COUPANG_POLL_ORDER_STATUSES = [
  "ACCEPT",
  "INSTRUCT",
  "DEPARTURE",
  "DELIVERING",
  "FINAL_DELIVERY",
] as const;

export const CoupangOrdersheetsResponseSchema = z.object({
  code: z.union([z.number(), z.string()]).optional(),
  message: z.string().optional(),
  data: z.array(CoupangOrdersheetSchema).default([]),
  nextToken: z.string().optional().nullable(),
});

export function formatKstDate(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/**
 * Polls the last 3 days across all 5 active shipment statuses per docs/INTEGRATIONS.md 2.3.
 */
export async function fetchCoupangOrders(
  http: CoupangHttpClient,
  creds: CoupangCredentials,
  since: Date,
  options: { now?: Date; tenantHash?: string } = {},
): Promise<ListOrdersResult> {
  const now = options.now ?? new Date();
  // Always look back 3 days to catch status transitions on recent orders (INTEGRATIONS.md 2.3).
  const fromDate = new Date(now.getTime() - THREE_DAYS_MS);
  const createdAtFrom = `${formatKstDate(fromDate)}%2B09:00`;
  const createdAtTo = `${formatKstDate(now)}%2B09:00`;
  const path = `/v2/providers/openapi/apis/api/v5/vendors/${encodeURIComponent(creds.vendorId)}/ordersheets`;

  const deduped = new Map<string, NormalizedOrder>();
  let maxChangedAtMs = since.getTime();

  for (const status of COUPANG_POLL_ORDER_STATUSES) {
    let nextToken: string | undefined;

    for (;;) {
      const parts = [
        `createdAtFrom=${createdAtFrom}`,
        `createdAtTo=${createdAtTo}`,
        `status=${status}`,
        `maxPerPage=${MAX_PER_PAGE}`,
      ];
      if (nextToken) {
        parts.push(`nextToken=${encodeURIComponent(nextToken)}`);
      }
      const query = parts.join("&");

      const res = await http.requestJson(creds, {
        method: "GET",
        path,
        query,
        schema: CoupangOrdersheetsResponseSchema,
        tenantHash: options.tenantHash,
      });

      for (const sheet of res.data) {
        for (const order of mapCoupangOrdersheet(sheet)) {
          deduped.set(order.platformLineId, order);
          if (order.statusChangedAt && order.statusChangedAt.getTime() > maxChangedAtMs) {
            maxChangedAtMs = order.statusChangedAt.getTime();
          }
        }
      }

      if (!res.nextToken || res.data.length === 0) {
        break;
      }
      nextToken = res.nextToken;
    }
  }

  return {
    orders: Array.from(deduped.values()),
    nextCursor: new Date(maxChangedAtMs),
  };
}
