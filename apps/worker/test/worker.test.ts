import { describe, expect, it } from "vitest";
import { runSync } from "../src/sync.js";

describe("worker entrypoints", () => {
  it("runs sp-sync stub cleanly without throwing", async () => {
    await expect(runSync()).resolves.toBeUndefined();
  });
});
