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
import { runDigestJob } from "../src/digest.js";
import { notifyPendingDraftsForTenant } from "../src/notify-pending.js";

describe("SP_PENDING throttling & sp-digest idempotency", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let appPool: Pool;
  let rootAdminUrl: string | undefined;
  let tempDbName: string | undefined;

  const tenantId = randomUUID();
  const channelId = randomUUID();

  beforeAll(async () => {
    let adminUrl = process.env["DATABASE_URL"];
    if (adminUrl) {
      rootAdminUrl = adminUrl;
      tempDbName = `sp_test_digest_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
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

    await withTenant(appPool, tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO tenants (id, display_name, status, llm_enabled)
         VALUES ($1, '데일리샵', 'active', true)`,
        [tenantId],
      );
      await tx.query(
        `INSERT INTO tenant_users (tenant_id, email, role)
         VALUES ($1, 'owner@daily.kr', 'owner')`,
        [tenantId],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'naver', 'naver_self', 'nv-daily', 'projects/p/secrets/sp-ca-daily', 'active')`,
        [channelId, tenantId],
      );
      // Yesterday in KST (2026-12-05 KST = 2026-12-04T15:00Z .. 2026-12-05T15:00Z).
      await upsertOrders(tx, tenantId, channelId, [
        {
          platformOrderId: "O-1",
          platformLineId: "L-1",
          status: "DELIVERING",
          statusGroup: "shipped",
          productName: "모자",
          quantity: 1,
          amountKrw: 29000,
          orderedAt: new Date("2026-12-05T02:00:00Z"),
          statusChangedAt: new Date("2026-12-05T03:00:00Z"),
          trackingCompany: null,
          trackingNo: null,
        },
        {
          platformOrderId: "O-2",
          platformLineId: "L-2",
          status: "CANCELED",
          statusGroup: "cancel",
          productName: "양말",
          quantity: 1,
          amountKrw: 5000,
          orderedAt: new Date("2026-12-05T04:00:00Z"),
          statusChangedAt: new Date("2026-12-05T05:00:00Z"),
          trackingCompany: null,
          trackingNo: null,
        },
      ]);
      await upsertInquiries(tx, tenantId, channelId, [
        {
          kind: "naver_customer_inquiry",
          platformInquiryId: "IQ-1",
          platformOrderId: "O-1",
          productName: "모자",
          bodyText: "배송 언제 오나요?",
          askedAt: new Date("2026-12-05T18:30:00Z"), // 2026-12-06 03:30 KST (5h before 08:30 KST)
          answeredOnPlatform: false,
          dueAt: null,
        },
      ]);
      const inq = await tx.query<{ id: string }>(
        `SELECT id FROM inquiries WHERE platform_inquiry_id = 'IQ-1'`,
      );
      const inqRow = inq.rows[0];
      if (!inqRow) {
        throw new Error("Expected seeded inquiry row");
      }
      const inqId = inqRow.id;
      await tx.query(`UPDATE inquiries SET state = 'drafting' WHERE id = $1`, [inqId]);
      await saveDraftAndAwaitApproval(tx, {
        tenantId,
        inquiryId: inqId,
        model: "gemini-3.8-flash",
        promptVersion: "v1",
        draftText: "오늘 발송 예정입니다.",
        riskFlags: [],
        tokensIn: 50,
        tokensOut: 20,
      });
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

  it("throttles SP_PENDING to once per hour and sends SP_DIGEST idempotently per digest_date", async () => {
    const logger = createLogger({
      service: "sp-digest-test",
      destination: new Writable({
        write(_c, _e, cb) {
          cb();
        },
      }),
    });

    const sentMessages: Array<{ templateCode: string; subject: string; textBody: string }> = [];
    const emailDispatcher: EmailFallbackDispatcher = {
      sendEmail: async (p) => {
        sentMessages.push({
          templateCode: p.templateCode,
          subject: p.subject,
          textBody: p.textBody,
        });
        return { messageId: `msg-${sentMessages.length}` };
      },
    };
    const sender = new HybridNotificationSender({ emailDispatcher, logger });

    const t0 = new Date("2026-12-05T23:30:00Z"); // 2026-12-06 08:30 KST

    // 1) SP_PENDING sends once with a fresh approval link, and second run 20m later is throttled.
    const p1 = await notifyPendingDraftsForTenant({
      pool: appPool,
      tenantId,
      sender,
      logger,
      appBaseUrl: "https://sp.example.com",
      now: t0,
    });
    expect(p1).toEqual({ sent: true, pendingCount: 1 });
    expect(sentMessages[0]?.templateCode).toBe("SP_PENDING");
    expect(sentMessages[0]?.textBody).toContain("https://sp.example.com/a/");

    const p2 = await notifyPendingDraftsForTenant({
      pool: appPool,
      tenantId,
      sender,
      logger,
      appBaseUrl: "https://sp.example.com",
      now: new Date(t0.getTime() + 20 * 60 * 1000),
    });
    expect(p2).toEqual({ sent: false, pendingCount: 1 });

    // 2) sp-digest run 1 computes SQL metrics accurately, rejects hallucinated LLM numbers, falls back cleanly.
    const d1 = await runDigestJob({
      pool: appPool,
      sender,
      logger,
      appBaseUrl: "https://sp.example.com",
      now: () => t0,
      generator: {
        generateDigestText: async () => ({
          summaryText: "어제 주문이 999건 발생했습니다.",
          model: "gemini-3.8-flash",
          tokensIn: 40,
          tokensOut: 20,
          estCostUsd: 0.0001,
        }),
      },
    });
    expect(d1.digestDateIso).toBe("2026-12-05");
    expect(d1.sent).toBe(1);

    const digestMessage = sentMessages.find((m) => m.templateCode === "SP_DIGEST");
    expect(digestMessage?.textBody).toContain("29,000원");
    expect(digestMessage?.textBody).toContain("주문 건수: 1건");
    expect(digestMessage?.textBody).toContain("미답변 문의: 1건");

    // 3) sp-digest rerun for same date sends zero second message and preserves DB state.
    const d2 = await runDigestJob({
      pool: appPool,
      sender,
      logger,
      appBaseUrl: "https://sp.example.com",
      now: () => new Date(t0.getTime() + 5 * 60 * 1000),
    });
    expect(d2.sent).toBe(0);
    expect(d2.skippedAlreadySent).toBe(1);
    expect(sentMessages.filter((m) => m.templateCode === "SP_DIGEST")).toHaveLength(1);
  });
});
