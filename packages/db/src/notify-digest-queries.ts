import type { PoolClient } from "pg";

export interface TenantNotificationTarget {
  tenantId: string;
  storeName: string;
  llmEnabled: boolean;
  digestHourKst: number;
  ownerEmail: string;
  phoneE164: string | null;
  kakaoOptInAt: Date | null;
}

export async function getTenantNotificationTarget(
  tx: PoolClient,
  tenantId: string,
): Promise<TenantNotificationTarget | null> {
  const res = await tx.query<{
    tenant_id: string;
    display_name: string;
    llm_enabled: boolean;
    digest_hour_kst: number;
    email: string;
    phone_e164: string | null;
    kakao_opt_in_at: Date | null;
  }>(
    `SELECT
       t.id              AS tenant_id,
       t.display_name    AS display_name,
       t.llm_enabled     AS llm_enabled,
       t.digest_hour_kst AS digest_hour_kst,
       u.email           AS email,
       u.phone_e164      AS phone_e164,
       u.kakao_opt_in_at AS kakao_opt_in_at
     FROM tenants t
     JOIN tenant_users u ON u.tenant_id = t.id
     WHERE t.id = $1 AND u.role = 'owner'
     ORDER BY u.created_at ASC
     LIMIT 1`,
    [tenantId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    tenantId: row.tenant_id,
    storeName: row.display_name,
    llmEnabled: row.llm_enabled,
    digestHourKst: row.digest_hour_kst,
    ownerEmail: row.email,
    phoneE164: row.phone_e164,
    kakaoOptInAt: row.kakao_opt_in_at,
  };
}

export async function getPendingDraftSummaryForNotify(
  tx: PoolClient,
): Promise<{ pendingCount: number; oldestDraftId: string | null }> {
  const countRes = await tx.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt
     FROM inquiries
     WHERE state = 'awaiting_approval'`,
  );
  const draftRes = await tx.query<{ draft_id: string }>(
    `SELECT d.id AS draft_id
     FROM inquiries i
     JOIN LATERAL (
       SELECT id FROM drafts WHERE inquiry_id = i.id ORDER BY version DESC LIMIT 1
     ) d ON true
     WHERE i.state = 'awaiting_approval'
     ORDER BY i.asked_at ASC
     LIMIT 1`,
  );
  return {
    pendingCount: countRes.rows[0]?.cnt ?? 0,
    oldestDraftId: draftRes.rows[0]?.draft_id ?? null,
  };
}

export async function hasNotificationSentSince(
  tx: PoolClient,
  templateCode: string,
  sinceUtc: Date,
): Promise<boolean> {
  const res = await tx.query(
    `SELECT 1
     FROM notification_log
     WHERE template_code = $1
       AND status = 'sent'
       AND created_at >= $2
     LIMIT 1`,
    [templateCode, sinceUtc],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function insertNotificationLog(
  tx: PoolClient,
  params: {
    tenantId: string;
    templateCode: string;
    provider: "solapi" | "email_fallback";
    providerMsgId: string | null;
    status: string;
    createdAt?: Date;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO notification_log (tenant_id, template_code, provider, provider_msg_id, status, created_at)
     VALUES ($1, $2, $3, $4, $5, COALESCE($6, now()))`,
    [
      params.tenantId,
      params.templateCode,
      params.provider,
      params.providerMsgId,
      params.status,
      params.createdAt ?? null,
    ],
  );
}

export interface ComputedDigestSqlMetrics {
  ordersCount: number;
  revenueKrw: number;
  cancelsCount: number;
  returnsCount: number;
  unansweredCount: number;
  oldestUnansweredHours: number;
}

export async function computeDigestSqlMetrics(
  tx: PoolClient,
  params: { windowStartUtc: Date; windowEndUtc: Date; now: Date },
): Promise<ComputedDigestSqlMetrics> {
  const ordersRes = await tx.query<{ orders_count: number; revenue_krw: string }>(
    `SELECT
       count(*)::int AS orders_count,
       COALESCE(SUM(COALESCE(amount_krw, 0)), 0)::text AS revenue_krw
     FROM orders
     WHERE ordered_at >= $1
       AND ordered_at < $2
       AND status_group NOT IN ('cancel', 'return', 'exchange')`,
    [params.windowStartUtc, params.windowEndUtc],
  );

  const claimsRes = await tx.query<{ cancels_count: number; returns_count: number }>(
    `SELECT
       count(*) FILTER (WHERE status_group = 'cancel')::int AS cancels_count,
       count(*) FILTER (WHERE status_group = 'return')::int AS returns_count
     FROM orders
     WHERE status_changed_at >= $1
       AND status_changed_at < $2`,
    [params.windowStartUtc, params.windowEndUtc],
  );

  const inqRes = await tx.query<{ unanswered_count: number; oldest_hours: number }>(
    `SELECT
       count(*)::int AS unanswered_count,
       COALESCE(
         FLOOR(EXTRACT(EPOCH FROM ($1::timestamptz - MIN(asked_at))) / 3600),
         0
       )::int AS oldest_hours
     FROM inquiries
     WHERE answered_on_platform = false
       AND state IN ('new', 'drafting', 'draft_failed', 'awaiting_approval', 'approved', 'send_failed')`,
    [params.now],
  );

  return {
    ordersCount: ordersRes.rows[0]?.orders_count ?? 0,
    revenueKrw: Math.max(0, Number(ordersRes.rows[0]?.revenue_krw ?? "0")),
    cancelsCount: claimsRes.rows[0]?.cancels_count ?? 0,
    returnsCount: claimsRes.rows[0]?.returns_count ?? 0,
    unansweredCount: inqRes.rows[0]?.unanswered_count ?? 0,
    oldestUnansweredHours: Math.max(0, inqRes.rows[0]?.oldest_hours ?? 0),
  };
}

export async function upsertPendingDigest(
  tx: PoolClient,
  params: {
    tenantId: string;
    digestDateIso: string;
    todayKstIso: string;
    metrics: Record<string, unknown>;
    summaryText: string;
  },
): Promise<{ digestId: string; alreadySent: boolean }> {
  const existing = await tx.query<{ id: string; sent_at: Date | null }>(
    `SELECT id, sent_at
     FROM digests
     WHERE tenant_id = $1 AND digest_date = $2::date
     FOR UPDATE`,
    [params.tenantId, params.digestDateIso],
  );
  const existingRow = existing.rows[0];
  if (existingRow?.sent_at) {
    return { digestId: existingRow.id, alreadySent: true };
  }

  const loggedRes = await tx.query(
    `SELECT 1
     FROM notification_log
     WHERE template_code = 'SP_DIGEST'
       AND status = 'sent'
       AND (created_at AT TIME ZONE 'Asia/Seoul')::date = $1::date
     LIMIT 1`,
    [params.todayKstIso],
  );
  if ((loggedRes.rowCount ?? 0) > 0 && existingRow) {
    return { digestId: existingRow.id, alreadySent: true };
  }

  const res = await tx.query<{ id: string }>(
    `INSERT INTO digests (tenant_id, digest_date, metrics, summary_text)
     VALUES ($1, $2::date, $3::jsonb, $4)
     ON CONFLICT (tenant_id, digest_date) DO UPDATE SET
       metrics      = EXCLUDED.metrics,
       summary_text = EXCLUDED.summary_text
     RETURNING id`,
    [params.tenantId, params.digestDateIso, JSON.stringify(params.metrics), params.summaryText],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error("Failed to upsert digest row");
  }
  return { digestId: row.id, alreadySent: false };
}

export async function markDigestSent(
  tx: PoolClient,
  params: { digestId: string; sentAt?: Date },
): Promise<void> {
  await tx.query(
    `UPDATE digests
     SET sent_at = COALESCE($2, now())
     WHERE id = $1`,
    [params.digestId, params.sentAt ?? null],
  );
}
