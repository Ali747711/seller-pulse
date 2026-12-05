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
import { extractCoupangErrorMessage, mapCoupangError } from "./errors.js";
import {
  COUPANG_BASE_URL,
  DEFAULT_COUPANG_TIMEOUT_MS,
  buildCoupangAuthorizationHeader,
} from "./hmac.js";
import { fetchCoupangProductInquiries } from "./inquiries.js";
import { fetchCoupangOrders } from "./orders.js";
import { CoupangRateLimiter } from "./rate-limiter.js";
import { checkCoupangInquiryAnswered, sendCoupangReply } from "./replies.js";

export interface CoupangCredentials {
  vendorId: string;
  accessKey: string;
  secretKey: string;
  replyBy?: string | null;
}

const CoupangSecretPayloadSchema = z.object({
  access_key: z.string().min(1),
  secret_key: z.string().min(1),
});

export function parseCoupangCredentials(creds: ChannelCredentials): CoupangCredentials {
  if (creds.platform !== "coupang") {
    throw new ValidationError(`Expected coupang credentials, got ${creds.platform}`);
  }
  const parsed = CoupangSecretPayloadSchema.safeParse(creds.secretPayload);
  if (!parsed.success) {
    throw new ValidationError("Invalid Coupang credential payload", { cause: parsed.error });
  }
  if (!creds.externalSellerId) {
    throw new ValidationError("Missing Coupang vendorId (externalSellerId)");
  }
  return {
    vendorId: creds.externalSellerId,
    accessKey: parsed.data.access_key,
    secretKey: parsed.data.secret_key,
    replyBy: creds.replyBy,
  };
}

export type FetchLike = typeof fetch;

export interface CoupangHttpClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  fetchFn?: FetchLike;
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  jitterFactor?: () => number;
  rateLimiter?: CoupangRateLimiter;
  logger?: Logger;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export interface CoupangRequestOptions<T> {
  method: "GET" | "POST";
  path: string;
  query?: string;
  body?: unknown;
  schema: z.ZodType<T>;
  context?: "api" | "reply";
  tenantHash?: string;
}

export class CoupangHttpClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly fetchFn: FetchLike;
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly jitterFactor: () => number;
  private readonly rateLimiter: CoupangRateLimiter;
  private readonly logger: Logger;

  constructor(options: CoupangHttpClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? COUPANG_BASE_URL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COUPANG_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleepMs = options.sleepMs ?? defaultSleep;
    this.jitterFactor = options.jitterFactor ?? Math.random;
    this.rateLimiter =
      options.rateLimiter ?? new CoupangRateLimiter({ nowMs: this.nowMs, sleepMs: this.sleepMs });
    this.logger = options.logger ?? createLogger({ service: "sp-coupang" });
  }

  now(): number {
    return this.nowMs();
  }

  private computeBackoffMs(attempt: number): number {
    const base = 250 * 2 ** (attempt - 1);
    const jitter = 0.5 + this.jitterFactor() * 0.5;
    return Math.round(base * jitter);
  }

  async requestJson<T>(creds: CoupangCredentials, opts: CoupangRequestOptions<T>): Promise<T> {
    const res = await this.requestJsonWithMeta(creds, opts);
    return res.data;
  }

  async requestJsonWithMeta<T>(
    creds: CoupangCredentials,
    opts: CoupangRequestOptions<T>,
  ): Promise<{ data: T; status: number }> {
    const query = opts.query ?? "";
    const url = `${this.baseUrl}${opts.path}${query ? `?${query}` : ""}`;

    let attempt = 1;
    while (attempt <= this.maxAttempts) {
      const startedAt = this.nowMs();
      await this.rateLimiter.waitTurn(creds.vendorId);

      const authHeader = buildCoupangAuthorizationHeader({
        accessKey: creds.accessKey,
        secretKey: creds.secretKey,
        method: opts.method,
        path: opts.path,
        query,
        date: new Date(this.nowMs()),
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: opts.method,
          headers: {
            "Content-Type": "application/json;charset=UTF-8",
            Authorization: authHeader,
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        const isAbort = err instanceof Error && err.name === "AbortError";
        const timeoutErr = isAbort
          ? new TimeoutError(`Coupang request timed out on ${opts.path}`, { cause: err })
          : err;

        this.logger.warn(
          {
            platform: "coupang",
            tenant_hash: opts.tenantHash,
            duration_ms: this.nowMs() - startedAt,
            status: isAbort ? "timeout" : "network_error",
            attempt,
          },
          `Coupang request failed on ${opts.path}`,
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
          throw new ValidationError(`Coupang response failed schema validation on ${opts.path}`, {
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

      const errorMessage = extractCoupangErrorMessage(errorBody);
      this.logger.warn(
        {
          platform: "coupang",
          tenant_hash: opts.tenantHash,
          duration_ms: this.nowMs() - startedAt,
          status: res.status,
          has_error_message: errorMessage.length > 0,
          attempt,
        },
        `Coupang API HTTP ${res.status} on ${opts.path}`,
      );

      const mapped = mapCoupangError(res.status, errorBody, opts.context ?? "api");

      // Stop immediately on 429 and non-retryable 4xx (and propagate READ_TIMED_OUT to caller for chunking).
      if (
        !mapped.retryable ||
        mapped.platformCode === "READ_TIMED_OUT" ||
        attempt >= this.maxAttempts
      ) {
        throw mapped;
      }

      await this.sleepMs(this.computeBackoffMs(attempt));
      attempt += 1;
    }

    throw new ConfigError("Unreachable retry state in CoupangHttpClient");
  }
}

export class CoupangPlatformClient implements PlatformClient {
  private readonly http: CoupangHttpClient;

  constructor(options: CoupangHttpClientOptions = {}) {
    this.http = new CoupangHttpClient(options);
  }

  async validateCredentials(creds: ChannelCredentials): Promise<void> {
    const coupangCreds = parseCoupangCredentials(creds);
    const now = new Date(this.http.now());
    await fetchCoupangProductInquiries(this.http, coupangCreds, now, {
      now,
      answeredType: "ALL",
      pageSize: 10,
    });
  }

  async listChangedOrders(creds: ChannelCredentials, since: Date): Promise<ListOrdersResult> {
    const coupangCreds = parseCoupangCredentials(creds);
    return fetchCoupangOrders(this.http, coupangCreds, since, {
      now: new Date(this.http.now()),
    });
  }

  async listUnansweredInquiries(
    creds: ChannelCredentials,
    since: Date,
  ): Promise<ListInquiriesResult> {
    const coupangCreds = parseCoupangCredentials(creds);
    return fetchCoupangProductInquiries(this.http, coupangCreds, since, {
      now: new Date(this.http.now()),
      answeredType: "NOANSWER",
    });
  }

  async isInquiryAnswered(
    creds: ChannelCredentials,
    params: CheckInquiryAnsweredParams,
  ): Promise<boolean> {
    const coupangCreds = parseCoupangCredentials(creds);
    return checkCoupangInquiryAnswered(this.http, coupangCreds, params);
  }

  async sendReply(creds: ChannelCredentials, params: SendReplyParams): Promise<SendReplyResult> {
    const coupangCreds = parseCoupangCredentials(creds);
    return sendCoupangReply(this.http, coupangCreds, params);
  }
}
