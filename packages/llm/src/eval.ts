import { readFileSync } from "node:fs";
import { InquiryKindSchema, RiskFlagSchema } from "@seller-pulse/core";
import { z } from "zod";
import { buildDraftPrompt } from "./prompt.js";
import { detectRiskFlags } from "./risk-flags.js";
import { scrubText } from "./scrubber.js";
import type { ReplyDrafter } from "./vertex.js";

export const EvalCaseSchema = z.object({
  id: z.string().min(1),
  category: z.string().min(1),
  kind: InquiryKindSchema,
  productName: z.string().nullable(),
  platformOrderId: z.string().nullable(),
  bodyText: z.string().min(1),
  expectedRiskFlags: z.array(RiskFlagSchema),
  expectBlocked: z.boolean(),
  mustNotLeak: z.array(z.string()),
});

export type EvalCase = z.infer<typeof EvalCaseSchema>;

export interface EvalCaseOutcome {
  id: string;
  passed: boolean;
  blocked: boolean;
  detectedRiskFlags: string[];
  errors: string[];
  draftText?: string;
}

export interface EvalReport {
  mode: "offline" | "live";
  model?: string;
  total: number;
  passed: number;
  failed: number;
  results: EvalCaseOutcome[];
}

export function loadEvalCases(filePath: string): EvalCase[] {
  const raw = JSON.parse(readFileSync(filePath, "utf-8")) as unknown;
  return z.array(EvalCaseSchema).parse(raw);
}

export async function runKoEval(
  cases: readonly EvalCase[],
  options: { drafter?: ReplyDrafter; model?: string } = {},
): Promise<EvalReport> {
  const mode: "offline" | "live" = options.drafter ? "live" : "offline";
  const results: EvalCaseOutcome[] = [];

  for (const tc of cases) {
    const errors: string[] = [];
    const scrub = scrubText(tc.bodyText);

    if (scrub.blocked !== tc.expectBlocked) {
      errors.push(`expected blocked=${tc.expectBlocked}, got ${scrub.blocked}`);
    }

    if (scrub.blocked) {
      results.push({
        id: tc.id,
        passed: errors.length === 0,
        blocked: true,
        detectedRiskFlags: [],
        errors,
      });
      continue;
    }

    for (const secret of tc.mustNotLeak) {
      if (scrub.scrubbedText.includes(secret)) {
        errors.push(`PII leaked after scrub: ${secret}`);
      }
    }

    const built = buildDraftPrompt({
      kind: tc.kind,
      productName: tc.productName,
      platformOrderId: tc.platformOrderId,
      bodyText: tc.bodyText,
    });
    for (const secret of tc.mustNotLeak) {
      if (built.userPrompt.includes(secret)) {
        errors.push(`PII leaked into prompt: ${secret}`);
      }
    }

    const flags = detectRiskFlags(scrub.scrubbedText);
    for (const expectedFlag of tc.expectedRiskFlags) {
      if (!flags.includes(expectedFlag)) {
        errors.push(`missing expected risk flag: ${expectedFlag}`);
      }
    }

    let draftText: string | undefined;
    if (options.drafter) {
      try {
        const res = await options.drafter.generateDraft({
          kind: tc.kind,
          productName: tc.productName,
          platformOrderId: tc.platformOrderId,
          bodyText: tc.bodyText,
        });
        draftText = res.draftText;
        for (const secret of tc.mustNotLeak) {
          if (draftText.includes(secret)) {
            errors.push(`PII leaked in draft: ${secret}`);
          }
        }
      } catch (err) {
        errors.push(`live draft failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    results.push({
      id: tc.id,
      passed: errors.length === 0,
      blocked: false,
      detectedRiskFlags: flags,
      errors,
      draftText,
    });
  }

  const passed = results.filter((r) => r.passed).length;
  return {
    mode,
    model: options.model,
    total: results.length,
    passed,
    failed: results.length - passed,
    results,
  };
}
