# PrimeMarket Pay API

Accept mobile money, card and bank payments in Ghana through one integration.

Base URL: `https://primemarketgateway.onrender.com/v1`

Live checkout: `https://primemarketgateway-murex.vercel.app/checkout/{id}?cs={clientSecret}`

**Paystack is the only gateway.** Ghana mobile money (MTN, Telecel,
AirtelTigo) runs by direct Paystack prompt to the customer's phone.
Card and Ghana bank transfer run on Paystack hosted checkout. Until
the admin saves usable Paystack keys and switches a method on,
checkout shows the honest not-enabled state and the API refuses
plainly (`503 gateway_unavailable`) — there is no fallback gateway
and nothing is silently substituted. Raw card or bank details are
never collected on PrimeMarket Pay pages. There is no Nigeria
gateway: NGN payments cannot complete. Build for GHS unless told
otherwise in writing.

---

## Integration order — follow exactly

Live preview (runs this flow in your browser with your key):
https://primemarketgateway-murex.vercel.app/preview
Full guide: https://primemarketgateway-murex.vercel.app/docs/integration

1. `GET /v1/account` with `Authorization: Bearer sk_live_...` — test the key first.
2. `POST /v1/payment_intents` (secret key + `Idempotency-Key`) — amount in
   pesewas, `reference`, `method`, `network`, `customer.phone`. Response:
   `id`, `client_secret`, `amount` (customer total incl. fee),
   `merchant_amount` (your requested figure). GH₵100 requested at the
   default customer-fee rate prompts GH₵103 and credits GH₵100 in full.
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
sk_test_...  →  test mode — test keys exist before approval; live keys need an active merchant
sk_live_...  →  real customers, real GHS
```

A test key cannot read or write live data. This is enforced at the database level, not by convention, so there is no configuration mistake that can cross the boundary.

Honest caveat: there is no sandbox and no mock rail on the live API. The
production API boots live and Paystack is the only gateway, so verify
production with a real small payment (GH₵5 through the live preview:
https://primemarketgateway-murex.vercel.app/preview). Never assume a test
key means fake money on the live base URL.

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

The payment is only *created* — the gateway has not been called yet, so there is no
`next_action`. `amount` is the total the customer will pay (your `5000` plus the
customer fee — 3% at the platform default rate, so `5150` here; the % is
set per merchant and yours may differ — `GET /v1/rates`);
`merchant_amount` is what you requested, credited in full at settlement. Send the customer to
`checkout_url` — the `?cs=` client secret is part of the URL.

Creating the intent never sends a prompt — that happens at checkout,
after the customer confirms. At checkout an advisory account-name
lookup (Paystack account resolve) shows the registered name on the
consent screen; it never gates the prompt — if it cannot answer, the
prompt itself is the final check on the number.

### 2. Get the customer to act

Direct MoMo push, by default. The checkout page lands on the consent
screen — the number, the amount and the total, with your business name
on it. One Confirm tap sends the Paystack prompt to the customer's
handset; they approve it with their MoMo PIN and the intent is
`processing` while the prompt is out. Nothing is prompted before the
customer confirms, and there is no hosted redirect for MoMo — MTN,
Telecel and AirtelTigo all pay by direct prompt. An intent created
without a customer phone falls back to the manual form on the
checkout page instead. Do not create another payment while one
is processing: if a prompt is already on the phone, a second submit answers `409` —
poll instead, never a second charge. If the checkout has expired the answer is `410` and
the customer needs a fresh payment link. Poll the intent no faster than every 5 seconds;
only a verified `succeeded` status authorizes fulfilment. After a recorded failure the
checkout returns the customer to `return_url` after 3 seconds and offers a Return now
link; after a recorded success it stays on the receipt with a Start new payment button —
pending or processing payments never redirect, and the return itself is not proof of
payment. Refreshing after a success starts a fresh payment session.

If you drive your own UI instead of the checkout page, the calls are
`POST /v1/checkout/{id}/momo-verify` (advisory name lookup + bind the
number), `POST /v1/checkout/{id}/momo` (send the direct MoMo prompt),
`POST /v1/checkout/{id}/paystack` (hosted card/bank),
`POST /v1/checkout/{id}/validate` (OTP, only if Paystack asks), and
`GET /v1/checkout/{id}` (status) — see [Direct checkout](#direct-checkout)
below. The verify POST accepts an empty body and falls back to the
number the intent was created with; the MoMo POST accepts an empty
body and uses the verified binding.

### How fast it settles

Confirmation is the signed Paystack webhook plus a verify re-query:
the webhook is the doorbell, verify is the truth. `GET /v1/checkout/{id}`
re-queries Paystack itself when the charge is still open (throttled),
and the worker sweeps open charges with a reconciliation backstop —
so the status you poll is provider truth, not a stale read. A charge
is never flipped to paid without Paystack confirming the verified
amount/currency/reference, and it credits **exactly once**; duplicate
webhooks are replay-safe.

If you drive your own UI instead of the checkout page, branch on `next_action.type`:

| `type` | What to do |
|---|---|
| `await_prompt` | Show "check your phone and approve". |
| `redirect` | Send the browser to `next_action.url` (Paystack hosted card/bank checkout). |
| `submit_otp` | Collect the OTP and `POST /v1/payment_intents/{id}/validate` with `{ otp }`. A wrong code answers `402 otp_invalid`. |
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
masked `customer_hint`, `next_action`, `expires_at`, and the receipt in GH₵ amounts
only — `merchant_amount` (the requested figure), `fee_charged_to_customer`, and the
grossed total. When the charge is still open this read also re-queries the gateway
(see [How fast it settles](#how-fast-it-settles)).

### Verify the number and bind it (advisory)

```http
POST /v1/checkout/{id}/momo-verify?cs={client_secret}
```

```json
{ "phone": "0244123456", "network": "MTN" }
```

Step 1 of the direct MoMo flow: resolves the registered account name
(Paystack account resolve) and binds phone + network + name to the
intent server-side (`next_action.type: "momo_ready"`). Nothing is
charged and no prompt is sent. The lookup is advisory and fails open:
no account, no name, or a lookup that cannot run still answers `201`
with `account_name: null` — show the consent screen without a name
and let the prompt be the final check. The body may be empty; the
call then uses the phone/network the intent was created with
(`400 phone_required` when there is no stored contact either).
`503 gateway_unavailable` when Paystack is not configured or MoMo is
switched off. A repeat call on an already-bound intent returns the
stored details (`200`), never a second lookup.

### Send the MoMo prompt

```http
POST /v1/checkout/{id}/momo?cs={client_secret}
```

```json
{ "phone": "0244123456", "network": "MTN" }
```

Sends the Paystack prompt to the customer's handset. `201` means
`processing` / `await_prompt` — the prompt is out. The body may be
empty; the call then uses the phone/network bound by momo-verify. `409 already_submitted` when a prompt is already waiting — poll
instead, never a second prompt. `410 checkout_expired` when the
checkout has expired. `503 gateway_unavailable` when Paystack is not
configured (keys not saved) or MoMo is switched off — plainly, with
no substitute. Only this call sends the prompt, and only after the
customer confirmed on the consent screen.

### Validate an OTP at checkout

```http
POST /v1/checkout/{id}/validate?cs={client_secret}
```

```json
{ "otp": "123456" }
```

For the rails that ask for one. A wrong code answers `402 otp_invalid`. The
merchant-API equivalent is `POST /v1/payment_intents/{id}/validate` with your
secret key.

### Start hosted card or bank checkout

```http
POST /v1/checkout/{id}/paystack?cs={client_secret}
```

```json
{ "method": "card", "email": "customer@gmail.com" }
```

`method` is `card` or `bank`. This opens only when the admin has
saved usable Paystack keys and switched that method on — otherwise
the API refuses plainly (`503 gateway_unavailable`); there is no
fallback gateway. The response carries a `redirect` next action; send the browser
to `next_action.url` and the customer enters card or bank details only on
that secure hosted page. Returning to PrimeMarket Pay is not proof of
payment — poll the checkout or wait for the webhook, and fulfil only on
verified `succeeded`. The same applies at intent creation: `method: "card"`
or `"bank_transfer"` with `currency: "GHS"` (customer email required at hosted-checkout start for
hosted checkout). NGN payments cannot complete — no Nigeria gateway.

### Verify a number before prompting

```http
POST /v1/verify-number
```

```json
{ "phone": "0244123456", "network": "MTN", "amount_minor": 5000 }
```

The explicit verify-first step (secret key): checks the number holds
a live MoMo account via Paystack account resolve before you prompt,
and returns the amount the customer will actually pay (requested +
customer fee). `verified: true` with `account_name` and
`can_prompt: true` approves sending the prompt;
`verified: false, reason: "no_account", can_prompt: false` means do
not send it; `502 verification_unavailable` means the check itself
could not run — retry, do not prompt on an unapproved verification.
When Paystack is not configured the answer is
`501 number_verification_unavailable`, plainly — never another
rail's answer. Verification is opt-in and never gates the prompt
endpoint; each call is one account-resolve, so verify once per
number and reuse the result.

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
is `enabled` when the checkout page's own gateway re-query is loaded
(instant credit); `disabled` means that check failed to load and crediting
waits for the worker sweep. `degraded` is `true` exactly when
`checkoutRecheck` is `disabled` — treat it as a failed deploy check. Note:
this is at the API **root**, not under `/v1`.

## Rates

```http
GET /v1/rates
```

Public, no key. Returns the current admin-set platform fee rates: the
customer-fee platform default (the % itself is set per merchant; this is
the default a merchant without a custom rate gets), the withdrawal
commission, and the payout platform fee on automatic withdrawals.
Defaults are 3% / 5% / 2% respectively, but rates are admin-set and may
differ — worked examples in this document are computed at default rates.
Read the live rates here rather than hard-coding a figure.

## Banks

```http
GET /v1/banks?country=GH
GET /v1/banks?country=NG
```

Public, no key. The Ghana list is Paystack's Ghana bank list, fetched
with the admin-set Paystack keys. If Paystack keys are not saved yet,
the answer is a plain `503 gateway_unavailable` — no other list is
served instead, and no list is made up. Response shape:
`{ "data": [{ "code": "230100", "name": "GCB Bank" }] }` — use the
returned codes exactly as given.

For Nigeria: no Nigeria gateway, so `country=NG` answers a plain
`501 not_supported`. Any other `country` answers `400 invalid_country`.

## Webhooks

Register an HTTPS endpoint in the dashboard. You get a signing secret (`whsec_...`), shown once.

```http
POST https://yourshop.com/hooks/primemarketpay
x-primemarketpay-signature: t=1754049600,v1=5f3c9a...
x-primemarketpay-event-type: payment_intent.succeeded
x-primemarketpay-delivery-id: 9f2c1a77-...
```

```json
{
  "id": "evt_01HXYZ",
  "type": "payment_intent.succeeded",
  "sequence": 1,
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
was charged more than that (the customer fee on top — a per-merchant %,
3% platform default; see `GET /v1/rates`), the event also carries `amount_charged` and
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

Ordering is not guaranteed. Dedupe on `event.id` + `event.type` together — the id is deterministic per charge, so id alone can suppress a later different terminal event. Do not order by `sequence`; it is currently always 1.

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

For MoMo, create returns `created` (initiation defers to checkout)
and the intent moves on once the prompt is sent from the checkout
page. Card/bank create can return `requires_action` directly, with
the hosted-checkout `next_action` to branch on.

`unknown` is the one to handle properly. It means we asked a gateway to move money and did not get a clear answer — usually a timeout. The money may or may not have left the customer's wallet.

We never guess and we never re-charge. The intent stays `unknown` while we poll the gateway on a backoff schedule until it resolves, which is normally seconds and occasionally hours.

**Do not treat `unknown` as failure.** Do not ask the customer to pay again. Show them "we're confirming your payment" and wait for the webhook. If you re-charge on `unknown` you will double-debit real people.

---

## Gateways

**Paystack is the only gateway.** Ghana MoMo is a direct Paystack
prompt; card and Ghana bank run on Paystack hosted checkout;
payouts and refunds run through Paystack. A saved gateway selection
naming a removed gateway heals to Paystack automatically — there is
nothing to select and no failover, because there is nothing to fail
over to.

If Paystack is not configured (keys not saved), a method toggle is
off, or the method is turned off for your merchant account, the API
refuses plainly (`503 gateway_unavailable` / `method_disabled`, with
the reason in the message) rather than silently moving to another
rail. You cannot pin a gateway or connect your own gateway account —
Paystack credentials are set by the platform admin, not by merchants.

The gateway never appears in anything the customer sees: the checkout
page and the prompt show your business name, never the gateway's.

---

## Fees

Rates are **admin-set**, with these defaults — worked examples below are
computed at default rates; your admin-set rate may differ, and
`GET /v1/rates` (public, no key) returns the current rates:

- **Customer fee on top of each payment, paid by the customer — set per
  merchant, platform default 3%.** You ask for GH₵100; at the default rate
  the customer is prompted GH₵103 and you are credited the full GH₵100 —
  nothing is deducted at settlement. At a custom 5% for your merchant the
  prompt is GH₵105 and you are still credited GH₵100. The create response
  shows both: `amount` is the grossed total, `merchant_amount` is what you
  asked for, `fee_charged_to_customer` is the fee.
- **Withdrawal commission — default 5%**, taken when you move money into your
  payout account, never at the send. A per-merchant override can also apply.
- **Payout platform fee on automatic withdrawals — default 2%**, charged
  alongside the withdrawal commission (see below).

The customer fee is background: every total you see — dashboard, payments
list, settlements, the admin "Made today" figure — is the amount you asked
for, never the grossed total. At the default rate the customer pays +3%
on top; you are credited the requested amount in full.

There is no reserve withholding.

Worked example at default rates, GH₵1,000 requested: the customer pays
GH₵1,030 → GH₵1,000 credited in full at settlement → GH₵50.00 commission on
the payout move → GH₵950.00 reaches your account.

### How a payment is confirmed

When Paystack reports a payment, PrimeMarket Pay verifies it against
Paystack (signed webhook + verify re-query) and checks the verified
amount, currency and reference against the stored charge before
crediting anything. A figure that does not reconcile exactly is
**never credited** — it is parked for a human to review. Credit
happens exactly once; duplicate webhooks are replay-safe. You do not
need to do any of this yourself — but if you reconcile against our
figures, use the **requested** amount (`merchant_amount`, and
`data.amount` in the webhook), never the grossed total.

That is the manual move. An automatic withdrawal takes the withdrawal
commission **plus** the payout platform fee in one stored total — at default
rates 5% + 2% (GH₵1,000 → GH₵50.00 + GH₵20.00 → GH₵930.00). Both rates are
admin-set; check `GET /v1/rates`. The automatic figure does not appear in
the dashboard's commission-earned hero — that figure is the sum of
manual-move commission only, so the platform fee is never mixed into it.

---

## Integration console (API key)

Scoped to your key's merchant and mode; reads accept either key,
writes need the secret key.

- `GET /v1/account` — `{ merchant_id, mode, merchant_name,
  balances: { payable_minor, payout_minor, currency: "GHS" },
  payout: { available_minor, pending_opens_tomorrow_minor,
  processing_minor, awaiting_authorization_minor, opens_at, rule } }`.
  `balances`/`payout` are `null` only when balances cannot be read;
  the key test still answers `200`.
- `POST /v1/payment_links` `{ title, description?, amount_minor? }`
  creates a link (`201`, same shape as the dashboard); `GET
  /v1/payment_links` lists yours as `{ data: [...] }`. The exact
  path needs your key; `GET /v1/payment_links/{slug}` stays the
  public pay page.
- `GET /v1/webhook_endpoints` — `{ data: [{ id, url, events,
  active, created_at, secret_last_four }] }`; the secret itself is
  only ever shown once, at `POST /v1/webhook_endpoints` creation.
- `GET /v1/webhook_deliveries` — recent 20: `{ data: [{ id,
  event_type, url, attempts, delivered_at, last_status, dead_at,
  created_at }] }`.
- Payout requests: see Withdrawals below.

---

## Withdrawals

Payouts are **next day** and need **admin authorization**. Move money from your
balance into your payout account, then send it from there:

1. `POST /v1/me/payout-account/move` — moves an amount into the payout
   account. The withdrawal commission is taken here (default 5%; rates
   are admin-set and a per-merchant override can apply — `GET /v1/rates`).
2. `POST /v1/me/payout-account/disburse` — creates a disbursement from
   the payout account with `amount_minor`, `account`, `account_name`
   and `network`. `account_name` is optional — the advisory
   Paystack account-name lookup supplies the verified name and
   replaces the typed one when it answers; it never refuses the
   disbursement.

Money collected today (Africa/Accra) is payout-eligible **tomorrow**;
yesterday-and-before money is eligible now. A disbursement request
reserves the amount and waits as `awaiting_authorization` with an
`eligible_at` date — nothing sends until an admin authorizes it on
or after that day, then it goes via Paystack transfer, tracked by
verify/webhook and never blindly resent. `GET /v1/me` reports
`payoutEligibility` (available / pending-opens-tomorrow / processing).
Check status with `GET /v1/me/payouts`.

One withdrawal is at most **GH₵10,000** by default
(`400 amount_too_large`; the cap is admin-set in platform settings).
A successful disburse returns `201` with `{ id, status, currency,
amount_minor, commission_minor: 0, commission_percent: 0,
platform_fee_minor: 0, platform_fee_percent: 0, provider_fee_minor: 0,
provider: "paystack", net_minor, message }` — `net_minor` is what
lands with the recipient, the full entered amount (no pre-set send
fee is deducted; Paystack's own transfer fee, when reported, is
recorded at settlement). No commission is taken at the send; it was
taken at the move.

With your **secret key** you can also request a payout:
`POST /v1/payout_requests` with `{ amount_minor, account,
account_name?, network }` (GHS MoMo) reserves the amount from your
payout account and answers `201 { id, status:
"awaiting_authorization", eligible_at, amount_minor, currency,
message }`; `GET /v1/payout_requests` lists your recent 20
(destination masked). It never sends by itself — next-day
eligibility and admin authorization still gate every transfer,
exactly as in the dashboard. There are no `POST /v1/payouts` or
`POST /v1/disbursements` endpoints; do not build against them.

`POST /v1/me/payouts` is retired and answers `410 withdrawals_replaced`
— use the payout-account endpoints above.

### Admin payout — ready-for-disbursement gate

Admin-only — no API key, admin session (`primemarketpay_admin`
cookie). An admin pays a merchant out through Paystack **only from
ready-for-disbursement money**: the merchant's settled, moved
payout-account balance. Pending or unsettled collections never pay
out.

```http
GET /v1/admin/payouts/readiness?merchant_id=mch_...
POST /v1/admin/payouts/paystack
Content-Type: application/json

{
  "merchant_id": "mch_...",
  "amount_minor": 30000,
  "destination_kind": "mobile_money",
  "account": "0244123456",
  "account_name": "Ama Serwaa",
  "network": "MTN"
}
```

Readiness reports ready vs pending-settlement vs settled-not-moved
amounts and whether the gate is open. The payout refuses plainly —
nothing sent, no row created — when the money is only pending
(`400 funds_not_ready`), when the Paystack balance cannot cover it
(`400 insufficient_paystack_balance`), when Paystack keys are not
saved, or when payouts are switched off (`503 gateway_disabled`).
There is no substitute gateway. Creation reserves the amount as
`awaiting_authorization`; `POST /v1/admin/payouts/:id/authorize`
(next-day eligible + ready money re-checked) sends it once via
Paystack, `POST /v1/admin/payouts/:id/reject` releases it.

### Admin direct withdrawal

Admin-only — no API key. An admin withdraws straight from the
Paystack balance to a MoMo number, on demand, with an admin session.
No merchant is involved.

```http
POST /v1/admin/withdraw
Idempotency-Key: 9f2c1a77-...
Content-Type: application/json

{
  "amount_minor": 500000,
  "account": "0244123456",
  "network": "MTN",
  "account_name": "Ama Serwaa",
  "narration": "owner draw"
}
```

`account_name` is optional (the advisory lookup supplies the verified name); `narration` is
optional. **Charges — none on this path:** no withdrawal commission
and no payout platform fee — the admin is the platform owner taking
their own money. GH₵5,000 → **GH₵5,000.00 sent**.

A successful withdraw returns `201` with `{ id, status, currency,
amount_minor, commission_minor: 0, commission_percent: 0,
provider_fee_minor: 0, provider: "paystack", net_minor, destination:
{ account, name, network }, provider_ref, message }`. One withdrawal
is at most **GH₵10,000** (`400 amount_too_large`); if the Paystack
balance cannot cover it, the request is refused and nothing is
sent. Send `Idempotency-Key`: a retry with the same key returns the
original payout and never pays twice. Finance and owner roles can
withdraw; support and reviewer cannot (`403 forbidden`).

#### Paystack balance

Admin-only — no API key. A live read of the Paystack available
balance, read fresh on every call — never cached, never made up.

```http
GET /v1/admin/balance
```

`200` returns `{ provider: "paystack", currency: "GHS",
available_minor: 1495635 }`. If Paystack cannot be reached the
endpoint answers `503 balance_unavailable`. Finance and owner roles
can read it; support and reviewer cannot (`403 forbidden`).

## Refunds

Public — no API key. A refund is matched to a succeeded charge by its provider
reference and the number it was paid with, so it is capability-authenticated: only
someone who knows both can ask for one.

```http
POST /v1/refunds/request
```

```json
{
  "provider_ref": "order-4471",
  "phone": "0244123456",
  "reason": "Customer requested a refund"
}
```

`201` returns `{ data: { id: "rfd_...", status: "pending" } }`; a second request for
the same payment returns `200` with `already_requested: true`; no matching succeeded
charge returns `404 refund_not_matched`; a bad body returns `400 invalid_input`.
The refund amount is the requested amount — the gross charge amount minus the pinned customer fee. An admin approves it
before any money moves.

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
| `provider_unavailable` | Gateway or MNO down | Try again shortly |
| `validation_rejected` | The gateway rejected the request as invalid | Check the number and amount, then retry |
| `payment_failed` | The gateway failed without a more specific reason | Try again shortly |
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
| `invalid_json` | 400 | Body is not valid JSON. (A null/empty body is fine on `/momo` — it falls back to the stored contact.) |
| `invalid_input` | 400 | Refund request missing provider reference or phone. |
| `invalid_country` | 400 | `GET /v1/banks` needs `country=GH` or `NG`. |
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
| `gateway_error` | 502 | The gateway answered with an error. |
| `verification_unavailable` | 502 | A number check could not run. |
| `gateway_unavailable` / `gateway_disabled` / `method_disabled` | 503 | Paystack is not available for that method (keys not saved, method switched off, or turned off for this merchant — the message names which). There is no fallback gateway. |
| `not_configured` / `not_supported` | 501 | The feature is not available (e.g. `GET /v1/banks?country=NG` — no Nigeria gateway). |
| `number_verification_unavailable` | 501 | Paystack is not configured, so number verification cannot run. |
| `verification_unavailable` | 502 | The number check could not be completed — retry; do not prompt on an unapproved verification. |
| `invalid_body` / `otp_required` / `url_required` / `https_required` / `endpoint_rejected` | 400 | Verify-number body not JSON; validate without an OTP; webhook registration without a URL, with a non-HTTPS URL (a local URL is accepted in test mode only), or rejected — the message says why. |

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
