import { Body, Controller, Get, Inject, Post, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { APPROVAL_RATE_LIMITER } from "./approval.controller.js";
import { AuthService } from "./auth.service.js";
import { ko } from "./i18n/ko.js";
import type { PerIpRateLimiter } from "./rate-limiter.js";
import { buildClearSessionCookieHeader, buildSetSessionCookieHeader } from "./session.js";
import { renderTemplate } from "./views.js";

function extractClientIp(req: FastifyRequest): string | null {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.ip ?? null;
}

@Controller()
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(APPROVAL_RATE_LIMITER) private readonly rateLimiter: PerIpRateLimiter,
  ) {}

  @Get()
  async home(@Req() req: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const session = this.authService.getSessionFromRequest(req);
    await reply.redirect(session ? "/dashboard" : "/login", 302);
  }

  @Get("login")
  async loginPage(
    @Query("next") nextPath: string | undefined,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const rendered = this.authService.renderLoginPage(200, { nextPath });
    await reply.code(rendered.statusCode).type("text/html; charset=utf-8").send(rendered.html);
  }

  @Post("login")
  async requestLogin(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const ip = extractClientIp(req) ?? "unknown";
    if (!this.rateLimiter.allow(ip)) {
      const html = renderTemplate("approval-result", {
        serviceName: ko.serviceName,
        tone: "err",
        title: ko.approval.rateLimitedTitle,
        message: ko.approval.rateLimitedBody,
      });
      await reply.code(429).type("text/html; charset=utf-8").send(html);
      return;
    }

    const host = typeof req.headers.host === "string" ? req.headers.host : undefined;
    const proto =
      typeof req.headers["x-forwarded-proto"] === "string"
        ? req.headers["x-forwarded-proto"]
        : "https";
    const appBaseUrl = process.env["APP_BASE_URL"] ?? (host ? `${proto}://${host}` : undefined);

    const rendered = await this.authService.requestMagicLoginLink(body, { appBaseUrl });
    await reply.code(rendered.statusCode).type("text/html; charset=utf-8").send(rendered.html);
  }

  @Get("auth/verify")
  async verifyLogin(
    @Query("token") token: string | undefined,
    @Query("next") nextPath: string | undefined,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const ip = extractClientIp(req);
    const result = await this.authService.verifyMagicLoginToken(token, nextPath, { ip });
    if (!result.ok) {
      await reply
        .code(result.response.statusCode)
        .type("text/html; charset=utf-8")
        .send(result.response.html);
      return;
    }
    reply.header("Set-Cookie", buildSetSessionCookieHeader(result.cookieValue));
    await reply.redirect(result.redirectTo, 302);
  }

  @Post("logout")
  async logout(@Res() reply: FastifyReply): Promise<void> {
    reply.header("Set-Cookie", buildClearSessionCookieHeader());
    await reply.redirect("/login", 302);
  }
}
