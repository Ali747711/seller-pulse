# AGENTS.md: Seller Pulse

Instructions for an AI coding agent working in this repository. Read this file first. Then read the docs in the order in section 1.

## 0. What this project is

Seller Pulse syncs a Korean online seller's Naver Smart Store and Coupang WING orders and customer inquiries every hour. It drafts Korean replies with Gemini. The seller approves each reply on a web page before anything is sent. It also sends a morning digest over KakaoTalk AlimTalk. It runs on Google Cloud in Seoul (`asia-northeast3`). Gemini calls go to `asia-northeast1` (Tokyo).

The product never sends a reply to a buyer without a seller's explicit approval click. This rule has no exceptions in the MVP.

## 1. Read first (in this order)

| Order | File | Read it for | Read it when |
|---|---|---|---|
| 1 | `docs/SPEC.md` | Scope, hard constraints, architecture, data model (DDL), flows, security and PIPA, open items U1 to U12 | Always, in full, before writing code |
| 2 | `docs/INTEGRATIONS.md` | Naver and Coupang auth, endpoints, limits, error maps, client layout | Before touching `packages/naver` or `packages/coupang` |
| 3 | `docs/COSTS.md` | Prices, caps, runtime limits | Before changing infrastructure, job limits or LLM usage |
| 4 | `docs/BUILD-PLAN.md` | Stack, repo layout, sprint days, CI/CD, roadmap | Before starting a sprint day |
| 5 | `docs/SETUP.md` | Day-one `gcloud` steps | Before any cloud command |

When two files disagree, `docs/SPEC.md` wins for behaviour and data. `docs/INTEGRATIONS.md` wins for marketplace API details. `docs/COSTS.md` wins for limits and prices. Report the disagreement to the owner. Do not silently pick one.

## 2. Evidence tags

Every claim in the docs carries one of these tags. Follow them.

| Tag | Meaning | What you may do |
|---|---|---|
| `[VERIFIED]` | Read in an official source (URL given) | Build on it. Re-check the URL if more than 30 days have passed. |
| `[SECONDARY]` | From a non-official source | Build on it, but log a note if it affects behaviour. |
| `[ESTIMATE]` | Computed or assumed | Treat as a default. Replace with a measured value when you have one. |
| `[UNVERIFIED]` | Not confirmed | Do not build irreversible behaviour on it. See section 6. |
| `[DECISION]` | A choice made by the spec | Follow it. Change only with the owner's approval. |

When you add a fact to a doc, add a tag and a URL. Never invent a number. If you do not know a value, write `[UNVERIFIED]` and add an item to `SPEC.md` section 12.

## 3. Conventions

### 3.1 Code

| Rule | Detail |
|---|---|
| Language | TypeScript, strict mode, Node.js LTS. Stack in `docs/BUILD-PLAN.md` section 1. |
| Layout | As in `docs/BUILD-PLAN.md` section 2. Layering rules in that section are mandatory. |
| SQL | Hand-written, in `packages/db/migrations/NNNN_name.sql`. Forward-only. No edits to a migration that has been merged. |
| Validation | Every external input (HTTP body, marketplace response, LLM output) is parsed with a `zod` schema before use. |
| Errors | Throw typed errors from `packages/core`. Map marketplace errors with the tables in `docs/INTEGRATIONS.md` sections 1.8 and 2.6. |
| Dependencies | Add a dependency only when the standard library or an existing dependency cannot do the job. Pin versions. |
| Comments | Explain why, not what. |

### 3.2 Data

| Rule | Detail |
|---|---|
| Timestamps | Store UTC in `timestamptz`. Convert to Asia/Seoul only in user-facing text and cron schedules. |
| Money | Integer KRW. Never floats. LLM and cloud costs in USD are stored as `numeric` with the unit in the column name. |
| IDs | `uuid` for our rows. Marketplace ids are stored as `text` next to the platform name. |
| Tenant | Every business table has `tenant_id uuid NOT NULL` and a forced RLS policy (`docs/SPEC.md` section 4). A new table without RLS must not merge. |
| Tenant context | Every database call outside `sp_list_active_tenants()` runs inside `withTenant(tenantId, fn)`. No other code path may query business tables. |
| Personal data | Do not store buyer name, phone number or address. Mappers drop those fields (`docs/SPEC.md` section 8.2). |

### 3.3 Idempotency

| Rule | Detail |
|---|---|
| Every job step | Safe to run twice. Write a test that runs it twice and compares database state. |
| Upserts | Use `INSERT ... ON CONFLICT` on the natural key declared in the DDL in `docs/SPEC.md` section 5.2 (for example `UNIQUE (channel_account_id, kind, platform_inquiry_id)` on `inquiries`). |
| Sending a reply | Lock the inquiry row, insert into `sent_replies` (unique on `inquiry_id`), re-check the inquiry is unanswered on the marketplace, then send (`docs/SPEC.md` section 6.3). |
| Notifications | Check `notification_log` before sending. |

### 3.4 Secrets and logs

| Rule | Detail |
|---|---|
| Secrets in the repo | Never. No keys, tokens, passwords, `.env` files with real values. `gitleaks` runs in CI. |
| Seller credentials | Only in Secret Manager, one secret per channel account, referenced by `secret_ref`. Only `packages/secrets` touches Secret Manager. |
| Logs | JSON through `packages/observability`. Fields listed in `docs/SPEC.md` section 3.8. Never log request or response bodies, inquiry text, drafts, names, phones, addresses, tokens or secrets. Tenants are logged as `tenant_hash`. |
| LLM input | Always passes through the scrubber in `packages/llm` first (`docs/SPEC.md` section 8.4). |

### 3.5 User-facing text

| Rule | Detail |
|---|---|
| Language | Korean for everything a seller sees (pages, AlimTalk, emails). Polite register (해요체 or 합쇼체, one per product, choose in the first UI commit and record it in `docs/SPEC.md`). |
| Code, docs, logs, commit messages | English. |
| Strings | Keep in one file per app (`apps/api/src/i18n/ko.ts`). No Korean text inside business logic. |
| AlimTalk | Only the four templates in `docs/SPEC.md` section 3.7. A new template needs Kakao review, so ask the owner first. |

### 3.6 Tests

| Rule | Detail |
|---|---|
| Required | Unit tests for mappers, signatures, scrubber, state transitions. Isolation tests. Contract tests on recorded fixtures. Idempotency tests. |
| Fixtures | Under `packages/<name>/fixtures/`. Remove personal data before commit. Fixtures from real accounts must be scrubbed by a script, not by hand. |
| Live tests | Behind `pnpm test:live`. Never run in CI. They need real credentials from the owner. |
| Before commit | `pnpm lint && pnpm typecheck && pnpm test` all pass. |

### 3.7 Git

| Rule | Detail |
|---|---|
| Branches | `main` is deployable. Work on `feat/<topic>` or `fix/<topic>`. |
| Commits | Small, one concern each. Message format `area: change` (example `naver: add token cache`). |
| Merge | A merge to `main` deploys to production through Cloud Build. Do not merge with failing checks. |

## 4. Build order

Follow `docs/BUILD-PLAN.md` section 3 day by day. Summary:

| Day | Work | Read before starting |
|---|---|---|
| 1 | Run `docs/SETUP.md`, repo skeleton, CI, hello-world deploy, Vertex smoke test | `docs/SETUP.md` |
| 2 | Migrations, RLS, `withTenant`, isolation tests, overseas-processing notice | `docs/SPEC.md` sections 4, 5, 8 |
| 3 | `packages/naver`: signature, token, rate limiter, fixtures | `docs/INTEGRATIONS.md` section 1 |
| 4 | Naver orders and inquiries sync | `docs/INTEGRATIONS.md` sections 1.3 to 1.4 |
| 5 | `packages/coupang`: HMAC, orders, product inquiries | `docs/INTEGRATIONS.md` section 2 |
| 6 | `sp-sync` job, Scheduler, `sync_runs`, observability | `docs/SPEC.md` section 6.2 |
| 7 | LLM drafting, scrubber, risk flags, 30-case Korean eval | `docs/SPEC.md` sections 3.4, 8.4 |
| 8 | Approval pages, tokens, send with idempotency | `docs/SPEC.md` section 6.3 |
| 9 | AlimTalk notifications, digest job | `docs/SPEC.md` sections 3.7, 6.4 |
| 10 | Onboarding UI, consents, housekeeping, hardening, pilot runbook | `docs/SPEC.md` sections 6.1, 8.7, 8.8 |

Rules for the order:

1. Finish a day's "Done when" check (in `docs/BUILD-PLAN.md`) before starting the next day.
2. Do not build week 3 to 12 roadmap items during the sprint.
3. If a day's `[UNVERIFIED]` dependency is not resolved (section 6), build the part that does not depend on it, and tell the owner.

## 5. Commands

These scripts must exist after day 1. Create them if missing.

| Command | Purpose |
|---|---|
| `pnpm install --frozen-lockfile` | Install |
| `docker compose up -d postgres` | Local Postgres 16 on port 5432 |
| `pnpm db:migrate` | Apply migrations to `DATABASE_URL` of the local database |
| `pnpm lint` | ESLint and Prettier check |
| `pnpm typecheck` | `tsc --noEmit` for all packages |
| `pnpm test` | Unit and database tests (Vitest, Postgres container) |
| `pnpm test:live` | Live marketplace tests. Owner credentials needed. Never in CI. |
| `pnpm eval:ko` | Korean reply eval over `evals/ko-cs` |
| `pnpm build` | Compile all packages and apps |
| `python3 scripts/cost-model.py` | Recompute the cost table in `docs/COSTS.md` section 2.1 |

Local development uses Docker Compose Postgres and recorded fixtures. It never calls GCP, Naver, Coupang, Vertex or Solapi unless a live test is run on purpose.

## 6. Stop and ask the owner

Stop work on the affected part and ask before doing any of these:

| Trigger | Why |
|---|---|
| A dependency on an `[UNVERIFIED]` item (`docs/SPEC.md` section 12) that the build needs to proceed | The spec says the fact is not confirmed. |
| Enabling any automatic sending of replies | Violates the approval rule. |
| Changing billing, budgets, spend caps, quotas, or upgrading the GCP account | Costs money. Owner action (`docs/SETUP.md`). |
| Creating, deleting or recreating the static egress IP or the NAT | Every seller's allow-list depends on it. |
| Changing the Vertex region, model, or enabling the `global` endpoint | PIPA cross-border text and price depend on it. |
| Writing or changing legal text (terms, privacy policy, DPA, consent wording, overseas notice) | Needs counsel (`docs/SPEC.md` U10). |
| Storing a new kind of personal data, or lengthening a retention period | PIPA scope (`docs/SPEC.md` section 8). |
| Adding a Kakao template, sending any real message to a person, or emailing anyone | External and visible. |
| Using a real seller credential in any environment other than the pilot flow | Credential handling. |
| Calling a marketplace write endpoint in a live test | It affects a real store. |
| Any action that deletes data or cloud resources | Not reversible. |
| Spending that is not in `docs/COSTS.md` (new paid service, bigger instance) | Budget. |

How to ask: write the question, the options, and your recommendation in one message. Then continue with work that does not depend on the answer.

## 7. Definition of done

A change is done when all of these are true:

- [ ] `pnpm lint && pnpm typecheck && pnpm test` pass.
- [ ] New code has tests for success, failure and running twice.
- [ ] New tables have `tenant_id`, forced RLS and an isolation test.
- [ ] No new log line contains personal data or a secret.
- [ ] Marketplace and LLM calls have timeouts (10 s and 60 s) and handle 429.
- [ ] Docs changed in the same commit when behaviour, data model, limits or costs changed. New facts carry a tag and a URL.
- [ ] Anything that needs the owner is listed in the pull request description.

A sprint day is done when its "Done when" cell in `docs/BUILD-PLAN.md` section 3 is true and demonstrated by a command or a test, not by reading the code.

## 8. Open items

The full list is `docs/SPEC.md` section 12. Short form:

| ID | Item | Needed by |
|---|---|---|
| U1 | Can a free-trial account call Vertex? (SETUP step 12) | Day 7 |
| U2 | Does the Seoul endpoint serve `gemini-3.8-flash`? | Day 7 |
| U3 | Korean reply quality of `gemini-3.8-flash` vs `gemini-3.5-flash` | Day 7 |
| U4 | Does Naver allow a third-party SaaS to use a seller's own My Store credentials? | Before the first pilot |
| U5 | Does AlimTalk sender registration need a business registration number? | Day 9 |
| U6 | Coupang product-inquiry reply length limit | Day 8 |
| U7 | Coupang call-center inquiry query parameters | Phase 2 |
| U8 | Cloud SQL Seoul SSD storage price | Day 1 |
| U9 | Cloud NAT billing for Cloud Run Direct VPC instances | Month 1 |
| U10 | Legal retention and breach-notice periods | Before the first paying seller |
| U11 | GitHub Actions free minutes for private repos | Day 1 |
| U12 | Naver access-token `expires_in` | Day 3 |

When you resolve an item, edit its row in `docs/SPEC.md` section 12 (result, source URL, date) and change tags in the other docs from `[UNVERIFIED]` to `[VERIFIED]`.

## 9. Key facts to keep in mind

- The $300 trial credit does **not** pay for Vertex AI for accounts that signed up or upgraded on or after 2026-11-16. Gemini cost is a card cost. `docs/COSTS.md` section 1.
- `gemini-2.5-flash` was retired on 2026-10-20. The chosen model is `gemini-3.8-flash` at `asia-northeast1`. Prompts are processed in Japan, so the privacy notice must say so. `docs/SPEC.md` sections 3.4 and 8.5.
- Naver and Coupang only accept calls from allow-listed IPs. All outbound traffic leaves through one static NAT address. `docs/SETUP.md` step 8.
- Naver solution registration (path B) is limited to domestic corporations. The MVP uses the seller's own "My Store" credentials (path A), which has an unresolved terms question (U4). `docs/INTEGRATIONS.md` section 1.1.
- Rate limits: Naver about 2 requests per second per API, Coupang 5 requests per second per vendor. `docs/INTEGRATIONS.md` sections 1.7 and 2.5.
- Seoul prices in `docs/COSTS.md` come from secondary sources republishing Google's billing catalog. Compare with the first real bill.
