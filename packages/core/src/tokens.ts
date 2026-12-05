import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export interface MintedToken {
  rawToken: string;
  tokenHash: Buffer;
}

/**
 * Mints a 32-byte base64url one-time token and its SHA-256 digest (SPEC.md section 8.3).
 * Never store or log `rawToken`.
 */
export function mintOneTimeToken(): MintedToken {
  const rawToken = randomBytes(32).toString("base64url");
  return {
    rawToken,
    tokenHash: hashOneTimeToken(rawToken),
  };
}

export function hashOneTimeToken(rawToken: string): Buffer {
  return createHash("sha256").update(rawToken, "utf8").digest();
}

export function constantTimeTokenHashEquals(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
