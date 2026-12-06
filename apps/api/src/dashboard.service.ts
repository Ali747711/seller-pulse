import { Inject, Injectable } from "@nestjs/common";
import { ConfigError } from "@seller-pulse/core";
import { getCoupangDaysUntilExpiry } from "@seller-pulse/coupang";
import {
  getDashboardSnapshot,
  getOrderContextByPlatformOrderId,
  getTenantDraftingConfig,
  insertAuditLog,
  markInquiryDraftFailed,
  mintApprovalTokenForInquiry,
  prepareRetryDraftForInquiry,
  prepareRetrySendForInquiry,
  recordLlmUsage,
  saveDraftAndAwaitApproval,
  withTenant,
  type DashboardSnapshot,
  type DbPool,
} from "@seller-pulse/db";
import {
  StoreProfileSchema,
  formatKrw,
  generateDraftWithThreeAttemptLimit,
  type OrderContextSnippet,
} from "@seller-pulse/llm";
import { hashTenantId } from "@seller-pulse/observability";
import {
  APPROVAL_DEPS,
  ApprovalService,
  type ApprovalServiceDeps,
  type RenderedResponse,
} from "./approval.service.js";
import { connectValidatedMarketplaceChannel } from "./channel-connect.js";
import { ko } from "./i18n/ko.js";
import type { SellerSession } from "./session.js";
import { renderTemplate } from "./views.js";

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

function formatKstDayIso(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function presentDashboard(
  statusCode: number,
  snapshot: DashboardSnapshot,
  now: Date,
  flash: { success?: string; error?: string } = {},
): RenderedResponse {
  const accounts = snapshot.accounts.map((acc) => {
    const statusLabel =
      ko.dashboard.accountStatusLabels[
        acc.status as keyof typeof ko.dashboard.accountStatusLabels
      ] ?? acc.status;
    let expiryText: string | null = null;
    if (acc.platform === "coupang" && acc.keyExpiresAt) {
      const daysLeft = getCoupangDaysUntilExpiry(acc.keyExpiresAt, now);
      expiryText =
        daysLeft > 0
          ? `쿠팡 API 키 만료까지 ${daysLeft}일 남았습니다`
          : "쿠팡 API 키가 만료되었습니다";
    }
    return {
      ...acc,
      platformLabel: ko.approval.platformNames[acc.platform],
      statusLabel,
      isAlert: acc.status === "auth_failed" || acc.status === "expired",
      expiryText,
    };
  });

  const inquiries = snapshot.inquiries.map((inq) => {
    const body = inq.bodyText ?? "(보관기간 만료로 삭제됨)";
    const preview = body.length > 140 ? `${body.slice(0, 140)}…` : body;
    return {
      id: inq.id,
      platformLabel: ko.approval.platformNames[inq.platform],
      productName: inq.productName ?? ko.approval.noProductName,
      askedAtKst: formatKstDateTime(inq.askedAt),
      bodyPreview: preview,
      stateLabel: ko.dashboard.stateLabels[inq.state],
      isPending: inq.state === "awaiting_approval",
      isFailed: inq.state === "draft_failed" || inq.state === "send_failed",
      canApprove: inq.state === "awaiting_approval" && inq.draftId !== null,
      canRetryDraft: inq.state === "draft_failed",
      canRetrySend: inq.state === "send_failed",
    };
  });

  const orders = snapshot.recentOrders.map((ord) => ({
    platformOrderId: ord.platformOrderId,
    productName: ord.productName ?? ko.approval.noProductName,
    status: ord.status,
    amountText: ord.amountKrw !== null ? formatKrw(ord.amountKrw) : "-",
    orderedAtKst: ord.orderedAt ? formatKstDateTime(ord.orderedAt) : "-",
  }));

  return {
    statusCode,
    html: renderTemplate("dashboard", {
      serviceName: ko.serviceName,
      labels: ko.dashboard,
      logoutLabel: ko.auth.btnLogout,
      tenantName: snapshot.tenantName,
      accounts,
      latestDigest: snapshot.latestDigest,
      inquiries,
      orders,
      flashSuccess: flash.success ?? null,
      flashError: flash.error ?? null,
    }),
  };
}

@Injectable()
export class DashboardService {
  constructor(
    @Inject(APPROVAL_DEPS) private readonly deps: ApprovalServiceDeps,
    @Inject(ApprovalService) private readonly approvalService: ApprovalService,
  ) {}

  private requirePool(): DbPool {
    if (!this.deps.pool) {
      throw new ConfigError("Database connection is not configured");
    }
    return this.deps.pool;
  }

  private currentNow(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private egressIp(): string {
    return process.env["EGRESS_IP"] ?? "34.64.248.250";
  }

  async renderDashboard(
    session: SellerSession,
    options: {
      ip?: string | null;
      statusCode?: number;
      flash?: { success?: string; error?: string };
    } = {},
  ): Promise<RenderedResponse | null> {
    const pool = this.requirePool();
    const snapshot = await withTenant(pool, session.tenantId, async (tx) => {
      const snap = await getDashboardSnapshot(tx, session.tenantId);
      if (!snap) return null;
      await insertAuditLog(tx, {
        tenantId: session.tenantId,
        actorType: session.role,
        actorId: session.userId,
        action: "dashboard.view",
        objectType: "tenant",
        objectId: session.tenantId,
        ip: options.ip ?? null,
      });
      return snap;
    });
    if (!snapshot) return null;
    return presentDashboard(options.statusCode ?? 200, snapshot, this.currentNow(), options.flash);
  }

  async openApprovalLinkForInquiry(
    session: SellerSession,
    inquiryId: string,
  ): Promise<string | null> {
    const pool = this.requirePool();
    const ttlHours = Number(process.env["APPROVAL_TOKEN_TTL_HOURS"] ?? "24");
    const expiresAt = new Date(this.currentNow().getTime() + ttlHours * 60 * 60 * 1000);
    return withTenant(pool, session.tenantId, (tx) =>
      mintApprovalTokenForInquiry(tx, {
        tenantId: session.tenantId,
        inquiryId,
        expiresAt,
      }),
    );
  }

  async retryFailedSend(
    session: SellerSession,
    inquiryId: string,
    options: { ip?: string | null } = {},
  ): Promise<RenderedResponse> {
    const pool = this.requirePool();
    const sendCtx = await withTenant(pool, session.tenantId, (tx) =>
      prepareRetrySendForInquiry(tx, {
        tenantId: session.tenantId,
        inquiryId,
        actorId: session.userId,
        ip: options.ip ?? null,
      }),
    );

    if (!sendCtx) {
      return {
        statusCode: 404,
        html: renderTemplate("approval-result", {
          serviceName: ko.serviceName,
          tone: "err",
          title: ko.approval.notFoundTitle,
          message: ko.approval.notFoundBody,
        }),
      };
    }

    return this.approvalService.dispatchReplyAndRecord(
      {
        tenantId: session.tenantId,
        ...sendCtx,
      },
      { ip: options.ip ?? null },
    );
  }

  async retryFailedDraft(
    session: SellerSession,
    inquiryId: string,
    options: { ip?: string | null } = {},
  ): Promise<RenderedResponse | null> {
    const pool = this.requirePool();
    if (!this.deps.drafter) {
      return this.renderDashboard(session, {
        ip: options.ip,
        statusCode: 400,
        flash: { error: ko.dashboard.retryDraftNoLlmMsg },
      });
    }

    const prep = await withTenant(pool, session.tenantId, async (tx) => {
      const config = await getTenantDraftingConfig(tx, session.tenantId);
      if (!config || !config.llm_enabled) return null;
      const inq = await prepareRetryDraftForInquiry(tx, {
        tenantId: session.tenantId,
        inquiryId,
        actorId: session.userId,
        ip: options.ip ?? null,
      });
      if (!inq) return { notFound: true as const };

      let orderContext: OrderContextSnippet | null = null;
      if (inq.platformOrderId) {
        const o = await getOrderContextByPlatformOrderId(tx, inq.platformOrderId);
        if (o) {
          orderContext = {
            status: o.status,
            statusGroup: o.status_group,
            productName: o.product_name,
            trackingCompany: o.tracking_company,
            trackingNo: o.tracking_no,
          };
        }
      }
      const parsedProfile = StoreProfileSchema.safeParse(config.store_profile);
      return {
        notFound: false as const,
        inq,
        orderContext,
        storeProfile: parsedProfile.success ? parsedProfile.data : {},
      };
    });

    if (!prep) {
      return this.renderDashboard(session, {
        ip: options.ip,
        statusCode: 400,
        flash: { error: ko.dashboard.retryDraftNoLlmMsg },
      });
    }
    if (prep.notFound) {
      return this.renderDashboard(session, {
        ip: options.ip,
        statusCode: 404,
        flash: { error: ko.approval.notFoundBody },
      });
    }

    const tenantHash = hashTenantId(session.tenantId);
    const now = this.currentNow();
    try {
      const drafted = await generateDraftWithThreeAttemptLimit(
        this.deps.drafter,
        {
          kind: prep.inq.kind,
          productName: prep.inq.productName,
          platformOrderId: prep.inq.platformOrderId,
          bodyText: prep.inq.bodyText,
          storeProfile: prep.storeProfile,
          orderContext: prep.orderContext,
        },
        { tenantHash },
      );

      await withTenant(pool, session.tenantId, async (tx) => {
        await saveDraftAndAwaitApproval(tx, {
          tenantId: session.tenantId,
          inquiryId: prep.inq.inquiryId,
          model: drafted.model,
          promptVersion: drafted.promptVersion,
          draftText: drafted.draftText,
          riskFlags: drafted.riskFlags,
          tokensIn: drafted.tokensIn,
          tokensOut: drafted.tokensOut,
        });
        await recordLlmUsage(tx, {
          tenantId: session.tenantId,
          dayIso: formatKstDayIso(now),
          model: drafted.model,
          tokensIn: drafted.tokensIn,
          tokensOut: drafted.tokensOut,
          estCostUsd: drafted.estCostUsd,
        });
      });

      return this.renderDashboard(session, {
        ip: options.ip,
        statusCode: 200,
        flash: { success: ko.dashboard.retryDraftOkMsg },
      });
    } catch {
      await withTenant(pool, session.tenantId, (tx) =>
        markInquiryDraftFailed(tx, prep.inq.inquiryId),
      );
      return this.renderDashboard(session, {
        ip: options.ip,
        statusCode: 502,
        flash: { error: ko.dashboard.retryDraftFailMsg },
      });
    }
  }

  async renderReconnectPage(
    session: SellerSession,
    statusCode = 200,
    flash: { success?: string; error?: string } = {},
  ): Promise<RenderedResponse | null> {
    const pool = this.requirePool();
    const snapshot = await withTenant(pool, session.tenantId, (tx) =>
      getDashboardSnapshot(tx, session.tenantId),
    );
    if (!snapshot) return null;

    return {
      statusCode,
      html: renderTemplate("reconnect", {
        serviceName: ko.serviceName,
        labels: ko.reconnect,
        onboardLabels: ko.onboarding,
        dashLabels: ko.dashboard,
        tenantName: snapshot.tenantName,
        egressIp: this.egressIp(),
        accounts: snapshot.accounts.map((a) => ({
          platformLabel: ko.approval.platformNames[a.platform],
          externalSellerId: a.externalSellerId,
          statusLabel:
            ko.dashboard.accountStatusLabels[
              a.status as keyof typeof ko.dashboard.accountStatusLabels
            ] ?? a.status,
        })),
        flashSuccess: flash.success ?? null,
        flashError: flash.error ?? null,
      }),
    };
  }

  async submitReconnect(
    session: SellerSession,
    body: unknown,
    options: { ip?: string | null } = {},
  ): Promise<RenderedResponse | null> {
    const pool = this.requirePool();
    const result = await connectValidatedMarketplaceChannel(
      {
        pool,
        secretStore: this.deps.secretStore,
        clients: this.deps.clients,
        logger: this.deps.logger,
      },
      {
        tenantId: session.tenantId,
        actorUserId: session.userId,
        rawBody: body,
        egressIp: this.egressIp(),
        now: this.currentNow(),
        ip: options.ip ?? null,
      },
    );

    if (!result.ok) {
      return this.renderReconnectPage(session, 400, { error: result.errorMessage });
    }
    return this.renderReconnectPage(session, 200, { success: result.successMessage });
  }
}
