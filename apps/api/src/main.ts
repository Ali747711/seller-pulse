import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { createLogger } from "@seller-pulse/observability";
import { AppModule } from "./app.module.js";

async function bootstrap(): Promise<void> {
  const logger = createLogger({ service: "sp-api" });
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: false }),
    { logger: false },
  );

  const port = Number(process.env["PORT"] ?? 8080);
  await app.listen(port, "0.0.0.0");
  logger.info({ status: "listening" }, `sp-api listening on port ${port}`);
}

bootstrap().catch((err: unknown) => {
  const logger = createLogger({ service: "sp-api" });
  logger.fatal({ err, status: "fatal" }, "sp-api failed to start");
  process.exit(1);
});
