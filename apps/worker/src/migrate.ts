import { randomUUID } from "node:crypto";
import { createLogger } from "@seller-pulse/observability";

async function main(): Promise<void> {
  const logger = createLogger({ service: "sp-migrate" });
  const runId = randomUUID();
  const startedAt = Date.now();

  // Day 2 will implement SQL migration runner using packages/db/migrations.
  logger.info(
    {
      job: "sp-migrate",
      run_id: runId,
      duration_ms: Date.now() - startedAt,
      status: "ok",
    },
    "no migrations pending",
  );
}

main().catch((err: unknown) => {
  const logger = createLogger({ service: "sp-migrate" });
  logger.fatal({ job: "sp-migrate", err, status: "failed" }, "sp-migrate failed");
  process.exit(1);
});
