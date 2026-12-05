import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger, hashTenantId } from "../src/index.js";

describe("observability logger", () => {
  it("emits Cloud Logging severity, msg, tenant_hash, and redacts sensitive fields", () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString("utf-8"));
        cb();
      },
    });

    const logger = createLogger({ service: "sp-test", destination });
    const tenantHash = hashTenantId("11111111-1111-1111-1111-111111111111");

    logger.info(
      {
        tenant_hash: tenantHash,
        job: "sp-sync",
        run_id: "run-1",
        platform: "naver",
        duration_ms: 42,
        status: "ok",
        token: "secret-token-value",
        phone_e164: "+821012345678",
        body_text: "sensitive buyer inquiry",
      },
      "sync complete",
    );

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(parsed["severity"]).toBe("INFO");
    expect(parsed["msg"]).toBe("sync complete");
    expect(parsed["tenant_hash"]).toBe(tenantHash);
    expect(parsed["job"]).toBe("sp-sync");
    expect(parsed["token"]).toBe("[REDACTED]");
    expect(parsed["phone_e164"]).toBe("[REDACTED]");
    expect(parsed["body_text"]).toBe("[REDACTED]");
    expect(JSON.stringify(parsed)).not.toContain("secret-token-value");
    expect(JSON.stringify(parsed)).not.toContain("+821012345678");
    expect(JSON.stringify(parsed)).not.toContain("sensitive buyer inquiry");
  });

  it("hashes tenant IDs deterministically without exposing the UUID", () => {
    const uuid = "22222222-2222-2222-2222-222222222222";
    const h1 = hashTenantId(uuid);
    const h2 = hashTenantId(uuid);
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(16);
    expect(h1).not.toContain("2222");
  });
});
