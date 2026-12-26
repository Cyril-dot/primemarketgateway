# PrimeMarket Pay

Payment infrastructure for modern commerce: mobile money collections,
hosted checkout, payment links, payouts, a merchant dashboard, an admin
console, and a developer API with signed webhooks — built on a real
double-entry ledger where a gateway timeout is never treated as a failure.

- **Brand:** red `#D92D20` + deep green `#052E22` / green `#0A7C42`,
  white/mint surfaces; Sora headings, Inter body, JetBrains Mono for
  code, API keys and money figures.
- **Live collection method:** Ghana mobile money (MTN, Telecel,
  AirtelTigo) by direct prompt, through hosted checkout and payment links.
- **Card + bank:** Ghana card/bank run through Paystack hosted checkout
  when the admin selects Paystack for those methods, saves usable keys,
  and switches them on; otherwise checkout shows the honest not-enabled
  state and the API refuses plainly. NGN methods exist in code; no
  Nigeria gateway is registered on the live deployment.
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
| Card + bank charging | **Not wired** — designed tabs with an honest "not enabled for this merchant yet" state; no fake charge, no fake success |
| Nigeria (NGN bank transfer / USSD / card) | **In code, not live** — adapter exists, no Nigeria gateway registered on the live deployment |
| Test mode | Mock rail driven by the payment `reference` (fail / timeout / pending / reject / insufficient). Loads only when the API boots in test mode; verify production with a real small payment |

## Developer docs

The merchant-facing reference lives in the web app at `/docs`
(introduction + quickstart, authentication, payments, webhooks, errors,
testing scenarios), with source material in `docs/merchant-api.md`.
Amounts are integers in pesewas; fulfil on the signed webhook, never on
the browser redirect; `unknown` is not a failure — never re-charge it.

## Provider layer

Multi-gateway payment orchestration for Ghana. The live rail is Yebeck for Ghana
and Flutterwave (v3/v4) for Nigeria; NALOPAY, expressPay, RushPay, Moolre, BluPay and
MojoPay are adapters that register only when their credentials are configured.

This is the `packages/providers/` slice of the architecture: the adapter contract, nine
adapters (eight real, plus the mock), the registry, and the routing/failover engine.
The ledger, payments core, ingress app and dashboard sit above it and are not in this
drop.

## Setup

```bash
npm install
npx tsc -b                            # typecheck + build all packages
npx tsc -p tests/tsconfig.json
node --test dist-tests/contract.test.js   # 24 tests
```

The workspace uses TypeScript project references, so `tsc -b` builds in dependency order and a change to `contract` forces a rebuild of everything downstream. That is deliberate: the contract package is where a breaking change should be loudest.

## What's here

```
packages/providers/
├── contract/     PaymentProvider interface, canonical types, Money, error taxonomy
├── shared/       HTTP client, redaction, crypto, MSISDN handling
├── yebeck/v1/      Yebeck — direct MoMo prompt (MTN, Telecel, AT), account-name lookup, collections + payouts, doorbell webhooks
├── flutterwave/  Flutterwave v3 (secret key) and v4 (OAuth2) — MoMo, bank transfer, USSD, card, payouts
├── nalo/v1/      NALOPAY — signer, JWT lifecycle, collection + hosted checkout
├── expresspay/v1 expressPay — submit/checkout/query, doorbell callbacks
├── rushpay/v1/   RushPay — direct MoMo prompt
├── moolre/v1/    Moolre — collections + payouts
├── blupay/v1/    BluPay — via proxy chain, collections + payouts
├── mojopay/v1/   MojoPay — collections + payouts
├── mock/v1/      Test-mode mock — the reference decides the outcome
└── registry/     Registry, circuit breaker, routing engine, failover executor
```

## The one thing to read before changing anything

`contract/src/errors.ts` holds `FAILOVER_SAFE`. Three codes are failover-safe:

| Code | Why it's safe |
|---|---|
| `PROVIDER_UNAVAILABLE` | Connection refused or 5xx — the request never reached the rails |
| `AUTH_ERROR` | Our credentials; the gateway rejected before processing (also pages on-call) |
| `VALIDATION_REJECTED` | Pre-authorisation rejection |

Everything else is unsafe, and `AMBIGUOUS` — a timeout — is the one that matters. A timeout means the MNO may already have debited the customer. The chain halts, the charge goes to `unknown`, and the status poller resolves it. It is never re-issued to a second gateway.

There's a test asserting exactly this list. If it goes red, someone has widened the failover surface, and that is how you double-charge people.

## How the gateways differ

|  | Yebeck | Flutterwave v3 | Flutterwave v4 | NALOPAY | expressPay |
|---|---|---|---|---|---|
| Auth | Bearer API key per call | Secret key bearer | OAuth2 client-credentials (~10 min) | Basic → JWT (~15 min) | merchant-id + api-key per call |
| Direct MoMo prompt | Yes, all three networks | Yes | Yes | Yes | **No** — hosted page only |
| Callback auth | None (we add a path secret) | `verif-hash` header | HMAC signature (`flutterwave-signature`) | None (we add a path secret) | None (we add a path secret) |
| Callback carries status | Yes | Yes | Yes | Yes, unsigned | **No** — token only |
| Provider idempotency key | No | Yes | Yes | No | No |
| Payouts | Yes | Yes | Yes | Not contracted | No |

BluPay, MojoPay, Moolre and RushPay also exist. All nine adapters set
`requiresStatusQuery: true`, and payouts run through Yebeck, Flutterwave, Moolre, BluPay or
MojoPay — never Nalo, RushPay or expressPay.

Two consequences worth internalising:

**All of them set `requiresStatusQuery: true`.** On Flutterwave the header proves the sender knows a shared secret but not that the body is untampered. On NALOPAY the body is entirely unsigned. On expressPay there's no status in the callback at all. So in every case the callback is a doorbell, not a statement — the worker re-queries before writing to the ledger.

**expressPay declares `directMomoPrompt: false`,** and the routing engine's `requiresDirectPrompt` filter excludes it from MoMo charges where the customer has already been told to expect a prompt. Falling back from Nalo-momo to expressPay isn't a transparent retry; it's a different customer experience. Better to fail the charge than to strand someone on a page they didn't ask for.

## Routing order

Today there is one active gateway at a time, not a ranked list. The live path resolves
it with `resolveGatewayKey` (`packages/db/src/platform-settings.ts`): a per-merchant
pin if one is ever set (none is today), then the `active_gateway` toggle from
`platform_settings` if that adapter is registered, then the default — BluPay. The
admin flips the toggle from the admin console; Yebeck becomes the default when it
is active and registered.

The registry's `priority → cost → weight` engine (`packages/providers/registry/`) still
exists, but nothing in the live path calls it — it is not wired into the API or the
worker. The registration priorities in `buildProviders` are only the order adapters
are built and summarised: Nalo 1, Flutterwave 2, expressPay 3, Moolre 4, BluPay /
MojoPay / RushPay / Yebeck 0, mock 99. Do not read them as a routing order.

The circuit breaker in the registry is scoped **per provider per network**. "MTN is down
on Nalo" is a routine event here and should divert only MTN traffic; opening the whole
provider would needlessly move Telecel and AirtelTigo charges that were succeeding.

## Still open

Things this code depends on that aren't settled:

- **NALOPAY `msisdn-format` and amount format.** §4 of the API doc flags both as ambiguous — their samples show `0597990630` and `233597990630`. `signer.ts` exports `signatureVariants()` which renders every candidate hash, so when NALO says a signature is invalid you can ask them which one they validated rather than flipping config and redeploying four times.
- **Callback source IPs.** All adapters' allowlists are empty (= disabled). Ask each gateway for theirs.
- **NALOPAY disbursement.** Not contracted, so `initiatePayout` returns a rejection. Payouts run through Yebeck, Flutterwave, Moolre, BluPay or MojoPay — Nalo, RushPay and expressPay have no payout path.
- **expressPay result code 3.** Mapped to `processing`, not `failed` — "no transaction data available" usually means the customer hasn't finished on the hosted page. Confirm with expressPay that this reading is right; if it can also mean "expired", the poller needs a distinct timeout path.
- **Fixture corpus.** `__fixtures__/` directories are empty. Every real response you see in test mode should land in one — that's what makes the contract suite meaningful rather than decorative.

## And the thing that isn't a code problem

The merchant-wallet model — balances sitting with PrimeMarket Pay until a merchant withdraws — is custody of other people's money. That's PSP-Enhanced / e-money territory under Act 987, not Technical Service Provider, and BoG expects customer float in a segregated trust account at a partner bank. §0.2 and §17.1 of the architecture doc cover it.

Nothing in this package layer forces that decision, which is intentional: whether Nalo stays merchant-of-record or PrimeMarket Pay holds float is a settlement-engine question, and the adapters look the same either way. But it does need answering before the settlement engine gets built, and the honest sequencing is legal conversation first.

---

## One repository, two halves

```
primemarketpay/
├── packages/          the backend: ledger, payments, gateways, workers
├── apps/web/          the frontend: Next.js marketing site and dashboard
├── tests/             561 tests over the backend
└── docs/              merchant-facing API documentation
```

They are one npm workspace, which is not just tidiness. `apps/web` imports
`@primemarketpay/providers-contract` and uses **the same `toDecimalString` the ledger
uses**. That function formats the amount that gets hashed into a NALOPAY
signature and written to the ledger; the dashboard renders through it too.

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
npm test               # 561 backend tests, no database needed
npm run verify         # ledger invariants against real Neon
npm run verify:payments
npm run verify:redis
npm run e2e            # full loop: HTTP -> queue -> worker -> ledger
```
