# Seller Pulse MVP: Build Plan

Written 2026-12-05 (Asia/Seoul). Tags are defined in `SPEC.md` section 0.1.

## 1. Stack decision

Recommendation: **TypeScript on Node.js, NestJS with the Fastify adapter, PostgreSQL.** `[DECISION]`

| Criterion | TypeScript + NestJS | Python + FastAPI |
|---|---|---|
| One language for API, jobs, approval pages | Yes | Yes |
| Types shared between API schemas, mappers and HTML templates | Strong (one `zod` schema is the type and the validator) | Pydantic is strong but templates are untyped |
| Naver signature (bcrypt) | `bcryptjs`, pure JavaScript | `bcrypt` |
| Coupang HMAC | `node:crypto`, no dependency | `hmac`, no dependency |
| Vertex AI client | Official Google Gen AI SDK for Node. The flag that selects the enterprise or Vertex mode in JS is `[UNVERIFIED]`. The REST call is verified (below). | Official SDK. Docs show `genai.Client(enterprise=True, project=..., location=...)`. `[VERIFIED]` https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations |
| Test and lint speed for an AI agent loop | Vitest, fast | pytest, fast |
| Structure that an AI agent follows without drift | NestJS modules enforce folder shape and dependency injection | FastAPI is looser. More conventions to write down. |
| Cost to Azamat | Fits an SWE who already ships TypeScript. `[ESTIMATE]` | Equal |

Where Python would win: heavy data analysis and notebooks. Not needed in the MVP.

Vertex REST call format `[VERIFIED]` https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations. The agent may wrap this directly if the SDK flag is unclear:

```bash
curl -X POST \
  -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  -H "Content-Type: application/json" \
  "https://asia-northeast1-aiplatform.googleapis.com/v1/projects/${PROJECT_ID}/locations/asia-northeast1/publishers/google/models/gemini-3.8-flash:generateContent" \
  -d '{"contents":{"role":"user","parts":{"text":"한 문장으로 인사해 주세요."}}}'
```

Library choices:

| Need | Choice |
|---|---|
| Runtime | Current Node.js LTS. Check the version with `node -v` and the release schedule at nodejs.org. `[UNVERIFIED]` exact version |
| Package manager | `pnpm` workspaces |
| HTTP framework | NestJS with `@nestjs/platform-fastify` |
| Database driver | `pg` (node-postgres). SQL written by hand. No ORM, because RLS needs `set_config` per transaction (`SPEC.md` section 4.1 rule 4). |
| Migrations | `node-pg-migrate` with plain SQL files |
| Validation | `zod` |
| Tests | `vitest`, `testcontainers` for Postgres |
| Lint and format | `eslint`, `prettier`, `typescript` strict mode |
| HTML for approval pages | Server-rendered, `eta` templates, a small CSS file, no client framework. HTMX is optional. |
| Logging | `pino`, JSON to stdout |
| Secrets client | `@google-cloud/secret-manager` |
| LLM | `@google/genai` or direct REST (section above) |
| AlimTalk | Solapi REST API (https://solapi.com/developers). Auth scheme `[UNVERIFIED]`, read the doc on sprint day 9. |
| Secret scan | `gitleaks` in pre-commit and CI |

## 2. Repository layout

Repo name: `seller-pulse`. Single repo, pnpm workspaces. `[DECISION]`

```text
seller-pulse/
├─ AGENTS.md                      # rules for the AI agent (read first)
├─ docs/
│  ├─ SPEC.md
│  ├─ INTEGRATIONS.md
│  ├─ COSTS.md
│  ├─ BUILD-PLAN.md
│  ├─ SETUP.md
│  ├─ legal/overseas-processing.md   # create in sprint day 2
│  └─ runbooks/
│     ├─ onboarding-naver.md
│     ├─ onboarding-coupang.md
│     ├─ incident.md
│     └─ restore-backup.md
├─ apps/
│  ├─ api/                        # NestJS service: web UI, REST, approval pages, hooks
│  │  ├─ src/
│  │  │  ├─ main.ts
│  │  │  ├─ auth/                 # magic link, session cookie
│  │  │  ├─ tenants/
│  │  │  ├─ onboarding/           # consent, credential validation
│  │  │  ├─ approvals/            # /a/:token pages, approve, reject, send
│  │  │  ├─ dashboard/
│  │  │  ├─ hooks/                # Naver event hook receiver (phase 3)
│  │  │  └─ views/                # eta templates
│  │  └─ test/
│  └─ worker/                     # entrypoints for Cloud Run Jobs
│     └─ src/
│        ├─ sync.ts               # job sp-sync
│        ├─ digest.ts             # job sp-digest
│        ├─ housekeeping.ts       # job sp-housekeeping
│        └─ migrate.ts            # job sp-migrate
├─ packages/
│  ├─ core/                       # domain types, PlatformClient interface, state machine, zod schemas
│  ├─ db/
│  │  ├─ migrations/              # 0001_init.sql, 0002_rls.sql, ...
│  │  └─ src/                     # pool, withTenant(), queries
│  ├─ naver/                      # see INTEGRATIONS.md section 3
│  ├─ coupang/
│  ├─ llm/                        # Gemini wrapper, prompts/, scrubber, risk flags, eval harness
│  ├─ notify/                     # Solapi AlimTalk client, templates
│  ├─ secrets/                    # Secret Manager wrapper
│  └─ observability/              # pino logger, tenant hash, metrics helpers
├─ evals/
│  └─ ko-cs/                      # 30+ Korean inquiry cases with expected traits
├─ scripts/
│  ├─ cost-model.py
│  └─ dev-seed.ts
├─ infra/
│  ├─ cloudbuild.yaml
│  └─ artifact-cleanup.json
├─ .github/workflows/ci.yml
├─ Dockerfile                     # one image, command chooses api or job
├─ docker-compose.yml             # postgres 16 for local dev
├─ package.json
├─ pnpm-workspace.yaml
└─ tsconfig.base.json
```

Layering rules:

1. `packages/core` imports nothing from other packages.
2. `packages/naver` and `packages/coupang` import only `core` and `observability`.
3. `apps/*` may import any package. Packages never import from `apps`.
4. Only `packages/db` talks to Postgres. Only `packages/secrets` talks to Secret Manager. Only `packages/llm` talks to Vertex. Only `packages/notify` talks to Solapi.
5. One Docker image. `CMD` is `node apps/api/dist/main.js` for the service and `node apps/worker/dist/<job>.js` for jobs.

## 3. Two-week MVP sprint

Working days. Day 1 is the first working day after `SETUP.md` is approved. Weekends are buffer. `[ESTIMATE]` The plan assumes one developer working with an AI coding agent. Each day ends with the "Done when" check passing and a commit on `main`.

| Day | Build | Done when |
|---|---|---|
| 1 | Run `SETUP.md` in full: project, budgets, VPC, NAT, Cloud SQL, secrets, service accounts, Artifact Registry. Repo skeleton, `docker-compose.yml`, CI skeleton. Deploy hello-world `sp-api` and note the egress IP. Run the Vertex smoke test (SPEC U1, U2). | `curl https://<sp-api-url>/health` returns 200 from Cloud Run. A job prints the static egress IP seen by `https://api.ipify.org`. Smoke-test results written into `docs/runbooks/day1-results.md`. |
| 2 | `packages/db`: migrations for every table in SPEC section 5, RLS policies, `withTenant()`, `sp_list_active_tenants()`. Isolation test suite (SPEC 4.3). `docs/legal/overseas-processing.md`. | All six isolation tests pass in CI against a Postgres container. A seventh test asserts `sp_app` has `rolbypassrls = false` and is not a member of `cloudsqlsuperuser` (SETUP step 10). Migration `0001` creates roles `sp_migrator` and `sp_app` for the container and grants as in SETUP step 10. |
| 3 | `packages/naver`: signature, token, rate limiter, client, error mapping. Fixtures from one real call. Read the exact API group names in Commerce API Center and write `docs/runbooks/onboarding-naver.md`. | Unit tests for signature (fixed vector from the official docs), 401 retry, 429 stop. One real token obtained in a manual run. Token `expires_in` recorded (SPEC U12). |
| 4 | Naver orders and inquiries sync: `last-changed-statuses` paging, `product-orders/query`, `/v1/pay-user/inquiries`, `/v1/contents/qnas`. Mappers that drop personal data. Upserts. | Replaying fixtures twice yields the same row counts. A test asserts no mapped row contains name, phone or address fields. |
| 5 | `packages/coupang`: HMAC, client, ordersheets (5 statuses, paging), product inquiries. Mappers. Key-expiry logic. `docs/runbooks/onboarding-coupang.md`. | HMAC unit test with a fixed date. Fixtures replay twice gives identical counts. |
| 6 | `apps/worker/sync.ts`: fan-out over tenants, per-account `sync_runs`, cursors, failure isolation, Cloud Scheduler hourly job. Structured logs with tenant hash. | Deployed job runs hourly on a test tenant with fixtures replaced by a real account. A killed tenant run does not stop the others. |
| 7 | `packages/llm`: scrubber (30 fixtures), prompt v1, risk flags, Gemini wrapper, per-tenant caps, `llm_usage`. `evals/ko-cs` with 30 cases. Compare `gemini-3.8-flash` and `gemini-3.5-flash`. | Scrubber tests pass. Eval report in `docs/runbooks/eval-v1.md` with a chosen model. Decision on SPEC U3 recorded. |
| 8 | Approval flow: token mint and hash, `/a/:token` page, approve, edit, reject, send to Naver and Coupang, idempotency, `answered_elsewhere` mapping. | End-to-end test on a real test inquiry: draft appears, approve sends, the reply shows on the marketplace. Second approve click sends nothing. |
| 9 | `packages/notify`: Solapi client, templates `SP_PENDING`, `SP_DIGEST`, `SP_KEY_EXPIRY`, `SP_SYNC_FAIL`. Submit template review (start on day 6 if possible). `sp-digest` job and Scheduler 08:30. Digest metrics SQL and number check. | Digest rerun for the same date creates no second message. If templates are not approved, email magic link is the fallback and is tested. |
| 10 | Onboarding UI: terms, DPA, overseas notice, AlimTalk notice, credential forms, validation, IP instructions. `sp-housekeeping` (retention purge, key-expiry reminders). Alerts in Cloud Monitoring. Restore test of a Cloud SQL backup. Pilot runbook. | One pilot seller completes onboarding without help. Alerts fire on a forced failure. Backup restore succeeds. |

Sprint exit gate:

- [ ] 1 pilot seller connected to at least one marketplace.
- [ ] Hourly sync green for 24 hours.
- [ ] At least 10 real inquiries drafted and shown to the owner.
- [ ] No personal data in application logs (grep test on a day of logs).
- [ ] Budgets and spend caps from `COSTS.md` section 5 exist.
- [ ] Day-85 upgrade reminder is on the calendar.

Slip rules `[DECISION]`:

| If this slips | Then |
|---|---|
| AlimTalk templates not approved by day 9 | Ship with email magic link. Keep the interface so AlimTalk plugs in. |
| Coupang key not available (seller not selling, or the 24 h access delay) | Ship Naver first. Coupang goes to week 3. |
| Gemini Korean quality below the bar in the eval | Ship drafts only for inquiry categories that pass. Others show no draft. |
| Naver path A blocked by terms (SPEC U4) | Stop. Decide with the owner: Naver solution registration (needs a corporation) or Coupang only. |

## 4. CI/CD

`[DECISION]` GitHub Actions runs lint, types and tests on every pull request. Cloud Build builds and deploys on merge to `main`.

Reasons:

- Cloud Build has a verified free tier of 2,500 build-minutes per month. `[VERIFIED]` https://docs.cloud.google.com/free/docs/free-cloud-features
- GitHub Actions free minutes for private repos: `[UNVERIFIED]` (SPEC U11). If limited, move tests into Cloud Build too.
- Deploying from Cloud Build keeps GCP credentials inside GCP. No long-lived key in GitHub. No Workload Identity Federation setup in the first sprint.

### 4.1 `.github/workflows/ci.yml`

```yaml
name: ci
on:
  pull_request:
  push:
    branches: [main]
jobs:
  test:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        env: { POSTGRES_PASSWORD: postgres }
        ports: ["5432:5432"]
        options: >-
          --health-cmd "pg_isready -U postgres" --health-interval 5s --health-timeout 5s --health-retries 10
    env:
      DATABASE_URL: postgres://postgres:postgres@localhost:5432/postgres
    steps:
      - uses: actions/checkout@v7
        with: { fetch-depth: 0 }
      - uses: pnpm/action-setup@v6
      - uses: actions/setup-node@v7
        with: { node-version: lts/*, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - run: pnpm lint
      - run: pnpm build
      - run: pnpm typecheck
      - run: pnpm test
      - run: pnpm audit --prod
      - uses: gitleaks/gitleaks-action@v3
```

Action versions verified against latest GitHub releases on 2026-12-06 (`v7`, `v6`, `v7`, `v3`). `fetch-depth: 0` is required so `gitleaks-action` can diff commit ranges.

### 4.2 `infra/cloudbuild.yaml`

```yaml
substitutions:
  _REGION: asia-northeast3
  _REPO: sp-images
options:
  logging: CLOUD_LOGGING_ONLY
steps:
  - id: build
    name: gcr.io/cloud-builders/docker
    args: ["build", "-t", "${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/sp:$SHORT_SHA", "."]
  - id: push
    name: gcr.io/cloud-builders/docker
    args: ["push", "${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/sp:$SHORT_SHA"]
  - id: migrate
    name: gcr.io/google.com/cloudsdktool/cloud-sdk
    entrypoint: bash
    args:
      - -c
      - |
        gcloud run jobs update sp-migrate --region=${_REGION} \
          --image=${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/sp:$SHORT_SHA
        gcloud run jobs execute sp-migrate --region=${_REGION} --wait
  - id: deploy
    name: gcr.io/google.com/cloudsdktool/cloud-sdk
    entrypoint: bash
    args:
      - -c
      - |
        IMG=${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/sp:$SHORT_SHA
        gcloud run deploy sp-api --region=${_REGION} --image=$IMG
        for J in sp-sync sp-digest sp-housekeeping; do
          gcloud run jobs update $J --region=${_REGION} --image=$IMG
        done
images:
  - ${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/sp:$SHORT_SHA
```

Trigger creation is in `SETUP.md` step 14. The trigger runs as service account `sp-deployer`. When a user-specified service account is used, `logging: CLOUD_LOGGING_ONLY` is required. `[UNVERIFIED]` Confirm in the Cloud Build docs when you create the trigger.

Migration rule: migrations are forward-only and backward-compatible with the previous image, because the migration runs before the new service revision takes traffic. No column drops in the same release that stops using the column.

### 4.3 Dockerfile rules

- Multi-stage build. Final stage runs as a non-root user.
- One image for service and jobs.
- `NODE_ENV=production`. No dev dependencies in the final image.
- Image size under 400 MB so Artifact Registry stays near the free 0.5 GiB. Keep at most 5 tags (`infra/artifact-cleanup.json`).

## 5. Environment variables

| Name | Used by | Example |
|---|---|---|
| `APP_ENV` | all | `prod` |
| `GCP_PROJECT` | all | `seller-pulse-prod` |
| `DATABASE_URL` | local development and CI only | `postgres://postgres:postgres@localhost:5432/postgres`. Not used on Cloud Run. |
| `DB_HOST`, `DB_NAME`, `DB_USER` | all | `10.x.x.x`, `sellerpulse`, `sp_app` (`sp_migrator` for `sp-migrate`) |
| `DB_PASSWORD` | all | from Secret Manager (`db-app-password` or `db-migrator-password`) |
| `SESSION_SECRET`, `TOKEN_HMAC_SECRET` | `sp-api` (`TOKEN_HMAC_SECRET` also `sp-sync`) | from Secret Manager |
| `VERTEX_LOCATION` | `sp-sync`, `sp-digest` | `asia-northeast1` |
| `VERTEX_MODEL` | same | `gemini-3.8-flash` |
| `LLM_GLOBAL_DAILY_USD_CAP` | same | `5` |
| `SOLAPI_API_KEY`, `SOLAPI_API_SECRET`, `SOLAPI_SENDER_KEY` | `sp-sync`, `sp-digest` | from Secret Manager |
| `APPROVAL_TOKEN_TTL_HOURS` | `sp-api`, `sp-sync` | `24` |
| `APP_BASE_URL` | `sp-api`, `sp-sync`, `sp-digest` | `https://<custom domain or run.app URL>`, set in `SETUP.md` step 11 |
| `EGRESS_IP` | `sp-api` | shown to sellers in onboarding. Value from `SETUP.md` step 8. |

No variable holds a seller credential. Seller credentials are only in Secret Manager, read by `secret_ref`.

## 6. Quality bars

| Area | Bar |
|---|---|
| Tests | Unit tests for every mapper, signature function, scrubber, state transition. Isolation tests. Contract tests on fixtures. |
| Coverage | No global number. Every file in `packages/naver`, `packages/coupang`, `packages/llm/scrubber` must be covered by a test that fails if the file is deleted. |
| Idempotency | Every job step has a test that runs it twice and compares database state. |
| Failure | Every external call has a timeout (10 s for marketplaces, 60 s for Vertex) and a test for timeout and 429 behaviour. |
| PII | A test fails if a mapped row, log line or audit row contains a phone-number or email pattern. |

## 7. Week 3 to 12 roadmap

Dates assume the sprint ends on day 10 and credit day 1 equals sprint day 1. Credit day 90 is the hard stop. `[ESTIMATE]` for every week range.

| Weeks | Goal | Deliverables | Exit criteria |
|---|---|---|---|
| 3 to 4 | **Pilot 1 to 3 sellers, free.** | Onboard 1 to 3 friendly sellers (the first 10-customer plan is in the API-brainstorm Page linked in `SPEC.md`). Weekly 20-minute call. Coupang connected if it slipped. Record every draft decision (approved, edited, rejected). | 7 days of green sync per seller. Each pilot seller approves at least 5 drafts. Notes on what they edit most. |
| 5 | **Quality pass.** | Prompt v2 from the edit log. Per-seller store profile (tone, shipping and return policy snippets). Extra risk flags. Eval set grows to 60 cases. | Share of drafts sent unedited or lightly edited measured. Proposed target 60% `[ESTIMATE]`. Not a promise. |
| 6 | **Pricing decision.** | Choose price and plan limits with pilot feedback. Use the pricing research in the side-hustle Page linked in `SPEC.md`. Prepare a simple invoice flow (manual tax invoice at first). Terms and DPA reviewed by counsel (SPEC U10). | Written price list. Counsel sign-off on DPA and privacy wording. |
| 7 to 8 | **First paid plans.** | 3 to 5 paying sellers. Coupang call-center inquiries (24-hour rule). Return and cancellation list for Coupang. Weekly summary email. n8n VM live for operator-built client workflows (license rules in `SPEC.md` 3.5). | At least 1 paying seller. Cost per seller from the real bill compared to `COSTS.md`. |
| 9 to 10 | **Business-status check upsell.** | Add-on: seller lists supplier or customer business numbers. Daily check of status, alert on suspended or closed. Uses the NTS business status API (`POST https://api.odcloud.kr/api/nts-businessman/v1/status`, up to 100 numbers per call, default daily traffic 1,000,000). `[VERIFIED via search summary]` https://www.data.go.kr/data/15081808/openapi.do. Licence on the page reads "no restriction". Re-read the terms before selling. | 2 sellers use it. Add-on price set. |
| 9 to 10 | **Decision: Naver solution registration.** | If a Korean corporation exists: register the solution, build JWT receiver and event hooks (`INTEGRATIONS.md` 1.6). If not: stay on path A and document the risk. | Written decision. |
| 11 | **Hardening.** | Move to a dedicated Cloud SQL tier if more than 10 sellers or if an SLA is needed. Point-in-time recovery. Restore drill. Load test sync at 50 simulated tenants. Custom domain and Cloud Armor are optional. | Restore drill passes. 50-tenant simulation finishes a sync run in under 15 minutes. |
| 12 | **Credit end and upgrade.** | Upgrade to paid billing before day 85 (earlier is fine). Review the real bill. Re-set budgets to real costs. Decide next quarter: grow sellers or cut cost. | Account upgraded. No resources stopped. Budgets updated. |

Standing weekly tasks from week 3: check `COSTS.md` vs billing report. Check Coupang key expiry dates. Review audit-log sample. Rotate nothing without a reason. Patch the n8n VM.

## 8. Risks that can stop the plan

| Risk | Signal | Response |
|---|---|---|
| Naver terms do not allow path A for third-party SaaS (U4) | Terms text or Naver support says no | Pause Naver. Coupang first. Decide on corporation. |
| Free-trial account cannot call Vertex (U1) | Smoke test error | Upgrade to paid on day 7. Use templates before that. |
| Gemini Korean quality too low (U3) | Eval report | Smaller scope (only FAQ-type inquiries), or another provider after a PIPA review. |
| AlimTalk sender needs a business registration (U5) | Solapi guide or support | Email and SMS fallback. Ask a pilot seller to be the sender channel owner. `[UNVERIFIED]` that Kakao and Solapi allow this. |
| Marketplace changes an API or limit | Contract tests on fixtures still pass but live test fails | Run `pnpm test:live` weekly against a pilot account. |
| Credit expires with no upgrade | Day 85 | Calendar reminder. Upgrade early. |
