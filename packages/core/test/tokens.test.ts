import { describe, expect, it } from "vitest";
import { constantTimeTokenHashEquals, hashOneTimeToken, mintOneTimeToken } from "../src/tokens.js";

describe("one-time token hashing", () => {
  it("mints 32-byte base64url tokens whose SHA-256 digest verifies in constant time", () => {
    const minted = mintOneTimeToken();
    expect(minted.rawToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(minted.tokenHash.length).toBe(32);

    const recomputed = hashOneTimeToken(minted.rawToken);
    expect(constantTimeTokenHashEquals(minted.tokenHash, recomputed)).toBe(true);

    const other = mintOneTimeToken();
    expect(constantTimeTokenHashEquals(minted.tokenHash, other.tokenHash)).toBe(false);
  });
});
