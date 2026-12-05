import type { AuthMode, Platform } from "@seller-pulse/core";
import type { PoolClient } from "pg";

export interface ActiveChannelAccountRow {
  id: string;
  tenant_id: string;
  platform: Platform;
  auth_mode: AuthMode;
  external_seller_id: string;
  reply_by: string | null;
  secret_ref: string;
  status: "active";
  key_expires_at: Date | null;
  last_ok_sync_at: Date | null;
  order_cursor: Date | null;
  inquiry_cursor: Date | null;
}

export async function listActiveChannelAccounts(
  tx: PoolClient,
): Promise<ActiveChannelAccountRow[]> {
  const res = await tx.query<ActiveChannelAccountRow>(
    `SELECT id, tenant_id, platform, auth_mode, external_seller_id, reply_by,
            secret_ref, status, key_expires_at, last_ok_sync_at, order_cursor, inquiry_cursor
     FROM channel_accounts
     WHERE status = 'active'
     ORDER BY created_at ASC`,
  );
  return res.rows;
}

export async function insertSyncRun(
  tx: PoolClient,
  tenantId: string,
  channelAccountId: string,
  job: string,
): Promise<string> {
  const res = await tx.query<{ id: string }>(
    `INSERT INTO sync_runs (tenant_id, channel_account_id, job, status)
     VALUES ($1, $2, $3, 'running')
     RETURNING id`,
    [tenantId, channelAccountId, job],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error("Failed to insert sync_runs row");
  }
  return row.id;
}

export async function finishSyncRun(
  tx: PoolClient,
  runId: string,
  params: {
    status: "ok" | "partial" | "failed";
    counts?: Record<string, number>;
    errorCode?: string | null;
    errorDetail?: string | null;
  },
): Promise<void> {
  await tx.query(
    `UPDATE sync_runs
     SET finished_at = now(),
         status = $2,
         counts = $3::jsonb,
         error_code = $4,
         error_detail = $5
     WHERE id = $1`,
    [
      runId,
      params.status,
      JSON.stringify(params.counts ?? {}),
      params.errorCode ?? null,
      params.errorDetail ?? null,
    ],
  );
}

export async function advanceChannelCursors(
  tx: PoolClient,
  channelAccountId: string,
  cursors: { orderCursor: Date; inquiryCursor: Date },
): Promise<void> {
  await tx.query(
    `UPDATE channel_accounts
     SET last_ok_sync_at = now(),
         order_cursor = $2,
         inquiry_cursor = $3
     WHERE id = $1`,
    [channelAccountId, cursors.orderCursor, cursors.inquiryCursor],
  );
}

export async function setChannelAccountStatus(
  tx: PoolClient,
  channelAccountId: string,
  status: "auth_failed" | "expired" | "active" | "disabled",
): Promise<void> {
  await tx.query(
    `UPDATE channel_accounts
     SET status = $2
     WHERE id = $1`,
    [channelAccountId, status],
  );
}
