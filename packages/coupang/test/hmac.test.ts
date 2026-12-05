import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildCoupangAuthorizationHeader,
  buildCoupangSignature,
  calculateCoupangKeyExpiresAt,
  formatSignedDateGmt,
  getCoupangDaysUntilExpiry,
  getKeyExpiryReminderDays,
  isCoupangKeyExpired,
  isCoupangReissueWindowOpen,
} from "../src/index.js";

describe("Coupang HMAC signing", () => {
  it("formats signedDate in yyMMddTHHmmssZ GMT and computes exact HMAC-SHA256", () => {
    const fixedDate = new Date("2026-12-05T03:15:00.000Z");
    const signedDate = formatSignedDateGmt(fixedDate);
    expect(signedDate).toBe("261205T031500Z");

    const secretKey = "test-secret-key";
    const accessKey = "test-access-key";
    const method = "GET";
    const path = "/v2/providers/openapi/apis/api/v5/vendors/A00012345/ordersheets";
    const query = "createdAtFrom=2026-12-02%2B09:00&createdAtTo=2026-12-05%2B09:00&status=ACCEPT";

    const expectedMessage = `${signedDate}${method}${path}${query}`;
    const expectedSig = createHmac("sha256", secretKey).update(expectedMessage).digest("hex");

    expect(buildCoupangSignature(secretKey, signedDate, method, path, query)).toBe(expectedSig);
    expect(
      buildCoupangAuthorizationHeader({
        accessKey,
        secretKey,
        method,
        path,
        query,
        date: fixedDate,
      }),
    ).toBe(
      `CEA algorithm=HmacSHA256, access-key=${accessKey}, signed-date=${signedDate}, signature=${expectedSig}`,
    );
  });
});

describe("Coupang 180-day key expiry logic", () => {
  it("computes 180-day expiry and 21/14/7 day reminder milestones", () => {
    const issued = new Date("2026-01-01T00:00:00.000Z");
    const expiresAt = calculateCoupangKeyExpiresAt(issued);
    expect(getCoupangDaysUntilExpiry(expiresAt, issued)).toBe(180);

    const day159 = new Date(expiresAt.getTime() - 21 * 24 * 60 * 60 * 1000);
    const day166 = new Date(expiresAt.getTime() - 14 * 24 * 60 * 60 * 1000);
    const day173 = new Date(expiresAt.getTime() - 7 * 24 * 60 * 60 * 1000);
    const day170 = new Date(expiresAt.getTime() - 10 * 24 * 60 * 60 * 1000);

    expect(getKeyExpiryReminderDays(expiresAt, day159)).toBe(21);
    expect(getKeyExpiryReminderDays(expiresAt, day166)).toBe(14);
    expect(getKeyExpiryReminderDays(expiresAt, day173)).toBe(7);
    expect(getKeyExpiryReminderDays(expiresAt, day170)).toBeNull();

    expect(isCoupangReissueWindowOpen(expiresAt, day159)).toBe(false);
    expect(isCoupangReissueWindowOpen(expiresAt, day166)).toBe(true);
    expect(isCoupangReissueWindowOpen(expiresAt, day173)).toBe(true);
    expect(isCoupangKeyExpired(expiresAt, day173)).toBe(false);
    expect(isCoupangKeyExpired(expiresAt, expiresAt)).toBe(true);
  });
});
