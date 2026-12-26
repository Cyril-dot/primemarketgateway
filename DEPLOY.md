# PrimeMarket Pay — deploy (ONE backend service)

Backend = **one service, one port, one hosting bill**: webhook ingress +
API + worker jobs in a single process (`packages/service`). Web stays on
Vercel. Database migrations run automatically on boot — no manual SQL.

**Paystack is the only gateway.** Ghana MoMo is a direct Paystack prompt
to the customer's phone; card and Ghana bank run on Paystack hosted
checkout. Paystack keys are set in **Admin Settings → Paystack**, never
in env. A saved gateway selection naming a removed gateway heals to
Paystack automatically on boot/read — no manual SQL.

Live: web https://primemarketgateway-murex.vercel.app ·
backend https://primemarketgateway.onrender.com

## Env block — paste once on the backend service

Plain key lines. Fill the values.
**Never leave a line with an empty value** (`CHECKOUT_BASE_URL=` breaks
checkout URLs and CORS) — fill it or delete the whole line.

```
NODE_ENV=production
PRIMEMARKETPAY_MODE=live
DATABASE_URL=
UPSTASH_REDIS_REST_URL=
UPSTASH_REDIS_REST_TOKEN=
CREDENTIAL_VAULT_KEY=
ADMIN_SEED_EMAIL=
ADMIN_SEED_PASSWORD=
PAYSTACK_CALLBACK_TOKEN=
CHECKOUT_BASE_URL=https://primemarketgateway-murex.vercel.app
CORS_ORIGINS=https://primemarketgateway-murex.vercel.app
```

Notes:

- `DATABASE_URL` — Neon pooled string. The only hard requirement; the
  service exits naming it if missing.
- `UPSTASH_REDIS_*` — from the Upstash console (REST API section).
  Without it, webhook callbacks cannot queue (providers retry) but
  status polling still settles payments.
- `CREDENTIAL_VAULT_KEY` — 32-byte base64:
  `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
- `ADMIN_SEED_*` — creates the first owner admin on boot, only if no
  admin exists. Ignored after that.
- `PAYSTACK_CALLBACK_TOKEN` — a secret **you** generate (any long random
  string). The exact webhook URL containing the token is shown in
  Admin Settings → Paystack — copy it from there into the Paystack
  dashboard (Settings → API Keys & Webhooks). If you save keys in
  Admin Settings first, the service adopts the stored token
  automatically (refreshes every minute) — the displayed URL just
  works either way. The webhook is signature-verified and credits
  exactly once; duplicates are replay-safe.
- `CHECKOUT_BASE_URL` / `CORS_ORIGINS` — the web origin. Change when
  the real domain lands.
- Optional: `STATS_TOKEN` (enables token-gated `GET /stats` with an
  `x-stats-token` header; unset = route does not exist),
  `PUBLIC_BASE_URL` (only if the service sits behind a
  custom domain; Railway/Render domains are detected automatically),
  `WORKER_ENABLED=false` or per-job `WORKER_CALLBACKS`,
  `WORKER_STATUS_POLLER`, `WORKER_WEBHOOK_SENDER`,
  `WORKER_PAYOUT_DISPATCHER`, `WORKER_RECONCILIATION`,
  `WORKER_AUTO_WITHDRAWAL` (set `false` to
  disable one job), `RATE_LIMIT_PER_MINUTE`,
  `AUTH_RATE_LIMIT_PER_MINUTE`.

**Run ONE instance** (`numReplicas: 1` / `numInstances: 1` are set in
the hosting files). Worker claims are atomic and payout dispatch is
lease-guarded, but job sweeps assume a single scheduler — do not scale
replicas without a leader lock. Note the worker toggles stop the
sweeps; in-request paths (checkout re-check) still run. Payouts
are next-day + admin-authorized: creation never dispatches — to stop payouts entirely use the
admin payouts pause, not `WORKER_ENABLED=false`.

## Railway

1. New Project → Deploy from GitHub repo → `Cyril-dot/primemarketgateway`.
   `railway.json` + `Dockerfile` are picked up automatically (one service).
   The first deploy starts immediately and will fail until variables
   exist — that is expected, not a broken build.
2. Service → Variables → paste the env block above, fill values.
3. Settings → Networking → Generate Domain. If it asks for a target
   port, use the `PORT` value Railway injected (see Variables / the
   listening log line), not 3000. Copy the domain.
4. Redeploy. The deploy health-checks `/health/ready` — it only goes
   green when DB + migrations + worker are actually up. Check
   `https://<domain>/health` and `/health/ready` (`db:"ok"`,
   `worker:"on"`, `migration:"ok"`).

## Render

1. New → Blueprint (or Web Service) → connect
   `Cyril-dot/primemarketgateway`. `render.yaml` defines the one
   Docker web service with health check `/health`.
2. Blueprint creation prompts for the env values (`sync: false`
   keys in render.yaml); paste the rest of the block in Environment.
3. Deploy, copy the `*.onrender.com` domain, check `/health` +
   `/health/ready` as above. `plan: starter` in render.yaml is a
   **paid** always-on instance (free sleeps and delays webhook
   settlement) — expect a card/billing prompt.

## Then wire the web (Vercel)

On the Vercel project set both to the backend domain, then redeploy:

```
PRIMEMARKETPAY_API_URL=https://<backend-domain>
NEXT_PUBLIC_PRIMEMARKETPAY_API_URL=https://<backend-domain>
```

## Then Paystack

Admin → Settings → Paystack: paste the test secret/public keys, Save,
Test connection, copy the webhook URL into the Paystack dashboard
(Settings → API Keys & Webhooks), switch MoMo/card/bank/payouts on,
and set the commission rates (Admin → Settings → Fees & commissions;
defaults: collection 1%, withdrawal 5%, customer fee 3%, payout
platform fee 2% — admin-set, new transactions only). Run one small
real test per method (MoMo prompt, card hosted, bank hosted) + one
small payout from ready-for-disbursement money before live keys.
Payouts open only on ready money — pending/unsettled collections
never pay out. Until keys are saved and a method is switched on,
checkout refuses plainly (`503 gateway_unavailable`) — there is no
fallback gateway.

## Local

```
npm run service     # combined ingress+API+worker on PORT (default 3000)
npm run dev         # old split dev stack (api+ingress+worker+web) — still works
```
