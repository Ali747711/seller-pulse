# Incident & PIPA Breach Response Runbook

Reference: `docs/SPEC.md` sections 8.6, 8.9, and 12 (`U10`).
Status: Operational runbook; legal notification deadlines require Korean privacy counsel confirmation (`[UNVERIFIED]`, `SPEC.md` U10).

## 1. Escalation Contacts

- **Service operator / on-call**: Repository owner (`Ali747711`) via Cloud Monitoring notification channel (`10650380417309001423`).
- **Privacy counsel**: `[UNVERIFIED]` — fill contact before first paying seller (`SPEC.md` U10).

## 2. Severity Levels & Immediate Actions

| Trigger                                                          | Action                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sp-sync` or `sp-digest` job failed / HTTP 5xx > 5% on `sp-api`  | Inspect Cloud Logging filtering by `job`, `run_id`, `tenant_hash`, `error_code` (no PII logged). Re-run job manually via `gcloud run jobs execute` if transient.                                                                                                                                                                                                                                                                   |
| Marketplace 401/403 (`GW.IP_NOT_ALLOWED` or expired Coupang key) | Verify static NAT egress IP (`34.64.248.250`) via `sp-ipcheck`; guide seller to `/reconnect` / onboarding instructions.                                                                                                                                                                                                                                                                                                            |
| Suspected unauthorized access, secret leak, or PII exposure      | 1. Disable affected channel/service immediately (`tenants.status = 'paused'` / disable Secret Manager version). 2. Preserve `audit_log` and Cloud Logging (never delete `audit_log`). 3. Rotate `SESSION_SECRET`, `TOKEN_HMAC_SECRET`, and marketplace credentials. 4. Notify affected sellers and PIPC within statutory period (`[UNVERIFIED]` — confirm exact hours/criteria under PIPA Art. 34 with counsel per `SPEC.md` U10). |

## 3. Verification Commands

```bash
# Check recent sp-api and worker errors (structured fields only)
gcloud logging read 'resource.type="cloud_run_revision" OR resource.type="cloud_run_job"' \
  --project=seller-516816 --limit=50 --format='table(timestamp,jsonPayload.service,jsonPayload.status,jsonPayload.error_code)'

# Confirm static NAT egress IP
gcloud run jobs execute sp-ipcheck --region=asia-northeast3 --project=seller-516816 --wait
```
