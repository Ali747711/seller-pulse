import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { getKeyExpiryReminderDays } from "@seller-pulse/coupang";
import {
  createDbPool,
  getTenantNotificationTarget,
  hasNotificationSentSince,
  insertNotificationLog,
  listAccountsWithThreeConsecutiveSyncFailures,
  listActiveCoupangAccountsWithExpiry,
  listActiveTenants,
  runTenantRetentionHousekeeping,
  withTenant,
} from "@seller-pulse/db";
import type { NotificationSender } from "@seller-pulse/notify";
import { createLogger, hashTenantId, type Logger } from "@seller-pulse/observability";
import type { Pool } from "pg";
import { buildDefaultNotificationSender } from "./notify-pending.js";

const TWENTY_HOURS_MS = 20 * 60 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export interface HousekeepingDependencies {
  pool: Pool;
  sender?: NotificationSender;
  appBaseUrl?: string;
  logger?: Logger;
  now?: () => Date;
}

export interface HousekeepingSummary {
  runId: string;
  tenantsProcessed: number;
  expiredInquiries: number;
  purgedInquiries: number;
  deletedOrders: number;
  keyExpiryRemindersSent: number;
  syncFailAlertsSent: number;
}

export async function runHousekeepingJob(
  deps?: HousekeepingDependencies,
): Promise<HousekeepingSummary> {
  const logger = deps?.logger ?? createLogger({ service: "sp-housekeeping" });
  const runId = randomUUID();
  const startedAt = Date.now();
  const now = deps?.now ? deps.now() : new Date();

  if (!deps && !process.env["DATABASE_URL"] && !process.env["DB_HOST"]) {
    logger.info(
      {
        job: "sp-housekeeping",
        run_id: runId,
        duration_ms: Date.now() - startedAt,
        status: "ok",
      },
      "0 active tenants",
    );
    return {
      runId,
      tenantsProcessed: 0,
      expiredInquiries: 0,
      purgedInquiries: 0,
      deletedOrders: 0,
      keyExpiryRemindersSent: 0,
      syncFailAlertsSent: 0,
    };
  }

  const ownedPool = deps ? null : createDbPool();
  const pool = deps?.pool ?? (ownedPool as Pool);
  const sender = deps?.sender ?? buildDefaultNotificationSender(logger);
  const baseUrl = (
    deps?.appBaseUrl ??
    process.env["APP_BASE_URL"] ??
    "https://seller-pulse.local"
  ).replace(/\/+$/, "");

  try {
    const tenants = await listActiveTenants(pool);
    if (tenants.length === 0) {
      logger.info(
        {
          job: "sp-housekeeping",
          run_id: runId,
          duration_ms: Date.now() - startedAt,
          status: "ok",
        },
        "0 active tenants",
      );
      return {
        runId,
        tenantsProcessed: 0,
        expiredInquiries: 0,
        purgedInquiries: 0,
        deletedOrders: 0,
        keyExpiryRemindersSent: 0,
        syncFailAlertsSent: 0,
      };
    }

    let expiredInquiries = 0;
    let purgedInquiries = 0;
    let deletedOrders = 0;
    let keyExpiryRemindersSent = 0;
    let syncFailAlertsSent = 0;

    for (const tenant of tenants) {
      const tenantHash = hashTenantId(tenant.id);
      try {
        const tenantData = await withTenant(pool, tenant.id, async (tx) => {
          const retention = await runTenantRetentionHousekeeping(tx, now);
          const target = await getTenantNotificationTarget(tx, tenant.id);
          const coupangAccounts = await listActiveCoupangAccountsWithExpiry(tx);
          const failingAccounts = await listAccountsWithThreeConsecutiveSyncFailures(tx);
          const recentKeyExpirySent = await hasNotificationSentSince(
            tx,
            "SP_KEY_EXPIRY",
            new Date(now.getTime() - TWENTY_HOURS_MS),
          );
          const recentSyncFailSent = await hasNotificationSentSince(
            tx,
            "SP_SYNC_FAIL",
            new Date(now.getTime() - TWENTY_FOUR_HOURS_MS),
          );
          return {
            retention,
            target,
            coupangAccounts,
            failingAccounts,
            recentKeyExpirySent,
            recentSyncFailSent,
          };
        });

        expiredInquiries += tenantData.retention.expiredInquiries;
        purgedInquiries += tenantData.retention.purgedInquiries;
        deletedOrders += tenantData.retention.deletedOrders;

        if (!tenantData.target) continue;

        if (!tenantData.recentKeyExpirySent) {
          for (const acc of tenantData.coupangAccounts) {
            const reminderDays = getKeyExpiryReminderDays(acc.keyExpiresAt, now);
            if (reminderDays !== null) {
              const res = await sender.send({
                recipient: {
                  tenantId: tenant.id,
                  email: tenantData.target.ownerEmail,
                  phoneE164: tenantData.target.phoneE164,
                  kakaoOptInAt: tenantData.target.kakaoOptInAt,
                },
                payload: {
                  code: "SP_KEY_EXPIRY",
                  vars: {
                    store: tenantData.target.storeName,
                    days: reminderDays,
                    url: `${baseUrl}/reconnect`,
                  },
                },
              });
              if (res.status === "sent") {
                await withTenant(pool, tenant.id, (tx) =>
                  insertNotificationLog(tx, {
                    tenantId: tenant.id,
                    templateCode: "SP_KEY_EXPIRY",
                    provider: res.provider,
                    providerMsgId: res.providerMsgId,
                    status: "sent",
                    createdAt: now,
                  }),
                );
                keyExpiryRemindersSent += 1;
              }
              break;
            }
          }
        }

        if (!tenantData.recentSyncFailSent && tenantData.failingAccounts.length > 0) {
          const firstFail = tenantData.failingAccounts[0];
          if (firstFail) {
            const platformLabel =
              firstFail.platform === "naver" ? "네이버 스마트스토어" : "쿠팡 WING";
            const res = await sender.send({
              recipient: {
                tenantId: tenant.id,
                email: tenantData.target.ownerEmail,
                phoneE164: tenantData.target.phoneE164,
                kakaoOptInAt: tenantData.target.kakaoOptInAt,
              },
              payload: {
                code: "SP_SYNC_FAIL",
                vars: {
                  store: tenantData.target.storeName,
                  platform: platformLabel,
                  url: `${baseUrl}/reconnect`,
                },
              },
            });
            if (res.status === "sent") {
              await withTenant(pool, tenant.id, (tx) =>
                insertNotificationLog(tx, {
                  tenantId: tenant.id,
                  templateCode: "SP_SYNC_FAIL",
                  provider: res.provider,
                  providerMsgId: res.providerMsgId,
                  status: "sent",
                  createdAt: now,
                }),
              );
              syncFailAlertsSent += 1;
            }
          }
        }
      } catch (err) {
        logger.error(
          {
            job: "sp-housekeeping",
            run_id: runId,
            tenant_hash: tenantHash,
            status: "failed",
            error_name: err instanceof Error ? err.name : "UnknownError",
          },
          "tenant housekeeping failed",
        );
      }
    }

    logger.info(
      {
        job: "sp-housekeeping",
        run_id: runId,
        duration_ms: Date.now() - startedAt,
        status: "ok",
        tenants_processed: tenants.length,
        expired_inquiries: expiredInquiries,
        purged_inquiries: purgedInquiries,
        deleted_orders: deletedOrders,
      },
      "sp-housekeeping completed",
    );

    return {
      runId,
      tenantsProcessed: tenants.length,
      expiredInquiries,
      purgedInquiries,
      deletedOrders,
      keyExpiryRemindersSent,
      syncFailAlertsSent,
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
  runHousekeepingJob().catch((err: unknown) => {
    const logger = createLogger({ service: "sp-housekeeping" });
    logger.fatal({ job: "sp-housekeeping", err, status: "failed" }, "sp-housekeeping failed");
    process.exit(1);
  });
}
