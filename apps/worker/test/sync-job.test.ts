import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { AuthError, RateLimitError, type PlatformClient } from "@seller-pulse/core";
import { CoupangPlatformClient } from "@seller-pulse/coupang";
import { createDbPool, runMigrations, withTenant } from "@seller-pulse/db";
import { NaverPlatformClient } from "@seller-pulse/naver";
import { createLogger, hashTenantId } from "@seller-pulse/observability";
import { InMemorySecretStore } from "@seller-pulse/secrets";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runSync } from "../src/sync.js";

function loadJson(relPath: string): unknown {
  return JSON.parse(readFileSync(resolve(import.meta.dirname, "../../..", relPath), "utf-8"));
}

describe("sp-sync worker fan-out, cursors, error handling, and isolation", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let appPool: Pool;
  let rootAdminUrl: string | undefined;
  let tempDbName: string | undefined;

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const channelANaver = randomUUID();
  const channelACoupang = randomUUID();
  const channelBNaver = randomUUID();

  beforeAll(async () => {
    let adminUrl = process.env["DATABASE_URL"];
    if (adminUrl) {
      rootAdminUrl = adminUrl;
      tempDbName = `sp_test_sync_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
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

    await withTenant(appPool, tenantA, async (tx) => {
      await tx.query(
        `INSERT INTO tenants (id, display_name, status) VALUES ($1, 'Store A', 'pilot')`,
        [tenantA],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'naver', 'naver_self', 'nv-a', 'projects/p/secrets/sp-ca-nv-a', 'active')`,
        [channelANaver, tenantA],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, reply_by, secret_ref, status, key_expires_at)
         VALUES ($1, $2, 'coupang', 'coupang_hmac', 'A00012345', 'wing_a', 'projects/p/secrets/sp-ca-cp-a', 'active', now() + interval '30 days')`,
        [channelACoupang, tenantA],
      );
    });

    await withTenant(appPool, tenantB, async (tx) => {
      await tx.query(
        `INSERT INTO tenants (id, display_name, status) VALUES ($1, 'Store B', 'active')`,
        [tenantB],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'naver', 'naver_self', 'nv-b', 'projects/p/secrets/sp-ca-nv-b', 'active')`,
        [channelBNaver, tenantB],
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

  function makeFixtureClients() {
    const nvPage1 = loadJson("packages/naver/fixtures/last-changed-statuses-page1.json");
    const nvPage2 = loadJson("packages/naver/fixtures/last-changed-statuses-page2.json");
    const nvOrders = loadJson("packages/naver/fixtures/product-orders-query.json");
    const nvInquiries = loadJson("packages/naver/fixtures/customer-inquiries.json");
    const nvQnas = loadJson("packages/naver/fixtures/product-qnas.json");

    const cpPage1 = loadJson("packages/coupang/fixtures/ordersheets-accept-page1.json");
    const cpPage2 = loadJson("packages/coupang/fixtures/ordersheets-accept-page2.json");
    const cpEmpty = loadJson("packages/coupang/fixtures/ordersheets-empty.json");
    const cpInquiries = loadJson("packages/coupang/fixtures/online-inquiries.json");

    const naverFetch = vi.fn(async (url: string | URL | Request) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "nv-tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        );
      }
      if (u.pathname.endsWith("/last-changed-statuses")) {
        return new Response(
          JSON.stringify(u.searchParams.get("moreSequence") ? nvPage2 : nvPage1),
          {
            status: 200,
          },
        );
      }
      if (u.pathname.endsWith("/product-orders/query")) {
        return new Response(JSON.stringify(nvOrders), { status: 200 });
      }
      if (u.pathname.endsWith("/v1/pay-user/inquiries")) {
        return new Response(JSON.stringify(nvInquiries), { status: 200 });
      }
      if (u.pathname.endsWith("/v1/contents/qnas")) {
        return new Response(JSON.stringify(nvQnas), { status: 200 });
      }
      throw new Error(`Unexpected Naver URL ${u.toString()}`);
    });

    const coupangFetch = vi.fn(async (url: string | URL | Request) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/ordersheets")) {
        if (u.searchParams.get("status") === "ACCEPT") {
          return new Response(
            JSON.stringify(u.searchParams.get("nextToken") === "cp-page-2" ? cpPage2 : cpPage1),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify(cpEmpty), { status: 200 });
      }
      if (u.pathname.endsWith("/onlineInquiries")) {
        return new Response(JSON.stringify(cpInquiries), { status: 200 });
      }
      throw new Error(`Unexpected Coupang URL ${u.toString()}`);
    });

    const fixedNow = () => new Date("2026-12-05T15:00:00.000+09:00").getTime();

    return {
      naver: new NaverPlatformClient({
        fetchFn: naverFetch as typeof fetch,
        nowMs: fixedNow,
        sleepMs: async () => undefined,
      }),
      coupang: new CoupangPlatformClient({
        fetchFn: coupangFetch as typeof fetch,
        nowMs: fixedNow,
        sleepMs: async () => undefined,
      }),
    };
  }

  function makeSecretStore() {
    return new InMemorySecretStore({
      "projects/p/secrets/sp-ca-nv-a": {
        client_id: "aaaabbbbcccc",
        client_secret: "$2a$10$abcdefghijklmnopqrstuv",
      },
      "projects/p/secrets/sp-ca-cp-a": {
        access_key: "cp-ak",
        secret_key: "cp-sk",
      },
      "projects/p/secrets/sp-ca-nv-b": {
        client_id: "aaaabbbbcccc",
        client_secret: "$2a$10$abcdefghijklmnopqrstuv",
      },
    });
  }

  it("syncs active tenants idempotently, advances cursors, logs tenant_hash without PII/secrets", async () => {
    const logLines: string[] = [];
    const logger = createLogger({
      service: "sp-sync",
      destination: new Writable({
        write(chunk, _enc, cb) {
          logLines.push(chunk.toString("utf-8"));
          cb();
        },
      }),
    });

    const clients = makeFixtureClients();
    const secretStore = makeSecretStore();

    const first = await runSync({
      pool: appPool,
      secretStore,
      clients,
      logger,
      now: () => new Date("2026-12-05T15:00:00.000+09:00"),
    });

    expect(first.tenantsTotal).toBe(2);
    expect(first.tenantsSucceeded).toBe(2);
    expect(first.tenantsFailed).toBe(0);
    expect(first.accountsSynced).toBe(3);

    // Run a second time to verify idempotency.
    const second = await runSync({
      pool: appPool,
      secretStore,
      clients,
      logger,
      now: () => new Date("2026-12-05T15:00:00.000+09:00"),
    });
    expect(second.accountsSynced).toBe(3);

    const tenantAStats = await withTenant(appPool, tenantA, async (tx) => {
      const orders = await tx.query<{ c: number }>("SELECT count(*)::int AS c FROM orders");
      const inquiries = await tx.query<{ c: number }>("SELECT count(*)::int AS c FROM inquiries");
      const runs = await tx.query<{ status: string }>("SELECT status FROM sync_runs");
      const cursors = await tx.query<{ order_cursor: Date | null; inquiry_cursor: Date | null }>(
        "SELECT order_cursor, inquiry_cursor FROM channel_accounts",
      );
      const audits = await tx.query<{ action: string }>("SELECT action FROM audit_log");
      return {
        orders: orders.rows[0]?.c,
        inquiries: inquiries.rows[0]?.c,
        runs: runs.rows,
        cursors: cursors.rows,
        audits: audits.rows,
      };
    });

    expect(tenantAStats.orders).toBe(4); // 2 Naver + 2 Coupang
    expect(tenantAStats.inquiries).toBe(4); // 2 Naver + 2 Coupang
    expect(tenantAStats.runs.every((r) => r.status === "ok")).toBe(true);
    expect(
      tenantAStats.cursors.every((c) => c.order_cursor !== null && c.inquiry_cursor !== null),
    ).toBe(true);
    expect(
      tenantAStats.audits.filter((a) => a.action === "secret.read").length,
    ).toBeGreaterThanOrEqual(4);

    // Logs must use tenant_hash and contain no raw tenant UUIDs, secrets, or inquiry text.
    const joinedLogs = logLines.join("\n");
    expect(joinedLogs).toContain(hashTenantId(tenantA));
    expect(joinedLogs).toContain(hashTenantId(tenantB));
    expect(joinedLogs).not.toContain(tenantA);
    expect(joinedLogs).not.toContain(tenantB);
    expect(joinedLogs).not.toContain("cp-sk");
    expect(joinedLogs).not.toContain("abcdefghijklmnopqrstuv");
    expect(joinedLogs).not.toContain("출고 일정 문의");
  });

  it("isolates a killed tenant failure so other tenants still sync", async () => {
    const logger = createLogger({
      service: "sp-sync",
      destination: new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      }),
    });

    const summary = await runSync({
      pool: appPool,
      secretStore: makeSecretStore(),
      clients: makeFixtureClients(),
      logger,
      onTenantStart: (tid) => {
        if (tid === tenantA) {
          throw new Error("simulated tenant crash");
        }
      },
    });

    expect(summary.tenantsTotal).toBe(2);
    expect(summary.tenantsFailed).toBe(1);
    expect(summary.tenantsSucceeded).toBe(1);
    expect(summary.accountsSynced).toBe(1); // Tenant B's Naver account still synced
  });

  it("marks auth_failed on 401/403, expired on past-expiry Coupang key, and partial on 429 without advancing cursors", async () => {
    const logger = createLogger({
      service: "sp-sync",
      destination: new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      }),
    });

    const isolatedTenant = randomUUID();
    const nv429Channel = randomUUID();
    const cpExpiredChannel = randomUUID();

    await withTenant(appPool, isolatedTenant, async (tx) => {
      await tx.query(
        `INSERT INTO tenants (id, display_name, status) VALUES ($1, 'Error Store', 'active')`,
        [isolatedTenant],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'naver', 'naver_self', 'nv-err', 'projects/p/secrets/sp-ca-nv-err', 'active')`,
        [nv429Channel, isolatedTenant],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, reply_by, secret_ref, status, key_expires_at)
         VALUES ($1, $2, 'coupang', 'coupang_hmac', 'A99999999', 'wing_err', 'projects/p/secrets/sp-ca-cp-err', 'active', now() - interval '1 day')`,
        [cpExpiredChannel, isolatedTenant],
      );
    });

    const secretStore = new InMemorySecretStore({
      "projects/p/secrets/sp-ca-nv-err": {
        client_id: "cid",
        client_secret: "$2a$10$abcdefghijklmnopqrstuv",
      },
      "projects/p/secrets/sp-ca-cp-err": {
        access_key: "ak",
        secret_key: "sk",
      },
    });

    const naver429Client: PlatformClient = {
      validateCredentials: async () => undefined,
      listChangedOrders: async () => {
        throw new RateLimitError("429", { httpStatus: 429, platformCode: "GW.RATE_LIMIT" });
      },
      listUnansweredInquiries: async () => ({ inquiries: [], nextCursor: new Date() }),
      isInquiryAnswered: async () => false,
      sendReply: async () => ({ platformStatus: 200 }),
    };

    const coupang401Client: PlatformClient = {
      validateCredentials: async () => undefined,
      listChangedOrders: async () => {
        throw new AuthError("401", { httpStatus: 401 });
      },
      listUnansweredInquiries: async () => ({ inquiries: [], nextCursor: new Date() }),
      isInquiryAnswered: async () => false,
      sendReply: async () => ({ platformStatus: 200 }),
    };

    // Pause tenantA and tenantB temporarily so we only run isolatedTenant cleanly, or run all and inspect isolatedTenant.
    await runSync({
      pool: appPool,
      secretStore,
      clients: {
        naver: naver429Client,
        coupang: coupang401Client,
      },
      logger,
    });

    const state = await withTenant(appPool, isolatedTenant, async (tx) => {
      const accounts = await tx.query<{
        id: string;
        status: string;
        order_cursor: Date | null;
      }>("SELECT id, status, order_cursor FROM channel_accounts ORDER BY platform ASC");
      const runs = await tx.query<{
        channel_account_id: string;
        status: string;
        error_code: string | null;
      }>("SELECT channel_account_id, status, error_code FROM sync_runs");
      return { accounts: accounts.rows, runs: runs.rows };
    });

    const cpAcct = state.accounts.find((a) => a.id === cpExpiredChannel);
    const nvAcct = state.accounts.find((a) => a.id === nv429Channel);
    expect(cpAcct?.status).toBe("expired");
    expect(cpAcct?.order_cursor).toBeNull();
    expect(nvAcct?.status).toBe("active"); // 429 stops run without disabling account
    expect(nvAcct?.order_cursor).toBeNull();

    const cpRun = state.runs.find((r) => r.channel_account_id === cpExpiredChannel);
    const nvRun = state.runs.find((r) => r.channel_account_id === nv429Channel);
    expect(cpRun?.status).toBe("failed");
    expect(cpRun?.error_code).toBe("AUTH_FAILED");
    expect(nvRun?.status).toBe("partial");
    expect(nvRun?.error_code).toBe("RATE_LIMITED");
  });
});
