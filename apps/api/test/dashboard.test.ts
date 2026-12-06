import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { IpNotAllowedError, type PlatformClient } from "@seller-pulse/core";
import {
  completeReplySent,
  createApprovalTokenRecord,
  createDbPool,
  markInquiryDraftFailed,
  markReplySendFailed,
  runMigrations,
  saveDraftAndAwaitApproval,
  upsertInquiries,
  upsertOrders,
  withTenant,
} from "@seller-pulse/db";
import type { ReplyDrafter } from "@seller-pulse/llm";
import { createLogger } from "@seller-pulse/observability";
import { InMemorySecretStore } from "@seller-pulse/secrets";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { APPROVAL_DEPS, type MagicLinkDispatcher } from "../src/approval.service.js";
import { SESSION_COOKIE_NAME } from "../src/session.js";

describe("Seller magic-link login, session cookie, /dashboard, and /reconnect", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let appPool: Pool;
  let rootAdminUrl: string | undefined;
  let tempDbName: string | undefined;
  let app: NestFastifyApplication;

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const channelA = randomUUID();
  const channelB = randomUUID();
  const secretStore = new InMemorySecretStore();
  const currentNow = new Date("2026-12-06T03:00:00Z");

  const sentEmails: Array<{ toEmail: string; textBody: string }> = [];
  const sentReplies: Array<{ kind: string; platformInquiryId: string; replyText: string }> = [];
  let validateBehavior: "ok" | "ip_not_allowed" = "ok";

  const mockPlatformClient: PlatformClient = {
    validateCredentials: vi.fn(async () => {
      if (validateBehavior === "ip_not_allowed") {
        throw new IpNotAllowedError("GW.IP_NOT_ALLOWED", {
          httpStatus: 403,
          platformCode: "GW.IP_NOT_ALLOWED",
        });
      }
    }),
    listChangedOrders: async () => ({ orders: [], nextCursor: currentNow }),
    listUnansweredInquiries: async () => ({ inquiries: [], nextCursor: currentNow }),
    isInquiryAnswered: async () => false,
    sendReply: vi.fn(async (_creds, params) => {
      sentReplies.push({
        kind: params.kind,
        platformInquiryId: params.platformInquiryId,
        replyText: params.replyText,
      });
      return { platformStatus: 200 };
    }),
  };

  const mockDrafter: ReplyDrafter = {
    generateDraft: vi.fn(async () => ({
      draftText: "재시도로 생성된 친절한 답변입니다.",
      riskFlags: [],
      model: "gemini-3.8-flash",
      promptVersion: "v1",
      tokensIn: 120,
      tokensOut: 40,
      estCostUsd: 0.0003,
    })),
  };

  const dispatcher: MagicLinkDispatcher = {
    sendEmail: async (p) => {
      sentEmails.push({ toEmail: p.toEmail, textBody: p.textBody });
      return { messageId: `em-${sentEmails.length}` };
    },
  };

  let inqAwaitId = "";
  let inqDraftFailId = "";
  let inqSendFailId = "";

  beforeAll(async () => {
    process.env["SESSION_SECRET"] = "test-session-secret-0123456789abcdef";
    process.env["EGRESS_IP"] = "34.64.248.250";

    let adminUrl = process.env["DATABASE_URL"];
    if (adminUrl) {
      rootAdminUrl = adminUrl;
      tempDbName = `sp_test_dash_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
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

    await secretStore.writeSecretJson("projects/p/secrets/sp-ca-dash-a", {
      client_id: "cid-a",
      client_secret: "$2a$10$abcdefghijklmnopqrstuv",
    });

    await withTenant(appPool, tenantA, async (tx) => {
      await tx.query(
        `INSERT INTO tenants (id, display_name, status, llm_enabled) VALUES ($1, '에이스토어', 'active', true)`,
        [tenantA],
      );
      await tx.query(
        `INSERT INTO tenant_users (tenant_id, email, role) VALUES ($1, 'owner-a@shop.kr', 'owner')`,
        [tenantA],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'naver', 'naver_self', 'nv-a', 'projects/p/secrets/sp-ca-dash-a', 'auth_failed')`,
        [channelA, tenantA],
      );
      await tx.query(
        `INSERT INTO digests (tenant_id, digest_date, metrics, summary_text, sent_at)
         VALUES ($1, '2026-12-05', '{"ordersCount":3}'::jsonb, '어제 주문 3건이 접수되었습니다.', now())`,
        [tenantA],
      );
      await upsertOrders(tx, tenantA, channelA, [
        {
          platformOrderId: "ORD-A-99",
          platformLineId: "LINE-A-99",
          status: "PAYED",
          statusGroup: "paid",
          productName: "세라믹 머그컵",
          quantity: 1,
          amountKrw: 18000,
          orderedAt: new Date("2026-12-05T09:00:00Z"),
          statusChangedAt: new Date("2026-12-05T09:00:00Z"),
          trackingCompany: null,
          trackingNo: null,
        },
      ]);
      await upsertInquiries(tx, tenantA, channelA, [
        {
          kind: "naver_customer_inquiry",
          platformInquiryId: "A-WAIT",
          platformOrderId: "ORD-A-99",
          productName: "세라믹 머그컵",
          bodyText: "선물 포장 되나요?",
          askedAt: new Date("2026-12-05T10:00:00Z"),
          answeredOnPlatform: false,
          dueAt: null,
        },
        {
          kind: "naver_product_qna",
          platformInquiryId: "A-DFAIL",
          platformOrderId: null,
          productName: "세라믹 머그컵",
          bodyText: "전자레인지 사용 가능한가요?",
          askedAt: new Date("2026-12-05T11:00:00Z"),
          answeredOnPlatform: false,
          dueAt: null,
        },
        {
          kind: "naver_customer_inquiry",
          platformInquiryId: "A-SFAIL",
          platformOrderId: null,
          productName: "세라믹 머그컵",
          bodyText: "오늘 발송되나요?",
          askedAt: new Date("2026-12-05T12:00:00Z"),
          answeredOnPlatform: false,
          dueAt: null,
        },
      ]);

      const rows = await tx.query<{ id: string; platform_inquiry_id: string }>(
        `SELECT id, platform_inquiry_id FROM inquiries`,
      );
      const byPid = new Map(rows.rows.map((r) => [r.platform_inquiry_id, r.id]));
      inqAwaitId = byPid.get("A-WAIT") ?? "";
      inqDraftFailId = byPid.get("A-DFAIL") ?? "";
      inqSendFailId = byPid.get("A-SFAIL") ?? "";

      await tx.query(`UPDATE inquiries SET state = 'drafting' WHERE id = $1`, [inqAwaitId]);
      await saveDraftAndAwaitApproval(tx, {
        tenantId: tenantA,
        inquiryId: inqAwaitId,
        model: "gemini-3.8-flash",
        promptVersion: "v1",
        draftText: "기본 포장 박스로 출고됩니다.",
        riskFlags: [],
        tokensIn: 50,
        tokensOut: 20,
      });

      await markInquiryDraftFailed(tx, inqDraftFailId);

      await tx.query(`UPDATE inquiries SET state = 'drafting' WHERE id = $1`, [inqSendFailId]);
      const sendFailDraftId = await saveDraftAndAwaitApproval(tx, {
        tenantId: tenantA,
        inquiryId: inqSendFailId,
        model: "gemini-3.8-flash",
        promptVersion: "v1",
        draftText: "오후 3시 이전 주문은 당일 출고됩니다.",
        riskFlags: [],
        tokensIn: 50,
        tokensOut: 20,
      });
      const approvalId = await createApprovalTokenRecord(tx, {
        tenantId: tenantA,
        draftId: sendFailDraftId,
        tokenHash: Buffer.from("0123456789abcdef0123456789abcdef", "utf8"),
        expiresAt: new Date(currentNow.getTime() + 86400000),
      });
      await tx.query(
        `UPDATE approvals SET decision = 'approved', final_text = '오후 3시 이전 주문은 당일 출고됩니다.', decided_at = now() WHERE id = $1`,
        [approvalId],
      );
      await markReplySendFailed(tx, { tenantId: tenantA, inquiryId: inqSendFailId });
    });

    await withTenant(appPool, tenantB, async (tx) => {
      await tx.query(
        `INSERT INTO tenants (id, display_name, status) VALUES ($1, '비스토어-비밀', 'active')`,
        [tenantB],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'naver', 'naver_self', 'nv-b', 'projects/p/secrets/sp-ca-dash-b', 'active')`,
        [channelB, tenantB],
      );
      await upsertInquiries(tx, tenantB, channelB, [
        {
          kind: "naver_customer_inquiry",
          platformInquiryId: "B-SECRET",
          platformOrderId: null,
          productName: "B사 시크릿 상품",
          bodyText: "B사 전용 비공개 문의",
          askedAt: new Date("2026-12-05T12:00:00Z"),
          answeredOnPlatform: false,
          dueAt: null,
        },
      ]);
    });

    const logger = createLogger({
      service: "sp-dash-test",
      destination: new Writable({
        write(_c, _e, cb) {
          cb();
        },
      }),
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APPROVAL_DEPS)
      .useValue({
        pool: appPool,
        ownsPool: false,
        secretStore,
        clients: { naver: mockPlatformClient, coupang: mockPlatformClient },
        emailDispatcher: dispatcher,
        drafter: mockDrafter,
        logger,
        now: () => currentNow,
      })
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ logger: false }),
      { logger: false },
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    if (rootAdminUrl && tempDbName) {
      const rootPool = new Pool({ connectionString: rootAdminUrl });
      await rootPool.query(`DROP DATABASE IF EXISTS ${tempDbName} WITH (FORCE)`);
      await rootPool.end();
    }
    await container?.stop();
  });

  it("logs in via single-use magic link, isolates dashboard by tenant, retries draft/send, and reconnects API", async () => {
    // 1) Unauthenticated GET /dashboard redirects to /login.
    const unauthDash = await app.inject({ method: "GET", url: "/dashboard" });
    expect(unauthDash.statusCode).toBe(302);
    expect(unauthDash.headers["location"]).toBe("/login?next=/dashboard");

    // 2) Unknown email and known email return identical 200 notice; known email sends magic link.
    const unknownLogin = await app.inject({
      method: "POST",
      url: "/login",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ email: "nobody@nowhere.kr" }).toString(),
    });
    expect(unknownLogin.statusCode).toBe(200);
    expect(sentEmails).toHaveLength(0);

    const okLogin = await app.inject({
      method: "POST",
      url: "/login",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ email: "owner-a@shop.kr", next: "//evil.com" }).toString(),
    });
    expect(okLogin.statusCode).toBe(200);
    expect(sentEmails).toHaveLength(1);

    const match = sentEmails[0]?.textBody.match(/\/auth\/verify\?[^\s]+/);
    if (!match) throw new Error("Expected verify URL in email body");
    const verifyRes = await app.inject({ method: "GET", url: match[0] });
    expect(verifyRes.statusCode).toBe(302);
    // Open-redirect guard sanitizes //evil.com to /dashboard.
    expect(verifyRes.headers["location"]).toBe("/dashboard");

    const setCookie = String(verifyRes.headers["set-cookie"] ?? "");
    const cookieMatch = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=[^;]+`));
    if (!cookieMatch) throw new Error("Expected signed session cookie");
    const sessionCookie = cookieMatch[0];

    // Second verify on same single-use token fails cleanly.
    const replayVerify = await app.inject({ method: "GET", url: match[0] });
    expect(replayVerify.statusCode).toBe(409);

    // 3) Dashboard shows Tenant A data only, never Tenant B.
    const dashRes = await app.inject({
      method: "GET",
      url: "/dashboard",
      headers: { cookie: sessionCookie },
    });
    expect(dashRes.statusCode).toBe(200);
    expect(dashRes.body).toContain("에이스토어");
    expect(dashRes.body).toContain("어제 주문 3건이 접수되었습니다.");
    expect(dashRes.body).toContain("세라믹 머그컵");
    expect(dashRes.body).not.toContain("비스토어-비밀");
    expect(dashRes.body).not.toContain("B사 전용 비공개 문의");

    // 4) Opening awaiting inquiry mints fresh /a/:token link and redirects cleanly.
    const openRes = await app.inject({
      method: "POST",
      url: `/dashboard/inquiries/${inqAwaitId}/open`,
      headers: { cookie: sessionCookie },
    });
    expect(openRes.statusCode).toBe(302);
    const approvalPath = String(openRes.headers["location"] ?? "");
    expect(approvalPath.startsWith("/a/")).toBe(true);
    const approvalGet = await app.inject({ method: "GET", url: approvalPath });
    expect(approvalGet.statusCode).toBe(200);
    expect(approvalGet.body).toContain("기본 포장 박스로 출고됩니다.");

    // 5) Retry draft_failed moves to awaiting_approval with new draft.
    const retryDraftRes = await app.inject({
      method: "POST",
      url: `/dashboard/inquiries/${inqDraftFailId}/retry-draft`,
      headers: { cookie: sessionCookie },
    });
    expect(retryDraftRes.statusCode).toBe(200);
    expect(retryDraftRes.body).toContain("AI 초안을 다시 생성했습니다");

    // 6) Retry send_failed dispatches approved text and transitions to sent.
    const retrySendRes = await app.inject({
      method: "POST",
      url: `/dashboard/inquiries/${inqSendFailId}/retry-send`,
      headers: { cookie: sessionCookie },
    });
    expect(retrySendRes.statusCode).toBe(200);
    expect(sentReplies).toHaveLength(1);
    expect(sentReplies[0]?.platformInquiryId).toBe("A-SFAIL");

    // Verify duplicate DB insert is still blocked.
    await expect(
      withTenant(appPool, tenantA, (tx) =>
        completeReplySent(tx, {
          tenantId: tenantA,
          inquiryId: inqSendFailId,
          approvalId: randomUUID(),
          sentText: "dup",
          platformStatus: 200,
        }),
      ),
    ).rejects.toThrow();

    // 7) /reconnect validates before storing secret and activates Coupang/Naver cleanly.
    validateBehavior = "ip_not_allowed";
    const reconnectFail = await app.inject({
      method: "POST",
      url: "/reconnect",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        platform: "naver",
        clientId: "nv-a",
        clientSecret: "$2a$10$newsecret",
      }).toString(),
    });
    expect(reconnectFail.statusCode).toBe(400);
    expect(reconnectFail.body).toContain("34.64.248.250");

    validateBehavior = "ok";
    const reconnectOk = await app.inject({
      method: "POST",
      url: "/reconnect",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        platform: "naver",
        clientId: "nv-a",
        clientSecret: "$2a$10$newsecret",
      }).toString(),
    });
    expect(reconnectOk.statusCode).toBe(200);

    const statusAfter = await withTenant(appPool, tenantA, async (tx) => {
      const r = await tx.query<{ status: string }>(
        `SELECT status FROM channel_accounts WHERE id = $1`,
        [channelA],
      );
      return r.rows[0]?.status;
    });
    expect(statusAfter).toBe("active");
  });
});
