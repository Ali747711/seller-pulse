# Korean CS Reply Eval v1

Date: 2026-12-06 (Asia/Seoul)
Dataset: `evals/ko-cs/cases.json` (30 cases)
Runner: `pnpm eval:ko` (`packages/llm/src/eval-cli.ts`)

## 1. Offline Structural Eval Results (Completed at $0.00)

- **Mode**: `offline-structural` (`VERTEX_LIVE` unset)
- **Cases evaluated**: `30 / 30` passed (`0` failed)
- **Verified**:
  - Resident registration number detection blocked `cs-30` before prompt construction.
  - PII scrubbing removed phone numbers, emails, and Korean street/apartment addresses across all PII cases while preserving order IDs (`2026120500010001`, `310001001`), tracking numbers (`680012345678`), prices, and product dimensions (`가로 30cm 세로 20cm`).
  - Deterministic risk-flag tagging (`refund`, `legal`, `complaint`, `medical`, `unknown_policy`) matched all expected cases.

## 2. Live Vertex Model Comparison (`SPEC.md` U3 — Pending Owner Spend Decision)

Per the owner's `$0` card-spend decision (`docs/COSTS.md` section 1 & 3), live Vertex AI calls to `asia-northeast1` (`gemini-3.8-flash` vs `gemini-3.5-flash`) have **not** been executed yet.

- **Default pinned model**: `gemini-3.8-flash` (`VERTEX_LOCATION=asia-northeast1`, per `SPEC.md` section 3.4 `[DECISION]`).
- **How to run the live comparison later** (requires `GCP_PROJECT` and ADC credentials):
  ```bash
  pnpm build
  VERTEX_LIVE=1 GCP_PROJECT=seller-516816 VERTEX_MODEL=gemini-3.8-flash pnpm eval:ko
  VERTEX_LIVE=1 GCP_PROJECT=seller-516816 VERTEX_MODEL=gemini-3.5-flash pnpm eval:ko
  ```
- **Decision on `SPEC.md` U3**: `[UNVERIFIED]` pending live eval run; `gemini-3.8-flash` remains the configured default with `gemini-3.5-flash` as fallback.
