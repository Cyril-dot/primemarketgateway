# PrimeMarket Pay — setup and gateway guide

Everything needed to run this locally, connect a real payment gateway, and test
it end to end.

---

## 1. What this is

A payment platform for Ghana. Merchants integrate once; collections and
payouts run on **Paystack only** — Ghana MoMo by direct prompt to the
customer's phone, card and Ghana bank on Paystack hosted checkout. We
keep a double-entry ledger and send merchants signed webhooks.

Live: web https://primemarketgateway-murex.vercel.app ·
backend https://primemarketgateway.onrender.com

```
primemarketpay/
├── packages/          backend: ledger, payments, gateways, workers
│   ├── providers/     Paystack adapter (+ test mock), behind a common interface
│   ├── ledger/        double-entry rules, append-only
│   ├── db/            Neon client, repositories, migrations
│   ├── identity/      API keys, idempotency, merchant auth
│   ├── queue/         Upstash Redis, reliable queue
│   ├── ingress/       receives gateway callbacks
│   ├── worker/        drains the queue, polls, sends webhooks
│   └── api/           merchant API, dashboard API, admin API
├── apps/web/          Next.js: marketing, dashboard, admin, docs
└── tests/             backend test suite, no database needed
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

Open the web app on port 3002 of your local machine.

> **Use the local hostname, not your LAN IP.** The face-scan step needs a
> camera, and browsers only allow `getUserMedia` on secure origins
> (https, or the local hostname). On a LAN IP the camera API simply does
> not exist, and the failure looks nothing like a permissions problem.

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

## 4. Connecting Paystack (the only gateway)

Paystack is the only gateway. There is no gateway selection to make:
a saved selection naming a removed gateway heals to Paystack
automatically. Until keys are saved and a method is switched on,
that method refuses plainly (`503 gateway_unavailable`) — checkout
shows the honest not-enabled state and nothing is substituted.

### 4.1 Keys and webhook

1. In the Paystack dashboard (Settings → API Keys & Webhooks), copy
   the **test** secret and public keys first.
2. Admin → Settings → Paystack: paste the keys, Save (masked,
   encrypted at rest; blank fields keep the saved values), then
   **Test connection** — a real Paystack balance call, refusal
   message shown verbatim.
3. Copy the webhook URL shown in Admin Settings into the Paystack
   dashboard. It carries the `PAYSTACK_CALLBACK_TOKEN` path secret;
   if keys were saved first, the service adopts the stored token
   automatically. The optional `whsec_` webhook signing secret can
   be saved alongside the keys; the legacy secret-key signature is
   verified either way, on the raw body.
4. Switch MoMo / card / bank / payouts on in the same panel, set
   commission rates (Admin → Settings → Fees & commissions;
   defaults collection 1%, withdrawal 5%, customer fee 3%, payout
   platform fee 2% — admin-set, new transactions only), and run one
   small real test per method + one small ready-money payout before
   live keys.

Env vars (`PAYSTACK_SECRET_KEY` etc. in `.env.example`) are a
fallback only — Admin Settings is the preferred home for keys.

For local webhook testing, Paystack cannot call a local address:
tunnel your ingress port and register the tunnel's https URL with
the same callback-token path shown in Admin Settings.

### 4.2 How each method runs

- **MoMo (MTN, Telecel, AirtelTigo): direct prompt.** Intent
  creation defers initiation — the charge is born `created` with
  no prompt. The checkout page shows the consent screen (merchant
  name, amount, total); one Confirm tap calls
  `POST /v1/checkout/:id/momo` and the Paystack prompt goes
  straight to the customer's phone. OTP step only if Paystack
  asks (`POST /v1/checkout/:id/validate`). No hosted page, no
  redirect. An advisory account-name lookup (Paystack account
  resolve, `POST /v1/checkout/:id/momo-verify`) binds the number
  and shows the registered name on the consent screen; it fails
  open and never gates the prompt. A second submit while a
  prompt is live answers `409 already_submitted` — poll, never a
  second prompt. Expired answers `410 checkout_expired`.
- **Card / Ghana bank: hosted checkout.**
  `POST /v1/checkout/:id/paystack` with `method: card` or `bank`
  returns a redirect to Paystack's secure page, channel pinned so
  the customer sees exactly the method they picked. Raw card/bank
  details never touch PrimeMarket Pay. Returning is not proof of
  payment — fulfil only on verified `succeeded`.
- **Confirmation:** signed webhook is the doorbell; the worker
  re-queries Paystack verify before crediting. Credit happens
  **exactly once** on the verified amount/currency/reference;
  duplicate webhooks are replay-safe. A timeout is `unknown`,
  never a failure, and is never re-charged.
- **Payouts:** Paystack transfers to Ghana MoMo/bank with a
  deterministic reference (a retry cannot double-pay), tracked by
  verify/webhook. The destination name is optional — the advisory
  Paystack account-name lookup supplies the verified name and
  never refuses a send. Admin payouts open only on
  **ready-for-disbursement** money: pending/unsettled collections
  never pay out, and insufficient Paystack balance or payouts
  switched off refuse plainly. Note the transfer-approval OTP
  setting in the Paystack dashboard: with it on, transfers wait
  for the business OTP.
- **Refunds:** approved refunds go back through Paystack against
  the original transaction; duplicates/ambiguity are never
  blindly resent.

### 4.3 Fees

Admin-set, defaults: customer fee **3%** on top (GH₵100 requested →
customer prompted GH₵103), collection fee **1%** deducted at
settlement (→ GH₵99 credited), withdrawal commission **5%** taken
at the move into the payout account, payout platform fee **2%** on
automatic withdrawals. Per-merchant method flags (MoMo/card/bank)
and a per-merchant commission override can also apply. Current
rates: `GET /v1/rates`.

### 4.4 A note on branding

No SMS is sent; confirmation comes via webhook only. The gateway
never appears in anything the customer sees: checkout and the
prompt show the merchant's business name. Two things can still
leak the underlying provider: Paystack's own emails (turn them off
in the dashboard) and the name on the customer's MoMo statement
(whoever is registered as merchant of record — changing that means
a Bank of Ghana licence).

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
npm test                  # backend tests, no database needed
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

**Payouts send straight through at any amount** once the money is
ready for disbursement — no approval lock, no admin wait. Pending
or unsettled collections never pay out.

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
| Name enquiry | Advisory only, via Paystack account resolve (checkout consent name, verify-number, payout destination name). It fails open and never gates a prompt or a payout; bank settlement accounts are stored unverified. |

And the one that is not engineering: **the custody decision.** `platform` mode
means merchant balances sit with you until withdrawal, which is holding other
people's money and requires a Bank of Ghana licence. `byo` mode, where merchants
connect their own gateway accounts and funds settle directly to them, avoids it
entirely. That decision gates whether you can legally go live, and no amount of
code moves it.
