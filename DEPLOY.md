# PrimeMarket Pay — deploy (ONE backend service)

Backend = **one service, one port, one hosting bill**: webhook ingress +
API + worker jobs in a single process (`packages/service`). Web stays on
Vercel. Database migrations run automatically on boot — no manual SQL.
Gateway keys are set in **Admin Settings**, never in env.

## Env block — paste once on the backend service

Plain key lines. Fill the values; delete lines for gateways you don't use.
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
YEBECK_CALLBACK_TOKEN=
BLUPAY_CALLBACK_TOKEN=
MOJOPAY_CALLBACK_TOKEN=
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
- `*_CALLBACK_TOKEN` — secrets **you** generate (any long random
  string), one per gateway you use. The exact webhook URL containing
  the token is shown in Admin Settings — copy it from there into the
  gateway dashboard (Paystack: Settings → API Keys & Webhooks).
  Paystack/Yebeck: if you save keys in Admin Settings first, the
  service adopts the stored token automatically (refreshes every
  minute) — the displayed URL just works either way.
- BluPay/MojoPay are env-keyed gateways (not Admin Settings): their
  callback tokens above only matter with `BLUPAY_CHAIN_SEAL` /
  `MOJOPAY_CLIENT_ID` + `MOJOPAY_CLIENT_SECRET` also set. BluPay
  portal funding/verification additionally needs `BLUPAY_PORTAL_EMAIL`,
  `BLUPAY_PORTAL_PASSWORD`, `BLUPAY_PORTAL_MERCHANT_CODE`,
  `BLUPAY_FUNDING_MSISDN` (env-only since the 25 Dec audit; rotate
  the old hardcoded portal password — it was in git history).
- `CHECKOUT_BASE_URL` / `CORS_ORIGINS` — the web origin. Change when
  the real domain lands.
- Optional: `STATS_TOKEN` (enables token-gated `GET /stats` with an
  `x-stats-token` header; unset = route does not exist),
  `PUBLIC_BASE_URL` (only if the service sits behind a
  custom domain; Railway/Render domains are detected automatically),
  `WORKER_ENABLED=false` or per-job `WORKER_CALLBACKS`,
  `WORKER_STATUS_POLLER`, `WORKER_WEBHOOK_SENDER`,
  `WORKER_PAYOUT_DISPATCHER`, `WORKER_RECONCILIATION`,
  `WORKER_AUTO_WITHDRAWAL`, `WORKER_SWEEP_RETRY` (set `false` to
  disable one job), `RATE_LIMIT_PER_MINUTE`,
  `AUTH_RATE_LIMIT_PER_MINUTE`.

**Run ONE instance** (`numReplicas: 1` / `numInstances: 1` are set in
the hosting files). Worker claims are atomic and payout dispatch is
lease-guarded, but job sweeps assume a single scheduler — do not scale
replicas without a leader lock. Note the worker toggles stop the
sweeps; instant in-request paths (payout dispatch on creation,
checkout re-check) still run — to stop payouts entirely use the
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

## Then gateways

Admin → Settings: paste gateway keys (Paystack test keys first), Test
connection, copy each webhook URL into that gateway's dashboard,
select the gateway per method in routing, run one small real test per
method + one small ready-money payout before live keys.

## Local

```
npm run service     # combined ingress+API+worker on PORT (default 3000)
npm run dev         # old split dev stack (api+ingress+worker+web) — still works
```
