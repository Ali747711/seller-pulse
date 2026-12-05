# Seller Pulse MVP: Cost Plan

Prices read on 2026-12-05 (Asia/Seoul). All amounts in USD per month unless stated. Prices exclude tax. Tags are defined in `SPEC.md` section 0.1.

The cost model is reproducible: section 4 gives every unit price and assumption. Change an assumption, recompute, update this file.

## 1. Free trial terms (what the $300 covers)

Source for this whole section: https://docs.cloud.google.com/free/docs/free-cloud-features `[VERIFIED]` (page updated 2026-11-13 per a secondary report https://adityasaini.tech/cloud-credits-deals/google-cloud-300-gemini/ `[SECONDARY]`)

| Term | Value |
|---|---|
| Credit | $300 Welcome credit, valid 90 days from signup. Cannot be paused or extended. |
| Billing during trial | You are not billed. |
| Eligibility | Never a paying user of Google Cloud, Google Maps Platform or Firebase. Never signed up for the trial before. |
| Payment method | Card required. A temporary hold of $0 to $1 is placed. |
| Not payable by the credit | Gemini platform (Vertex AI) usage if you sign up or upgrade on or after 2026-11-16. Gemini API in AI Studio. Partner models sold as managed APIs. |
| Blocked on a trial account | Adding GPUs to VMs. Google Cloud Marketplace. Quota increase requests. Windows Server images. VMware Engine. Crypto mining is prohibited. |
| End of trial | When you upgrade to a paid account, or the billing account closes (credit spent, or 90 days passed with no upgrade). |
| If the account closes | Billing is disabled. Resources stop. 30-day grace period. After that, resources are permanently deleted. |
| If you upgrade early | Trial ends. You keep unused credit until day 90. Credit still only pays for covered products. Charges beyond the credit hit your card. |
| Free Tier | Stays available during and after the trial. Not credit. Does not roll over. |
| GPU | Not needed. Not used. |

Consequences:

1. The credit can pay for Cloud Run, Cloud SQL, Compute Engine, Secret Manager, Artifact Registry, Cloud NAT and other infrastructure. `[UNVERIFIED]` for each product in the sense that the page lists restrictions, not an allow-list. Check the Billing report on day 3 to see credit applied per SKU.
2. The credit cannot pay for Vertex AI Gemini. AI cost is a card cost from the first token. See section 3.
3. Upgrade to a paid account before day 85. Put a calendar reminder on day 75.
4. Free Tier items (Artifact Registry 0.5 GB, Secret Manager 6 versions and 10,000 accesses, Cloud Scheduler 3 jobs, Logging 50 GiB, Cloud Build 2,500 minutes) are inside the numbers below as free quantities. `[VERIFIED]` same page.

## 2. Summary

### 2.1 Monthly cost by seller count

Scenario assumptions are in section 4. Columns are infrastructure that the credit can pay, and AI that the card pays.

| Line | 1 seller | 10 sellers | 50 sellers | Source |
|---|---|---|---|---|
| Cloud Run: `sp-api` (request-based, Tier 2) | 0.09 | 0.23 | 0.87 | `[ESTIMATE]` rates `[SECONDARY]` |
| Cloud Run: Jobs (sync, digest, housekeeping, Tier 2) | 0.33 | 3.28 | 16.42 | `[ESTIMATE]` rates `[SECONDARY]` |
| Cloud Scheduler (3 jobs) | 0.00 | 0.00 | 0.00 | `[VERIFIED]` 3 free jobs |
| Cloud SQL Postgres instance | 33.21 (`db-g1-small`) | 33.21 (`db-g1-small`) | 64.09 (`db-n1-standard-1`) | `[SECONDARY]` Seoul rates |
| Cloud SQL storage and backups | 3.00 | 3.00 | 5.00 | `[ESTIMATE]` |
| Secret Manager | 0.12 | 1.20 | 6.08 | `[VERIFIED]` rates |
| Artifact Registry (2 GiB stored) | 0.15 | 0.15 | 0.15 | `[VERIFIED]` rates |
| Cloud NAT + static IP | 6.81 | 7.21 | 9.01 | `[VERIFIED]` rates, usage `[ESTIMATE]` |
| Logging and Monitoring | 0.00 | 0.00 | 0.00 | `[VERIFIED]` free allotment |
| **Subtotal without n8n** | **43.71** | **48.29** | **101.62** | |
| n8n VM `e2-small` (phase 2) | 16.69 | 16.69 | 16.69 | `[SECONDARY]` rate, disk `[ESTIMATE]` |
| **Credit-eligible total with n8n** | **60.39** | **64.98** | **118.30** | |
| Vertex AI Gemini, `gemini-3.8-flash`, 2027 price (card) | 2.62 | 26.23 | 131.17 | `[VERIFIED]` rates, tokens `[ESTIMATE]` |
| **All-in with AI** | **63.02** | **91.21** | **249.48** | |
| AlimTalk to owners (13 KRW per message, excl. VAT) | 1,170 KRW | 11,700 KRW | 58,500 KRW | `[VERIFIED]` rate, 90 messages per seller `[ESTIMATE]` |

Answer to "monthly cost at 10 sellers": about **$91 per month all-in**, of which about **$65 can be paid by the credit** and about **$26 is AI paid by card**. `[ESTIMATE]`

AlimTalk is paid to the provider in KRW. It is not a Google Cloud charge and is not in the USD totals.

### 2.2 How long the $300 lasts

| Scenario | Credit-eligible spend per month | Credit used at day 90 | Result |
|---|---|---|---|
| 1 seller all 90 days, with n8n | 60.39 | about $181 | Credit not used up. About $119 expires unused. |
| 10 sellers all 90 days, with n8n | 64.98 | about $195 | Credit not used up. About $105 expires unused. |
| 50 sellers from day 1, with n8n | 118.30 | n/a | Credit used up around day 77 (300 / 118.30 x 30.4). Account closes unless upgraded. |
| Realistic ramp: month 1 build and 1 pilot, no n8n. Month 2 about 3 sellers, n8n on. Month 3 10 sellers. | 43.71, about 61.8, 64.98 | about $170 | Credit not used up. |

Conclusion `[ESTIMATE]`: **the credit lasts the full 90 days at 1 to 10 sellers.** The limit is the 90-day expiry, not the $300. Unused credit is lost on day 90. Do not under-provision to save credit. The credit would run out before day 90 only above about 40 sellers from day 1, which is not the plan.

The Vertex AI cost starts on the card from the first call, in every scenario.

## 3. The Vertex AI card cost

`[VERIFIED]` https://docs.cloud.google.com/free/docs/free-cloud-features says the credit cannot pay for Gemini platform services for signups or upgrades on or after 2026-11-16. Today is 2026-12-05. Any new trial falls under this rule.

Options:

| Option | What happens | Verdict |
|---|---|---|
| A. Upgrade to a paid billing account on day 1 and use Vertex | Vertex is billed to the card. Infrastructure is still paid by credit until day 90 or $300. | Recommended. `[DECISION]` Set the Vertex spend cap in section 5 first. |
| B. Stay on the trial and delay the LLM | Build sync, approval UI and digest with fixed templates in sprint days 1 to 6. Upgrade before day 7. | Same outcome as A, with a safer first week. Choose B if there is any doubt about card exposure. |
| C. Gemini API from AI Studio free tier | Not paid by credit. Free-tier data terms differ from Cloud terms. | Do not use for buyer text. `[UNVERIFIED]` terms, read https://ai.google.dev/gemini-api/terms before any use. |
| D. Whether a non-upgraded trial account can call Vertex at all | Not confirmed. | `[UNVERIFIED]` SPEC item U1. Test on day 1. |

AI cost per seller per month, `gemini-3.8-flash`, regional (non-global) endpoint `[ESTIMATE]`:

| Item | Assumption |
|---|---|
| Inquiries needing a draft | 10 per day per seller, 300 per month |
| Tokens per draft | 1,500 input, 600 output (output includes thinking tokens) |
| Digest | 1 per day, 4,000 input, 800 output |
| Monthly tokens per seller | Input 570,000. Output 204,000. |
| Price from 2027-01-01 (non-global) | $1.65 per 1M input, $8.25 per 1M output |
| Price through 2026-12-31 (non-global) | $0.825 per 1M input, $4.125 per 1M output |
| Cost per seller per month, 2027 price | 0.57 x 1.65 + 0.204 x 8.25 = $2.62 |
| Cost per seller per month, 2026 intro price | $1.31 |

Price source: https://cloud.google.com/vertex-ai/generative-ai/pricing `[VERIFIED]`. The page lists a Global and a Non-global price for the 3.x models. Non-global is 10% higher. Cheaper models exist (`gemini-3.5-flash-lite` non-global $0.33 in, $2.75 out, which would be about $0.75 per seller) but its data-residency listing shows US, EU and India only, not Japan or Korea. `[VERIFIED]` https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/data-residency. Do not use it for buyer text.

Cost levers if AI cost is too high:

1. Skip drafts for inquiries that match a seller FAQ rule (shipping status from order data).
2. Cap drafts per tenant per day (`tenants.llm_daily_usd_cap`, default $2.00 per day `[ESTIMATE]`).
3. Keep the prompt short. Cache the store profile with context caching only after the cost is shown to matter.

## 4. Unit prices and assumptions

### 4.1 Unit prices

| Service | Unit price | Source |
|---|---|---|
| Cloud Run request-based, Tier 2 (Seoul): CPU while busy | $0.0000336 per vCPU-second | `[SECONDARY]` https://exodus.elim.io/blog/choosing-a-cloud-run-region and https://tools.finitizer.com/cloud-run-cost-calculator |
| Cloud Run request-based, Tier 2: memory while busy | $0.0000035 per GiB-second | same |
| Cloud Run request-based, idle min instance | $0.0000035 per vCPU-second and per GiB-second | same |
| Cloud Run requests | $0.40 per million, first 2 million free | `[VERIFIED]` https://cloud.google.com/run/pricing |
| Cloud Run jobs and instance-based, Tier 2 | $0.0000216 per vCPU-second, $0.0000024 per GiB-second (1.2 x Tier 1 $0.000018 and $0.000002) | `[SECONDARY]` Exodus page. Tier 1 `[VERIFIED]` https://cloud.google.com/run/pricing |
| Cloud Run region tier | Seoul `asia-northeast3` is Tier 2 | `[VERIFIED]` https://cloud.google.com/run/pricing |
| Cloud Run free tier | Applied as a spend discount using Tier 1 prices. **Ignored in this model** (conservative). | `[VERIFIED]` same page |
| Cloud Scheduler | $0.10 per job per 31 days. 3 jobs free per billing account. | `[VERIFIED]` https://cloud.google.com/scheduler/pricing |
| Cloud SQL `db-f1-micro`, Seoul, Postgres, single zone | $0.0137 per hour | `[SECONDARY]` https://instances.usage.ai/gcp/sql/region/asia-northeast3 |
| Cloud SQL `db-g1-small`, Seoul | $0.0455 per hour ($33.21 per 730 h) | same |
| Cloud SQL `db-n1-standard-1`, Seoul | $0.0878 per hour ($64.09 per 730 h) | same |
| Cloud SQL SSD storage | us-central1 single-zone is $0.000232877 per GiB-hour (about $0.17 per GiB-month). Seoul rate not found. Model uses $3 for 10 GiB plus backups at 1 to 10 sellers, $5 at 50. | us-central1 `[VERIFIED]` https://cloud.google.com/sql/pricing. Seoul `[UNVERIFIED]` (SPEC U8). |
| Cloud SQL shared-core note | `db-f1-micro` and `db-g1-small` are not covered by the Cloud SQL SLA. | `[VERIFIED]` https://cloud.google.com/sql/pricing |
| Secret Manager | Active versions: first 6 free, then $0.000082192 per hour (about $0.06 per version-month). Access: first 10,000 free, then $0.03 per 10,000. Rotation notifications: 3 free then $0.05. | `[VERIFIED]` https://cloud.google.com/secret-manager/pricing |
| Artifact Registry | First 0.5 GiB free, then $0.000136986 per GiB-hour (about $0.10 per GiB-month). Same-region transfer free. | `[VERIFIED]` https://cloud.google.com/artifact-registry/pricing |
| Cloud NAT (public) | Gateway $0.0014 per VM per hour up to 32 VMs. $0.045 per GiB processed. $0.005 per hour per external IP. | `[VERIFIED]` https://cloud.google.com/nat/pricing |
| Compute Engine `e2-small`, Seoul | $0.0215 per hour ($15.69 per month) | `[SECONDARY]` https://instances.usage.ai/gcp/compute/e2-small and https://gcloud-compute.com/e2-small.html |
| Logging | First 50 GiB per project per month free. Then $0.50 per GiB. | `[VERIFIED]` https://cloud.google.com/stackdriver/pricing |
| Cloud Build | 2,500 build-minutes per month free (`e2-standard-2`). | `[VERIFIED]` https://docs.cloud.google.com/free/docs/free-cloud-features |
| Vertex AI `gemini-3.8-flash` | Section 3. | `[VERIFIED]` https://cloud.google.com/vertex-ai/generative-ai/pricing |
| AlimTalk | 13 KRW per message excl. VAT. | `[VERIFIED]` https://solapi.com/pricing |

Why the secondary sources: Google's pricing pages show only one region (Iowa) in the page text. Seoul numbers come from sites that republish the Cloud Billing Catalog API. Verify with the Pricing Calculator (https://cloud.google.com/products/calculator) before committing to a budget. `[DECISION]`

### 4.2 Usage assumptions per seller `[ESTIMATE]`

| Assumption | Value |
|---|---|
| Orders | 30 per day |
| Inquiries | 10 per day |
| Sync job time per seller per hourly run | 20 seconds on 1 vCPU, 0.5 GiB (includes drafts). 720 runs per month. |
| `sp-api` busy time | 2,000 seconds per month base plus 450 seconds per seller |
| Secrets | 2 per seller (Naver, Coupang), 1 version each, plus 6 app secrets |
| Secret accesses | 1 per seller per run, 720 per seller per month |
| NAT | 1 static IP, 3 NAT-assigned instances on average, 1 GiB per seller per month |
| Artifact Registry | 2 GiB stored, images pruned to the latest 5 |
| Logs | Below 50 GiB per month |
| n8n | `e2-small` plus about $1 for a 20 GB standard disk. Disk price not verified. |

### 4.3 n8n alternatives priced (always on, 1 vCPU, 1 GiB, Seoul) `[ESTIMATE]`

| Option | Calculation | Monthly |
|---|---|---|
| Cloud Run, min 1 instance, request-based | CPU 2,628,000 s x $0.0000035 + memory 2,628,000 s x $0.0000035 | $18.40 plus busy time. CPU throttled when idle. Schedule triggers unreliable. |
| Cloud Run, instance-based | 2,628,000 s x $0.0000216 + 2,628,000 s x $0.0000024 | $63.07 |
| `e2-small` VM (recommended) | $0.0215 x 730 + $1 disk | $16.69 |

### 4.4 Recompute script

Keep this in `scripts/cost-model.py` in the repo.

```python
H = 730
def monthly(n, sql="g1-small", n8n=True, ai_in_per_m=1.65, ai_out_per_m=8.25):
    busy = 2000 + 450 * n
    api = busy * 0.0000336 + busy * 0.5 * 0.0000035
    job_s = 720 * 20 * n
    jobs = job_s * 0.0000216 + job_s * 0.5 * 0.0000024
    sql_inst = {"f1-micro": 0.0137, "g1-small": 0.0455, "n1-standard-1": 0.0878}[sql] * H
    sql_store = 3.0 if n <= 10 else 5.0
    secrets = max(0, 2 * n + 6 - 6) * 0.000082192 * H + max(0, 720 * n - 10000) / 10000 * 0.03
    ar = (2 - 0.5) * 0.000136986 * H
    nat = 0.0014 * 3 * H + 0.005 * H + 0.045 * (n + 1)
    vm = (0.0214914 * H + 1.0) if n8n else 0.0
    infra = api + jobs + sql_inst + sql_store + secrets + ar + nat + vm
    ai = 0.57 * n * ai_in_per_m + 0.204 * n * ai_out_per_m
    return round(infra, 2), round(ai, 2)

for n, sql in ((1, "g1-small"), (10, "g1-small"), (50, "n1-standard-1")):
    print(n, monthly(n, sql))
```

Expected output: `1 (60.39, 2.62)`, `10 (64.98, 26.23)`, `50 (118.3, 131.17)`.

## 5. Budgets, caps and quotas to set on day one

Alerts-only budgets do not stop spending. `[VERIFIED]` https://cloud.google.com/billing/docs/how-to/budgets

### 5.1 Billing

| # | Control | Value | How |
|---|---|---|---|
| 1 | Alerts-only budget, whole billing account | $100 per month. Alerts at 50%, 80%, 100% actual and 100% forecast. `[ESTIMATE]` about 1.5 times the expected 10-seller infrastructure cost. | `SETUP.md` step 5 |
| 2 | Spend cap budget, project `seller-pulse-prod`, service Gemini Enterprise Agent Platform (Vertex AI), SKU group `C7E2-9256-1C43` | $40 per month. `[ESTIMATE]` 1.5 times the 10-seller AI cost. | Console. `SETUP.md` step 6 |
| 3 | Spend cap budget, same project, service Cloud Run, `152E-C115-5142` | $30 per month. `[ESTIMATE]` | Console |
| 4 | Credit and expiry reminders | Day 60: check credit used. Day 75: decide upgrade. Day 85: upgrade done. | Calendar |
| 5 | Optional automatic stop | Budget to Pub/Sub to a function that disables billing. Do not enable in the first month: it stops everything including the database. | https://cloud.google.com/billing/docs/how-to/notify `[VERIFIED]` |

Spend cap facts `[VERIFIED]` https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps:

- Scope is one project and one eligible service. Eligible today: Gemini API, Gemini Enterprise Agent Platform (Vertex AI), Cloud Run, Cloud Run functions.
- Alerts go out at 50%, 80% and 100%. At more than 100% of gross estimated cost, new usage of that service in that project is paused for the rest of the budget period, unless lifted by hand. In-flight requests finish.
- Cost is gross and estimated from list prices. It ignores credits and discounts.
- Spend caps do not pause fixed usage of persistent resources such as Cloud SQL storage and compute.
- Create it in the console. The `gcloud billing budgets create` command has no spend-cap flag. `[SECONDARY]` https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps. The REST API supports it. `[SECONDARY]` https://docs.cloud.google.com/billing/docs/how-to/budget-api-spend-cap
- Because gross cost ignores credit, the Cloud Run cap of $30 counts list price even while credit pays the bill. Expected Cloud Run list cost at 10 sellers is about $3.5, so the cap is far away.

### 5.2 Runtime limits (in `SETUP.md` commands)

| Control | Value |
|---|---|
| `sp-api` max instances | 3 |
| `sp-api` concurrency | 40 |
| `sp-sync` task timeout | 15 minutes |
| `sp-sync` retries | 1 |
| `sp-sync` parallelism | 1 task |
| Cloud SQL storage auto-increase | Off for the first month. A runaway table then fails loudly instead of billing. Set a monitoring alert at 80% disk. `[DECISION]` |
| Cloud SQL `max_connections` | Leave default. App pool max 5 per instance. |
| App-level LLM cap | `tenants.llm_daily_usd_cap` per tenant. Env `LLM_GLOBAL_DAILY_USD_CAP=5` `[ESTIMATE]`. Stop drafting at the cap and alert. |
| App-level draft cap | 50 drafts per tenant per day. |
| Vertex request-rate quota | Lower the per-minute quota for the model in the console, region `asia-northeast1`. The exact quota name was not read. `[UNVERIFIED]` Free-trial accounts cannot request quota increases, but lowering is not an increase. |

## 6. Cost watch list

| Item | Why it can surprise | Check |
|---|---|---|
| Cloud NAT gateway hours | If Cloud Run Direct VPC instances each count as a NAT VM, a burst of instances raises the hourly gateway cost. Max `sp-api` instances is 3. | First bill, SPEC U9 |
| All traffic through NAT | With `--vpc-egress=all-traffic`, calls to Google APIs go via the VPC. Without Private Google Access they would pay NAT data processing. The subnet enables Private Google Access. | Billing report SKU "Cloud NAT data processing" |
| Cloud SQL public IPv4 | Not used. The instance has private IP only. | `gcloud sql instances describe` |
| Idle `e2-small` | Runs 24 hours. Stop it when no client workflow needs it. | Weekly |
| Logs | A debug log of full API responses can exceed 50 GiB. Never log bodies. | Logs volume metric |
| Egress to internet | Not modelled. Payloads are small. | Billing report |
| Currency and tax | USD list prices, no VAT. | n/a |
