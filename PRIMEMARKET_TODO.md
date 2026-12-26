# PrimeMarket Pay — status & TODO

Built locally 24 Dec 2026 from a clone of Cyril-dot/cedilink (main d512514).
Repo: Cyril-dot/primemarketgateway (main). Live: web
https://primemarketgateway-murex.vercel.app · backend
https://primemarketgateway.onrender.com. **Paystack is the only
gateway** (v15). Paystack go-live proof remains Chuks's taps.

## Brand
- Palette (Chuks, 24 Dec): RED + GREEN — deep green #052E22 primary
  surfaces, green #0A7C42 accents, vivid red #D92D20 highlights/CTAs,
  near-black ink #0C1210, white/mint surfaces.
- Font: Sora (headings, 600-800) + Inter (body), JetBrains Mono for
  API keys/code, tabular numbers for money.
- Logo: geometric P in a deep-green tile with a red market bar
  (apps/web/public/logo.svg, logo-dark.svg, mark.svg, src/app/icon.svg).

## Done
- Full rebrand CediLink -> PrimeMarket Pay (206 files): homepage, dashboard,
  auth, checkout, pay links, admin console, docs, metadata, README.
  Package scope @cedilink/* -> @primemarketpay/* everywhere.
- New homepage: hero + demo dashboard preview, MoMo/card/bank methods,
  features, pricing (inherited 1% collection / 5% withdrawal — CONFIRM
  these rates before go-live), developers/API, FAQ, CTA.
- Merchant dashboard: overview/balance, payments, payment links,
  settlements/payouts, customers (new page, grouped from payments),
  developers (API keys/webhooks), account/settings/KYC.
  Wired to the existing API/session; labelled demo data when the
  backend is not reachable.
- Checkout: MoMo tab is the real inherited flow (verify -> consent ->
  prompt -> poll). Card and Bank tabs are fully designed with local
  validation and an honest "not enabled for this merchant yet" state —
  no fake charge, no fake success.
- Admin/owner console separate from merchant: merchants, applications
  (KYC approvals), payouts, refunds, stuck queue, sweep log, withdraw,
  settings (provider routing/fees live there + packages/registry).
- Secrets hygiene: 2 real-looking values found in .env.example and
  reset-finance.ts were replaced with placeholders (values not recorded).
  API host defaults were local-only at the time, never the old live CediLink API. (Superseded by v13 live URLs.)
- Verified: backend `tsc -b` passes, web `tsc --noEmit` passes,
  `next build` passes. Screenshots 360px + 320px, overflow 0:
  ~/workspace/primemarket-v5-*.png

## Demo vs wired
- Wired (needs backend + env): auth, dashboard data, MoMo checkout,
  payment links, payouts, admin console, webhooks/API keys.
- Demo: homepage preview card (labelled DEMO), dashboard sample data
  when backend unreachable (labelled), /checkout/demo preview.
- Not wired yet at that stage: card + bank charging (closed in
  v9/v10 via Paystack hosted checkout).

## Needed from Chuks (historical — superseded by v13–v15 below)
1. Create private empty repo Cyril-dot/primemarketpay, then push this
   folder to main (GitHub only; deploy is yours on Vercel/Railway).
2. Confirm pricing rates (1% / 5% inherited) and the real domain
   (code uses primemarketpay.example.com placeholders).
3. Env (set once, key lines only — see DEPLOY.md): DATABASE_URL,
   UPSTASH_REDIS_REST_URL/TOKEN, CREDENTIAL_VAULT_KEY,
   PAYSTACK_CALLBACK_TOKEN, ADMIN_SEED_*, CHECKOUT_BASE_URL,
   CORS_ORIGINS. Paystack keys go in Admin Settings, not env.
4. Deploy API + worker + ingress (Railway) and web (Vercel), run
   migrations (auto on startup where wired; `npm run migrate` otherwise),
   seed admin, register provider webhooks/callbacks.
5. One small real MoMo deposit + payout test before calling it live.
   Card/bank go-live needs the checkout endpoint + provider keys first.

## v6 — Paystack/Stripe reference pass (24 Dec, Chuks's order)
- Homepage rebuilt (776-line page.tsx): announcement bar, sticky nav,
  hero with DEMO dashboard preview (chart, method split, recent
  payments) + checkout fragment, product-facts band, how-it-works,
  MoMo/card/bank method cards with UI fragments, features bento,
  developers code + signed-webhook panel, pricing, security, FAQ,
  CTA, full footer. Patterns only — no Paystack/Stripe copy/assets.
- Dashboard rebuilt: deep-green sidebar (merchant card, grouped nav,
  red active indicator), topbar with working page search + New
  payment link, greeting + quick actions, balance hero, 5 KPI cards,
  collections chart (7/30/60D), MoMo/card/bank method split donut,
  recent payments table with status pills, settlements + network
  rail. All existing API/demo wiring preserved byte-identical in the
  loader blocks; demo data stays labelled.
- Verified: web tsc --noEmit pass, next build pass (32 routes),
  screenshots ~/workspace/primemarket-v6-*.png (home + dashboard,
  desktop/360/320, overflow 0, inspected + fixed clipping).

## v7 — everything pass (24 Dec, Chuks: "build everything... like everything")
Every surface brought to v6 Paystack/Stripe reference standard, red+green:
- FULL ADMIN: login, shell (grouped nav, queue badges, page search), overview
  (money hero, merchant KPIs, needs-attention queues, merchant-mix donut,
  audit timeline; volume chart demo-only — live endpoint has no daily series),
  merchants + detail drawer, applications/KYC, payouts, withdraw, refunds,
  stuck, sweep log, settings (gateway routing per method: MoMo wired single
  active gateway at the time, card/bank honestly not enabled; fees 1%/5% labelled
  unconfirmed, fee-save honestly disabled — no endpoint). 401/403 designed
  states with NO demo; backend-unreachable = labelled DEMO, actions disabled;
  withdraw balance/login/ID docs/secrets never demo.
- Merchant subpages: payments (filters, day groups, detail timeline/fee
  breakdown, CSV), payment-links (create + live preview, QR; methods/expiry
  UI-only — endpoint takes title/description/amount, form says so),
  settlements (move/send, fee breakdowns, bank tab honest not-wired),
  customers (ranked, detail, history), developers (keys, quickstart snippets,
  webhook deliveries), account (profile, team, notifications device-only,
  KYC, security honest states, danger zone).
- Customer: checkout + pay link (MoMo real flow; card/bank designed +
  validated + honest not-enabled), pending (30s auto-poll).
- Auth/onboarding: login/register/reset/apply, document upload, liveness.
- Docs: Stripe-standard shell (search, scrollspy, code tabs+copy), all 6
  pages, payouts + payment-links sections from merchant-api.md, nothing
  invented. NEW: designed 404 + error boundary; loading rebuilt.
- Sweep: zero CediLink in code, zero emoji, fake testimonial + "live in
  Lagos" claim removed in second inspection loop, merchant-mix legend
  clipping fixed.
- Verified: backend tsc -b pass, web tsc pass, next build pass (34 routes
  incl. /_not-found + /icon.svg). Screenshots ~/workspace/primemarket-v7-*.png
  (67 files: admin all pages desktop/360/320 + drawers; dashboard subpages,
  checkout, pay, auth, docs, pending, 404 desktop/360, key pages 320),
  overflow 0 everywhere, inspected + fixed.

### Demo vs wired (v7)
| Surface | Wired (backend+env) | Demo / honest-disabled |
|---|---|---|
| Admin | login/logout, overview, merchants+actions, KYC decisions+docs, payouts+switches, refunds, stuck read, sweep, withdraw, settings routing/toggles | backend-down labelled demo; fee-rate save, card/bank routing, stuck resolve, overview trend |
| Merchant | payments+export, links CRUD, settlements move/disburse, keys, webhooks, profile PATCH | demo data labelled; link methods/expiry + per-link stats, team sample, notifications device-only, password/2FA, closure |
| Checkout/pay | MoMo verify-consent-prompt-poll, pay-link intent | card/bank not enabled (no endpoint), demo checkout labelled |
| Auth/apply | login, register, uploads, liveness, pending poll | AuthShell fragment labelled demo |
| Docs | documented endpoints only | card/bank + NGN marked not live; no changelog/test numbers invented |

### Flags for Chuks (v7)
- Docs fee examples inconsistent pre-existing (3% text vs 2% in examples) —
  confirm real customer-fee rate before aligning; not silently rewritten.
- Webhook header name in docs contains a space (X-PrimeMarket Pay-Signature)
  — confirm against sender code.
- Still open: create Cyril-dot/primemarketpay repo -> push; confirm 1%/5%
  pricing + domain; card/bank charging endpoint; env/deploy; real MoMo test.

## v9 — Paystack gateway option (25 Dec 2026, Chuks's order)
- Paystack became selectable per method (other gateways since removed, v15):
  MoMo + payouts use the active gateway; Card and Bank have their own routing
  selects. Selected is active — missing keys or a switched-off toggle disables
  that method plainly, never silently substitutes another gateway, and provider
  failures are surfaced verbatim.
- Collections: Ghana MoMo is a direct prompt to the customer's phone after
  consent (OTP step only if Paystack asks). Card and Ghana bank use secure
  Paystack hosted checkout pinned to card / bank_transfer; raw details are never
  collected on PrimeMarket Pay. Webhook + verify re-query settle the charge and
  credit the merchant exactly once; duplicate webhooks are replay-safe.
- Admin Settings -> Paystack gateway: secret/public keys (masked, encrypted at
  rest, blank keeps current), optional whsec_ webhook signing secret, mode from
  key prefix, MoMo/card/bank/payout toggles, real Test connection (Paystack
  balance call), webhook URL copy panel with exact dashboard steps, and ingress
  callback-token mismatch warning.
- Admin payout endpoint + panel: readiness shows Ready vs Pending settlement vs
  Settled not moved vs Paystack balance. Payout opens only on ready payout-account
  money; pending/unsettled collections never pay out. Endpoint rejects not-ready,
  insufficient Paystack balance, missing keys and payouts-off plainly. Transfer
  goes to Ghana MoMo/bank by Paystack, is never blind-resent, and is tracked by
  verify/webhook. Transfer-approval OTP caveat is shown in admin.
- Refunds: approved refunds for Paystack-origin payments go back through
  Paystack against the original transaction; duplicates/ambiguity are not resent.
- Env fallback placeholders only in .env.example: PAYSTACK_SECRET_KEY,
  PAYSTACK_PUBLIC_KEY, PAYSTACK_CALLBACK_TOKEN, optional
  PAYSTACK_WEBHOOK_SECRET and PAYSTACK_BASE_URL. Admin Settings is preferred.
  Ingress must see the same PAYSTACK_CALLBACK_TOKEN shown in admin.
- Setup for Chuks: Paystack dashboard -> Settings -> API Keys & Webhooks; copy
  TEST secret/public keys into Admin Settings -> Paystack gateway; Save; Test
  connection; copy the webhook URL from admin into Paystack; select Paystack in
  Gateway routing for MoMo/Card/Bank as wanted; redeploy backend + Vercel; run one
  small test payment per method and one small ready-money payout before live keys.
- Honest gaps: backend deploy, webhook registration, real test-key payment/
  payout/refund proof, pricing confirmation (inherited 1% collection / 5%
  withdrawal), real domain, and transfer-approval OTP setting are still on Chuks.
  Hosted checkout card/bank is wired when Paystack is selected/configured.
  (Payment-link pre-intent card/bank gap closed in v10 below.)


## v10 — checkout + payment-link pages (25 Dec 2026, Chuks's order)
- Checkout /checkout/[id]: desktop split (sticky summary + payment panel),
  verified-merchant pill, plain fee breakdown incl. what the merchant
  receives, cancelled state, success receipt share + download (.txt),
  waiting progress + plain timeout copy, payment-help/support footer.
- Payment link /pay/[slug]: pre-intent gap FIXED — card/bank create the
  intent on the link (method card/bank_transfer, email required, name
  optional) then go hosted; return reattaches to the stored intent and
  shows only the verified outcome (return params never proof). Link info
  now carries live method availability; off methods show an Off pill and
  a plain reason, never a fake form. Share-this-link button; desktop split.
- Merchant payment links: real per-link stats from the API (successful
  payments + collected after pinned fee), Share action beside copy/QR.
  Per-link methods/expiry still not backend-enforced (form says so).
- Intent creation now persists customer email/name and return_url.
- [PM-CHECKOUT] console logging per step, phone masked, no OTP/secrets.
- Tests: tests/payment-link-methods.test.ts (6). Suite 739: 730 pass,
  5 skipped, 4 pre-existing fails (3 admin-withdraw UI strings, 1
  reference-prefix string).
- Still on Chuks: redeploy Vercel + backend, Paystack test keys/webhook/
  routing, small real test per method, pricing + domain confirmation.


## v11 — ONE backend service (25 Dec, Chuks: "combine ingress and api into one full service, one hosting covers all")
- packages/service: single process/port — ingress hardening layer (request
  IDs, [PM-SERVICE] logs with callback tokens masked, security headers,
  12MB body ceiling, per-IP rate limit 1200/min + auth 60/min, provider
  webhook paths exempt from rate limit but token/signature-verified) ->
  webhook ingress /provider/*/callback/* + API /v1/* unchanged + worker
  jobs in-process with per-job env toggles (WORKER_CALLBACKS,
  WORKER_STATUS_POLLER, WORKER_WEBHOOK_SENDER, WORKER_PAYOUT_DISPATCHER,
  WORKER_RECONCILIATION, WORKER_AUTO_WITHDRAWAL, WORKER_SWEEP_RETRY;
  WORKER_ENABLED=false for all). Run ONE instance (sweeps assume a
  single scheduler).
- /health liveness (no DB/Redis touch), /health/ready detail (db/redis/
  worker/providers, no secrets), /stats ingress counters. Auto-migrate
  on boot (existing), first admin seeded from ADMIN_SEED_EMAIL/PASSWORD
  only when no admin exists, missing DATABASE_URL exits naming it,
  graceful SIGTERM drain. Public origin auto-detected on Railway/Render
  (PUBLIC_BASE_URL override) so admin webhook URLs point at the one host;
  CORS now allowlists the live Vercel origin + CORS_ORIGINS/WEB_ORIGIN env.
- Hosting: Dockerfile (multi-stage, backend only, non-root, healthcheck),
  railway.json, render.yaml (one service each), .dockerignore, root
  `npm start` = combined service; old api/ingress/worker scripts kept.
  DEPLOY.md: exact Railway + Render taps, one env block (key lines only,
  gateway keys stay in Admin Settings), Vercel PRIMEMARKETPAY_API_URL +
  NEXT_PUBLIC_PRIMEMARKETPAY_API_URL wiring.
- Verified: backend tsc -b, web tsc, next build; new
  tests/service-gateway.test.ts (7) + ingress tests; clean-copy Docker
  steps simulated (npm ci + tsc -b packages/service — no Docker daemon
  here); real boot with stub DB/Redis: /health 200 + headers,
  /health/ready 503 naming db error/redis not_configured, /version 200,
  webhook bad token 404 x8 never 429, good token no-redis 500 (retry),
  CORS preflight credentialed from Vercel origin, 404 shape, rate-limit
  429 burst, SIGTERM clean drain. Deploy still his tap.

## v12 — deep double-check + hardening of the ONE service (25 Dec, "double chck impress me, go all out")
- CRITICAL found+fixed: Docker build never compiled packages/worker
  (tsc -b packages/service only; API dynamic-imports worker) — deployed
  service would look healthy with callbacks/payouts dead. Dockerfile
  now builds worker+service, service tsconfig references worker, drops
  apps/web/package.json (image node_modules 672MB -> 1.7MB), prunes dev.
- Readiness truth: /health/ready now reports actual worker-started +
  migration outcome and 503s on either failure; Railway/Render
  health-check /health/ready, timeout 300, one replica/instance in
  config, Render sync:false env prompts + frankfurt + paid-plan note.
- Worker: setup-crash restart with backoff (bad env no longer kills
  API+ingress), SIGTERM drains HTTP + worker loop, interval/FEE cap
  env validation. Stored Paystack callback token adopted into
  ingress at boot + 60s refresh (admin-displayed webhook URL works
  without env copy). Atomic admin seed.
- Ingress/gateway: log mask covers malformed callback paths (token
  leak), client IP from CF-Connecting-IP/X-Real-IP before forgeable
  XFF (auth rate-limit bypass), /stats token-gated (STATS_TOKEN),
  CSRF origin guard on session mutations, CORS no-ACAO for unlisted
  session origins, /v1/debug/my-ip removed, clean 413s (drain not
  reset), request-id unified gateway/API.
- Money: selected-but-unregistered gateway refuses plainly for EVERY
  gateway (was Paystack-only; others silently fell back to default).
  Callback-token wiring fail-closed. Hardcoded portal credentials
  for a since-removed gateway were removed (env-only) — ROTATE that
  portal password, it is in git history.
- Tests: 4 pre-existing stale-string fails fixed; suite 750 tests,
  745 pass, 0 fail, 5 skipped (no local test DB). Clean-copy Docker simulation boots
  with worker loop started, ready 503 honest on dead DB, canary token
  absent from logs, CSRF 403, stats/debug 404/401.
- Honest limits: no Docker daemon / no Postgres-Neon here, so real
  image build + boot-twice migrate/seed not proven; webhook-sender
  claim + sweep unique index (deploy-overlap double-delivery) still
  open — one instance only. Deploy still his tap.

## v13 — live URLs, docs truth, admin-set commission (26 Dec 2026)
- Local/placeholder sweep: user-facing defaults now live backend
  https://primemarketgateway.onrender.com + web
  https://primemarketgateway-murex.vercel.app (env overrides). Invented
  support@ mailbox removed (no mailer/reset endpoint exists — real
  contact route still needed from Chuks). Kept local only: CORS dev
  origins, labelled local mock walkthrough in /docs/testing, camera
  local-origin camera logic, webhook test-mode local acceptance, tests,
  .env.example.
- Docs: live base/checkout URLs everywhere incl Postman; webhook
  headers x-primemarketpay-signature/-event-type/-delivery-id match
  sender; fees admin-set with defaults; Nigeria not live wording.
- Banks: GET /v1/banks?country=GH now resolves selected bank gateway
  (Paystack GET /bank?country=ghana with admin keys) else active Ghana
  gateway; selected-but-unusable refuses plainly, never substitutes.
  NG plain 501 not_supported (no Nigeria gateway live).
- Commission ADMIN-SET (migration 044 platform_settings):
  collection_fee_bps default 100 (1%), withdrawal_commission_bps
  500 (5%), customer_fee_bps 300 (3%), payout_platform_fee_bps 200
  (2%); 0-20% validated, Admin Settings Fees & commissions card saves,
  GET /v1/rates public, homepage/docs/dashboard display live rates,
  new txns use new rate, settled keep stamped fees, per-merchant
  override still wins. Pricing-confirm question closed: defaults
  1/5, admin changes anytime.
- Pending merchant: dashboard gate renders only after /me active;
  pending goes straight /pending, no TEST MODE flash/demo fallback.
- Verified: backend+web tsc, next build, suite 776 (770 pass, 5
  skipped, 1 timing flake passed on rerun), screenshots
  primemarket-docs-v11-* desktop/360/320 overflow 0.
- Not live until Chuks redeploys Render backend + Vercel web.

## v14 — merchant methods + borderless admin (26 Dec 2026)
- Per-merchant MoMo/card/bank flags (migration 045, defaults enabled),
  admin payload + PATCH /v1/admin/merchants/:id/methods (audit logged),
  enforced with platform routing in intent creation, checkout MoMo/
  Paystack routes, payment-link + checkout availability with plain
  Off reasons. Never substituted.
- Merchant detail is an inline borderless page (back navigation, real
  toggles); refund/payout details inline; confirm dialogs plain, no
  blur; admin cards/components borderless square layout everywhere.
- KYC Verified only with approved documents (0/0 = No documents);
  withdrawal commission shows live platform rate when no override,
  custom rate (including a real 0%) only when override set; reserve
  shown 0% not charged.
- Verified: backend+web build, suite 782 (777 pass, 5 skipped, 0
  fail), screenshots primemarket-merchant-v12-* all admin pages +
  detail desktop/360/320 overflow 0.
- Not live until Chuks redeploys Render backend + Vercel web.

## v15 — Paystack-only removal (26 Dec 2026)
- Every other gateway removed: adapters, wiring, admin panels,
  routing selects, env keys and callback tokens. Paystack only —
  MoMo direct prompt, card/bank hosted checkout, signed webhook +
  verify credit-once, admin payout ready-for-disbursement gate,
  native refunds. No fallback gateway; not-configured methods
  refuse plainly (503 gateway_unavailable).
- Saved gateway selections naming a removed gateway heal to
  Paystack automatically (no manual SQL). In-flight rows recorded
  under a removed provider are never silently rerouted.
- Commission stays admin-set with defaults 1/5/3/2 (collection /
  withdrawal / customer fee / payout platform fee), new txns only.
- Docs/env/tests swept to Paystack-only: DEPLOY.md, README.md,
  SETUP.md, docs/merchant-api.md, .env.example (Paystack callback
  token only), render.yaml. Provider-specific tests deleted;
  routing-heal, not-configured checkout refusal, merchant methods
  and commission coverage kept/added.
- Still on Chuks: redeploy Render backend + Vercel web, Paystack
  test keys + webhook registration in Admin Settings, one small
  real test per method + one small ready-money payout, then live
  keys. Rotate the removed gateway's portal password (git history)
  and any keys pasted in chat.

## v16 — confirmation stuck fix (26 Dec 2026)
- Live GH₵1.03 payment-link test: confirmation kept waiting.
  Weak links fixed end to end: wrong whsec_ (WHK_ URL code) no
  longer blocks valid legacy x-paystack-signature webhook;
  paid charge left 'created' bridges via processing in poller +
  callback worker and checkout GET re-checks created charges;
  checkout GET always re-reads fresh status after re-check;
  OTP accept moves to processing for any post-OTP state and
  returns real status; abandoned grace runs from prompt attempt
  time (not intent creation), in-window poll wait capped 15s;
  frontend poll hold lifts on form unmount, polls log every
  status, direct poll stays 5s through the action window.
- [PM-CONFIRM] logs: checkout_poll, recheck querying/throttled/
  skipped, verify reported, resolved/credit, webhook accepted/
  received/rejected/unknown_ref/settled. [PM-CHECKOUT] poll
  lines every poll + poll_http_error.
- Verified: suite 652 (649 pass, 3 skipped, 0 fail) incl. new
  confirm-flow 7/7, backend tsc, web tsc, next build pass,
  success receipt shots primemarket-confirm-v16-success-*
  desktop/360/320 overflow 0 (stubbed processing→succeeded).
- Redeploy Render backend first, then Vercel web; fresh GH₵1.03
  payment-link attempt, SMS code, PIN prompt, receipt.

## v17 — next-day + admin-authorized payouts (26 Dec 2026)
- Owner order: payout is next day, admin authorizes payment.
  Money collected day D (Accra) eligible D+1; every payout
  (merchant request, auto-withdrawal, admin-created, admin
  direct withdrawal) created awaiting_authorization, reserved,
  nothing sent. POST /v1/admin/payouts/:id/authorize re-checks
  eligible date + ready/next-day cover, atomic flip to approved,
  audit_log + payout_approvals, then Paystack dispatch; reject
  releases + notifies. Double-authorize / authorize-after-reject
  409; failed (no provider_ref) retry only via re-authorize.
- Migration 047: eligible_at/authorized_by/at/rejected_by/at;
  open approved/awaiting_code rows without provider_ref convert
  to awaiting authorization. Dispatcher + claim + findDue only
  ever send authorized 'approved' rows on/after eligible_at.
- Merchant buckets GET /v1/me payoutEligibility: available /
  pending opens tomorrow (+date) / processing; settlements page
  three amounts + one-line rule, request disabled with reason
  when only today's money. Admin payouts authorization queue
  (masked destination, requested/eligible dates, Authorize/
  Reject, future-eligible disabled, failed Re-authorize).
  Homepage/docs/dashboard copy swept, no instant payout claims.
- Verified: backend tsc, web tsc, next build, suite 661
  (658 pass, 3 skipped, 0 fail) incl. payout-nextday 9/9;
  screenshots primemarket-payout-v17-* desktop/360/320
  (stubbed API), overflow 0.
- Redeploy Render backend first (migration 047 auto-runs),
  then Vercel web. Test: collect today → request shows opens
  tomorrow → admin authorizes tomorrow → Paystack sends.

## v18 — API docs integration + live preview (26 Dec 2026)
- New /docs/integration ordered guide: key test, intent, direct
  prompt, FIRST-TIME SMS OTP prominent (submit_otp box, validate,
  PIN prompt, wrong-code verbatim, repeat code), webhook+polling,
  fee maths GH₵100->103/99, card/bank hosted, Node sample +
  webhook handler, links/refunds/rates, next-day admin-authorized
  payouts, errors, go-live checklist. Nav + search wired.
- New /preview live test UI: merchant key browser-memory only
  (password field, never stored/logged), Test connection
  GET /v1/account, amount/phone/network, intent, MoMo prompt,
  OTP box on submit_otp, PIN waiting, 5s poll, receipt, masked
  [PM-PREVIEW] step log; card/bank hosted option. Linked from
  docs guide + dashboard Developers.
- Docs audit fixes: momo-verify + verify-number documented,
  submit_pin removed (never emitted), momo_ready/input/hint,
  currency optional, email required at hosted start not create,
  description not on prompt, retrieve fields/no-requery,
  409 narrower, payout future-eligible/advisory name/cap
  configurable, method_disabled/email_required codes.
  Reference md + merchant-api.md + Postman synced (integration
  order + OTP + preview).
- Backend: merchant POST /v1/payment_intents/{id}/validate now
  parity with checkout validate (input kind, processing status,
  provider_status) — was always requires_action.
- Proof: tests/docs-integration.test.ts follows guide literally
  (account->intent->prompt submit_otp->wrong/right OTP->poll
  succeeded->webhook HMAC dedupe). Suite 662: 659 pass, 3
  skipped, 0 fail. Backend tsc, web tsc, next build pass
  (/preview + /docs/integration routes). Screenshots
  primemarket-preview-v18-* + primemarket-docs-v18-* desktop/
  360/320 overflow 0 (preview API stubbed for OTP state).
- Redeploy Vercel web (docs+preview) and Render backend
  (validate parity). Test: /preview paste key, GH₵5, phone,
  prompt/OTP/PIN, receipt.

## v20 — full integration console (26 Dec 2026)
- /preview upgraded to integration console: Connect (balances +
  next-day payout buckets), Collect (intent/prompt/OTP/PIN/poll/
  receipt, card/bank hosted), Payment link create/list/status,
  Webhooks register/list/deliveries + local HMAC signature
  simulator with signed-sample generator, Code generator (Node
  collect + webhook handler, env placeholders only), Payout view
  + request form (next-day, admin authorizes, nothing sends),
  7-step checklist ticking from real session results. Key
  browser-memory only, Clear wipes all state.
- Backend API-key endpoints: GET /v1/account extended
  (merchant_name/balances/payout buckets, fail-soft),
  POST+GET /v1/payment_links (exact; slug stays public),
  GET /v1/webhook_endpoints + /v1/webhook_deliveries,
  POST+GET /v1/payout_requests (requested/awaiting_authorization,
  reservation-aware, eligible_at next-day rule, no send path).
- Verified: suite 670 (667 pass, 3 skipped, 0 fail) incl.
  console-api 8; web tsc + next build pass; screenshots
  primemarket-console-v20-* desktop/360/320 overflow 0
  (API stubbed, stated plainly).
- Redeploy Render backend first, then Vercel web. Test:
  /preview paste key, connect, GH₵5 collect, link, webhook
  sample verify, payout view.
