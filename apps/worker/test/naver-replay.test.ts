import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import type { ChannelCredentials } from "@seller-pulse/core";
import {
  createDbPool,
  runMigrations,
  upsertInquiries,
  upsertOrders,
  withTenant,
} from "@seller-pulse/db";
import { NaverPlatformClient } from "@seller-pulse/naver";
import { createLogger } from "@seller-pulse/observability";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

function loadNaverFixture(name: string): unknown {
  return JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../../../packages/naver/fixtures", name), "utf-8"),
  );
}

describe("Naver fixture replay idempotency", () => {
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
      tempDbName = `sp_test_nv_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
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
      await tx.query(`INSERT INTO tenants (id, display_name) VALUES ($1, 'Naver Replay Store')`, [
        tenantId,
      ]);
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'naver', 'naver_self', 'naver-store-1', 'projects/p/secrets/sp-ca-1', 'active')`,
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

  it("replaying Naver order and inquiry fixtures twice yields identical DB row counts", async () => {
    const page1 = loadNaverFixture("last-changed-statuses-page1.json");
    const page2 = loadNaverFixture("last-changed-statuses-page2.json");
    const ordersQuery = loadNaverFixture("product-orders-query.json");
    const inquiriesFixture = loadNaverFixture("customer-inquiries.json");
    const qnasFixture = loadNaverFixture("product-qnas.json");

    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer" }),
          { status: 200 },
        );
      }
      if (u.pathname.endsWith("/last-changed-statuses")) {
        return new Response(JSON.stringify(u.searchParams.get("moreSequence") ? page2 : page1), {
          status: 200,
        });
      }
      if (u.pathname.endsWith("/product-orders/query")) {
        return new Response(JSON.stringify(ordersQuery), { status: 200 });
      }
      if (u.pathname.endsWith("/v1/pay-user/inquiries")) {
        return new Response(JSON.stringify(inquiriesFixture), { status: 200 });
      }
      if (u.pathname.endsWith("/v1/contents/qnas")) {
        return new Response(JSON.stringify(qnasFixture), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${u.toString()}`);
    });

    const client = new NaverPlatformClient({
      fetchFn: fetchMock as typeof fetch,
      nowMs: () => new Date("2026-12-05T15:00:00.000+09:00").getTime(),
      sleepMs: async () => undefined,
      logger: createLogger({
        service: "sp-replay-test",
        destination: new Writable({
          write(_chunk, _enc, cb) {
            cb();
          },
        }),
      }),
    });

    const creds: ChannelCredentials = {
      platform: "naver",
      authMode: "naver_self",
      externalSellerId: "naver-store-1",
      secretPayload: {
        client_id: "aaaabbbbcccc",
        client_secret: "$2a$10$abcdefghijklmnopqrstuv",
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
