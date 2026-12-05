import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";
import type { ClientConfig } from "pg";
import { resolveDatabaseConfig, type DatabaseConnectionConfig } from "./config.js";

export interface MigrationResult {
  applied: string[];
}

export function getMigrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "../migrations");
}

export async function runMigrations(
  overrides: Partial<DatabaseConnectionConfig> = {},
): Promise<MigrationResult> {
  const poolConfig = resolveDatabaseConfig(overrides);
  const databaseUrl: string | ClientConfig = poolConfig.connectionString
    ? poolConfig.connectionString
    : {
        host: poolConfig.host,
        port: poolConfig.port,
        database: poolConfig.database,
        user: poolConfig.user,
        password: poolConfig.password,
      };

  const executed = await runner({
    databaseUrl,
    dir: getMigrationsDir(),
    direction: "up",
    migrationsTable: "pgmigrations",
    singleTransaction: true,
    checkOrder: true,
    log: () => undefined,
  });

  return {
    applied: executed.map((m) => m.name),
  };
}
