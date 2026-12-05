import { Module } from "@nestjs/common";
import { CoupangPlatformClient } from "@seller-pulse/coupang";
import { createDbPool } from "@seller-pulse/db";
import { NaverPlatformClient } from "@seller-pulse/naver";
import { createLogger } from "@seller-pulse/observability";
import { GcpSecretManagerStore, InMemorySecretStore } from "@seller-pulse/secrets";
import { ApprovalController, APPROVAL_RATE_LIMITER } from "./approval.controller.js";
import { APPROVAL_DEPS, ApprovalService, type ApprovalServiceDeps } from "./approval.service.js";
import { HealthController } from "./health.controller.js";
import { OnboardingController } from "./onboarding.controller.js";
import { OnboardingService } from "./onboarding.service.js";
import { PerIpRateLimiter } from "./rate-limiter.js";

@Module({
  controllers: [HealthController, ApprovalController, OnboardingController],
  providers: [
    ApprovalService,
    OnboardingService,
    {
      provide: APPROVAL_RATE_LIMITER,
      useFactory: () => new PerIpRateLimiter({ maxRequests: 60, windowMs: 60_000 }),
    },
    {
      provide: APPROVAL_DEPS,
      useFactory: (): ApprovalServiceDeps => {
        const logger = createLogger({ service: "sp-api" });
        const secretStore = process.env["GCP_PROJECT"]
          ? new GcpSecretManagerStore()
          : new InMemorySecretStore();
        const hasDbEnv = Boolean(process.env["DATABASE_URL"] || process.env["DB_HOST"]);
        return {
          pool: hasDbEnv ? createDbPool() : null,
          ownsPool: hasDbEnv,
          secretStore,
          clients: {
            naver: new NaverPlatformClient({ logger }),
            coupang: new CoupangPlatformClient({ logger }),
          },
          logger,
        };
      },
    },
  ],
})
export class AppModule {}
