import {
  constantTimeTokenHashEquals,
  mintOneTimeToken,
  type AuthMode,
  type InquiryKind,
  type InquiryState,
  type Platform,
  type RiskFlag,
} from "@seller-pulse/core";
import type { Pool, PoolClient } from "pg";
import { createApprovalTokenRecord } from "./approval-queries.js";
import { insertAuditLog } from "./queries.js";

export interface LoginUserLookup {
  tenant_id: string;
  user_id: string;
  role: "owner" | "staff";
  display_name: string;
}

export interface LoginTokenLookupRow {
  id: string;
  tenant_id: string;
  user_id: string;
  role: "owner" | "staff";
  token_hash: Buffer;
  expires_at: Date;
  used_at: Date | null;
}

export interface DashboardSnapshot {
  tenantId: string;
  tenantName: string;
  llmEnabled: boolean;
  accounts: Array<{
    id: string;
    platform: Platform;
    authMode: AuthMode;
    externalSellerId: string;
    replyBy: string | null;
    status: string;
    keyExpiresAt: Date | null;
    lastOkSyncAt: Date | null;
  }>;
  latestDigest: {
    digestDate: string;
    summaryText: string | null;
    metrics: Record<string, unknown>;
  } | null;
  inquiries: Array<{
    id: string;
    kind: InquiryKind;
    platform: Platform;
    productName: string | null;
    bodyText: string | null;
    askedAt: Date;
    state: InquiryState;
    draftId: string | null;
    riskFlags: RiskFlag[];
  }>;
  recentOrders: Array<{
    platformOrderId: string;
    status: string;
    statusGroup: string;
    productName: string | null;
    quantity: number | null;
    amountKrw: number | null;
    orderedAt: Date | null;
  }>;
}

export async function lookupUserForLoginByEmail(
  pool: Pool,
  email: string,
): Promise<LoginUserLookup | null> {
  const res = await pool.query<LoginUserLookup>(
    `SELECT tenant_id, user_id, role, display_name
     FROM sp_lookup_user_for_login($1)`,
    [email.trim()],
  );
  return res.rows[0] ?? null;
}

export async function createLoginToken(
  tx: PoolClient,
  params: {
    tenantId: string;
    userId: string;
    tokenHash: Buffer;
    expiresAt: Date;
  },
): Promise<string> {
  const res = await tx.query<{ id: string }>(
    `INSERT INTO login_tokens (tenant_id, user_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [params.tenantId, params.userId, params.tokenHash, params.expiresAt],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error("Failed to insert login_tokens row");
  }
  return row.id;
}

export async function lookupLoginTokenByHash(
  pool: Pool,
  tokenHash: Buffer,
): Promise<LoginTokenLookupRow | null> {
  const res = await pool.query<LoginTokenLookupRow>(
    `SELECT id, tenant_id, user_id, role, token_hash, expires_at, used_at
     FROM sp_lookup_login_token_hash($1)`,
    [tokenHash],
  );
  const row = res.rows[0];
  if (!row) return null;
  const storedBuf = Buffer.isBuffer(row.token_hash) ? row.token_hash : Buffer.from(row.token_hash);
  if (!constantTimeTokenHashEquals(tokenHash, storedBuf)) {
    return null;
  }
  return row;
}

export async function consumeLoginToken(
  tx: PoolClient,
  params: {
    tokenId: string;
    tenantId: string;
    userId: string;
    ip?: string | null;
    now?: Date;
  },
): Promise<{ status: "ok" | "expired" | "already_used" | "not_found" }> {
  const now = params.now ?? new Date();
  const res = await tx.query<{
    id: string;
    expires_at: Date;
    used_at: Date | null;
  }>(
    `SELECT id, expires_at, used_at
     FROM login_tokens
     WHERE id = $1
     FOR UPDATE`,
    [params.tokenId],
  );
  const row = res.rows[0];
  if (!row) return { status: "not_found" };
  if (row.used_at !== null) return { status: "already_used" };
  if (row.expires_at.getTime() <= now.getTime()) return { status: "expired" };

  await tx.query(`UPDATE login_tokens SET used_at = now() WHERE id = $1`, [row.id]);
  await insertAuditLog(tx, {
    tenantId: params.tenantId,
    actorType: "owner",
    actorId: params.userId,
    action: "login",
    objectType: "tenant_user",
    objectId: params.userId,
    ip: params.ip ?? null,
  });
  return { status: "ok" };
}

export async function getDashboardSnapshot(
  tx: PoolClient,
  tenantId: string,
): Promise<DashboardSnapshot | null> {
  const tRes = await tx.query<{
    id: string;
    display_name: string;
    llm_enabled: boolean;
  }>(`SELECT id, display_name, llm_enabled FROM tenants WHERE id = $1`, [tenantId]);
  const tenant = tRes.rows[0];
  if (!tenant) return null;

  const accRes = await tx.query<{
    id: string;
    platform: Platform;
    auth_mode: AuthMode;
    external_seller_id: string;
    reply_by: string | null;
    status: string;
    key_expires_at: Date | null;
    last_ok_sync_at: Date | null;
  }>(
    `SELECT id, platform, auth_mode, external_seller_id, reply_by, status, key_expires_at, last_ok_sync_at
     FROM channel_accounts
     ORDER BY created_at ASC`,
  );

  const digRes = await tx.query<{
    digest_date: Date | string;
    summary_text: string | null;
    metrics: Record<string, unknown>;
  }>(
    `SELECT digest_date::text AS digest_date, summary_text, metrics
     FROM digests
     ORDER BY digest_date DESC
     LIMIT 1`,
  );
  const d = digRes.rows[0];

  const inqRes = await tx.query<{
    id: string;
    kind: InquiryKind;
    platform: Platform;
    product_name: string | null;
    body_text: string | null;
    asked_at: Date;
    state: InquiryState;
    draft_id: string | null;
    risk_flags: RiskFlag[] | null;
  }>(
    `SELECT
       i.id, i.kind, ca.platform, i.product_name, i.body_text, i.asked_at, i.state,
       d.id AS draft_id, d.risk_flags
     FROM inquiries i
     JOIN channel_accounts ca ON ca.id = i.channel_account_id
     LEFT JOIN LATERAL (
       SELECT id, risk_flags FROM drafts WHERE inquiry_id = i.id ORDER BY version DESC LIMIT 1
     ) d ON true
     ORDER BY
       CASE WHEN i.state IN ('awaiting_approval','draft_failed','send_failed') THEN 0 ELSE 1 END ASC,
       i.asked_at DESC
     LIMIT 30`,
  );

  const ordRes = await tx.query<{
    platform_order_id: string;
    status: string;
    status_group: string;
    product_name: string | null;
    quantity: number | null;
    amount_krw: string | null;
    ordered_at: Date | null;
  }>(
    `SELECT platform_order_id, status, status_group, product_name, quantity, amount_krw::text, ordered_at
     FROM orders
     ORDER BY COALESCE(status_changed_at, synced_at) DESC
     LIMIT 10`,
  );

  return {
    tenantId: tenant.id,
    tenantName: tenant.display_name,
    llmEnabled: tenant.llm_enabled,
    accounts: accRes.rows.map((r) => ({
      id: r.id,
      platform: r.platform,
      authMode: r.auth_mode,
      externalSellerId: r.external_seller_id,
      replyBy: r.reply_by,
      status: r.status,
      keyExpiresAt: r.key_expires_at,
      lastOkSyncAt: r.last_ok_sync_at,
    })),
    latestDigest: d
      ? {
          digestDate:
            typeof d.digest_date === "string"
              ? d.digest_date
              : d.digest_date.toISOString().slice(0, 10),
          summaryText: d.summary_text,
          metrics: d.metrics ?? {},
        }
      : null,
    inquiries: inqRes.rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      platform: r.platform,
      productName: r.product_name,
      bodyText: r.body_text,
      askedAt: r.asked_at,
      state: r.state,
      draftId: r.draft_id,
      riskFlags: r.risk_flags ?? [],
    })),
    recentOrders: ordRes.rows.map((r) => ({
      platformOrderId: r.platform_order_id,
      status: r.status,
      statusGroup: r.status_group,
      productName: r.product_name,
      quantity: r.quantity,
      amountKrw: r.amount_krw !== null ? Number(r.amount_krw) : null,
      orderedAt: r.ordered_at,
    })),
  };
}

export async function mintApprovalTokenForInquiry(
  tx: PoolClient,
  params: {
    tenantId: string;
    inquiryId: string;
    expiresAt: Date;
  },
): Promise<string | null> {
  const draftRes = await tx.query<{ draft_id: string }>(
    `SELECT d.id AS draft_id
     FROM inquiries i
     JOIN LATERAL (
       SELECT id FROM drafts WHERE inquiry_id = i.id ORDER BY version DESC LIMIT 1
     ) d ON true
     WHERE i.id = $1 AND i.state IN ('awaiting_approval', 'send_failed')
     LIMIT 1`,
    [params.inquiryId],
  );
  const draft = draftRes.rows[0];
  if (!draft) return null;

  const minted = mintOneTimeToken();
  await createApprovalTokenRecord(tx, {
    tenantId: params.tenantId,
    draftId: draft.draft_id,
    tokenHash: minted.tokenHash,
    expiresAt: params.expiresAt,
  });
  return minted.rawToken;
}

export async function prepareRetrySendForInquiry(
  tx: PoolClient,
  params: { tenantId: string; inquiryId: string; actorId?: string | null; ip?: string | null },
): Promise<{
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
} | null> {
  const locked = await tx.query<{
    inquiry_id: string;
    state: InquiryState;
    kind: InquiryKind;
    platform_inquiry_id: string;
    asked_at: Date;
    platform: Platform;
    auth_mode: AuthMode;
    external_seller_id: string;
    reply_by: string | null;
    secret_ref: string;
    approval_id: string | null;
    final_text: string | null;
    draft_text: string | null;
  }>(
    `SELECT
       i.id AS inquiry_id, i.state, i.kind, i.platform_inquiry_id, i.asked_at,
       ca.platform, ca.auth_mode, ca.external_seller_id, ca.reply_by, ca.secret_ref,
       a.id AS approval_id, a.final_text, d.draft_text
     FROM inquiries i
     JOIN channel_accounts ca ON ca.id = i.channel_account_id
     JOIN LATERAL (
       SELECT id, draft_text FROM drafts WHERE inquiry_id = i.id ORDER BY version DESC LIMIT 1
     ) d ON true
     JOIN LATERAL (
       SELECT id, final_text FROM approvals
       WHERE draft_id = d.id AND decision IN ('approved', 'edited_approved')
       ORDER BY decided_at DESC NULLS LAST, created_at DESC LIMIT 1
     ) a ON true
     WHERE i.id = $1 AND i.state = 'send_failed'
     FOR UPDATE OF i`,
    [params.inquiryId],
  );
  const row = locked.rows[0];
  if (!row || !row.approval_id) return null;

  const sentCheck = await tx.query(`SELECT 1 FROM sent_replies WHERE inquiry_id = $1 LIMIT 1`, [
    row.inquiry_id,
  ]);
  if ((sentCheck.rowCount ?? 0) > 0) return null;

  const replyText = (row.final_text ?? row.draft_text ?? "").trim();
  if (!replyText) return null;

  await tx.query(`UPDATE inquiries SET state = 'sending', updated_at = now() WHERE id = $1`, [
    row.inquiry_id,
  ]);
  await insertAuditLog(tx, {
    tenantId: params.tenantId,
    actorType: "owner",
    actorId: params.actorId ?? null,
    action: "reply.retry_send",
    objectType: "inquiry",
    objectId: row.inquiry_id,
    ip: params.ip ?? null,
  });

  return {
    approvalId: row.approval_id,
    inquiryId: row.inquiry_id,
    kind: row.kind,
    platformInquiryId: row.platform_inquiry_id,
    askedAt: row.asked_at,
    platform: row.platform,
    authMode: row.auth_mode,
    externalSellerId: row.external_seller_id,
    replyBy: row.reply_by,
    secretRef: row.secret_ref,
    replyText,
  };
}

export async function prepareRetryDraftForInquiry(
  tx: PoolClient,
  params: { tenantId: string; inquiryId: string; actorId?: string | null; ip?: string | null },
): Promise<{
  inquiryId: string;
  kind: InquiryKind;
  productName: string | null;
  platformOrderId: string | null;
  bodyText: string;
} | null> {
  const locked = await tx.query<{
    id: string;
    state: InquiryState;
    kind: InquiryKind;
    product_name: string | null;
    platform_order_id: string | null;
    body_text: string | null;
  }>(
    `SELECT id, state, kind, product_name, platform_order_id, body_text
     FROM inquiries
     WHERE id = $1 AND state = 'draft_failed'
     FOR UPDATE`,
    [params.inquiryId],
  );
  const row = locked.rows[0];
  if (!row || !row.body_text) return null;

  await tx.query(`UPDATE inquiries SET state = 'drafting', updated_at = now() WHERE id = $1`, [
    row.id,
  ]);
  await insertAuditLog(tx, {
    tenantId: params.tenantId,
    actorType: "owner",
    actorId: params.actorId ?? null,
    action: "draft.retry",
    objectType: "inquiry",
    objectId: row.id,
    ip: params.ip ?? null,
  });

  return {
    inquiryId: row.id,
    kind: row.kind,
    productName: row.product_name,
    platformOrderId: row.platform_order_id,
    bodyText: row.body_text,
  };
}
