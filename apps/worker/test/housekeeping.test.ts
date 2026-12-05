import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import {
  createDbPool,
  runMigrations,
  saveDraftAndAwaitApproval,
  upsertInquiries,
  upsertOrders,
  withTenant,
} from "@seller-pulse/db";
import { HybridNotificationSender, type EmailFallbackDispatcher } from "@seller-pulse/notify";
import { createLogger } from "@seller-pulse/observability";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runHousekeepingJob } from "../src/housekeeping.js";

describe("sp-housekeeping retention purge and reminder idempotency", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let appPool: Pool;
  let rootAdminUrl: string | undefined;
  let tempDbName: string | undefined;

  const tenantId = randomUUID();
  const channelId = randomUUID();
  const now = new Date("2026-12-06T00:00:00Z");

  beforeAll(async () => {
    let adminUrl = process.env["DATABASE_URL"];
    if (adminUrl) {
      rootAdminUrl = adminUrl;
      tempDbName = `sp_test_hk_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const rootPool = new Pool({ connectionString: rootAdminUrl });
      await rootPool.query(`CREATE DATABASE ${tempDbName}`);
      await rootPool.end();
      const u = new URL(rootAdminUrl);
      u.pathname = `/${tempDbName}`;
      adminUrl = u.toString();
    } else {
      container = await new PostgreSqlContainer("postgres:16")
        .withDatabase("sellerpulse")
        .withUsername("postgres")
        .withPassword("postgres")
        .start();
      adminUrl = container.getConnectionUri();
    }

    await runMigrations({ connectionString: adminUrl });

    const parsed = new URL(adminUrl);
    appPool = createDbPool({
      host: parsed.hostname,
      port: Number(parsed.port || "5432"),
      database: parsed.pathname.replace(/^\//, ""),
      user: "sp_app",
      password: "postgres",
    });

    const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 60 * 60 * 1000);
    const daysAhead = (d: number) => new Date(now.getTime() + d * 24 * 60 * 60 * 1000);

    await withTenant(appPool, tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO tenants (id, display_name, status) VALUES ($1, '클린 스토어', 'active')`,
        [tenantId],
      );
      await tx.query(
        `INSERT INTO tenant_users (tenant_id, email, role) VALUES ($1, 'owner@hk.kr', 'owner')`,
        [tenantId],
      );
      await tx.query(
        `INSERT INTO channel_accounts (
           id, tenant_id, platform, auth_mode, external_seller_id, reply_by, secret_ref, status, key_expires_at
         ) VALUES ($1, $2, 'coupang', 'coupang_hmac', 'A000999', 'wing', 'projects/p/secrets/sp-ca-hk', 'active', $3)`,
        [channelId, tenantId, daysAhead(7)], // 7-day threshold triggers SP_KEY_EXPIRY
      );

      // 3 consecutive failed sync_runs triggers SP_SYNC_FAIL.
      for (const minsAgo of [180, 120, 60]) {
        await tx.query(
          `INSERT INTO sync_runs (tenant_id, channel_account_id, job, started_at, finished_at, status, error_code)
           VALUES ($1, $2, 'sp-sync', $3, $3, 'failed', 'UPSTREAM_ERROR')`,
          [tenantId, channelId, new Date(now.getTime() - minsAgo * 60 * 1000)],
        );
      }

      // Old order (>180 days) vs fresh order (5 days).
      await upsertOrders(tx, tenantId, channelId, [
        {
          platformOrderId: "ORD-OLD",
          platformLineId: "LINE-OLD",
          status: "FINAL_DELIVERY",
          statusGroup: "delivered",
          productName: "오래된 주문",
          quantity: 1,
          amountKrw: 10000,
          orderedAt: daysAgo(200),
          statusChangedAt: daysAgo(195),
          trackingCompany: null,
          trackingNo: null,
        },
        {
          platformOrderId: "ORD-NEW",
          platformLineId: "LINE-NEW",
          status: "FINAL_DELIVERY",
          statusGroup: "delivered",
          productName: "최근 주문",
          quantity: 1,
          amountKrw: 15000,
          orderedAt: daysAgo(5),
          statusChangedAt: daysAgo(4),
          trackingCompany: null,
          trackingNo: null,
        },
      ]);

      // Finalized inquiry > 90 days ago (should have text nulled) + stale awaiting_approval > 7 days ago (should expire).
      await upsertInquiries(tx, tenantId, channelId, [
        {
          kind: "coupang_product_inquiry",
          platformInquiryId: "INQ-91D",
          platformOrderId: null,
          productName: "상품1",
          bodyText: "91일 전 완료 문의 본문",
          askedAt: daysAgo(92),
          answeredOnPlatform: true,
          dueAt: null,
        },
        {
          kind: "coupang_product_inquiry",
          platformInquiryId: "INQ-8D-WAIT",
          platformOrderId: null,
          productName: "상품2",
          bodyText: "8일 전 대기 문의",
          askedAt: daysAgo(8),
          answeredOnPlatform: false,
          dueAt: null,
        },
      ]);

      const inqRows = await tx.query<{ id: string; platform_inquiry_id: string }>(
        `SELECT id, platform_inquiry_id FROM inquiries ORDER BY asked_at ASC`,
      );
      const oldInqId = inqRows.rows[0]?.id;
      const waitInqId = inqRows.rows[1]?.id;
      if (!oldInqId || !waitInqId) throw new Error("Expected seeded inquiries");

      await tx.query(`UPDATE inquiries SET state = 'drafting' WHERE id = $1`, [oldInqId]);
      await saveDraftAndAwaitApproval(tx, {
        tenantId,
        inquiryId: oldInqId,
        model: "gemini-3.8-flash",
        promptVersion: "v1",
        draftText: "91일 전 초안",
        riskFlags: [],
        tokensIn: 10,
        tokensOut: 10,
      });
      await tx.query(`UPDATE inquiries SET state = 'sent', updated_at = $2 WHERE id = $1`, [
        oldInqId,
        daysAgo(91),
      ]);

      await tx.query(
        `UPDATE inquiries SET state = 'awaiting_approval', updated_at = $2 WHERE id = $1`,
        [waitInqId, daysAgo(8)],
      );
    });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    if (rootAdminUrl && tempDbName) {
      const rootPool = new Pool({ connectionString: rootAdminUrl });
      await rootPool.query(`DROP DATABASE IF EXISTS ${tempDbName} WITH (FORCE)`);
      await rootPool.end();
    }
    await container?.stop();
  });

  it("purges 90d text, expires 7d inquiries, deletes 180d orders, alerts key expiry & sync fail idempotently", async () => {
    const logger = createLogger({
      service: "sp-hk-test",
      destination: new Writable({
        write(_c, _e, cb) {
          cb();
        },
      }),
    });

    const sentCodes: string[] = [];
    const emailDispatcher: EmailFallbackDispatcher = {
      sendEmail: async (p) => {
        sentCodes.push(p.templateCode);
        return { messageId: `hk-${sentCodes.length}` };
      },
    };
    const sender = new HybridNotificationSender({ emailDispatcher, logger });

    const r1 = await runHousekeepingJob({
      pool: appPool,
      sender,
      logger,
      appBaseUrl: "https://sp.example.com",
      now: () => now,
    });

    expect(r1.expiredInquiries).toBe(1);
    expect(r1.purgedInquiries).toBe(1);
    expect(r1.deletedOrders).toBe(1);
    expect(r1.keyExpiryRemindersSent).toBe(1);
    expect(r1.syncFailAlertsSent).toBe(1);
    expect(sentCodes).toEqual(["SP_KEY_EXPIRY", "SP_SYNC_FAIL"]);

    // Second run on the same day is completely idempotent and sends nothing.
    const r2 = await runHousekeepingJob({
      pool: appPool,
      sender,
      logger,
      appBaseUrl: "https://sp.example.com",
      now: () => new Date(now.getTime() + 60 * 60 * 1000),
    });

    expect(r2.expiredInquiries).toBe(0);
    expect(r2.purgedInquiries).toBe(0);
    expect(r2.deletedOrders).toBe(0);
    expect(r2.keyExpiryRemindersSent).toBe(0);
    expect(r2.syncFailAlertsSent).toBe(0);
    expect(sentCodes).toHaveLength(2);

    const state = await withTenant(appPool, tenantId, async (tx) => {
      const ord = await tx.query<{ platform_order_id: string }>(
        "SELECT platform_order_id FROM orders",
      );
      const inq = await tx.query<{
        platform_inquiry_id: string;
        state: string;
        body_text: string | null;
      }>("SELECT platform_inquiry_id, state, body_text FROM inquiries ORDER BY asked_at ASC");
      const dr = await tx.query<{ draft_text: string | null }>("SELECT draft_text FROM drafts");
      return { ord: ord.rows, inq: inq.rows, dr: dr.rows };
    });

    expect(state.ord).toEqual([{ platform_order_id: "ORD-NEW" }]);
    expect(state.inq).toEqual([
      { platform_inquiry_id: "INQ-91D", state: "sent", body_text: null },
      { platform_inquiry_id: "INQ-8D-WAIT", state: "expired", body_text: "8일 전 대기 문의" },
    ]);
    expect(state.dr).toEqual([{ draft_text: null }]);
  });
});
