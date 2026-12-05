import {
  AlreadyAnsweredError,
  type AppError,
  AuthError,
  RateLimitError,
  UpstreamError,
  ValidationError,
} from "@seller-pulse/core";
import { z } from "zod";

const CoupangErrorBodySchema = z
  .object({
    code: z.union([z.number(), z.string()]).optional(),
    message: z.string().optional(),
    errorMessage: z.string().optional(),
    details: z.string().optional(),
  })
  .passthrough();

export function extractCoupangErrorMessage(body: unknown): string {
  if (typeof body === "string") return body;
  const parsed = CoupangErrorBodySchema.safeParse(body);
  if (!parsed.success) return "";
  return parsed.data.message ?? parsed.data.errorMessage ?? parsed.data.details ?? "";
}

/**
 * Maps Coupang WING Open API HTTP status and message per docs/INTEGRATIONS.md section 2.6.
 */
export function mapCoupangError(
  status: number,
  body: unknown,
  context: "api" | "reply" = "api",
): AppError {
  const message = extractCoupangErrorMessage(body);
  const lower = message.toLowerCase();

  if (status === 401 || status === 403) {
    return new AuthError("Coupang authentication or IP allow-list check failed", {
      httpStatus: status,
      platformCode: String(status),
    });
  }

  if (status === 429) {
    return new RateLimitError("Coupang rate limit exceeded", {
      httpStatus: 429,
      platformCode: "429",
    });
  }

  if (status === 400) {
    if (lower.includes("invalid vendor id")) {
      return new AuthError("Invalid Coupang vendor ID", {
        httpStatus: 400,
        platformCode: "INVALID_VENDOR_ID",
      });
    }
    if (context === "reply" && lower.includes("the same answer exists")) {
      return new AlreadyAnsweredError("Coupang inquiry already answered", {
        httpStatus: 400,
        platformCode: "ALREADY_ANSWERED",
      });
    }
    if (lower.includes("replyby") || lower.includes("wing login")) {
      return new ValidationError("Check your Coupang WING login ID (replyBy)");
    }
    if (lower.includes("read timed out")) {
      return new UpstreamError("Coupang read timed out", {
        retryable: true,
        httpStatus: 400,
        platformCode: "READ_TIMED_OUT",
      });
    }
    return new ValidationError("Coupang rejected request parameters (HTTP 400)");
  }

  if (status >= 500) {
    return new UpstreamError(`Coupang upstream error HTTP ${status}`, {
      retryable: true,
      httpStatus: status,
    });
  }

  return new UpstreamError(`Coupang unexpected HTTP ${status}`, {
    retryable: false,
    httpStatus: status,
  });
}
