# Pilot Onboarding & Day 10 Operational Runbook

References: `docs/SPEC.md` sections 6.1, 8.8, 8.9; `docs/BUILD-PLAN.md` sprint day 10.

## 1. Creating a Pilot Tenant & Onboarding Link

1. Insert tenant and owner into `tenants` + `tenant_users`, and mint a 24-hour single-use token into `onboarding_tokens` (storing SHA-256 only).
2. Send the onboarding URL `https://<sp-api-host>/onboard/<token>` to the seller owner.
3. Verify `EGRESS_IP` (`34.64.248.250` on `seller-516816`) is configured on `sp-api` so Step 2 of `/onboard/<token>` displays the live NAT IP.

## 2. Seller Walkthrough Verification

1. Seller accepts all 4 consent items (`terms`, `dpa`, `overseas_processing`, `kakao_notice`) — written as 4 rows in `consents`, enabling `llm_enabled = true` and setting `dpa_signed_at`. Notice UI displays `[검토 예정 초안 · SPEC U10]` until counsel finalizes wording.
2. Seller adds `34.64.248.250` in Naver Commerce API Center (`API호출 IP`) and/or Coupang WING OPEN API IP list.
3. Seller submits marketplace credentials on `/onboard/<token>`. `sp-api` calls `validateCredentials` **before** writing to Secret Manager (`sp-ca-<id>`). Wrong IP (`GW.IP_NOT_ALLOWED`) or invalid credentials return Korean instructions without saving any secret.
4. Seller saves mobile phone (`+82...`) and AlimTalk opt-in.

## 3. Cloud Monitoring & Cloud SQL Backup Restore Drill

Run the commands below in `seller-516816` (`asia-northeast3`) during pilot launch week:

```bash
# 1. Inspect automated backups on Cloud SQL instance sp-pg
gcloud sql backups list --instance=sp-pg --project=seller-516816

# 2. Restore backup to a temporary clone/instance to verify RPO/RTO (clean up afterward)
gcloud sql instances clone sp-pg sp-pg-restore-test --project=seller-516816
# Verify table counts / migrations on restore test, then delete temporary test instance:
gcloud sql instances delete sp-pg-restore-test --project=seller-516816

# 3. Inspect Cloud Monitoring alert policies and notification channel 10650380417309001423
gcloud alpha monitoring policies list --project=seller-516816
```

## 4. Open Items Before First Paying Seller

- Resolve `SPEC.md` `U4` (Naver My Store credential sharing terms), `U5` (Solapi business registration / template approval), and `U10` (Korean privacy counsel review of DPA/terms/breach periods).
- Set Day-85 calendar reminder before the GCP $300 free-trial ends (`COSTS.md` section 1).
