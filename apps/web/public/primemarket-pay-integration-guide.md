# PrimeMarket Pay — Integration Guide

The whole contract, in order. Follow these steps exactly and the payment works — including the SMS OTP on a customer's first payment, which is the step most integrations miss.

**Try it live first:** the live preview runs this exact flow in your browser: paste your merchant key, test the connection, pay GH₵5 to your own number, enter the SMS code if asked, approve the PIN prompt, watch confirmation. If the preview works, your integration will too — it calls the same endpoints in the same order.

https://primemarketgateway-murex.vercel.app/preview

Online version of this guide:

https://primemarketgateway-murex.vercel.app/docs/integration

## Contents

1. Base URL, keys, auth
2. Step 1 — Test your key
3. Step 2 — Create the payment intent
4. Step 3 — Send the direct MoMo prompt
5. Step 4 — First-time payment OTP (do not skip)
6. Step 5 — Confirm: webhook first, polling fallback
7. Card and bank (hosted)
8. Full sample — Node
9. Payment links, refunds, rates
10. Payouts — next day, admin authorized
11. Integration console (API key)
12. Errors and limits
13. Go-live checklist

## Base URL, keys, auth

| Thing | Value |
| --- | --- |
| Live API base | `https://primemarketgateway.onrender.com/v1` |
| Hosted checkout | `https://primemarketgateway-murex.vercel.app/checkout/{id}?cs={client_secret}` |
| Secret key | `sk_live_…` / `sk_test_…` — server-side only, creates payments |
| Publishable key | `pk_live_…` / `pk_test_…` — read-only |
| Auth header | `Authorization: Bearer sk_live_…` |
| Client secret | `cs_…` per intent, browser-safe, authorizes checkout calls for that one payment |

Keys come from Dashboard → Developers once your merchant application is approved. The live API boots in live mode — there is no mock behaviour on the live URL, and a test key against it is refused by mode. There are no `/v1/transactions`, `/v1/collections`, `/v1/collect`, `/v1/momo` or `/v1/pay` endpoints; collections are `/v1/payment_intents` and nothing else.

## Step 1 — Test your key

`GET /v1/account` — secret or publishable key.

```json
{ "merchant_id": "mch_...", "mode": "live", "merchant_name": "Your Shop",
  "balances": { "payable_minor": 20000, "payout_minor": 50000, "currency": "GHS" },
  "payout": { "available_minor": 28000, "pending_opens_tomorrow_minor": 30000,
    "processing_minor": 0, "awaiting_authorization_minor": 0,
    "opens_at": "2026-12-27T00:00:00.000Z",
    "rule": "Payouts are next day and need admin authorization." } }
```

`balances`/`payout` are `null` only if balances cannot be read — the key test itself still answers `200`.

Do this first in every integration and in your health checks. A `401` here means the key is wrong, revoked, or the wrong mode — fix that before debugging payments.

## Step 2 — Create the payment intent

`POST /v1/payment_intents` — secret key + `Idempotency-Key` header.

| Field | Required | Notes |
| --- | --- | --- |
| `amount` | yes | Integer pesewas. GH₵100.00 is 10000. Decimals rejected. Max GH₵5,000 requested per deposit. |
| `currency` | no | `GHS` only. Defaults to GHS if omitted. |
| `reference` | yes | Your order id, unique in your account. Credit wallets keyed on this. |
| `method` | yes | `mobile_money` (direct prompt), `card` or `bank_transfer` (hosted, when admin-enabled). |
| `network` | MoMo | `MTN`, `TELECEL` or `AIRTELTIGO`. |
| `customer.phone` | MoMo | 0244123456 and 233244123456 both work. |
| `customer.email` | hosted start | Optional at create; required when starting hosted card/bank from checkout. |
| `description` | no | Shown where the network supports it. |
| `return_url` | no | Browser return after hosted checkout. Never proof of payment. |
| `metadata` | no | String values, round-tripped to your webhook. |

Response `201 Created`:

```json
{
  "id": "pi_...",
  "object": "payment_intent",
  "status": "created",
  "amount": 10300,
  "merchant_amount": 10000,
  "fee_charged_to_customer": 300,
  "currency": "GHS",
  "reference": "order-4471",
  "next_action": null,
  "client_secret": "cs_...",
  "checkout_url": "https://primemarketgateway-murex.vercel.app/checkout/pi_...?cs=cs_...",
  "created_at": "2026-12-26T12:00:00Z"
}
```

### Fee maths — read this before crediting anyone

At the platform default (check `GET /v1/rates`): you request GH₵100.00, the customer is prompted **GH₵103.00** (3% customer fee on top), and your balance is credited the full **GH₵100.00** — nothing is deducted at settlement. The customer-fee % is set per merchant: at a custom 5% the prompt is GH₵105.00 and you are still credited GH₵100.00. `amount` is always the customer total; `merchant_amount` is your requested figure. Credit your customer's wallet the amount they intended to deposit — keyed on `reference`, exactly once.

A MoMo intent is only `created` — no prompt has been sent and `next_action` is null. Replaying the same `Idempotency-Key` with the same body returns the same intent (header `idempotent-replay: true`); the same key with a different body is a `409`. Generate one key per order and reuse it on retries.

## Step 3 — Send the direct MoMo prompt

Two ways, same contract. Either send the customer to `checkout_url` (our page handles consent, OTP and polling), or drive your own UI with the client-secret calls below. The prompt is sent only after the customer confirms amount and number — never on intent creation.

`POST /v1/checkout/{id}/momo?cs={client_secret}` — client secret.

```json
{ "phone": "0244123456", "network": "MTN" }
```

`201` with `next_action.type` telling you what happens next. `409 already_submitted` means a PIN prompt is already out — poll, never send a second prompt (a live OTP step answers `200` with its stored state). `410 checkout_expired` means create a fresh intent. `503 gateway_unavailable` means the method is off/unconfigured and `503 method_disabled` means it is off for this merchant — nothing was substituted, show the message. Note the prompt call itself can answer `status: requires_action` with `await_prompt`; polling then reads the stored `processing`.

| next_action.type | What your UI does |
| --- | --- |
| `await_prompt` | Show "approve the prompt on your phone with your MoMo PIN", poll for confirmation. |
| `submit_otp` | **First-time OTP (Step 4).** Show an SMS code box now — the PIN prompt does not exist yet. |
| `redirect` | Hosted card/bank: send the browser to `next_action.url`. |
| `none` | Nothing to collect. Poll / wait for the webhook. |

## Step 4 — First-time payment OTP (do not skip)

> **First payment on a number = SMS code first.** The first time a phone number pays through Paystack, Paystack sends an **SMS OTP code** instead of the PIN prompt. If your UI has no code box, the customer receives a code, no prompt ever lands, and the payment dies. This is the number one integration failure — build the box before you go live, even if your own test number no longer triggers it.

1. **Prompt call answers submit_otp.** `POST /v1/checkout/{id}/momo` returns `next_action: { type: "submit_otp", hint, input }`. The SMS is already on its way. `input` is normally `otp`; Paystack can also ask for `phone` or `birthday` — label the box from `hint`.
2. **Collect the code — never the MoMo PIN.** Label it plainly: "Enter the SMS code we just sent. It is not your MoMo PIN — after this code, approve the PIN prompt."
3. **Validate it.** `POST /v1/checkout/{id}/validate?cs={client_secret}` with `{ "otp": "123456" }` (or the secret-key form `POST /v1/payment_intents/{id}/validate` from your server). A wrong code answers `402 otp_invalid` with Paystack's message verbatim — show it, keep the box open, let them retry.
4. **PIN prompt lands.** Accepted code → `status: processing`, `next_action.type: await_prompt`. Now the customer approves with their MoMo PIN on the handset. If the answer is `submit_otp` again, Paystack sent a fresh code — show the box again. Then confirm (Step 5).

## Step 5 — Confirm: webhook first, polling fallback

Register an HTTPS webhook (Dashboard → Developers, or `POST /v1/webhook_endpoints` with `{ url, events }` — returns the `whsec_…` signing secret once). Events: `payment_intent.succeeded` and `payment_intent.failed`, signed in the `x-primemarketpay-signature: t=…,v1=…` header (HMAC-SHA256 over `t.rawBody`). Verify on the raw bytes, reject timestamps older than 5 minutes, compare in constant time, return 200 fast, and dedupe on `event.id` + `event.type` — delivery is at-least-once and duplicates are normal. `event.data.amount` is your `merchant_amount`, never the grossed total.

Polling fallback: `GET /v1/checkout/{id}?cs={client_secret}` — client secret. Poll no faster than every 5 seconds while the customer waits; the read re-queries Paystack while the charge is open, so it is provider truth, not a cached guess. `GET /v1/payment_intents/{id}` with your key is the server-side equivalent.

| Status | Meaning | Do |
| --- | --- | --- |
| `created` | Intent exists, prompt not sent yet. | Send prompt / open checkout. |
| `requires_action` | Waiting on the customer — usually the SMS OTP. | Show the code box (Step 4). |
| `processing` | Prompt out, PIN approval pending. Paystack may internally say "abandoned" while waiting — that is still pending here, never a failure inside the action window. | Keep polling. Never re-charge. |
| `succeeded` | Money moved, ledger written. | Credit once, keyed on reference. |
| `failed` | Terminal refusal/decline. | Show the provider message; fresh intent to retry. |
| `unknown` | Outcome not yet known. | Keep checking / wait for webhook. Never re-charge. |

> **The browser returning is not proof of payment.** Anyone can hit your `return_url`. Fulfil on the verified webhook or a polled `succeeded` — nothing else.

## Card and bank (hosted)

`POST /v1/checkout/{id}/paystack?cs={client_secret}` — client secret.

```json
{ "method": "card", "email": "ama@gmail.com" }
```

`method` is `card` or `bank`; email is required. The answer carries a `redirect` next action to Paystack's hosted page — card and bank details never touch your site. A repeat call while that page is live returns the same redirect instead of a second transaction. Confirm exactly as Step 5. Methods are admin-enabled separately; a method that is off refuses plainly with `503 gateway_unavailable`. Ghana bank list: `GET /v1/banks?country=GH` (public).

## Full sample — Node

`deposit.mjs`:

```js
// PrimeMarket Pay — direct MoMo deposit, end to end (Node 18+).
// Server-side only: the secret key never reaches the browser.
const API = "https://primemarketgateway.onrender.com";
const KEY = process.env.PRIMEMARKETPAY_SECRET_KEY; // sk_live_... or sk_test_...

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
  return body;
}

// 1. Test the key before you build anything on it.
const account = await api("/v1/account", {
  headers: { authorization: `Bearer ${KEY}` },
});
console.log("key ok", account.merchant_id, account.mode);

// 2. Create the intent. Amount is pesewas: GH₵100.00 = 10000.
//    Idempotency-Key is required — replaying it never double-charges.
const reference = "order-" + Date.now();
const intent = await api("/v1/payment_intents", {
  method: "POST",
  headers: {
    authorization: `Bearer ${KEY}`,
    "idempotency-key": reference,
  },
  body: JSON.stringify({
    amount: 10000,
    currency: "GHS",
    reference,
    method: "mobile_money",
    network: "MTN", // MTN | TELECEL | AIRTELTIGO
    customer: { phone: "0244123456", email: "ama@gmail.com" },
    description: "Order payment",
  }),
});
// intent.amount          = 10300  (customer total, fee on top)
// intent.merchant_amount = 10000  (what you asked for)
// intent.client_secret   = "cs_..." (browser-safe, one intent)

// 3. Customer confirms amount + number on YOUR page, then you
//    send the direct prompt. No hosted page, no redirect.
const prompt = await api(
  `/v1/checkout/${intent.id}/momo?cs=${intent.client_secret}`,
  {
    method: "POST",
    body: JSON.stringify({ phone: "0244123456", network: "MTN" }),
  },
);

// 4. FIRST-TIME OTP: on a number's first payment Paystack texts
//    an SMS code instead of showing the PIN prompt. Your UI MUST
//    collect that code and validate it — only then does the PIN
//    prompt land. Never ask for the MoMo PIN itself.
if (prompt.next_action?.type === "submit_otp") {
  const code = await askCustomerForSmsCode(); // your OTP box
  const validated = await api(
    `/v1/checkout/${intent.id}/validate?cs=${intent.client_secret}`,
    { method: "POST", body: JSON.stringify({ otp: code }) },
  );
  // validated.next_action.type is now "await_prompt" (PIN prompt
  // is out) or "submit_otp" again if Paystack sent a fresh code.
}

// 5. Confirm. Webhook is the real signal (see handler below);
//    polling is the fallback while the customer waits.
for (let i = 0; i < 60; i++) {
  const check = await api(
    `/v1/checkout/${intent.id}?cs=${intent.client_secret}`,
  );
  if (check.status === "succeeded") {
    // Credit the wallet ONCE, keyed on reference.
    await creditWalletOnce(reference, intent.merchant_amount);
    break;
  }
  if (check.status === "failed") throw new Error("Payment failed");
  await new Promise((r) => setTimeout(r, 5000)); // created /
  // requires_action / processing = still waiting, keep polling
}
```

Webhook handler:

```js
// Webhook handler — Express with the RAW body captured first.
import crypto from "node:crypto";
import express from "express";

const app = express();
app.post(
  "/hooks/primemarketpay",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const header = req.headers["x-primemarketpay-signature"] ?? "";
    const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
    const age = Math.abs(Math.floor(Date.now() / 1000) - Number(parts.t));
    const expected = crypto
      .createHmac("sha256", process.env.PRIMEMARKETPAY_WEBHOOK_SECRET)
      .update(`${parts.t}.${req.body}`) // raw bytes, never re-stringified JSON
      .digest("hex");
    const valid =
      age <= 300 &&
      parts.v1 &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
    if (!valid) return res.sendStatus(401);

    const event = JSON.parse(req.body.toString());
    res.sendStatus(200); // acknowledge fast, then do the work

    // At-least-once delivery: the same event WILL arrive twice.
    if (await seenEvent(event.id + ":" + event.type)) return;
    await markEventSeen(event.id + ":" + event.type);

    if (event.type === "payment_intent.succeeded") {
      // event.data.amount is merchant_amount (your requested
      // figure), never the grossed customer total.
      await creditWalletOnce(event.data.reference, event.data.amount);
    }
  },
);
```

## Payment links, refunds, rates

Payment links are created in the dashboard or with your secret key (`POST /v1/payment_links`, list with `GET /v1/payment_links`) and shared as a URL; customers pay through the same checkout (OTP included) with no integration. Refunds: `POST /v1/refunds/request` with `{ provider_ref, phone, reason }` (public, matched to a succeeded charge; admin approves before money moves), status at `GET /v1/refunds/status/{id}`. Current fee rates: `GET /v1/rates` (public) — never hardcode percentages.

## Payouts — next day, admin authorized

Money collected today opens **tomorrow** (Africa/Accra), and an admin authorizes every payout before any transfer sends. Moving into the payout account is immediate; a request may be created ahead with a future `eligible_at`, but authorizing early answers `409 not_yet_eligible`. Dashboard session flow: `POST /v1/me/payout-account/move` (withdrawal commission taken here, default 5%), then `POST /v1/me/payout-account/disburse` creates the request as `awaiting_authorization` with an `eligible_at` date — nothing moves until an admin authorizes it on/after that date. Track with `GET /v1/me/payouts`; `GET /v1/me` returns `payoutEligibility` (available / opens tomorrow / processing). With your secret key you can also request and track payouts — see the console section below. There is no payout webhook.

## Integration console (API key)

Everything below is scoped to your key's merchant and mode. Reads accept either key; writes need the secret key.

| Call | What it does |
| --- | --- |
| `GET /v1/account` | Merchant, mode, GHS balances, payout buckets (available / opens tomorrow / processing / awaiting authorization) |
| `POST /v1/payment_links` | Create a link: `{ title, description?, amount_minor? }` (`amount_minor` null = customer enters amount). `GET /v1/payment_links` lists yours. The public pay page stays `GET /v1/payment_links/{slug}` — no key |
| `POST /v1/webhook_endpoints` | Register `{ url, events? }`; the `whsec_...` secret is shown once. `GET /v1/webhook_endpoints` lists yours (`active`, `secret_last_four` — never the secret) |
| `GET /v1/webhook_deliveries` | Your recent 20 deliveries: event type, URL, attempts, delivered/dead, last status |
| `POST /v1/payout_requests` | Request a payout from your payout account: `{ amount_minor, account, account_name?, network }` (`MTN`/`TELECEL`/`AIRTELTIGO`, GHS). Answers `201 { id, status: "awaiting_authorization", eligible_at, amount_minor, currency, message }` |
| `GET /v1/payout_requests` | Your recent 20 requests, destination masked |

A payout request only reserves the money and waits: it sends nothing. Money collected today is eligible tomorrow (`eligible_at` says when), and an admin must authorize before any transfer sends — there is no API path around that. Refusals are plain: `400 insufficient_payout_balance` (move more into the payout account first, or wait for open requests), `400 amount_too_large`, `403 not_active`.

## Errors and limits

Errors are `{ "error": { "code", "message" } }` — branch on `code`, show `message` to the customer verbatim (provider refusals are passed through, never rewritten). The codes you will actually meet: `401` bad/revoked key, `402 otp_invalid`, `409 already_submitted` (prompt already out — poll), `410 checkout_expired`, `429 rate_limited`, `503 gateway_unavailable` (method off/unconfigured — nothing substituted). Poll at 5-second intervals; public payment-link routes allow 120 reads and 12 pay starts per minute per IP.

## Go-live checklist

1. **Key test passes** — `GET /v1/account` returns your merchant and `live`.
2. **Preview payment succeeds** — GH₵5 through the live preview to your own number, receipt confirmed.
3. **OTP box built and tested** — first payment on a fresh number: SMS code box appears, wrong code shows the provider message, right code lands the PIN prompt.
4. **Webhook verified + deduped** — signature checked on raw body, duplicate event credits once, handler returns 200 fast.
5. **Fees read, not hardcoded** — wallet credit keyed on `reference` and `merchant_amount`; rates from `GET /v1/rates`.
6. **Failure paths honest** — declined/insufficient shows provider message; processing never re-charges; expired checkout creates a fresh intent.

## Links

Live preview:

https://primemarketgateway-murex.vercel.app/preview

Integration guide online:

https://primemarketgateway-murex.vercel.app/docs/integration

All documentation:

https://primemarketgateway-murex.vercel.app/docs

API base:

https://primemarketgateway.onrender.com/v1

Postman collection:

https://primemarketgateway-murex.vercel.app/docs/primemarketpay-postman-collection.json

API reference (Markdown):

https://primemarketgateway-murex.vercel.app/docs/primemarketpay-api-reference.md
