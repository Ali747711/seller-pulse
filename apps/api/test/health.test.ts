import "reflect-metadata";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";

describe("GET /healthz", () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ logger: false }),
      { logger: false },
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it("returns 200 on /health and /healthz with service status", async () => {
    const resHealth = await app.inject({
      method: "GET",
      url: "/health",
    });
    expect(resHealth.statusCode).toBe(200);
    expect(resHealth.json()).toEqual({ ok: true, service: "sp-api" });

    const resHealthz = await app.inject({
      method: "GET",
      url: "/healthz",
    });
    expect(resHealthz.statusCode).toBe(200);
    expect(resHealthz.json()).toEqual({ ok: true, service: "sp-api" });
  });
});
