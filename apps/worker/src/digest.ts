import { randomUUID } from "node:crypto";
import { createLogger } from "@seller-pulse/observability";

async function main(): Promise<void> {
  const logger = createLogger({ service: "sp-digest" });
  const runId = randomUUID();
  const startedAt = Date.now();

  // Day 9 will implement morning digest metrics and AlimTalk delivery.
  logger.info(
    {
      job: "sp-digest",
      run_id: runId,
      duration_ms: Date.now() - startedAt,
      status: "ok",
    },
    "0 active tenants",
  );
}

main().catch((err: unknown) => {
  const logger = createLogger({ service: "sp-digest" });
  logger.fatal({ job: "sp-digest", err, status: "failed" }, "sp-digest failed");
  process.exit(1);
});
