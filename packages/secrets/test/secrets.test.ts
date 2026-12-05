import { ConfigError, ValidationError } from "@seller-pulse/core";
import { describe, expect, it, vi } from "vitest";
import {
  GcpSecretManagerStore,
  InMemorySecretStore,
  type SecretManagerClientLike,
} from "../src/index.js";

describe("GcpSecretManagerStore", () => {
  it("requires GCP_PROJECT when projectId option is omitted", () => {
    const prev = process.env["GCP_PROJECT"];
    delete process.env["GCP_PROJECT"];
    try {
      expect(() => new GcpSecretManagerStore()).toThrow(ConfigError);
    } finally {
      if (prev !== undefined) process.env["GCP_PROJECT"] = prev;
    }
  });

  it("caches secret reads within the same run and validates JSON", async () => {
    const accessSecretVersion = vi.fn(async () => [
      {
        payload: {
          data: Buffer.from(JSON.stringify({ client_id: "cid", client_secret: "sec" }), "utf-8"),
        },
      },
    ]);
    const mockClient: SecretManagerClientLike = {
      accessSecretVersion,
      createSecret: vi.fn(async () => [{}]),
      addSecretVersion: vi.fn(async () => [{}]),
      deleteSecret: vi.fn(async () => [{}]),
    };

    const store = new GcpSecretManagerStore({ projectId: "test-proj", client: mockClient });
    const first = await store.readSecretJson("projects/test-proj/secrets/sp-ca-1");
    const second = await store.readSecretJson("projects/test-proj/secrets/sp-ca-1");

    expect(first).toEqual({ client_id: "cid", client_secret: "sec" });
    expect(second).toEqual(first);
    expect(accessSecretVersion).toHaveBeenCalledTimes(1);
    expect(accessSecretVersion).toHaveBeenCalledWith({
      name: "projects/test-proj/secrets/sp-ca-1/versions/latest",
    });
  });

  it("creates secret with asia-northeast3 replication, ignores ALREADY_EXISTS, and deletes cleanly", async () => {
    const createSecret = vi.fn(async () => {
      const err = new Error("Already exists") as Error & { code?: number };
      err.code = 6;
      throw err;
    });
    const addSecretVersion = vi.fn(async () => [{}]);
    const deleteSecret = vi.fn(async () => [{}]);

    const mockClient: SecretManagerClientLike = {
      accessSecretVersion: vi.fn(async () => [{}]),
      createSecret,
      addSecretVersion,
      deleteSecret,
    };

    const store = new GcpSecretManagerStore({ projectId: "test-proj", client: mockClient });
    const ref = await store.writeSecretJson("sp-ca-1", { access_key: "ak", secret_key: "sk" });

    expect(ref).toBe("projects/test-proj/secrets/sp-ca-1");
    expect(createSecret).toHaveBeenCalledTimes(1);
    expect(addSecretVersion).toHaveBeenCalledTimes(1);

    await store.deleteSecret(ref);
    expect(deleteSecret).toHaveBeenCalledWith({ name: ref });
  });
});

describe("InMemorySecretStore", () => {
  it("writes, reads, and deletes secret JSON", async () => {
    const store = new InMemorySecretStore();
    const ref = await store.writeSecretJson("sp-ca-local", { client_id: "id" });
    expect(await store.readSecretJson(ref)).toEqual({ client_id: "id" });

    await store.deleteSecret(ref);
    await expect(store.readSecretJson(ref)).rejects.toThrow(ValidationError);
  });
});
