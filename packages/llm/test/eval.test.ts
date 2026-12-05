import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadEvalCases, runKoEval } from "../src/eval.js";

describe("evals/ko-cs 30-case dataset", () => {
  it("passes all 30 Korean CS cases through offline scrubber, prompt builder, and risk-flag checks", async () => {
    const casesPath = resolve(import.meta.dirname, "../../../evals/ko-cs/cases.json");
    const cases = loadEvalCases(casesPath);
    expect(cases).toHaveLength(30);

    const report = await runKoEval(cases);
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(30);
  });
});
