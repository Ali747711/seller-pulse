import { Controller, Get } from "@nestjs/common";

@Controller()
export class HealthController {
  @Get("health")
  getHealth(): { ok: true; service: string } {
    return { ok: true, service: "sp-api" };
  }

  @Get("healthz")
  getHealthz(): { ok: true; service: string } {
    return { ok: true, service: "sp-api" };
  }
}
