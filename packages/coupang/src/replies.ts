import {
  ConfigError,
  ValidationError,
  type SendReplyParams,
  type SendReplyResult,
} from "@seller-pulse/core";
import { z } from "zod";
import type { CoupangCredentials, CoupangHttpClient } from "./client.js";
import { fetchCoupangProductInquiries } from "./inquiries.js";

const CoupangReplyResponseSchema = z
  .object({
    code: z.union([z.number(), z.string()]).optional(),
    message: z.string().optional(),
  })
  .passthrough();

export const COUPANG_MIN_REPLY_LENGTH = 2;
export const COUPANG_MAX_REPLY_LENGTH = 1000;

/**
 * Checks whether a Coupang product inquiry already has an answer on the marketplace.
 */
export async function checkCoupangInquiryAnswered(
  http: CoupangHttpClient,
  creds: CoupangCredentials,
  params: { kind: SendReplyParams["kind"]; platformInquiryId: string; askedAt: Date },
  options: { now?: Date; tenantHash?: string } = {},
): Promise<boolean> {
  if (params.kind === "coupang_callcenter") {
    throw new ConfigError("coupang_callcenter is Phase 2");
  }
  if (params.kind !== "coupang_product_inquiry") {
    throw new ValidationError(`Unsupported Coupang inquiry kind: ${params.kind}`);
  }

  const now = options.now ?? new Date(http.now());
  const res = await fetchCoupangProductInquiries(http, creds, params.askedAt, {
    now,
    answeredType: "ANSWERED",
    tenantHash: options.tenantHash,
  });

  return res.inquiries.some(
    (item) => item.platformInquiryId === params.platformInquiryId && item.answeredOnPlatform,
  );
}

export async function sendCoupangReply(
  http: CoupangHttpClient,
  creds: CoupangCredentials,
  params: SendReplyParams,
  options: { tenantHash?: string } = {},
): Promise<SendReplyResult> {
  if (params.kind === "coupang_callcenter") {
    throw new ConfigError("coupang_callcenter is Phase 2");
  }
  if (params.kind !== "coupang_product_inquiry") {
    throw new ValidationError(`Unsupported Coupang inquiry kind: ${params.kind}`);
  }

  const replyText = params.replyText.trim();
  if (replyText.length < COUPANG_MIN_REPLY_LENGTH || replyText.length > COUPANG_MAX_REPLY_LENGTH) {
    throw new ValidationError(
      `Coupang reply length must be between ${COUPANG_MIN_REPLY_LENGTH} and ${COUPANG_MAX_REPLY_LENGTH} characters`,
    );
  }

  const replyBy = (params.replyBy ?? creds.replyBy ?? "").trim();
  if (!replyBy) {
    throw new ValidationError("Missing Coupang WING login ID (replyBy)");
  }

  const path = `/v2/providers/openapi/apis/api/v4/vendors/${encodeURIComponent(creds.vendorId)}/onlineInquiries/${encodeURIComponent(params.platformInquiryId)}/replies`;
  const result = await http.requestJsonWithMeta(creds, {
    method: "POST",
    path,
    body: {
      content: replyText,
      vendorId: creds.vendorId,
      replyBy,
    },
    schema: CoupangReplyResponseSchema,
    context: "reply",
    tenantHash: options.tenantHash,
  });

  return {
    platformStatus: result.status,
    platformCode: result.data.code !== undefined ? String(result.data.code) : undefined,
  };
}
