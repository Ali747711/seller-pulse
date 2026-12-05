import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  computeDigestSqlMetrics,
  createDbPool,
  getTenantNotificationTarget,
  insertNotificationLog,
  listActiveTenants,
  markDigestSent,
  upsertPendingDigest,
  withTenant,
} from "@seller-pulse/db";
import { formatKrw, generateSafeDigestSummary, type DigestTextGenerator } from "@seller-pulse/llm";
import type { NotificationSender } from "@seller-pulse/notify";
import { createLogger, hashTenantId, type Logger } from "@seller-pulse/observability";
import type { Pool } from "pg";
import { formatKstDayIso } from "./drafting.js";
import { buildDefaultNotificationSender } from "./notify-pending.js";

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export interface DigestJobDependencies {
  pool: Pool;
  sender?: NotificationSender;
  generator?: DigestTextGenerator | null;
  appBaseUrl?: string;
  logger?: Logger;
  now?: () => Date;
}

export interface DigestJobSummary {
  runId: string;
  digestDateIso: string;
  tenantsTotal: number;
  sent: number;
  skippedAlreadySent: number;
  failed: number;
}

export function getYesterdayKstWindow(now: Date = new Date()): {
  digestDateIso: string;
  todayKstIso: string;
  windowStartUtc: Date;
  windowEndUtc: Date;
} {
  const kstMs = now.getTime() + KST_OFFSET_MS;
  const kstMidnightTodayMs = Math.floor(kstMs / ONE_DAY_MS) * ONE_DAY_MS;
  const kstMidnightYesterdayMs = kstMidnightTodayMs - ONE_DAY_MS;

  const windowStartUtc = new Date(kstMidnightYesterdayMs - KST_OFFSET_MS);
  const windowEndUtc = new Date(kstMidnightTodayMs - KST_OFFSET_MS);
  const digestDateIso = formatKstDayIso(windowStartUtc);
  const todayKstIso = formatKstDayIso(now);

  return { digestDateIso, todayKstIso, windowStartUtc, windowEndUtc };
}

export async function runDigestJob(deps?: DigestJobDependencies): Promise<DigestJobSummary> {
  const logger = deps?.logger ?? createLogger({ service: "sp-digest" });
  const runId = randomUUID();
  const startedAt = Date.now();
  const now = deps?.now ? deps.now() : new Date();
  const { digestDateIso, todayKstIso, windowStartUtc, windowEndUtc } = getYesterdayKstWindow(now);

  if (!deps && !process.env["DATABASE_URL"] && !process.env["DB_HOST"]) {
    logger.info(
      {
        job: "sp-digest",
        run_id: runId,
        duration_ms: Date.now() - startedAt,
        status: "ok",
      },
      "0 active tenants",
    );
    return {
      runId,
      digestDateIso,
      tenantsTotal: 0,
      sent: 0,
      skippedAlreadySent: 0,
      failed: 0,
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
          job: "sp-digest",
          run_id: runId,
          duration_ms: Date.now() - startedAt,
          status: "ok",
        },
        "0 active tenants",
      );
      return {
        runId,
        digestDateIso,
        tenantsTotal: 0,
        sent: 0,
        skippedAlreadySent: 0,
        failed: 0,
      };
    }

    let sent = 0;
    let skippedAlreadySent = 0;
    let failed = 0;

    for (const tenant of tenants) {
      const tenantHash = hashTenantId(tenant.id);
      try {
        const prepared = await withTenant(pool, tenant.id, async (tx) => {
          const target = await getTenantNotificationTarget(tx, tenant.id);
          if (!target) {
            return { kind: "skip" as const };
          }

          const sqlMetrics = await computeDigestSqlMetrics(tx, {
            windowStartUtc,
            windowEndUtc,
            now,
          });
          const metrics = {
            digestDate: digestDateIso,
            ...sqlMetrics,
          };

          const summaryRes = await generateSafeDigestSummary({
            storeName: target.storeName,
            metrics,
            llmEnabled: target.llmEnabled,
            generator: deps?.generator ?? null,
          });

          const claim = await upsertPendingDigest(tx, {
            tenantId: tenant.id,
            digestDateIso,
            todayKstIso,
            metrics,
            summaryText: summaryRes.summaryText,
          });

          if (claim.alreadySent) {
            return { kind: "already_sent" as const };
          }

          return {
            kind: "ready" as const,
            digestId: claim.digestId,
            target,
            metrics,
            summaryText: summaryRes.summaryText,
          };
        });

        if (prepared.kind === "skip") {
          continue;
        }
        if (prepared.kind === "already_sent") {
          skippedAlreadySent += 1;
          continue;
        }

        const sendRes = await sender.send({
          recipient: {
            tenantId: tenant.id,
            email: prepared.target.ownerEmail,
            phoneE164: prepared.target.phoneE164,
            kakaoOptInAt: prepared.target.kakaoOptInAt,
          },
          payload: {
            code: "SP_DIGEST",
            vars: {
              store: prepared.target.storeName,
              date: digestDateIso,
              orders: prepared.metrics.ordersCount,
              revenue: formatKrw(prepared.metrics.revenueKrw),
              unanswered: prepared.metrics.unansweredCount,
              summary: prepared.summaryText,
              url: `${baseUrl}/dashboard`,
            },
          },
        });

        if (sendRes.status === "sent") {
          await withTenant(pool, tenant.id, async (tx) => {
            await markDigestSent(tx, { digestId: prepared.digestId, sentAt: now });
            await insertNotificationLog(tx, {
              tenantId: tenant.id,
              templateCode: "SP_DIGEST",
              provider: sendRes.provider,
              providerMsgId: sendRes.providerMsgId,
              status: "sent",
              createdAt: now,
            });
          });
          sent += 1;
        }
      } catch (err) {
        failed += 1;
        logger.error(
          {
            job: "sp-digest",
            run_id: runId,
            tenant_hash: tenantHash,
            status: "failed",
            error_name: err instanceof Error ? err.name : "UnknownError",
          },
          "tenant digest failed",
        );
      }
    }

    logger.info(
      {
        job: "sp-digest",
        run_id: runId,
        duration_ms: Date.now() - startedAt,
        status: failed > 0 ? "partial" : "ok",
        tenants_total: tenants.length,
        sent,
        skipped_already_sent: skippedAlreadySent,
      },
      "sp-digest completed",
    );

    return {
      runId,
      digestDateIso,
      tenantsTotal: tenants.length,
      sent,
      skippedAlreadySent,
      failed,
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
  runDigestJob().catch((err: unknown) => {
    const logger = createLogger({ service: "sp-digest" });
    logger.fatal({ job: "sp-digest", err, status: "failed" }, "sp-digest failed");
    process.exit(1);
  });
}
