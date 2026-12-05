import { mintOneTimeToken } from "@seller-pulse/core";
import {
  createApprovalTokenRecord,
  getGlobalDailyLlmCost,
  getOrderContextByPlatformOrderId,
  getTenantDailyLlmStats,
  getTenantDraftingConfig,
  listNewInquiriesForDrafting,
  markInquiryDraftFailed,
  markInquiryDrafting,
  recordLlmUsage,
  saveDraftAndAwaitApproval,
  withTenant,
} from "@seller-pulse/db";
import {
  DEFAULT_DAILY_DRAFT_CAP,
  DEFAULT_LLM_GLOBAL_DAILY_USD_CAP,
  StoreProfileSchema,
  generateDraftWithThreeAttemptLimit,
  type OrderContextSnippet,
  type ReplyDrafter,
} from "@seller-pulse/llm";
import { hashTenantId, type Logger } from "@seller-pulse/observability";
import type { Pool } from "pg";

export function formatKstDayIso(date: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export interface TenantDraftingSummary {
  drafted: number;
  failed: number;
  skippedCap: boolean;
}

export async function draftNewInquiriesForTenant(params: {
  pool: Pool;
  tenantId: string;
  drafter: ReplyDrafter;
  logger: Logger;
  now?: Date;
  globalDailyUsdCap?: number;
  dailyDraftCap?: number;
  retrySleepMs?: (ms: number) => Promise<void>;
}): Promise<TenantDraftingSummary> {
  const { pool, tenantId, drafter, logger } = params;
  const now = params.now ?? new Date();
  const dayIso = formatKstDayIso(now);
  const tenantHash = hashTenantId(tenantId);
  const globalCap =
    params.globalDailyUsdCap ??
    Number(process.env["LLM_GLOBAL_DAILY_USD_CAP"] ?? DEFAULT_LLM_GLOBAL_DAILY_USD_CAP);
  const dailyDraftCap = params.dailyDraftCap ?? DEFAULT_DAILY_DRAFT_CAP;

  const setup = await withTenant(pool, tenantId, async (tx) => {
    const config = await getTenantDraftingConfig(tx, tenantId);
    if (!config || !config.llm_enabled) {
      return null;
    }
    const inquiries = await listNewInquiriesForDrafting(tx, dailyDraftCap);
    const stats = await getTenantDailyLlmStats(tx, dayIso);
    return { config, inquiries, stats };
  });

  if (!setup || setup.inquiries.length === 0) {
    return { drafted: 0, failed: 0, skippedCap: false };
  }

  const tenantUsdCap = Number(setup.config.llm_daily_usd_cap);
  let tenantCost = setup.stats.estCostUsd;
  let tenantDrafts = setup.stats.draftCount;
  let globalCost = await getGlobalDailyLlmCost(pool, dayIso);

  const parsedProfile = StoreProfileSchema.safeParse(setup.config.store_profile);
  const storeProfile = parsedProfile.success ? parsedProfile.data : {};

  let drafted = 0;
  let failed = 0;

  for (const inquiry of setup.inquiries) {
    if (globalCost >= globalCap || tenantCost >= tenantUsdCap || tenantDrafts >= dailyDraftCap) {
      logger.warn(
        {
          job: "sp-sync",
          tenant_hash: tenantHash,
          status: "cap_reached",
        },
        "LLM daily cap reached; stopping drafting",
      );
      return { drafted, failed, skippedCap: true };
    }

    const prep = await withTenant(pool, tenantId, async (tx) => {
      const claimed = await markInquiryDrafting(tx, inquiry.id);
      if (!claimed) return null;

      let orderContext: OrderContextSnippet | null = null;
      if (inquiry.platform_order_id) {
        const orderRow = await getOrderContextByPlatformOrderId(tx, inquiry.platform_order_id);
        if (orderRow) {
          orderContext = {
            status: orderRow.status,
            statusGroup: orderRow.status_group,
            productName: orderRow.product_name,
            trackingCompany: orderRow.tracking_company,
            trackingNo: orderRow.tracking_no,
          };
        }
      }
      return { orderContext };
    });

    if (!prep) {
      continue;
    }

    try {
      const result = await generateDraftWithThreeAttemptLimit(
        drafter,
        {
          kind: inquiry.kind,
          productName: inquiry.product_name,
          platformOrderId: inquiry.platform_order_id,
          bodyText: inquiry.body_text,
          storeProfile,
          orderContext: prep.orderContext,
        },
        {
          tenantHash,
          sleepMs: params.retrySleepMs,
        },
      );

      await withTenant(pool, tenantId, async (tx) => {
        const draftId = await saveDraftAndAwaitApproval(tx, {
          tenantId,
          inquiryId: inquiry.id,
          model: result.model,
          promptVersion: result.promptVersion,
          draftText: result.draftText,
          riskFlags: result.riskFlags,
          tokensIn: result.tokensIn,
          tokensOut: result.tokensOut,
        });
        const ttlHours = Number(process.env["APPROVAL_TOKEN_TTL_HOURS"] ?? "24");
        const { tokenHash } = mintOneTimeToken();
        await createApprovalTokenRecord(tx, {
          tenantId,
          draftId,
          tokenHash,
          expiresAt: new Date(now.getTime() + ttlHours * 60 * 60 * 1000),
        });
        await recordLlmUsage(tx, {
          tenantId,
          dayIso,
          model: result.model,
          tokensIn: result.tokensIn,
          tokensOut: result.tokensOut,
          estCostUsd: result.estCostUsd,
        });
      });

      tenantCost += result.estCostUsd;
      globalCost += result.estCostUsd;
      tenantDrafts += 1;
      drafted += 1;
    } catch (err) {
      await withTenant(pool, tenantId, async (tx) => {
        await markInquiryDraftFailed(tx, inquiry.id);
      });
      failed += 1;
      logger.warn(
        {
          job: "sp-sync",
          tenant_hash: tenantHash,
          status: "draft_failed",
          error_name: err instanceof Error ? err.name : "UnknownError",
        },
        "inquiry drafting failed after retries",
      );
    }
  }

  return { drafted, failed, skippedCap: false };
}
