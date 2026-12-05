import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEvalCases, runKoEval } from "./eval.js";
import { DEFAULT_VERTEX_MODEL } from "./pricing.js";
import { VertexGeminiClient } from "./vertex.js";

async function main(): Promise<void> {
  const here = dirname(fileURLToPath(import.meta.url));
  const casesPath = resolve(here, "../../../evals/ko-cs/cases.json");
  const cases = loadEvalCases(casesPath);

  const live = process.env["VERTEX_LIVE"] === "1";
  const model = process.env["VERTEX_MODEL"] ?? DEFAULT_VERTEX_MODEL;
  const drafter = live ? new VertexGeminiClient({ model }) : undefined;

  const report = await runKoEval(cases, { drafter, model: live ? model : undefined });
  console.log(
    JSON.stringify(
      {
        mode: report.mode,
        model: report.model ?? "offline-structural",
        total: report.total,
        passed: report.passed,
        failed: report.failed,
      },
      null,
      2,
    ),
  );

  if (report.failed > 0) {
    for (const r of report.results.filter((x) => !x.passed)) {
      console.error(`${r.id}: ${r.errors.join("; ")}`);
    }
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
