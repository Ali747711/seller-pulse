import { randomUUID } from "node:crypto";
import {
  AuthError,
  IpNotAllowedError,
  RateLimitError,
  type ChannelCredentials,
  type Platform,
  type PlatformClient,
} from "@seller-pulse/core";
import { calculateCoupangKeyExpiresAt } from "@seller-pulse/coupang";
import { upsertConnectedChannelAccount, withTenant, type DbPool } from "@seller-pulse/db";
import { hashTenantId, type Logger } from "@seller-pulse/observability";
import type { SecretStore } from "@seller-pulse/secrets";
import { z } from "zod";
import { ko } from "./i18n/ko.js";

const NaverConnectSchema = z.object({
  platform: z.literal("naver"),
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().min(1),
});

const CoupangConnectSchema = z.object({
  platform: z.literal("coupang"),
  vendorId: z.string().trim().min(1),
  accessKey: z.string().trim().min(1),
  secretKey: z.string().trim().min(1),
  replyBy: z.string().trim().min(1),
});

const ConnectSchema = z.discriminatedUnion("platform", [NaverConnectSchema, CoupangConnectSchema]);

export async function connectValidatedMarketplaceChannel(
  deps: {
    pool: DbPool;
    secretStore: SecretStore;
    clients: Record<Platform, PlatformClient>;
    logger: Logger;
  },
  params: {
    tenantId: string;
    actorUserId: string | null;
    rawBody: unknown;
    egressIp: string;
    now: Date;
    ip?: string | null;
  },
): Promise<
  { ok: true; platform: Platform; successMessage: string } | { ok: false; errorMessage: string }
> {
  const parsed = ConnectSchema.safeParse(params.rawBody);
  if (!parsed.success) {
    return { ok: false, errorMessage: ko.onboarding.invalidInputErr };
  }

  const data = parsed.data;
  const creds: ChannelCredentials =
    data.platform === "naver"
      ? {
          platform: "naver",
          authMode: "naver_self",
          externalSellerId: data.clientId,
          secretPayload: {
            client_id: data.clientId,
            client_secret: data.clientSecret,
          },
        }
      : {
          platform: "coupang",
          authMode: "coupang_hmac",
          externalSellerId: data.vendorId,
          replyBy: data.replyBy,
          secretPayload: {
            access_key: data.accessKey,
            secret_key: data.secretKey,
          },
        };

  try {
    // SPEC section 6.1 rule 1: validation failure NEVER stores the secret.
    await deps.clients[creds.platform].validateCredentials(creds);
  } catch (err) {
    deps.logger.warn(
      {
        tenant_hash: hashTenantId(params.tenantId),
        platform: creds.platform,
        status: "connect_validation_failed",
        error_name: err instanceof Error ? err.name : "UnknownError",
      },
      "marketplace credential validation failed",
    );

    let errorMessage: string = ko.onboarding.authFailedErr;
    if (err instanceof IpNotAllowedError) {
      errorMessage = `${ko.onboarding.ipNotAllowedPrefix} ${params.egressIp}`;
    } else if (err instanceof RateLimitError) {
      errorMessage = ko.onboarding.rateLimitedErr;
    } else if (!(err instanceof AuthError)) {
      errorMessage = ko.onboarding.invalidInputErr;
    }
    return { ok: false, errorMessage };
  }

  const accountId = randomUUID();
  const secretRef = await deps.secretStore.writeSecretJson(
    `sp-ca-${accountId}`,
    creds.secretPayload,
  );
  const keyExpiresAt =
    creds.platform === "coupang" ? calculateCoupangKeyExpiresAt(params.now) : null;

  await withTenant(deps.pool, params.tenantId, (tx) =>
    upsertConnectedChannelAccount(tx, {
      id: accountId,
      tenantId: params.tenantId,
      platform: creds.platform,
      authMode: creds.authMode,
      externalSellerId: creds.externalSellerId,
      replyBy: creds.replyBy ?? null,
      secretRef,
      keyExpiresAt,
      actorUserId: params.actorUserId,
      ip: params.ip ?? null,
    }),
  );

  return {
    ok: true,
    platform: creds.platform,
    successMessage:
      creds.platform === "naver" ? ko.onboarding.connectNaverOk : ko.onboarding.connectCoupangOk,
  };
}
