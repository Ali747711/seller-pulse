import { randomUUID } from "node:crypto";
import { hashOneTimeToken } from "@seller-pulse/core";
import {
  createDbPool,
  lookupOnboardingTokenByHash,
  runMigrations,
  withTenant,
} from "@seller-pulse/db";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPilotTenant, parseCreateTenantArgs } from "../src/create-tenant.js";

describe("createPilotTenant operator CLI", () => {
  let container: StartedPostgreSqlContainer | undefined;
  let appPool: Pool;
  let rootAdminUrl: string | undefined;
  let tempDbName: string | undefined;

  beforeAll(async () => {
    let adminUrl = process.env["DATABASE_URL"];
    if (adminUrl) {
      rootAdminUrl = adminUrl;
      tempDbName = `sp_test_cli_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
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

  it("provisions tenant, owner, 24h onboarding token hash, and operator audit_log", async () => {
    const parsedArgs = parseCreateTenantArgs([
      "--name",
      "파일럿스토어",
      "--email",
      "pilot@store.kr",
      "--base-url",
      "https://sp.example.com/",
    ]);
    const res = await createPilotTenant(appPool, {
      ...parsedArgs,
      operatorId: "operator-1",
      now: new Date("2026-12-06T00:00:00Z"),
    });

    expect(res.onboardingUrl).toBe(`https://sp.example.com/onboard/${res.rawToken}`);
    expect(res.expiresAtIso).toBe("2026-12-07T00:00:00.000Z");

    const lookup = await lookupOnboardingTokenByHash(appPool, hashOneTimeToken(res.rawToken));
    expect(lookup?.tenant_id).toBe(res.tenantId);

    const auditActions = await withTenant(appPool, res.tenantId, async (tx) => {
      const r = await tx.query<{ action: string; actor_type: string }>(
        `SELECT action, actor_type FROM audit_log WHERE object_id = $1`,
        [res.tenantId],
      );
      return r.rows;
    });
    expect(auditActions).toEqual([{ action: "tenant.create", actor_type: "operator" }]);
  });
});
