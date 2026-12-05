import type { NormalizedInquiry, NormalizedOrder } from "@seller-pulse/core";
import type { PoolClient } from "pg";

export interface ApprovalLookupRow {
  id: string;
  tenant_id: string;
  draft_id: string;
  expires_at: Date;
  decision: string | null;
  final_text: string | null;
}

export async function findApprovalByTokenHash(
  tx: PoolClient,
  tokenHash: Buffer,
): Promise<ApprovalLookupRow | null> {
  const res = await tx.query<ApprovalLookupRow>(
    `SELECT id, tenant_id, draft_id, expires_at, decision, final_text
     FROM approvals
     WHERE token_hash = $1`,
    [tokenHash],
  );
  return res.rows[0] ?? null;
}

export async function upsertOrders(
  tx: PoolClient,
  tenantId: string,
  channelAccountId: string,
  orders: readonly NormalizedOrder[],
): Promise<number> {
  let count = 0;
  for (const order of orders) {
    await tx.query(
      `INSERT INTO orders (
         tenant_id, channel_account_id, platform_order_id, platform_line_id,
         status, status_group, product_name, quantity, amount_krw,
         ordered_at, status_changed_at, tracking_company, tracking_no, synced_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())
       ON CONFLICT (channel_account_id, platform_line_id) DO UPDATE SET
         platform_order_id = EXCLUDED.platform_order_id,
         status            = EXCLUDED.status,
         status_group      = EXCLUDED.status_group,
         product_name      = EXCLUDED.product_name,
         quantity          = EXCLUDED.quantity,
         amount_krw        = EXCLUDED.amount_krw,
         ordered_at        = EXCLUDED.ordered_at,
         status_changed_at = EXCLUDED.status_changed_at,
         tracking_company  = EXCLUDED.tracking_company,
         tracking_no       = EXCLUDED.tracking_no,
         synced_at         = now()`,
      [
        tenantId,
        channelAccountId,
        order.platformOrderId,
        order.platformLineId,
        order.status,
        order.statusGroup,
        order.productName,
        order.quantity,
        order.amountKrw,
        order.orderedAt,
        order.statusChangedAt,
        order.trackingCompany,
        order.trackingNo,
      ],
    );
    count += 1;
  }
  return count;
}

export async function upsertInquiries(
  tx: PoolClient,
  tenantId: string,
  channelAccountId: string,
  inquiries: readonly NormalizedInquiry[],
): Promise<number> {
  let count = 0;
  for (const inq of inquiries) {
    await tx.query(
      `INSERT INTO inquiries (
         tenant_id, channel_account_id, kind, platform_inquiry_id,
         platform_order_id, product_name, body_text, asked_at,
         answered_on_platform, due_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (channel_account_id, kind, platform_inquiry_id) DO UPDATE SET
         platform_order_id    = EXCLUDED.platform_order_id,
         product_name         = EXCLUDED.product_name,
         body_text            = EXCLUDED.body_text,
         answered_on_platform = EXCLUDED.answered_on_platform,
         state                = CASE
                                  WHEN EXCLUDED.answered_on_platform
                                   AND inquiries.state IN ('new', 'awaiting_approval')
                                  THEN 'answered_elsewhere'
                                  ELSE inquiries.state
                                END,
         due_at               = EXCLUDED.due_at,
         updated_at           = now()`,
      [
        tenantId,
        channelAccountId,
        inq.kind,
        inq.platformInquiryId,
        inq.platformOrderId,
        inq.productName,
        inq.bodyText,
        inq.askedAt,
        inq.answeredOnPlatform,
        inq.dueAt,
      ],
    );
    count += 1;
  }
  return count;
}

export interface AuditLogInput {
  tenantId: string | null;
  actorType: "owner" | "staff" | "operator" | "system";
  actorId?: string | null;
  action: string;
  objectType?: string | null;
  objectId?: string | null;
  ip?: string | null;
}

export async function insertAuditLog(tx: PoolClient, entry: AuditLogInput): Promise<void> {
  await tx.query(
    `INSERT INTO audit_log (tenant_id, actor_type, actor_id, action, object_type, object_id, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      entry.tenantId,
      entry.actorType,
      entry.actorId ?? null,
      entry.action,
      entry.objectType ?? null,
      entry.objectId ?? null,
      entry.ip ?? null,
    ],
  );
}
