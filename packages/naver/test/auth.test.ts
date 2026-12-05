import { AuthError, IpNotAllowedError, ValidationError } from "@seller-pulse/core";
import { describe, expect, it, vi } from "vitest";
import { NaverTokenCache, naverClientSecretSign, requestNaverToken } from "../src/auth.js";

describe("naverClientSecretSign", () => {
  it("matches the official Naver Commerce API documentation test vector", () => {
    // Source: https://apicenter.commerce.naver.com/docs/auth
    const sign = naverClientSecretSign(
      "aaaabbbbcccc",
      "$2a$10$abcdefghijklmnopqrstuv",
      1643961623299,
    );
    expect(sign).toBe(
      "JDJhJDEwJGFiY2RlZmdoaWprbG1ub3BxcnN0dXVCVldZSk42T0VPdEx1OFY0cDQxa2IuTnpVaUEzbmsy",
    );
  });
});

describe("NaverTokenCache", () => {
  it("caches tokens until 60 seconds before expiry", () => {
    const cache = new NaverTokenCache();
    const creds = { clientId: "cid", clientSecret: "$2a$10$abcdefghijklmnopqrstuv" };

    cache.set(creds, { access_token: "tok-1", expires_in: 3600, token_type: "Bearer" }, 1_000_000);

    // Still valid 61s before expiry
    expect(cache.get(creds, 1_000_000 + 3539 * 1000)).toBe("tok-1");
    // Expired at 60s before expiry
    expect(cache.get(creds, 1_000_000 + 3540 * 1000)).toBeNull();
  });
});

describe("requestNaverToken", () => {
  const creds = {
    clientId: "aaaabbbbcccc",
    clientSecret: "$2a$10$abcdefghijklmnopqrstuv",
  };

  it("posts urlencoded credentials and validates token response", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe("POST");
      expect(init?.headers).toEqual({ "content-type": "application/x-www-form-urlencoded" });
      const bodyStr = String(init?.body);
      const params = new URLSearchParams(bodyStr);
      expect(params.get("grant_type")).toBe("client_credentials");
      expect(params.get("type")).toBe("SELF");
      expect(params.get("client_id")).toBe("aaaabbbbcccc");
      expect(params.get("timestamp")).toBe("1643961623299");
      expect(params.get("client_secret_sign")).toBe(
        "JDJhJDEwJGFiY2RlZmdoaWprbG1ub3BxcnN0dXVCVldZSk42T0VPdEx1OFY0cDQxa2IuTnpVaUEzbmsy",
      );
      return new Response(
        JSON.stringify({ access_token: "real-tok", expires_in: 10800, token_type: "Bearer" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const token = await requestNaverToken(creds, {
      fetchFn: fetchMock as typeof fetch,
      nowMs: () => 1643961623299,
    });
    expect(token.access_token).toBe("real-tok");
    expect(token.expires_in).toBe(10800);
  });

  it("maps 403 GW.IP_NOT_ALLOWED to IpNotAllowedError and 400 to AuthError", async () => {
    const ipDeniedFetch = vi.fn(
      async () => new Response(JSON.stringify({ code: "GW.IP_NOT_ALLOWED" }), { status: 403 }),
    );
    await expect(
      requestNaverToken(creds, { fetchFn: ipDeniedFetch as typeof fetch }),
    ).rejects.toThrow(IpNotAllowedError);

    const badSigFetch = vi.fn(
      async () => new Response(JSON.stringify({ code: "INVALID_REQUEST" }), { status: 400 }),
    );
    await expect(
      requestNaverToken(creds, { fetchFn: badSigFetch as typeof fetch }),
    ).rejects.toThrow(AuthError);
  });

  it("rejects malformed token JSON with ValidationError", async () => {
    const badJsonFetch = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    await expect(
      requestNaverToken(creds, { fetchFn: badJsonFetch as typeof fetch }),
    ).rejects.toThrow(ValidationError);
  });
});
