import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { ValidationError } from "@seller-pulse/core";
import { createDbPool, provisionTenantWithOnboardingToken, withTenant } from "@seller-pulse/db";
import type { Pool } from "pg";
import { z } from "zod";

const CliArgsSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
  ownerEmail: z.string().trim().email(),
  status: z.enum(["pilot", "active"]).default("pilot"),
  ttlHours: z.number().int().min(1).max(168).default(24),
  operatorId: z.string().trim().min(1).optional(),
  appBaseUrl: z.string().url().optional(),
});

export interface CreatePilotTenantInput {
  displayName: string;
  ownerEmail: string;
  status?: "pilot" | "active";
  ttlHours?: number;
  operatorId?: string;
  appBaseUrl?: string;
  now?: Date;
}

export interface CreatePilotTenantResult {
  tenantId: string;
  userId: string;
  onboardingUrl: string;
  rawToken: string;
  expiresAtIso: string;
}

export async function createPilotTenant(
  pool: Pool,
  input: CreatePilotTenantInput,
): Promise<CreatePilotTenantResult> {
  const parsed = CliArgsSchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationError("Invalid pilot tenant arguments", { cause: parsed.error });
  }

  const tenantId = randomUUID();
  const baseUrl = (
    parsed.data.appBaseUrl ??
    process.env["APP_BASE_URL"] ??
    "https://sp-api-mfjfwcuk7q-du.a.run.app"
  ).replace(/\/+$/, "");

  const created = await withTenant(pool, tenantId, (tx) =>
    provisionTenantWithOnboardingToken(tx, {
      tenantId,
      displayName: parsed.data.displayName,
      ownerEmail: parsed.data.ownerEmail,
      status: parsed.data.status,
      ttlHours: parsed.data.ttlHours,
      operatorId: parsed.data.operatorId,
      now: input.now,
    }),
  );

  return {
    tenantId: created.tenantId,
    userId: created.userId,
    rawToken: created.rawToken,
    onboardingUrl: `${baseUrl}/onboard/${created.rawToken}`,
    expiresAtIso: created.expiresAt.toISOString(),
  };
}

export function parseCreateTenantArgs(argv: readonly string[]): CreatePilotTenantInput {
  let displayName = process.env["TENANT_NAME"] ?? "";
  let ownerEmail = process.env["OWNER_EMAIL"] ?? "";
  let status: "pilot" | "active" = "pilot";
  let operatorId = process.env["OPERATOR_ID"];
  let appBaseUrl = process.env["APP_BASE_URL"];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--name" && next) {
      displayName = next;
      i += 1;
    } else if (arg === "--email" && next) {
      ownerEmail = next;
      i += 1;
    } else if (arg === "--status" && (next === "pilot" || next === "active")) {
      status = next;
      i += 1;
    } else if (arg === "--operator" && next) {
      operatorId = next;
      i += 1;
    } else if (arg === "--base-url" && next) {
      appBaseUrl = next;
      i += 1;
    }
  }

  return { displayName, ownerEmail, status, operatorId, appBaseUrl };
}

export async function runCreatePilotTenantCli(argv: readonly string[] = process.argv.slice(2)) {
  const input = parseCreateTenantArgs(argv);
  const pool = createDbPool();
  try {
    const res = await createPilotTenant(pool, input);
    console.log(
      JSON.stringify(
        {
          tenantId: res.tenantId,
          userId: res.userId,
          expiresAt: res.expiresAtIso,
          onboardingUrl: res.onboardingUrl,
        },
        null,
        2,
      ),
    );
  } finally {
    await pool.end();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  runCreatePilotTenantCli().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : "Failed to create pilot tenant");
    process.exit(1);
  });
}
