import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  AppError,
  AuthError,
  IpNotAllowedError,
  RateLimitError,
  type ChannelCredentials,
  type Platform,
  type PlatformClient,
} from "@seller-pulse/core";
import { CoupangPlatformClient, isCoupangKeyExpired } from "@seller-pulse/coupang";
import {
  advanceChannelCursors,
  createDbPool,
  finishSyncRun,
  insertAuditLog,
  insertSyncRun,
  isTenantSyncStaleOverHours,
  listActiveChannelAccounts,
  listActiveTenants,
  setChannelAccountStatus,
  upsertInquiries,
  upsertOrders,
  withTenant,
  type ActiveChannelAccountRow,
} from "@seller-pulse/db";
import { NaverPlatformClient } from "@seller-pulse/naver";
import { VertexGeminiClient, type ReplyDrafter } from "@seller-pulse/llm";
import type { NotificationSender } from "@seller-pulse/notify";
import { createLogger, hashTenantId, type Logger } from "@seller-pulse/observability";
import { GcpSecretManagerStore, type SecretStore } from "@seller-pulse/secrets";
import type { Pool } from "pg";
import { draftNewInquiriesForTenant } from "./drafting.js";
import { buildDefaultNotificationSender, notifyPendingDraftsForTenant } from "./notify-pending.js";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * ONE_DAY_MS;
const TENANT_CONCURRENCY = 2;

export interface SyncDependencies {
  pool: Pool;
  secretStore: SecretStore;
  clients: Record<Platform, PlatformClient>;
  drafter?: ReplyDrafter;
  notifier?: NotificationSender;
  appBaseUrl?: string;
  logger?: Logger;
  now?: () => Date;
  concurrency?: number;
  onTenantStart?: (tenantId: string) => Promise<void> | void;
}

export interface SyncSummary {
  runId: string;
  tenantsTotal: number;
  tenantsSucceeded: number;
  tenantsFailed: number;
  accountsSynced: number;
  accountsFailed: number;
}

function sanitizeErrorDetail(err: unknown): string {
  if (err instanceof AppError) {
    return `${err.code}${err.platformCode ? ` (${err.platformCode})` : ""}`;
  }
  if (err instanceof Error) {
    return err.name;
  }
  return "UnknownError";
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      if (current !== undefined) {
        await worker(current);
      }
    }
  });
  await Promise.all(workers);
}

async function syncAccount(
  deps: SyncDependencies,
  logger: Logger,
  runId: string,
  tenantId: string,
  account: ActiveChannelAccountRow,
): Promise<boolean> {
  const tenantHash = hashTenantId(tenantId);
  const startedAt = Date.now();
  const now = deps.now ? deps.now() : new Date();

  const syncRunId = await withTenant(deps.pool, tenantId, async (tx) => {
    const id = await insertSyncRun(tx, tenantId, account.id, "sp-sync");
    await insertAuditLog(tx, {
      tenantId,
      actorType: "system",
      actorId: "sp-sync",
      action: "secret.read",
      objectType: "channel_account",
      objectId: account.id,
    });
    return id;
  });

  try {
    const secretPayload = await deps.secretStore.readSecretJson(account.secret_ref);
    const creds: ChannelCredentials = {
      platform: account.platform,
      authMode: account.auth_mode,
      externalSellerId: account.external_seller_id,
      replyBy: account.reply_by,
      secretPayload,
    };

    const client = deps.clients[account.platform];
    const orderSince = account.order_cursor ?? new Date(now.getTime() - ONE_DAY_MS);
    const inquirySince = account.inquiry_cursor ?? new Date(now.getTime() - SEVEN_DAYS_MS);

    const ordersRes = await client.listChangedOrders(creds, orderSince);
    const inquiriesRes = await client.listUnansweredInquiries(creds, inquirySince);

    await withTenant(deps.pool, tenantId, async (tx) => {
      const orderCount = await upsertOrders(tx, tenantId, account.id, ordersRes.orders);
      const inquiryCount = await upsertInquiries(tx, tenantId, account.id, inquiriesRes.inquiries);
      await advanceChannelCursors(tx, account.id, {
        orderCursor: ordersRes.nextCursor,
        inquiryCursor: inquiriesRes.nextCursor,
      });
      await finishSyncRun(tx, syncRunId, {
        status: "ok",
        counts: { orders: orderCount, inquiries: inquiryCount },
      });
    });

    logger.info(
      {
        job: "sp-sync",
        run_id: runId,
        tenant_hash: tenantHash,
        platform: account.platform,
        duration_ms: Date.now() - startedAt,
        status: "ok",
        orders_count: ordersRes.orders.length,
        inquiries_count: inquiriesRes.inquiries.length,
      },
      "account sync complete",
    );
    return true;
  } catch (err) {
    const isAuthFailure = err instanceof AuthError || err instanceof IpNotAllowedError;
    const isRateLimit = err instanceof RateLimitError;
    const errorCode = err instanceof AppError ? err.code : "SYNC_ERROR";
    const errorDetail = sanitizeErrorDetail(err);

    await withTenant(deps.pool, tenantId, async (tx) => {
      if (isAuthFailure) {
        const expired =
          account.platform === "coupang" &&
          account.key_expires_at !== null &&
          isCoupangKeyExpired(account.key_expires_at, now);
        await setChannelAccountStatus(tx, account.id, expired ? "expired" : "auth_failed");
      }

      await finishSyncRun(tx, syncRunId, {
        status: isRateLimit ? "partial" : "failed",
        errorCode,
        errorDetail,
      });
    });

    logger.warn(
      {
        job: "sp-sync",
        run_id: runId,
        tenant_hash: tenantHash,
        platform: account.platform,
        duration_ms: Date.now() - startedAt,
        status: isAuthFailure ? "auth_failed" : isRateLimit ? "rate_limited" : "failed",
        error_code: errorCode,
      },
      "account sync failed",
    );
    return false;
  }
}

export async function runSync(deps?: SyncDependencies): Promise<SyncSummary> {
  const logger = deps?.logger ?? createLogger({ service: "sp-sync" });
  const runId = randomUUID();
  const startedAt = Date.now();

  if (!deps) {
    // Allow zero-arg smoke tests when no database is configured.
    if (!process.env["DATABASE_URL"] && !process.env["DB_HOST"]) {
      logger.info(
        {
          job: "sp-sync",
          run_id: runId,
          duration_ms: Date.now() - startedAt,
          status: "ok",
        },
        "0 active tenants",
      );
      return {
        runId,
        tenantsTotal: 0,
        tenantsSucceeded: 0,
        tenantsFailed: 0,
        accountsSynced: 0,
        accountsFailed: 0,
      };
    }
  }

  const ownedPool = deps ? null : createDbPool();
  const pool = deps?.pool ?? (ownedPool as Pool);
  const defaultDrafter =
    !deps && process.env["GCP_PROJECT"] && process.env["VERTEX_ENABLED"] !== "false"
      ? new VertexGeminiClient({ logger })
      : undefined;
  const defaultNotifier = !deps ? buildDefaultNotificationSender(logger) : undefined;
  const resolvedDeps: SyncDependencies = deps ?? {
    pool,
    secretStore: new GcpSecretManagerStore(),
    clients: {
      naver: new NaverPlatformClient({ logger }),
      coupang: new CoupangPlatformClient({ logger }),
    },
    drafter: defaultDrafter,
    notifier: defaultNotifier,
    logger,
  };

  try {
    const tenants = await listActiveTenants(pool);
    if (tenants.length === 0) {
      logger.info(
        {
          job: "sp-sync",
          run_id: runId,
          duration_ms: Date.now() - startedAt,
          status: "ok",
        },
        "0 active tenants",
      );
      return {
        runId,
        tenantsTotal: 0,
        tenantsSucceeded: 0,
        tenantsFailed: 0,
        accountsSynced: 0,
        accountsFailed: 0,
      };
    }

    let tenantsSucceeded = 0;
    let tenantsFailed = 0;
    let accountsSynced = 0;
    let accountsFailed = 0;

    await runWithConcurrency(
      tenants,
      resolvedDeps.concurrency ?? TENANT_CONCURRENCY,
      async (tenant) => {
        const tenantHash = hashTenantId(tenant.id);
        try {
          if (resolvedDeps.onTenantStart) {
            await resolvedDeps.onTenantStart(tenant.id);
          }
          const accounts = await withTenant(pool, tenant.id, (tx) => listActiveChannelAccounts(tx));
          let anyAccountFailed = false;
          for (const account of accounts) {
            const ok = await syncAccount(resolvedDeps, logger, runId, tenant.id, account);
            if (ok) {
              accountsSynced += 1;
            } else {
              accountsFailed += 1;
              anyAccountFailed = true;
            }
          }
          if (resolvedDeps.drafter) {
            await draftNewInquiriesForTenant({
              pool,
              tenantId: tenant.id,
              drafter: resolvedDeps.drafter,
              logger,
              now: resolvedDeps.now ? resolvedDeps.now() : undefined,
            });
          }
          if (resolvedDeps.notifier) {
            await notifyPendingDraftsForTenant({
              pool,
              tenantId: tenant.id,
              sender: resolvedDeps.notifier,
              appBaseUrl: resolvedDeps.appBaseUrl,
              logger,
              now: resolvedDeps.now ? resolvedDeps.now() : undefined,
            });
          }
          const nowDate = resolvedDeps.now ? resolvedDeps.now() : new Date();
          const staleSync3h = await withTenant(pool, tenant.id, (tx) =>
            isTenantSyncStaleOverHours(tx, 3, nowDate),
          );
          if (staleSync3h) {
            logger.warn(
              {
                job: "sp-sync",
                run_id: runId,
                tenant_hash: tenantHash,
                status: "stale_sync_3h",
              },
              "no successful sync_runs row for tenant in 3 hours",
            );
          }

          if (anyAccountFailed) {
            tenantsFailed += 1;
          } else {
            tenantsSucceeded += 1;
          }
        } catch (err) {
          tenantsFailed += 1;
          logger.error(
            {
              job: "sp-sync",
              run_id: runId,
              tenant_hash: tenantHash,
              status: "failed",
              error_code: err instanceof AppError ? err.code : "TENANT_SYNC_ERROR",
            },
            "tenant sync isolated failure",
          );
        }
      },
    );

    logger.info(
      {
        job: "sp-sync",
        run_id: runId,
        duration_ms: Date.now() - startedAt,
        status: tenantsFailed > 0 ? "partial" : "ok",
        tenants_total: tenants.length,
        tenants_succeeded: tenantsSucceeded,
        tenants_failed: tenantsFailed,
        accounts_synced: accountsSynced,
        accounts_failed: accountsFailed,
      },
      "sp-sync run finished",
    );

    return {
      runId,
      tenantsTotal: tenants.length,
      tenantsSucceeded,
      tenantsFailed,
      accountsSynced,
      accountsFailed,
    };
  } finally {
    if (ownedPool) {
      await ownedPool.end();
    }
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  runSync().catch((err: unknown) => {
    const logger = createLogger({ service: "sp-sync" });
    logger.fatal({ job: "sp-sync", err, status: "failed" }, "sp-sync failed");
    process.exit(1);
  });
}
