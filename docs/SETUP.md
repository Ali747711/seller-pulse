# Seller Pulse: Day-One Setup (gcloud checklist)

Written 2026-12-05 (Asia/Seoul). Tags are defined in `SPEC.md` section 0.1.

## 0. How to use this file

- Run the steps in order. Steps are numbered 1 to 15. Other docs refer to them by number: step 5 = budget, step 6 = spend caps, step 8 = egress IP, step 12 = Vertex smoke test, step 14 = Cloud Build trigger.
- Every command runs in a bash shell on the operator's own machine (Cloud Shell works too). An AI agent may prepare commands but the **owner runs steps 1, 5, 6 and 15** because they touch billing.
- Commands are written to be re-runnable where the tool allows it. A command that fails with "already exists" is fine to skip.
- Flag names for `gcloud billing budgets create`, `gcloud run deploy`, `gcloud run jobs create`, `gcloud compute routers nats create`, `gcloud sql instances create`, `gcloud scheduler jobs create http` and `gcloud artifacts repositories create` were checked against the gcloud reference pages on 2026-12-05. `[VERIFIED]` https://cloud.google.com/sdk/gcloud/reference. `gcloud` itself was **not** run while writing this file. Run `gcloud <command> --help` when a command errors. Anything else is tagged where it is used.
- Expected duration: 60 to 90 minutes. Cloud SQL creation takes 5 to 15 minutes. `[ESTIMATE]`

## 1. Prerequisites

| Item | Value |
|---|---|
| Account | A Google account that will own the project and the trial |
| Billing | Free trial activated. $300 credit, 90 days. Card required. `[VERIFIED]` https://docs.cloud.google.com/free/docs/free-cloud-features (see `COSTS.md` section 1) |
| Tools | `gcloud` (current version), `openssl`, `curl`, `git`, `docker` (optional) |
| Region | `asia-northeast3` (Seoul). The Gemini calls use `asia-northeast1` (Tokyo). See `SPEC.md` section 3.4. |

## Step 1. Project, billing link and gcloud config

```bash
gcloud auth login

# Choose a globally unique project id. "seller-pulse-prod" is the name used in the docs.
export PROJECT_ID=seller-pulse-prod
export REGION=asia-northeast3
export VERTEX_LOCATION=asia-northeast1

gcloud projects create "$PROJECT_ID" --name="Seller Pulse"

# Find the billing account id (format XXXXXX-XXXXXX-XXXXXX), status must be open=True
gcloud billing accounts list
export BILLING_ACCOUNT_ID=XXXXXX-XXXXXX-XXXXXX      # replace

gcloud billing projects link "$PROJECT_ID" --billing-account="$BILLING_ACCOUNT_ID"

gcloud config set project "$PROJECT_ID"
gcloud config set run/region "$REGION"
gcloud config set artifacts/location "$REGION"
gcloud config set compute/region "$REGION"
gcloud config set compute/zone "${REGION}-a"

export PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
echo "$PROJECT_NUMBER"
```

Save the exports in `~/.seller-pulse.env` (not in the repo) so later steps can `source` them:

```bash
cat > ~/.seller-pulse.env <<ENV
export PROJECT_ID=$PROJECT_ID
export PROJECT_NUMBER=$PROJECT_NUMBER
export REGION=$REGION
export VERTEX_LOCATION=$VERTEX_LOCATION
export BILLING_ACCOUNT_ID=$BILLING_ACCOUNT_ID
ENV
```

Check:

```bash
gcloud billing projects describe "$PROJECT_ID" --format='value(billingEnabled)'   # expect True
```

## Step 2. Enable APIs

```bash
source ~/.seller-pulse.env

gcloud services enable \
  run.googleapis.com \
  cloudscheduler.googleapis.com \
  sqladmin.googleapis.com \
  secretmanager.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  aiplatform.googleapis.com \
  compute.googleapis.com \
  servicenetworking.googleapis.com \
  billingbudgets.googleapis.com \
  logging.googleapis.com \
  monitoring.googleapis.com \
  iam.googleapis.com \
  cloudresourcemanager.googleapis.com
```

`aiplatform.googleapis.com` is the API host for Vertex AI, now named Gemini Enterprise Agent Platform. `[VERIFIED]` https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations

Check:

```bash
gcloud services list --enabled --format='value(config.name)' | sort
```

## Step 3. Service accounts and roles

| Service account | Used by | Roles |
|---|---|---|
| `sp-api` | Cloud Run service `sp-api` | `secretmanager.secretAccessor`, custom `spSecretWriter`, `logging.logWriter`, `monitoring.metricWriter` |
| `sp-worker` | Jobs `sp-sync`, `sp-digest`, `sp-housekeeping` | `secretmanager.secretAccessor`, `aiplatform.user`, `logging.logWriter`, `monitoring.metricWriter` |
| `sp-migrator` | Job `sp-migrate` | `logging.logWriter`, access to secret `db-migrator-password` only |
| `sp-scheduler` | Cloud Scheduler | `run.invoker` on each job (step 13) |
| `sp-deployer` | Cloud Build | `run.admin`, `artifactregistry.writer`, `iam.serviceAccountUser` on the four runtime accounts, `logging.logWriter` |

```bash
source ~/.seller-pulse.env

for SA in sp-api sp-worker sp-migrator sp-scheduler sp-deployer; do
  gcloud iam service-accounts create "$SA" --display-name="$SA"
done

sa() { echo "$1@${PROJECT_ID}.iam.gserviceaccount.com"; }
grant() { gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:$(sa $1)" --role="$2" --condition=None --quiet >/dev/null; }

# Custom role: create, rotate and delete tenant secrets. No read.
gcloud iam roles create spSecretWriter --project="$PROJECT_ID" \
  --title="Seller Pulse secret writer" \
  --permissions=secretmanager.secrets.create,secretmanager.secrets.delete,secretmanager.versions.add,secretmanager.versions.destroy

# sp-api
grant sp-api roles/secretmanager.secretAccessor
grant sp-api "projects/${PROJECT_ID}/roles/spSecretWriter"
grant sp-api roles/logging.logWriter
grant sp-api roles/monitoring.metricWriter

# sp-worker
grant sp-worker roles/secretmanager.secretAccessor
grant sp-worker roles/aiplatform.user
grant sp-worker roles/logging.logWriter
grant sp-worker roles/monitoring.metricWriter

# sp-migrator (secret access is granted per secret in step 10)
grant sp-migrator roles/logging.logWriter

# sp-deployer
grant sp-deployer roles/run.admin
grant sp-deployer roles/artifactregistry.writer
grant sp-deployer roles/logging.logWriter
for RUNTIME in sp-api sp-worker sp-migrator; do
  gcloud iam service-accounts add-iam-policy-binding "$(sa $RUNTIME)" \
    --member="serviceAccount:$(sa sp-deployer)" --role=roles/iam.serviceAccountUser --quiet >/dev/null
done
```

Notes:

- `sp-deployer` may also need `roles/cloudbuild.builds.builder` and storage access to the Cloud Build source bucket when a trigger runs under a user-specified service account. `[UNVERIFIED]` Add them if the first build in step 14 fails with a permission error, and record which ones were needed.
- The roles are project-level for simplicity. Narrowing to per-secret bindings is a later hardening step (`SPEC.md` section 4.4).

Check:

```bash
gcloud iam service-accounts list --format='value(email)'
gcloud projects get-iam-policy "$PROJECT_ID" --flatten='bindings[].members' \
  --filter='bindings.members:sp-' --format='table(bindings.members,bindings.role)'
```

## Step 4. Artifact Registry

```bash
source ~/.seller-pulse.env

gcloud artifacts repositories create sp-images \
  --repository-format=docker \
  --location="$REGION" \
  --description="Seller Pulse images"
```

Cleanup policy: keep the 5 newest versions, delete versions older than 7 days. This holds the repository near the free 0.5 GB. `[VERIFIED]` free tier in `COSTS.md` section 4.1. Policy file format `[VERIFIED]` https://cloud.google.com/artifact-registry/docs/repositories/cleanup-policy. A keep policy only exempts versions. A delete policy is required as well.

Create `infra/artifact-cleanup.json` in the repo:

```json
[
  {
    "name": "delete-old",
    "action": { "type": "Delete" },
    "condition": { "tagState": "any", "olderThan": "7d" }
  },
  {
    "name": "keep-newest-5",
    "action": { "type": "Keep" },
    "mostRecentVersions": { "keepCount": 5 }
  }
]
```

```bash
# Dry run first. Then apply for real. Policies take effect within about one day.
gcloud artifacts repositories set-cleanup-policies sp-images \
  --location="$REGION" --policy=infra/artifact-cleanup.json --dry-run
gcloud artifacts repositories set-cleanup-policies sp-images \
  --location="$REGION" --policy=infra/artifact-cleanup.json --no-dry-run
```

`[UNVERIFIED]` that the `olderThan` value `7d` and the flag `--no-dry-run` are accepted. If either errors, read `gcloud artifacts repositories set-cleanup-policies --help` and the docs page above.

Check:

```bash
gcloud artifacts repositories describe sp-images --location="$REGION" --format='value(name,format)'
```

## Step 5. Budget alerts (alerts only)

Run by the owner. Alerts-only budgets do **not** stop spending. `[VERIFIED]` https://cloud.google.com/billing/docs/how-to/budgets. Values come from `COSTS.md` section 5.1.

```bash
source ~/.seller-pulse.env

gcloud billing budgets create \
  --billing-account="$BILLING_ACCOUNT_ID" \
  --display-name="seller-pulse-alerts-100usd" \
  --budget-amount=100USD \
  --threshold-rule=percent=0.5 \
  --threshold-rule=percent=0.8 \
  --threshold-rule=percent=1.0 \
  --threshold-rule=percent=1.0,basis=forecasted-spend
```

The example in the gcloud reference uses `--budget-amount=100.75USD` and `--threshold-rule=percent=0.75,basis=forecasted-spend`. `[VERIFIED]` https://cloud.google.com/sdk/gcloud/reference/billing/budgets/create

Check:

```bash
gcloud billing budgets list --billing-account="$BILLING_ACCOUNT_ID"
```

Email recipients default to billing administrators. Add the operator's email in the console if it differs.

## Step 6. Spend caps (console only)

Run by the owner. `gcloud billing budgets create` has no spend-cap flag. `[SECONDARY]` https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps. The console procedure below is from that page. `[VERIFIED]`

Create two budgets. Menu: Billing → **Budgets & alerts** → **Create new budget**.

| Field | Budget A (AI) | Budget B (Cloud Run) |
|---|---|---|
| Define | Select **Spend cap enforcement** (not "Alerts only"). Name: `sp-cap-vertex-40usd` | Select **Spend cap enforcement**. Name: `sp-cap-run-30usd` |
| Scope: project | `seller-pulse-prod` | `seller-pulse-prod` |
| Scope: service | Gemini Enterprise Agent Platform (Vertex AI), SKU group `C7E2-9256-1C43` | Cloud Run, `152E-C115-5142` |
| Amount | `40` USD (`[ESTIMATE]`, see `COSTS.md` section 5.1) | `30` USD (`[ESTIMATE]`) |
| Alerts | Fixed: 50%, 80%, 100% to billing admins and project owners | Same |

Rules from the docs:

- A spend cap budget cannot be converted from an alerts-only budget.
- Time range is fixed to Monthly. One project and one service per cap.
- At more than 100% of gross estimated cost, new usage of that service in that project is paused. Enforcement is not instant, so the owner stays responsible for overage during reporting delay.
- Caps do not pause Cloud SQL or other fixed resources.

If the console does not offer the service in the list (the eligible list may change), write the reason in `docs/runbooks/day1-results.md` and rely on the app-level caps in `COSTS.md` section 5.2.

## Step 7. Network: VPC, subnet, Private Google Access

```bash
source ~/.seller-pulse.env

gcloud compute networks create sp-vpc --subnet-mode=custom

# /24 gives Cloud Run Direct VPC egress enough addresses for 3 instances plus job tasks.
gcloud compute networks subnets create sp-subnet \
  --network=sp-vpc \
  --region="$REGION" \
  --range=10.10.0.0/24 \
  --enable-private-ip-google-access
```

Direct VPC egress needs IP addresses from this subnet per instance. `[UNVERIFIED]` the minimum subnet size. If a deploy fails with an IP-exhaustion error, create a larger subnet. Read https://cloud.google.com/run/docs/configuring/vpc-direct-vpc.

Check:

```bash
gcloud compute networks subnets describe sp-subnet --region="$REGION" \
  --format='value(ipCidrRange,privateIpGoogleAccess)'      # expect 10.10.0.0/24 True
```

## Step 8. Cloud NAT with one static egress IP

This single IP is what sellers add to the Naver "API call IP" list (max 3) and to the Coupang key IP list (max 10). `[VERIFIED]` see `INTEGRATIONS.md` sections 1.1 and 2.1. Do not delete or recreate the address later. A new IP forces every seller to update allow-lists.

```bash
source ~/.seller-pulse.env

gcloud compute addresses create sp-egress-ip --region="$REGION"

gcloud compute routers create sp-router --network=sp-vpc --region="$REGION"

gcloud compute routers nats create sp-nat \
  --router=sp-router \
  --region="$REGION" \
  --nat-external-ip-pool=sp-egress-ip \
  --nat-all-subnet-ip-ranges

# The address to give to sellers:
gcloud compute addresses describe sp-egress-ip --region="$REGION" --format='value(address)'
```

Write the printed address into `docs/runbooks/day1-results.md` under "EGRESS_IP". It becomes the `EGRESS_IP` environment variable of `sp-api` (`BUILD-PLAN.md` section 5).

Verification of the egress path happens in step 11 (job `sp-ipcheck`).

## Step 9. Private services access and Cloud SQL

```bash
source ~/.seller-pulse.env

# Private services access (peering range for Cloud SQL private IP)
gcloud compute addresses create sp-psa-range \
  --global --purpose=VPC_PEERING --prefix-length=20 --network=sp-vpc

gcloud services vpc-peerings connect \
  --service=servicenetworking.googleapis.com \
  --ranges=sp-psa-range \
  --network=sp-vpc

# Cloud SQL: Postgres 16, Enterprise edition, private IP only
gcloud sql instances create sp-pg \
  --database-version=POSTGRES_16 \
  --edition=enterprise \
  --tier=db-g1-small \
  --region="$REGION" \
  --availability-type=zonal \
  --network=projects/${PROJECT_ID}/global/networks/sp-vpc \
  --no-assign-ip \
  --storage-type=SSD \
  --storage-size=10 \
  --no-storage-auto-increase \
  --backup-start-time=18:00 \
  --deletion-protection
```

Choices:

| Flag | Reason |
|---|---|
| `db-g1-small`, `enterprise` | Priced in `COSTS.md`. Shared core has no SLA. `[VERIFIED]` https://cloud.google.com/sql/pricing |
| `--no-assign-ip` | No public IPv4. Avoids a public-IP charge and an attack surface. |
| `--no-storage-auto-increase` | A runaway table fails loudly instead of billing. `[DECISION]` in `COSTS.md` section 5.2. Add a 80% disk alert in step 15. |
| `--backup-start-time=18:00` | The flag is UTC `[VERIFIED]`. 18:00 UTC is 03:00 in Asia/Seoul. |
| No point-in-time recovery yet | It adds log storage. Turn on at roadmap week 11 (`BUILD-PLAN.md` section 7). `[DECISION]` |
| `--deletion-protection` | Prevents accidental delete. |

Peering range prefix length 20 is `[UNVERIFIED]` as the right size. A /24 or larger is typical. Use the value the Cloud SQL private IP docs recommend if the command errors: https://cloud.google.com/sql/docs/postgres/configure-private-services-access

Check:

```bash
gcloud sql instances describe sp-pg \
  --format='yaml(state,settings.tier,settings.edition,ipAddresses,settings.ipConfiguration.ipv4Enabled)'
# expect state RUNNABLE, one PRIVATE address, ipv4Enabled false
```

## Step 10. Secrets, database and database users

Passwords are generated locally and go straight into Secret Manager. They are never printed or stored in files.

```bash
source ~/.seller-pulse.env

mk_secret() {   # name, value-from-stdin
  gcloud secrets create "$1" --replication-policy=user-managed --locations="$REGION" --quiet 2>/dev/null || true
  gcloud secrets versions add "$1" --data-file=-
}

openssl rand -base64 24 | tr -d '/+=\n' | mk_secret db-app-password
openssl rand -base64 24 | tr -d '/+=\n' | mk_secret db-migrator-password
openssl rand -base64 48 | tr -d '/+=\n' | mk_secret session-secret
openssl rand -base64 48 | tr -d '/+=\n' | mk_secret token-hmac-secret

# Give the migrator account access to its own password only
gcloud secrets add-iam-policy-binding db-migrator-password \
  --member="serviceAccount:sp-migrator@${PROJECT_ID}.iam.gserviceaccount.com" \
  --role=roles/secretmanager.secretAccessor --quiet >/dev/null

# Database and users
gcloud sql databases create sellerpulse --instance=sp-pg

gcloud sql users create sp_migrator --instance=sp-pg \
  --password="$(gcloud secrets versions access latest --secret=db-migrator-password)"
gcloud sql users create sp_app --instance=sp-pg \
  --password="$(gcloud secrets versions access latest --secret=db-app-password)"
```

Notes:

- The password appears briefly in the local process list. Run this step only on the operator's own machine or Cloud Shell. `[DECISION]`
- Secrets use user-managed replication pinned to `asia-northeast3`, as in `SPEC.md` section 3.2. `[UNVERIFIED]` The flags `--replication-policy=user-managed --locations` were not checked against the gcloud reference. Run `gcloud secrets create --help` on first use.
- Users created through the Cloud SQL API may be members of the `cloudsqlsuperuser` role. `[UNVERIFIED]` Migration `0001` must run `REVOKE cloudsqlsuperuser FROM sp_app;`, create all tables owned by `sp_migrator`, and grant only `SELECT, INSERT, UPDATE, DELETE` on them to `sp_app`. The isolation tests (`BUILD-PLAN.md` day 2) assert that `sp_app` has `rolbypassrls = false` and is not a member of `cloudsqlsuperuser`.
- Marketplace credentials are **not** created here. `sp-api` creates one secret per channel account at onboarding.
- Solapi secrets (`solapi-api-key`, `solapi-api-secret`, `solapi-sender-key`) are created on sprint day 9 with the same `mk_secret` function.

Check:

```bash
gcloud secrets list --format='table(name,replication.userManaged.replicas[0].location)'
gcloud sql users list --instance=sp-pg
```

## Step 11. Build the first image and deploy Cloud Run

Prerequisite: the repo skeleton exists with the `Dockerfile` and a `/healthz` route (`BUILD-PLAN.md` day 1). Build and push:

```bash
source ~/.seller-pulse.env
export IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/sp-images/sp:day1"

gcloud builds submit --tag "$IMAGE" .
```

`gcloud builds submit` uses the default Cloud Build account in this step. Grant it `roles/artifactregistry.writer` if the push fails. `[UNVERIFIED]`

Look up the private IP of the database:

```bash
export DB_HOST="$(gcloud sql instances describe sp-pg --format='value(ipAddresses[0].ipAddress)')"
echo "$DB_HOST"       # expect a 10.x address
export EGRESS_IP="$(gcloud compute addresses describe sp-egress-ip --region="$REGION" --format='value(address)')"
```

Common flags (copy into a shell variable so every command uses the same network settings):

```bash
export NET_FLAGS="--network=sp-vpc --subnet=sp-subnet --vpc-egress=all-traffic"
```

`--vpc-egress=all-traffic` sends all outbound traffic through the VPC, so every call to Naver and Coupang leaves from the NAT address. `[VERIFIED]` https://cloud.google.com/sdk/gcloud/reference/run/deploy (values `all-traffic`, `private-ranges-only`; `all` is deprecated)

### 11a. Migration job

```bash
gcloud run jobs create sp-migrate \
  --image="$IMAGE" \
  --region="$REGION" \
  --service-account="sp-migrator@${PROJECT_ID}.iam.gserviceaccount.com" \
  --command=node --args=apps/worker/dist/migrate.js \
  $NET_FLAGS \
  --tasks=1 --max-retries=0 --task-timeout=10m \
  --set-env-vars="APP_ENV=prod,GCP_PROJECT=${PROJECT_ID},DB_HOST=${DB_HOST},DB_NAME=sellerpulse,DB_USER=sp_migrator" \
  --set-secrets="DB_PASSWORD=db-migrator-password:latest"
```

### 11b. API service

```bash
gcloud run deploy sp-api \
  --image="$IMAGE" \
  --region="$REGION" \
  --service-account="sp-api@${PROJECT_ID}.iam.gserviceaccount.com" \
  --allow-unauthenticated \
  --min-instances=0 --max-instances=3 \
  --concurrency=40 \
  --cpu=1 --memory=512Mi \
  --timeout=60s \
  $NET_FLAGS \
  --set-env-vars="APP_ENV=prod,GCP_PROJECT=${PROJECT_ID},DB_HOST=${DB_HOST},DB_NAME=sellerpulse,DB_USER=sp_app,EGRESS_IP=${EGRESS_IP}" \
  --set-secrets="DB_PASSWORD=db-app-password:latest,SESSION_SECRET=session-secret:latest,TOKEN_HMAC_SECRET=token-hmac-secret:latest"

export API_URL="$(gcloud run services describe sp-api --region="$REGION" --format='value(status.url)')"
gcloud run services update sp-api --region="$REGION" --update-env-vars="APP_BASE_URL=${API_URL}"
```

Values match `COSTS.md` section 5.2 (max instances 3, concurrency 40). The service is public. Access control is the signed approval token plus the session cookie (`SPEC.md` section 3.2). `[DECISION]`

Memory 512Mi and 1 CPU are `[ESTIMATE]`. Raise if the container restarts.

### 11c. Sync, digest and housekeeping jobs

```bash
JOB_ENV="APP_ENV=prod,GCP_PROJECT=${PROJECT_ID},DB_HOST=${DB_HOST},DB_NAME=sellerpulse,DB_USER=sp_app,VERTEX_LOCATION=${VERTEX_LOCATION},VERTEX_MODEL=gemini-3.8-flash,LLM_GLOBAL_DAILY_USD_CAP=5,APPROVAL_TOKEN_TTL_HOURS=24,APP_BASE_URL=${API_URL}"
JOB_SECRETS="DB_PASSWORD=db-app-password:latest,TOKEN_HMAC_SECRET=token-hmac-secret:latest"

mkjob() {  # name, entrypoint, timeout
  gcloud run jobs create "$1" \
    --image="$IMAGE" --region="$REGION" \
    --service-account="sp-worker@${PROJECT_ID}.iam.gserviceaccount.com" \
    --command=node --args="$2" \
    $NET_FLAGS \
    --tasks=1 --parallelism=1 --max-retries=1 --task-timeout="$3" \
    --cpu=1 --memory=512Mi \
    --set-env-vars="$JOB_ENV" --set-secrets="$JOB_SECRETS"
}

mkjob sp-sync         apps/worker/dist/sync.js         15m
mkjob sp-digest       apps/worker/dist/digest.js       10m
mkjob sp-housekeeping apps/worker/dist/housekeeping.js 10m
```

Retries 1, timeout 15 minutes and parallelism 1 match `COSTS.md` section 5.2. The Solapi secrets are added on sprint day 9 with `gcloud run jobs update <job> --update-secrets=...`.

### 11d. Egress IP check

```bash
gcloud run jobs create sp-ipcheck \
  --image="$IMAGE" --region="$REGION" \
  --service-account="sp-worker@${PROJECT_ID}.iam.gserviceaccount.com" \
  --command=node \
  --args="^@^-e@fetch('https://api.ipify.org').then(r=>r.text()).then(t=>console.log('EGRESS='+t))" \
  $NET_FLAGS --tasks=1 --max-retries=0

gcloud run jobs execute sp-ipcheck --region="$REGION" --wait
gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="sp-ipcheck" AND textPayload:"EGRESS="' \
  --limit=1 --format='value(textPayload)'
```

Expected: `EGRESS=` followed by the same address printed in step 8. If it differs, the job is not routed through the NAT: re-check `--vpc-egress=all-traffic` and the subnet. Delete the job after the check:

```bash
gcloud run jobs delete sp-ipcheck --region="$REGION" --quiet
```

`^@^` is the gcloud syntax for choosing a different list delimiter, so the commas inside the script are not split. `[UNVERIFIED]` Read `gcloud topic escaping` if it errors.

### 11e. Smoke checks

```bash
curl -s -o /dev/null -w "%{http_code}\n" "${API_URL}/health"        # expect 200 (Google Frontend reserves /healthz on *.run.app)
gcloud run jobs execute sp-migrate --region="$REGION" --wait        # expect success once migrations exist
```

## Step 12. Vertex AI smoke test (resolves SPEC U1 and U2)

Run from the operator's machine with the owner's credentials. Three calls. Record each result in `docs/runbooks/day1-results.md`.

```bash
source ~/.seller-pulse.env
TOKEN="$(gcloud auth print-access-token)"
BODY='{"contents":{"role":"user","parts":{"text":"한 문장으로 인사해 주세요."}}}'

call() {  # location, model
  echo "== $1 / $2"
  curl -s -w "\nHTTP %{http_code}\n" -X POST \
    -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
    "https://${1}-aiplatform.googleapis.com/v1/projects/${PROJECT_ID}/locations/${1}/publishers/google/models/${2}:generateContent" \
    -d "$BODY"
}

call asia-northeast1 gemini-3.8-flash     # planned default
call asia-northeast3 gemini-3.8-flash     # U2: is Seoul served?
call asia-northeast1 gemini-3.5-flash     # fallback
```

Request shape `[VERIFIED]` https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations

Decision table:

| Result | Meaning | Action |
|---|---|---|
| Call 1 returns HTTP 200 with text | U1 resolved: the trial account can call Vertex. Price is still a card cost (`COSTS.md` section 3). | Continue. |
| Call 1 returns a billing, quota or "free trial" error | U1: the trial blocks Vertex. | Do not upgrade yet. Build with fixtures and templates. Decide on upgrade at sprint day 6 (earliest the AI work is needed is day 7). Early upgrade keeps unused credit until day 90 but the credit still does not pay for Vertex (`COSTS.md` section 1). `[VERIFIED]` https://docs.cloud.google.com/free/docs/free-cloud-features |
| Call 1 returns "model not found" | The model id changed or is not in that region. | Read the model list at https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations. Update `VERTEX_MODEL` in `SPEC.md` section 3.4 and here. |
| Call 2 returns 200 | U2: Seoul serves the model. | Check the data-residency table again. Only then consider moving `VERTEX_LOCATION` to `asia-northeast3`. Update `SPEC.md` section 3.4 and the PIPA cross-border text in section 8.5. |
| Call 2 returns an error | Expected. Tokyo remains the endpoint. | Note the error text. |

If `aiplatform.user` is missing for the owner, the call returns 403. The owner has `roles/owner` on a new project, so this should not occur.

Also lower the request-per-minute quota for the model in the console (IAM & Admin → Quotas, filter on the model and region). `[UNVERIFIED]` exact quota name. Lowering is allowed on trial accounts. See `COSTS.md` section 5.2.

## Step 13. Cloud Scheduler jobs

Three jobs. All use Asia/Seoul time. Three jobs per billing account are free. `[VERIFIED]` https://cloud.google.com/scheduler/pricing

```bash
source ~/.seller-pulse.env
SCHED_SA="sp-scheduler@${PROJECT_ID}.iam.gserviceaccount.com"

# Allow the scheduler account to run each job. [VERIFIED] role: https://docs.cloud.google.com/run/docs/execute/jobs-on-schedule
for J in sp-sync sp-digest sp-housekeeping; do
  gcloud run jobs add-iam-policy-binding "$J" --region="$REGION" \
    --member="serviceAccount:${SCHED_SA}" --role=roles/run.invoker --quiet >/dev/null
done

mksched() {  # name, cron, job
  gcloud scheduler jobs create http "$1" \
    --location="$REGION" \
    --schedule="$2" \
    --time-zone="Asia/Seoul" \
    --uri="https://run.googleapis.com/v2/projects/${PROJECT_ID}/locations/${REGION}/jobs/${3}:run" \
    --http-method=POST \
    --oauth-service-account-email="$SCHED_SA"
}

mksched sp-sync-hourly       "0 * * * *"   sp-sync
mksched sp-digest-morning    "30 8 * * *"  sp-digest
mksched sp-housekeeping-night "30 3 * * *" sp-housekeeping
```

The URI pattern and the OAuth setup `[VERIFIED]` https://docs.cloud.google.com/run/docs/execute/jobs-on-schedule.

| Scheduler job | Cron (Asia/Seoul) | Runs |
|---|---|---|
| `sp-sync-hourly` | `0 * * * *` | every hour at minute 0 |
| `sp-digest-morning` | `30 8 * * *` | 08:30 daily |
| `sp-housekeeping-night` | `30 3 * * *` | 03:30 daily |

`[UNVERIFIED]` that Cloud Scheduler is offered in `asia-northeast3`. If the command errors with an unsupported location, run `gcloud scheduler locations list` and use `asia-northeast1`. The Cloud Run job region stays `asia-northeast3`.

Test one run and read its result:

```bash
gcloud scheduler jobs run sp-sync-hourly --location="$REGION"
gcloud run jobs executions list --job=sp-sync --region="$REGION" --limit=1
```

The first runs exit successfully with "0 active tenants" until the sync code (sprint day 6) exists. Pause the three jobs until then if failed runs are noisy:

```bash
for S in sp-sync-hourly sp-digest-morning sp-housekeeping-night; do gcloud scheduler jobs pause "$S" --location="$REGION"; done
```

## Step 14. Cloud Build trigger (deploy on merge to `main`)

The file `infra/cloudbuild.yaml` is in `BUILD-PLAN.md` section 4.2.

1. Console: Cloud Build → **Triggers** → **Connect repository** → GitHub → authorize the Cloud Build GitHub app and select the `seller-pulse` repository. This step needs a browser and the owner's GitHub login. `[UNVERIFIED]` exact wording of the console labels.
2. Then create the trigger:

```bash
source ~/.seller-pulse.env

gcloud builds triggers create github \
  --name=sp-deploy-main \
  --repo-owner=<GITHUB_OWNER> \
  --repo-name=seller-pulse \
  --branch-pattern='^main$' \
  --build-config=infra/cloudbuild.yaml \
  --service-account="projects/${PROJECT_ID}/serviceAccounts/sp-deployer@${PROJECT_ID}.iam.gserviceaccount.com" \
  --region="$REGION"
```

`[UNVERIFIED]` Flag names for `gcloud builds triggers create github` were not checked. Run `gcloud builds triggers create github --help`. If the command is not usable, create the same trigger in the console with the same values.

First deploy check: merge a no-op commit, then:

```bash
gcloud builds list --limit=1 --format='table(id,status,createTime)'
gcloud run services describe sp-api --region="$REGION" --format='value(status.latestReadyRevisionName)'
```

## Step 15. Monitoring, billing report check and reminders

### 15a. Notification channel and alerts

```bash
source ~/.seller-pulse.env
gcloud beta monitoring channels create \
  --display-name="Seller Pulse operator email" \
  --type=email \
  --channel-labels=email_address=<OPERATOR_EMAIL>
```

`[UNVERIFIED]` that the `beta monitoring channels` command group is still the right one. Console fallback: Monitoring → Alerting → Edit notification channels.

Create the alert policies from `SPEC.md` section 3.8 in the console (Monitoring → Alerting → Create policy). Write the exported policy JSON into `infra/alerts/` once they exist (`gcloud alpha monitoring policies list --format=json`).

| # | Alert | Condition |
|---|---|---|
| 1 | `sp-sync` job failed | Log-based metric on Cloud Run job execution failure for `sp-sync` |
| 2 | No successful sync | No successful `sync_runs` row for a tenant in 3 hours. Needs a log line written by the worker. |
| 3 | API errors | `sp-api` 5xx ratio above 5% for 5 minutes |
| 4 | Vertex errors | 3 consecutive Vertex failures (log-based metric) |
| 5 | Marketplace auth | 401 or 403 from Naver or Coupang for a tenant |
| 6 | Disk | Cloud SQL disk utilisation above 80% (needed because auto-increase is off, step 9) |

### 15b. Billing report

Console: Billing → **Reports**. Filter project `seller-pulse-prod`, group by SKU. Write the first day's cost in `docs/runbooks/day1-results.md`. Check that Cloud NAT gateway hours and Cloud SQL are the largest lines (`COSTS.md` section 6).

### 15c. Calendar reminders (owner)

Create these calendar events now. Day 1 is today's date. Times in Asia/Seoul.

| Event | Day offset | Action |
|---|---|---|
| Credit check | Day 30 | Billing → Reports. Compare with `COSTS.md` section 2.2. |
| Credit check | Day 60 | Same. |
| Upgrade decision | Day 75 | Decide to upgrade to a paid account. |
| **Upgrade done** | **Day 85** | Upgrade the billing account. The trial ends at day 90 or when the credit is used up, whichever comes first, then a 30-day grace period starts. `[VERIFIED]` https://docs.cloud.google.com/free/docs/free-cloud-features |

### 15d. Results file

Create `docs/runbooks/day1-results.md` and fill it:

```markdown
# Day-1 results (Asia/Seoul)
- Date:
- Project id / number:
- EGRESS_IP:
- Cloud SQL private IP:
- sp-api URL:
- Step 11d egress check: PASS / FAIL (address seen)
- Step 12 call 1 (asia-northeast1 gemini-3.8-flash): HTTP, text
- Step 12 call 2 (asia-northeast3 gemini-3.8-flash): HTTP, text   -> SPEC U2
- Step 12 call 3 (asia-northeast1 gemini-3.5-flash): HTTP, text
- U1 (trial can call Vertex): yes / no
- U8 (Cloud SQL Seoul SSD price): value from pricing calculator
- U11 (GitHub Actions free minutes): value
- Spend caps created (A, B): yes / no, reason
- Extra IAM roles needed for sp-deployer:
```

## Final checklist

- [ ] Step 1 project and billing linked, `~/.seller-pulse.env` saved
- [ ] Step 2 APIs enabled
- [ ] Step 3 five service accounts, custom role, bindings
- [ ] Step 4 Artifact Registry repo and cleanup policy
- [ ] Step 5 alerts-only budget, $100
- [ ] Step 6 two spend caps ($40 Vertex, $30 Cloud Run) or a written reason
- [ ] Step 7 VPC and subnet with Private Google Access
- [ ] Step 8 static IP, router, NAT, egress address recorded
- [ ] Step 9 Cloud SQL private IP, backups on
- [ ] Step 10 secrets, database `sellerpulse`, users `sp_migrator`, `sp_app`
- [ ] Step 11 image built, `sp-api` and four jobs deployed, egress check passes
- [ ] Step 12 three Vertex calls recorded, U1 and U2 answered
- [ ] Step 13 three Scheduler jobs, one test run
- [ ] Step 14 trigger created, first deploy green
- [ ] Step 15 alerts, billing report, calendar reminders at day 30, 60, 75, 85

## Teardown (only if the project is abandoned)

Deletion protection is on for Cloud SQL, so this takes deliberate steps. Do not run without the owner's decision.

```bash
gcloud sql instances patch sp-pg --no-deletion-protection
gcloud projects delete "$PROJECT_ID"
```

Deleting the project removes all resources. The project is recoverable for a limited time. `[UNVERIFIED]` exact period; read https://cloud.google.com/resource-manager/docs/creating-managing-projects before relying on it.
