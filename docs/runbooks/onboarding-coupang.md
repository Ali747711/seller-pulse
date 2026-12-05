# Coupang WING Open API Onboarding Runbook

Last updated: 2026-12-06 (Asia/Seoul)

This runbook covers connecting a seller's Coupang WING account via Open API HMAC keys per `docs/INTEGRATIONS.md` section 2.1.

## 1. Prerequisites

- Seller is an active selling, certified business operator in Coupang WING (`[VERIFIED]` https://developers.coupang.com/en/getting-started/issue-open-api-keynew).
- Note: Coupang provides **no test environment**; first key issuance is immediate, but Open API access rights can take **more than 24 hours** to activate.
- Seller Pulse static egress IP (`EGRESS_IP` from Day 1): **`34.64.248.250`**.

## 2. Seller Steps in Coupang WING

1. Sign in to **Coupang WING**.
2. Click your WING ID (top right) → **Seller Information** (or **Additional Sales Information**) → **Get API Key** → select **OPEN API** and agree to the terms.
3. Choose **Self-developed** ("자체 개발") (for pilots before Integrator listing) and enter:
   - Company / Store name
   - Website URL (`wing.coupang.com` is accepted if none)
   - Server IP address (max 10 IPs):
     ```text
     34.64.248.250
     ```
4. Copy the generated **`Access Key`**, **`Secret Key`**, and your **`Vendor ID`** (e.g. `A00012345`).
5. In Seller Pulse onboarding, enter:
   - `Vendor ID` (`external_seller_id`)
   - `Access Key`
   - `Secret Key`
   - **WING Login ID** (`replyBy` — required by Coupang when sending product inquiry replies).

## 3. Key Expiry & Reissue (180-Day Lifecycle)

- Coupang Open API keys expire **180 days** after issuance (`[VERIFIED]` https://developers.coupang.com/en/getting-started/issue-open-api-keynew).
- Reissue opens **14 days** before expiry in WING. Reissuing invalidates the old Secret Key immediately.
- Seller Pulse stores `key_expires_at = issued_at + 180 days` and sends `SP_KEY_EXPIRY` alerts at **21, 14, and 7 days** remaining with a reconnect link.
- Note: Edits to linked WING API info are capped at **10 edits per week**, and IP/reissue updates can take up to **30 minutes** to propagate.

## 4. Common Errors & Troubleshooting

| HTTP / Message          | Meaning                                                                                                | Action                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `401` or `403`          | Invalid key, expired 180-day key, IP `34.64.248.250` missing, or 24h initial activation not yet active | Verify `34.64.248.250` is registered in WING, check if 24h passed since first key issuance, or reissue expired key. |
| `400 Invalid vendor ID` | Wrong `Vendor ID` (e.g. `A00012345`)                                                                   | Re-enter the exact Vendor ID from WING.                                                                             |
| `400` on `replyBy`      | Incorrect WING login ID                                                                                | Update `replyBy` in Seller Pulse reconnect settings to the WING login ID.                                           |
| `429`                   | Exceeded 5 req/s per `vendorId`                                                                        | Sync stops for this account for the current run and retries next hour.                                              |
| `400 Read timed out`    | Large inquiry window timed out on Coupang                                                              | Client automatically retries with 1-day chunks and `pageSize=10`.                                                   |
