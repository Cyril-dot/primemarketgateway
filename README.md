# PrimeMarket Pay

Payment infrastructure for modern commerce: mobile money collections,
hosted checkout, payment links, payouts, a merchant dashboard, an admin
console, and a developer API with signed webhooks — built on a real
double-entry ledger where a gateway timeout is never treated as a failure.

- **Brand:** red `#D92D20` + deep green `#052E22` / green `#0A7C42`,
  white/mint surfaces; Sora headings, Inter body, JetBrains Mono for
  code, API keys and money figures.
- **Gateway: Paystack only.** Ghana mobile money (MTN, Telecel,
  AirtelTigo) by direct Paystack prompt to the customer's phone,
  through checkout and payment links. Card and Ghana bank run on
  Paystack hosted checkout (pinned to the card / bank_transfer
  channel; raw details never touch our pages). Until the admin
  saves usable Paystack keys and switches a method on, checkout
  shows the honest not-enabled state and the API refuses plainly
  (`503 gateway_unavailable`) — there is no fallback gateway.
  No Nigeria gateway: NGN payments cannot complete.
- **Fees:** admin-set rates with defaults — customer fee on top
  (default 3%), collection fee at settlement (default 1%), withdrawal
  commission (default 5%), payout platform fee on automatic withdrawals
  (default 2%). Current rates: `GET /v1/rates` (public).
- **Live:** web https://primemarketgateway-murex.vercel.app ·
  backend https://primemarketgateway.onrender.com (API under `/v1`).
  See `PRIMEMARKET_TODO.md` for build status, env and deploy steps.

> Provenance: this codebase was cloned from the CediLink repository and
> fully rebranded to PrimeMarket Pay; package scope is
> `@primemarketpay/*`.

## Repository layout

```
primemarketpay/
├── apps/web/     Next.js 16 frontend: marketing, dashboard, admin,
│                 checkout, payment links, developer docs (/docs)
├── packages/     Backend: API, ingress, worker, ledger, identity,
│                 queue, db, and the provider adapters
├── tests/        Backend test suite
└── docs/         Merchant-facing API documentation source
```

## Setup

```bash
npm install
cp .env.example .env        # fill in DATABASE_URL etc. — see .env.example
npm run build:all           # backend packages, then the web app
npm run migrate             # database migrations (against your Neon/Postgres)
npm run dev                 # api + ingress + worker + web, all at once
```

Or run the pieces separately:

| Command | Port | What it is |
|---|---|---|
| `npm run api` | 3000 | Merchant API (`/v1/*`, plus public `GET /version`) |
| `npm run ingress` | 3001 | Gateway callbacks |
| `npm run worker` | — | Queue drain, status poller, webhook sender |
| `npm run dev:web` | 3002 | Next.js frontend |

Ingress owns 3001, so the web app runs on 3002. That is already set in
`dev:web`; nothing to configure. The web app proxies `/api/v1/*` to
`PRIMEMARKETPAY_API_URL`, so the browser talks to a single origin.

## Verify

```bash
npx tsc -b                  # typecheck + build all backend packages
cd apps/web && npx tsc --noEmit
npm test                    # backend tests, no database needed
npm run verify              # ledger invariants against real Neon
npm run e2e                 # full loop: HTTP -> queue -> worker -> ledger
```

## Demo vs wired

| Surface | State |
|---|---|
| Auth, merchant dashboard data, MoMo checkout, payment links, payouts, admin console, API keys, webhooks | **Wired** to the existing API/session — needs backend + env running |
| Homepage dashboard preview, `/checkout/demo` | **Demo**, labelled as such |
| Dashboard sample data when the backend is unreachable | **Demo fallback**, labelled — never presented as real |
| Card + bank charging | **Wired** — Paystack hosted checkout when keys are saved and the method is on; honest not-enabled state otherwise, no fake charge |
| Nigeria (NGN bank transfer / USSD / card) | **Not live** — no Nigeria gateway; NGN payments refuse plainly |
| Test mode | Mock rail driven by the payment `reference` (fail / timeout / pending / reject / insufficient). Loads only when the API boots in test mode; verify production with a real small payment |

## Developer docs

The merchant-facing reference lives in the web app at `/docs`
(introduction + quickstart, authentication, payments, webhooks, errors,
testing scenarios), with source material in `docs/merchant-api.md`.
Amounts are integers in pesewas; fulfil on the signed webhook, never on
the browser redirect; `unknown` is not a failure — never re-charge it.

## Provider layer — Paystack only

One gateway: **Paystack** (`packages/providers/paystack/`), behind the
adapter contract in `packages/providers/contract/`, plus the test-mode
mock. Every other gateway was removed on 26 Dec 2026.

- **MoMo:** direct charge — the authorisation prompt goes straight to
  the customer's phone (MTN, Telecel, AirtelTigo; OTP step only if
  Paystack asks). Intent creation defers initiation; the checkout
  page sends the prompt after the customer confirms. No hosted page,
  no redirect.
- **Card / bank:** Paystack hosted checkout, channel pinned to
  `card` / `bank_transfer`. Returning from the hosted page is not
  proof of payment.
- **Truth:** signed webhook (legacy secret-key HMAC and the newer
  `whsec_` form both verified on the raw body) plus a verify
  re-query. A payment credits the merchant **exactly once**;
  duplicate webhooks are replay-safe. A timeout is `unknown`, never
  a failure, and is never re-charged.
- **Payouts:** Paystack transfers to Ghana MoMo/bank, deterministic
  reference so a retry cannot double-pay, tracked by verify/webhook.
  Admin payouts open only on **ready-for-disbursement** money —
  pending/unsettled collections never pay out.
- **Refunds:** approved refunds for Paystack payments go back through
  Paystack against the original transaction; duplicates/ambiguity
  are never blindly resent.
- **Keys:** Admin Settings → Paystack (masked, encrypted at rest,
  blank keeps current), real Test connection, webhook URL copy panel.
  Env vars are a fallback only (see `.env.example`).

### Routing and the saved-selection heal

There is nothing to route between: new traffic rides Paystack.
A saved gateway selection naming a removed gateway **heals to
Paystack** automatically on read/boot — no manual SQL, no stranded
traffic. Healing applies to the saved selection only: an in-flight
charge/payout recorded under a removed provider is never silently
rerouted; it surfaces for a human instead. Per-merchant MoMo/card/
bank flags and the Paystack method toggles still gate each method
plainly — off means off, never substituted.

### Fees

Admin-set (Admin Settings → Fees & commissions), defaults:
collection **1%**, withdrawal commission **5%**, customer fee **3%**,
payout platform fee **2%**. New transactions only; settled money
keeps its stamped fees. Public read: `GET /v1/rates`.

### Still open

- Paystack go-live proof: test keys + webhook registration, one small
  real payment per method, one small ready-money payout (see
  `PRIMEMARKET_TODO.md`).
- Transfer-approval OTP setting in the Paystack dashboard.
- The custody/licensing decision: merchant balances sitting with
  PrimeMarket Pay until withdrawal is PSP-Enhanced / e-money
  territory under Act 987, not Technical Service Provider, and BoG
  expects customer float in a segregated trust account at a partner
  bank. No amount of code moves that decision.

---

## One repository, two halves

```
primemarketpay/
├── packages/          the backend: ledger, payments, gateways, workers
├── apps/web/          the frontend: Next.js marketing site and dashboard
├── tests/             backend test suite
└── docs/              merchant-facing API documentation
```

They are one npm workspace, which is not just tidiness. `apps/web` imports
`@primemarketpay/providers-contract` and uses **the same `toDecimalString` the ledger
uses** for amounts written to the ledger; the dashboard renders through it too.

If the two ever diverged, a merchant could read GHS 250.00 on screen while the
ledger held 249.99, and nobody would notice until reconciliation. Sharing the
function makes that class of bug impossible rather than merely unlikely.

The status pill is keyed on `CanonicalStatus` from the same package, so adding a
state to the backend machine becomes a TypeScript error in the dashboard rather
than an unstyled pill discovered in production.

### Build order

The web app consumes the *compiled* contract package, so the backend builds
first. `npm run build:all` does both in order.

```bash
npm install
npm run build:all
```

### Running everything

```bash
npm run migrate        # once, against Neon
npm run dev            # api + ingress + worker + web, all at once
```

Or in separate windows if you want the logs apart:

| Command | Port | What it is |
|---|---|---|
| `npm run api` | 3000 | Merchant API |
| `npm run ingress` | 3001 | Gateway callbacks |
| `npm run worker` | - | Queue drain, poller, webhook sender |
| `npm run dev:web` | 3002 | Next.js frontend |

Ingress owns 3001, so the web app runs on 3002. That is already set in
`dev:web`; nothing to configure.

### Verifying

```bash
npm test               # backend tests, no database needed
npm run verify         # ledger invariants against real Neon
npm run verify:payments
npm run verify:redis
npm run e2e            # full loop: HTTP -> queue -> worker -> ledger
```
