# Naver Smart Store Onboarding Runbook (MVP Path A: `type=SELF`)

Last updated: 2026-12-06 (Asia/Seoul)

This runbook covers connecting a pilot seller's Naver Smart Store via a **"My Store" ("내스토어") application** (`type=SELF`) per `docs/INTEGRATIONS.md` section 1.1 and 1.5.

> [!IMPORTANT]
> **Terms Check (`SPEC.md` U4)**: Before onboarding external pilot sellers, confirm with Naver Commerce API support whether a third-party SaaS using a seller's `type=SELF` credentials complies with Commerce API terms.

## 1. Prerequisites

- Seller has a Naver Smart Store account and access to [Naver Commerce API Center](https://apicenter.commerce.naver.com).
- Seller Pulse static egress IP (`EGRESS_IP` from Day 1): **`34.64.248.250`**.

## 2. Seller Steps in Naver Commerce API Center

1. Sign in to **Naver Commerce API Center** with the Smart Store owner account.
2. Create a **"내스토어 애플리케이션"** (My Store application). (`type=SELF` is the only auth type available to My Store applications, `[VERIFIED]` https://github.com/commerce-api-naver/commerce-api/discussions/3364.)
3. Enable the API groups covering these endpoints (`[VERIFIED]` endpoint docs):
   - Orders: `GET /v1/pay-order/seller/product-orders/last-changed-statuses`, `POST /v1/pay-order/seller/product-orders/query`
   - Customer inquiries: `GET /v1/pay-user/inquiries`, `POST /v1/pay-merchant/inquiries/{inquiryNo}/answer`
   - Product Q&A: `GET /v1/contents/qnas`, `PUT /v1/contents/qnas/{questionId}`
   - Exact UI checkbox group labels in the registration form (expected under 주문 / 문의 / 상품): `[UNVERIFIED]` — confirm exact UI group names during the first seller screen walkthrough and update this file.
4. In **`API호출 IP`** (required, max 3 IPs, `[VERIFIED]` https://github.com/commerce-api-naver/commerce-api/discussions/3296), add:
   ```text
   34.64.248.250
   ```
5. Copy **`애플리케이션 ID`** (`client_id`) and **`애플리케이션 시크릿`** (`client_secret`, bcrypt salt string starting with `$2a$`) and paste them into Seller Pulse onboarding.

## 3. Verification & Token Check

- Seller Pulse validates credentials by requesting an OAuth 2.0 token (`POST /v1/oauth2/token`, `type=SELF`).
- Manual token check for recording `expires_in` (`SPEC.md` U12, never commit credentials):
  ```bash
  NAVER_CLIENT_ID=... NAVER_CLIENT_SECRET=... node --import tsx scripts/naver-token-check.ts
  ```

## 4. Common Errors & Troubleshooting

| HTTP / Code             | Meaning                                                     | Action                                                                                                        |
| ----------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `403 GW.IP_NOT_ALLOWED` | Egress IP `34.64.248.250` is missing from `API호출 IP`      | Ask the seller to add `34.64.248.250` in Commerce API Center → 내스토어 애플리케이션 → `API호출 IP` and save. |
| `403` (other)           | Required API group not enabled on the application           | Check that 주문 / 문의 / 상품 API groups are selected on the application.                                     |
| `400` on token          | Invalid `client_id`, `client_secret`, or clock skew > 5 min | Re-copy `client_id` and `client_secret` (ensure no trailing whitespace).                                      |
| `401 GW.AUTHN`          | Expired token (retried once automatically)                  | If retry fails, re-check application status and API group permissions.                                        |
| `429 GW.RATE_LIMIT`     | Exceeded ~2 req/s per API                                   | Sync stops for this account for the current run and retries next hour.                                        |
