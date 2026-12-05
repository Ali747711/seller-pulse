import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import type { ChannelCredentials } from "@seller-pulse/core";
import { CoupangPlatformClient } from "@seller-pulse/coupang";
import {
  createDbPool,
  runMigrations,
  upsertInquiries,
  upsertOrders,
  withTenant,
} from "@seller-pulse/db";
import { createLogger } from "@seller-pulse/observability";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

function loadCoupangFixture(name: string): unknown {
  return JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../../../packages/coupang/fixtures", name), "utf-8"),
  );
}

describe("Coupang fixture replay idempotency", () => {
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
      tempDbName = `sp_test_cp_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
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
      await tx.query(`INSERT INTO tenants (id, display_name) VALUES ($1, 'Coupang Replay Store')`, [
        tenantId,
      ]);
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, reply_by, secret_ref, status)
         VALUES ($1, $2, 'coupang', 'coupang_hmac', 'A00012345', 'wing_owner', 'projects/p/secrets/sp-ca-cp', 'active')`,
        [channelId, tenantId],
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

  it("replaying Coupang order and inquiry fixtures twice yields identical DB row counts", async () => {
    const page1 = loadCoupangFixture("ordersheets-accept-page1.json");
    const page2 = loadCoupangFixture("ordersheets-accept-page2.json");
    const empty = loadCoupangFixture("ordersheets-empty.json");
    const inquiriesFixture = loadCoupangFixture("online-inquiries.json");

    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/ordersheets")) {
        if (u.searchParams.get("status") === "ACCEPT") {
          return new Response(
            JSON.stringify(u.searchParams.get("nextToken") === "cp-page-2" ? page2 : page1),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify(empty), { status: 200 });
      }
      if (u.pathname.endsWith("/onlineInquiries")) {
        return new Response(JSON.stringify(inquiriesFixture), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${u.toString()}`);
    });

    const client = new CoupangPlatformClient({
      fetchFn: fetchMock as typeof fetch,
      nowMs: () => new Date("2026-12-05T15:00:00.000+09:00").getTime(),
      sleepMs: async () => undefined,
      logger: createLogger({
        service: "sp-cp-replay-test",
        destination: new Writable({
          write(_chunk, _enc, cb) {
            cb();
          },
        }),
      }),
    });

    const creds: ChannelCredentials = {
      platform: "coupang",
      authMode: "coupang_hmac",
      externalSellerId: "A00012345",
      replyBy: "wing_owner",
      secretPayload: {
        access_key: "cp-access",
        secret_key: "cp-secret",
      },
    };

    const runOnce = async () => {
      const since = new Date("2026-12-05T13:00:00.000+09:00");
      const [ordRes, inqRes] = await Promise.all([
        client.listChangedOrders(creds, since),
        client.listUnansweredInquiries(creds, since),
      ]);
      await withTenant(appPool, tenantId, async (tx) => {
        await upsertOrders(tx, tenantId, channelId, ordRes.orders);
        await upsertInquiries(tx, tenantId, channelId, inqRes.inquiries);
      });
    };

    await runOnce();
    const firstCounts = await withTenant(appPool, tenantId, async (tx) => {
      const o = await tx.query<{ c: number }>("SELECT count(*)::int AS c FROM orders");
      const i = await tx.query<{ c: number }>("SELECT count(*)::int AS c FROM inquiries");
      return { orders: o.rows[0]?.c, inquiries: i.rows[0]?.c };
    });

    await runOnce();
    const secondCounts = await withTenant(appPool, tenantId, async (tx) => {
      const o = await tx.query<{ c: number }>("SELECT count(*)::int AS c FROM orders");
      const i = await tx.query<{ c: number }>("SELECT count(*)::int AS c FROM inquiries");
      return { orders: o.rows[0]?.c, inquiries: i.rows[0]?.c };
    });

    expect(firstCounts).toEqual({ orders: 2, inquiries: 2 });
    expect(secondCounts).toEqual(firstCounts);
  });
});
