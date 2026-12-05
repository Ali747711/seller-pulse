import type { NormalizedInquiry } from "@seller-pulse/core";
import { z } from "zod";
import type { NaverCredentials } from "./auth.js";
import type { NaverHttpClient } from "./client.js";
import { NaverCustomerInquiryItemSchema, mapNaverCustomerInquiry } from "./map-inquiry.js";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 200;

export const NaverCustomerInquiriesResponseSchema = z.object({
  totalPages: z.number().int().nonnegative().optional(),
  totalElements: z.number().int().nonnegative().optional(),
  last: z.boolean().optional(),
  content: z.array(NaverCustomerInquiryItemSchema).default([]),
});

export function formatKstDate(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export async function fetchNaverCustomerInquiries(
  http: NaverHttpClient,
  creds: NaverCredentials,
  since: Date,
  options: { now?: Date; answered?: boolean; tenantHash?: string } = {},
): Promise<{ inquiries: NormalizedInquiry[]; maxAskedAt: Date }> {
  const now = options.now ?? new Date();
  // Subtract 1 day overlap per docs/INTEGRATIONS.md section 1.4 rule 1.
  const startDate = new Date(Math.min(since.getTime() - ONE_DAY_MS, now.getTime()));
  const startSearchDate = formatKstDate(startDate);
  const endSearchDate = formatKstDate(now);

  const inquiries: NormalizedInquiry[] = [];
  let maxAskedAtMs = since.getTime();
  let page = 1;

  for (;;) {
    const query = new URLSearchParams({
      startSearchDate,
      endSearchDate,
      page: String(page),
      size: String(PAGE_SIZE),
    });
    if (options.answered !== undefined) {
      query.set("answered", String(options.answered));
    }

    const res = await http.requestJson(creds, {
      method: "GET",
      path: "/v1/pay-user/inquiries",
      query,
      schema: NaverCustomerInquiriesResponseSchema,
      tenantHash: options.tenantHash,
    });

    for (const item of res.content) {
      const mapped = mapNaverCustomerInquiry(item);
      inquiries.push(mapped);
      if (mapped.askedAt.getTime() > maxAskedAtMs) {
        maxAskedAtMs = mapped.askedAt.getTime();
      }
    }

    const totalPages = res.totalPages ?? 1;
    if (res.last === true || page >= totalPages || res.content.length === 0) {
      break;
    }
    page += 1;
  }

  return { inquiries, maxAskedAt: new Date(maxAskedAtMs) };
}
