import { createHmac, randomBytes } from "node:crypto";
import {
  AuthError,
  ConfigError,
  RateLimitError,
  TimeoutError,
  UpstreamError,
  ValidationError,
} from "@seller-pulse/core";
import { createLogger, type Logger } from "@seller-pulse/observability";
import { z } from "zod";
import {
  buildKakaoTemplateParams,
  type NotificationPayload,
  type TemplateCode,
} from "./templates.js";

export const SOLAPI_SEND_URL = "https://api.solapi.com/messages/v4/send";
export const DEFAULT_SOLAPI_TIMEOUT_MS = 10_000;

export type FetchLike = typeof fetch;

export interface SolapiConfig {
  apiKey: string;
  apiSecret: string;
  senderKey: string; // Kakao pfId
  fromNumber?: string;
  templateIds: Partial<Record<TemplateCode, string>>;
  sendUrl?: string;
  timeoutMs?: number;
  fetchFn?: FetchLike;
  now?: () => Date;
  saltGenerator?: () => string;
  logger?: Logger;
}

const SolapiSuccessSchema = z
  .object({
    groupId: z.string().optional(),
    messageId: z.string().optional(),
    statusCode: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

export function buildSolapiAuthorizationHeader(params: {
  apiKey: string;
  apiSecret: string;
  dateIso: string;
  salt: string;
}): string {
  const signature = createHmac("sha256", params.apiSecret)
    .update(params.dateIso + params.salt, "utf8")
    .digest("hex");
  return `HMAC-SHA256 apiKey=${params.apiKey}, date=${params.dateIso}, salt=${params.salt}, signature=${signature}`;
}

export class SolapiClient {
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly senderKey: string;
  private readonly fromNumber?: string;
  private readonly templateIds: Partial<Record<TemplateCode, string>>;
  private readonly sendUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;
  private readonly now: () => Date;
  private readonly saltGenerator: () => string;
  private readonly logger: Logger;

  constructor(config: SolapiConfig) {
    if (!config.apiKey || !config.apiSecret || !config.senderKey) {
      throw new ConfigError("Solapi credentials and senderKey (pfId) are required");
    }
    this.apiKey = config.apiKey;
    this.apiSecret = config.apiSecret;
    this.senderKey = config.senderKey;
    this.fromNumber = config.fromNumber;
    this.templateIds = config.templateIds;
    this.sendUrl = config.sendUrl ?? SOLAPI_SEND_URL;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_SOLAPI_TIMEOUT_MS;
    this.fetchFn = config.fetchFn ?? fetch;
    this.now = config.now ?? (() => new Date());
    this.saltGenerator = config.saltGenerator ?? (() => randomBytes(16).toString("hex"));
    this.logger = config.logger ?? createLogger({ service: "sp-notify" });
  }

  hasApprovedTemplate(code: TemplateCode): boolean {
    const id = this.templateIds[code];
    return typeof id === "string" && id.trim().length > 0;
  }

  async sendAlimTalk(params: {
    toPhoneE164: string;
    payload: NotificationPayload;
    tenantHash?: string;
  }): Promise<{ providerMsgId: string }> {
    const templateId = this.templateIds[params.payload.code];
    if (!templateId) {
      throw new ConfigError(`Solapi template ID missing for ${params.payload.code}`);
    }

    const toDigits = params.toPhoneE164.replace(/[^0-9]/g, "");
    if (!toDigits) {
      throw new ValidationError("Recipient phone number is empty");
    }

    const rendered = buildKakaoTemplateParams(params.payload);
    const dateIso = this.now().toISOString();
    const salt = this.saltGenerator();
    const authHeader = buildSolapiAuthorizationHeader({
      apiKey: this.apiKey,
      apiSecret: this.apiSecret,
      dateIso,
      salt,
    });

    const body = {
      message: {
        to: toDigits,
        ...(this.fromNumber ? { from: this.fromNumber } : {}),
        type: "ATA",
        kakaoOptions: {
          pfId: this.senderKey,
          templateId,
          variables: rendered.variables,
          buttons: [
            {
              buttonType: "WL",
              buttonName: rendered.buttonName,
              linkMo: rendered.buttonUrl,
              linkPc: rendered.buttonUrl,
            },
          ],
          disableSms: true,
        },
      },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const startedAt = Date.now();

    let res: Response;
    try {
      res = await this.fetchFn(this.sendUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authHeader,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === "AbortError") {
        throw new TimeoutError("Solapi AlimTalk request timed out", { cause: err });
      }
      throw new UpstreamError("Solapi network request failed", { retryable: true, cause: err });
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 401 || res.status === 403) {
      throw new AuthError("Solapi authentication failed", { httpStatus: res.status });
    }
    if (res.status === 429) {
      throw new RateLimitError("Solapi rate limit exceeded", { httpStatus: 429 });
    }
    if (res.status >= 400 && res.status < 500) {
      throw new ValidationError(`Solapi rejected request with HTTP ${res.status}`);
    }
    if (res.status >= 500) {
      throw new UpstreamError(`Solapi upstream HTTP ${res.status}`, {
        retryable: true,
        httpStatus: res.status,
      });
    }

    const raw: unknown = await res.json();
    const parsed = SolapiSuccessSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ValidationError("Solapi returned unexpected JSON response", {
        cause: parsed.error,
      });
    }

    const providerMsgId = parsed.data.messageId ?? parsed.data.groupId ?? `solapi-${salt}`;
    this.logger.info(
      {
        tenant_hash: params.tenantHash,
        duration_ms: Date.now() - startedAt,
        status: "sent",
        template_code: params.payload.code,
      },
      "Solapi AlimTalk delivered",
    );

    return { providerMsgId };
  }
}
