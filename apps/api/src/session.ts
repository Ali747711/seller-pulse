import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ConfigError } from "@seller-pulse/core";
import { z } from "zod";

export const SESSION_COOKIE_NAME = "sp_session";
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const SessionPayloadSchema = z.object({
  tenantId: z.string().uuid(),
  userId: z.string().uuid(),
  role: z.enum(["owner", "staff"]),
  exp: z.number().int().positive(),
});

export type SellerSession = z.infer<typeof SessionPayloadSchema>;

let fallbackDevSecret: string | null = null;

export function resolveSessionSecret(): string {
  const envSecret = process.env["SESSION_SECRET"];
  if (envSecret && envSecret.length >= 16) {
    return envSecret;
  }
  if (process.env["APP_ENV"] === "prod") {
    throw new ConfigError("SESSION_SECRET must be set in production");
  }
  if (!fallbackDevSecret) {
    fallbackDevSecret = randomBytes(32).toString("hex");
  }
  return fallbackDevSecret;
}

function signData(encodedPayload: string, secret: string): string {
  return createHmac("sha256", secret).update(encodedPayload, "utf8").digest("base64url");
}

export function createSignedSessionCookieValue(
  input: Omit<SellerSession, "exp">,
  now: Date = new Date(),
  secret: string = resolveSessionSecret(),
): string {
  const payload: SellerSession = {
    ...input,
    exp: Math.floor(now.getTime() / 1000) + SESSION_TTL_SECONDS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signData(encoded, secret);
  return `${encoded}.${sig}`;
}

export function verifySignedSessionCookieValue(
  rawCookie: string | undefined,
  now: Date = new Date(),
  secret: string = resolveSessionSecret(),
): SellerSession | null {
  if (!rawCookie) return null;
  const dotIdx = rawCookie.indexOf(".");
  if (dotIdx <= 0) return null;

  const encoded = rawCookie.slice(0, dotIdx);
  const sig = rawCookie.slice(dotIdx + 1);
  if (!encoded || !sig) return null;

  const expected = signData(encoded, secret);
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsedJson: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    const parsed = SessionPayloadSchema.safeParse(parsedJson);
    if (!parsed.success) return null;
    if (parsed.data.exp <= Math.floor(now.getTime() / 1000)) {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

export function extractCookieValue(
  cookieHeader: string | undefined,
  name: string,
): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim();
    if (k === name) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return undefined;
}

export function buildSetSessionCookieHeader(value: string): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${value}`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (process.env["APP_ENV"] === "prod") {
    attrs.push("Secure");
  }
  return attrs.join("; ");
}

export function buildClearSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;
}

export function sanitizeNextPath(rawNext: string | undefined): string {
  if (!rawNext || !rawNext.startsWith("/") || rawNext.startsWith("//")) {
    return "/dashboard";
  }
  return rawNext;
}
