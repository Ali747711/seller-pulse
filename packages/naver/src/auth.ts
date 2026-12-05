import { TimeoutError, ValidationError } from "@seller-pulse/core";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { mapNaverError } from "./errors.js";

export const NAVER_BASE_URL = "https://api.commerce.naver.com/external";
export const DEFAULT_NAVER_TIMEOUT_MS = 10_000;

export const NaverTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  token_type: z.string().min(1),
});
export type NaverTokenResponse = z.infer<typeof NaverTokenResponseSchema>;

export interface NaverCredentials {
  clientId: string;
  clientSecret: string;
  accountId?: string;
}

export interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

/**
 * Generates Naver Commerce API OAuth2 client_secret_sign.
 * Verified against docs/INTEGRATIONS.md 1.2 & apicenter.commerce.naver.com/docs/auth.
 */
export function naverClientSecretSign(
  clientId: string,
  clientSecret: string,
  timestampMs: number,
): string {
  const password = `${clientId}_${timestampMs}`;
  const hashed = bcrypt.hashSync(password, clientSecret);
  return Buffer.from(hashed, "utf-8").toString("base64");
}

export class NaverTokenCache {
  private readonly cache = new Map<string, CachedToken>();

  private key(creds: NaverCredentials): string {
    return `${creds.clientId}:${creds.accountId ?? "SELF"}`;
  }

  get(creds: NaverCredentials, nowMs = Date.now()): string | null {
    const entry = this.cache.get(this.key(creds));
    if (!entry) return null;
    if (nowMs >= entry.expiresAtMs) {
      this.cache.delete(this.key(creds));
      return null;
    }
    return entry.accessToken;
  }

  set(creds: NaverCredentials, token: NaverTokenResponse, nowMs = Date.now()): void {
    // Refresh 60s before expiry per docs/INTEGRATIONS.md section 1.2.
    const ttlMs = Math.max(0, token.expires_in - 60) * 1000;
    this.cache.set(this.key(creds), {
      accessToken: token.access_token,
      expiresAtMs: nowMs + ttlMs,
    });
  }

  invalidate(creds: NaverCredentials): void {
    this.cache.delete(this.key(creds));
  }
}

export type FetchLike = typeof fetch;

export async function requestNaverToken(
  creds: NaverCredentials,
  options: {
    fetchFn?: FetchLike;
    nowMs?: () => number;
    timeoutMs?: number;
    baseUrl?: string;
  } = {},
): Promise<NaverTokenResponse> {
  const fetchFn = options.fetchFn ?? fetch;
  const nowMs = options.nowMs ? options.nowMs() : Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_NAVER_TIMEOUT_MS;
  const baseUrl = options.baseUrl ?? NAVER_BASE_URL;

  const body = new URLSearchParams({
    client_id: creds.clientId,
    timestamp: String(nowMs),
    grant_type: "client_credentials",
    client_secret_sign: naverClientSecretSign(creds.clientId, creds.clientSecret, nowMs),
    type: creds.accountId ? "SELLER" : "SELF",
  });
  if (creds.accountId) {
    body.set("account_id", creds.accountId);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetchFn(`${baseUrl}/v1/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new TimeoutError("Naver token request timed out", { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  let jsonBody: unknown;
  try {
    jsonBody = await res.json();
  } catch {
    jsonBody = null;
  }

  if (!res.ok) {
    const traceHeader = res.headers.get("GNCP-GW-Trace-ID");
    throw mapNaverError(res.status, jsonBody, traceHeader, "token");
  }

  const parsed = NaverTokenResponseSchema.safeParse(jsonBody);
  if (!parsed.success) {
    throw new ValidationError("Naver token response failed schema validation", {
      cause: parsed.error,
    });
  }

  return parsed.data;
}
