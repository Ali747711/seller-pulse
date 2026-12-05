import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { UpstreamError } from "@seller-pulse/core";
import {
  createDbPool,
  runMigrations,
  upsertInquiries,
  upsertOrders,
  withTenant,
} from "@seller-pulse/db";
import type { ReplyDrafter } from "@seller-pulse/llm";
import { createLogger } from "@seller-pulse/observability";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { draftNewInquiriesForTenant } from "../src/drafting.js";

describe("draftNewInquiriesForTenant", () => {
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
      tempDbName = `sp_test_draft_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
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
        `INSERT INTO tenants (id, display_name, llm_enabled, llm_daily_usd_cap, store_profile)
         VALUES ($1, 'Draft Store', true, 1.00, '{"tone":"친절한 해요체"}'::jsonb)`,
        [tenantId],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'naver', 'naver_self', 'nv-draft', 'projects/p/secrets/sp-ca-d', 'active')`,
        [channelId, tenantId],
      );
      await upsertOrders(tx, tenantId, channelId, [
        {
          platformOrderId: "2026120500010001",
          platformLineId: "line-1",
          status: "DELIVERING",
          statusGroup: "shipped",
          productName: "코튼 볼캡",
          quantity: 1,
          amountKrw: 29000,
          orderedAt: new Date("2026-12-05T01:00:00Z"),
          statusChangedAt: new Date("2026-12-05T02:00:00Z"),
          trackingCompany: "CJ대한통운",
          trackingNo: "680012345678",
        },
      ]);
      await upsertInquiries(tx, tenantId, channelId, [
        {
          kind: "naver_customer_inquiry",
          platformInquiryId: "inq-ok-1",
          platformOrderId: "2026120500010001",
          productName: "코튼 볼캡",
          bodyText: "배송 언제 오나요?",
          askedAt: new Date("2026-12-05T03:00:00Z"),
          answeredOnPlatform: false,
          dueAt: null,
        },
        {
          kind: "naver_product_qna",
          platformInquiryId: "inq-fail-2",
          platformOrderId: null,
          productName: "코튼 볼캡",
          bodyText: "모자 깊이 알려주세요",
          askedAt: new Date("2026-12-05T04:00:00Z"),
          answeredOnPlatform: false,
          dueAt: null,
        },
      ]);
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

  it("drafts new inquiries, records llm_usage, and marks draft_failed after 3 LLM errors", async () => {
    const logger = createLogger({
      service: "sp-draft-test",
      destination: new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      }),
    });

    const drafter: ReplyDrafter = {
      generateDraft: vi.fn(async (input) => {
        if (input.kind === "naver_product_qna") {
          throw new UpstreamError("Vertex 500", { retryable: true, httpStatus: 500 });
        }
        expect(input.orderContext?.trackingNo).toBe("680012345678");
        return {
          draftText: "안녕하세요, CJ대한통운으로 발송되어 배송 중입니다.",
          riskFlags: [],
          model: "gemini-3.8-flash",
          promptVersion: "v1",
          tokensIn: 1000,
          tokensOut: 300,
          estCostUsd: 0.0021,
        };
      }),
    };

    const summary = await draftNewInquiriesForTenant({
      pool: appPool,
      tenantId,
      drafter,
      logger,
      now: new Date("2026-12-05T05:00:00Z"),
      retrySleepMs: async () => undefined,
    });

    expect(summary).toEqual({ drafted: 1, failed: 1, skippedCap: false });

    const dbState = await withTenant(appPool, tenantId, async (tx) => {
      const inquiries = await tx.query<{ platform_inquiry_id: string; state: string }>(
        "SELECT platform_inquiry_id, state FROM inquiries ORDER BY asked_at ASC",
      );
      const drafts = await tx.query<{ draft_text: string }>("SELECT draft_text FROM drafts");
      const usage = await tx.query<{ calls: number; tokens_in: string; est_cost_usd: string }>(
        "SELECT calls, tokens_in::text, est_cost_usd::text FROM llm_usage",
      );
      return { inquiries: inquiries.rows, drafts: drafts.rows, usage: usage.rows };
    });

    expect(dbState.inquiries).toEqual([
      { platform_inquiry_id: "inq-ok-1", state: "awaiting_approval" },
      { platform_inquiry_id: "inq-fail-2", state: "draft_failed" },
    ]);
    expect(dbState.drafts).toHaveLength(1);
    expect(dbState.usage[0]?.calls).toBe(1);
    expect(Number(dbState.usage[0]?.est_cost_usd)).toBeCloseTo(0.0021, 4);
  });

  it("stops drafting when daily global or tenant USD cap is reached", async () => {
    await withTenant(appPool, tenantId, async (tx) => {
      await upsertInquiries(tx, tenantId, channelId, [
        {
          kind: "naver_product_qna",
          platformInquiryId: "inq-cap-3",
          platformOrderId: null,
          productName: "모자",
          bodyText: "색상 문의합니다.",
          askedAt: new Date("2026-12-05T05:00:00Z"),
          answeredOnPlatform: false,
          dueAt: null,
        },
      ]);
    });

    const drafter: ReplyDrafter = { generateDraft: vi.fn() };
    const summary = await draftNewInquiriesForTenant({
      pool: appPool,
      tenantId,
      drafter,
      logger: createLogger({
        service: "sp-draft-cap-test",
        destination: new Writable({
          write(_chunk, _enc, cb) {
            cb();
          },
        }),
      }),
      now: new Date("2026-12-05T05:00:00Z"),
      globalDailyUsdCap: 0.001, // already exceeded by 0.0021 above
    });

    expect(summary.skippedCap).toBe(true);
    expect(summary.drafted).toBe(0);
    expect(drafter.generateDraft).not.toHaveBeenCalled();
  });
});
