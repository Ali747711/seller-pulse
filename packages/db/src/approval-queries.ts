import {
  constantTimeTokenHashEquals,
  type AuthMode,
  type InquiryKind,
  type InquiryState,
  type Platform,
  type RiskFlag,
} from "@seller-pulse/core";
import type { Pool, PoolClient } from "pg";
import { insertAuditLog } from "./queries.js";

export interface TokenLookupResult {
  id: string;
  tenant_id: string;
  draft_id: string;
  token_hash: Buffer;
  expires_at: Date;
  decision: "approved" | "edited_approved" | "rejected" | null;
  decided_at: Date | null;
}

export interface ApprovalPageContext {
  approvalId: string;
  tenantId: string;
  tenantName: string;
  draftId: string;
  draftVersion: number;
  draftText: string;
  riskFlags: RiskFlag[];
  expiresAt: Date;
  decision: "approved" | "edited_approved" | "rejected" | null;
  finalText: string | null;
  decidedAt: Date | null;
  inquiryId: string;
  kind: InquiryKind;
  platformInquiryId: string;
  platformOrderId: string | null;
  inquiryProductName: string | null;
  bodyText: string;
  askedAt: Date;
  inquiryState: InquiryState;
  channelAccountId: string;
  platform: Platform;
  authMode: AuthMode;
  externalSellerId: string;
  replyBy: string | null;
  secretRef: string;
  orderContext: {
    status: string;
    statusGroup: string;
    productName: string | null;
    trackingCompany: string | null;
    trackingNo: string | null;
  } | null;
}

export async function createApprovalTokenRecord(
  tx: PoolClient,
  params: {
    tenantId: string;
    draftId: string;
    tokenHash: Buffer;
    expiresAt: Date;
  },
): Promise<string> {
  const res = await tx.query<{ id: string }>(
    `INSERT INTO approvals (tenant_id, draft_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [params.tenantId, params.draftId, params.tokenHash, params.expiresAt],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error("Failed to insert approvals row");
  }
  return row.id;
}

export async function lookupApprovalByTokenHash(
  pool: Pool,
  tokenHash: Buffer,
): Promise<TokenLookupResult | null> {
  const res = await pool.query<TokenLookupResult>(
    `SELECT id, tenant_id, draft_id, token_hash, expires_at, decision, decided_at
     FROM sp_lookup_approval_by_token_hash($1)`,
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

export async function getApprovalPageContext(
  tx: PoolClient,
  approvalId: string,
  expectedDraftId?: string,
): Promise<ApprovalPageContext | null> {
  const res = await tx.query<{
    approval_id: string;
    tenant_id: string;
    tenant_name: string;
    draft_id: string;
    draft_version: number;
    draft_text: string;
    risk_flags: RiskFlag[];
    expires_at: Date;
    decision: "approved" | "edited_approved" | "rejected" | null;
    final_text: string | null;
    decided_at: Date | null;
    inquiry_id: string;
    kind: InquiryKind;
    platform_inquiry_id: string;
    platform_order_id: string | null;
    inquiry_product_name: string | null;
    body_text: string;
    asked_at: Date;
    inquiry_state: InquiryState;
    channel_account_id: string;
    platform: Platform;
    auth_mode: AuthMode;
    external_seller_id: string;
    reply_by: string | null;
    secret_ref: string;
  }>(
    `SELECT
       a.id                 AS approval_id,
       a.tenant_id          AS tenant_id,
       t.display_name       AS tenant_name,
       d.id                 AS draft_id,
       d.version            AS draft_version,
       d.draft_text         AS draft_text,
       d.risk_flags         AS risk_flags,
       a.expires_at         AS expires_at,
       a.decision           AS decision,
       a.final_text         AS final_text,
       a.decided_at         AS decided_at,
       i.id                 AS inquiry_id,
       i.kind               AS kind,
       i.platform_inquiry_id AS platform_inquiry_id,
       i.platform_order_id  AS platform_order_id,
       i.product_name       AS inquiry_product_name,
       i.body_text          AS body_text,
       i.asked_at           AS asked_at,
       i.state              AS inquiry_state,
       ca.id                AS channel_account_id,
       ca.platform          AS platform,
       ca.auth_mode         AS auth_mode,
       ca.external_seller_id AS external_seller_id,
       ca.reply_by          AS reply_by,
       ca.secret_ref        AS secret_ref
     FROM approvals a
     JOIN tenants t ON t.id = a.tenant_id
     JOIN drafts d ON d.id = a.draft_id
     JOIN inquiries i ON i.id = d.inquiry_id
     JOIN channel_accounts ca ON ca.id = i.channel_account_id
     WHERE a.id = $1
       AND ($2::uuid IS NULL OR d.id = $2)`,
    [approvalId, expectedDraftId ?? null],
  );

  const row = res.rows[0];
  if (!row) return null;

  let orderContext: ApprovalPageContext["orderContext"] = null;
  if (row.platform_order_id) {
    const orderRes = await tx.query<{
      status: string;
      status_group: string;
      product_name: string | null;
      tracking_company: string | null;
      tracking_no: string | null;
    }>(
      `SELECT status, status_group, product_name, tracking_company, tracking_no
       FROM orders
       WHERE platform_order_id = $1
       ORDER BY status_changed_at DESC NULLS LAST
       LIMIT 1`,
      [row.platform_order_id],
    );
    const o = orderRes.rows[0];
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

  return {
    approvalId: row.approval_id,
    tenantId: row.tenant_id,
    tenantName: row.tenant_name,
    draftId: row.draft_id,
    draftVersion: row.draft_version,
    draftText: row.draft_text ?? "",
    riskFlags: row.risk_flags ?? [],
    expiresAt: row.expires_at,
    decision: row.decision,
    finalText: row.final_text,
    decidedAt: row.decided_at,
    inquiryId: row.inquiry_id,
    kind: row.kind,
    platformInquiryId: row.platform_inquiry_id,
    platformOrderId: row.platform_order_id,
    inquiryProductName: row.inquiry_product_name,
    bodyText: row.body_text ?? "",
    askedAt: row.asked_at,
    inquiryState: row.inquiry_state,
    channelAccountId: row.channel_account_id,
    platform: row.platform,
    authMode: row.auth_mode,
    externalSellerId: row.external_seller_id,
    replyBy: row.reply_by,
    secretRef: row.secret_ref,
    orderContext,
  };
}

export type BeginApproveResult =
  | { status: "not_found" }
  | { status: "expired" }
  | { status: "already_decided"; state: InquiryState }
  | { status: "edit_required_for_risk"; riskFlags: RiskFlag[] }
  | { status: "invalid_length"; platform: Platform }
  | { status: "invalid_state"; state: InquiryState }
  | {
      status: "ready";
      context: {
        tenantId: string;
        approvalId: string;
        draftId: string;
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
        isEdited: boolean;
      };
    };

export async function lockAndBeginApproveSend(
  tx: PoolClient,
  params: {
    approvalId: string;
    submittedText: string;
    ip?: string | null;
    now?: Date;
  },
): Promise<BeginApproveResult> {
  const now = params.now ?? new Date();

  const locked = await tx.query<{
    approval_id: string;
    tenant_id: string;
    draft_id: string;
    expires_at: Date;
    decided_at: Date | null;
    draft_text: string;
    risk_flags: RiskFlag[];
    inquiry_id: string;
    inquiry_state: InquiryState;
    kind: InquiryKind;
    platform_inquiry_id: string;
    asked_at: Date;
    platform: Platform;
    auth_mode: AuthMode;
    external_seller_id: string;
    reply_by: string | null;
    secret_ref: string;
  }>(
    `SELECT
       a.id                 AS approval_id,
       a.tenant_id          AS tenant_id,
       d.id                 AS draft_id,
       a.expires_at         AS expires_at,
       a.decided_at         AS decided_at,
       d.draft_text         AS draft_text,
       d.risk_flags         AS risk_flags,
       i.id                 AS inquiry_id,
       i.state              AS inquiry_state,
       i.kind               AS kind,
       i.platform_inquiry_id AS platform_inquiry_id,
       i.asked_at           AS asked_at,
       ca.platform          AS platform,
       ca.auth_mode         AS auth_mode,
       ca.external_seller_id AS external_seller_id,
       ca.reply_by          AS reply_by,
       ca.secret_ref        AS secret_ref
     FROM approvals a
     JOIN drafts d ON d.id = a.draft_id
     JOIN inquiries i ON i.id = d.inquiry_id
     JOIN channel_accounts ca ON ca.id = i.channel_account_id
     WHERE a.id = $1
     FOR UPDATE OF a, i`,
    [params.approvalId],
  );

  const row = locked.rows[0];
  if (!row) {
    return { status: "not_found" };
  }

  if (row.decided_at !== null) {
    return { status: "already_decided", state: row.inquiry_state };
  }

  if (row.expires_at.getTime() <= now.getTime()) {
    return { status: "expired" };
  }

  if (row.inquiry_state !== "awaiting_approval" && row.inquiry_state !== "send_failed") {
    return { status: "invalid_state", state: row.inquiry_state };
  }

  const existingSent = await tx.query<{ id: string }>(
    `SELECT id FROM sent_replies WHERE inquiry_id = $1 LIMIT 1`,
    [row.inquiry_id],
  );
  if ((existingSent.rowCount ?? 0) > 0) {
    return { status: "already_decided", state: "sent" };
  }

  const finalText = params.submittedText.trim();
  if (finalText.length === 0) {
    return { status: "invalid_length", platform: row.platform };
  }
  if (row.platform === "coupang" && (finalText.length < 2 || finalText.length > 1000)) {
    return { status: "invalid_length", platform: "coupang" };
  }

  const isEdited = finalText !== (row.draft_text ?? "").trim();
  const riskFlags = row.risk_flags ?? [];

  if (riskFlags.length > 0 && !isEdited) {
    return { status: "edit_required_for_risk", riskFlags };
  }

  const decision = isEdited ? "edited_approved" : "approved";
  await tx.query(
    `UPDATE approvals
     SET decision = $2,
         final_text = $3,
         decided_at = now()
     WHERE id = $1`,
    [row.approval_id, decision, finalText],
  );

  await tx.query(
    `UPDATE inquiries
     SET state = 'sending',
         updated_at = now()
     WHERE id = $1`,
    [row.inquiry_id],
  );

  await insertAuditLog(tx, {
    tenantId: row.tenant_id,
    actorType: "owner",
    action: isEdited ? "draft.edit" : "draft.approve",
    objectType: "draft",
    objectId: row.draft_id,
    ip: params.ip ?? null,
  });

  return {
    status: "ready",
    context: {
      tenantId: row.tenant_id,
      approvalId: row.approval_id,
      draftId: row.draft_id,
      inquiryId: row.inquiry_id,
      kind: row.kind,
      platformInquiryId: row.platform_inquiry_id,
      askedAt: row.asked_at,
      platform: row.platform,
      authMode: row.auth_mode,
      externalSellerId: row.external_seller_id,
      replyBy: row.reply_by,
      secretRef: row.secret_ref,
      replyText: finalText,
      isEdited,
    },
  };
}

export async function completeReplySent(
  tx: PoolClient,
  params: {
    tenantId: string;
    inquiryId: string;
    approvalId: string;
    sentText: string;
    platformStatus: number;
    platformCode?: string | null;
    ip?: string | null;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO sent_replies (
       tenant_id, inquiry_id, approval_id, sent_text, platform_status, platform_code
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      params.tenantId,
      params.inquiryId,
      params.approvalId,
      params.sentText,
      params.platformStatus,
      params.platformCode ?? null,
    ],
  );

  await tx.query(
    `UPDATE inquiries
     SET state = 'sent',
         answered_on_platform = true,
         updated_at = now()
     WHERE id = $1`,
    [params.inquiryId],
  );

  await insertAuditLog(tx, {
    tenantId: params.tenantId,
    actorType: "system",
    action: "reply.send",
    objectType: "inquiry",
    objectId: params.inquiryId,
    ip: params.ip ?? null,
  });
}

export async function markReplyAnsweredElsewhere(
  tx: PoolClient,
  params: { tenantId: string; inquiryId: string; ip?: string | null },
): Promise<void> {
  await tx.query(
    `UPDATE inquiries
     SET state = 'answered_elsewhere',
         answered_on_platform = true,
         updated_at = now()
     WHERE id = $1`,
    [params.inquiryId],
  );

  await insertAuditLog(tx, {
    tenantId: params.tenantId,
    actorType: "system",
    action: "inquiry.answered_elsewhere",
    objectType: "inquiry",
    objectId: params.inquiryId,
    ip: params.ip ?? null,
  });
}

export async function markReplySendFailed(
  tx: PoolClient,
  params: { tenantId: string; inquiryId: string; ip?: string | null },
): Promise<void> {
  await tx.query(
    `UPDATE inquiries
     SET state = 'send_failed',
         updated_at = now()
     WHERE id = $1`,
    [params.inquiryId],
  );

  await insertAuditLog(tx, {
    tenantId: params.tenantId,
    actorType: "system",
    action: "reply.send_failed",
    objectType: "inquiry",
    objectId: params.inquiryId,
    ip: params.ip ?? null,
  });
}

export type RejectApprovalResult =
  | { status: "not_found" }
  | { status: "expired" }
  | { status: "already_decided"; state: InquiryState }
  | { status: "invalid_state"; state: InquiryState }
  | { status: "rejected"; inquiryId: string };

export async function rejectApprovalDecision(
  tx: PoolClient,
  params: {
    approvalId: string;
    ip?: string | null;
    now?: Date;
  },
): Promise<RejectApprovalResult> {
  const now = params.now ?? new Date();
  const locked = await tx.query<{
    approval_id: string;
    tenant_id: string;
    draft_id: string;
    expires_at: Date;
    decided_at: Date | null;
    inquiry_id: string;
    inquiry_state: InquiryState;
  }>(
    `SELECT
       a.id         AS approval_id,
       a.tenant_id  AS tenant_id,
       d.id         AS draft_id,
       a.expires_at AS expires_at,
       a.decided_at AS decided_at,
       i.id         AS inquiry_id,
       i.state      AS inquiry_state
     FROM approvals a
     JOIN drafts d ON d.id = a.draft_id
     JOIN inquiries i ON i.id = d.inquiry_id
     WHERE a.id = $1
     FOR UPDATE OF a, i`,
    [params.approvalId],
  );

  const row = locked.rows[0];
  if (!row) {
    return { status: "not_found" };
  }
  if (row.decided_at !== null) {
    return { status: "already_decided", state: row.inquiry_state };
  }
  if (row.expires_at.getTime() <= now.getTime()) {
    return { status: "expired" };
  }
  if (row.inquiry_state !== "awaiting_approval") {
    return { status: "invalid_state", state: row.inquiry_state };
  }

  await tx.query(
    `UPDATE approvals
     SET decision = 'rejected',
         decided_at = now()
     WHERE id = $1`,
    [row.approval_id],
  );

  await tx.query(
    `UPDATE inquiries
     SET state = 'rejected',
         updated_at = now()
     WHERE id = $1`,
    [row.inquiry_id],
  );

  await insertAuditLog(tx, {
    tenantId: row.tenant_id,
    actorType: "owner",
    action: "draft.reject",
    objectType: "draft",
    objectId: row.draft_id,
    ip: params.ip ?? null,
  });

  return { status: "rejected", inquiryId: row.inquiry_id };
}
