import { Body, Controller, Get, Inject, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AuthService } from "./auth.service.js";
import { DashboardService } from "./dashboard.service.js";

function extractClientIp(req: FastifyRequest): string | null {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.ip ?? null;
}

@Controller()
export class DashboardController {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(DashboardService) private readonly dashboardService: DashboardService,
  ) {}

  @Get("dashboard")
  async dashboard(@Req() req: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const session = this.authService.getSessionFromRequest(req);
    if (!session) {
      await reply.redirect("/login?next=/dashboard", 302);
      return;
    }

    const res = await this.dashboardService.renderDashboard(session, { ip: extractClientIp(req) });
    if (!res) {
      await reply.redirect("/login", 302);
      return;
    }
    await reply.code(res.statusCode).type("text/html; charset=utf-8").send(res.html);
  }

  @Post("dashboard/inquiries/:id/open")
  async openInquiryApproval(
    @Param("id") inquiryId: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const session = this.authService.getSessionFromRequest(req);
    if (!session) {
      await reply.redirect("/login?next=/dashboard", 302);
      return;
    }
    const rawToken = await this.dashboardService.openApprovalLinkForInquiry(session, inquiryId);
    if (!rawToken) {
      await reply.redirect("/dashboard", 302);
      return;
    }
    await reply.redirect(`/a/${rawToken}`, 302);
  }

  @Post("dashboard/inquiries/:id/retry-send")
  async retrySend(
    @Param("id") inquiryId: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const session = this.authService.getSessionFromRequest(req);
    if (!session) {
      await reply.redirect("/login?next=/dashboard", 302);
      return;
    }
    const res = await this.dashboardService.retryFailedSend(session, inquiryId, {
      ip: extractClientIp(req),
    });
    await reply.code(res.statusCode).type("text/html; charset=utf-8").send(res.html);
  }

  @Post("dashboard/inquiries/:id/retry-draft")
  async retryDraft(
    @Param("id") inquiryId: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const session = this.authService.getSessionFromRequest(req);
    if (!session) {
      await reply.redirect("/login?next=/dashboard", 302);
      return;
    }
    const res = await this.dashboardService.retryFailedDraft(session, inquiryId, {
      ip: extractClientIp(req),
    });
    if (!res) {
      await reply.redirect("/login", 302);
      return;
    }
    await reply.code(res.statusCode).type("text/html; charset=utf-8").send(res.html);
  }

  @Get("reconnect")
  async reconnectPage(@Req() req: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const session = this.authService.getSessionFromRequest(req);
    if (!session) {
      await reply.redirect("/login?next=/reconnect", 302);
      return;
    }
    const res = await this.dashboardService.renderReconnectPage(session);
    if (!res) {
      await reply.redirect("/login", 302);
      return;
    }
    await reply.code(res.statusCode).type("text/html; charset=utf-8").send(res.html);
  }

  @Post("reconnect")
  async reconnectSubmit(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const session = this.authService.getSessionFromRequest(req);
    if (!session) {
      await reply.redirect("/login?next=/reconnect", 302);
      return;
    }
    const res = await this.dashboardService.submitReconnect(session, body, {
      ip: extractClientIp(req),
    });
    if (!res) {
      await reply.redirect("/login", 302);
      return;
    }
    await reply.code(res.statusCode).type("text/html; charset=utf-8").send(res.html);
  }
}
