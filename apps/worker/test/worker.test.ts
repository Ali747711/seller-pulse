import { describe, expect, it } from "vitest";
import { runSync } from "../src/sync.js";

describe("worker entrypoints", () => {
  it("runs sp-sync with zero-arg smoke mode when no DB env is configured", async () => {
    const prevUrl = process.env["DATABASE_URL"];
    const prevHost = process.env["DB_HOST"];
    delete process.env["DATABASE_URL"];
    delete process.env["DB_HOST"];
    try {
      const summary = await runSync();
      expect(summary.tenantsTotal).toBe(0);
      expect(summary.accountsSynced).toBe(0);
    } finally {
      if (prevUrl !== undefined) process.env["DATABASE_URL"] = prevUrl;
      if (prevHost !== undefined) process.env["DB_HOST"] = prevHost;
    }
  });
});
