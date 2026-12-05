import {
  ConfigError,
  TimeoutError,
  ValidationError,
  type ChannelCredentials,
  type CheckInquiryAnsweredParams,
  type ListInquiriesResult,
  type ListOrdersResult,
  type PlatformClient,
  type SendReplyParams,
  type SendReplyResult,
} from "@seller-pulse/core";
import { createLogger, type Logger } from "@seller-pulse/observability";
import { z } from "zod";
import {
  DEFAULT_NAVER_TIMEOUT_MS,
  NAVER_BASE_URL,
  NaverTokenCache,
  requestNaverToken,
  type FetchLike,
  type NaverCredentials,
} from "./auth.js";
import { extractNaverErrorInfo, mapNaverError } from "./errors.js";
import { fetchNaverCustomerInquiries } from "./inquiries.js";
import { fetchNaverChangedOrders } from "./orders.js";
import { fetchNaverProductQnas } from "./qna.js";
import { NaverRateLimiter } from "./rate-limiter.js";
import { checkNaverInquiryAnswered, sendNaverReply } from "./replies.js";

const NaverSecretPayloadSchema = z.object({
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  account_id: z.string().min(1).optional(),
});

export function parseNaverCredentials(creds: ChannelCredentials): NaverCredentials {
  if (creds.platform !== "naver") {
    throw new ValidationError(`Expected naver credentials, got ${creds.platform}`);
  }
  const parsed = NaverSecretPayloadSchema.safeParse(creds.secretPayload);
  if (!parsed.success) {
    throw new ValidationError("Invalid Naver credential payload", { cause: parsed.error });
  }
  return {
    clientId: parsed.data.client_id,
    clientSecret: parsed.data.client_secret,
    accountId: parsed.data.account_id,
  };
}

export interface NaverHttpClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  fetchFn?: FetchLike;
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  jitterFactor?: () => number;
  rateLimiter?: NaverRateLimiter;
  tokenCache?: NaverTokenCache;
  logger?: Logger;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export interface NaverRequestOptions<T> {
  method: "GET" | "POST" | "PUT";
  path: string;
  query?: URLSearchParams;
  body?: unknown;
  schema: z.ZodType<T>;
  context?: "api" | "reply";
  tenantHash?: string;
}

export class NaverHttpClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly fetchFn: FetchLike;
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly jitterFactor: () => number;
  private readonly rateLimiter: NaverRateLimiter;
  private readonly tokenCache: NaverTokenCache;
  private readonly logger: Logger;

  constructor(options: NaverHttpClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? NAVER_BASE_URL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_NAVER_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleepMs = options.sleepMs ?? defaultSleep;
    this.jitterFactor = options.jitterFactor ?? Math.random;
    this.tokenCache = options.tokenCache ?? new NaverTokenCache();
    this.rateLimiter =
      options.rateLimiter ?? new NaverRateLimiter({ nowMs: this.nowMs, sleepMs: this.sleepMs });
    this.logger = options.logger ?? createLogger({ service: "sp-naver" });
  }

  now(): number {
    return this.nowMs();
  }

  async getAccessToken(creds: NaverCredentials, forceRefresh = false): Promise<string> {
    if (!forceRefresh) {
      const cached = this.tokenCache.get(creds, this.nowMs());
      if (cached) return cached;
    } else {
      this.tokenCache.invalidate(creds);
    }

    const token = await requestNaverToken(creds, {
      fetchFn: this.fetchFn,
      nowMs: this.nowMs,
      timeoutMs: this.timeoutMs,
      baseUrl: this.baseUrl,
    });
    this.tokenCache.set(creds, token, this.nowMs());
    return token.access_token;
  }

  private computeBackoffMs(attempt: number): number {
    const base = 250 * 2 ** (attempt - 1);
    const jitter = 0.5 + this.jitterFactor() * 0.5;
    return Math.round(base * jitter);
  }

  async requestJson<T>(creds: NaverCredentials, opts: NaverRequestOptions<T>): Promise<T> {
    const res = await this.requestJsonWithMeta(creds, opts);
    return res.data;
  }

  async requestJsonWithMeta<T>(
    creds: NaverCredentials,
    opts: NaverRequestOptions<T>,
  ): Promise<{ data: T; status: number }> {
    const accountKey = `${creds.clientId}:${creds.accountId ?? "SELF"}`;
    const queryStr = opts.query?.toString();
    const url = `${this.baseUrl}${opts.path}${queryStr ? `?${queryStr}` : ""}`;

    let retriedAuth = false;
    let attempt = 1;

    while (attempt <= this.maxAttempts) {
      const startedAt = this.nowMs();
      const accessToken = await this.getAccessToken(creds, false);
      await this.rateLimiter.waitTurn(accountKey, opts.path);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: opts.method,
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        const isAbort = err instanceof Error && err.name === "AbortError";
        const timeoutErr = isAbort
          ? new TimeoutError(`Naver request timed out on ${opts.path}`, { cause: err })
          : err;

        this.logger.warn(
          {
            platform: "naver",
            tenant_hash: opts.tenantHash,
            duration_ms: this.nowMs() - startedAt,
            status: isAbort ? "timeout" : "network_error",
            attempt,
          },
          `Naver request failed on ${opts.path}`,
        );

        if (attempt < this.maxAttempts) {
          await this.sleepMs(this.computeBackoffMs(attempt));
          attempt += 1;
          continue;
        }
        throw timeoutErr;
      } finally {
        clearTimeout(timer);
      }

      this.rateLimiter.recordHeaders(accountKey, opts.path, res.headers);
      const traceHeader = res.headers.get("GNCP-GW-Trace-ID");

      if (res.ok) {
        let raw: unknown;
        if (typeof res.text === "function") {
          const text = await res.text();
          raw = text.trim().length > 0 ? JSON.parse(text) : {};
        } else {
          raw = await res.json();
        }
        const parsed = opts.schema.safeParse(raw);
        if (!parsed.success) {
          throw new ValidationError(`Naver response failed schema validation on ${opts.path}`, {
            cause: parsed.error,
          });
        }
        return { data: parsed.data, status: res.status };
      }

      let errorBody: unknown;
      try {
        errorBody = await res.json();
      } catch {
        errorBody = null;
      }

      const info = extractNaverErrorInfo(errorBody, traceHeader);
      this.logger.warn(
        {
          platform: "naver",
          tenant_hash: opts.tenantHash,
          duration_ms: this.nowMs() - startedAt,
          status: res.status,
          platform_code: info.code,
          trace_id: info.traceId,
          attempt,
        },
        `Naver API HTTP ${res.status} on ${opts.path}`,
      );

      // 401 GW.AUTHN: refresh token and retry once without consuming retry attempts.
      if (
        res.status === 401 &&
        !retriedAuth &&
        (info.code === undefined || info.code === "GW.AUTHN")
      ) {
        retriedAuth = true;
        this.tokenCache.invalidate(creds);
        await this.getAccessToken(creds, true);
        continue;
      }

      const mapped = mapNaverError(res.status, errorBody, traceHeader, opts.context ?? "api");

      // 429 and non-retryable 4xx stop immediately.
      if (!mapped.retryable || attempt >= this.maxAttempts) {
        throw mapped;
      }

      await this.sleepMs(this.computeBackoffMs(attempt));
      attempt += 1;
    }

    throw new ConfigError("Unreachable retry state in NaverHttpClient");
  }
}

export class NaverPlatformClient implements PlatformClient {
  private readonly http: NaverHttpClient;

  constructor(options: NaverHttpClientOptions = {}) {
    this.http = new NaverHttpClient(options);
  }

  async validateCredentials(creds: ChannelCredentials): Promise<void> {
    const naverCreds = parseNaverCredentials(creds);
    await this.http.getAccessToken(naverCreds, true);
  }

  async listChangedOrders(creds: ChannelCredentials, since: Date): Promise<ListOrdersResult> {
    const naverCreds = parseNaverCredentials(creds);
    return fetchNaverChangedOrders(this.http, naverCreds, since, {
      now: new Date(this.http.now()),
    });
  }

  async listUnansweredInquiries(
    creds: ChannelCredentials,
    since: Date,
  ): Promise<ListInquiriesResult> {
    const naverCreds = parseNaverCredentials(creds);
    const now = new Date(this.http.now());
    const [customer, qna] = await Promise.all([
      fetchNaverCustomerInquiries(this.http, naverCreds, since, { now, answered: false }),
      fetchNaverProductQnas(this.http, naverCreds, since, { now, answered: false }),
    ]);

    const nextCursorMs = Math.max(customer.maxAskedAt.getTime(), qna.maxAskedAt.getTime());
    return {
      inquiries: [...customer.inquiries, ...qna.inquiries],
      nextCursor: new Date(nextCursorMs),
    };
  }

  async isInquiryAnswered(
    creds: ChannelCredentials,
    params: CheckInquiryAnsweredParams,
  ): Promise<boolean> {
    const naverCreds = parseNaverCredentials(creds);
    return checkNaverInquiryAnswered(this.http, naverCreds, params);
  }

  async sendReply(creds: ChannelCredentials, params: SendReplyParams): Promise<SendReplyResult> {
    const naverCreds = parseNaverCredentials(creds);
    return sendNaverReply(this.http, naverCreds, params);
  }
}
