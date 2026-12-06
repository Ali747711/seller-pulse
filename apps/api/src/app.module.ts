import { Module } from "@nestjs/common";
import { CoupangPlatformClient } from "@seller-pulse/coupang";
import { createDbPool } from "@seller-pulse/db";
import { VertexGeminiClient } from "@seller-pulse/llm";
import { NaverPlatformClient } from "@seller-pulse/naver";
import { createLogger } from "@seller-pulse/observability";
import { GcpSecretManagerStore, InMemorySecretStore } from "@seller-pulse/secrets";
import { ApprovalController, APPROVAL_RATE_LIMITER } from "./approval.controller.js";
import { APPROVAL_DEPS, ApprovalService, type ApprovalServiceDeps } from "./approval.service.js";
import { AuthController } from "./auth.controller.js";
import { AuthService } from "./auth.service.js";
import { DashboardController } from "./dashboard.controller.js";
import { DashboardService } from "./dashboard.service.js";
import { HealthController } from "./health.controller.js";
import { OnboardingController } from "./onboarding.controller.js";
import { OnboardingService } from "./onboarding.service.js";
import { PerIpRateLimiter } from "./rate-limiter.js";

@Module({
  controllers: [
    HealthController,
    AuthController,
    DashboardController,
    ApprovalController,
    OnboardingController,
  ],
  providers: [
    AuthService,
    DashboardService,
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
        const drafter =
          process.env["GCP_PROJECT"] && process.env["VERTEX_ENABLED"] !== "false"
            ? new VertexGeminiClient({ logger })
            : null;
        return {
          pool: hasDbEnv ? createDbPool() : null,
          ownsPool: hasDbEnv,
          secretStore,
          clients: {
            naver: new NaverPlatformClient({ logger }),
            coupang: new CoupangPlatformClient({ logger }),
          },
          drafter,
          logger,
        };
      },
    },
  ],
})
export class AppModule {}
