import { mintOneTimeToken } from "@seller-pulse/core";
import {
  createApprovalTokenRecord,
  getPendingDraftSummaryForNotify,
  getTenantNotificationTarget,
  hasNotificationSentSince,
  insertNotificationLog,
  withTenant,
} from "@seller-pulse/db";
import {
  HybridNotificationSender,
  SolapiClient,
  type EmailFallbackDispatcher,
  type NotificationSender,
  type TemplateCode,
} from "@seller-pulse/notify";
import { hashTenantId, type Logger } from "@seller-pulse/observability";
import type { Pool } from "pg";

const ONE_HOUR_MS = 60 * 60 * 1000;

export function buildDefaultNotificationSender(
  logger: Logger,
  emailDispatcher?: EmailFallbackDispatcher | null,
): NotificationSender {
  const apiKey = process.env["SOLAPI_API_KEY"];
  const apiSecret = process.env["SOLAPI_API_SECRET"];
  const senderKey = process.env["SOLAPI_SENDER_KEY"];

  let solapi: SolapiClient | null = null;
  if (apiKey && apiSecret && senderKey) {
    const templateIds: Partial<Record<TemplateCode, string>> = {};
    if (process.env["SOLAPI_TEMPLATE_SP_PENDING"]) {
      templateIds.SP_PENDING = process.env["SOLAPI_TEMPLATE_SP_PENDING"];
    }
    if (process.env["SOLAPI_TEMPLATE_SP_DIGEST"]) {
      templateIds.SP_DIGEST = process.env["SOLAPI_TEMPLATE_SP_DIGEST"];
    }
    if (process.env["SOLAPI_TEMPLATE_SP_KEY_EXPIRY"]) {
      templateIds.SP_KEY_EXPIRY = process.env["SOLAPI_TEMPLATE_SP_KEY_EXPIRY"];
    }
    if (process.env["SOLAPI_TEMPLATE_SP_SYNC_FAIL"]) {
      templateIds.SP_SYNC_FAIL = process.env["SOLAPI_TEMPLATE_SP_SYNC_FAIL"];
    }
    solapi = new SolapiClient({
      apiKey,
      apiSecret,
      senderKey,
      fromNumber: process.env["SOLAPI_FROM_NUMBER"],
      templateIds,
      logger,
    });
  }

  return new HybridNotificationSender({ solapi, emailDispatcher, logger });
}

export async function notifyPendingDraftsForTenant(params: {
  pool: Pool;
  tenantId: string;
  sender: NotificationSender;
  logger: Logger;
  appBaseUrl?: string;
  now?: Date;
}): Promise<{ sent: boolean; pendingCount: number }> {
  const now = params.now ?? new Date();
  const baseUrl = (
    params.appBaseUrl ??
    process.env["APP_BASE_URL"] ??
    "https://seller-pulse.local"
  ).replace(/\/+$/, "");
  const ttlHours = Number(process.env["APPROVAL_TOKEN_TTL_HOURS"] ?? "24");

  const prep = await withTenant(params.pool, params.tenantId, async (tx) => {
    const target = await getTenantNotificationTarget(tx, params.tenantId);
    if (!target) return null;

    const { pendingCount, oldestDraftId } = await getPendingDraftSummaryForNotify(tx);
    if (pendingCount === 0 || !oldestDraftId) {
      return { kind: "none" as const, pendingCount: 0 };
    }

    const cooldownStart = new Date(now.getTime() - ONE_HOUR_MS);
    const recentlySent = await hasNotificationSentSince(tx, "SP_PENDING", cooldownStart);
    if (recentlySent) {
      return { kind: "throttled" as const, pendingCount };
    }

    const { rawToken, tokenHash } = mintOneTimeToken();
    await createApprovalTokenRecord(tx, {
      tenantId: params.tenantId,
      draftId: oldestDraftId,
      tokenHash,
      expiresAt: new Date(now.getTime() + ttlHours * ONE_HOUR_MS),
    });

    return {
      kind: "ready" as const,
      pendingCount,
      target,
      rawToken,
    };
  });

  if (!prep || prep.kind !== "ready") {
    return { sent: false, pendingCount: prep?.pendingCount ?? 0 };
  }

  const approvalUrl = `${baseUrl}/a/${prep.rawToken}`;
  try {
    const res = await params.sender.send({
      recipient: {
        tenantId: params.tenantId,
        email: prep.target.ownerEmail,
        phoneE164: prep.target.phoneE164,
        kakaoOptInAt: prep.target.kakaoOptInAt,
      },
      payload: {
        code: "SP_PENDING",
        vars: {
          store: prep.target.storeName,
          count: prep.pendingCount,
          url: approvalUrl,
        },
      },
    });

    if (res.status === "sent") {
      await withTenant(params.pool, params.tenantId, (tx) =>
        insertNotificationLog(tx, {
          tenantId: params.tenantId,
          templateCode: "SP_PENDING",
          provider: res.provider,
          providerMsgId: res.providerMsgId,
          status: "sent",
          createdAt: now,
        }),
      );
      return { sent: true, pendingCount: prep.pendingCount };
    }

    return { sent: false, pendingCount: prep.pendingCount };
  } catch (err) {
    params.logger.warn(
      {
        job: "sp-sync",
        tenant_hash: hashTenantId(params.tenantId),
        status: "notify_failed",
        error_name: err instanceof Error ? err.name : "UnknownError",
      },
      "SP_PENDING notification failed",
    );
    return { sent: false, pendingCount: prep.pendingCount };
  }
}
