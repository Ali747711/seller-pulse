import { Body, Controller, Get, Inject, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { APPROVAL_RATE_LIMITER } from "./approval.controller.js";
import { ko } from "./i18n/ko.js";
import { OnboardingService } from "./onboarding.service.js";
import type { PerIpRateLimiter } from "./rate-limiter.js";
import { renderTemplate } from "./views.js";

function extractClientIp(req: FastifyRequest): string | null {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.ip ?? null;
}

@Controller("onboard")
export class OnboardingController {
  constructor(
    @Inject(OnboardingService) private readonly onboardingService: OnboardingService,
    @Inject(APPROVAL_RATE_LIMITER) private readonly rateLimiter: PerIpRateLimiter,
  ) {}

  private checkRateLimit(req: FastifyRequest, reply: FastifyReply): string | null | false {
    const ip = extractClientIp(req);
    if (!this.rateLimiter.allow(ip ?? "unknown")) {
      const html = renderTemplate("approval-result", {
        serviceName: ko.serviceName,
        tone: "err",
        title: ko.approval.rateLimitedTitle,
        message: ko.approval.rateLimitedBody,
      });
      void reply.code(429).type("text/html; charset=utf-8").send(html);
      return false;
    }
    return ip;
  }

  @Get(":token")
  async viewOnboarding(
    @Param("token") token: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const ip = this.checkRateLimit(req, reply);
    if (ip === false) return;

    const result = await this.onboardingService.getOnboardingPage(token);
    await reply.code(result.statusCode).type("text/html; charset=utf-8").send(result.html);
  }

  @Post(":token/consents")
  async submitConsents(
    @Param("token") token: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const ip = this.checkRateLimit(req, reply);
    if (ip === false) return;

    const ua = req.headers["user-agent"];
    const result = await this.onboardingService.submitConsents(token, body, {
      ip,
      userAgent: typeof ua === "string" ? ua : null,
    });
    await reply.code(result.statusCode).type("text/html; charset=utf-8").send(result.html);
  }

  @Post(":token/connect")
  async connectMarketplace(
    @Param("token") token: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const ip = this.checkRateLimit(req, reply);
    if (ip === false) return;

    const result = await this.onboardingService.connectMarketplace(token, body, { ip });
    await reply.code(result.statusCode).type("text/html; charset=utf-8").send(result.html);
  }

  @Post(":token/notify")
  async saveNotify(
    @Param("token") token: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const ip = this.checkRateLimit(req, reply);
    if (ip === false) return;

    const result = await this.onboardingService.saveNotifySettings(token, body, { ip });
    await reply.code(result.statusCode).type("text/html; charset=utf-8").send(result.html);
  }
}
