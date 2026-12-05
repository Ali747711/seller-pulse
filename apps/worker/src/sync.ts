import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createLogger } from "@seller-pulse/observability";

export async function runSync(): Promise<void> {
  const logger = createLogger({ service: "sp-sync" });
  const runId = randomUUID();
  const startedAt = Date.now();

  // Day 6 will replace this with sp_list_active_tenants() and per-tenant sync.
  logger.info(
    {
      job: "sp-sync",
      run_id: runId,
      duration_ms: Date.now() - startedAt,
      status: "ok",
    },
    "0 active tenants",
  );
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  runSync().catch((err: unknown) => {
    const logger = createLogger({ service: "sp-sync" });
    logger.fatal({ job: "sp-sync", err, status: "failed" }, "sp-sync failed");
    process.exit(1);
  });
}
