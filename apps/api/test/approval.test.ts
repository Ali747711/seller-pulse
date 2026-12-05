import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { mintOneTimeToken, type PlatformClient } from "@seller-pulse/core";
import { CoupangPlatformClient } from "@seller-pulse/coupang";
import {
  completeReplySent,
  createApprovalTokenRecord,
  createDbPool,
  runMigrations,
  saveDraftAndAwaitApproval,
  upsertInquiries,
  upsertOrders,
  withTenant,
} from "@seller-pulse/db";
import { NaverPlatformClient } from "@seller-pulse/naver";
import { createLogger } from "@seller-pulse/observability";
import { InMemorySecretStore } from "@seller-pulse/secrets";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { APPROVAL_DEPS } from "../src/approval.service.js";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Approval pages & idempotent marketplace reply sending", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let appPool: Pool;
  let rootAdminUrl: string | undefined;
  let tempDbName: string | undefined;
  let app: NestFastifyApplication;

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const channelNaverA = randomUUID();
  const channelCoupangA = randomUUID();
  const channelNaverB = randomUUID();
  const secretStore = new InMemorySecretStore();

  const currentNow = new Date("2026-12-05T12:00:00Z");
  const naverCalls: Array<{ url: string; method: string }> = [];
  const coupangCalls: Array<{ url: string; method: string }> = [];
  let coupangForceAlreadyAnswered = false;
  let naverAnsweredInquiries = new Set<string>();

  const testLogger = createLogger({
    service: "sp-api-test",
    destination: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });

  beforeAll(async () => {
    let adminUrl = process.env["DATABASE_URL"];
    if (adminUrl) {
      rootAdminUrl = adminUrl;
      tempDbName = `sp_test_api_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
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

    await secretStore.writeSecretJson("projects/p/secrets/sp-ca-nv-a", {
      client_id: "cid-a",
      client_secret: "$2a$10$abcdefghijklmnopqrstuv",
    });
    await secretStore.writeSecretJson("projects/p/secrets/sp-ca-cp-a", {
      access_key: "ak-a",
      secret_key: "sk-a",
    });
    await secretStore.writeSecretJson("projects/p/secrets/sp-ca-nv-b", {
      client_id: "cid-b",
      client_secret: "$2a$10$abcdefghijklmnopqrstuv",
    });

    await withTenant(appPool, tenantA, async (tx) => {
      await tx.query(`INSERT INTO tenants (id, display_name) VALUES ($1, '테스트 스토어 A')`, [
        tenantA,
      ]);
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'naver', 'naver_self', 'nv-a', 'projects/p/secrets/sp-ca-nv-a', 'active')`,
        [channelNaverA, tenantA],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, reply_by, secret_ref, status)
         VALUES ($1, $2, 'coupang', 'coupang_hmac', 'A00010028', 'wing-owner', 'projects/p/secrets/sp-ca-cp-a', 'active')`,
        [channelCoupangA, tenantA],
      );
      await upsertOrders(tx, tenantA, channelNaverA, [
        {
          platformOrderId: "ORD-A-1",
          platformLineId: "LINE-A-1",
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
    });

    await withTenant(appPool, tenantB, async (tx) => {
      await tx.query(`INSERT INTO tenants (id, display_name) VALUES ($1, '테스트 스토어 B')`, [
        tenantB,
      ]);
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'naver', 'naver_self', 'nv-b', 'projects/p/secrets/sp-ca-nv-b', 'active')`,
        [channelNaverB, tenantB],
      );
    });

    const naverClient = new NaverPlatformClient({
      logger: testLogger,
      sleepMs: async () => undefined,
      nowMs: () => currentNow.getTime(),
      fetchFn: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        naverCalls.push({ url, method });

        if (url.endsWith("/v1/oauth2/token")) {
          return makeJsonResponse({
            access_token: "nv-tok",
            expires_in: 3600,
            token_type: "Bearer",
          });
        }
        if (url.includes("/v1/pay-user/inquiries")) {
          const content = [...naverAnsweredInquiries].map((id) => ({
            inquiryNo: id,
            inquiryContent: "답변됨",
            inquiryRegistrationDateTime: "2026-12-05T10:00:00+09:00",
            answered: true,
          }));
          return makeJsonResponse({ totalPages: 1, last: true, content });
        }
        if (url.includes("/v1/pay-merchant/inquiries/") && url.endsWith("/answer")) {
          return new Response(null, { status: 204 });
        }
        if (url.includes("/v1/contents/qnas/") && method === "PUT") {
          return makeJsonResponse({ questionId: 555 });
        }
        return makeJsonResponse({ totalPages: 1, last: true, contents: [] });
      }) as unknown as typeof fetch,
    });

    const coupangClient = new CoupangPlatformClient({
      logger: testLogger,
      sleepMs: async () => undefined,
      nowMs: () => currentNow.getTime(),
      fetchFn: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        coupangCalls.push({ url, method });

        if (url.includes("/onlineInquiries?")) {
          return makeJsonResponse({
            code: 200,
            data: { content: [], pagination: { currentPage: 1, totalPages: 1 } },
          });
        }
        if (url.includes("/replies")) {
          if (coupangForceAlreadyAnswered) {
            return makeJsonResponse({ code: 400, message: "The same answer exists" }, 400);
          }
          return makeJsonResponse({ code: 200, message: "OK" });
        }
        return makeJsonResponse({ code: 200 });
      }) as unknown as typeof fetch,
    });

    const clients: Record<"naver" | "coupang", PlatformClient> = {
      naver: naverClient,
      coupang: coupangClient,
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APPROVAL_DEPS)
      .useValue({
        pool: appPool,
        ownsPool: false,
        secretStore,
        clients,
        logger: testLogger,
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

  async function seedDraftWithToken(params: {
    tenantId: string;
    channelAccountId: string;
    kind: "naver_customer_inquiry" | "naver_product_qna" | "coupang_product_inquiry";
    platformInquiryId: string;
    platformOrderId?: string | null;
    bodyText: string;
    draftText: string;
    riskFlags?: ("refund" | "legal" | "complaint" | "medical" | "unknown_policy")[];
    expiresAt?: Date;
  }) {
    const minted = mintOneTimeToken();
    const { inquiryId, draftId, approvalId } = await withTenant(
      appPool,
      params.tenantId,
      async (tx) => {
        await upsertInquiries(tx, params.tenantId, params.channelAccountId, [
          {
            kind: params.kind,
            platformInquiryId: params.platformInquiryId,
            platformOrderId: params.platformOrderId ?? null,
            productName: "코튼 볼캡",
            bodyText: params.bodyText,
            askedAt: new Date("2026-12-05T03:00:00Z"),
            answeredOnPlatform: false,
            dueAt: null,
          },
        ]);
        const inqRes = await tx.query<{ id: string }>(
          `SELECT id FROM inquiries WHERE channel_account_id = $1 AND kind = $2 AND platform_inquiry_id = $3`,
          [params.channelAccountId, params.kind, params.platformInquiryId],
        );
        const inqRow = inqRes.rows[0];
        if (!inqRow) {
          throw new Error("Expected seeded inquiry row");
        }
        const inqId = inqRow.id;
        await tx.query(`UPDATE inquiries SET state = 'drafting' WHERE id = $1`, [inqId]);
        const dId = await saveDraftAndAwaitApproval(tx, {
          tenantId: params.tenantId,
          inquiryId: inqId,
          model: "gemini-3.8-flash",
          promptVersion: "v1",
          draftText: params.draftText,
          riskFlags: params.riskFlags ?? [],
          tokensIn: 100,
          tokensOut: 50,
        });
        const aId = await createApprovalTokenRecord(tx, {
          tenantId: params.tenantId,
          draftId: dId,
          tokenHash: minted.tokenHash,
          expiresAt: params.expiresAt ?? new Date(currentNow.getTime() + 24 * 60 * 60 * 1000),
        });
        return { inquiryId: inqId, draftId: dId, approvalId: aId };
      },
    );
    return { token: minted.rawToken, inquiryId, draftId, approvalId };
  }

  it("renders approval page under 100KB, isolates tenant tokens, sends once, and blocks second approve", async () => {
    const itemA = await seedDraftWithToken({
      tenantId: tenantA,
      channelAccountId: channelNaverA,
      kind: "naver_customer_inquiry",
      platformInquiryId: "NV-INQ-1",
      platformOrderId: "ORD-A-1",
      bodyText: "배송 언제 오나요?",
      draftText: "안녕하세요, CJ대한통운으로 발송되어 배송 중입니다.",
    });
    const itemB = await seedDraftWithToken({
      tenantId: tenantB,
      channelAccountId: channelNaverB,
      kind: "naver_customer_inquiry",
      platformInquiryId: "NV-INQ-B",
      bodyText: "B 스토어 문의",
      draftText: "B 스토어 답변",
    });

    // Tenant isolation test (SPEC section 4.3): Tenant A token used on Tenant B draft -> HTTP 404.
    const crossTenantRes = await app.inject({
      method: "GET",
      url: `/a/${itemA.token}?draftId=${itemB.draftId}`,
    });
    expect(crossTenantRes.statusCode).toBe(404);

    // Valid GET renders mobile page (< 100 KB) with order context.
    const viewRes = await app.inject({ method: "GET", url: `/a/${itemA.token}` });
    expect(viewRes.statusCode).toBe(200);
    expect(Buffer.byteLength(viewRes.body, "utf8")).toBeLessThan(100 * 1024);
    expect(viewRes.body).toContain("680012345678");
    expect(viewRes.body).toContain("승인 후 전송");

    // First approve sends exactly once to Naver.
    const beforeCount = naverCalls.filter(
      (c) => c.method === "POST" && c.url.includes("/answer"),
    ).length;
    const approve1 = await app.inject({
      method: "POST",
      url: `/a/${itemA.token}/approve`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        replyText: "안녕하세요, CJ대한통운으로 발송되어 배송 중입니다.",
      }).toString(),
    });
    expect(approve1.statusCode).toBe(200);
    expect(approve1.body).toContain("답변을 전송했습니다");

    const afterCount = naverCalls.filter(
      (c) => c.method === "POST" && c.url.includes("/answer"),
    ).length;
    expect(afterCount - beforeCount).toBe(1);

    // Second approve click sends nothing (409).
    const approve2 = await app.inject({
      method: "POST",
      url: `/a/${itemA.token}/approve`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        replyText: "다시 보냅니다.",
      }).toString(),
    });
    expect(approve2.statusCode).toBe(409);
    const afterSecondCount = naverCalls.filter(
      (c) => c.method === "POST" && c.url.includes("/answer"),
    ).length;
    expect(afterSecondCount).toBe(afterCount);

    // Database UNIQUE(inquiry_id) on sent_replies blocks duplicate insert at SQL level too.
    await expect(
      withTenant(appPool, tenantA, (tx) =>
        completeReplySent(tx, {
          tenantId: tenantA,
          inquiryId: itemA.inquiryId,
          approvalId: itemA.approvalId,
          sentText: "중복 시도",
          platformStatus: 200,
        }),
      ),
    ).rejects.toThrow();

    const auditRows = await withTenant(appPool, tenantA, async (tx) => {
      const r = await tx.query<{ action: string }>(
        `SELECT action FROM audit_log WHERE object_id IN ($1, $2) ORDER BY id ASC`,
        [itemA.inquiryId, itemA.draftId],
      );
      return r.rows.map((row) => row.action);
    });
    expect(auditRows).toEqual(["inquiry.view", "draft.approve", "reply.send"]);
  });

  it("blocks unedited approval when risk_flags is non-empty, allows approval after edit", async () => {
    const risky = await seedDraftWithToken({
      tenantId: tenantA,
      channelAccountId: channelNaverA,
      kind: "naver_product_qna",
      platformInquiryId: "555",
      bodyText: "불량이라 환불 요청합니다",
      draftText: "불편을 드려 죄송합니다. 확인 후 안내드리겠습니다.",
      riskFlags: ["refund"],
    });

    const getRes = await app.inject({ method: "GET", url: `/a/${risky.token}` });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body).toContain("환불/교환");
    expect(getRes.body).toContain("수정 후 승인·전송");

    // Unedited submission is rejected with 400 and does NOT consume token.
    const uneditedRes = await app.inject({
      method: "POST",
      url: `/a/${risky.token}/approve`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        replyText: "불편을 드려 죄송합니다. 확인 후 안내드리겠습니다.",
      }).toString(),
    });
    expect(uneditedRes.statusCode).toBe(400);
    expect(uneditedRes.body).toContain("내용을 수정하셔야만 승인 및 전송이 가능합니다");

    // Edited submission succeeds with PUT /v1/contents/qnas/555.
    const editedRes = await app.inject({
      method: "POST",
      url: `/a/${risky.token}/approve`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        replyText: "불편을 드려 죄송합니다. 반품 수거 접수 진행해 드리겠습니다.",
      }).toString(),
    });
    expect(editedRes.statusCode).toBe(200);
    expect(naverCalls.some((c) => c.method === "PUT" && c.url.includes("/contents/qnas/555"))).toBe(
      true,
    );
  });

  it("maps pre-send answered check and Coupang 'The same answer exists' to answered_elsewhere, plus reject/expiry", async () => {
    // 1) Pre-send answered check skips sendReply cleanly.
    naverAnsweredInquiries = new Set(["NV-INQ-ALREADY"]);
    const alreadyNv = await seedDraftWithToken({
      tenantId: tenantA,
      channelAccountId: channelNaverA,
      kind: "naver_customer_inquiry",
      platformInquiryId: "NV-INQ-ALREADY",
      bodyText: "이미 답변된 문의",
      draftText: "답변 초안",
    });

    const postBefore = naverCalls.filter(
      (c) => c.method === "POST" && c.url.includes("/answer"),
    ).length;
    const resNv = await app.inject({
      method: "POST",
      url: `/a/${alreadyNv.token}/approve`,
      headers: { "content-type": "application/json" },
      payload: { replyText: "답변 초안" },
    });
    expect(resNv.statusCode).toBe(200);
    expect(resNv.body).toContain("이미 마켓에서 답변되었습니다");
    expect(naverCalls.filter((c) => c.method === "POST" && c.url.includes("/answer")).length).toBe(
      postBefore,
    );

    // 2) Coupang 400 "The same answer exists" -> answered_elsewhere.
    coupangForceAlreadyAnswered = true;
    const cpItem = await seedDraftWithToken({
      tenantId: tenantA,
      channelAccountId: channelCoupangA,
      kind: "coupang_product_inquiry",
      platformInquiryId: "846",
      bodyText: "재입고 언제인가요?",
      draftText: "내일 재입고 예정입니다.",
    });
    const resCp = await app.inject({
      method: "POST",
      url: `/a/${cpItem.token}/approve`,
      headers: { "content-type": "application/json" },
      payload: { replyText: "내일 재입고 예정입니다." },
    });
    expect(resCp.statusCode).toBe(200);
    expect(resCp.body).toContain("이미 마켓에서 답변되었습니다");
    coupangForceAlreadyAnswered = false;

    const states = await withTenant(appPool, tenantA, async (tx) => {
      const r = await tx.query<{ platform_inquiry_id: string; state: string }>(
        `SELECT platform_inquiry_id, state FROM inquiries WHERE platform_inquiry_id IN ('NV-INQ-ALREADY', '846')`,
      );
      return Object.fromEntries(r.rows.map((row) => [row.platform_inquiry_id, row.state]));
    });
    expect(states).toEqual({
      "NV-INQ-ALREADY": "answered_elsewhere",
      "846": "answered_elsewhere",
    });

    // 3) Reject transitions to rejected without sending.
    const rejItem = await seedDraftWithToken({
      tenantId: tenantA,
      channelAccountId: channelNaverA,
      kind: "naver_customer_inquiry",
      platformInquiryId: "NV-INQ-REJ",
      bodyText: "직접 답변할게요",
      draftText: "초안",
    });
    const rejRes = await app.inject({
      method: "POST",
      url: `/a/${rejItem.token}/reject`,
    });
    expect(rejRes.statusCode).toBe(200);
    expect(rejRes.body).toContain("초안을 반려했습니다");

    // 4) Expired token returns 410 and unknown token returns 404.
    const expItem = await seedDraftWithToken({
      tenantId: tenantA,
      channelAccountId: channelNaverA,
      kind: "naver_customer_inquiry",
      platformInquiryId: "NV-INQ-EXP",
      bodyText: "만료 테스트",
      draftText: "초안",
      expiresAt: new Date(currentNow.getTime() - 1000),
    });
    const expRes = await app.inject({ method: "GET", url: `/a/${expItem.token}` });
    expect(expRes.statusCode).toBe(410);

    const unknownRes = await app.inject({
      method: "GET",
      url: "/a/nonexistent_token_0123456789abcdef012345",
    });
    expect(unknownRes.statusCode).toBe(404);
  });
});
