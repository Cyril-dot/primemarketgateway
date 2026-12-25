# PrimeMarket Pay — deploy (ONE backend service)

Backend = **one service, one port, one hosting bill**: webhook ingress +
API + worker jobs in a single process (`packages/service`). Web stays on
Vercel. Database migrations run automatically on boot — no manual SQL.
Gateway keys are set in **Admin Settings**, never in env.

## Env block — paste once on the backend service

Plain key lines. Fill the values; delete lines for gateways you don't use.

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
- `CHECKOUT_BASE_URL` / `CORS_ORIGINS` — the web origin. Change when
  the real domain lands.
- Optional: `PUBLIC_BASE_URL` (only if the service sits behind a
  custom domain; Railway/Render domains are detected automatically),
  `WORKER_ENABLED=false` or per-job `WORKER_CALLBACKS`,
  `WORKER_STATUS_POLLER`, `WORKER_WEBHOOK_SENDER`,
  `WORKER_PAYOUT_DISPATCHER`, `WORKER_RECONCILIATION`,
  `WORKER_AUTO_WITHDRAWAL`, `WORKER_SWEEP_RETRY` (set `false` to
  disable one job), `RATE_LIMIT_PER_MINUTE`,
  `AUTH_RATE_LIMIT_PER_MINUTE`.

**Run ONE instance.** Worker claims are atomic and payout dispatch is
lease-guarded, but job sweeps assume a single scheduler — do not scale
replicas without a leader lock.

## Railway

1. New Project → Deploy from GitHub repo → `Cyril-dot/primemarketgateway`.
   `railway.json` + `Dockerfile` are picked up automatically (one service).
2. Service → Variables → paste the env block above, fill values.
3. Settings → Networking → Generate Domain. Copy the domain.
4. Deploy. Check `https://<domain>/health` answers `{"status":"ok",…}`
   and `/health/ready` shows `db:"ok"`.

## Render

1. New → Blueprint (or Web Service) → connect
   `Cyril-dot/primemarketgateway`. `render.yaml` defines the one
   Docker web service with health check `/health`.
2. Environment → paste the env block above, fill values.
3. Deploy, copy the `*.onrender.com` domain, check `/health` +
   `/health/ready` as above. (Free instances sleep — a sleeping
   service delays webhook settlement; use a paid always-on instance
   for real money.)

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
