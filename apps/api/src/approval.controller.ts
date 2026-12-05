import { Body, Controller, Get, Inject, Param, Post, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ApprovalService } from "./approval.service.js";
import { ko } from "./i18n/ko.js";
import type { PerIpRateLimiter } from "./rate-limiter.js";
import { renderTemplate } from "./views.js";

export const APPROVAL_RATE_LIMITER = Symbol("APPROVAL_RATE_LIMITER");

function extractClientIp(req: FastifyRequest): string | null {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.ip ?? null;
}

@Controller("a")
export class ApprovalController {
  constructor(
    @Inject(ApprovalService) private readonly approvalService: ApprovalService,
    @Inject(APPROVAL_RATE_LIMITER) private readonly rateLimiter: PerIpRateLimiter,
  ) {}

  private checkRateLimit(req: FastifyRequest, reply: FastifyReply): string | null | false {
    const ip = extractClientIp(req);
    const key = ip ?? "unknown";
    if (!this.rateLimiter.allow(key)) {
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
  async viewApproval(
    @Param("token") token: string,
    @Query("draftId") draftId: string | undefined,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const ip = this.checkRateLimit(req, reply);
    if (ip === false) return;

    const result = await this.approvalService.getApprovalPage(token, { draftId, ip });
    await reply.code(result.statusCode).type("text/html; charset=utf-8").send(result.html);
  }

  @Post(":token/approve")
  async approve(
    @Param("token") token: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const ip = this.checkRateLimit(req, reply);
    if (ip === false) return;

    const result = await this.approvalService.approveAndSend(token, body, { ip });
    await reply.code(result.statusCode).type("text/html; charset=utf-8").send(result.html);
  }

  @Post(":token/reject")
  async reject(
    @Param("token") token: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const ip = this.checkRateLimit(req, reply);
    if (ip === false) return;

    const result = await this.approvalService.reject(token, { ip });
    await reply.code(result.statusCode).type("text/html; charset=utf-8").send(result.html);
  }
}
