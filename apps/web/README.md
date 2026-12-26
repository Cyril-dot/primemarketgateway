# PrimeMarket Pay web

Next.js 16 (App Router) frontend for the PrimeMarket Pay payments
platform: marketing site, merchant dashboard, admin console, hosted
checkout, payment links, and the developer documentation at `/docs`.
Talks to the PrimeMarket Pay backend over `/api/v1/*`.

**Brand:** red `#D92D20` + deep green `#052E22` / green `#0A7C42`,
white/mint surfaces, Sora headings + Inter body + JetBrains Mono for
code, API keys and money figures. SVG line icons (Phosphor), zero
emoji. Live: https://primemarketgateway-murex.vercel.app (backend https://primemarketgateway.onrender.com).

## Run it

From the repository root (the web app is an npm workspace):

```bash
npm install
npm run dev:web             # http://localhost:3002
```

Ingress owns port 3001 and the API port 3000, so the web app runs on
3002. `next.config.mjs` proxies `/api/v1/*` to
`PRIMEMARKETPAY_API_URL`, so the browser talks to a single origin and
no CORS configuration is needed on either side. Set
`PRIMEMARKETPAY_API_URL` (and `NEXT_PUBLIC_PRIMEMARKETPAY_API_URL`
where used) to the deployed API; locally it defaults to localhost —
never point a local build at a production API by accident.

Typecheck / build:

```bash
cd apps/web
npx tsc --noEmit
npm run build               # from repo root: npm run build:web
```

## What is here

| Route | State |
|---|---|
| `/` | Marketing homepage: hero with labelled DEMO dashboard preview, MoMo/card/bank method cards, features, pricing (admin-set rates, defaults 1% collection / 5% withdrawal), developers, FAQ |
| `/login`, `/register`, `/reset`, `/apply` | Auth + merchant application, wired to the API/session |
| `/dashboard` | Merchant dashboard: overview/balance, payments, payment links, settlements/payouts, customers, developers (API keys + webhooks), account/settings/KYC |
| `/admin` | Owner/admin console, separate from merchant: merchants, applications, payouts, refunds, stuck queue, settings |
| `/checkout/[id]`, `/pay/[slug]` | Hosted checkout + payment-link pages. MoMo is the real flow (verify → consent → prompt → poll) |
| `/docs` | Developer documentation: introduction/quickstart, authentication, payments, webhooks, errors, testing — sidebar, search, code panels with copy + language tabs |
| 404 / error / loading | Branded deep-green surfaces with recovery links; error boundary exposes the Next digest for support |

## Demo vs wired

- **Wired** (needs backend + env): auth, dashboard data, MoMo
  checkout, payment links, payouts, admin console, webhooks/API keys.
- **Demo, labelled:** homepage preview card, dashboard sample data
  when the backend is unreachable, `/checkout/demo`.
- **Card + bank:** Ghana card/bank run through Paystack hosted checkout
  when the admin selects Paystack for those methods, saves usable keys,
  and switches them on; until then the tabs show the honest not-enabled
  state — no fake charge, no fake success, no gateway substituted.
- **Nigeria:** NGN methods exist in code; no Nigeria gateway is
  registered on the live deployment, so NGN payments cannot complete
  there. Do not present Nigeria as live.

## Design system

Tokens live in `src/app/globals.css` (`@theme`): `--color-prime-red`
`#D92D20`, `--color-deep-green` `#052E22`, `--color-accent` `#0A7C42`,
ink `#0C1210`, mint surfaces/borders. Token names are load-bearing
across pages — add tokens, never remove or rename existing ones.
Fonts load via `next/font` in `src/app/layout.tsx` (Sora / Inter /
JetBrains Mono); never link fonts from `<head>`.

- **Deep green** is the primary surface: dark panels, sidebar, code
  blocks. **Green** is the working accent: links, success, active
  states. **Red** is the call to action and the danger signal.
- **Money is integers in pesewas, everywhere.** No float ever touches
  a balance on its way to the screen; figures use tabular numbers.
- **`unknown` is not a failure.** It gets its own treatment wherever
  a status shows, because "the gateway never told us and the customer
  may have been debited" is a genuinely different thing for a
  merchant to look at than a decline. Never invite a re-charge on it.
- **Mobile first.** True phone sizing at 360px and 320px, full names
  and prices never clipped, no horizontal page scroll.

## Secrets

The secret API key stays server-side. It never belongs in a Client
Component, a committed `.env`, or a screenshot. Publishable keys are
the browser-safe credential; the checkout client secret (`?cs=`) is
per-intent and safe in the checkout URL by design.
