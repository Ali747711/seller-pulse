import { Inject, Injectable } from "@nestjs/common";
import { ConfigError, hashOneTimeToken, mintOneTimeToken } from "@seller-pulse/core";
import {
  consumeLoginToken,
  createLoginToken,
  lookupLoginTokenByHash,
  lookupUserForLoginByEmail,
  withTenant,
  type DbPool,
} from "@seller-pulse/db";
import { hashTenantId } from "@seller-pulse/observability";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import {
  APPROVAL_DEPS,
  type ApprovalServiceDeps,
  type RenderedResponse,
} from "./approval.service.js";
import { ko } from "./i18n/ko.js";
import {
  SESSION_COOKIE_NAME,
  createSignedSessionCookieValue,
  extractCookieValue,
  sanitizeNextPath,
  verifySignedSessionCookieValue,
  type SellerSession,
} from "./session.js";
import { renderTemplate } from "./views.js";

const LOGIN_TOKEN_TTL_MS = 30 * 60 * 1000;

const LoginBodySchema = z.object({
  email: z.string().trim().email(),
  next: z.string().optional(),
});

@Injectable()
export class AuthService {
  constructor(@Inject(APPROVAL_DEPS) private readonly deps: ApprovalServiceDeps) {}

  private requirePool(): DbPool {
    if (!this.deps.pool) {
      throw new ConfigError("Database connection is not configured");
    }
    return this.deps.pool;
  }

  private currentNow(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  getSessionFromRequest(req: FastifyRequest): SellerSession | null {
    const rawCookie = extractCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
    return verifySignedSessionCookieValue(rawCookie, this.currentNow());
  }

  renderLoginPage(
    statusCode: number,
    options: { nextPath?: string; notice?: string; error?: string } = {},
  ): RenderedResponse {
    return {
      statusCode,
      html: renderTemplate("login", {
        serviceName: ko.serviceName,
        labels: ko.auth,
        nextPath: sanitizeNextPath(options.nextPath),
        notice: options.notice ?? null,
        error: options.error ?? null,
      }),
    };
  }

  async requestMagicLoginLink(
    rawBody: unknown,
    options: { appBaseUrl?: string } = {},
  ): Promise<RenderedResponse> {
    const rawNext =
      typeof rawBody === "object" && rawBody !== null && "next" in rawBody
        ? String((rawBody as { next?: unknown }).next ?? "")
        : undefined;
    const nextPath = sanitizeNextPath(rawNext);

    const parsed = LoginBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return this.renderLoginPage(400, { nextPath, error: ko.auth.invalidEmailErr });
    }

    const pool = this.requirePool();
    const user = await lookupUserForLoginByEmail(pool, parsed.data.email);
    const now = this.currentNow();

    if (user) {
      const minted = mintOneTimeToken();
      await withTenant(pool, user.tenant_id, (tx) =>
        createLoginToken(tx, {
          tenantId: user.tenant_id,
          userId: user.user_id,
          tokenHash: minted.tokenHash,
          expiresAt: new Date(now.getTime() + LOGIN_TOKEN_TTL_MS),
        }),
      );

      const baseUrl = (
        options.appBaseUrl ??
        process.env["APP_BASE_URL"] ??
        "https://seller-pulse.local"
      ).replace(/\/+$/, "");
      const verifyUrl = `${baseUrl}/auth/verify?token=${encodeURIComponent(minted.rawToken)}&next=${encodeURIComponent(nextPath)}`;

      if (this.deps.emailDispatcher) {
        await this.deps.emailDispatcher.sendEmail({
          toEmail: parsed.data.email,
          subject: ko.auth.loginEmailSubject,
          textBody: `${ko.auth.loginEmailGreeting}\n${verifyUrl}`,
          templateCode: "LOGIN_MAGIC_LINK",
          tenantHash: hashTenantId(user.tenant_id),
        });
      } else {
        this.deps.logger.warn(
          {
            tenant_hash: hashTenantId(user.tenant_id),
            status: "skipped_unconfigured",
            template_code: "LOGIN_MAGIC_LINK",
          },
          "login magic link not sent (no email dispatcher configured)",
        );
      }
    }

    // Return identical response whether email exists or not to prevent account enumeration.
    return this.renderLoginPage(200, {
      nextPath,
      notice: ko.auth.linkRequestedNotice,
    });
  }

  async verifyMagicLoginToken(
    rawToken: string | undefined,
    rawNext: string | undefined,
    options: { ip?: string | null } = {},
  ): Promise<
    | { ok: true; cookieValue: string; redirectTo: string }
    | { ok: false; response: RenderedResponse }
  > {
    if (!rawToken || rawToken.length < 16) {
      return {
        ok: false,
        response: {
          statusCode: 400,
          html: renderTemplate("approval-result", {
            serviceName: ko.serviceName,
            tone: "err",
            title: ko.auth.verifyFailedTitle,
            message: ko.auth.verifyFailedBody,
          }),
        },
      };
    }

    const pool = this.requirePool();
    const lookup = await lookupLoginTokenByHash(pool, hashOneTimeToken(rawToken));
    if (!lookup) {
      return {
        ok: false,
        response: {
          statusCode: 404,
          html: renderTemplate("approval-result", {
            serviceName: ko.serviceName,
            tone: "err",
            title: ko.auth.verifyFailedTitle,
            message: ko.auth.verifyFailedBody,
          }),
        },
      };
    }

    const now = this.currentNow();
    const consumed = await withTenant(pool, lookup.tenant_id, (tx) =>
      consumeLoginToken(tx, {
        tokenId: lookup.id,
        tenantId: lookup.tenant_id,
        userId: lookup.user_id,
        ip: options.ip ?? null,
        now,
      }),
    );

    if (consumed.status !== "ok") {
      return {
        ok: false,
        response: {
          statusCode: consumed.status === "expired" ? 410 : 409,
          html: renderTemplate("approval-result", {
            serviceName: ko.serviceName,
            tone: "warn",
            title: ko.auth.verifyFailedTitle,
            message: ko.auth.verifyFailedBody,
          }),
        },
      };
    }

    const cookieValue = createSignedSessionCookieValue(
      {
        tenantId: lookup.tenant_id,
        userId: lookup.user_id,
        role: lookup.role,
      },
      now,
    );

    return {
      ok: true,
      cookieValue,
      redirectTo: sanitizeNextPath(rawNext),
    };
  }
}
