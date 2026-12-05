import type { NormalizedInquiry } from "@seller-pulse/core";
import { z } from "zod";
import type { NaverCredentials } from "./auth.js";
import type { NaverHttpClient } from "./client.js";
import { NaverProductQnaItemSchema, mapNaverProductQna } from "./map-inquiry.js";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;

export const NaverProductQnasResponseSchema = z.object({
  totalPages: z.number().int().nonnegative().optional(),
  totalElements: z.number().int().nonnegative().optional(),
  last: z.boolean().optional(),
  contents: z.array(NaverProductQnaItemSchema).default([]),
});

export async function fetchNaverProductQnas(
  http: NaverHttpClient,
  creds: NaverCredentials,
  since: Date,
  options: { now?: Date; answered?: boolean; tenantHash?: string } = {},
): Promise<{ inquiries: NormalizedInquiry[]; maxAskedAt: Date }> {
  const now = options.now ?? new Date();
  const fromDate = new Date(Math.min(since.getTime() - ONE_DAY_MS, now.getTime()));

  const inquiries: NormalizedInquiry[] = [];
  let maxAskedAtMs = since.getTime();
  let page = 1;

  for (;;) {
    const query = new URLSearchParams({
      fromDate: fromDate.toISOString(),
      toDate: now.toISOString(),
      page: String(page),
      size: String(PAGE_SIZE),
    });
    if (options.answered !== undefined) {
      query.set("answered", String(options.answered));
    }

    const res = await http.requestJson(creds, {
      method: "GET",
      path: "/v1/contents/qnas",
      query,
      schema: NaverProductQnasResponseSchema,
      tenantHash: options.tenantHash,
    });

    for (const item of res.contents) {
      const mapped = mapNaverProductQna(item);
      inquiries.push(mapped);
      if (mapped.askedAt.getTime() > maxAskedAtMs) {
        maxAskedAtMs = mapped.askedAt.getTime();
      }
    }

    const totalPages = res.totalPages ?? 1;
    if (res.last === true || page >= totalPages || res.contents.length === 0) {
      break;
    }
    page += 1;
  }

  return { inquiries, maxAskedAt: new Date(maxAskedAtMs) };
}
