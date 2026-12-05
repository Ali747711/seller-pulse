export const DEFAULT_VERTEX_MODEL = "gemini-3.8-flash";
export const FALLBACK_VERTEX_MODEL = "gemini-3.5-flash";
export const DEFAULT_VERTEX_LOCATION = "asia-northeast1";
export const DEFAULT_LLM_DAILY_USD_CAP = 2.0;
export const DEFAULT_LLM_GLOBAL_DAILY_USD_CAP = 5.0;
export const DEFAULT_DAILY_DRAFT_CAP = 50;

/**
 * Computes estimated Vertex AI cost in USD per docs/COSTS.md section 3 & SPEC.md 3.4.
 * Non-global gemini-3.8-flash: $0.825/1M in, $4.125/1M out through 2026-12-31;
 * $1.65/1M in, $8.25/1M out from 2027-01-01.
 */
export function estimateVertexCostUsd(params: {
  model: string;
  tokensIn: number;
  tokensOut: number;
  at?: Date;
}): number {
  const at = params.at ?? new Date();
  const is2027OrLater = at.getUTCFullYear() >= 2027;
  const inPerMillion = is2027OrLater ? 1.65 : 0.825;
  const outPerMillion = is2027OrLater ? 8.25 : 4.125;

  const cost =
    (Math.max(0, params.tokensIn) / 1_000_000) * inPerMillion +
    (Math.max(0, params.tokensOut) / 1_000_000) * outPerMillion;

  return Number(cost.toFixed(6));
}
