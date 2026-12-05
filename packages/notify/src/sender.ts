import { hashTenantId, type Logger } from "@seller-pulse/observability";
import type { SolapiClient } from "./solapi.js";
import { renderFallbackMessage, type NotificationPayload, type TemplateCode } from "./templates.js";

export interface NotificationRecipient {
  tenantId: string;
  email: string;
  phoneE164: string | null;
  kakaoOptInAt: Date | null;
}

export interface SendNotificationResult {
  provider: "solapi" | "email_fallback";
  providerMsgId: string | null;
  status: "sent" | "skipped_unconfigured";
}

export interface NotificationSender {
  send(params: {
    recipient: NotificationRecipient;
    payload: NotificationPayload;
  }): Promise<SendNotificationResult>;
}

export interface EmailFallbackDispatcher {
  sendEmail(params: {
    toEmail: string;
    subject: string;
    textBody: string;
    templateCode: TemplateCode;
    tenantHash: string;
  }): Promise<{ messageId: string }>;
}

/**
 * Routes notifications to Solapi AlimTalk when opted-in and the template is approved;
 * otherwise falls back to the magic-link email dispatcher (BUILD-PLAN.md section 3 slip rule).
 */
export class HybridNotificationSender implements NotificationSender {
  private readonly solapi: SolapiClient | null;
  private readonly emailDispatcher: EmailFallbackDispatcher | null;
  private readonly logger: Logger;

  constructor(options: {
    solapi?: SolapiClient | null;
    emailDispatcher?: EmailFallbackDispatcher | null;
    logger: Logger;
  }) {
    this.solapi = options.solapi ?? null;
    this.emailDispatcher = options.emailDispatcher ?? null;
    this.logger = options.logger;
  }

  async send(params: {
    recipient: NotificationRecipient;
    payload: NotificationPayload;
  }): Promise<SendNotificationResult> {
    const tenantHash = hashTenantId(params.recipient.tenantId);

    const canUseSolapi =
      this.solapi !== null &&
      this.solapi.hasApprovedTemplate(params.payload.code) &&
      params.recipient.kakaoOptInAt !== null &&
      Boolean(params.recipient.phoneE164);

    if (canUseSolapi && this.solapi && params.recipient.phoneE164) {
      const res = await this.solapi.sendAlimTalk({
        toPhoneE164: params.recipient.phoneE164,
        payload: params.payload,
        tenantHash,
      });
      return {
        provider: "solapi",
        providerMsgId: res.providerMsgId,
        status: "sent",
      };
    }

    const rendered = renderFallbackMessage(params.payload);
    if (this.emailDispatcher) {
      const emailRes = await this.emailDispatcher.sendEmail({
        toEmail: params.recipient.email,
        subject: rendered.subject,
        textBody: rendered.textBody,
        templateCode: params.payload.code,
        tenantHash,
      });
      this.logger.info(
        {
          tenant_hash: tenantHash,
          status: "sent",
          provider: "email_fallback",
          template_code: params.payload.code,
        },
        "notification delivered via fallback magic link",
      );
      return {
        provider: "email_fallback",
        providerMsgId: emailRes.messageId,
        status: "sent",
      };
    }

    this.logger.warn(
      {
        tenant_hash: tenantHash,
        status: "skipped_unconfigured",
        template_code: params.payload.code,
      },
      "notification skipped (no Solapi template or fallback dispatcher configured)",
    );
    return {
      provider: "email_fallback",
      providerMsgId: null,
      status: "skipped_unconfigured",
    };
  }
}
