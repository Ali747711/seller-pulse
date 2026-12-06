import { Inject, Injectable } from "@nestjs/common";
import { ConfigError, hashOneTimeToken } from "@seller-pulse/core";
import {
  ALL_CONSENT_DOCS,
  getOnboardingContext,
  lookupOnboardingTokenByHash,
  recordOnboardingConsents,
  saveOwnerAlimTalkOptIn,
  withTenant,
  type DbPool,
  type OnboardingPageContext,
} from "@seller-pulse/db";
import { z } from "zod";
import {
  APPROVAL_DEPS,
  type ApprovalServiceDeps,
  type RenderedResponse,
} from "./approval.service.js";
import { connectValidatedMarketplaceChannel } from "./channel-connect.js";
import { ko } from "./i18n/ko.js";
import { renderTemplate } from "./views.js";

const DOC_VERSION = "2026-12-draft-u10";

const ConsentsFormSchema = z.object({
  terms: z.unknown(),
  dpa: z.unknown(),
  overseas_processing: z.unknown(),
  kakao_notice: z.unknown(),
});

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
    const result = await connectValidatedMarketplaceChannel(
      {
        pool,
        secretStore: this.deps.secretStore,
        clients: this.deps.clients,
        logger: this.deps.logger,
      },
      {
        tenantId: resolved.lookup.tenant_id,
        actorUserId: resolved.lookup.user_id,
        rawBody: body,
        egressIp,
        now: this.currentNow(),
        ip: meta.ip ?? null,
      },
    );

    const ctx = await withTenant(pool, resolved.lookup.tenant_id, (tx) =>
      getOnboardingContext(tx, resolved.lookup.tenant_id),
    );
    if (!ctx) {
      return renderResult(404, "err", ko.onboarding.pageTitle, ko.onboarding.notFoundBody);
    }

    if (!result.ok) {
      return renderOnboarding(400, rawToken, ctx, egressIp, { error: result.errorMessage });
    }
    return renderOnboarding(200, rawToken, ctx, egressIp, { success: result.successMessage });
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
