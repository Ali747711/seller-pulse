import {
  UpstreamError,
  type ListInquiriesResult,
  type NormalizedInquiry,
} from "@seller-pulse/core";
import { z } from "zod";
import type { CoupangCredentials, CoupangHttpClient } from "./client.js";
import { CoupangOnlineInquiryItemSchema, mapCoupangOnlineInquiry } from "./map-inquiry.js";
import { formatKstDate } from "./orders.js";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * ONE_DAY_MS;
const DEFAULT_PAGE_SIZE = 50;
const TIMEOUT_FALLBACK_PAGE_SIZE = 10;

export const CoupangOnlineInquiriesResponseSchema = z.object({
  code: z.union([z.number(), z.string()]).optional(),
  message: z.string().optional(),
  data: z
    .object({
      content: z.array(CoupangOnlineInquiryItemSchema).default([]),
      pagination: z
        .object({
          currentPage: z.number().int().nonnegative().optional(),
          totalPages: z.number().int().nonnegative().optional(),
          totalElements: z.number().int().nonnegative().optional(),
          countPerPage: z.number().int().nonnegative().optional(),
        })
        .optional(),
    })
    .nullable()
    .optional(),
});

async function fetchWindow(
  http: CoupangHttpClient,
  creds: CoupangCredentials,
  startDate: Date,
  endDate: Date,
  answeredType: "ALL" | "ANSWERED" | "NOANSWER",
  pageSize: number,
  tenantHash?: string,
): Promise<NormalizedInquiry[]> {
  const path = `/v2/providers/openapi/apis/api/v5/vendors/${encodeURIComponent(creds.vendorId)}/onlineInquiries`;
  const inquiryStartAt = formatKstDate(startDate);
  const inquiryEndAt = formatKstDate(endDate);

  const items: NormalizedInquiry[] = [];
  let pageNum = 1;

  for (;;) {
    const query = [
      `vendorId=${encodeURIComponent(creds.vendorId)}`,
      `answeredType=${answeredType}`,
      `inquiryStartAt=${inquiryStartAt}`,
      `inquiryEndAt=${inquiryEndAt}`,
      `pageNum=${pageNum}`,
      `pageSize=${pageSize}`,
    ].join("&");

    const res = await http.requestJson(creds, {
      method: "GET",
      path,
      query,
      schema: CoupangOnlineInquiriesResponseSchema,
      tenantHash,
    });

    const content = res.data?.content ?? [];
    for (const row of content) {
      items.push(mapCoupangOnlineInquiry(row));
    }

    const totalPages = res.data?.pagination?.totalPages ?? 1;
    if (pageNum >= totalPages || content.length === 0) {
      break;
    }
    pageNum += 1;
  }

  return items;
}

/**
 * Fetches Coupang product inquiries in <= 7-day chunks (max range per API)
 * with 1-day/pageSize=10 fallback on "Read timed out" (docs/INTEGRATIONS.md 2.4).
 */
export async function fetchCoupangProductInquiries(
  http: CoupangHttpClient,
  creds: CoupangCredentials,
  since: Date,
  options: {
    now?: Date;
    answeredType?: "ALL" | "ANSWERED" | "NOANSWER";
    pageSize?: number;
    tenantHash?: string;
  } = {},
): Promise<ListInquiriesResult> {
  const now = options.now ?? new Date();
  const answeredType = options.answeredType ?? "NOANSWER";
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;

  const overlapStartMs = Math.min(since.getTime() - ONE_DAY_MS, now.getTime());
  const endMs = now.getTime();

  const deduped = new Map<string, NormalizedInquiry>();
  let maxAskedAtMs = since.getTime();

  let cursorMs = overlapStartMs;
  while (cursorMs <= endMs) {
    // 6-day step ensures inclusive start..end spans at most 7 calendar days.
    const chunkEndMs = Math.min(cursorMs + SEVEN_DAYS_MS - ONE_DAY_MS, endMs);

    let chunkItems: NormalizedInquiry[];
    try {
      chunkItems = await fetchWindow(
        http,
        creds,
        new Date(cursorMs),
        new Date(chunkEndMs),
        answeredType,
        pageSize,
        options.tenantHash,
      );
    } catch (err) {
      // Retry with 1-day chunks and pageSize=10 if Coupang returns 400 "Read timed out".
      if (err instanceof UpstreamError && err.platformCode === "READ_TIMED_OUT") {
        chunkItems = [];
        for (let dayMs = cursorMs; dayMs <= chunkEndMs; dayMs += ONE_DAY_MS) {
          const dayItems = await fetchWindow(
            http,
            creds,
            new Date(dayMs),
            new Date(dayMs),
            answeredType,
            TIMEOUT_FALLBACK_PAGE_SIZE,
            options.tenantHash,
          );
          chunkItems.push(...dayItems);
        }
      } else {
        throw err;
      }
    }

    for (const item of chunkItems) {
      deduped.set(item.platformInquiryId, item);
      if (item.askedAt.getTime() > maxAskedAtMs) {
        maxAskedAtMs = item.askedAt.getTime();
      }
    }

    cursorMs = chunkEndMs + ONE_DAY_MS;
  }

  return {
    inquiries: Array.from(deduped.values()),
    nextCursor: new Date(maxAskedAtMs),
  };
}
