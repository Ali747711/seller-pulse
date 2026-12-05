# Seller Pulse MVP: Technical Spec

Status: draft v1, written 2026-12-05 (Asia/Seoul). Owner: Azamat. Audience: an AI coding agent and the human who reviews its work.

Read this file first. Then read the other files in the order given in `/AGENTS.md`.

## 0. How to read this spec

### 0.1 Evidence tags

Every non-obvious fact carries exactly one tag.

| Tag | Meaning |
|---|---|
| `[VERIFIED]` | Read on the official page or a named source on 2026-12-05. A URL follows. |
| `[SECONDARY]` | Read on a third-party site that republishes Google or vendor data. A URL follows. Re-check before relying on it. |
| `[ESTIMATE]` | A number or choice made by the author from stated assumptions. Not a quote. |
| `[UNVERIFIED]` | Could not be confirmed. Do not build on it without checking. Listed again in section 12. |
| `[DECISION]` | A design choice. Change only with the owner's approval. |

### 0.2 Related documents

| File | Content |
|---|---|
| `docs/INTEGRATIONS.md` | Naver Commerce API and Coupang WING Open API: auth, endpoints, limits, signing code. |
| `docs/COSTS.md` | Cost per service at 1, 10 and 50 sellers. How long the $300 credit lasts. Budgets and caps. |
| `docs/BUILD-PLAN.md` | Stack, repo layout, 2-week sprint by day, CI/CD, week 3 to 12 roadmap. |
| `docs/SETUP.md` | Day-one `gcloud` commands. |
| `/AGENTS.md` | Rules and build order for the coding agent. |

Earlier research Pages (read-only context, do not edit):

- Side hustle market research and 90-day plan: https://cursor.com/canvas/store-09f48f0e-983a-4573-b567-ab68660b0827/21148e3d-8366-4d85-a593-4b8b94916ee9
- Open-API product brainstorm, API map, MVP spec: https://cursor.com/canvas/store-09f48f0e-983a-4573-b567-ab68660b0827/59322150-961b-4db4-a10d-681f3bda3762

## 1. Product summary

Seller Pulse connects to a Korean online seller's Naver Smart Store and Coupang WING accounts. It does three things.

1. It syncs orders and customer inquiries every hour.
2. It drafts Korean replies to unanswered inquiries with an LLM. The seller approves, edits or rejects each draft. Only approved text is sent to the marketplace.
3. It sends the seller a morning digest on KakaoTalk (AlimTalk) with yesterday's numbers and the count of unanswered inquiries.

### 1.1 Scope

| In MVP | Out of MVP |
|---|---|
| Naver orders (read), Naver product Q&A and customer inquiries (read, reply) | Order mutations (dispatch, cancel, refund) |
| Coupang orders (read), Coupang product inquiries (read, reply) | Coupang call-center inquiries (phase 2) |
| Draft, approve, send flow with a web approval page | Fully automatic replies without approval |
| AlimTalk notification and morning digest | Marketing messages (AlimTalk forbids them) |
| Multi-tenant from day one, 1 to 10 pilot sellers | Billing and invoicing (manual in MVP) |
| n8n for per-client custom workflows (phase 2, operator-only) | Customer-facing workflow builder (forbidden by n8n license, section 4.6) |

### 1.2 Non-goals

- No storage of buyer name, phone, address or payment data. See section 8.2.
- No automatic sending of LLM output. `[DECISION]`
- No use of Naver Search API, DataLab or Kakao Local data in this product. Their terms restrict commercial use. See the API-map Page.

## 2. Hard constraints found during research

Read these before designing anything. Each one changes the design.

| # | Constraint | Consequence | Evidence |
|---|---|---|---|
| C1 | The $300 credit cannot pay for Gemini platform (Vertex AI) usage if the free trial was started or the account was upgraded to paid on or after 2026-11-16. | All LLM spend is paid by card, not by credit. Plan for it. See `COSTS.md`. | `[VERIFIED]` https://docs.cloud.google.com/free/docs/free-cloud-features |
| C2 | `gemini-2.5-flash` retired on Vertex on 2026-10-20. It was the only model in the data-residency table with ML processing in South Korea (`asia-northeast3`). No current model lists South Korea. | Buyer text sent to Gemini is processed outside Korea. PIPA Art. 28-8 disclosure applies. See section 8.5. | `[VERIFIED]` https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/model-versions and https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/data-residency |
| C3 | Naver `API호출 IP` is mandatory. Max 3 IPs per "My Store" application. | Cloud Run must send traffic from one static IP. Use Direct VPC egress plus Cloud NAT. | `[VERIFIED]` https://github.com/commerce-api-naver/commerce-api/discussions/3296 |
| C4 | Coupang OpenAPI key needs registered IPs (max 10). Key lives 180 days. No test environment. | Same static IP. Key-expiry reminders are a core feature. | `[VERIFIED]` https://developers.coupang.com/en/getting-started/issue-open-api-keynew |
| C5 | Naver solution registration (the path that lets one app act for many sellers with `type=SELLER`) is open only to accounts of business type "domestic corporation" (as of the doc's 2024-10 note). | If Azamat has no Korean corporation, pilots use per-seller "My Store" credentials (`type=SELF`). That is a compliance risk. See `INTEGRATIONS.md` section 1.6. | `[VERIFIED]` https://apicenter.commerce.naver.com/llms/solution/1500-개발사-입점-동의.md |
| C6 | Free-trial accounts cannot add GPUs, use Marketplace, or request quota increases. Trial ends at 90 days or when $300 is spent. If you do nothing, the billing account closes and resources stop. | No GPU is needed. Upgrade to a paid account before day 85. | `[VERIFIED]` https://docs.cloud.google.com/free/docs/free-cloud-features |
| C7 | n8n Sustainable Use License allows operator-run workflows for clients. It forbids hosting n8n so clients can build workflows. | n8n is never exposed to sellers. Core pipeline is code, not n8n. | `[VERIFIED]` https://docs.n8n.io/n8n-community-license/community-license/license-faq |

## 3. Architecture

### 3.1 Diagram

```mermaid
flowchart LR
  OWN["Seller owner<br/>phone + browser"]
  subgraph EXT["External services"]
    NV["Naver Commerce API<br/>api.commerce.naver.com"]
    CP["Coupang WING Open API<br/>api-gateway.coupang.com"]
    SOL["Solapi AlimTalk<br/>(Kakao provider)"]
  end
  subgraph GCP["GCP project, region asia-northeast3 (Seoul)"]
    SCH["Cloud Scheduler<br/>sync hourly, digest 08:30 KST, housekeeping daily"]
    API["Cloud Run service sp-api<br/>web UI, REST API, approval pages"]
    JOB["Cloud Run Jobs<br/>sp-sync, sp-digest, sp-housekeeping"]
    SQL[("Cloud SQL Postgres 16<br/>private IP, RLS")]
    SM["Secret Manager<br/>1 secret per channel account"]
    NAT["Cloud NAT<br/>1 static egress IP"]
    N8N["Compute Engine e2-small<br/>n8n (phase 2, operator only)"]
    OBS["Cloud Logging + Monitoring"]
  end
  VX["Vertex AI Gemini<br/>regional endpoint asia-northeast1 (Tokyo)"]

  SCH -->|"OAuth, run job"| JOB
  JOB -->|"read creds"| SM
  JOB -->|"SQL"| SQL
  JOB -->|"HTTPS via VPC"| NAT
  NAT -->|"static IP"| NV
  NAT -->|"static IP"| CP
  JOB -->|"generateContent<br/>Private Google Access"| VX
  JOB -->|"AlimTalk API"| SOL
  SOL -->|"KakaoTalk message + link"| OWN
  OWN -->|"HTTPS, signed link"| API
  API -->|"SQL"| SQL
  API -->|"write creds"| SM
  API -->|"send approved reply"| NAT
  N8N -.->|"internal HTTP, phase 2"| API
  N8N -->|"egress"| NAT
  API --> OBS
  JOB --> OBS
```

### 3.2 Components

| Component | Runtime | Purpose | Scaling | Notes |
|---|---|---|---|---|
| `sp-api` | Cloud Run service, request-based billing | Web UI, onboarding, approval pages, REST API, send approved replies | min 0, max 3, concurrency 40 | Public URL. Access control is signed tokens plus session cookie. |
| `sp-sync` | Cloud Run Job | Pull orders and inquiries for all active tenants. Create drafts. Send approval notifications. | 1 task, 15 min timeout, 1 retry | Triggered hourly by Scheduler. |
| `sp-digest` | Cloud Run Job | Build and send the morning digest per tenant. | 1 task | Triggered 08:30 KST. |
| `sp-housekeeping` | Cloud Run Job | Retention purge, key-expiry reminders, token cleanup, usage rollups. | 1 task | Triggered daily 03:30 KST. |
| Cloud SQL | Postgres 16, Enterprise edition, private IP | All relational data. Row-level security. | `db-g1-small` for 1 to 10 sellers. `db-n1-standard-1` near 50. | Shared-core tiers have no SLA. `[VERIFIED]` https://cloud.google.com/sql/pricing |
| Secret Manager | Regional secrets in `asia-northeast3` | Per-seller marketplace credentials. | n/a | One secret per channel account. |
| Cloud NAT + static IP | Network | Single egress IP for allow-lists. | n/a | Needed for C3 and C4. |
| Vertex AI Gemini | Managed | Draft replies, digest text. | Pay per token | See section 3.4. |
| n8n | Compute Engine `e2-small` VM, Docker | Per-client custom workflows run by the operator. | 1 VM | Phase 2 only. Section 3.5. |
| Cloud Scheduler | Managed | 3 jobs. | n/a | 3 jobs per billing account are free. `[VERIFIED]` https://cloud.google.com/scheduler/pricing |
| Cloud Logging, Monitoring | Managed | Logs, metrics, alerts. | n/a | No PII in logs. Section 8.6. |

### 3.3 Why Cloud Run Jobs for sync, not a request handler

`[DECISION]` Hourly sync runs as a Cloud Run Job started by Scheduler.

- A job has a 15 minute budget and its own retry policy. A request handler is capped by request timeout.
- A job needs no public URL, so no auth surface.
- Instance-based billing for jobs is cheaper per second than request-based billing for services at Tier 2 prices. `[SECONDARY]` https://exodus.elim.io/blog/choosing-a-cloud-run-region
- The job fans out over tenants in code. Scheduler needs one job, not one job per seller.

### 3.4 Vertex AI Gemini: model, region, terms

| Item | Value | Evidence |
|---|---|---|
| Product name now | "Gemini Enterprise Agent Platform" (formerly Vertex AI). API host is still `aiplatform.googleapis.com`. | `[VERIFIED]` https://docs.cloud.google.com/free/docs/free-cloud-features |
| Default model | `gemini-3.8-flash` (GA 2026-09-02, retirement 2027-09-02 or later) | `[VERIFIED]` https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/model-versions |
| Fallback model | `gemini-3.5-flash` (GA 2026-05-19, retirement 2027-05-19 or later) | same |
| Endpoint | Regional endpoint `asia-northeast1` (Tokyo). Env var `VERTEX_LOCATION=asia-northeast1`. | `[DECISION]` |
| Why Tokyo | The data-residency table shows ML processing in Japan for `gemini-3.8-flash` and `gemini-3.5-flash`. It shows nothing for South Korea on any current model. | `[VERIFIED]` https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/data-residency |
| Seoul regional endpoint | Whether `asia-northeast3` serves the 3.x models is not confirmed. The locations page table lost its check marks in the fetch. | `[UNVERIFIED]` https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations |
| Global endpoint | Do not use. Requests "may be processed in any Google Cloud location". | `[VERIFIED]` data-residency page |
| Price | `gemini-3.8-flash` non-global: $0.825 in / $4.125 out per 1M tokens through 2026-12-31. $1.65 in / $8.25 out from 2027-01-01. Global price is 10% lower. | `[VERIFIED]` https://cloud.google.com/vertex-ai/generative-ai/pricing |
| Training on your data | Google states it will not use customer data to train or fine-tune models without prior permission. | `[VERIFIED]` https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/zero-data-retention |
| Caching | Implicit caching is on by default, project-scoped, expires within 24 hours. | `[VERIFIED]` same page |
| Abuse monitoring | Prompts may be retained up to 90 days for standard models. | `[VERIFIED via search summary]` https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/abuse-monitoring. Re-read the page before signing the seller DPA. |
| Korean reply quality | Not measured. Build the 30-case eval in sprint day 7 before trusting it. | `[UNVERIFIED]` |
| Can a free-trial account call Vertex at all | Not confirmed. The docs say the credit cannot pay for it. They do not say calls are blocked. | `[UNVERIFIED]` |

Rules for the LLM module:

1. Scrub personal data from the prompt first (section 8.4).
2. Pin the model ID in config. Never use a floating alias.
3. Log token counts per tenant per day in `llm_usage`. Never log prompt text.
4. Enforce `LLM_DAILY_USD_CAP` per tenant and globally. On breach, stop drafting and notify the operator.
5. If Vertex fails 3 times in a row, mark the inquiry `draft_failed` and show it to the owner with no draft. Do not retry forever.

### 3.5 n8n: Cloud Run vs e2-small VM

Core flows (sync, draft, approve, send, digest) are written in code. n8n is only for custom per-client workflows that the operator builds. `[DECISION]` This keeps the product independent of n8n and keeps the license position safe (C7).

| Criterion | Cloud Run (min 1 instance) | Compute Engine `e2-small` VM (recommended) |
|---|---|---|
| Schedule triggers work reliably | No on request-based billing. CPU is throttled between requests. Yes on instance-based billing. | Yes |
| Monthly cost, always on, Seoul | About $63 on instance-based billing (1 vCPU, 1 GiB). `[ESTIMATE]` from Tier 2 rates in `COSTS.md` | About $15.69 for the VM. `[SECONDARY]` https://instances.usage.ai/gcp/compute/e2-small |
| State | Needs external Postgres. Container filesystem is ephemeral. | Docker volume on disk, plus a database on the existing Cloud SQL instance. |
| Ops effort | Low | Medium (OS patches, Docker) |
| Static egress IP | Via Direct VPC plus NAT | Via NAT. VM has no external IP. |
| Fit with 1 vCPU, 2 GiB | n/a | 2 vCPU shared, 2 GiB. Enough for light use. `[SECONDARY]` https://instances.usage.ai/gcp/compute/region/asia-northeast3 |

Recommendation: `e2-small` VM, created in week 3 or later, no external IP, reached only from `sp-api` over the VPC and by SSH through IAP. `[DECISION]`

n8n license rules the agent must respect `[VERIFIED]` https://docs.n8n.io/n8n-community-license/community-license/license-faq:

- Allowed: operator builds and runs workflows for clients. Clients get outputs only.
- Forbidden: clients get editor access. Clients build or configure workflows through any UI, API or AI agent. White-labelling n8n.
- Forbidden: enterprise-only features without an Enterprise licence.

### 3.6 Database: Cloud SQL Postgres vs Firestore

Recommendation: Cloud SQL for PostgreSQL. `[DECISION]`

| Criterion | Cloud SQL Postgres | Firestore |
|---|---|---|
| Tenant isolation | Row-level security enforced inside the database. | Security rules protect client SDKs only. Server code with a service account bypasses them. Isolation would live only in app code. |
| Idempotency | `UNIQUE` constraints and `INSERT ... ON CONFLICT`. | Needs transactions and manual guards. |
| Reporting (digest, usage) | One SQL query per metric. | Needs denormalised counters or an export. |
| State machine for drafts | Transactions and row locks. | Transactions work, queries are limited. |
| Monthly cost at 10 sellers | About $36 (`db-g1-small` plus storage). `[ESTIMATE]` | Near $0 inside the free quota: 1 GiB, 50,000 reads and 20,000 writes per day. `[VERIFIED]` https://docs.cloud.google.com/free/docs/free-cloud-features |
| Does the cost difference matter | No. The $300 credit expires at day 90 and is not used up (see `COSTS.md` section 5). Savings would expire unused. | n/a |

Revisit Firestore only if the credit is spent before day 90, which happens only above about 40 sellers.

### 3.7 Owner approval flow: KakaoTalk plus web page

`[DECISION]` The approval UI is a web page. KakaoTalk (AlimTalk) is the doorbell that carries a link to it.

Reasons:

- AlimTalk is template-based. Template text must be approved by Kakao before use. Free-text drafts cannot be put in it. `[VERIFIED]` https://solapi.com/pricing (template-based, 1,000 characters, up to 5 buttons)
- AlimTalk is for information to a user who requested or transacted. It must not carry promotion. `[VERIFIED]` from the Kakao AlimTalk review guide read in the earlier research session.
- Price: 13 KRW per message excluding VAT on Solapi's standard plan. `[VERIFIED]` https://solapi.com/pricing
- A web page can show the buyer question, the order context, the draft, an edit box, and approve and reject buttons.

Template list to register (each needs Kakao review, typically 1 to 3 business days `[SECONDARY]` search summary of https://solapi.com/kakao-faq):

| Template code | Trigger | Variables | Button |
|---|---|---|---|
| `SP_PENDING` | New drafts waiting. Sent at most once per hour per tenant, only if count greater than 0. | `#{store}`, `#{count}` | Web link: approval page |
| `SP_DIGEST` | 08:30 KST daily | `#{store}`, `#{date}`, `#{orders}`, `#{revenue}`, `#{unanswered}` | Web link: dashboard |
| `SP_KEY_EXPIRY` | Coupang key expires in 21, 14 and 7 days | `#{store}`, `#{days}` | Web link: reconnect page |
| `SP_SYNC_FAIL` | Sync failed 3 hours in a row | `#{store}`, `#{platform}` | Web link: reconnect page |

Does AlimTalk need a Kakao Business channel and a business registration number to open a sender profile: `[UNVERIFIED]`. Check the Solapi guide https://solapi.com/guides/kakao-ata-guide before day 9 of the sprint. Fallback if blocked: email magic link, and SMS at 18 KRW (`[VERIFIED]` https://solapi.com/pricing).

### 3.8 Logging and monitoring

| Need | Implementation |
|---|---|
| Structured logs | JSON to stdout. Fields: `severity`, `msg`, `tenant_hash`, `job`, `run_id`, `platform`, `duration_ms`, `status`. No names, phones, addresses, inquiry text or drafts. |
| Free tier | First 50 GiB of logs per project per month free. Default retention is free. `[VERIFIED]` https://cloud.google.com/stackdriver/pricing |
| Alerts (Cloud Monitoring) | (1) Job `sp-sync` failed. (2) No successful `sync_runs` row for a tenant in 3 hours. (3) HTTP 5xx rate above 5% for 5 minutes on `sp-api`. (4) Vertex errors 3 in a row. (5) Naver or Coupang 401 or 403 for a tenant. |
| Notification channel | Email to the operator. Add a Slack webhook later. |
| Audit trail | `audit_log` table in Postgres. Section 8.6. |

## 4. Multi-tenant isolation

`[DECISION]` Shared database, shared schema, `tenant_id` on every business table, Postgres row-level security (RLS) as the enforcement layer.

### 4.1 Rules

1. Every business table has `tenant_id uuid NOT NULL`.
2. RLS is enabled and forced on every business table.
3. The application connects as role `sp_app`. It is not the table owner and has no `BYPASSRLS`.
4. Every request and every job step opens a transaction and runs `SELECT set_config('app.tenant_id', $1, true)` first. The `true` makes it transaction-local.
5. A missing `app.tenant_id` returns zero rows, never all rows. The policy uses `current_setting('app.tenant_id', true)` and compares with `NULLIF(..., '')::uuid`.
6. Cross-tenant scans (the sync fan-out) call `SELECT * FROM sp_list_active_tenants()`. That function is `SECURITY DEFINER`, owned by a migration role, and returns only `id` and `status`.
7. Each tenant's marketplace credentials live in their own Secret Manager secret. The database stores only the secret resource name.
8. Per-tenant limits: LLM daily USD cap, daily draft cap, sync rate limiter.
9. Approval tokens carry `tenant_id` and are verified against the row's `tenant_id`.

### 4.2 RLS pattern (copy for every table)

```sql
ALTER TABLE inquiries ENABLE ROW LEVEL SECURITY;
ALTER TABLE inquiries FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON inquiries
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
```

### 4.3 Required isolation tests (must pass in CI)

| Test | Expectation |
|---|---|
| Tenant A transaction reads `inquiries` | Sees only A rows. |
| Transaction with no `app.tenant_id` set reads any business table | Zero rows. |
| Tenant A inserts a row with `tenant_id = B` | Fails with a policy violation. |
| Tenant A updates a row owned by B | Zero rows affected. |
| Approval token minted for tenant A used on a draft of tenant B | HTTP 404. |
| Sync job for tenant A throws midway | Tenant B still syncs. |

### 4.4 Known limit

Both `sp-api` (sends approved replies) and `sp-worker` (sync) hold `secretAccessor`, so all code in those two services can read all tenants' secrets. Isolation here is by code path, not by IAM. Mitigation: code fetches a secret only by the `secret_ref` of the tenant it is processing, only `packages/secrets` calls Secret Manager, and only `sp-api` can create secrets (custom role `spSecretWriter`). Per-tenant IAM conditions are a later hardening step.

## 5. Data model

All tables live in schema `public`. Timestamps are `timestamptz` stored in UTC. Money is integer KRW. Enums are Postgres enums or `text` with a `CHECK`. Migrations are plain SQL files in `packages/db/migrations/`.

### 5.1 Entity overview

```mermaid
erDiagram
  tenants ||--o{ tenant_users : has
  tenants ||--o{ channel_accounts : owns
  tenants ||--o{ consents : records
  channel_accounts ||--o{ orders : syncs
  channel_accounts ||--o{ inquiries : syncs
  channel_accounts ||--o{ sync_runs : logs
  inquiries ||--o{ drafts : gets
  drafts ||--o| approvals : decided_by
  inquiries ||--o| sent_replies : answered_by
  tenants ||--o{ digests : receives
  tenants ||--o{ notification_log : receives
  tenants ||--o{ llm_usage : consumes
  tenants ||--o{ audit_log : audited
```

### 5.2 DDL (core tables)

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE tenants (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name     text NOT NULL,
  status           text NOT NULL DEFAULT 'pilot'
                   CHECK (status IN ('pilot','active','paused','closed')),
  plan             text NOT NULL DEFAULT 'pilot',
  digest_hour_kst  smallint NOT NULL DEFAULT 8 CHECK (digest_hour_kst BETWEEN 0 AND 23),
  store_profile    jsonb NOT NULL DEFAULT '{}'::jsonb,  -- tone, shipping policy, return policy snippets for prompts
  llm_daily_usd_cap numeric(8,2) NOT NULL DEFAULT 2.00, -- [ESTIMATE] default
  dpa_signed_at    timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  closed_at        timestamptz
);

CREATE TABLE tenant_users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  email            text NOT NULL,
  phone_e164       text,          -- owner's own phone for AlimTalk. Seller staff, not a buyer.
  role             text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','staff')),
  kakao_opt_in_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
);

CREATE TABLE channel_accounts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  platform           text NOT NULL CHECK (platform IN ('naver','coupang')),
  auth_mode          text NOT NULL CHECK (auth_mode IN ('naver_self','naver_solution','coupang_hmac')),
  external_seller_id text NOT NULL,   -- Coupang vendorId, or Naver account UID / store id
  reply_by           text,            -- Coupang: WING login ID used as replyBy
  secret_ref         text NOT NULL,   -- projects/<p>/secrets/sp-ca-<id> (name only, never the value)
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','active','auth_failed','expired','disabled')),
  key_expires_at     timestamptz,     -- Coupang: issued_at + 180 days
  last_ok_sync_at    timestamptz,
  order_cursor       timestamptz,     -- Naver: lastChangedFrom for next run. Coupang: createdAtFrom.
  inquiry_cursor     timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, platform, external_seller_id)
);

CREATE TABLE orders (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  channel_account_id   uuid NOT NULL REFERENCES channel_accounts(id),
  platform_order_id    text NOT NULL,        -- Naver orderId / Coupang orderId
  platform_line_id     text NOT NULL,        -- Naver productOrderId / Coupang shipmentBoxId or vendorItemId
  status               text NOT NULL,        -- platform status string, unmapped
  status_group         text NOT NULL CHECK (status_group IN
                       ('paid','preparing','shipped','delivered','cancel','return','exchange','other')),
  product_name         text,
  quantity             integer,
  amount_krw           bigint,
  ordered_at           timestamptz,
  status_changed_at    timestamptz,
  tracking_company     text,
  tracking_no          text,
  synced_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_account_id, platform_line_id)
  -- No buyer name, phone, address or payment fields. See section 8.2.
);
CREATE INDEX orders_tenant_changed ON orders (tenant_id, status_changed_at DESC);

CREATE TABLE inquiries (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  channel_account_id   uuid NOT NULL REFERENCES channel_accounts(id),
  kind                 text NOT NULL CHECK (kind IN
                       ('naver_product_qna','naver_customer_inquiry','coupang_product_inquiry','coupang_callcenter')),
  platform_inquiry_id  text NOT NULL,        -- Naver questionId / inquiryNo, Coupang inquiryId
  platform_order_id    text,                 -- nullable
  product_name         text,
  body_text            text NOT NULL,        -- buyer text. May contain personal data. Purged by retention job.
  asked_at             timestamptz NOT NULL,
  answered_on_platform boolean NOT NULL DEFAULT false,
  state                text NOT NULL DEFAULT 'new' CHECK (state IN
                       ('new','drafting','draft_failed','awaiting_approval','approved','sending',
                        'sent','rejected','answered_elsewhere','expired','send_failed')),
  due_at               timestamptz,          -- Coupang call-center: asked_at + 24h
  first_seen_at        timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_account_id, kind, platform_inquiry_id)
);
CREATE INDEX inquiries_tenant_state ON inquiries (tenant_id, state, asked_at);

CREATE TABLE drafts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  inquiry_id      uuid NOT NULL REFERENCES inquiries(id),
  version         integer NOT NULL,
  model           text NOT NULL,             -- pinned model id
  prompt_version  text NOT NULL,
  draft_text      text NOT NULL,
  risk_flags      text[] NOT NULL DEFAULT '{}',  -- refund, legal, complaint, medical, unknown_policy
  tokens_in       integer,
  tokens_out      integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (inquiry_id, version)
);

CREATE TABLE approvals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  draft_id        uuid NOT NULL REFERENCES drafts(id),
  token_hash      bytea NOT NULL,            -- SHA-256 of the one-time link token. Raw token is never stored.
  expires_at      timestamptz NOT NULL,
  decision        text CHECK (decision IN ('approved','edited_approved','rejected')),
  final_text      text,
  decided_by      uuid REFERENCES tenant_users(id),
  decided_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (token_hash)
);

CREATE TABLE sent_replies (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  inquiry_id         uuid NOT NULL REFERENCES inquiries(id) UNIQUE,   -- one reply per inquiry
  approval_id        uuid NOT NULL REFERENCES approvals(id),
  sent_text          text NOT NULL,
  platform_status    integer,                -- HTTP status from the marketplace
  platform_code      text,                   -- e.g. ERR-NC-101010
  sent_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sync_runs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  channel_account_id uuid NOT NULL REFERENCES channel_accounts(id),
  job                text NOT NULL,
  started_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz,
  status             text NOT NULL CHECK (status IN ('running','ok','partial','failed')),
  counts             jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code         text,
  error_detail       text                    -- no personal data
);

CREATE TABLE digests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  digest_date   date NOT NULL,
  metrics       jsonb NOT NULL,              -- computed by SQL, never by the LLM
  summary_text  text,
  sent_at       timestamptz,
  UNIQUE (tenant_id, digest_date)
);

CREATE TABLE notification_log (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  template_code     text NOT NULL,
  provider          text NOT NULL DEFAULT 'solapi',
  provider_msg_id   text,
  status            text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE llm_usage (
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  day           date NOT NULL,
  model         text NOT NULL,
  calls         integer NOT NULL DEFAULT 0,
  tokens_in     bigint NOT NULL DEFAULT 0,
  tokens_out    bigint NOT NULL DEFAULT 0,
  est_cost_usd  numeric(10,4) NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day, model)
);

CREATE TABLE consents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  user_id       uuid REFERENCES tenant_users(id),
  doc_type      text NOT NULL CHECK (doc_type IN ('terms','dpa','overseas_processing','kakao_notice')),
  doc_version   text NOT NULL,
  accepted_at   timestamptz NOT NULL DEFAULT now(),
  ip            inet,
  user_agent    text
);

CREATE TABLE audit_log (                      -- append-only. App role has INSERT and SELECT only.
  id            bigserial PRIMARY KEY,
  tenant_id     uuid,
  actor_type    text NOT NULL CHECK (actor_type IN ('owner','staff','operator','system')),
  actor_id      text,
  action        text NOT NULL,                -- e.g. 'draft.approve', 'secret.write', 'inquiry.view'
  object_type   text,
  object_id     text,
  ip            inet,
  at            timestamptz NOT NULL DEFAULT now()
);
```

Apply the RLS pattern from section 4.2 to every table above except `tenants` (policy on `id`) and `audit_log` (select policy on `tenant_id`, insert allowed).

### 5.3 State machine for `inquiries.state`

```mermaid
stateDiagram-v2
  [*] --> new
  new --> drafting: sync picks it up
  drafting --> awaiting_approval: draft saved
  drafting --> draft_failed: 3 LLM errors
  draft_failed --> drafting: owner presses retry
  awaiting_approval --> approved: owner approves or edits
  awaiting_approval --> rejected: owner rejects
  awaiting_approval --> answered_elsewhere: sync sees platform answer
  awaiting_approval --> expired: 7 days without decision
  approved --> sending: send worker locks row
  sending --> sent: platform returns 2xx
  sending --> send_failed: platform error not retryable
  send_failed --> approved: owner presses retry
  new --> answered_elsewhere: sync sees platform answer
```

## 6. Core flows

Every flow below must be idempotent. Re-running a step must not create duplicates or send twice.

### 6.1 Onboarding a seller

```mermaid
sequenceDiagram
  autonumber
  participant Op as Operator (Azamat)
  participant O as Seller owner
  participant API as sp-api
  participant SM as Secret Manager
  participant DB as Cloud SQL
  participant MK as Naver / Coupang
  Op->>API: create tenant (CLI or admin page)
  API->>DB: INSERT tenants, tenant_users
  API->>O: email magic link (single-use, 24 h)
  O->>API: open link
  API->>O: show terms, DPA, overseas-processing notice, AlimTalk notice
  O->>API: accept (all four)
  API->>DB: INSERT consents (4 rows), audit_log
  O->>MK: in Naver Commerce API Center / Coupang WING: create credentials, register egress IP
  O->>API: paste Naver client_id + secret, or Coupang vendorId + accessKey + secretKey + WING ID
  API->>MK: validation call (token request, or a 1-day inquiry query)
  MK-->>API: 200
  API->>SM: create secret sp-ca-<id>, add version
  API->>DB: INSERT channel_accounts (status active, key_expires_at for Coupang)
  API->>O: connected. Ask phone number and AlimTalk opt-in
  API->>DB: UPDATE tenant_users phone_e164, kakao_opt_in_at
  API->>Op: operator alert: tenant ready
```

Steps the agent must implement:

1. Validation failure never stores the secret. Return the platform's error class (auth, IP not allowed, rate limit) in plain Korean.
2. Naver `403 GW.IP_NOT_ALLOWED` means the seller has not added our egress IP. Show the IP and the screen path.
3. Coupang `key_expires_at = now() + 180 days`. `[VERIFIED]` https://developers.coupang.com/en/getting-started/issue-open-api-keynew

### 6.2 Hourly sync

```mermaid
sequenceDiagram
  autonumber
  participant SCH as Cloud Scheduler
  participant J as Job sp-sync
  participant DB as Cloud SQL
  participant SM as Secret Manager
  participant MK as Naver / Coupang
  participant LLM as Vertex Gemini
  participant SOL as Solapi
  SCH->>J: run (every hour, minute 0, Asia/Seoul)
  J->>DB: sp_list_active_tenants()
  loop each tenant, each active channel account
    J->>DB: BEGIN, set app.tenant_id, INSERT sync_runs(running)
    J->>SM: access secret (cached for this run)
    J->>MK: fetch changed orders since order_cursor
    J->>MK: fetch unanswered inquiries since inquiry_cursor minus 1 day overlap
    J->>DB: UPSERT orders, UPSERT inquiries (ON CONFLICT DO UPDATE)
    J->>DB: mark inquiries answered_on_platform where platform shows an answer
    J->>DB: advance cursors, UPDATE sync_runs(ok)
    loop each inquiry in state new
      J->>LLM: generateContent (scrubbed prompt)
      J->>DB: INSERT drafts, state awaiting_approval
    end
    J->>DB: COMMIT
  end
  J->>SOL: one SP_PENDING per tenant with pending drafts, max once per hour
```

Rules:

1. Fan-out is sequential per platform account. Different tenants may run with concurrency 2.
2. Cursor advance happens only after the upsert commit.
3. Order fetch follows `INTEGRATIONS.md` sections 1.3 and 2.3 exactly (24 h window for Naver, 31 days for Coupang, pagination).
4. On HTTP 401 or 403 the account moves to `auth_failed` and sync for that account stops until reconnect. Do not retry in a loop.
5. On HTTP 429 back off with jitter and stop the account for this run. Do not burn the budget.

### 6.3 Draft, approve, send

```mermaid
sequenceDiagram
  autonumber
  participant J as sp-sync
  participant DB as Cloud SQL
  participant SOL as Solapi
  participant O as Seller owner
  participant API as sp-api
  participant MK as Naver / Coupang
  J->>DB: draft saved, approvals row with token_hash, expires 24 h
  J->>SOL: SP_PENDING with approval link (raw token in URL)
  SOL->>O: KakaoTalk message
  O->>API: GET /a/{token}
  API->>DB: lookup by SHA-256(token), check expiry, set app.tenant_id
  API->>O: page: buyer question, order status, draft, risk flags, edit box
  O->>API: POST approve (optional edited text)
  API->>DB: UPDATE approvals decision, inquiries state approved, audit_log
  API->>MK: re-check inquiry is still unanswered
  alt still unanswered
    API->>MK: send reply (Naver POST answer or PUT qna, Coupang POST replies)
    MK-->>API: 200
    API->>DB: INSERT sent_replies, state sent
  else answered on platform
    API->>DB: state answered_elsewhere
  end
  API->>O: result page
```

Rules:

1. The raw token appears only in the link. The database stores its SHA-256. The token is single-use for the decision and valid 24 hours. A new `SP_PENDING` creates a new token.
2. `sent_replies.inquiry_id` is `UNIQUE`. A second send attempt fails at the database before it reaches the marketplace.
3. Send step locks the inquiry row (`SELECT ... FOR UPDATE`) and moves `approved` to `sending`.
4. Naver error `ERR-NC-101010` (already answered) maps to `answered_elsewhere`, not a failure. Coupang error "The same answer exists" maps the same way. `[VERIFIED]` endpoint docs in `INTEGRATIONS.md`.
5. Items with any `risk_flags` show a red banner and cannot be approved without an edit. `[DECISION]`
6. Coupang reply text length: 2 to 1,000 characters for call-center replies. Check the limit for product inquiries before launch. `[UNVERIFIED]` for product inquiries.

### 6.4 Morning digest

```mermaid
sequenceDiagram
  autonumber
  participant SCH as Cloud Scheduler
  participant J as Job sp-digest
  participant DB as Cloud SQL
  participant LLM as Vertex Gemini
  participant SOL as Solapi
  participant O as Seller owner
  SCH->>J: run 08:30 Asia/Seoul
  J->>DB: sp_list_active_tenants()
  loop each tenant
    J->>DB: compute metrics for yesterday (SQL only)
    Note over J,DB: orders, revenue KRW, cancels, returns, unanswered inquiries, oldest unanswered age
    J->>LLM: write 3-sentence Korean summary from the metrics JSON
    J->>J: check every number in the text appears in metrics, else use fixed template
    J->>DB: INSERT digests (UNIQUE tenant_id, digest_date)
    J->>SOL: SP_DIGEST
    SOL->>O: KakaoTalk message
  end
```

Rules:

1. The LLM never computes numbers. SQL computes them. The LLM only phrases them.
2. A `UNIQUE (tenant_id, digest_date)` row makes a rerun safe.
3. If the LLM fails, send the fixed template. The digest must go out.

## 7. Integrations summary

Details, endpoints, headers and code are in `docs/INTEGRATIONS.md`. Summary:

| Item | Naver Commerce API | Coupang WING Open API |
|---|---|---|
| Auth | OAuth 2.0 client credentials. Signature is `base64(bcrypt(client_id + "_" + timestamp, client_secret))`. | HMAC-SHA256. Header `Authorization: CEA algorithm=HmacSHA256, access-key=..., signed-date=..., signature=...`. |
| Who holds the credential | Pilot: seller creates a "My Store" application and shares the ID and secret. Scale: Naver solution registration (corporation only). | Seller issues a key in WING and enters our company name, URL and egress IP. |
| Rate limit | Per API per application. Naver staff say "generally 2 per second" for My Store apps. 429 `GW.RATE_LIMIT`. | 5 calls per second per `vendorId` from 2026-03-17. 429 on breach. |
| IP allow-list | Required. Max 3. | Required. Max 10. |
| Credential lifetime | Secret does not expire per the docs read. Access token expires in `expires_in` seconds. | 180 days. Reissue opens 14 days before expiry. |
| Test environment | None found. | None. `[VERIFIED]` |

## 8. Security and PIPA notes

This section is engineering guidance, not legal advice. Have a Korean privacy lawyer review the DPA and the privacy policy before the first paying seller. `[DECISION]`

### 8.1 Roles under PIPA

| Party | Role | Basis |
|---|---|---|
| Seller | Personal information controller for buyer data in their store. | Seller collected it from the buyer. |
| Seller Pulse (Azamat) | Processor ("수탁자") for buyer data it reads from Naver and Coupang. | PIPA Art. 26 requires a written outsourcing contract. |
| Google Cloud | Sub-processor (hosting, Vertex AI). | Disclose in the privacy policy. |
| Solapi, Kakao | Sub-processors for notification delivery. They see the seller owner's phone number, not buyer data. | Disclose. |

### 8.2 Data minimisation `[DECISION]`

| Data | Stored | Reason |
|---|---|---|
| Buyer name, phone, address, email, payment data | No. Not requested from the API where the API allows it. If a response contains them, the mapper drops them before the insert. | Not needed to draft or send a reply. |
| Order ID, product name, quantity, amount, status, tracking number | Yes | Context for drafts and digest. |
| Inquiry text | Yes, until the retention period ends | Needed to draft and to show the owner. |
| Draft text and sent text | Yes, until the retention period ends | Audit and quality review. |
| Seller owner email and phone | Yes | Login and AlimTalk delivery. |
| Raw API payloads | No | Avoid holding unknown fields. |

### 8.3 Encryption

| Layer | Control | Evidence |
|---|---|---|
| In transit | TLS 1.2 or higher. Naver requires TLS 1.2 or higher. | `[VERIFIED]` https://apicenter.commerce.naver.com/docs/restriction |
| At rest, database | Cloud SQL default encryption (Google-managed keys). CMEK is a later option. | `[UNVERIFIED]` in this session. Standard Google Cloud behaviour. Confirm in the Cloud SQL docs. |
| At rest, secrets | Secret Manager. Secrets are never in env vars as plaintext, never in git, never in logs. Cloud Run mounts them with `--set-secrets`. | `[DECISION]` |
| Approval tokens | 32 random bytes, base64url. Stored as SHA-256 only. | `[DECISION]` |
| Passwords | None. Login is by email magic link. If passwords are ever added, use one-way hashing. | PIPC safety standard says passwords must be one-way encrypted. `[VERIFIED via search summary]` https://www.law.go.kr/LSW/admRulInfoR.do?admRulSeq=2100000281400 |

### 8.4 Scrubbing before the LLM

Before any buyer text goes to Gemini, replace with placeholders:

- Korean mobile numbers (`01[016789]-?\d{3,4}-?\d{4}`), landline numbers.
- Email addresses.
- Order numbers are kept (needed for context). Names are not sent.
- Street addresses (patterns for `시|도|구|동|로|길` followed by digits).
- Resident registration number pattern (6 digits, hyphen, 7 digits). Block the request if matched.

Unit-test the scrubber with a fixture of at least 30 Korean strings.

### 8.5 Cross-border processing

Gemini processing happens in Japan (C2). PIPA Art. 28-8 treats overseas outsourced processing as a cross-border transfer. For outsourcing needed to perform a contract, a separate consent is not required if the details are disclosed in the privacy policy under Art. 30, or notified to the data subject by a prescribed method. `[VERIFIED via search summary]` https://www.law.go.kr/LSW/eng/engLsInfoR.do?lsiSeq=270351. The legal text must be checked by counsel.

Engineering requirements:

1. Record `overseas_processing` consent from the seller at onboarding (`consents` table).
2. Keep the list of destination country, recipient, purpose and retention in `docs/legal/overseas-processing.md` (create it). The seller needs it for their own privacy policy.
3. A tenant flag `llm_enabled` turns drafting off. Default on only after consent.

### 8.6 Access logs and audit

| Control | Rule | Evidence |
|---|---|---|
| Access log for the system that handles personal information | Keep at least 1 year. Keep at least 2 years if the system handles data of 50,000 or more subjects, or unique identifiers or sensitive data. | `[VERIFIED via search summary]` https://www.law.go.kr/LSW/admRulInfoR.do?admRulSeq=2100000281400 |
| What the audit log records | Who, what action, which object, from which IP, when. No inquiry text. | `[DECISION]` |
| Events logged | Login, view of an inquiry, draft approve, reject, edit, send, secret write, secret read by job, consent, export, delete. | `[DECISION]` |
| Retention of `audit_log` | 2 years. Do not purge earlier. | `[DECISION]` (the stricter of the two rules) |
| Application logs | No personal data. Tenant appears as a hash. | `[DECISION]` |

### 8.7 Retention `[DECISION]`

| Data | Keep | Then |
|---|---|---|
| `inquiries.body_text`, `drafts.draft_text`, `sent_replies.sent_text` | 90 days after the inquiry reached a final state | Overwrite text with `NULL`, keep ids and timestamps. |
| `orders` | 180 days after `status_changed_at` | Delete row. |
| `digests` | 1 year | Delete. |
| `llm_usage`, `sync_runs` | 1 year | Delete. |
| `audit_log`, `consents` | 2 years after tenant closes | Delete. |
| Tenant closes | Delete channel secrets in Secret Manager the same day. Delete tenant data within 30 days. | Written confirmation to seller. |

These periods are the author's `[ESTIMATE]` for a minimal-retention design. The seller's own legal retention duties (for example e-commerce records) stay with the seller and with the marketplace, which holds the originals. Counsel to confirm. `[UNVERIFIED]`

### 8.8 Consent and notices to implement

| Document | Who accepts | When | Stored as |
|---|---|---|---|
| Terms of service | Seller owner | Onboarding | `consents.doc_type = 'terms'` |
| Data processing agreement (outsourcing contract, PIPA Art. 26) | Seller owner | Onboarding | `'dpa'` plus `tenants.dpa_signed_at` |
| Overseas processing notice | Seller owner | Onboarding | `'overseas_processing'` |
| AlimTalk notice (informational messages to the owner's phone) | Seller owner | Onboarding | `'kakao_notice'` |
| Buyer-facing notice | Not collected by us. The seller's own privacy policy must list us as a processor. We provide wording. | Before go-live | n/a |

The DPA must contain at least: purpose and scope of processing, ban on use outside purpose, technical and organisational safeguards, limits on sub-processing, supervision, liability for breach. `[VERIFIED via search summary]` https://www.privacy.go.kr (processing outsourcing guide).

### 8.9 Other controls

| Control | Rule |
|---|---|
| Operator access | Operator reads tenant data only through an admin CLI that writes `audit_log`. No direct production SQL during normal work. |
| Backups | Cloud SQL automated backups, 7 retained. Test a restore in week 2. |
| Dependency hygiene | `pnpm audit` in CI. Dependabot or Renovate weekly. |
| Secrets in repo | Zero. Pre-commit secret scan (`gitleaks`). |
| Rate limiting | Per-IP limit on `/a/{token}` (60 per minute). Constant-time token compare. |
| Breach plan | A one-page runbook in `docs/runbooks/incident.md` naming who is called and how tenants are told. PIPA has notification duties. Counsel to supply the periods. `[UNVERIFIED]` |

## 9. Non-functional targets `[ESTIMATE]`

| Target | Value |
|---|---|
| Sync freshness | New inquiry visible to owner within 70 minutes of being posted (hourly sync plus processing). |
| Draft latency | Under 30 seconds per draft at p95. |
| Availability | Best effort in MVP. Shared-core database has no SLA. |
| Data loss | Daily backup, so up to 24 hours in the worst case. |
| Page weight | Approval page under 100 KB, works on a phone browser. |

## 10. Environments

| Env | GCP project | Purpose |
|---|---|---|
| `dev` | local Docker Compose (Postgres 16, no GCP) | Daily coding. Marketplace calls hit recorded fixtures. |
| `prod` | `seller-pulse-prod` | Pilots. One project for MVP to stay inside one credit. `[DECISION]` |

Do not create a separate staging project in the first 90 days. It would duplicate the Cloud SQL cost.

## 11. Repository and build order

Repo layout, stack and day plan are in `docs/BUILD-PLAN.md`. Setup commands are in `docs/SETUP.md`.
Seller-facing Korean UI copy uses polite 합쇼체 (`-습니다/-입니다`) `[DECISION]` across [ko.ts](file:///Users/mac/Desktop/n8n/seller-pulse/apps/api/src/i18n/ko.ts) and Eta templates.

## 12. Open items (all `[UNVERIFIED]`)

| ID | Item | How to resolve | Needed by |
|---|---|---|---|
| U1 | Does a free-trial account (not yet upgraded) block Vertex calls? | Run the smoke test in `SETUP.md` step 12 on day 1. | Sprint day 7 |
| U2 | Does the Seoul regional endpoint serve `gemini-3.8-flash`? | Same smoke test with `VERTEX_LOCATION=asia-northeast3`. If it works, check the data-residency table again before treating it as in-Korea processing. | Sprint day 7 |
| U3 | Korean reply quality of `gemini-3.8-flash` vs `gemini-3.5-flash` | 30-case eval, sprint day 7. | Sprint day 7 |
| U4 | Is a seller sharing their own Naver "My Store" credentials with a third-party SaaS allowed by Naver's terms? | Read the Commerce API terms. Ask Naver API support. | Before the first pilot |
| U5 | Does AlimTalk sender registration need a business registration number? | Solapi guide and Solapi support. | Sprint day 9 |
| U6 | Coupang product-inquiry reply length limit | Coupang docs or one test call. | Sprint day 8 |
| U7 | Coupang call-center inquiry query parameters | https://developers.coupang.com/ko/api/cs | Phase 2 |
| U8 | Cloud SQL Seoul SSD storage rate, `pd-standard` rate | Pricing calculator, region Seoul. | Sprint day 1 |
| U9 | Whether Cloud Run Direct VPC instances count as "VM instances" for Cloud NAT gateway billing | Check first bill. | Month 1 |
| U10 | Legal retention duties and PIPA breach-notice periods | Korean privacy counsel. | Before the first paying seller |
| U11 | GitHub Actions free minutes for private repos | https://github.com/pricing | Sprint day 1 |
| U12 | Naver access-token `expires_in` value | Read it from the first real token response. | Sprint day 3 |
