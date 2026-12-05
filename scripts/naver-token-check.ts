/**
 * Manual Day 3 check script to obtain one real Naver Commerce API token and
 * print expires_in (for SPEC.md U12) without printing the token itself.
 *
 * Usage (never commit real credentials):
 *   NAVER_CLIENT_ID=... NAVER_CLIENT_SECRET=... node --import tsx scripts/naver-token-check.ts
 */
import { requestNaverToken } from "../packages/naver/src/auth.js";

async function main(): Promise<void> {
  const clientId = process.env["NAVER_CLIENT_ID"];
  const clientSecret = process.env["NAVER_CLIENT_SECRET"];
  const accountId = process.env["NAVER_ACCOUNT_ID"];

  if (!clientId || !clientSecret) {
    console.error("Set NAVER_CLIENT_ID and NAVER_CLIENT_SECRET env vars first.");
    process.exit(1);
  }

  const res = await requestNaverToken({ clientId, clientSecret, accountId });
  console.log(
    JSON.stringify({
      ok: true,
      token_type: res.token_type,
      expires_in: res.expires_in,
    }),
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
