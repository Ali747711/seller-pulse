import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { runMigrations } from "@seller-pulse/db";
import { createLogger } from "@seller-pulse/observability";

export async function runMigrate(): Promise<void> {
  const logger = createLogger({ service: "sp-migrate" });
  const runId = randomUUID();
  const startedAt = Date.now();

  const { applied } = await runMigrations();
  logger.info(
    {
      job: "sp-migrate",
      run_id: runId,
      duration_ms: Date.now() - startedAt,
      status: "ok",
      applied_count: applied.length,
    },
    applied.length === 0 ? "no migrations pending" : `applied ${applied.length} migrations`,
  );
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  runMigrate().catch((err: unknown) => {
    const logger = createLogger({ service: "sp-migrate" });
    logger.fatal({ job: "sp-migrate", err, status: "failed" }, "sp-migrate failed");
    process.exit(1);
  });
}
