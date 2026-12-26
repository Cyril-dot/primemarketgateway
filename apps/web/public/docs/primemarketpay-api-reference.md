# PrimeMarket Pay API

Accept mobile money, card and bank payments in Ghana through one integration.

Base URL: `https://primemarketgateway.onrender.com/v1`

Live checkout: `https://primemarketgateway-murex.vercel.app/checkout/{id}?cs={clientSecret}`

Paystack is the only gateway. Ghana mobile money (MTN, Telecel, AirtelTigo)
runs by Paystack direct MoMo push; card and Ghana bank transfer run through
Paystack hosted checkout. Each method is admin-enabled separately: until
Paystack is selected for the method, its keys are saved, and its toggle is
on, checkout shows the honest not-enabled state and the API refuses plainly
(`503 gateway_unavailable`). No other gateway is ever substituted. Raw card
or bank details are never collected on PrimeMarket Pay pages.

---

## Integration order — follow exactly

Live preview (runs this flow in your browser with your key):
https://primemarketgateway-murex.vercel.app/preview
Full guide: https://primemarketgateway-murex.vercel.app/docs/integration

1. `GET /v1/account` with `Authorization: Bearer sk_live_...` — test the key first.
2. `POST /v1/payment_intents` (secret key + `Idempotency-Key`) — amount in
   pesewas, `reference`, `method`, `network`, `customer.phone`. Response:
   `id`, `client_secret`, `amount` (customer total incl. fee),
   `merchant_amount` (your requested figure). GH₵100 requested at default
   rates prompts GH₵103 and credits GH₵99 after collection fee.
3. Customer confirms, then `POST /v1/checkout/{id}/momo?cs={client_secret}`
   sends the direct MoMo prompt. Branch on `next_action.type`:
   `await_prompt` (PIN prompt out), `submit_otp` (Step 4), `redirect`
   (hosted card/bank), `none`.
4. **First-time payment OTP — do not skip.** The first time a number pays
   through Paystack, an SMS code is sent instead of the PIN prompt. Your UI
   MUST show a code box ("Enter the SMS code — it is not your MoMo PIN"),
   then `POST /v1/checkout/{id}/validate?cs={client_secret}` with
   `{ "otp": "123456" }`. Wrong code: `402 otp_invalid`, provider message
   verbatim, keep the box open. Accepted: `processing` + `await_prompt` —
   now the PIN prompt lands. A repeat `submit_otp` means a fresh code was
   sent; show the box again. No code box = code received, no prompt, dead
   payment. This is the number one integration failure.
5. Confirm by webhook (`payment_intent.succeeded` / `.failed`, HMAC
   `x-primemarketpay-signature: t=...,v1=...` over `t.rawBody`, dedupe on
   `event.id`, credit `merchant_amount` once keyed on `reference`) and/or
   poll `GET /v1/checkout/{id}?cs={client_secret}` every 5 seconds:
   `created` / `requires_action` / `processing` = waiting (Paystack
   "abandoned" while waiting is still pending, never a failure inside the
   action window), `succeeded` = credit once, `failed` = terminal.
   The browser returning to `return_url` is never proof of payment.

There are no `/v1/transactions`, `/v1/collections`, `/v1/collect`,
`/v1/momo` or `/v1/pay` endpoints. Collections are `/v1/payment_intents`
only. Payouts are next day (today's money opens tomorrow, Africa/Accra)
and every payout needs admin authorization before transfer.

---

## Your credentials

You have three. They do different jobs and only one of them is dangerous.

| Credential | Looks like | Where it goes |
|---|---|---|
| Merchant ID | `mch_7QWv2Kx9Lp` | Identifies you. Safe in logs, URLs, support tickets. |
| Publishable key | `pk_live_...` | Browser and mobile app. Can read a payment intent, cannot create a charge. |
| Secret key | `sk_live_...` | **Your server only.** Full account access. |

The secret key is displayed once, when you create it. We store a hash, so we cannot show it to you again and cannot email it to you — if you lose it, rotate it from the dashboard.

Anyone holding your secret key can charge customers and read every transaction you have ever taken. Put it in your secrets manager, not in your repo, not in a `.env` you commit, not in a screenshot in a support thread.

### Keys and test mode

Keys are created at Dashboard → Developers once your merchant application is
approved and your account is active. While the application is pending or
under review the dashboard — including Developers — is blocked and you wait
on the pending screen, so test keys cannot be created meanwhile and do not
"work while you wait".

```
sk_test_...  →  test mode — mock payments, fake money
sk_live_...  →  real customers, real GHS
```

A test key cannot read or write live data. This is enforced at the database level, not by convention, so there is no configuration mistake that can cross the boundary.

Honest caveat: mock test mode only loads when an API server boots in test
mode (`PRIMEMARKETPAY_MODE` unset) — local development only. The production
API at `https://primemarketgateway.onrender.com` boots live, so there is no mock behaviour on the live URL:
run a local server in test mode for mock testing (see
[Testing scenarios](https://primemarketgateway-murex.vercel.app/docs/testing)), and verify
production with a real GH₵1 payment. There is no sandbox.

---

## Authentication

```bash
curl https://primemarketgateway.onrender.com/v1/payment_intents \
  -H "Authorization: Bearer sk_live_..." \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json"
```

Creating a payment intent needs an `Idempotency-Key`. Send the same key with the same body and you get the stored response back rather than a second charge. Same key with a *different* body returns `409` — that combination almost always means a bug in your retry logic, and we would rather tell you than guess which body you meant.

---

## Collecting a payment

### 1. Create an intent

```http
POST /v1/payment_intents
```

```json
{
  "amount": 5000,
  "currency": "GHS",
  "reference": "order-4471",
  "customer": { "phone": "0244123456", "email": "ama@gmail.com" },
  "method": "mobile_money",
  "network": "MTN",
  "return_url": "https://yourshop.com/orders/4471",
  "metadata": { "order_id": "4471" }
}
```

**Amounts are integers in pesewas.** GHS 50.00 is `5000`. We do not accept decimals anywhere in the API, because floating-point money is how ledgers drift. If you send `50.00` you will get a `400`.

`reference` must be unique within your account. It is your handle on the payment — put your own order ID in it.

**Response**

```json
{
  "id": "pi_01HXYZ",
  "status": "created",
  "amount": 5150,
  "merchant_amount": 5000,
  "fee_charged_to_customer": 150,
  "next_action": null,
  "client_secret": "cs_...",
  "checkout_url": "https://primemarketgateway-murex.vercel.app/checkout/pi_01HXYZ?cs=cs_..."
}
```

The payment is only *created* — Paystack has not been called yet, so there is no
`next_action`. `amount` is the total the customer will pay (your `5000` plus the
customer fee — 3% at the default rate, so `5150` here; worked examples are at
default rates and your admin-set rate may differ — `GET /v1/rates`);
`merchant_amount` is what you requested, credited less the collection fee
(default 1%) at settlement. Send the customer to
`checkout_url` — the `?cs=` client secret is part of the URL.

### 2. Get the customer to act

Paystack direct MoMo push. On the checkout page the customer checks the
number, network, amount and total on the consent screen, with your business
name on it. One Confirm tap sends the prompt to the customer's handset; they
approve it with their MoMo PIN and the intent is `processing` while the
prompt is out. Nothing is prompted before the customer confirms, and there
is no hosted redirect on the MoMo flow — MTN, Telecel and AirtelTigo all pay
by direct prompt. Do not create another payment while one is processing: if
a prompt is already on the phone, a second submit answers `409` — poll
instead, never a second charge. If the checkout has expired the answer is
`410` and the customer needs a fresh payment link. Poll the intent no
faster than every 5 seconds; only a verified `succeeded` status authorizes
fulfilment. After a recorded failure the checkout returns the customer to
`return_url` after 3 seconds and offers a Return now link; after a recorded
success it stays on the receipt with a Start new payment button — pending
or processing payments never redirect, and the return itself is not proof of
payment. Refreshing after a success starts a fresh payment session.

If you drive your own UI instead of the checkout page, the calls are
`POST /v1/checkout/{id}/momo` (send the direct MoMo prompt),
`POST /v1/checkout/{id}/paystack` (hosted card/bank, when that method is
enabled), `POST /v1/checkout/{id}/validate` (OTP), and
`GET /v1/checkout/{id}` (status) — see [Direct checkout](#direct-checkout)
below.

### How fast it settles

A payment approved on the handset credits the merchant in about 5–7 seconds with the
checkout page open, and within 15–20 seconds with it closed. `GET /v1/checkout/{id}`
re-queries Paystack itself when the charge is still open (throttled to once per 10
seconds per charge), and the worker rechecks open charges every 15 seconds with a
5-minute reconciliation backstop — so the status you poll is Paystack truth, not a
stale read. A charge is never flipped to paid without Paystack confirming it, and
never credited twice.

If you drive your own UI instead of the checkout page, branch on `next_action.type`:

| `type` | What to do |
|---|---|
| `await_prompt` | Show "check your phone and approve with your MoMo PIN". |
| `redirect` | Send the browser to `next_action.url`. |
| `submit_otp` | Collect the OTP and `POST /v1/payment_intents/{id}/validate` with `{ otp }`. A wrong code answers `402 otp_invalid`. |
| `momo_ready` | Number bound by `/momo-verify` (advisory name lookup, fails open). Show consent; Confirm sends the prompt. |
| `none` | Nothing to do; wait for the webhook. |

Or skip all of that and redirect to `checkout_url`, which handles every branch for you.

## Direct checkout

The checkout page's own calls, for merchants driving their own UI. All are
authenticated by the intent's client secret (`?cs=`), not by an API key, so they are
safe to call from a browser. The client secret is part of `checkout_url`.

### Get the checkout intent

```http
GET /v1/checkout/{id}?cs={client_secret}
```

Everything the page needs: `amount_minor`, `merchant_name`, `method`, `network`, the
masked `customer_hint`, `methods` availability, `momo_flow` (`direct`),
`next_action`, `expires_at`, and the receipt in GH₵ amounts only —
`merchant_amount` (the requested figure), `fee_charged_to_customer`, and the
grossed total. When the charge is still open this read also re-queries Paystack
(see [How fast it settles](#how-fast-it-settles)).

### Send the MoMo prompt

```http
POST /v1/checkout/{id}/momo?cs={client_secret}
```

```json
{ "phone": "0244123456", "network": "MTN" }
```

Sends the Paystack prompt to the customer's handset. `201` means `processing` /
`await_prompt` — the prompt is out. Consent may show the registered name from the advisory `/momo-verify` lookup (fails open): consent
shows the amount, number and network first. `409 already_submitted` when a prompt
is already waiting — poll instead, never a second prompt. `410 checkout_expired`
when the checkout has expired. Only this call sends the prompt, and only after
the customer confirmed on the consent screen. If Paystack is not configured for
MoMo, the answer is a plain `503 gateway_unavailable` — nothing is substituted.

### Validate an OTP at checkout

```http
POST /v1/checkout/{id}/validate?cs={client_secret}
```

```json
{ "otp": "123456" }
```

When Paystack asks for one. A wrong code answers `402 otp_invalid`. The
merchant-API equivalent is `POST /v1/payment_intents/{id}/validate` with your
secret key.

### Start hosted card or bank checkout

```http
POST /v1/checkout/{id}/paystack?cs={client_secret}
```

```json
{ "method": "card", "email": "customer@gmail.com" }
```

`method` is `card` or `bank`. This opens only when the admin has enabled
that method, saved usable Paystack keys, and switched it on — otherwise
the API refuses plainly (`503 gateway_unavailable`) and no other gateway is
substituted. The response carries a `redirect` next action; send the browser
to `next_action.url` and the customer enters card or bank details only on
that secure hosted page. Returning to PrimeMarket Pay is not proof of
payment — poll the checkout or wait for the webhook, and fulfil only on
verified `succeeded`. The same applies at intent creation: `method: "card"`
or `"bank_transfer"` with `currency: "GHS"` (customer email required at hosted-checkout start for
hosted checkout).

### 3. Wait for the webhook

**The browser coming back to your `return_url` is not proof of payment.** It means the customer's browser finished a redirect. It does not mean money moved, and anyone who reads your JavaScript can hit that URL directly. Ship goods on the webhook, never on the redirect.

---

## Version

```http
GET /version
```

Public, no key. Answers the build the live API is running, so a deploy can be
verified without an API key:

```json
{ "status": "ok", "commit": "f376d2f...", "mode": "live", "checkoutRecheck": "enabled", "degraded": false }
```

`mode` is `live` or `test` — the mode the API booted in. `checkoutRecheck`
is `enabled` when the checkout page's own Paystack re-query is loaded
(instant credit); `disabled` means that check failed to load and crediting
waits for the worker recheck. `degraded` is `true` exactly when
`checkoutRecheck` is `disabled` — treat it as a failed deploy check. Note:
this is at the API **root**, not under `/v1`.

## Rates

```http
GET /v1/rates
```

Public, no key. Returns the current admin-set fee rates: the customer fee
charged on top of each payment, the collection fee deducted at settlement,
the withdrawal commission, and the payout platform fee on automatic
withdrawals. Defaults are 3% / 1% / 5% / 2% respectively, but rates are
admin-set and may differ — worked examples in this document are computed at
default rates. Read the live rates here rather than hard-coding a figure.

## Banks

```http
GET /v1/banks?country=GH
```

Public, no key. The list is Paystack's Ghana bank list, fetched with the
admin-set Paystack keys. If Paystack is not configured yet, the answer is a
plain `503 gateway_unavailable` — no other list is served instead. Any other
`country` answers `400 invalid_country`. Response shape:
`{ "data": [{ "code": "300304", "name": "GCB Bank Limited" }] }` — use the
returned codes exactly as given.

## Webhooks

Register an HTTPS endpoint in the dashboard. You get a signing secret (`whsec_...`), shown once.

```http
POST https://yourshop.com/hooks/primemarketpay
x-primemarketpay-signature: t=1754049600,v1=5f3c9a...
x-primemarketpay-event-type: payment_intent.succeeded
x-primemarketpay-delivery-id: dlv_01HXYZ
```

```json
{
  "id": "evt_01HXYZ",
  "type": "payment_intent.succeeded",
  "sequence": 3,
  "data": {
    "intent_id": "pi_01HXYZ",
    "amount": 5000,
    "currency": "GHS",
    "reference": "order-4471",
    "status": "succeeded"
  }
}
```

`data.amount` is the amount you asked for — the figure to settle against. When the customer
was charged more than that (the customer fee on top — 3% at the default rate;
rates are admin-set, see `GET /v1/rates`), the event also carries `amount_charged` and
`customer_fee` with the grossed total and the fee. Only two events are emitted:
`payment_intent.succeeded` and `payment_intent.failed`.

### Verify before you trust

```js
import crypto from 'node:crypto';

function verify(rawBody, header, secret) {
  const parts = Object.fromEntries(header.split(',').map(p => p.split('=')));
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(parts.t));
  if (age > 300) return false;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${parts.t}.${rawBody}`)
    .digest('hex');

  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}
```

Three things that are easy to get wrong here:

**Use the raw body.** Compute the HMAC on the bytes you received, before your JSON middleware parses and re-serialises them. Re-serialising changes key order and whitespace, and the signature will never match.

**Reject old timestamps.** The five-minute window is what stops someone replaying a captured `succeeded` event.

**Compare in constant time.** `===` on a signature leaks it a byte at a time.

### Be idempotent

Delivery is at-least-once. You *will* receive the same event twice — on our retry, on a network blip, on your own 500. Key on `event.id` and no-op if you have seen it.

Ordering is not guaranteed either. Each event carries a `sequence` that increases per intent; if you receive a lower sequence than you have already processed, discard it.

### Retries

Any non-2xx, or anything slower than 10 seconds, counts as a failure. We retry at 10s, 1m, 5m, 30m, 2h, 6h, 12h, 24h, then dead-letter it.

Return `200` fast and do your processing afterwards. A webhook handler that writes to three tables and calls two APIs before responding will time out under load and put you in the retry queue for work you already did.

---

## Statuses

```
created → requires_action → processing → succeeded
                                       ↘ failed
                                       ↘ unknown → succeeded / failed
```

For MoMo, create returns `created` and the intent only moves to
`requires_action` once the prompt is sent from the checkout page.

`unknown` is the one to handle properly. It means we asked Paystack to move money and did not get a clear answer — usually a timeout. The money may or may not have left the customer's wallet.

We never guess and we never re-charge. The intent stays `unknown` while we poll Paystack on a backoff schedule until it resolves, which is normally seconds and occasionally hours.

**Do not treat `unknown` as failure.** Do not ask the customer to pay again. Show them "we're confirming your payment" and wait for the webhook. If you re-charge on `unknown` you will double-debit real people.

---

## Gateway

Paystack is the only gateway. MoMo is a direct push; card and Ghana bank
transfer are Paystack hosted checkout; payouts are Paystack transfers.
Each method is admin-enabled separately in Admin Settings: Paystack
selected for the method, keys saved and tested, method switch on.

You do not choose a gateway per charge, and there is no failover: if a
method is not configured, its keys are missing, or its toggle is off, the
API refuses plainly (`503 gateway_unavailable`, with the reason in the
message) rather than silently moving to another rail. You cannot pin a
gateway or connect your own gateway account — Paystack credentials are set
by the platform admin, not by merchants.

On the MoMo screen the customer sees your business name, never Paystack's.
Card and bank details are entered only on the Paystack hosted page.

---

## Fees

Rates are **admin-set**, with these defaults — worked examples below are
computed at default rates; your admin-set rate may differ, and
`GET /v1/rates` (public, no key) returns the current rates:

- **Customer fee on top of each payment, paid by the customer — default 3%.**
  You ask for GH₵100; at the default rate the customer is prompted GH₵103.
  The create response shows both: `amount` is the grossed total,
  `merchant_amount` is what you asked for, `fee_charged_to_customer` is the fee.
- **Collection fee deducted when a payment settles — default 1%.** At the
  default rate, GH₵100 requested → GH₵99 credited to your balance.
- **Withdrawal commission — default 5%**, taken when you move money into your
  payout account, never at the send. A per-merchant override can also apply.
- **Payout platform fee on automatic withdrawals — default 2%**, charged
  alongside the withdrawal commission (see below).

The customer fee is background: every total you see — dashboard, payments
list, settlements, the admin "Made today" figure — is the amount you asked
for, never the grossed total. At default rates the customer pays +3%; you
are credited the requested amount, then the 1% collection fee comes off that.

There is no reserve withholding.

Worked example at default rates, GH₵1,000 requested: the customer pays
GH₵1,030 → GH₵990 credited at settlement → GH₵49.50 commission on the payout
move → GH₵940.50 reaches your account.

### How a payment is confirmed

A payment is credited only after Paystack verification confirms the amount
against the stored total. **Anything that does not reconcile is never
credited** — it is parked for a human to review. If you reconcile against
our figures, use the **requested** amount (`merchant_amount`, and
`data.amount` in the webhook), never the grossed total.

That is the manual move. An automatic withdrawal takes the withdrawal
commission **plus** the payout platform fee in one stored total — at default
rates 5% + 2% (GH₵1,000 → GH₵50.00 + GH₵20.00 → GH₵930.00). Both rates are
admin-set; check `GET /v1/rates`. The automatic figure does not appear in
the dashboard's commission-earned hero — that figure is the sum of
manual-move commission only, so the platform fee is never mixed into it.

---

## Withdrawals

Withdrawals are automatic. Move money from your balance into your payout account, then send
it from there:

1. `POST /v1/me/payout-account/move` — moves an amount into the payout account. The
   withdrawal commission is taken here (default 5%; rates are admin-set and a
   per-merchant override can apply — `GET /v1/rates`).
2. `POST /v1/me/payout-account/disburse` — creates a disbursement from the payout account
   with `amount_minor`, `account`, `account_name` and `network`. The typed
   `account_name` is advisory — a resolved name overrides the typed one; mismatch never refuses.

A disbursement is a Paystack transfer to a Ghana MoMo number or bank
account, sent at any amount the ready balance covers — no approval lock,
no admin involved. Pending or unsettled collections never pay out.

A legacy `pending` withdrawal still shows as `pending` everywhere —
dashboard, admin queue, and `GET /v1/me/payouts` — never "awaiting approval".
Check status with `GET /v1/me/payouts`.

One withdrawal is at most **GH₵10,000** by default (`400 amount_too_large`;
the cap is admin-set in platform settings). A successful disburse returns
`201` with `{ id, status, currency, amount_minor, commission_minor: 0,
commission_percent: 0, platform_fee_minor: 0, platform_fee_percent: 0,
provider_fee_minor, provider, net_minor, message }` — `provider` is
`paystack`, and `net_minor` is what lands with the recipient: the entered
amount less any send fee shown in `provider_fee_minor`. No commission is taken at the send; it was taken at
the move.

**There is no public payouts API.** Withdrawals are dashboard operations,
authenticated by your signed-in session — not by a secret key. There are no
`POST /v1/payouts` or `POST /v1/disbursements` endpoints on PrimeMarket Pay; do not
build against them.

`POST /v1/me/payouts` is retired and answers `410 withdrawals_replaced` — use the
payout-account endpoints above.

### Admin payout — ready money only

Admin-only — no API key. The admin console can disburse through Paystack
transfer to Ghana MoMo or bank, but the payout only opens when a merchant's
money is ready for disbursement (the payout-account balance after amounts
reserved by open payouts). Pending collections never pay out.

```http
GET /v1/admin/payouts/readiness?merchant_id={merchant_id}
POST /v1/admin/payouts/paystack
Idempotency-Key: 9f2c1a77-...
Content-Type: application/json

{
  "merchant_id": "mch_...",
  "amount_minor": 500000,
  "destination_kind": "mobile_money",
  "account": "0248774213",
  "account_name": "Danny",
  "network": "MTN"
}
```

The readiness read returns the ready, pending and settled amounts, the
Paystack balance, and whether the gate is open (with the reason when it is
closed). The send re-checks readiness itself and rejects plainly when funds
are not ready, when the Paystack balance cannot cover the amount, or when
payouts are switched off. Send `Idempotency-Key`: a retry with the same key
never pays twice. If Paystack transfer approvals are on, a transfer can wait
for OTP confirmation and expire if not finalized in time; the payout stays
processing until Paystack verifies a final state. Finance and owner roles
only.

## Refunds

Public — no API key. A refund is matched to a succeeded charge by its provider
reference and the number it was paid with, so it is capability-authenticated: only
someone who knows both can ask for one.

```http
POST /v1/refunds/request
```

```json
{
  "provider_ref": "MVN-261126-CF3D0D56",
  "phone": "0244123456",
  "reason": "Customer requested a refund"
}
```

`201` returns `{ data: { id: "rfd_...", status: "pending" } }`; a second request for
the same payment returns `200` with `already_requested: true`; no matching succeeded
charge returns `404 refund_not_matched`; a bad body returns `400 invalid_input`.
The refund amount is the requested amount — the gross charge amount minus the pinned customer fee. An admin approves it
before any money moves, and the approved refund is sent back through Paystack
against the original transaction.

```http
GET /v1/refunds/status/{id}
```

`200` returns `{ data: { id, status, amount_minor, created_at } }`; unknown id
returns `404`.

---

## Errors

```json
{
  "error": {
    "code": "insufficient_funds",
    "message": "The customer's mobile money wallet does not have enough balance.",
    "retryable_by_customer": true
  }
}
```

| Code | Meaning | What to tell the customer |
|---|---|---|
| `insufficient_funds` | Wallet empty | Top up and try again |
| `customer_declined` | They rejected the prompt | Retry if it was a mistake |
| `customer_timeout` | No response to the prompt | Resend |
| `invalid_number` | Not a valid or registered MSISDN | Check the number |
| `wrong_network` | Number isn't on that MNO | Pick the right network |
| `limit_exceeded` | MNO wallet or transaction cap | Try a smaller amount |
| `provider_unavailable` | Paystack or MNO down | Try again shortly |
| `validation_rejected` | Paystack rejected the request as invalid | Check the number and amount, then retry |
| `payment_failed` | Paystack failed without a more specific reason | Try again shortly |
| `otp_invalid` | Wrong OTP code | Re-enter the code |

A `500 internal_error` carries a `request_id` — quote it to support and it matches
the same id on the server log line. Retry a `500` with backoff; do not retry a `4xx`
other than the two `429`s below.

Other codes you may see:

| Code | HTTP | Meaning |
|---|---|---|
| `missing` / `malformed` / `unknown_key` / `revoked` / `wrong_key_type` / `mode_not_available` | 401 | Authentication — see the Errors page. |
| `client_secret_required` | 401 | A checkout call without `?cs=`. |
| `merchant_suspended` | 403 | Account suspended or closed. |
| `live_not_available` | 403 | Live keys / live webhooks before verification clears. |
| `invalid_amount` | 400 | Not a positive integer in minor units. |
| `unsupported_currency` | 400 | Only `GHS` is supported. |
| `amount_above_maximum` | 400 | One payment above GH₵5,000.00 requested. |
| `reference_required` | 400 | `reference` missing. |
| `duplicate_reference` | 409 | That reference already exists on your account. |
| `invalid_method` / `invalid_method_for_currency` | 400 | `method` not recognised, or not valid for the currency. |
| `invalid_network` | 400 | `network` is not `MTN`, `TELECEL` or `AIRTELTIGO`. |
| `customer_phone_required` | 400 | `mobile_money` needs `customer.phone`. |
| `invalid_phone` / `phone_required` | 400 | Not a valid MoMo number, or no phone anywhere to prompt. |
| `invalid_json` | 400 | Body is not valid JSON. |
| `invalid_input` | 400 | Refund request missing provider reference or phone. |
| `invalid_country` | 400 | `GET /v1/banks` needs `country=GH`. |
| `payload_too_large` | 413 | Body over the limit. |
| `not_found` | 404 | No such intent, link, refund or endpoint — or it belongs to another merchant. |
| `idempotency_key_required` | 400 | Creating a payment intent needs an `Idempotency-Key`. |
| `idempotency_key_reuse` | 409 | Same key, different body. |
| `request_in_flight` | 409 | A request with this key is still being processed. |
| `already_submitted` | 409 | A prompt is already waiting on that number — poll, never a second prompt. |
| `checkout_expired` | 410 | The checkout expired; create a new payment. |
| `number_blocked` | 429 | Number blockaded after 5 failed initiations — 1 hour first, 24 hours after. |
| `payment_in_progress` | 429 | A payment for that number is already in flight. |
| `rate_limited` | 429 | A payment-link public route over its per-IP limit. |
| `refund_not_matched` | 404 | No succeeded payment matches that reference and number. |
| `withdrawals_disabled` / `not_active` / `insufficient_balance` / `insufficient_payout_balance` / `amount_too_large` / `amount_too_small` / `destination_required` / `no_previous_destination` / `move_failed` | 400/403 | Payout-account errors — see Withdrawals. |
| `gateway_error` | 502 | Paystack answered with an error. |
| `gateway_unavailable` | 503 | Paystack is not available for that method (not enabled, keys not saved, or switched off — the message names which). No other gateway is substituted. |
| `not_configured` / `not_supported` | 501 | The feature is not configured on this deployment, or that call is not supported. No other gateway is substituted. |
| `invalid_body` / `otp_required` / `url_required` / `https_required` / `endpoint_rejected` | 400 | Validate without an OTP; webhook registration without a URL, with a non-HTTPS URL (localhost accepted in test mode only), or rejected — the message says why. |

---

## Rate limits

There is no per-key rate limit. A `429` from this API is the phone guard or a
payment-link limit, never a request-count limit: `number_blocked` (a number
blockaded after 5 failed payment initiations in a row — 1 hour the first
time, 24 hours after that) or `payment_in_progress` (a payment for that
number is already in flight). Wait it out rather than retrying.

The public payment-link routes have per-IP limits: `GET /v1/payment_links/{slug}`
120 requests per minute, `POST /v1/payment_links/{slug}/pay` 12 requests per
minute — over the limit answers `429 rate_limited`.

---

## Going live

- [ ] Business verification approved
- [ ] Settlement account added
- [ ] Webhook endpoint registered and signature verification tested against a real delivery
- [ ] Handler is idempotent on `event.id`
- [ ] `unknown` handled as pending, never as failure
- [ ] Fulfilment triggers on the webhook, not the browser redirect
- [ ] Secret key in a secrets manager, not in the repo
- [ ] Swapped `sk_test_` for `sk_live_` in production config only
