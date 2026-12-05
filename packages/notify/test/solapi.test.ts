import { Writable } from "node:stream";
import { RateLimitError, TimeoutError } from "@seller-pulse/core";
import { createLogger } from "@seller-pulse/observability";
import { describe, expect, it, vi } from "vitest";
import {
  HybridNotificationSender,
  SolapiClient,
  buildSolapiAuthorizationHeader,
  type EmailFallbackDispatcher,
} from "../src/index.js";

function silentLogger(sink?: string[]) {
  return createLogger({
    service: "sp-notify-test",
    destination: new Writable({
      write(chunk, _enc, cb) {
        sink?.push(chunk.toString("utf8"));
        cb();
      },
    }),
  });
}

describe("SolapiClient & HybridNotificationSender", () => {
  it("computes HMAC-SHA256 Authorization header, strips phone punctuation, and never logs phone/token", async () => {
    const auth = buildSolapiAuthorizationHeader({
      apiKey: "NCSKEY",
      apiSecret: "SECRET",
      dateIso: "2026-12-05T00:00:00.000Z",
      salt: "fixedsalt",
    });
    expect(auth).toMatch(
      /^HMAC-SHA256 apiKey=NCSKEY, date=2026-12-05T00:00:00\.000Z, salt=fixedsalt, signature=[0-9a-f]{64}$/,
    );

    const logs: string[] = [];
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        message: {
          to: string;
          kakaoOptions: { templateId: string; variables: Record<string, string> };
        };
      };
      expect(parsed.message.to).toBe("821012345678");
      expect(parsed.message.kakaoOptions.templateId).toBe("KA01TP_PENDING");
      expect(parsed.message.kakaoOptions.variables).toEqual({
        "#{store}": "코튼샵",
        "#{count}": "4",
      });
      return new Response(JSON.stringify({ messageId: "MSG-100" }), { status: 200 });
    }) as unknown as typeof fetch;

    const solapi = new SolapiClient({
      apiKey: "NCSKEY",
      apiSecret: "SECRET",
      senderKey: "PF123",
      templateIds: { SP_PENDING: "KA01TP_PENDING" },
      fetchFn,
      logger: silentLogger(logs),
    });

    const sender = new HybridNotificationSender({ solapi, logger: silentLogger(logs) });
    const res = await sender.send({
      recipient: {
        tenantId: "00000000-0000-0000-0000-000000000001",
        email: "owner@store.kr",
        phoneE164: "+82-10-1234-5678",
        kakaoOptInAt: new Date("2026-12-01T00:00:00Z"),
      },
      payload: {
        code: "SP_PENDING",
        vars: { store: "코튼샵", count: 4, url: "https://sp.example.com/a/secret_tok" },
      },
    });

    expect(res).toEqual({ provider: "solapi", providerMsgId: "MSG-100", status: "sent" });
    const joined = logs.join("");
    expect(joined).not.toContain("12345678");
    expect(joined).not.toContain("secret_tok");
    expect(joined).not.toContain("owner@store.kr");
  });

  it("falls back to email magic-link when template is unapproved or seller has no Kakao opt-in", async () => {
    const emailCalls: string[] = [];
    const emailDispatcher: EmailFallbackDispatcher = {
      sendEmail: async (p) => {
        emailCalls.push(p.templateCode);
        return { messageId: "EM-1" };
      },
    };
    const solapi = new SolapiClient({
      apiKey: "k",
      apiSecret: "s",
      senderKey: "pf",
      templateIds: {}, // unapproved templates
      logger: silentLogger(),
    });

    const sender = new HybridNotificationSender({
      solapi,
      emailDispatcher,
      logger: silentLogger(),
    });

    const res = await sender.send({
      recipient: {
        tenantId: "00000000-0000-0000-0000-000000000001",
        email: "owner@store.kr",
        phoneE164: "+821012345678",
        kakaoOptInAt: new Date("2026-12-01T00:00:00Z"),
      },
      payload: {
        code: "SP_DIGEST",
        vars: {
          store: "코튼샵",
          date: "2026-12-05",
          orders: 5,
          revenue: "150,000원",
          unanswered: 1,
          url: "https://sp.example.com/dashboard",
        },
      },
    });

    expect(res).toEqual({ provider: "email_fallback", providerMsgId: "EM-1", status: "sent" });
    expect(emailCalls).toEqual(["SP_DIGEST"]);
  });

  it("maps HTTP 429 and timeouts cleanly", async () => {
    const rateClient = new SolapiClient({
      apiKey: "k",
      apiSecret: "s",
      senderKey: "pf",
      templateIds: { SP_PENDING: "T1" },
      fetchFn: vi.fn(async () => new Response("{}", { status: 429 })) as unknown as typeof fetch,
      logger: silentLogger(),
    });
    await expect(
      rateClient.sendAlimTalk({
        toPhoneE164: "+821012345678",
        payload: { code: "SP_PENDING", vars: { store: "S", count: 1, url: "https://x.test/a/t" } },
      }),
    ).rejects.toBeInstanceOf(RateLimitError);

    const abortClient = new SolapiClient({
      apiKey: "k",
      apiSecret: "s",
      senderKey: "pf",
      templateIds: { SP_PENDING: "T1" },
      timeoutMs: 10,
      fetchFn: vi.fn((_u, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }) as unknown as typeof fetch,
      logger: silentLogger(),
    });
    await expect(
      abortClient.sendAlimTalk({
        toPhoneE164: "+821012345678",
        payload: { code: "SP_PENDING", vars: { store: "S", count: 1, url: "https://x.test/a/t" } },
      }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });
});
