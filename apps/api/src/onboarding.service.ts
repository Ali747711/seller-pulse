import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import {
  AuthError,
  ConfigError,
  IpNotAllowedError,
  RateLimitError,
  hashOneTimeToken,
  type ChannelCredentials,
} from "@seller-pulse/core";
import { calculateCoupangKeyExpiresAt } from "@seller-pulse/coupang";
import {
  ALL_CONSENT_DOCS,
  getOnboardingContext,
  lookupOnboardingTokenByHash,
  recordOnboardingConsents,
  saveOwnerAlimTalkOptIn,
  upsertConnectedChannelAccount,
  withTenant,
  type DbPool,
  type OnboardingPageContext,
} from "@seller-pulse/db";
import { hashTenantId } from "@seller-pulse/observability";
import { z } from "zod";
import {
  APPROVAL_DEPS,
  type ApprovalServiceDeps,
  type RenderedResponse,
} from "./approval.service.js";
import { ko } from "./i18n/ko.js";
import { renderTemplate } from "./views.js";

const DOC_VERSION = "2026-12-draft-u10";

const ConsentsFormSchema = z.object({
  terms: z.unknown(),
  dpa: z.unknown(),
  overseas_processing: z.unknown(),
  kakao_notice: z.unknown(),
});

const NaverConnectSchema = z.object({
  platform: z.literal("naver"),
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().min(1),
});

const CoupangConnectSchema = z.object({
  platform: z.literal("coupang"),
  vendorId: z.string().trim().min(1),
  accessKey: z.string().trim().min(1),
  secretKey: z.string().trim().min(1),
  replyBy: z.string().trim().min(1),
});

const ConnectSchema = z.discriminatedUnion("platform", [NaverConnectSchema, CoupangConnectSchema]);

const NotifyFormSchema = z.object({
  phone: z.string().trim().min(9).max(20),
  kakaoOptIn: z.unknown().optional(),
});

function isChecked(val: unknown): boolean {
  return val === true || val === "1" || val === "on" || val === "true";
}

export function normalizeKoreanPhoneToE164(raw: string): string | null {
  const digits = raw.replace(/[^0-9+]/g, "");
  if (/^\+82[0-9]{9,10}$/.test(digits)) {
    return digits;
  }
  const onlyDigits = raw.replace(/[^0-9]/g, "");
  if (/^01[016789][0-9]{7,8}$/.test(onlyDigits)) {
    return `+82${onlyDigits.slice(1)}`;
  }
  return null;
}

function renderResult(
  statusCode: number,
  tone: "ok" | "warn" | "err",
  title: string,
  message: string,
): RenderedResponse {
  return {
    statusCode,
    html: renderTemplate("approval-result", {
      serviceName: ko.serviceName,
      tone,
      title,
      message,
    }),
  };
}

function renderOnboarding(
  statusCode: number,
  token: string,
  ctx: OnboardingPageContext,
  egressIp: string,
  flash: { success?: string; error?: string } = {},
): RenderedResponse {
  return {
    statusCode,
    html: renderTemplate("onboard", {
      serviceName: ko.serviceName,
      labels: ko.onboarding,
      token,
      tenantName: ctx.tenantName,
      ownerEmail: ctx.ownerEmail,
      phoneE164: ctx.phoneE164,
      kakaoOptInAt: ctx.kakaoOptInAt,
      acceptedSet: new Set(ctx.acceptedDocs),
      connectedAccounts: ctx.connectedAccounts,
      egressIp,
      flashSuccess: flash.success ?? null,
      flashError: flash.error ?? null,
    }),
  };
}

@Injectable()
export class OnboardingService {
  constructor(@Inject(APPROVAL_DEPS) private readonly deps: ApprovalServiceDeps) {}

  private requirePool(): DbPool {
    if (!this.deps.pool) {
      throw new ConfigError("Database connection is not configured");
    }
    return this.deps.pool;
  }

  private egressIp(): string {
    return process.env["EGRESS_IP"] ?? "34.64.248.250";
  }

  private currentNow(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private async resolveValidToken(rawToken: string) {
    if (!rawToken || rawToken.length < 16) {
      return { kind: "not_found" as const };
    }
    const pool = this.requirePool();
    const tokenHash = hashOneTimeToken(rawToken);
    const lookup = await lookupOnboardingTokenByHash(pool, tokenHash);
    if (!lookup) {
      return { kind: "not_found" as const };
    }
    if (lookup.expires_at.getTime() <= this.currentNow().getTime()) {
      return { kind: "expired" as const };
    }
    return { kind: "valid" as const, lookup };
  }

  async getOnboardingPage(rawToken: string): Promise<RenderedResponse> {
    const resolved = await this.resolveValidToken(rawToken);
    if (resolved.kind === "not_found") {
      return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
    }
    if (resolved.kind === "expired") {
      return renderResult(410, "warn", ko.onboarding.pageTitle, ko.onboarding.expiredBody);
    }

    const pool = this.requirePool();
    const ctx = await withTenant(pool, resolved.lookup.tenant_id, (tx) =>
      getOnboardingContext(tx, resolved.lookup.tenant_id),
    );
    if (!ctx) {
      return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
    }
    return renderOnboarding(200, rawToken, ctx, this.egressIp());
  }

  async submitConsents(
    rawToken: string,
    body: unknown,
    meta: { ip?: string | null; userAgent?: string | null } = {},
  ): Promise<RenderedResponse> {
    const resolved = await this.resolveValidToken(rawToken);
    if (resolved.kind === "not_found") {
      return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
    }
    if (resolved.kind === "expired") {
      return renderResult(410, "warn", ko.onboarding.pageTitle, ko.onboarding.expiredBody);
    }

    const pool = this.requirePool();
    const parsed = ConsentsFormSchema.safeParse(body);
    const allChecked =
      parsed.success && ALL_CONSENT_DOCS.every((doc) => isChecked(parsed.data[doc]));

    if (!allChecked) {
      const ctx = await withTenant(pool, resolved.lookup.tenant_id, (tx) =>
        getOnboardingContext(tx, resolved.lookup.tenant_id),
      );
      if (!ctx) {
        return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
      }
      return renderOnboarding(400, rawToken, ctx, this.egressIp(), {
        error: ko.onboarding.consentsMissingErr,
      });
    }

    const ctx = await withTenant(pool, resolved.lookup.tenant_id, async (tx) => {
      await recordOnboardingConsents(tx, {
        tenantId: resolved.lookup.tenant_id,
        userId: resolved.lookup.user_id,
        docVersion: DOC_VERSION,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
      });
      return getOnboardingContext(tx, resolved.lookup.tenant_id);
    });

    if (!ctx) {
      return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
    }
    return renderOnboarding(200, rawToken, ctx, this.egressIp(), {
      success: ko.onboarding.consentsSavedMsg,
    });
  }

  async connectMarketplace(
    rawToken: string,
    body: unknown,
    meta: { ip?: string | null } = {},
  ): Promise<RenderedResponse> {
    const resolved = await this.resolveValidToken(rawToken);
    if (resolved.kind === "not_found") {
      return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
    }
    if (resolved.kind === "expired") {
      return renderResult(410, "warn", ko.onboarding.pageTitle, ko.onboarding.expiredBody);
    }

    const pool = this.requirePool();
    const egressIp = this.egressIp();
    const parsed = ConnectSchema.safeParse(body);

    if (!parsed.success) {
      const ctx = await withTenant(pool, resolved.lookup.tenant_id, (tx) =>
        getOnboardingContext(tx, resolved.lookup.tenant_id),
      );
      if (!ctx) {
        return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
      }
      return renderOnboarding(400, rawToken, ctx, egressIp, {
        error: ko.onboarding.invalidInputErr,
      });
    }

    const data = parsed.data;
    const creds: ChannelCredentials =
      data.platform === "naver"
        ? {
            platform: "naver",
            authMode: "naver_self",
            externalSellerId: data.clientId,
            secretPayload: {
              client_id: data.clientId,
              client_secret: data.clientSecret,
            },
          }
        : {
            platform: "coupang",
            authMode: "coupang_hmac",
            externalSellerId: data.vendorId,
            replyBy: data.replyBy,
            secretPayload: {
              access_key: data.accessKey,
              secret_key: data.secretKey,
            },
          };

    try {
      // SPEC section 6.1 rule 1: validation failure NEVER stores the secret.
      await this.deps.clients[creds.platform].validateCredentials(creds);
    } catch (err) {
      this.deps.logger.warn(
        {
          tenant_hash: hashTenantId(resolved.lookup.tenant_id),
          platform: creds.platform,
          status: "connect_validation_failed",
          error_name: err instanceof Error ? err.name : "UnknownError",
        },
        "onboarding marketplace validation failed",
      );

      const ctx = await withTenant(pool, resolved.lookup.tenant_id, (tx) =>
        getOnboardingContext(tx, resolved.lookup.tenant_id),
      );
      if (!ctx) {
        return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
      }

      let errorMessage: string = ko.onboarding.authFailedErr;
      if (err instanceof IpNotAllowedError) {
        errorMessage = `${ko.onboarding.ipNotAllowedPrefix} ${egressIp}`;
      } else if (err instanceof RateLimitError) {
        errorMessage = ko.onboarding.rateLimitedErr;
      } else if (!(err instanceof AuthError)) {
        errorMessage = ko.onboarding.invalidInputErr;
      }
      return renderOnboarding(400, rawToken, ctx, egressIp, { error: errorMessage });
    }

    const accountId = randomUUID();
    const secretRef = await this.deps.secretStore.writeSecretJson(
      `sp-ca-${accountId}`,
      creds.secretPayload,
    );
    const keyExpiresAt =
      creds.platform === "coupang" ? calculateCoupangKeyExpiresAt(this.currentNow()) : null;

    const ctx = await withTenant(pool, resolved.lookup.tenant_id, async (tx) => {
      await upsertConnectedChannelAccount(tx, {
        id: accountId,
        tenantId: resolved.lookup.tenant_id,
        platform: creds.platform,
        authMode: creds.authMode,
        externalSellerId: creds.externalSellerId,
        replyBy: creds.replyBy ?? null,
        secretRef,
        keyExpiresAt,
        actorUserId: resolved.lookup.user_id,
        ip: meta.ip ?? null,
      });
      return getOnboardingContext(tx, resolved.lookup.tenant_id);
    });

    if (!ctx) {
      return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
    }
    return renderOnboarding(200, rawToken, ctx, egressIp, {
      success:
        creds.platform === "naver" ? ko.onboarding.connectNaverOk : ko.onboarding.connectCoupangOk,
    });
  }

  async saveNotifySettings(
    rawToken: string,
    body: unknown,
    meta: { ip?: string | null } = {},
  ): Promise<RenderedResponse> {
    const resolved = await this.resolveValidToken(rawToken);
    if (resolved.kind === "not_found") {
      return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
    }
    if (resolved.kind === "expired") {
      return renderResult(410, "warn", ko.onboarding.pageTitle, ko.onboarding.expiredBody);
    }

    const pool = this.requirePool();
    const egressIp = this.egressIp();
    const parsed = NotifyFormSchema.safeParse(body);
    const phoneE164 = parsed.success ? normalizeKoreanPhoneToE164(parsed.data.phone) : null;

    if (!parsed.success || !phoneE164) {
      const ctx = await withTenant(pool, resolved.lookup.tenant_id, (tx) =>
        getOnboardingContext(tx, resolved.lookup.tenant_id),
      );
      if (!ctx) {
        return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
      }
      return renderOnboarding(400, rawToken, ctx, egressIp, {
        error: ko.onboarding.invalidInputErr,
      });
    }

    const kakaoOptIn = isChecked(parsed.data.kakaoOptIn);
    const ctx = await withTenant(pool, resolved.lookup.tenant_id, async (tx) => {
      await saveOwnerAlimTalkOptIn(tx, {
        tenantId: resolved.lookup.tenant_id,
        userId: resolved.lookup.user_id,
        phoneE164,
        kakaoOptIn,
        onboardingTokenId: resolved.lookup.id,
        ip: meta.ip ?? null,
      });
      return getOnboardingContext(tx, resolved.lookup.tenant_id);
    });

    if (!ctx) {
      return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
    }
    return renderOnboarding(200, rawToken, ctx, egressIp, {
      success: ko.onboarding.notifySavedMsg,
    });
  }
}
