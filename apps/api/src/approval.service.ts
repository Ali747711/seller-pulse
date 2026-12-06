import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import {
  AlreadyAnsweredError,
  AppError,
  ConfigError,
  hashOneTimeToken,
  type AuthMode,
  type ChannelCredentials,
  type InquiryKind,
  type Platform,
  type PlatformClient,
} from "@seller-pulse/core";
import {
  completeReplySent,
  getApprovalPageContext,
  insertAuditLog,
  lockAndBeginApproveSend,
  lookupApprovalByTokenHash,
  markReplyAnsweredElsewhere,
  markReplySendFailed,
  rejectApprovalDecision,
  withTenant,
  type ApprovalPageContext,
  type DbPool,
} from "@seller-pulse/db";
import type { ReplyDrafter } from "@seller-pulse/llm";
import { hashTenantId, type Logger } from "@seller-pulse/observability";
import type { SecretStore } from "@seller-pulse/secrets";
import { z } from "zod";
import { ko } from "./i18n/ko.js";
import { renderTemplate } from "./views.js";

export const APPROVAL_DEPS = Symbol("APPROVAL_DEPS");

export interface MagicLinkDispatcher {
  sendEmail(params: {
    toEmail: string;
    subject: string;
    textBody: string;
    templateCode: string;
    tenantHash: string;
  }): Promise<{ messageId: string }>;
}

export interface ApprovalServiceDeps {
  pool: DbPool | null;
  secretStore: SecretStore;
  clients: Record<Platform, PlatformClient>;
  logger: Logger;
  emailDispatcher?: MagicLinkDispatcher | null;
  drafter?: ReplyDrafter | null;
  ownsPool?: boolean;
  now?: () => Date;
}

export interface DispatchSendContext {
  tenantId: string;
  approvalId: string;
  inquiryId: string;
  kind: InquiryKind;
  platformInquiryId: string;
  askedAt: Date;
  platform: Platform;
  authMode: AuthMode;
  externalSellerId: string;
  replyBy: string | null;
  secretRef: string;
  replyText: string;
}

export interface RenderedResponse {
  statusCode: number;
  html: string;
}

const ApprovePayloadSchema = z.object({
  replyText: z.string(),
});

function formatKstDateTime(date: Date): string {
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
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

function renderForm(
  statusCode: number,
  token: string,
  ctx: ApprovalPageContext,
  options: { overrideText?: string; validationError?: string } = {},
): RenderedResponse {
  return {
    statusCode,
    html: renderTemplate("approval", {
      serviceName: ko.serviceName,
      labels: ko.approval,
      token,
      tenantName: ctx.tenantName,
      platformLabel: ko.approval.platformNames[ctx.platform],
      kindLabel: ko.approval.kindNames[ctx.kind],
      productName: ctx.inquiryProductName ?? ko.approval.noProductName,
      askedAtKst: formatKstDateTime(ctx.askedAt),
      bodyText: ctx.bodyText,
      platformOrderId: ctx.platformOrderId,
      orderContext: ctx.orderContext,
      riskFlagLabels: ctx.riskFlags.map((flag) => ko.approval.riskFlagNames[flag]),
      draftText: options.overrideText ?? ctx.draftText,
      validationError: options.validationError ?? null,
    }),
  };
}

@Injectable()
export class ApprovalService implements OnModuleDestroy {
  constructor(@Inject(APPROVAL_DEPS) private readonly deps: ApprovalServiceDeps) {}

  async onModuleDestroy(): Promise<void> {
    if (this.deps.ownsPool && this.deps.pool) {
      await this.deps.pool.end();
    }
  }

  private requirePool(): DbPool {
    if (!this.deps.pool) {
      throw new ConfigError("Database connection is not configured");
    }
    return this.deps.pool;
  }

  private currentNow(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  async getApprovalPage(
    rawToken: string,
    options: { draftId?: string; ip?: string | null } = {},
  ): Promise<RenderedResponse> {
    if (!rawToken || rawToken.length < 16) {
      return renderResult(404, "err", ko.approval.notFoundTitle, ko.approval.notFoundBody);
    }

    const pool = this.requirePool();
    const tokenHash = hashOneTimeToken(rawToken);
    const lookup = await lookupApprovalByTokenHash(pool, tokenHash);
    if (!lookup) {
      return renderResult(404, "err", ko.approval.notFoundTitle, ko.approval.notFoundBody);
    }

    const now = this.currentNow();
    const ctx = await withTenant(pool, lookup.tenant_id, async (tx) => {
      const pageCtx = await getApprovalPageContext(tx, lookup.id, options.draftId);
      if (!pageCtx) return null;

      await insertAuditLog(tx, {
        tenantId: lookup.tenant_id,
        actorType: "owner",
        action: "inquiry.view",
        objectType: "inquiry",
        objectId: pageCtx.inquiryId,
        ip: options.ip ?? null,
      });
      return pageCtx;
    });

    if (!ctx) {
      return renderResult(404, "err", ko.approval.notFoundTitle, ko.approval.notFoundBody);
    }

    if (
      ctx.decision !== null ||
      (ctx.inquiryState !== "awaiting_approval" && ctx.inquiryState !== "send_failed")
    ) {
      return renderResult(
        200,
        "warn",
        ko.approval.alreadyDecidedTitle,
        ko.approval.alreadyDecidedBody,
      );
    }

    if (ctx.expiresAt.getTime() <= now.getTime()) {
      return renderResult(410, "warn", ko.approval.expiredTitle, ko.approval.expiredBody);
    }

    return renderForm(200, rawToken, ctx);
  }

  async approveAndSend(
    rawToken: string,
    rawBody: unknown,
    options: { ip?: string | null } = {},
  ): Promise<RenderedResponse> {
    if (!rawToken || rawToken.length < 16) {
      return renderResult(404, "err", ko.approval.notFoundTitle, ko.approval.notFoundBody);
    }

    const pool = this.requirePool();
    const tokenHash = hashOneTimeToken(rawToken);
    const lookup = await lookupApprovalByTokenHash(pool, tokenHash);
    if (!lookup) {
      return renderResult(404, "err", ko.approval.notFoundTitle, ko.approval.notFoundBody);
    }

    const parsedBody = ApprovePayloadSchema.safeParse(rawBody);
    const submittedText = parsedBody.success ? parsedBody.data.replyText : "";
    const now = this.currentNow();

    const begin = await withTenant(pool, lookup.tenant_id, async (tx) =>
      lockAndBeginApproveSend(tx, {
        approvalId: lookup.id,
        submittedText,
        ip: options.ip ?? null,
        now,
      }),
    );

    if (begin.status === "not_found") {
      return renderResult(404, "err", ko.approval.notFoundTitle, ko.approval.notFoundBody);
    }
    if (begin.status === "expired") {
      return renderResult(410, "warn", ko.approval.expiredTitle, ko.approval.expiredBody);
    }
    if (begin.status === "already_decided" || begin.status === "invalid_state") {
      return renderResult(
        409,
        "warn",
        ko.approval.alreadyDecidedTitle,
        ko.approval.alreadyDecidedBody,
      );
    }
    if (begin.status === "edit_required_for_risk" || begin.status === "invalid_length") {
      const ctx = await withTenant(pool, lookup.tenant_id, async (tx) =>
        getApprovalPageContext(tx, lookup.id),
      );
      if (!ctx) {
        return renderResult(404, "err", ko.approval.notFoundTitle, ko.approval.notFoundBody);
      }
      const validationError =
        begin.status === "edit_required_for_risk"
          ? ko.approval.riskEditValidationError
          : begin.platform === "coupang" && submittedText.trim().length > 0
            ? ko.approval.coupangLengthError
            : ko.approval.emptyReplyValidationError;
      return renderForm(400, rawToken, ctx, {
        overrideText: submittedText,
        validationError,
      });
    }

    return this.dispatchReplyAndRecord(begin.context, { ip: options.ip ?? null });
  }

  async dispatchReplyAndRecord(
    sendCtx: DispatchSendContext,
    options: { ip?: string | null } = {},
  ): Promise<RenderedResponse> {
    const pool = this.requirePool();
    const tenantHash = hashTenantId(sendCtx.tenantId);
    const startedAt = Date.now();

    try {
      const secretPayload = await this.deps.secretStore.readSecretJson(sendCtx.secretRef);
      const creds: ChannelCredentials = {
        platform: sendCtx.platform,
        authMode: sendCtx.authMode,
        externalSellerId: sendCtx.externalSellerId,
        replyBy: sendCtx.replyBy,
        secretPayload,
      };
      const client = this.deps.clients[sendCtx.platform];

      const alreadyAnswered = await client.isInquiryAnswered(creds, {
        kind: sendCtx.kind,
        platformInquiryId: sendCtx.platformInquiryId,
        askedAt: sendCtx.askedAt,
      });

      if (alreadyAnswered) {
        await withTenant(pool, sendCtx.tenantId, async (tx) =>
          markReplyAnsweredElsewhere(tx, {
            tenantId: sendCtx.tenantId,
            inquiryId: sendCtx.inquiryId,
            ip: options.ip ?? null,
          }),
        );
        return renderResult(
          200,
          "warn",
          ko.approval.answeredElsewhereTitle,
          ko.approval.answeredElsewhereBody,
        );
      }

      const sendRes = await client.sendReply(creds, {
        kind: sendCtx.kind,
        platformInquiryId: sendCtx.platformInquiryId,
        replyText: sendCtx.replyText,
        replyBy: sendCtx.replyBy,
      });

      await withTenant(pool, sendCtx.tenantId, async (tx) =>
        completeReplySent(tx, {
          tenantId: sendCtx.tenantId,
          inquiryId: sendCtx.inquiryId,
          approvalId: sendCtx.approvalId,
          sentText: sendCtx.replyText,
          platformStatus: sendRes.platformStatus,
          platformCode: sendRes.platformCode ?? null,
          ip: options.ip ?? null,
        }),
      );

      this.deps.logger.info(
        {
          tenant_hash: tenantHash,
          platform: sendCtx.platform,
          duration_ms: Date.now() - startedAt,
          status: "sent",
        },
        "approved inquiry reply sent",
      );

      return renderResult(200, "ok", ko.approval.sentTitle, ko.approval.sentBody);
    } catch (err) {
      if (err instanceof AlreadyAnsweredError) {
        await withTenant(pool, sendCtx.tenantId, async (tx) =>
          markReplyAnsweredElsewhere(tx, {
            tenantId: sendCtx.tenantId,
            inquiryId: sendCtx.inquiryId,
            ip: options.ip ?? null,
          }),
        );
        return renderResult(
          200,
          "warn",
          ko.approval.answeredElsewhereTitle,
          ko.approval.answeredElsewhereBody,
        );
      }

      await withTenant(pool, sendCtx.tenantId, async (tx) =>
        markReplySendFailed(tx, {
          tenantId: sendCtx.tenantId,
          inquiryId: sendCtx.inquiryId,
          ip: options.ip ?? null,
        }),
      );

      const errorCode = err instanceof AppError ? err.code : "UNKNOWN";
      this.deps.logger.error(
        {
          tenant_hash: tenantHash,
          platform: sendCtx.platform,
          duration_ms: Date.now() - startedAt,
          status: "send_failed",
          error_code: errorCode,
        },
        "failed to send approved inquiry reply",
      );

      return renderResult(502, "err", ko.approval.sendFailedTitle, ko.approval.sendFailedBody);
    }
  }

  async reject(rawToken: string, options: { ip?: string | null } = {}): Promise<RenderedResponse> {
    if (!rawToken || rawToken.length < 16) {
      return renderResult(404, "err", ko.approval.notFoundTitle, ko.approval.notFoundBody);
    }

    const pool = this.requirePool();
    const tokenHash = hashOneTimeToken(rawToken);
    const lookup = await lookupApprovalByTokenHash(pool, tokenHash);
    if (!lookup) {
      return renderResult(404, "err", ko.approval.notFoundTitle, ko.approval.notFoundBody);
    }

    const now = this.currentNow();
    const res = await withTenant(pool, lookup.tenant_id, async (tx) =>
      rejectApprovalDecision(tx, {
        approvalId: lookup.id,
        ip: options.ip ?? null,
        now,
      }),
    );

    if (res.status === "not_found") {
      return renderResult(404, "err", ko.approval.notFoundTitle, ko.approval.notFoundBody);
    }
    if (res.status === "expired") {
      return renderResult(410, "warn", ko.approval.expiredTitle, ko.approval.expiredBody);
    }
    if (res.status === "already_decided" || res.status === "invalid_state") {
      return renderResult(
        409,
        "warn",
        ko.approval.alreadyDecidedTitle,
        ko.approval.alreadyDecidedBody,
      );
    }

    return renderResult(200, "ok", ko.approval.rejectedTitle, ko.approval.rejectedBody);
  }
}
