import {
  constantTimeTokenHashEquals,
  mintOneTimeToken,
  type AuthMode,
  type Platform,
} from "@seller-pulse/core";
import type { Pool, PoolClient } from "pg";
import { insertAuditLog } from "./queries.js";

export type ConsentDocType = "terms" | "dpa" | "overseas_processing" | "kakao_notice";
export const ALL_CONSENT_DOCS: readonly ConsentDocType[] = [
  "terms",
  "dpa",
  "overseas_processing",
  "kakao_notice",
];

export interface OnboardingTokenLookupRow {
  id: string;
  tenant_id: string;
  user_id: string | null;
  token_hash: Buffer;
  expires_at: Date;
  used_at: Date | null;
}

export interface OnboardingPageContext {
  tenantId: string;
  tenantName: string;
  userId: string | null;
  ownerEmail: string | null;
  phoneE164: string | null;
  kakaoOptInAt: Date | null;
  llmEnabled: boolean;
  dpaSignedAt: Date | null;
  acceptedDocs: ConsentDocType[];
  connectedAccounts: Array<{
    platform: Platform;
    externalSellerId: string;
    status: string;
    keyExpiresAt: Date | null;
  }>;
}

export async function createOnboardingToken(
  tx: PoolClient,
  params: {
    tenantId: string;
    userId?: string | null;
    tokenHash: Buffer;
    expiresAt: Date;
  },
): Promise<string> {
  const res = await tx.query<{ id: string }>(
    `INSERT INTO onboarding_tokens (tenant_id, user_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [params.tenantId, params.userId ?? null, params.tokenHash, params.expiresAt],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error("Failed to insert onboarding_tokens row");
  }
  return row.id;
}

export async function lookupOnboardingTokenByHash(
  pool: Pool,
  tokenHash: Buffer,
): Promise<OnboardingTokenLookupRow | null> {
  const res = await pool.query<OnboardingTokenLookupRow>(
    `SELECT id, tenant_id, user_id, token_hash, expires_at, used_at
     FROM sp_lookup_onboarding_token_hash($1)`,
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

export async function getOnboardingContext(
  tx: PoolClient,
  tenantId: string,
): Promise<OnboardingPageContext | null> {
  const tenantRes = await tx.query<{
    id: string;
    display_name: string;
    llm_enabled: boolean;
    dpa_signed_at: Date | null;
  }>(
    `SELECT id, display_name, llm_enabled, dpa_signed_at
     FROM tenants
     WHERE id = $1`,
    [tenantId],
  );
  const tenant = tenantRes.rows[0];
  if (!tenant) return null;

  const userRes = await tx.query<{
    id: string;
    email: string;
    phone_e164: string | null;
    kakao_opt_in_at: Date | null;
  }>(
    `SELECT id, email, phone_e164, kakao_opt_in_at
     FROM tenant_users
     WHERE tenant_id = $1 AND role = 'owner'
     ORDER BY created_at ASC
     LIMIT 1`,
    [tenantId],
  );
  const owner = userRes.rows[0] ?? null;

  const consentsRes = await tx.query<{ doc_type: ConsentDocType }>(
    `SELECT DISTINCT doc_type
     FROM consents
     WHERE tenant_id = $1`,
    [tenantId],
  );

  const accountsRes = await tx.query<{
    platform: Platform;
    external_seller_id: string;
    status: string;
    key_expires_at: Date | null;
  }>(
    `SELECT platform, external_seller_id, status, key_expires_at
     FROM channel_accounts
     WHERE tenant_id = $1
     ORDER BY created_at ASC`,
    [tenantId],
  );

  return {
    tenantId: tenant.id,
    tenantName: tenant.display_name,
    userId: owner?.id ?? null,
    ownerEmail: owner?.email ?? null,
    phoneE164: owner?.phone_e164 ?? null,
    kakaoOptInAt: owner?.kakao_opt_in_at ?? null,
    llmEnabled: tenant.llm_enabled,
    dpaSignedAt: tenant.dpa_signed_at,
    acceptedDocs: consentsRes.rows.map((r) => r.doc_type),
    connectedAccounts: accountsRes.rows.map((r) => ({
      platform: r.platform,
      externalSellerId: r.external_seller_id,
      status: r.status,
      keyExpiresAt: r.key_expires_at,
    })),
  };
}

export async function recordOnboardingConsents(
  tx: PoolClient,
  params: {
    tenantId: string;
    userId: string | null;
    docVersion: string;
    ip?: string | null;
    userAgent?: string | null;
  },
): Promise<void> {
  for (const docType of ALL_CONSENT_DOCS) {
    const existing = await tx.query(
      `SELECT 1 FROM consents WHERE doc_type = $1 AND doc_version = $2 LIMIT 1`,
      [docType, params.docVersion],
    );
    if ((existing.rowCount ?? 0) === 0) {
      await tx.query(
        `INSERT INTO consents (tenant_id, user_id, doc_type, doc_version, ip, user_agent)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          params.tenantId,
          params.userId,
          docType,
          params.docVersion,
          params.ip ?? null,
          params.userAgent ?? null,
        ],
      );
    }
  }

  await tx.query(
    `UPDATE tenants
     SET dpa_signed_at = COALESCE(dpa_signed_at, now()),
         llm_enabled = true
     WHERE id = $1`,
    [params.tenantId],
  );

  await insertAuditLog(tx, {
    tenantId: params.tenantId,
    actorType: "owner",
    actorId: params.userId,
    action: "consent",
    objectType: "tenant",
    objectId: params.tenantId,
    ip: params.ip ?? null,
  });
}

export async function upsertConnectedChannelAccount(
  tx: PoolClient,
  params: {
    id: string;
    tenantId: string;
    platform: Platform;
    authMode: AuthMode;
    externalSellerId: string;
    replyBy?: string | null;
    secretRef: string;
    keyExpiresAt?: Date | null;
    actorUserId?: string | null;
    ip?: string | null;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO channel_accounts (
       id, tenant_id, platform, auth_mode, external_seller_id, reply_by, secret_ref, status, key_expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8)
     ON CONFLICT (tenant_id, platform, external_seller_id) DO UPDATE SET
       auth_mode      = EXCLUDED.auth_mode,
       reply_by       = EXCLUDED.reply_by,
       secret_ref     = EXCLUDED.secret_ref,
       status         = 'active',
       key_expires_at = EXCLUDED.key_expires_at`,
    [
      params.id,
      params.tenantId,
      params.platform,
      params.authMode,
      params.externalSellerId,
      params.replyBy ?? null,
      params.secretRef,
      params.keyExpiresAt ?? null,
    ],
  );

  await insertAuditLog(tx, {
    tenantId: params.tenantId,
    actorType: "owner",
    actorId: params.actorUserId ?? null,
    action: "secret.write",
    objectType: "channel_account",
    objectId: params.id,
    ip: params.ip ?? null,
  });
}

export async function saveOwnerAlimTalkOptIn(
  tx: PoolClient,
  params: {
    tenantId: string;
    userId: string | null;
    phoneE164: string;
    kakaoOptIn: boolean;
    onboardingTokenId?: string;
    ip?: string | null;
  },
): Promise<void> {
  await tx.query(
    `UPDATE tenant_users
     SET phone_e164 = $2,
         kakao_opt_in_at = CASE WHEN $3::boolean THEN COALESCE(kakao_opt_in_at, now()) ELSE NULL END
     WHERE tenant_id = $1 AND role = 'owner'`,
    [params.tenantId, params.phoneE164, params.kakaoOptIn],
  );

  if (params.onboardingTokenId) {
    await tx.query(
      `UPDATE onboarding_tokens
       SET used_at = COALESCE(used_at, now())
       WHERE id = $1`,
      [params.onboardingTokenId],
    );
  }

  await insertAuditLog(tx, {
    tenantId: params.tenantId,
    actorType: "owner",
    actorId: params.userId,
    action: "owner.notify_opt_in",
    objectType: "tenant",
    objectId: params.tenantId,
    ip: params.ip ?? null,
  });
}

export interface TenantHousekeepingStats {
  expiredInquiries: number;
  purgedInquiries: number;
  purgedDrafts: number;
  purgedSentReplies: number;
  deletedOrders: number;
  deletedDigests: number;
  deletedLlmUsage: number;
  deletedSyncRuns: number;
}

/**
 * Applies SPEC.md section 5.3 (7d approval expiry) and section 8.7 retention purges
 * cleanly and idempotently within a tenant transaction.
 */
export async function runTenantRetentionHousekeeping(
  tx: PoolClient,
  now: Date = new Date(),
): Promise<TenantHousekeepingStats> {
  const expireCutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const textPurgeCutoff = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
  const ordersCutoff = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);
  const oneYearCutoff = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);

  const expRes = await tx.query(
    `UPDATE inquiries
     SET state = 'expired',
         updated_at = $1
     WHERE state = 'awaiting_approval'
       AND updated_at < $2`,
    [now, expireCutoff],
  );

  const sentPurgeRes = await tx.query(
    `UPDATE sent_replies s
     SET sent_text = NULL
     FROM inquiries i
     WHERE s.inquiry_id = i.id
       AND i.state IN ('sent', 'rejected', 'answered_elsewhere', 'expired')
       AND i.updated_at < $1
       AND s.sent_text IS NOT NULL`,
    [textPurgeCutoff],
  );

  const draftPurgeRes = await tx.query(
    `UPDATE drafts d
     SET draft_text = NULL
     FROM inquiries i
     WHERE d.inquiry_id = i.id
       AND i.state IN ('sent', 'rejected', 'answered_elsewhere', 'expired')
       AND i.updated_at < $1
       AND d.draft_text IS NOT NULL`,
    [textPurgeCutoff],
  );

  const inqPurgeRes = await tx.query(
    `UPDATE inquiries
     SET body_text = NULL
     WHERE state IN ('sent', 'rejected', 'answered_elsewhere', 'expired')
       AND updated_at < $1
       AND body_text IS NOT NULL`,
    [textPurgeCutoff],
  );

  const ordRes = await tx.query(
    `DELETE FROM orders
     WHERE COALESCE(status_changed_at, synced_at) < $1`,
    [ordersCutoff],
  );

  const digRes = await tx.query(
    `DELETE FROM digests
     WHERE digest_date < ($1::timestamptz AT TIME ZONE 'Asia/Seoul')::date`,
    [oneYearCutoff],
  );

  const llmRes = await tx.query(
    `DELETE FROM llm_usage
     WHERE day < ($1::timestamptz AT TIME ZONE 'Asia/Seoul')::date`,
    [oneYearCutoff],
  );

  const syncRes = await tx.query(
    `DELETE FROM sync_runs
     WHERE started_at < $1`,
    [oneYearCutoff],
  );

  return {
    expiredInquiries: expRes.rowCount ?? 0,
    purgedInquiries: inqPurgeRes.rowCount ?? 0,
    purgedDrafts: draftPurgeRes.rowCount ?? 0,
    purgedSentReplies: sentPurgeRes.rowCount ?? 0,
    deletedOrders: ordRes.rowCount ?? 0,
    deletedDigests: digRes.rowCount ?? 0,
    deletedLlmUsage: llmRes.rowCount ?? 0,
    deletedSyncRuns: syncRes.rowCount ?? 0,
  };
}

export async function listActiveCoupangAccountsWithExpiry(
  tx: PoolClient,
): Promise<Array<{ id: string; externalSellerId: string; keyExpiresAt: Date }>> {
  const res = await tx.query<{
    id: string;
    external_seller_id: string;
    key_expires_at: Date;
  }>(
    `SELECT id, external_seller_id, key_expires_at
     FROM channel_accounts
     WHERE platform = 'coupang'
       AND status = 'active'
       AND key_expires_at IS NOT NULL`,
  );
  return res.rows.map((r) => ({
    id: r.id,
    externalSellerId: r.external_seller_id,
    keyExpiresAt: r.key_expires_at,
  }));
}

export async function listAccountsWithThreeConsecutiveSyncFailures(
  tx: PoolClient,
): Promise<Array<{ channelAccountId: string; platform: Platform }>> {
  const res = await tx.query<{ channel_account_id: string; platform: Platform }>(
    `WITH recent_runs AS (
       SELECT
         sr.channel_account_id,
         ca.platform,
         sr.status,
         ROW_NUMBER() OVER (PARTITION BY sr.channel_account_id ORDER BY sr.started_at DESC) AS rn
       FROM sync_runs sr
       JOIN channel_accounts ca ON ca.id = sr.channel_account_id
       WHERE ca.status IN ('active', 'auth_failed', 'expired')
         AND sr.status IN ('ok', 'partial', 'failed')
     )
     SELECT channel_account_id, platform
     FROM recent_runs
     WHERE rn <= 3
     GROUP BY channel_account_id, platform
     HAVING count(*) = 3 AND bool_and(status = 'failed')`,
  );
  return res.rows.map((r) => ({
    channelAccountId: r.channel_account_id,
    platform: r.platform,
  }));
}

export async function isTenantSyncStaleOverHours(
  tx: PoolClient,
  withinHours = 3,
  now: Date = new Date(),
): Promise<boolean> {
  const cutoff = new Date(now.getTime() - withinHours * 60 * 60 * 1000);
  const res = await tx.query<{ stale: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM channel_accounts ca
       WHERE ca.status IN ('active', 'auth_failed', 'expired')
         AND ca.created_at <= $1
         AND NOT EXISTS (
           SELECT 1
           FROM sync_runs sr
           WHERE sr.channel_account_id = ca.id
             AND sr.status = 'ok'
             AND sr.finished_at >= $1
         )
     ) AS stale`,
    [cutoff],
  );
  return res.rows[0]?.stale ?? false;
}

export async function provisionTenantWithOnboardingToken(
  tx: PoolClient,
  params: {
    tenantId: string;
    displayName: string;
    ownerEmail: string;
    status?: "pilot" | "active";
    ttlHours?: number;
    operatorId?: string | null;
    now?: Date;
  },
): Promise<{
  tenantId: string;
  userId: string;
  rawToken: string;
  expiresAt: Date;
}> {
  const now = params.now ?? new Date();
  const ttlHours = params.ttlHours ?? 24;
  const expiresAt = new Date(now.getTime() + ttlHours * 60 * 60 * 1000);

  await tx.query(
    `INSERT INTO tenants (id, display_name, status)
     VALUES ($1, $2, $3)`,
    [params.tenantId, params.displayName, params.status ?? "pilot"],
  );

  const userRes = await tx.query<{ id: string }>(
    `INSERT INTO tenant_users (tenant_id, email, role)
     VALUES ($1, $2, 'owner')
     RETURNING id`,
    [params.tenantId, params.ownerEmail],
  );
  const userId = userRes.rows[0]?.id;
  if (!userId) {
    throw new Error("Failed to create owner tenant_user row");
  }

  const minted = mintOneTimeToken();
  await createOnboardingToken(tx, {
    tenantId: params.tenantId,
    userId,
    tokenHash: minted.tokenHash,
    expiresAt,
  });

  await insertAuditLog(tx, {
    tenantId: params.tenantId,
    actorType: "operator",
    actorId: params.operatorId ?? "cli",
    action: "tenant.create",
    objectType: "tenant",
    objectId: params.tenantId,
  });

  return {
    tenantId: params.tenantId,
    userId,
    rawToken: minted.rawToken,
    expiresAt,
  };
}
