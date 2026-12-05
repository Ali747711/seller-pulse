const ONE_DAY_MS = 24 * 60 * 60 * 1000;
export const COUPANG_KEY_VALIDITY_DAYS = 180;
export const COUPANG_REISSUE_OPEN_DAYS = 14;
export const COUPANG_REMINDER_THRESHOLDS = [21, 14, 7] as const;

export function calculateCoupangKeyExpiresAt(issuedAt: Date = new Date()): Date {
  return new Date(issuedAt.getTime() + COUPANG_KEY_VALIDITY_DAYS * ONE_DAY_MS);
}

export function isCoupangKeyExpired(keyExpiresAt: Date, now: Date = new Date()): boolean {
  return now.getTime() >= keyExpiresAt.getTime();
}

export function getCoupangDaysUntilExpiry(keyExpiresAt: Date, now: Date = new Date()): number {
  return Math.ceil((keyExpiresAt.getTime() - now.getTime()) / ONE_DAY_MS);
}

/**
 * Returns the reminder milestone (21, 14, or 7 days remaining) if a key is due
 * for an SP_KEY_EXPIRY notice, or null otherwise (SPEC.md 3.7 & INTEGRATIONS.md 2.1).
 */
export function getKeyExpiryReminderDays(
  keyExpiresAt: Date,
  now: Date = new Date(),
): (typeof COUPANG_REMINDER_THRESHOLDS)[number] | null {
  const daysLeft = getCoupangDaysUntilExpiry(keyExpiresAt, now);
  if (daysLeft <= 0) return null;
  for (const threshold of COUPANG_REMINDER_THRESHOLDS) {
    if (daysLeft === threshold) {
      return threshold;
    }
  }
  return null;
}

export function isCoupangReissueWindowOpen(keyExpiresAt: Date, now: Date = new Date()): boolean {
  const daysLeft = getCoupangDaysUntilExpiry(keyExpiresAt, now);
  return daysLeft > 0 && daysLeft <= COUPANG_REISSUE_OPEN_DAYS;
}
