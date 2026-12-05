import { ValidationError, type SendReplyParams, type SendReplyResult } from "@seller-pulse/core";
import { z } from "zod";
import type { NaverCredentials } from "./auth.js";
import type { NaverHttpClient } from "./client.js";
import { fetchNaverCustomerInquiries } from "./inquiries.js";
import { fetchNaverProductQnas } from "./qna.js";

const NaverReplyResponseSchema = z.unknown();

/**
 * Checks whether a Naver inquiry or Q&A already has an answer on the marketplace
 * before sending a reply (docs/INTEGRATIONS.md section 1.4 rule 4).
 */
export async function checkNaverInquiryAnswered(
  http: NaverHttpClient,
  creds: NaverCredentials,
  params: { kind: SendReplyParams["kind"]; platformInquiryId: string; askedAt: Date },
  options: { now?: Date; tenantHash?: string } = {},
): Promise<boolean> {
  const now = options.now ?? new Date(http.now());

  if (params.kind === "naver_customer_inquiry") {
    const res = await fetchNaverCustomerInquiries(http, creds, params.askedAt, {
      now,
      answered: true,
      tenantHash: options.tenantHash,
    });
    return res.inquiries.some(
      (item) => item.platformInquiryId === params.platformInquiryId && item.answeredOnPlatform,
    );
  }

  if (params.kind === "naver_product_qna") {
    const res = await fetchNaverProductQnas(http, creds, params.askedAt, {
      now,
      answered: true,
      tenantHash: options.tenantHash,
    });
    return res.inquiries.some(
      (item) => item.platformInquiryId === params.platformInquiryId && item.answeredOnPlatform,
    );
  }

  throw new ValidationError(`Unsupported Naver inquiry kind: ${params.kind}`);
}

export async function sendNaverReply(
  http: NaverHttpClient,
  creds: NaverCredentials,
  params: SendReplyParams,
  options: { tenantHash?: string } = {},
): Promise<SendReplyResult> {
  const replyText = params.replyText.trim();
  if (replyText.length === 0) {
    throw new ValidationError("Reply text must not be empty");
  }

  if (params.kind === "naver_customer_inquiry") {
    const id = encodeURIComponent(params.platformInquiryId);
    const result = await http.requestJsonWithMeta(creds, {
      method: "POST",
      path: `/v1/pay-merchant/inquiries/${id}/answer`,
      body: { answerComment: replyText },
      schema: NaverReplyResponseSchema,
      context: "reply",
      tenantHash: options.tenantHash,
    });
    return { platformStatus: result.status };
  }

  if (params.kind === "naver_product_qna") {
    const id = encodeURIComponent(params.platformInquiryId);
    const result = await http.requestJsonWithMeta(creds, {
      method: "PUT",
      path: `/v1/contents/qnas/${id}`,
      body: { commentContent: replyText },
      schema: NaverReplyResponseSchema,
      context: "reply",
      tenantHash: options.tenantHash,
    });
    return { platformStatus: result.status };
  }

  throw new ValidationError(`Unsupported Naver inquiry kind: ${params.kind}`);
}
