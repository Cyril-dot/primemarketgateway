# PrimeMarket Pay — setup and gateway guide

Everything needed to run this locally, connect a real payment gateway, and test
it end to end.

---

## 1. What this is

A payment gateway aggregator for Ghana. Merchants integrate once; we run one active
gateway at a time (Yebeck for Ghana, Flutterwave for Nigeria), keep a double-entry
ledger, and send merchants signed webhooks.

```
primemarketpay/
├── packages/          backend: ledger, payments, gateways, workers
│   ├── providers/     one adapter per gateway, behind a common interface
│   ├── ledger/        double-entry rules, append-only
│   ├── db/            Neon client, repositories, migrations
│   ├── identity/      API keys, idempotency, merchant auth
│   ├── queue/         Upstash Redis, reliable queue
│   ├── ingress/       receives gateway callbacks
│   ├── worker/        drains the queue, polls, sends webhooks
│   └── api/           merchant API, dashboard API, admin API
├── apps/web/          Next.js: marketing, dashboard, admin, docs
└── tests/             49 test files, no database needed
```

---

## 2. Running it

```bash
npm install
cp .env.example .env        # then fill in DATABASE_URL and Upstash
npm run migrate
npm run dev
```

`npm run dev` compiles once, then starts four processes.

The single build matters. An earlier version had each process run `tsc -b`
itself, four at a time, all writing to the same `dist` directories and the same
`.tsbuildinfo` files. One would record "up to date" while another was still
emitting, and a package would end up with a partial `dist` — the symptom being
`ERR_MODULE_NOT_FOUND` for a file that obviously should exist. If you ever see
that, `npm run dev:clean` forces a full rebuild.

| | Port | What |
|---|---|---|
| api | 3000 | Merchant API, dashboard API, admin API |
| ingress | 3001 | Gateway callbacks |
| worker | — | Queue, status poller, webhook sender |
| web | 3002 | Everything you look at |

Open **http://localhost:3002**.

> **Open it on `localhost`, not your LAN IP.** The face-scan step needs a
> camera, and browsers only allow `getUserMedia` on `https://` or
> `http://localhost`. On `http://192.168.x.x` the camera API simply does not
> exist, and the failure looks nothing like a permissions problem.

### First run

```bash
npm run seed:admin -- you@example.com "Your Name"
```

Prints a generated password once. Sign in at `/admin/login`.

Then register a merchant at `/register` — registration and the application are one flow —
and approve it from `/admin/applications`.

---

## 3. The two-stage account model

Signing up creates a **user**, not a merchant. A user can create test keys immediately
(Dashboard → Developers) and can read the docs and use test mode. Taking real money
requires a separate **application**, which a human reviews.

```
register  ->  user + application draft   instant
submit    ->  under review               we aim to respond within 7 days
approve   ->  merchant + live keys       admin action
```

This is why a fresh account shows "Become a merchant" rather than an empty
dashboard: there genuinely is no merchant yet.

**The 7-day window is stored on the row at submission**, not computed on read.
If the policy changes later, nobody who already applied silently receives a
different promise than the one they were shown.

---

## 4. Connecting a payment gateway

### 4.1 The general shape

Every gateway needs four things:

1. **An account** — business registration, TIN, directors' IDs. Days to weeks.
2. **Credentials** — in `.env`. Test credentials first, live after verification.
3. **A callback URL** — registered with them, pointing at your ingress.
4. **A reachable host** — they cannot call `localhost`.

For (4) locally:

```bash
ngrok http 3001
```

then in `.env`:

```
CALLBACK_BASE_URL=https://your-id.ngrok-free.app
```

Restart the ingress. It prints the callback path for each configured provider on
startup (`/provider/{provider}/callback/{token}`) — combine it with your public base
URL and give the gateway that full URL, not one you construct by hand.

### 4.2 NALOPAY

One of the dormant adapters — it only registers when the `NALO_*` variables below are
set. Yebeck is the live Ghana rail; Nalo is not primary, and PrimeMarket Pay sends no SMS
anymore.

```
NALO_BASE_URL=https://api.nalosolutions.com
NALO_USERNAME=
NALO_PASSWORD=
NALO_MERCHANT_ID=
NALO_KEY=
```

**Ask them this in your first email**, before writing any code:

> Does `trans_hash` cover the MSISDN as `0244123456` or `233244123456`?

Their documentation shows both. Getting it wrong means every request fails
signature validation with an unhelpful error, and you will lose a day to it.
There is a helper for exactly this — it generates all four candidate hashes so
you can send them the list and ask which matches:

```
signatureVariants() in packages/providers/nalo
```

### 4.3 Flutterwave (Nigeria)

v3 is the default — a secret key starting `FLWSECK-` — unless `FLUTTERWAVE_API_VERSION`
is set to `v4`.

```
FLUTTERWAVE_SECRET_KEY=FLWSECK-...
FLUTTERWAVE_SECRET_HASH=      # dashboard "secret hash", compared against the verif-hash header
```

**v4 is OAuth2 client credentials, not the v3 secret key.** Set
`FLUTTERWAVE_API_VERSION=v4` and supply the client credentials instead:

```
FLUTTERWAVE_BASE_URL=https://api.flutterwave.cloud
FLUTTERWAVE_CLIENT_ID=
FLUTTERWAVE_CLIENT_SECRET=
```

If a tutorial tells you to send `FLWSECK-...` as a bearer token, it is describing v3 and
will not work on v4.

In their dashboard: Settings, then Webhooks, set the URL and secret hash, and
**turn off customer emails**. Otherwise your customer receives your receipt and
Flutterwave's for the same payment.

### 4.4 expressPay

```
EXPRESSPAY_BASE_URL=https://expresspaygh.com/api
EXPRESSPAY_MERCHANT_ID=
EXPRESSPAY_API_KEY=
```

Ghanaian, and handles gh-link cards that Paystack and Flutterwave do not. Their
callbacks are a doorbell only: the body carries almost nothing, so the worker
always re-queries. The adapter already behaves that way.

### 4.5 Moolre

Ghanaian, bundles USSD and disbursements. The adapter supports payouts as well as
collections.

```
MOOLRE_API_USER=
MOOLRE_API_PUBKEY=      # public key — collections only
MOOLRE_API_KEY=         # private key — payouts, and status/validate
MOOLRE_ACCOUNT_NUMBER=
MOOLRE_CALLBACK_TOKEN=
```

**Two different keys, not interchangeable.** Collections authenticate with
`X-API-PUBKEY`; payouts require `X-API-KEY` (the private key) instead — the
public key will not work there. Fill in only the public key and you'll be
able to take payments but automated withdrawal will never actually send
anything, because it has no way to dispatch a payout.

**The callback URL is registered on your Moolre ACCOUNT, not per
transaction** — unlike every other gateway here. There's no `callback_url`
field on their payment/transfer requests at all. Set it once, via Moolre's
account-update API or dashboard:

```
{CALLBACK_BASE_URL}/provider/moolre/callback/{MOOLRE_CALLBACK_TOKEN}
```

The adapter (`packages/providers/moolre/v1/index.ts`) is built from Moolre's
official API Postman collection — real endpoint paths and field names, not a
guess — but hasn't yet exchanged a request with a live account. Its header
comment lists the one or two specific things left to confirm with a real
call before trusting it in live mode.

### 4.6 Yebeck

Direct MoMo collections for Ghana (MTN, Telecel Cash, AirtelTigo —
all three by direct prompt, no hosted checkout, no card) **and
automatic payouts** — the first Ghana rail with a payout endpoint.

Base: `https://api.yebeck.com/api/v1`, auth Bearer API key on every
call. No public docs site was found at integration time; the
endpoints below were verified live 2026-11-26 (GH₵1 MTN collection
successful, ref MVN-261126-CF3D0D56).

Collections: `POST /collections` {amount (number, GHS), network
(`mtn` | `telecel` | `at`), customer_msisdn (233-form),
customer_name?, narration?} → 201 `pending` → `successful` /
`failed`. Status: `GET /collections/{reference}` and the unified
`GET /status/{reference}`. Disbursements: `POST /disbursements`
{amount (max 10,000), channel (`mobile_money` | `bank_transfer`),
recipient_name, recipient_msisdn + network, OR recipient_bank_code +
recipient_account_number, narration?} → `MVN-…` reference + fee.
`GET /disbursements/{reference}`. `GET /banks` is public (Ghana
banks). `POST /account-name` returns the registered name for a
number + network (422 when there is no account). `GET
/account-balance` {available, pending, ledger, GHS}. Yebeck returns
customer_name `"Customer"` and narration `null` even when both are
sent — never rely on the echo.

**Credentials are set by an admin in the admin console, not in `.env`:**
GET/PUT `/v1/admin/settings/yebeck` (masked on read — last four only).
The API key is encrypted at rest with the Vault; an empty secret field
on PUT keeps the stored one. Env vars (`YEBECK_API_KEY` /
`YEBECK_CALLBACK_TOKEN`) still work as a fallback, and are what the
standalone worker and ingress read. Test the stored credentials from
the console: POST `/v1/admin/settings/yebeck/test` runs GET
`/account-balance` and returns plain pass/fail. After saving keys, POST
`/v1/admin/settings/yebeck/reload` registers the adapter without a
deploy or restart. Flip the rail live with PATCH `/v1/admin/settings`
`{ "active_gateway": "yebeck" }` (migrations 033–034 widen the toggle
and move the live gateway row to `yebeck`). The section also carries
the payout limits (`max_disbursement_minor`, `max_withdrawal_minor`,
default GH₵10,000 each).

**Webhook URL** (register it in Yebeck Settings as the callback URL):

```text
{CALLBACK_BASE_URL}/provider/yebeck/callback/{YEBECK_CALLBACK_TOKEN}
```

The token is generated server-side on first save and shown in full on
the settings GET. **Ingress only accepts it when the same token is set
as `YEBECK_CALLBACK_TOKEN` in the ingress environment** — set it
there and restart ingress, or Yebeck's callbacks 404. The settings
GET reports `ingress_token_matches_env` so the console can warn when
they differ. Yebeck documents **no signature scheme**: the ingress
verifies only a well-formed event (`{event, data}`), events
`collection.successful` / `disbursement.successful`. Callbacks are
doorbells: the worker re-queries (`GET /status/{reference}`) before
settling, and never flips a terminal charge on a callback alone. Never
trust return-URL params as proof of payment.

**Live only.** Yebeck is live-only: no test mode, no test keys. The
admin section reports environment `live` always.

**Fee:** PrimeMarket Pay's model is unchanged (3% customer on top, 1%
deducted at settlement, 5% commission on withdrawals only). Yebeck's
own fee is whatever Yebeck reports in its API response at settlement
— never hard-coded, never displayed as a percentage claim. The 3% is
BACKGROUND (owner order, 2026-11-27): it is never added to any amount
shown or credited on the admin/merchant side — dashboard totals, the
payments list, the admin "Made today" hero and the credit itself all
use the TOTAL AMOUNT MADE (the requested amount). GH₵100 requested →
customer pays GH₵103 → merchant credited GH₵100 → GH₵99 lands after
the 1%. The customer pays on PrimeMarket Pay's own checkout page: POST
`/v1/checkout/:id/yebeck` verifies the number and returns the
registered account name; POST `/v1/checkout/:id/momo` sends the
prompt. There is no hosted checkout on this rail.

**Deferred initiation:** when Yebeck is the active gateway, creating
an intent does NOT call Yebeck — the intent + charge are born
`created` with no `next_action` and no attempt row, and the checkout
page drives creation via POST `/v1/checkout/:id/yebeck` (verify) then
POST `/v1/checkout/:id/momo` (prompt), which writes the attempt +
`next_action` and moves the charge to `requires_action`. A
merchant-API 201 for a Yebeck-active merchant therefore carries
`checkout_url` but no `next_action`. Every other gateway still
initiates at creation, exactly as before.

**Direct MoMo (in-page prompt, no redirect) — live, all three networks.**
The live flow, from the checkout page. Direct MoMo push is the default (owner
order, 2026-11-27): the intent already knows the payer's number, so the page
auto-verifies it on load and lands straight on the consent screen.

1. Create the payment as above. The 201 returns `created` with no `next_action` —
   the gateway has not been called yet.
2. The customer opens the checkout page; the page calls POST
   `/v1/checkout/:id/yebeck` with an empty body, which verifies the number the
   intent was created with and returns the registered account name (201), or
   201 with `account_name: null` when the lookup finds no account, answers
   without a name, or cannot run — the lookup never blocks a payment. An intent
   created without a customer phone falls back to the manual form instead. The
   call also accepts `{ phone, network }` in the body.
3. The consent screen shows the account name, the amount and the total;
   the customer agrees, then the page calls POST
   `/v1/checkout/:id/momo` (empty body, or with the phone and network). The server sends
   the prompt — the customer approves it with their MoMo PIN. 201
   `{"status":"processing"}` means the prompt was sent.
4. Confirm the outcome the same way as any other flow: webhook
   doorbell, then re-query. Never create a replacement payment while
   one is `processing`. A payment approved on the handset credits the merchant in
   about 5–7 seconds with the page open, within 15–20 seconds with it closed:
   `GET /v1/checkout/:id` re-queries the gateway itself while the charge is open
   (throttled to once per 10 seconds per charge).

**Consent, before you submit.** Show the customer the account name,
the amount and the total, and get their agreement, **before** sending
the prompt — never silently prompt on their behalf.

**Direct-submit errors:**
- `409` already submitted → **verify the payment instead, never
  retry** — the prompt may already be on the customer's phone.
- `410` expired → the customer needs a fresh payment link from the
  merchant (the intent itself is expired; do not re-initiate it).
- `400` → wrong phone format; try the `0...` form and confirm the network key.
  There is no `422` on this step any more — a missing name returns 201 with
  `account_name: null` and the flow continues.
- `401`/`403` → missing session — load `checkout_url` first.
- `503` → Yebeck is not configured, or is not the active gateway.
- `500` → carries a `request_id` in the response; quote it to match
  the same id on the api log line.

**Automatic payouts.** Yebeck disburses, so withdrawals are automatic
while it is the active gateway. No approval lock (owner order,
2026-11-27 — the ≥ GH₵1,000 approval tier is REMOVED): a payout-account
send is created `approved` and sent instantly at any amount, no admin
involved. Payouts parked as `pending` by the old lock are re-driven by
the worker sweep. The dispatcher sends via Yebeck: the
account name is looked up first (ADVISORY-ONLY — a lookup that finds no
account, answers without a name, or cannot run never refuses the payout;
the verified name replaces the typed one when it comes back), then the disbursement is sent, and the status poll / webhook
doorbell marks it paid on Yebeck success. The provider-reported fee is
stamped on the payout row only once the payout is confirmed paid, for
settlement reporting — never pre-deducted. The merchant sees "Pending",
then "Sent". Withdrawal commission is **5% by default**
(`DEFAULT_WITHDRAWAL_COMMISSION_BPS = 500`), taken at the MOVE into
the payout account — a GH₵100 move lands GH₵95.00. When a
payouts-capable gateway (BluPay/MojoPay) is active, sends stay
automatic (`approved` + instant dispatch) exactly as before. The old
manual path (admin pays outside PrimeMarket Pay, then marks paid) is removed.

**Auto-sweep (migration 035, owner order, 2026-11-27).** The Yebeck
float is platform money and the gateway is not trusted to hold it: on
every successful collection settlement the worker checks `GET
/account-balance`, and when the available balance reaches the threshold
(default GH₵5,000, `platform_settings.sweep_threshold_minor`,
changeable in Admin → Settings → Auto-sweep) it disburses the FULL
available balance to an admin-set wallet — no commission, no customer
fee. Each admin sets their own wallet (MoMo number + network, or bank
account) in the panel; the sweep rotates across the configured wallets
in the order they were set, first sweep to the first wallet, next to
the next. Yebeck caps one disbursement at GH₵10,000, so a bigger
balance sweeps in chunks, one `sweep_logs` row per chunk. A `sending`
row younger than 10 minutes blocks a second settlement event from
double-sweeping the same crossing; a failed disbursement is logged
failed with Yebeck's reason and not retried — the next settlement
re-evaluates. Endpoints: GET/PUT `/v1/admin/settings/sweep`, POST /
DELETE `/v1/admin/settings/sweep/wallet`, GET `/v1/admin/sweep-logs`
(per-day + grand totals). Admin console: **Sweep log** under Money in
the admin nav.

### 4.7 A note on branding

SMS confirmations were removed entirely on 2026-11-23 (no SMS is sent
by PrimeMarket Pay anymore). Confirmation now comes via webhook only.
But three things can still leak the underlying provider, in increasing
order of difficulty:

- **Their emails.** Turn them off in each dashboard.
- **Their hosted checkout page.** Use inline or direct APIs and host your own.
- **The name on the customer's MoMo statement.** That is whoever is registered
  as merchant of record with MTN. No amount of rebranding changes it, and changing it
  means being the merchant of record yourself, which means holding the money,
  which means a Bank of Ghana licence.

---

## 5. Testing without a real gateway

The mock provider is always registered in test mode, and the **reference decides
the outcome**.

| Reference contains | Result |
|---|---|
| anything else | succeeds |
| `fail` | resolves to `failed` |
| `timeout` | resolves to `unknown` and stays there |
| `pending` | stays `processing` |
| `reject` | refused at creation with a 402 |
| `insufficient` | resolves to `failed` with `insufficient_funds` |

### A full loop

```bash
npm run seed            # a test merchant, prints a secret key once
```

Then create an intent and simulate the customer approving it. Both calls are in
`/docs/testing` in copy-pasteable form for curl and PowerShell.

### The test that matters most

Run the same two calls with `fail-` in the reference. The callback still claims
`COMPLETED`, and the merchant is still **not** credited — because the callback
is treated as a doorbell and the gateway's own answer wins.

That is why someone who guesses your callback URL cannot move money. Run it once
so you have seen it happen.

### Watching an escalation without waiting a day

```sql
UPDATE charges
SET created_at = now() - interval '25 hours', next_poll_at = now()
WHERE status = 'unknown';
```

The next sweep logs `AMBIGUOUS CHARGE ESCALATED` and opens a row in
`review_items`.

---

## 6. Verification commands

```bash
npm test                  # 561 tests, no database needed
npm run migrate           # apply pending migrations
npm run verify            # ledger invariants against real Neon
npm run verify:payments   # payments schema and state machine
npm run verify:redis      # queue lifecycle against real Upstash
npm run e2e               # full loop through every component
npm run receiver -- whsec_xxx   # sample webhook receiver
```

`npm run verify` asserts deltas rather than absolute balances, so it stays green
however many payments you have taken.

---

## 7. Identity verification

The face scan is Smile ID: liveness plus a match against the Ghana Card, checked
against the ID authority database.

```
SMILE_PARTNER_ID=
SMILE_API_KEY=
SMILE_ENV=production
```

**Without these, scans queue for a human reviewer rather than passing.** That is
deliberate. A verification step that always succeeds is worse than none at all,
because it looks like a control and is not one.

Two things worth knowing about the design:

**No biometric data is stored.** Frames go from the browser through our server to
Smile ID and are never written to disk. Biometrics are *sensitive* personal data
under the Data Protection Act, 2012, and the safest amount to hold is none. What
lands in `identity_verifications` is the job reference and the answer.

**A vendor rather than our own model.** Generic face matching has documented
accuracy problems on darker skin. For an entirely Ghanaian user base that is not
an edge case, it is the population.

---

## 8. Security decisions worth knowing about

**Admins are a separate table and a separate cookie** from merchants. The usual
shortcut — one users table with a `role` column — means a single forgotten
`WHERE` clause promotes a merchant to administrator.

**Payouts send straight through at any amount.** The ≥ GH₵1,000
approval lock (and the dual-approval step above GH₵5,000) was removed
by the owner on 2026-11-27 — no payout waits on an admin any more.
The old `payout_approvals` rows stay as history; the approve/reject
endpoint is gone.

**Suspension does not touch the ledger.** It stops new activity and revokes open
sessions immediately, but money already owed stays owed. Suspension is not
confiscation.

**Every rejection and suspension requires a written reason.** The API refuses
without one, so a merchant asking in nine months why they were cut off gets an
answer.

**Terms acceptance is an event with a version**, not a boolean. A flag cannot
tell you which revision someone agreed to, and that is the question that
actually gets asked.

**Approval refuses on incomplete applications.** No owners, no identity check,
no settlement account or no accepted terms, and the API declines rather than
letting a reviewer click through.

---

## 9. Still to build

| | Why it matters |
|---|---|
| Reconciliation | Daily three-way: ledger against gateway statement against float. |
| Settlement engine | Money reaches `merchant_payable` and stays there. |
| Name enquiry | MoMo numbers are verified by the Yebeck account-name lookup; bank settlement accounts are still stored unverified. |

And the one that is not engineering: **the custody decision.** `platform` mode
means merchant balances sit with you until withdrawal, which is holding other
people's money and requires a Bank of Ghana licence. `byo` mode, where merchants
connect their own gateway accounts and funds settle directly to them, avoids it
entirely. That decision gates whether you can legally go live, and no amount of
code moves it.
