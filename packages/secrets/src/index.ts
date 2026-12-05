import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { ConfigError, ValidationError } from "@seller-pulse/core";
import { z } from "zod";

const SecretPayloadSchema = z.record(z.string(), z.string());

export interface SecretStore {
  readSecretJson(secretRef: string): Promise<Record<string, string>>;
  writeSecretJson(secretId: string, payload: Record<string, string>): Promise<string>;
  deleteSecret(secretRef: string): Promise<void>;
}

export interface SecretManagerClientLike {
  accessSecretVersion(request: { name: string }): Promise<
    [
      {
        payload?: {
          data?: Uint8Array | string | null;
        } | null;
      },
    ]
  >;
  createSecret(request: {
    parent: string;
    secretId: string;
    secret: {
      replication: {
        userManaged: {
          replicas: Array<{ location: string }>;
        };
      };
    };
  }): Promise<[unknown]>;
  addSecretVersion(request: { parent: string; payload: { data: Buffer } }): Promise<[unknown]>;
  deleteSecret(request: { name: string }): Promise<[unknown]>;
}

export interface GcpSecretManagerStoreOptions {
  projectId?: string;
  location?: string;
  client?: SecretManagerClientLike;
}

/**
 * Google Cloud Secret Manager wrapper with per-run in-memory read cache.
 * Only packages/secrets touches Secret Manager (AGENTS.md section 3.4).
 */
export class GcpSecretManagerStore implements SecretStore {
  private readonly projectId: string;
  private readonly location: string;
  private readonly client: SecretManagerClientLike;
  private readonly cache = new Map<string, Record<string, string>>();

  constructor(options: GcpSecretManagerStoreOptions = {}) {
    const projectId = options.projectId ?? process.env["GCP_PROJECT"];
    if (!projectId) {
      throw new ConfigError("GCP_PROJECT is required for GcpSecretManagerStore");
    }
    this.projectId = projectId;
    this.location = options.location ?? "asia-northeast3";
    this.client =
      options.client ?? (new SecretManagerServiceClient() as unknown as SecretManagerClientLike);
  }

  async readSecretJson(secretRef: string): Promise<Record<string, string>> {
    const cached = this.cache.get(secretRef);
    if (cached) {
      return cached;
    }

    const versionName = secretRef.includes("/versions/")
      ? secretRef
      : `${secretRef}/versions/latest`;

    const [version] = await this.client.accessSecretVersion({ name: versionName });
    const rawData = version.payload?.data;
    if (!rawData) {
      throw new ValidationError(`Secret payload is empty for ${secretRef}`);
    }

    const text = typeof rawData === "string" ? rawData : Buffer.from(rawData).toString("utf-8");

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch (err) {
      throw new ValidationError(`Secret payload is not valid JSON for ${secretRef}`, {
        cause: err,
      });
    }

    const validated = SecretPayloadSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new ValidationError(`Secret payload failed schema validation for ${secretRef}`, {
        cause: validated.error,
      });
    }

    this.cache.set(secretRef, validated.data);
    return validated.data;
  }

  async writeSecretJson(secretId: string, payload: Record<string, string>): Promise<string> {
    const validated = SecretPayloadSchema.parse(payload);
    const parent = `projects/${this.projectId}`;
    const secretRef = `${parent}/secrets/${secretId}`;

    try {
      await this.client.createSecret({
        parent,
        secretId,
        secret: {
          replication: {
            userManaged: {
              replicas: [{ location: this.location }],
            },
          },
        },
      });
    } catch (err) {
      // gRPC ALREADY_EXISTS = 6
      const code = (err as { code?: number })?.code;
      if (code !== 6) {
        throw err;
      }
    }

    await this.client.addSecretVersion({
      parent: secretRef,
      payload: { data: Buffer.from(JSON.stringify(validated), "utf-8") },
    });

    this.cache.set(secretRef, validated);
    return secretRef;
  }

  async deleteSecret(secretRef: string): Promise<void> {
    this.cache.delete(secretRef);
    await this.client.deleteSecret({ name: secretRef });
  }
}

/**
 * In-memory SecretStore for local development and tests (never used in prod).
 */
export class InMemorySecretStore implements SecretStore {
  private readonly secrets = new Map<string, Record<string, string>>();

  constructor(initial: Record<string, Record<string, string>> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.secrets.set(k, { ...v });
    }
  }

  async readSecretJson(secretRef: string): Promise<Record<string, string>> {
    const val = this.secrets.get(secretRef);
    if (!val) {
      throw new ValidationError(`Secret not found: ${secretRef}`);
    }
    return { ...val };
  }

  async writeSecretJson(secretId: string, payload: Record<string, string>): Promise<string> {
    const validated = SecretPayloadSchema.parse(payload);
    const secretRef = secretId.startsWith("projects/")
      ? secretId
      : `projects/local/secrets/${secretId}`;
    this.secrets.set(secretRef, { ...validated });
    return secretRef;
  }

  async deleteSecret(secretRef: string): Promise<void> {
    this.secrets.delete(secretRef);
  }
}
