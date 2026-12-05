import {
  AlreadyAnsweredError,
  type AppError,
  AuthError,
  IpNotAllowedError,
  RateLimitError,
  UpstreamError,
  ValidationError,
} from "@seller-pulse/core";
import { z } from "zod";

export const NaverErrorBodySchema = z
  .object({
    code: z.string().optional(),
    message: z.string().optional(),
    timestamp: z.string().optional(),
    traceId: z.string().optional(),
  })
  .passthrough();

export type NaverErrorBody = z.infer<typeof NaverErrorBodySchema>;

export interface ParsedNaverError {
  code?: string;
  traceId?: string;
}

export function extractNaverErrorInfo(
  body: unknown,
  traceIdHeader?: string | null,
): ParsedNaverError {
  const parsed = NaverErrorBodySchema.safeParse(body);
  const code = parsed.success ? parsed.data.code : undefined;
  const bodyTraceId = parsed.success ? parsed.data.traceId : undefined;
  const traceId = traceIdHeader ?? bodyTraceId ?? undefined;
  return { code, traceId };
}

/**
 * Maps Naver Commerce API HTTP status + error code per docs/INTEGRATIONS.md section 1.8 & 1.4.
 */
export function mapNaverError(
  status: number,
  body: unknown,
  traceIdHeader?: string | null,
  context: "token" | "reply" | "api" = "api",
): AppError {
  const { code } = extractNaverErrorInfo(body, traceIdHeader);

  if (status === 401) {
    return new AuthError("Naver authentication failed", {
      httpStatus: 401,
      platformCode: code ?? "GW.AUTHN",
    });
  }

  if (status === 403) {
    if (code === "GW.IP_NOT_ALLOWED") {
      return new IpNotAllowedError("Naver egress IP is not in API호출 IP allow-list", {
        httpStatus: 403,
        platformCode: code,
      });
    }
    return new AuthError("Naver authorization denied", {
      httpStatus: 403,
      platformCode: code,
    });
  }

  if (status === 429) {
    return new RateLimitError("Naver rate or quota limit exceeded", {
      httpStatus: 429,
      platformCode: code ?? "GW.RATE_LIMIT",
    });
  }

  if (status === 400) {
    if (context === "reply") {
      if (code === "ERR-NC-101010") {
        return new AlreadyAnsweredError("Naver inquiry was already answered on platform", {
          httpStatus: 400,
          platformCode: code,
        });
      }
      if (code === "ERR-NC-101007" || code === "ERR-NC-101008") {
        return new AuthError("Naver inquiry reply permission or seller error", {
          httpStatus: 400,
          platformCode: code,
        });
      }
    }
    if (context === "token") {
      return new AuthError("Naver token request rejected (check client_id, secret, or clock)", {
        httpStatus: 400,
        platformCode: code,
      });
    }
    return new ValidationError(`Naver request validation error (${code ?? "400"})`);
  }

  if (status >= 500) {
    return new UpstreamError(`Naver upstream error HTTP ${status}`, {
      retryable: true,
      httpStatus: status,
      platformCode: code,
    });
  }

  return new UpstreamError(`Naver unexpected HTTP ${status}`, {
    retryable: false,
    httpStatus: status,
    platformCode: code,
  });
}
