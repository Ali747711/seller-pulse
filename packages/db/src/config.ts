import { ConfigError } from "@seller-pulse/core";
import type { PoolConfig } from "pg";

export interface DatabaseConnectionConfig {
  connectionString?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  max?: number;
}

/**
 * Resolves Postgres connection settings from DATABASE_URL (local/CI)
 * or DB_HOST / DB_NAME / DB_USER / DB_PASSWORD (Cloud Run).
 */
export function resolveDatabaseConfig(
  overrides: Partial<DatabaseConnectionConfig> = {},
): PoolConfig {
  const max = overrides.max ?? 5;

  if (overrides.connectionString) {
    return { connectionString: overrides.connectionString, max };
  }

  if (overrides.host || overrides.database || overrides.user || overrides.password) {
    return {
      host: overrides.host,
      port: overrides.port ?? 5432,
      database: overrides.database,
      user: overrides.user,
      password: overrides.password,
      max,
    };
  }

  const envUrl = process.env["DATABASE_URL"];
  if (envUrl && envUrl.length > 0) {
    return { connectionString: envUrl, max };
  }

  const host = process.env["DB_HOST"];
  const database = process.env["DB_NAME"];
  const user = process.env["DB_USER"];
  const password = process.env["DB_PASSWORD"];
  const port = Number(process.env["DB_PORT"] ?? "5432");

  if (!host || !database || !user || !password) {
    throw new ConfigError(
      "Missing database configuration: set DATABASE_URL or DB_HOST, DB_NAME, DB_USER, DB_PASSWORD",
    );
  }

  return { host, port, database, user, password, max };
}
