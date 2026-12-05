import { createHash } from "node:crypto";
import pino, { type DestinationStream, type Logger } from "pino";

export type { Logger };

const LEVEL_TO_SEVERITY: Record<string, string> = {
  trace: "DEBUG",
  debug: "DEBUG",
  info: "INFO",
  warn: "WARNING",
  error: "ERROR",
  fatal: "CRITICAL",
};

const REDACT_PATHS = [
  "body",
  "responseBody",
  "requestBody",
  "body_text",
  "draft_text",
  "sent_text",
  "inquiryContent",
  "question",
  "password",
  "secret",
  "token",
  "access_token",
  "client_secret",
  "secretKey",
  "accessKey",
  "phone",
  "phone_e164",
  "email",
  "customerName",
  "customerId",
  "address",
  "authorization",
  "headers.authorization",
  "*.password",
  "*.secret",
  "*.token",
  "*.access_token",
  "*.client_secret",
  "*.secretKey",
  "*.phone",
  "*.email",
  "*.body_text",
  "*.draft_text",
  "*.sent_text",
];

export interface CreateLoggerOptions {
  service: string;
  level?: string;
  destination?: DestinationStream;
}

export function hashTenantId(tenantId: string): string {
  return createHash("sha256").update(tenantId).digest("hex").slice(0, 16);
}

export function createLogger(options: CreateLoggerOptions): Logger {
  const pinoOptions: pino.LoggerOptions = {
    level: options.level ?? process.env["LOG_LEVEL"] ?? "info",
    messageKey: "msg",
    base: { service: options.service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: REDACT_PATHS,
      censor: "[REDACTED]",
    },
    formatters: {
      level(label) {
        return { severity: LEVEL_TO_SEVERITY[label] ?? "INFO" };
      },
    },
  };

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}
