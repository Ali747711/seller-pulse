import { createHash, randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDbPool,
  findApprovalByTokenHash,
  insertAuditLog,
  listActiveTenants,
  runMigrations,
  upsertInquiries,
  upsertOrders,
  withTenant,
} from "../src/index.js";

const BUSINESS_TABLES = [
  "tenants",
  "tenant_users",
  "channel_accounts",
  "orders",
  "inquiries",
  "drafts",
  "approvals",
  "sent_replies",
  "sync_runs",
  "digests",
  "notification_log",
  "llm_usage",
  "consents",
  "audit_log",
] as const;

describe("multi-tenant RLS isolation and role checks", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let adminPool: Pool;
  let appPool: Pool;
  let rootAdminUrl: string | undefined;
  let tempDbName: string | undefined;

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const channelA = randomUUID();
  const channelB = randomUUID();
  const inquiryA = randomUUID();
  const inquiryB = randomUUID();
  const draftA = randomUUID();
  const draftB = randomUUID();
  const tokenHashA = createHash("sha256").update("token-a-raw").digest();

  beforeAll(async () => {
    let adminUrl = process.env["DATABASE_URL"];

    if (adminUrl) {
      rootAdminUrl = adminUrl;
      tempDbName = `sp_test_iso_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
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

    // Run migrations twice to verify forward-only idempotency.
    await runMigrations({ connectionString: adminUrl });
    const secondRun = await runMigrations({ connectionString: adminUrl });
    expect(secondRun.applied).toEqual([]);

    adminPool = createDbPool({ connectionString: adminUrl });

    const parsed = new URL(adminUrl);
    appPool = createDbPool({
      host: parsed.hostname,
      port: Number(parsed.port || "5432"),
      database: parsed.pathname.replace(/^\//, ""),
      user: "sp_app",
      password: "postgres",
    });

    // Seed Tenant A and Tenant B using sp_app inside withTenant().
    await withTenant(appPool, tenantA, async (tx) => {
      await tx.query(
        `INSERT INTO tenants (id, display_name, status) VALUES ($1, 'Store A', 'pilot')`,
        [tenantA],
      );
      await tx.query(
        `INSERT INTO tenant_users (id, tenant_id, email) VALUES ($1, $2, 'owner-a@example.com')`,
        [userA, tenantA],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'naver', 'naver_self', 'seller-a', 'projects/p/secrets/sp-ca-a', 'active')`,
        [channelA, tenantA],
      );
      await tx.query(
        `INSERT INTO inquiries (id, tenant_id, channel_account_id, kind, platform_inquiry_id, body_text, asked_at)
         VALUES ($1, $2, $3, 'naver_product_qna', 'q-a-1', '배송 언제 되나요?', now())`,
        [inquiryA, tenantA, channelA],
      );
      await tx.query(
        `INSERT INTO drafts (id, tenant_id, inquiry_id, version, model, prompt_version, draft_text)
         VALUES ($1, $2, $3, 1, 'gemini-3.8-flash', 'v1', '오늘 출고 예정입니다.')`,
        [draftA, tenantA, inquiryA],
      );
      await tx.query(
        `INSERT INTO approvals (tenant_id, draft_id, token_hash, expires_at)
         VALUES ($1, $2, $3, now() + interval '24 hours')`,
        [tenantA, draftA, tokenHashA],
      );
      await insertAuditLog(tx, {
        tenantId: tenantA,
        actorType: "owner",
        actorId: userA,
        action: "tenant.seed",
      });
    });

    await withTenant(appPool, tenantB, async (tx) => {
      await tx.query(
        `INSERT INTO tenants (id, display_name, status) VALUES ($1, 'Store B', 'active')`,
        [tenantB],
      );
      await tx.query(
        `INSERT INTO tenant_users (id, tenant_id, email) VALUES ($1, $2, 'owner-b@example.com')`,
        [userB, tenantB],
      );
      await tx.query(
        `INSERT INTO channel_accounts (id, tenant_id, platform, auth_mode, external_seller_id, secret_ref, status)
         VALUES ($1, $2, 'coupang', 'coupang_hmac', 'A00012345', 'projects/p/secrets/sp-ca-b', 'active')`,
        [channelB, tenantB],
      );
      await tx.query(
        `INSERT INTO inquiries (id, tenant_id, channel_account_id, kind, platform_inquiry_id, body_text, asked_at)
         VALUES ($1, $2, $3, 'coupang_product_inquiry', 'q-b-1', '사이즈 교환 가능한가요?', now())`,
        [inquiryB, tenantB, channelB],
      );
      await tx.query(
        `INSERT INTO drafts (id, tenant_id, inquiry_id, version, model, prompt_version, draft_text)
         VALUES ($1, $2, $3, 1, 'gemini-3.8-flash', 'v1', '미개봉 시 교환 가능합니다.')`,
        [draftB, tenantB, inquiryB],
      );
      await tx.query(
        `INSERT INTO onboarding_tokens (tenant_id, user_id, token_hash, expires_at)
         VALUES ($1, $2, decode('0123456789abcdef', 'hex'), now() + interval '1 day')`,
        [tenantB, userB],
      );
      await tx.query(
        `INSERT INTO login_tokens (tenant_id, user_id, token_hash, expires_at)
         VALUES ($1, $2, decode('fedcba9876543210', 'hex'), now() + interval '1 day')`,
        [tenantB, userB],
      );
    });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (rootAdminUrl && tempDbName) {
      const rootPool = new Pool({ connectionString: rootAdminUrl });
      await rootPool.query(`DROP DATABASE IF EXISTS ${tempDbName} WITH (FORCE)`);
      await rootPool.end();
    }
    await container?.stop();
  });

  it("1. Tenant A transaction reads inquiries and sees only A rows", async () => {
    const rows = await withTenant(appPool, tenantA, async (tx) => {
      const res = await tx.query<{ id: string; tenant_id: string }>(
        "SELECT id, tenant_id FROM inquiries",
      );
      return res.rows;
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(inquiryA);
    expect(rows[0]?.tenant_id).toBe(tenantA);

    const onboardRowsA = await withTenant(appPool, tenantA, async (tx) => {
      const r = await tx.query("SELECT id FROM onboarding_tokens");
      return r.rows;
    });
    expect(onboardRowsA).toHaveLength(0);

    const loginRowsA = await withTenant(appPool, tenantA, async (tx) => {
      const r = await tx.query("SELECT id FROM login_tokens");
      return r.rows;
    });
    expect(loginRowsA).toHaveLength(0);
  });

  it("2. Transaction with no app.tenant_id set reads zero rows from every business table", async () => {
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      for (const table of BUSINESS_TABLES) {
        const res = await client.query(`SELECT * FROM ${table}`);
        expect(res.rowCount, `expected 0 rows in ${table} without app.tenant_id`).toBe(0);
      }
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  });

  it("3. Tenant A inserts a row with tenant_id = B and fails with RLS policy violation", async () => {
    await expect(
      withTenant(appPool, tenantA, async (tx) => {
        await tx.query(
          `INSERT INTO inquiries (tenant_id, channel_account_id, kind, platform_inquiry_id, body_text, asked_at)
           VALUES ($1, $2, 'coupang_product_inquiry', 'cross-tenant', 'test', now())`,
          [tenantB, channelB],
        );
      }),
    ).rejects.toThrow(/row-level security/i);
  });

  it("4. Tenant A updates a row owned by B and affects zero rows", async () => {
    const updatedCount = await withTenant(appPool, tenantA, async (tx) => {
      const res = await tx.query(`UPDATE inquiries SET body_text = 'tampered' WHERE id = $1`, [
        inquiryB,
      ]);
      return res.rowCount;
    });
    expect(updatedCount).toBe(0);

    const bBody = await withTenant(appPool, tenantB, async (tx) => {
      const res = await tx.query<{ body_text: string }>(
        `SELECT body_text FROM inquiries WHERE id = $1`,
        [inquiryB],
      );
      return res.rows[0]?.body_text;
    });
    expect(bBody).toBe("사이즈 교환 가능한가요?");
  });

  it("5. Approval token minted for Tenant A is not visible when queried for Tenant B (HTTP 404)", async () => {
    const foundUnderB = await withTenant(appPool, tenantB, async (tx) => {
      return findApprovalByTokenHash(tx, tokenHashA);
    });
    expect(foundUnderB).toBeNull();

    const foundUnderA = await withTenant(appPool, tenantA, async (tx) => {
      return findApprovalByTokenHash(tx, tokenHashA);
    });
    expect(foundUnderA?.draft_id).toBe(draftA);
    expect(foundUnderA?.tenant_id).toBe(tenantA);
  });

  it("6. Sync job for Tenant A throws midway and Tenant B still syncs", async () => {
    const syncChannel = async (tenantId: string, channelId: string, shouldFail: boolean) => {
      await withTenant(appPool, tenantId, async (tx) => {
        await upsertOrders(tx, tenantId, channelId, [
          {
            platformOrderId: `ord-${tenantId.slice(0, 4)}`,
            platformLineId: `line-${tenantId.slice(0, 4)}`,
            status: "PAYED",
            statusGroup: "paid",
            productName: "테스트 상품",
            quantity: 1,
            amountKrw: 19900,
            orderedAt: new Date("2026-12-05T00:00:00Z"),
            statusChangedAt: new Date("2026-12-05T01:00:00Z"),
            trackingCompany: null,
            trackingNo: null,
          },
        ]);
        if (shouldFail) {
          throw new Error("simulated sync failure");
        }
      });
    };

    await expect(syncChannel(tenantA, channelA, true)).rejects.toThrow("simulated sync failure");
    await expect(syncChannel(tenantB, channelB, false)).resolves.toBeUndefined();

    const countA = await withTenant(appPool, tenantA, async (tx) => {
      const res = await tx.query("SELECT count(*)::int AS c FROM orders");
      return (res.rows[0] as { c: number }).c;
    });
    const countB = await withTenant(appPool, tenantB, async (tx) => {
      const res = await tx.query("SELECT count(*)::int AS c FROM orders");
      return (res.rows[0] as { c: number }).c;
    });

    expect(countA).toBe(0);
    expect(countB).toBe(1);
  });

  it("7. sp_app has rolbypassrls = false, is not in cloudsqlsuperuser, and owns no tables", async () => {
    const roleRes = await adminPool.query<{
      rolsuper: boolean;
      rolbypassrls: boolean;
      in_cloudsqlsuperuser: boolean;
      in_sp_migrator: boolean;
    }>(
      `SELECT
         r.rolsuper,
         r.rolbypassrls,
         EXISTS (
           SELECT 1
           FROM pg_auth_members m
           JOIN pg_roles g ON g.oid = m.roleid
           WHERE m.member = r.oid AND g.rolname = 'cloudsqlsuperuser'
         ) AS in_cloudsqlsuperuser,
         EXISTS (
           SELECT 1
           FROM pg_auth_members m
           JOIN pg_roles g ON g.oid = m.roleid
           WHERE m.member = r.oid AND g.rolname = 'sp_migrator'
         ) AS in_sp_migrator
       FROM pg_roles r
       WHERE r.rolname = 'sp_app'`,
    );

    expect(roleRes.rows).toHaveLength(1);
    expect(roleRes.rows[0]?.rolsuper).toBe(false);
    expect(roleRes.rows[0]?.rolbypassrls).toBe(false);
    expect(roleRes.rows[0]?.in_cloudsqlsuperuser).toBe(false);
    expect(roleRes.rows[0]?.in_sp_migrator).toBe(false);

    // Every business table has forced RLS and is owned by sp_migrator.
    const rlsRes = await adminPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      owner: string;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
      [BUSINESS_TABLES],
    );
    expect(rlsRes.rows).toHaveLength(BUSINESS_TABLES.length);
    for (const row of rlsRes.rows) {
      expect(row.relrowsecurity, `${row.relname} relrowsecurity`).toBe(true);
      expect(row.relforcerowsecurity, `${row.relname} relforcerowsecurity`).toBe(true);
      expect(row.owner, `${row.relname} owner`).toBe("sp_migrator");
    }

    // audit_log is append-only for sp_app.
    await expect(
      withTenant(appPool, tenantA, async (tx) => {
        await tx.query("DELETE FROM audit_log");
      }),
    ).rejects.toThrow(/permission denied/i);

    // sp_list_active_tenants() returns only id and status.
    const activeTenants = await listActiveTenants(appPool);
    expect(activeTenants.map((t) => t.id).sort()).toEqual([tenantA, tenantB].sort());
  });

  it("replays order and inquiry upserts idempotently", async () => {
    const orderBatch = [
      {
        platformOrderId: "ord-idem-1",
        platformLineId: "line-idem-1",
        status: "DISPATCHED",
        statusGroup: "shipped" as const,
        productName: "모자",
        quantity: 2,
        amountKrw: 35000,
        orderedAt: new Date("2026-12-05T02:00:00Z"),
        statusChangedAt: new Date("2026-12-05T03:00:00Z"),
        trackingCompany: "CJ대한통운",
        trackingNo: "1234567890",
      },
    ];
    const inquiryBatch = [
      {
        kind: "naver_customer_inquiry" as const,
        platformInquiryId: "inq-idem-1",
        platformOrderId: "ord-idem-1",
        productName: "모자",
        bodyText: "송장번호 확인 부탁드립니다.",
        askedAt: new Date("2026-12-05T04:00:00Z"),
        answeredOnPlatform: false,
        dueAt: null,
      },
    ];

    await withTenant(appPool, tenantA, async (tx) => {
      await upsertOrders(tx, tenantA, channelA, orderBatch);
      await upsertInquiries(tx, tenantA, channelA, inquiryBatch);
    });
    await withTenant(appPool, tenantA, async (tx) => {
      await upsertOrders(tx, tenantA, channelA, orderBatch);
      await upsertInquiries(tx, tenantA, channelA, inquiryBatch);
    });

    const counts = await withTenant(appPool, tenantA, async (tx) => {
      const o = await tx.query<{ c: number }>("SELECT count(*)::int AS c FROM orders");
      const i = await tx.query<{ c: number }>("SELECT count(*)::int AS c FROM inquiries");
      return { orders: o.rows[0]?.c, inquiries: i.rows[0]?.c };
    });

    expect(counts.orders).toBe(1);
    expect(counts.inquiries).toBe(2); // 1 seeded + 1 upserted twice
  });
});
