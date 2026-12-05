import { z } from "zod";

export const DigestMetricsSchema = z.object({
  digestDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ordersCount: z.number().int().nonnegative(),
  revenueKrw: z.number().int().nonnegative(),
  cancelsCount: z.number().int().nonnegative(),
  returnsCount: z.number().int().nonnegative(),
  unansweredCount: z.number().int().nonnegative(),
  oldestUnansweredHours: z.number().int().nonnegative(),
});

export type DigestMetrics = z.infer<typeof DigestMetricsSchema>;

export interface DigestTextGenerator {
  generateDigestText(params: { storeName: string; metrics: DigestMetrics }): Promise<{
    summaryText: string;
    model: string;
    tokensIn: number;
    tokensOut: number;
    estCostUsd: number;
  }>;
}

export function formatKrw(amountKrw: number): string {
  return `${new Intl.NumberFormat("ko-KR").format(amountKrw)}원`;
}

export function buildFixedDigestSummary(storeName: string, metrics: DigestMetrics): string {
  const m = DigestMetricsSchema.parse(metrics);
  const parts = [
    `${storeName}의 ${m.digestDate} 주문은 ${m.ordersCount}건(매출 ${formatKrw(m.revenueKrw)})입니다.`,
    `취소 ${m.cancelsCount}건, 반품 ${m.returnsCount}건이 접수되었습니다.`,
  ];
  if (m.unansweredCount > 0) {
    parts.push(
      `미답변 문의는 ${m.unansweredCount}건이며 가장 오래된 문의는 ${m.oldestUnansweredHours}시간 경과했습니다.`,
    );
  } else {
    parts.push(`현재 미답변 문의는 ${m.unansweredCount}건입니다.`);
  }
  return parts.join(" ");
}

/**
 * Checks that every number mentioned in LLM digest copy exists verbatim in SQL metrics
 * or the digest date parts (SPEC.md section 6.4).
 */
export function verifyDigestNumbers(text: string, metrics: DigestMetrics): boolean {
  const normalized = text.replace(/(\d),(?=\d{3}\b)/g, "$1");
  const matches = normalized.match(/\d+(?:\.\d+)?/g);
  if (!matches || matches.length === 0) {
    return false;
  }

  const [yearStr, monthStr, dayStr] = metrics.digestDate.split("-");
  const allowed = new Set<number>([
    Number(yearStr),
    Number(monthStr),
    Number(dayStr),
    metrics.ordersCount,
    metrics.revenueKrw,
    metrics.cancelsCount,
    metrics.returnsCount,
    metrics.unansweredCount,
    metrics.oldestUnansweredHours,
  ]);

  return matches.every((token) => allowed.has(Number(token)));
}

export async function generateSafeDigestSummary(params: {
  storeName: string;
  metrics: DigestMetrics;
  llmEnabled: boolean;
  generator?: DigestTextGenerator | null;
}): Promise<{
  summaryText: string;
  usedFallbackTemplate: boolean;
  llmUsage?: {
    model: string;
    tokensIn: number;
    tokensOut: number;
    estCostUsd: number;
  };
}> {
  const fixed = buildFixedDigestSummary(params.storeName, params.metrics);
  if (!params.llmEnabled || !params.generator) {
    return { summaryText: fixed, usedFallbackTemplate: true };
  }

  try {
    const generated = await params.generator.generateDigestText({
      storeName: params.storeName,
      metrics: params.metrics,
    });
    const trimmed = generated.summaryText.trim();
    if (!trimmed || !verifyDigestNumbers(trimmed, params.metrics)) {
      return {
        summaryText: fixed,
        usedFallbackTemplate: true,
        llmUsage: {
          model: generated.model,
          tokensIn: generated.tokensIn,
          tokensOut: generated.tokensOut,
          estCostUsd: generated.estCostUsd,
        },
      };
    }
    return {
      summaryText: trimmed,
      usedFallbackTemplate: false,
      llmUsage: {
        model: generated.model,
        tokensIn: generated.tokensIn,
        tokensOut: generated.tokensOut,
        estCostUsd: generated.estCostUsd,
      },
    };
  } catch {
    return { summaryText: fixed, usedFallbackTemplate: true };
  }
}
