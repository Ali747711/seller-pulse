import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import {
  AuthError,
  IpNotAllowedError,
  mintOneTimeToken,
  type PlatformClient,
} from "@seller-pulse/core";
import { createDbPool, createOnboardingToken, runMigrations, withTenant } from "@seller-pulse/db";
import { createLogger } from "@seller-pulse/observability";
import { InMemorySecretStore } from "@seller-pulse/secrets";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { APPROVAL_DEPS } from "../src/approval.service.js";

describe("Seller onboarding UI, consents, and marketplace credential validation", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let appPool: Pool;
  let rootAdminUrl: string | undefined;
  let tempDbName: string | undefined;
  let app: NestFastifyApplication;

  const tenantId = randomUUID();
  const userId = randomUUID();
  const secretStore = new InMemorySecretStore();
  const currentNow = new Date("2026-12-06T00:00:00Z");

  let naverValidationBehavior: "ok" | "ip_not_allowed" | "auth_failed" = "ok";

  const mockNaverClient: PlatformClient = {
    validateCredentials: vi.fn(async () => {
      if (naverValidationBehavior === "ip_not_allowed") {
        throw new IpNotAllowedError("GW.IP_NOT_ALLOWED", {
          httpStatus: 403,
          platformCode: "GW.IP_NOT_ALLOWED",
        });
      }
      if (naverValidationBehavior === "auth_failed") {
        throw new AuthError("Invalid client", { httpStatus: 401 });
      }
    }),
    listChangedOrders: async () => ({ orders: [], nextCursor: currentNow }),
    listUnansweredInquiries: async () => ({ inquiries: [], nextCursor: currentNow }),
    isInquiryAnswered: async () => false,
    sendReply: async () => ({ platformStatus: 200 }),
  };

  const mockCoupangClient: PlatformClient = {
    validateCredentials: vi.fn(async () => undefined),
    listChangedOrders: async () => ({ orders: [], nextCursor: currentNow }),
    listUnansweredInquiries: async () => ({ inquiries: [], nextCursor: currentNow }),
    isInquiryAnswered: async () => false,
    sendReply: async () => ({ platformStatus: 200 }),
  };

  let token = "";

  beforeAll(async () => {
    process.env["EGRESS_IP"] = "34.64.248.250";
    let adminUrl = process.env["DATABASE_URL"];
    if (adminUrl) {
      rootAdminUrl = adminUrl;
      tempDbName = `sp_test_onboard_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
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

    const minted = mintOneTimeToken();
    token = minted.rawToken;

    await withTenant(appPool, tenantId, async (tx) => {
      await tx.query(`INSERT INTO tenants (id, display_name) VALUES ($1, '온보딩 스토어')`, [
        tenantId,
      ]);
      await tx.query(
        `INSERT INTO tenant_users (id, tenant_id, email, role) VALUES ($1, $2, 'seller@shop.kr', 'owner')`,
        [userId, tenantId],
      );
      await createOnboardingToken(tx, {
        tenantId,
        userId,
        tokenHash: minted.tokenHash,
        expiresAt: new Date(currentNow.getTime() + 24 * 60 * 60 * 1000),
      });
    });

    const logger = createLogger({
      service: "sp-onboard-test",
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
        clients: { naver: mockNaverClient, coupang: mockCoupangClient },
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

  it("requires all 4 consents, rejects invalid credentials without storing secrets, and stores validated connections", async () => {
    const getRes = await app.inject({ method: "GET", url: `/onboard/${token}` });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body).toContain("34.64.248.250");

    // Partial consents return 400.
    const partialRes = await app.inject({
      method: "POST",
      url: `/onboard/${token}/consents`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ terms: "1", dpa: "1" }).toString(),
    });
    expect(partialRes.statusCode).toBe(400);

    // All 4 consents persist 4 rows + enable llm_enabled.
    const okConsentRes = await app.inject({
      method: "POST",
      url: `/onboard/${token}/consents`,
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "vitest" },
      payload: new URLSearchParams({
        terms: "1",
        dpa: "1",
        overseas_processing: "1",
        kakao_notice: "1",
      }).toString(),
    });
    expect(okConsentRes.statusCode).toBe(200);

    // Naver IP_NOT_ALLOWED returns 400 with egress IP instructions and saves zero secrets.
    naverValidationBehavior = "ip_not_allowed";
    const ipErrRes = await app.inject({
      method: "POST",
      url: `/onboard/${token}/connect`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        platform: "naver",
        clientId: "cid-bad",
        clientSecret: "$2a$10$abcdefghijklmnopqrstuv",
      }).toString(),
    });
    expect(ipErrRes.statusCode).toBe(400);
    expect(ipErrRes.body).toContain("34.64.248.250");

    const accountsAfterFail = await withTenant(appPool, tenantId, async (tx) => {
      const r = await tx.query("SELECT id FROM channel_accounts");
      return r.rows;
    });
    expect(accountsAfterFail).toHaveLength(0);

    // Valid Naver & Coupang connections persist active channel_accounts + 180d key expiry.
    naverValidationBehavior = "ok";
    const nvOkRes = await app.inject({
      method: "POST",
      url: `/onboard/${token}/connect`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        platform: "naver",
        clientId: "cid-good",
        clientSecret: "$2a$10$abcdefghijklmnopqrstuv",
      }).toString(),
    });
    expect(nvOkRes.statusCode).toBe(200);

    const cpOkRes = await app.inject({
      method: "POST",
      url: `/onboard/${token}/connect`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        platform: "coupang",
        vendorId: "A00010028",
        accessKey: "ak",
        secretKey: "sk",
        replyBy: "wing-id",
      }).toString(),
    });
    expect(cpOkRes.statusCode).toBe(200);

    // Owner phone and AlimTalk opt-in saved.
    const notifyRes = await app.inject({
      method: "POST",
      url: `/onboard/${token}/notify`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        phone: "010-1234-5678",
        kakaoOptIn: "1",
      }).toString(),
    });
    expect(notifyRes.statusCode).toBe(200);

    const dbState = await withTenant(appPool, tenantId, async (tx) => {
      const t = await tx.query<{ llm_enabled: boolean; dpa_signed_at: Date | null }>(
        "SELECT llm_enabled, dpa_signed_at FROM tenants WHERE id = $1",
        [tenantId],
      );
      const consents = await tx.query<{ doc_type: string }>(
        "SELECT doc_type FROM consents ORDER BY doc_type ASC",
      );
      const accounts = await tx.query<{
        platform: string;
        secret_ref: string;
        key_expires_at: Date | null;
      }>("SELECT platform, secret_ref, key_expires_at FROM channel_accounts ORDER BY platform ASC");
      const user = await tx.query<{ phone_e164: string | null; kakao_opt_in_at: Date | null }>(
        "SELECT phone_e164, kakao_opt_in_at FROM tenant_users WHERE id = $1",
        [userId],
      );
      return {
        tenant: t.rows[0],
        consents: consents.rows.map((r) => r.doc_type),
        accounts: accounts.rows,
        user: user.rows[0],
      };
    });

    expect(dbState.tenant?.llm_enabled).toBe(true);
    expect(dbState.tenant?.dpa_signed_at).not.toBeNull();
    expect(dbState.consents).toEqual(["dpa", "kakao_notice", "overseas_processing", "terms"]);
    expect(dbState.accounts).toHaveLength(2);
    expect(dbState.accounts[0]?.platform).toBe("coupang");
    expect(dbState.accounts[0]?.key_expires_at?.toISOString()).toBe("2027-06-04T00:00:00.000Z");
    expect(dbState.user?.phone_e164).toBe("+821012345678");
    expect(dbState.user?.kakao_opt_in_at).not.toBeNull();

    const coupangAccount = dbState.accounts[0];
    if (!coupangAccount) {
      throw new Error("Expected coupang account row");
    }
    const storedCoupangSecret = await secretStore.readSecretJson(coupangAccount.secret_ref);
    expect(storedCoupangSecret).toEqual({ access_key: "ak", secret_key: "sk" });
  });
});
