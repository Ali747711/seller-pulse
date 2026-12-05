import type { InquiryKind, RiskFlag } from "@seller-pulse/core";
import type { Pool, PoolClient } from "pg";

export interface TenantDraftingConfig {
  llm_enabled: boolean;
  llm_daily_usd_cap: string;
  store_profile: Record<string, unknown>;
}

export interface NewInquiryRow {
  id: string;
  tenant_id: string;
  kind: InquiryKind;
  platform_order_id: string | null;
  product_name: string | null;
  body_text: string;
  asked_at: Date;
}

export interface InquiryOrderContextRow {
  status: string;
  status_group: string;
  product_name: string | null;
  tracking_company: string | null;
  tracking_no: string | null;
}

export async function getTenantDraftingConfig(
  tx: PoolClient,
  tenantId: string,
): Promise<TenantDraftingConfig | null> {
  const res = await tx.query<TenantDraftingConfig>(
    `SELECT llm_enabled, llm_daily_usd_cap, store_profile
     FROM tenants
     WHERE id = $1`,
    [tenantId],
  );
  return res.rows[0] ?? null;
}

export async function listNewInquiriesForDrafting(
  tx: PoolClient,
  limit = 50,
): Promise<NewInquiryRow[]> {
  const res = await tx.query<NewInquiryRow>(
    `SELECT id, tenant_id, kind, platform_order_id, product_name, body_text, asked_at
     FROM inquiries
     WHERE state = 'new'
     ORDER BY asked_at ASC
     LIMIT $1`,
    [limit],
  );
  return res.rows;
}

export async function getOrderContextByPlatformOrderId(
  tx: PoolClient,
  platformOrderId: string,
): Promise<InquiryOrderContextRow | null> {
  const res = await tx.query<InquiryOrderContextRow>(
    `SELECT status, status_group, product_name, tracking_company, tracking_no
     FROM orders
     WHERE platform_order_id = $1
     ORDER BY status_changed_at DESC NULLS LAST
     LIMIT 1`,
    [platformOrderId],
  );
  return res.rows[0] ?? null;
}

export async function getTenantDailyLlmStats(
  tx: PoolClient,
  dayIso: string,
): Promise<{ estCostUsd: number; draftCount: number }> {
  const usageRes = await tx.query<{ cost: string }>(
    `SELECT COALESCE(SUM(est_cost_usd), 0)::text AS cost
     FROM llm_usage
     WHERE day = $1::date`,
    [dayIso],
  );
  const draftRes = await tx.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt
     FROM drafts
     WHERE (created_at AT TIME ZONE 'Asia/Seoul')::date = $1::date`,
    [dayIso],
  );
  return {
    estCostUsd: Number(usageRes.rows[0]?.cost ?? "0"),
    draftCount: draftRes.rows[0]?.cnt ?? 0,
  };
}

export async function getGlobalDailyLlmCost(pool: Pool, dayIso: string): Promise<number> {
  const res = await pool.query<{ cost: string }>(
    `SELECT sp_get_global_daily_llm_cost($1::date)::text AS cost`,
    [dayIso],
  );
  return Number(res.rows[0]?.cost ?? "0");
}

export async function markInquiryDrafting(tx: PoolClient, inquiryId: string): Promise<boolean> {
  const res = await tx.query(
    `UPDATE inquiries
     SET state = 'drafting', updated_at = now()
     WHERE id = $1 AND state = 'new'`,
    [inquiryId],
  );
  return (res.rowCount ?? 0) === 1;
}

export async function saveDraftAndAwaitApproval(
  tx: PoolClient,
  params: {
    tenantId: string;
    inquiryId: string;
    model: string;
    promptVersion: string;
    draftText: string;
    riskFlags: readonly RiskFlag[];
    tokensIn: number;
    tokensOut: number;
  },
): Promise<string> {
  const insertRes = await tx.query<{ id: string }>(
    `INSERT INTO drafts (
       tenant_id, inquiry_id, version, model, prompt_version, draft_text, risk_flags, tokens_in, tokens_out
     )
     SELECT $1, $2, COALESCE(MAX(version), 0) + 1, $3, $4, $5, $6::text[], $7, $8
     FROM drafts
     WHERE inquiry_id = $2
     RETURNING id`,
    [
      params.tenantId,
      params.inquiryId,
      params.model,
      params.promptVersion,
      params.draftText,
      params.riskFlags,
      params.tokensIn,
      params.tokensOut,
    ],
  );

  await tx.query(
    `UPDATE inquiries
     SET state = 'awaiting_approval', updated_at = now()
     WHERE id = $1 AND state = 'drafting'`,
    [params.inquiryId],
  );

  const row = insertRes.rows[0];
  if (!row) {
    throw new Error("Failed to insert draft row");
  }
  return row.id;
}

export async function markInquiryDraftFailed(tx: PoolClient, inquiryId: string): Promise<void> {
  await tx.query(
    `UPDATE inquiries
     SET state = 'draft_failed', updated_at = now()
     WHERE id = $1 AND state IN ('new', 'drafting')`,
    [inquiryId],
  );
}

export async function recordLlmUsage(
  tx: PoolClient,
  params: {
    tenantId: string;
    dayIso: string;
    model: string;
    tokensIn: number;
    tokensOut: number;
    estCostUsd: number;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO llm_usage (tenant_id, day, model, calls, tokens_in, tokens_out, est_cost_usd)
     VALUES ($1, $2::date, $3, 1, $4, $5, $6)
     ON CONFLICT (tenant_id, day, model) DO UPDATE SET
       calls        = llm_usage.calls + 1,
       tokens_in    = llm_usage.tokens_in + EXCLUDED.tokens_in,
       tokens_out   = llm_usage.tokens_out + EXCLUDED.tokens_out,
       est_cost_usd = llm_usage.est_cost_usd + EXCLUDED.est_cost_usd`,
    [
      params.tenantId,
      params.dayIso,
      params.model,
      params.tokensIn,
      params.tokensOut,
      params.estCostUsd,
    ],
  );
}
