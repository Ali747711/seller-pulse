import { randomUUID } from "node:crypto";
import { createLogger } from "@seller-pulse/observability";

async function main(): Promise<void> {
  const logger = createLogger({ service: "sp-housekeeping" });
  const runId = randomUUID();
  const startedAt = Date.now();

  // Day 10 will implement retention purge, key-expiry reminders, and token cleanup.
  logger.info(
    {
      job: "sp-housekeeping",
      run_id: runId,
      duration_ms: Date.now() - startedAt,
      status: "ok",
    },
    "0 active tenants",
  );
}

main().catch((err: unknown) => {
  const logger = createLogger({ service: "sp-housekeeping" });
  logger.fatal({ job: "sp-housekeeping", err, status: "failed" }, "sp-housekeeping failed");
  process.exit(1);
});
