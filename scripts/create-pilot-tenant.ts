/**
 * Operator CLI wrapper for provisioning a new pilot seller tenant and printing a
 * single-use 24h `/onboard/<token>` link without raw production SQL (SPEC.md 6.1 & 8.9).
 *
 * Usage:
 *   pnpm build
 *   DATABASE_URL=... APP_BASE_URL=https://sp-api-1076362592610.asia-northeast3.run.app \
 *     node scripts/create-pilot-tenant.ts --name "파일럿스토어" --email "seller@example.kr"
 */
import { runCreatePilotTenantCli } from "../apps/worker/dist/create-tenant.js";

runCreatePilotTenantCli().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : "Failed to create pilot tenant");
  process.exit(1);
});
