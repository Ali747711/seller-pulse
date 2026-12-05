# Integrations: Naver Commerce API and Coupang WING Open API

Verified on 2026-12-05 (Asia/Seoul) against the official pages linked in each section. Tags are defined in `SPEC.md` section 0.1: `[VERIFIED]`, `[SECONDARY]`, `[ESTIMATE]`, `[UNVERIFIED]`, `[DECISION]`.

Rule for the coding agent: before you write a client for an endpoint, fetch its official page again and compare field names. Where this file says `[UNVERIFIED]` for a field name, the official page hides the response schema or the page was not read. Confirm with one real call and record the response as a fixture.

Naver publishes an LLM-readable index. Use it to fetch any endpoint doc as Markdown: https://apicenter.commerce.naver.com/llms/llms.txt

## 1. Naver Commerce API

Base URL: `https://api.commerce.naver.com/external` `[VERIFIED]` https://apicenter.commerce.naver.com/docs/auth

### 1.1 Two ways to get access

| | A. "My Store" application (`type=SELF`) | B. Registered solution (`type=SELLER`) |
|---|---|---|
| Who creates the application | The seller, in Commerce API Center | The developer (Azamat), once, in Commerce API Center |
| Who gives credentials to Seller Pulse | Seller pastes `client_id` and `client_secret` into our onboarding page | Nothing is pasted. Seller subscribes in the Commerce Solution Market. We get the seller's `accountUid` from a signed JWT. |
| Token request | `type=SELF` | `type=SELLER` and `account_id={seller UID}` |
| Developer eligibility | Any Commerce API Center account | Only accounts with business type "domestic corporation" (doc note dated 2024-10) `[VERIFIED]` https://apicenter.commerce.naver.com/llms/solution/1500-개발사-입점-동의.md |
| Review | None | Solution review: test registration, then review request, then operating `[VERIFIED]` https://apicenter.commerce.naver.com/llms/solution/4100-솔루션-등록-프로세스-리뷰.md |
| Rate limit | Naver staff: "generally 2 per second per API" `[VERIFIED]` https://github.com/commerce-api-naver/commerce-api/discussions/3310 | Not found. `[UNVERIFIED]` Per-seller quota headers exist (section 1.7). |
| Terms risk | A third party using a seller's own application credentials. Whether Naver's terms allow it is `[UNVERIFIED]` (SPEC item U4). | Official path. |

`[DECISION]` MVP pilots use path A with 1 to 3 friendly sellers, after SPEC item U4 is checked. Path B is built in week 9 to 12 only if a Korean corporation exists (`BUILD-PLAN.md` section 7).

Important: `type=SELF` is the only value an application created by a seller in Commerce API Center can use. `[VERIFIED]` Naver staff reply https://github.com/commerce-api-naver/commerce-api/discussions/3364

### 1.2 Authentication

Flow `[VERIFIED]` https://apicenter.commerce.naver.com/docs/auth and https://apicenter.commerce.naver.com/llms/endpoints/post-v1-oauth2-token.md:

1. Take `client_id` and `client_secret`. The secret has bcrypt salt format, for example `$2a$10$abcdefghijklmnopqrstuv`.
2. Take `timestamp` in milliseconds (Unix). It is valid for 5 minutes. Keep the server clock synced.
3. `password = client_id + "_" + timestamp`.
4. `hashed = bcrypt.hashpw(password, client_secret)` (the secret is used as the salt).
5. `client_secret_sign = base64(hashed)` (standard Base64 of the hash string).
6. `POST /v1/oauth2/token` with body fields: `client_id`, `timestamp`, `grant_type=client_credentials`, `client_secret_sign`, `type` (`SELF` or `SELLER`), and `account_id` when `type=SELLER`.
7. Response: `access_token`, `expires_in` (seconds), `token_type`.
8. Call APIs with `Authorization: Bearer {access_token}`.
9. On HTTP 401 with body `code = "GW.AUTHN"`, request a new token and retry once.

Content type: the working example from Naver staff sends `application/x-www-form-urlencoded`. `[VERIFIED]` https://github.com/commerce-api-naver/commerce-api/discussions/3364

TypeScript reference (library `bcryptjs`):

```ts
import bcrypt from "bcryptjs";

export function naverClientSecretSign(clientId: string, clientSecret: string, tsMs: number): string {
  const password = `${clientId}_${tsMs}`;
  const hashed = bcrypt.hashSync(password, clientSecret); // clientSecret is the salt
  return Buffer.from(hashed, "utf-8").toString("base64");
}

export async function naverToken(clientId: string, clientSecret: string, accountId?: string) {
  const ts = Date.now();
  const body = new URLSearchParams({
    client_id: clientId,
    timestamp: String(ts),
    grant_type: "client_credentials",
    client_secret_sign: naverClientSecretSign(clientId, clientSecret, ts),
    type: accountId ? "SELLER" : "SELF",
  });
  if (accountId) body.set("account_id", accountId);
  const res = await fetch("https://api.commerce.naver.com/external/v1/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error(`naver token ${res.status}`);
  return (await res.json()) as { access_token: string; expires_in: number; token_type: string };
}
```

Rules:

- Cache the access token in memory for the run, until `expires_in` minus 60 seconds. Never write it to the database or logs.
- Naver's own Python and Java examples use the same steps. The Java example uses URL-safe Base64, the Python and Node examples use standard Base64. Use standard Base64 as in the Node and Python examples, and confirm with the first real call. `[VERIFIED]` https://apicenter.commerce.naver.com/docs/auth

### 1.3 Orders

| Step | Method and path | Key parameters | Limits |
|---|---|---|---|
| 1. List changed product orders | `GET /v1/pay-order/seller/product-orders/last-changed-statuses` | `lastChangedFrom` (required, date-time), `lastChangedTo` (optional), `lastChangedType` (optional), `moreSequence` (from previous page), `limitCount` (max 300) | If `lastChangedTo` is omitted the window is 24 hours from `lastChangedFrom`. At most 300 items per response. If more exist, the response has `data.more` with `moreFrom` and `moreSequence`. Pass them as the next `lastChangedFrom` and `moreSequence`. `[VERIFIED]` https://apicenter.commerce.naver.com/docs/commerce-api/current/seller-get-last-changed-status-pay-order-seller |
| 2. Get details | `POST /v1/pay-order/seller/product-orders/query` | Body `productOrderIds` (array, required, max 300). Optional `quantityClaimCompatibility` (boolean). | Response `data[]` has `order`, `productOrder`, claim and delivery objects. `[VERIFIED]` https://apicenter.commerce.naver.com/llms/endpoints/post-v1-pay-order-seller-product-orders-query.md |

Polling rule `[DECISION]`: the window per call is at most 24 hours. Start at `order_cursor`. If the gap is longer than 24 hours (first run, or outage), loop in 24-hour steps. After each committed batch set `order_cursor` to the last item's change time. Overlap each run by 5 minutes and rely on the upsert key `(channel_account_id, platform_line_id)`.

Field names inside `lastChangeStatuses[]`, `productOrder` and `order` are hidden in the page's schema table (`하위 구조 생략`). `[UNVERIFIED]` Read them from the first real response. The mapper in `packages/naver/src/map-order.ts` must copy only: product order id, order id, product name, quantity, amount, status, ordered time, status change time, tracking company and number. It must drop every field that holds buyer or receiver identity, address, phone or payment data.

### 1.4 Customer inquiries and product Q&A

Naver has two separate inquiry surfaces. Sync both.

| Surface | List | Reply |
|---|---|---|
| Customer inquiries (orders, delivery, refunds) | `GET /v1/pay-user/inquiries` Query: `startSearchDate` and `endSearchDate` (required, `yyyy-MM-dd`), `answered` (`true` or `false`, omit for all), `page` (1 to 1,000,000), `size` (10 to 200). Response `content[]` has `inquiryNo`, `category`, `title`, `inquiryContent`, `inquiryRegistrationDateTime`, `answered`, `orderId`, `productNo`, `productOrderIdList`, `productName`, `customerId`, `customerName`. HTTP method is GET. `[VERIFIED]` https://apicenter.commerce.naver.com/llms/endpoints/get-v1-pay-user-inquiries.md and Naver staff reply https://github.com/commerce-api-naver/commerce-api/discussions/3526 | `POST /v1/pay-merchant/inquiries/{inquiryNo}/answer` Body: `answerComment` (required), `answerTemplateId` (optional). Error `ERR-NC-101010` means an answer already exists. `[VERIFIED]` https://apicenter.commerce.naver.com/llms/endpoints/post-v1-pay-merchant-inquiries-inquiryNo-answer.md |
| Product Q&A (on the product page) | `GET /v1/contents/qnas` Query: `fromDate` and `toDate` (required, ISO 8601 date-time), `answered` (boolean), `page` (first page is 1), `size` (max 100). Response `contents[]` has `questionId`, `question`, `answered`, `answers`, `productId`, `productName`, `maskedWriterId`, `createDate`. `[VERIFIED]` https://apicenter.commerce.naver.com/llms/endpoints/get-v1-contents-qnas.md | `PUT /v1/contents/qnas/{questionId}` Body: `commentContent` (required). A second call on the same `questionId` edits the answer instead of creating one. `[VERIFIED]` https://apicenter.commerce.naver.com/llms/endpoints/put-v1-contents-qnas-questionId.md |

Rules:

1. Poll with `answered=false`. Use a date window from `inquiry_cursor` minus 1 day to now. The docs advise a small overlap to avoid gaps.
2. Customer inquiries: the response includes `customerName` and `customerId`. Drop both in the mapper. Keep `inquiryContent`, `title`, `category`, `orderId`, `productName`.
3. Product Q&A: `maskedWriterId` is already masked. Drop it anyway.
4. Because the product Q&A reply is an upsert, a second send would overwrite. Our `UNIQUE (inquiry_id)` on `sent_replies` and a pre-send re-read (`answered` still false) prevent that.
5. The product Q&A reply API needs no order link. The customer-inquiry reply API returns `ERR-NC-101007` if the app lacks permission and `ERR-NC-101008` if the seller number is invalid. Map both to `auth_failed` for the channel account.

### 1.5 Which API groups the seller must enable

Applications get permission by API group. A call to an endpoint outside the selected groups is rejected. `[VERIFIED]` https://apicenter.commerce.naver.com/docs/restriction

Needed groups: the group containing the order endpoints in 1.3 and the group or groups containing the inquiry and Q&A endpoints in 1.4. The exact Korean names of those groups on the registration screen were not read. `[UNVERIFIED]` Open the registration screen once during sprint day 3 and write the exact names into `docs/runbooks/onboarding-naver.md`.

Seller instructions to show in the onboarding page (path A):

1. Sign in to Commerce API Center with the Smart Store account.
2. Register an application. Select the API groups for orders and inquiries.
3. In `API호출 IP` enter our egress IP (shown on the page). The field is required. Maximum 3 IPs. `[VERIFIED]` https://github.com/commerce-api-naver/commerce-api/discussions/3296
4. Copy the application ID and secret into Seller Pulse.

Wrong-IP symptom: HTTP 403 with code `GW.IP_NOT_ALLOWED`. `[VERIFIED via search summary]` https://github.com/commerce-api-naver/commerce-api/discussions/2291

### 1.6 Solution registration process (path B)

Steps, from the official guide pages:

| # | Step | Detail | Source |
|---|---|---|---|
| 1 | Create a Commerce API Center account with business type "domestic corporation". | Other types cannot agree to listing (as of the 2024-10 note). | https://apicenter.commerce.naver.com/llms/solution/1500-개발사-입점-동의.md |
| 2 | Agree to listing: Commerce API Center, Account, Developer listing management. | Enter settlement bank account, customer-centre phone number, agree to 3 required terms (market listing terms, electronic financial transaction terms, solution-vendor personal information terms). | same |
| 3 | Register the solution in "test registration" state. | Fields: solution name (unique), solution ID (auto), usage link URL (where the seller lands after pressing "use"), JWT verification public key (given at registration), optional "review then approve" option, API call IP, application ID and secret, API groups (reviewers check why each group is needed), event hook URL and key. | https://apicenter.commerce.naver.com/docs/solution-doc/4000/%EC%86%94%EB%A3%A8%EC%85%98-%EB%93%B1%EB%A1%9D-%EA%B0%9C%EB%B0%9C%EC%82%AC-%EC%A0%95%EB%B3%B4-%EC%9E%85%EB%A0%A5 |
| 4 | Build the integration: JWT receiver, token with `type=SELLER`, event hook receiver. | Section 1.6.1 and 1.6.2. | https://apicenter.commerce.naver.com/llms/solution/3200-기본-연동-요소-가이드.md |
| 5 | Press "request review". | State goes: test registration, under review, operating, ended. After review passes, the solution is visible to all sellers. | https://apicenter.commerce.naver.com/llms/solution/4100-솔루션-등록-프로세스-리뷰.md |
| 6 | Pricing and billing. | Naver Pay Biz Wallet billing, or developer's own billing with a notice on the registration screen. | https://apicenter.commerce.naver.com/llms/solution/3510-솔루션-회차-및-결제-구조.md and https://apicenter.commerce.naver.com/llms/solution/3530-개발사-자체-결제-사용.md |

Review time, review criteria and fees are `[UNVERIFIED]`. Timeline for this path is not included in the 2-week sprint.

#### 1.6.1 Identifying the subscribing seller

Two options `[VERIFIED]` https://apicenter.commerce.naver.com/llms/solution/3300-솔루션-구독-연동-프로세스.md:

| Option | Behaviour | Estimate in the guide |
|---|---|---|
| "Use immediately" (default) | Seller subscribes and presses "Use". Naver redirects to our usage link with a JWT as a GET parameter. | 5 man-days |
| "Review then approve" | Seller applies, we review, we call an approval API with a JWE token. | 20 man-days |

JWT facts `[VERIFIED]` https://apicenter.commerce.naver.com/llms/solution/3200-기본-연동-요소-가이드.md:

- Algorithm `RS256`. `iss` is `"merc"`. `sub` is `"SELLER_INFO"`.
- Verify with the public key given at solution registration. Trust only if now is after `iat` and before `exp`.
- Claims include `accountUid` (use as the tenant's stable seller key) and `subscriptionId`.
- `SELLER` tokens have a separate validity per `account_id`.

#### 1.6.2 Event hooks

Naver calls our registered URL with an `Authorization`-style header (name and key set at registration) and a JSON array payload. Each element has `accountUid`, `accountId`, `round`, `solutionId` and `changeType`. Change types include `CANCEL_REQUEST_SUBSCRIPTION`, `CANCEL_RESERVE_UNSUBSCRIPTION`, `CANCEL_REQUEST_UNSUBSCRIPTION`, `CANCEL_RESERVE_DOWNGRADE`, `END_SUBSCRIPTION`. `[VERIFIED]` https://apicenter.commerce.naver.com/llms/solution/3330-이벤트-훅-연동-요소-가이드.md. Handler rule: on any unsubscribe end event set the channel account to `disabled` and start the tenant deletion clock (`SPEC.md` section 8.7).

### 1.7 Rate limits and headers

| Item | Value | Source |
|---|---|---|
| Algorithm | Token bucket, per API and per authenticated application | `[VERIFIED]` https://apicenter.commerce.naver.com/docs/restriction |
| Breach response | HTTP 429, code `GW.RATE_LIMIT` | same |
| Burst | Twice the rate limit value. Borrowing reduces the next second. | same |
| Headers | `GNCP-GW-RateLimit-Replenish-Rate`, `GNCP-GW-RateLimit-Burst-Capacity`, `GNCP-GW-RateLimit-Remaining` | same |
| Typical value | 2 per second per API for My Store applications | `[VERIFIED]` Naver staff https://github.com/commerce-api-naver/commerce-api/discussions/3310 |
| Daily quota | None. Only per-second limits. | same |
| Quota limit | Separate per-seller or per-round quota. HTTP 429, code `GW.QUOTA_LIMIT`. Headers `GNCP-GW-Quota-Period`, `GNCP-GW-Quota-Limit`, `GNCP-GW-Quota-Remaining`. | `[VERIFIED]` https://apicenter.commerce.naver.com/docs/restriction |
| Limits can change | "Limits are flexible and cannot be relaxed as an exception for some developers." | same |
| Trace id | Response header `GNCP-GW-Trace-ID`. Log it on every error. | `[VERIFIED]` https://github.com/commerce-api-naver/commerce-api/discussions/3526 |

Client requirements:

1. Per-account client-side limiter at 1.5 requests per second, per endpoint path.
2. Read `GNCP-GW-RateLimit-Remaining`. If it is 0, wait until the next second.
3. On 429, stop that account for this run and retry next hour. Do not loop.
4. Minimum TLS 1.2. `[VERIFIED]` https://apicenter.commerce.naver.com/docs/restriction

### 1.8 Naver error handling map

| HTTP and code | Meaning | Action |
|---|---|---|
| 400 on token | Bad signature or timestamp | Re-check clock. Do not retry more than once. |
| 401 `GW.AUTHN` | Token expired | New token, retry once. |
| 403 on token | App lacks permission or seller not authorised | `auth_failed`. |
| 403 `GW.IP_NOT_ALLOWED` | Egress IP not registered | `auth_failed` with message to add the IP. |
| 429 `GW.RATE_LIMIT` or `GW.QUOTA_LIMIT` | Too many calls | Stop account this run. |
| 400 `ERR-NC-101010` on inquiry reply | Already answered | `answered_elsewhere`. |
| 500 | Naver internal error | Backoff with jitter, 3 tries, then `partial`. |

## 2. Coupang WING Open API

Gateway host: `https://api-gateway.coupang.com` `[VERIFIED]` https://developers.coupang.com/en/api/shipments/po-list-query-paging-by-day

### 2.1 Getting a key (seller does this in WING)

`[VERIFIED]` https://developers.coupang.com/en/getting-started/issue-open-api-keynew

1. The seller must be a registered WING vendor and a certified business operator. Keys are issued only to accounts actively selling.
2. In WING: click your ID, then "Seller Information" or "Additional Sales Information", then "Get API Key", then select OPEN API.
3. Agree to the terms.
4. Choose "Integrator" (a company already in Coupang's linked-company list) or "self-developed". For self-developed enter company name, a URL (`wing.coupang.com` is accepted if none) and up to 10 server or PC IP addresses. Enter the Seller Pulse egress IP.
5. The page then shows the Access Key and Secret Key.
6. Timing: first issuance is immediate but access rights can take more than 24 hours. A reissue or IP change takes up to 30 minutes.
7. Validity is 180 days. After expiry the key stops working. The reissue button turns on 14 days before expiry. Reissue creates a new secret and invalidates the old one. Coupang emails the seller 2 weeks and 1 week before expiry.
8. Edits to the linked information are limited to 10 per week.
9. Coupang provides no test environment.
10. To be listed as an "Integrator" so sellers can select you, fill in Coupang's questionnaire and agree to the Coupang API Change Agreement. Do this before scaling past pilots. `[DECISION]`

Product consequence: store `key_expires_at = issued_at + 180 days` and send `SP_KEY_EXPIRY` at 21, 14 and 7 days. Provide a "reconnect" page that takes a new Secret Key.

### 2.2 HMAC authentication

`[VERIFIED]` https://developers.coupang.com/en/getting-started/creating-hmac-signature

1. `signedDate` = current time in GMT as `yyMMddTHHmmssZ`, for example `261205T031500Z`.
2. `message = signedDate + HTTP_METHOD + path + query` where `path` has no host and `query` has no leading `?`.
3. `signature = hex(HMAC_SHA256(secretKey, message))`.
4. Header: `Authorization: CEA algorithm=HmacSHA256, access-key={accessKey}, signed-date={signedDate}, signature={signature}`.
5. Also send `Content-Type: application/json;charset=UTF-8`.
6. The query string used in the signature must be byte-identical to the one sent.

TypeScript reference:

```ts
import { createHmac } from "node:crypto";

function signedDateGmt(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const yy = String(d.getUTCFullYear()).slice(2);
  return `${yy}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

export function coupangAuth(accessKey: string, secretKey: string, method: string, path: string, query: string) {
  const signedDate = signedDateGmt();
  const message = signedDate + method + path + query;
  const signature = createHmac("sha256", secretKey).update(message).digest("hex");
  return `CEA algorithm=HmacSHA256, access-key=${accessKey}, signed-date=${signedDate}, signature=${signature}`;
}

export async function coupangGet(accessKey: string, secretKey: string, path: string, query: string) {
  const res = await fetch(`https://api-gateway.coupang.com${path}${query ? "?" + query : ""}`, {
    method: "GET",
    headers: {
      "Content-Type": "application/json;charset=UTF-8",
      Authorization: coupangAuth(accessKey, secretKey, "GET", path, query),
    },
  });
  return res;
}
```

The date format follows the official PHP and Python examples (`date("ymd").'T'.date("His").'Z'` in GMT). A unit test must assert the format against a fixed date.

### 2.3 Orders

`GET /v2/providers/openapi/apis/api/v5/vendors/{vendorId}/ordersheets` (name `GET_ORDERSHEET`) `[VERIFIED]` https://developers.coupang.com/en/api/shipments/po-list-query-paging-by-day

| Parameter | Required | Value |
|---|---|---|
| `createdAtFrom` | yes | `yyyy-MM-dd%2B09:00` for Korea |
| `createdAtTo` | yes | `yyyy-MM-dd%2B09:00`. Maximum range 31 days. |
| `status` | yes | One of `ACCEPT` (paid), `INSTRUCT` (preparing), `DEPARTURE` (shipment started), `DELIVERING`, `FINAL_DELIVERY` (delivered), `NONE_TRACKING` |
| `maxPerPage` | no | Default 50. At most 50 per page. |
| `nextToken` | no | From the previous response. Absent on the first page. |
| `searchType` | no | `timeFrame` switches to the by-minute query. Otherwise by-day paging. |

Notes:

- Return and cancellation completed cases are not in this list. Use the return and cancellation list API for those. `[VERIFIED]` same page. That API is phase 2.
- Polling rule `[DECISION]`: each hour, for each status in `ACCEPT`, `INSTRUCT`, `DEPARTURE`, `DELIVERING`, `FINAL_DELIVERY`, query the last 3 days by `createdAt`. That is 5 calls plus paging. Upsert on `(channel_account_id, platform_line_id)`. The 3-day window catches status changes of recent orders. `[ESTIMATE]` for the 3-day choice.
- The order sheet response contains receiver details. Field names were not read. `[UNVERIFIED]` The mapper must keep only order id, shipment box id, item names, quantities, price, status, ordered time, tracking company and number. It must drop receiver name, phone, address and any delivery message.

### 2.4 Customer inquiries

Endpoints `[VERIFIED]` https://developers.coupang.com/ko/api/cs:

| Surface | Method and path |
|---|---|
| Product inquiries, list | `GET /v2/providers/openapi/apis/api/v5/vendors/{vendorId}/onlineInquiries` |
| Product inquiries, reply | `POST /v2/providers/openapi/apis/api/v4/vendors/{vendorId}/onlineInquiries/{inquiryId}/replies` |
| Call-center inquiries, list | `GET /v2/providers/openapi/apis/api/v5/vendors/{vendorId}/callCenterInquiries` |
| Call-center inquiry, single | `GET /v2/providers/openapi/apis/api/v5/vendors/callCenterInquiries/{inquiryId}` |
| Call-center, reply | `POST /v2/providers/openapi/apis/api/v4/vendors/{vendorId}/callCenterInquiries/{inquiryId}/replies` |
| Call-center, confirm | `POST /v2/providers/openapi/apis/api/v4/vendors/{vendorId}/callCenterInquiries/{inquiryId}/confirms` |

MVP covers product inquiries only. Call-center inquiries are phase 2.

Product inquiries list `[VERIFIED]` https://developers-v1.coupangcorp.com/hc/en-us/articles/360033400754-Customer-Inquiry-Query-by-Product:

| Parameter | Required | Value |
|---|---|---|
| `vendorId` (path and query) | yes | Seller ID, for example `A00012345` |
| `answeredType` | yes | `ALL`, `ANSWERED`, `NOANSWER` |
| `inquiryStartAt` | yes | `yyyy-MM-dd` |
| `inquiryEndAt` | yes | `yyyy-MM-dd`. Range maximum 7 days. |
| `pageNum` | no | Default 1 |
| `pageSize` | no | Default 10, maximum 50 |

Response `data.content[]` has `inquiryId`, `productId`, `sellerProductId`, `sellerItemId`, `vendorItemId`, `content`, `inquiryAt`, `orderIds[]`, `commentDtoList[]` (answers), and `data.pagination` with `currentPage`, `totalPages`, `totalElements`, `countPerPage`.

Known errors: 400 if range over 7 days. 400 "Read timed out" (retry with 1 day and page size 10, or raise `X-EXTENDED-TIMEOUT`). 400 "Invalid vendor ID".

Product inquiry reply `[VERIFIED]` https://developers-v1.coupangcorp.com/hc/en-us/articles/360033645174-Answer-to-Customer-Product-Inquiry:

```json
POST /v2/providers/openapi/apis/api/v4/vendors/A00010028/onlineInquiries/846/replies
{
  "content": "안녕하세요\n블랙색상이 주문량이 많아 입고 지연중입니다.",
  "vendorId": "A00010028",
  "replyBy": "wanger"
}
```

- `replyBy` is the seller's WING login ID of the person who answers. A wrong value returns 400. Ask for it at onboarding and store it in `channel_accounts.reply_by`.
- Line breaks use `\n`. Control characters (CR, tab) must be JSON-escaped, else 400 "Could not read JSON".
- A second answer to the same `inquiryId` returns 400 "The same answer exists". Map it to `answered_elsewhere`.
- Replies to deleted product inquiries return 400.
- Maximum length for product-inquiry replies: not stated on the page read. `[UNVERIFIED]` (SPEC U6). Use 1,000 characters as the safe ceiling, because the call-center reply page states 2 to 1,000. `[VERIFIED]` https://developers-v1.coupangcorp.com/hc/en-us/articles/360034156233-Answer-to-Inquiries-via-Coupang-Contact-Center
- Call-center inquiries: if unanswered for 24 hours, Coupang posts a system notice, the status flips to answered, and API replies are no longer possible. `[VERIFIED]` same page. Phase 2 must set `due_at = asked_at + 24h` and alert at 12 hours.

### 2.5 Rate limits

| Item | Value | Source |
|---|---|---|
| Limit | 5 calls per second per `vendorId`, whole API | `[VERIFIED]` https://developers.coupang.com/en/notices/introduction-of-open-api-rate-limit-policy |
| Change | Baseline lowered from 10 to 5 requests per second, effective 2026-03-17 | `[VERIFIED]` https://developers.coupang.com/en/notices/optimization-and-adjustment-of-open-api-rate-limiteffective-march-17th2026 |
| Breach | HTTP 429. Access can resume after minutes to tens of minutes. | `[VERIFIED]` first link |
| Can change | "Call limit criteria may change depending on the system and vendor ID." | same |

Client requirements:

1. Per-`vendorId` limiter at 3 requests per second. `[DECISION]` Leaves room for retries.
2. On 429, stop that account for this run. Do not retry before the next hourly run. A tight retry loop extends the block.
3. Daily quota: none documented. `[UNVERIFIED]`

### 2.6 Coupang error handling map

| Condition | Action |
|---|---|
| 401 or 403, or signature error | `auth_failed`. If `key_expires_at` is in the past, set `expired`. |
| 400 "Invalid vendor ID" | `auth_failed`, ask to re-check vendor ID. |
| 400 "The same answer exists" | `answered_elsewhere`. |
| 400 replyBy incorrect | Show "Check your WING login ID". Do not retry. |
| 429 | Stop the account for this run. |
| 5xx or timeout | Backoff with jitter, 3 tries, then `partial`. |

## 3. Client code layout

| Package | Files |
|---|---|
| `packages/naver` | `auth.ts` (signature, token cache), `client.ts` (rate limiter, retry, header capture), `orders.ts`, `inquiries.ts`, `qna.ts`, `map-*.ts`, `errors.ts` |
| `packages/coupang` | `hmac.ts`, `client.ts`, `orders.ts`, `inquiries.ts`, `map-*.ts`, `errors.ts` |
| `packages/core` | `PlatformClient` interface: `listChangedOrders`, `listUnansweredInquiries`, `sendReply`, `validateCredentials` |

Contract tests: record one real response per endpoint into `packages/*/fixtures/*.json` with all personal data replaced. Tests run against fixtures. A separate `pnpm test:live` script runs against a real account and is never part of CI.

## 4. What is not covered here

- Naver order mutations (dispatch, cancel, return, refund).
- Coupang return, cancellation, exchange APIs and call-center inquiries (phase 2).
- Naver Search API, DataLab and Kakao Local. Their terms limit commercial use. See the API-map Page linked in `SPEC.md`.
