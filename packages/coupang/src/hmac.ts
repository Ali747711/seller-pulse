import { createHmac } from "node:crypto";

export const COUPANG_BASE_URL = "https://api-gateway.coupang.com";
export const DEFAULT_COUPANG_TIMEOUT_MS = 10_000;

/**
 * Formats a Date in GMT as `yyMMddTHHmmssZ` per Coupang WING Open API docs.
 */
export function formatSignedDateGmt(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = String(date.getUTCFullYear()).slice(-2);
  return `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

export function buildCoupangSignature(
  secretKey: string,
  signedDate: string,
  method: string,
  path: string,
  query: string,
): string {
  const message = `${signedDate}${method.toUpperCase()}${path}${query}`;
  return createHmac("sha256", secretKey).update(message).digest("hex");
}

export function buildCoupangAuthorizationHeader(params: {
  accessKey: string;
  secretKey: string;
  method: string;
  path: string;
  query?: string;
  date?: Date;
}): string {
  const signedDate = formatSignedDateGmt(params.date ?? new Date());
  const query = params.query ?? "";
  const signature = buildCoupangSignature(
    params.secretKey,
    signedDate,
    params.method,
    params.path,
    query,
  );
  return `CEA algorithm=HmacSHA256, access-key=${params.accessKey}, signed-date=${signedDate}, signature=${signature}`;
}
