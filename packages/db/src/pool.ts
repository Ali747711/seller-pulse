import { ValidationError } from "@seller-pulse/core";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { resolveDatabaseConfig, type DatabaseConnectionConfig } from "./config.js";

export type DbPool = Pool;

const UuidSchema = z.string().uuid();

export interface ActiveTenant {
  id: string;
  status: "pilot" | "active";
}

export function createDbPool(overrides: Partial<DatabaseConnectionConfig> = {}): Pool {
  return new Pool(resolveDatabaseConfig(overrides));
}

/**
 * Runs `fn` inside a transaction scoped to `tenantId` via transaction-local `app.tenant_id`.
 * All business-table queries must execute through this helper (AGENTS.md section 3.2).
 */
export async function withTenant<T>(
  pool: Pool,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const parsed = UuidSchema.safeParse(tenantId);
  if (!parsed.success) {
    throw new ValidationError("tenantId must be a valid UUID");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [parsed.data]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Cross-tenant fan-out helper calling SECURITY DEFINER `sp_list_active_tenants()`.
 * Returns only tenant id and status (SPEC.md section 4.1 rule 6).
 */
export async function listActiveTenants(pool: Pool): Promise<ActiveTenant[]> {
  const res = await pool.query<{ id: string; status: "pilot" | "active" }>(
    "SELECT id, status FROM sp_list_active_tenants()",
  );
  return res.rows;
}
