// Surcharge: 639245840566332085
/**
 * The merchant-facing API. This is the front door.
 *
 * Everything a merchant can do goes through here, authenticated by a secret
 * key, and no merchant ever learns which gateway carried their payment.
 *
 * DESIGN NOTES
 *
 * Idempotency wraps every mutating route, not just the ones that felt risky.
 * A merchant's HTTP client retries on timeout by default, and the request most
 * likely to time out is the one that reached the gateway — so the naive path is
 * exactly the double-charge path.
 *
 * Errors carry a machine-readable `code` and a human `message`. The message is
 * written for the developer reading it at 2am with a customer on the phone, not
 * for a log aggregator.
 *
 * No framework: node:http, same as ingress. The routing here is a handful of
 * paths and the dependency surface of a payment API is worth keeping small.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';

import { parseApiKey, verifyKeyHash, authenticate, httpStatusFor, type MerchantStatus } from '@primemarketpay/identity';
import type { ChargeRow, IdentityRepo, PaymentsRepo, WebhookRepo, Vault, Mode } from '@primemarketpay/db';
import { handleAuthRoutes, type AuthDeps } from './admin.js';
import { handleMeRoutes, type MeDeps } from './me.js';
import { handleApplyRoutes, type ApplyDeps } from './apply.js';
import { handleOpsRoutes, type OpsDeps } from './ops.js';
import { handlePaymentLinkRoutes } from './payment-links.js';
import { handleRefundRoutes, type RefundDeps } from './refunds.js';
import { checkWebhookUrl, insertMerchantNotification, customerFeeMinor, MAX_DEPOSIT_MINOR, resolveGatewayKey, getMethodGateways, getPaystackToggles, getCommissionRates, DEFAULT_COMMISSION_RATES, getMerchantPaymentMethods, combinePaymentMethods, merchantMethodEnabled, merchantMethodLabel } from '@primemarketpay/db';
import { FAIL_LIMIT, getInFlightInitiation, getPhoneBlock, normaliseGhPhone, recordInitiationFailure, type PhoneBlockInfo } from './phone-guard.js';
import { mintWebhookSecret } from '@primemarketpay/identity';
import type { PaymentProvider, ProviderContext } from '@primemarketpay/providers-contract';
import { money, toDecimalString } from '@primemarketpay/providers-contract';
import { maskPhone, redact } from '@primemarketpay/providers-shared';
import { ensureYebeckProvider, ensurePaystackProvider } from './providers.js';

const MAX_BODY_BYTES = 64 * 1024;

async function merchantMethodRefusal(sql: unknown, merchantId: string, method: string): Promise<string | null> {
  const methods = await getMerchantPaymentMethods(sql, merchantId);
  return merchantMethodEnabled(methods, method)
    ? null
    : `${merchantMethodLabel(method)} is turned off for this merchant. Nothing has been taken.`;
}

/**
 * How long POST /v1/checkout/:id/yebeck waits for Yebeck's
 * account-name lookup before failing open without a name (owner
 * order 2026-11-29 — the prompt takes too long to land).
 *
 * Measured 2026-11-29: the live API answers a bare checkout 404
 * in ~0.5s and Yebeck's trivial public /banks read in 0.84–1.44s,
 * so a healthy lookup lands well inside this deadline. But the
 * lookup used to run with the adapter's full 15s timeout, serially,
 * before the consent screen could even open — a slow Yebeck held
 * the payer on "Checking the number…" for up to 15s, and the prompt
 * went out late by that whole wait (the /momo leg still has to run
 * after the payer confirms). The lookup is advisory-only (owner
 * order 2026-11-27, PERMANENT) — it must never block the prompt —
 * so a lookup that misses the deadline answers 201 with
 * account_name null and the payer goes straight to consent. The
 * /collections leg keeps its full 15s: a timeout there is
 * AMBIGUOUS (money may have moved), never something to shorten.
 */
const YEBECK_LOOKUP_DEADLINE_MS = 2_500;

/* ------------------------------------------------------------------ *
 * Cross-origin browser calls (2026-11-23).
 *
 * The web UI calls this API straight at its live host, not
 * through the frontend's same-origin rewrite — so the browser
 * enforces CORS on every call. The session cookie is
 * SameSite=None; Secure in production, which only rides along
 * when the response explicitly allows this origin AND
 * credentials: a bare `*` blocks credentialed fetches.
 *
 * Only the exact frontend origins below ever get credentials.
 * Anything else keeps the old `*` (no credentials) behaviour —
 * the public checkout routes are called without cookies and
 * must work from any page that hosts them. The allowlist is
 * deliberately small and explicit: the live frontend, the old
 * team deployment that still serves traffic, and local dev.
 * ------------------------------------------------------------------ */
const FRONTEND_ORIGINS = new Set([
  'https://primemarketgateway-murex.vercel.app',
  'http://localhost:3000',
  'http://localhost:3002',
]);

/**
 * Credentialed (session-cookie) origins: the built-in list above plus
 * whatever the deployment sets in CORS_ORIGINS / WEB_ORIGIN
 * (comma-separated exact origins). The combined service sets these
 * once; a custom domain then needs no code change.
 */
export function frontendOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const origins = new Set(FRONTEND_ORIGINS);
  for (const raw of [env.CORS_ORIGINS, env.WEB_ORIGIN]) {
    if (!raw) continue;
    for (const part of raw.split(',')) {
      const origin = part.trim().replace(/\/$/, '');
      if (origin) origins.add(origin);
    }
  }
  return origins;
}

/**
 * Routes that read the session cookie (login, logout, the
 * cookie-authenticated dashboard at /v1/me/*, the admin console,
 * and the application flow, which reads the merchant session
 * too — apply.ts resolves MERCHANT_COOKIE). Every other route
 * is key-, secret- or capability-authenticated and needs no
 * cookie, so it keeps the public `*` answer.
 */
function isSessionRoute(path: string): boolean {
  return (
    path.startsWith('/v1/auth/') ||
    path.startsWith('/v1/admin/') ||
    path.startsWith('/v1/me') ||
    path.startsWith('/v1/apply')
  );
}

/**
 * Sets the CORS headers for one response. A session route called
 * from a listed frontend origin gets that origin reflected with
 * credentials allowed; anything else gets the historic `*`.
 * Returns true when credentials were allowed.
 */
function setCorsHeaders(req: IncomingMessage, res: ServerResponse, path: string): boolean {
  const origin = req.headers.origin;
  if (isSessionRoute(path) && origin && frontendOrigins().has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
    return true;
  }
  if (isSessionRoute(path) && origin) {
    // Non-allowlisted origin on a session route: no ACAO at all
    // (audit 2026-12-25 — a bare * invited credentialed probing).
    res.setHeader('Vary', 'Origin');
    return false;
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  return false;
}

/** The pre-prompt account check (see ApiConfig.accountHolderCheck). */
export type AccountHolderCheck = (input: { network: 'MTN' | 'TELECEL' | 'AIRTELTIGO'; phone: string }) => Promise<
  | { ok: true; name: string }
  | { ok: false; reason: 'no_account' | 'unavailable'; error?: string }
>;

export interface ApiConfig {
  readonly port: number;
  readonly identity: IdentityRepo;
  readonly payments: PaymentsRepo;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql?: any;
  /** providerKey → adapter. The routing engine picks; the merchant never does. */
  readonly providers: Map<string, PaymentProvider>;
  readonly defaultProviderKey: string;
  readonly callbackBaseUrl: string;
  /**
   * The mode this process booted in (resolveMode() in main.ts:
   * 'live' only when PRIMEMARKETPAY_MODE=live is set, else 'test').
   * Surfaced on GET /version so the live mode can be checked
   * without Railway logs. Optional for host compatibility — absent
   * reads as 'test', the same default resolveMode() applies.
   */
  readonly mode?: Mode;
  /**
   * When set, the PrimeMarket Pay fee is added ON TOP of the merchant-requested
   * amount and charged to the customer, rather than deducted from what the
   * merchant receives. Off by default — this changes what the customer
   * actually pays, so it must be an explicit opt-in.
   *
   * The fee is computed once here and pinned onto the charge row
   * (akwapay_fee_minor, set at creation) so the settlement worker
   * (callback-worker.ts) uses this exact figure instead of recomputing
   * calculateFees against the grossed-up charge amount — see
   * payments-repo.ts and callback-worker.ts for the full chain.
   *
   * OPEN QUESTION, not yet decided: whether gateway/reserve fees should
   * also be surcharged to the customer in this mode, or continue being
   * deducted from the merchant as before. The current implementation only
   * surcharges the primemarketpay cut; gateway/reserve fees are zeroed on the
   * pinned settlement path. Confirm this is the intended behavior before
   * relying on it for a merchant/provider combination with non-zero
   * gateway or reserve fees.
   *
   * UPDATE (2026-10-07 fee model): the platform commission is no longer
   * charged at charge time at all — it moved to withdrawals. The create
   * handler therefore pins 0 in this mode (the pin survives so these
   * charges keep their pinned settlement path, and so historical
   * charges with real pins settle exactly as they were created). The
   * `primemarketpayBps` field is retained on this config shape for host
   * compatibility but no longer prices anything.
   *
   * UPDATE (2026-10-14 fee model): the customer-borne fee is now the
   * ONLY mode — every charge grosses up by the admin-set customer
   * fee (default 3%, migration 044) and pins
   * that fee (see createPaymentIntent). `customerPaysFee` no longer
   * gates anything; the field remains only for host compatibility.
   */
  readonly feeConfig?: { primemarketpayBps: number; customerPaysFee: boolean };
  /**
   * Instant-credit re-check (owner order, 2026-11-27). When set, the
   * public checkout read (GET /v1/checkout/:id) re-queries the
   * gateway at once for a charge that is still settleable, through
   * the one settlement pipeline — see checkout-recheck.ts. Absent →
   * the route only re-reads the stored status (the old behaviour).
   * Never throws; the route falls back to the stored status.
   */
  readonly recheckCharge?: (chargePublicId: string) => Promise<import('./checkout-recheck.js').RecheckOutcome>;
  /**
   * Whether the instant-credit re-check actually loaded (owner order,
   * 2026-11-27 — never-again guardrail). The re-check's StatusPoller
   * is loaded by dynamic import in main.ts; when that import fails
   * (the 2026-11-27 exports-map bug: `@primemarketpay/worker/status-poller`
   * was not in the worker package's exports, so the built api could
   * not load it while tests passed), recheckCharge stays unset and
   * checkout reads silently return stored status only. That failure
   * must be LOUD: main.ts logs it as an ERROR at boot, and this flag
   * — false when the import failed, true when it loaded — is surfaced
   * on GET /version as `checkoutRecheck: 'enabled' | 'disabled'` so
   * the degraded state is visible without reading logs. Absent (tests
   * and hosts that never wire a re-check) reads as 'disabled'.
   */
  readonly checkoutRecheckEnabled?: boolean;
  /**
   * Override for YEBECK_LOOKUP_DEADLINE_MS (ms). Tests only: lets
   * a test force a slow lookup to miss the deadline without
   * waiting 2.5s. Absent → the module default applies.
   */
  readonly yebeckLookupDeadlineMs?: number;
  /**
   * Optional pre-prompt account check (owner decision, 2026-10-17).
   * Given the network and the canonical (233…) phone, confirm the
   * number holds a live mobile-money account and return the
   * registered holder name. Wired for BluPay in main.ts (portal
   * account-holder-validation). A 'no_account' result refuses the
   * initiation before any prompt is sent; 'unavailable' fails open.
   * Absent → no check runs.
   */
  readonly accountHolderCheck?: AccountHolderCheck;
  /**
   * Optional active-gateway resolver (migration 027, owner order
   * 2026-10-19). Returns the platform_settings.active_gateway value
   * ('blupay' | 'mojopay'), or null when the toggle is unset /
   * pre-migration / unreadable. executeCreateIntent routes the new
   * charge by it: active gateway when registered, else
   * defaultProviderKey. Resolved PER REQUEST, so a console flip
   * takes effect on the next charge without a restart. Wired in
   * main.ts against the settings table; absent → today's behaviour.
   */
  readonly resolveActiveGatewayKey?: () => Promise<string | null>;
  /**
   * Optional per-gateway account checker: given the gateway this
   * charge will route to, return the checker that gateway uses
   * (BluPay portal validation / MojoPay msisdn verification), or
   * undefined for no check on that rail. The pre-prompt gate uses
   * the ACTIVE gateway's checker — a number is verified against the
   * rail that will actually prompt it. Falls back to
   * accountHolderCheck when absent.
   */
  readonly accountHolderCheckForGateway?: (gatewayKey: string) => AccountHolderCheck | undefined;
  /**
   * Explicit number-verification checker for POST /v1/verify-number
   * (owner order, 2026-10-31). This is NOT the pre-prompt gate: the
   * gate stays unwired (owner order, 2026-10-30) and prompts go out
   * without any check unless the merchant calls this endpoint first
   * and only sends the prompt when it answers verified. Same
   * AccountHolderCheck shape; wired in main.ts from the sealed
   * chain (preferred) or the direct portal client.
   */
  readonly numberVerification?: AccountHolderCheck;
  /** Optional: without these, endpoint registration returns 501. */
  readonly webhooks?: WebhookRepo;
  readonly vault?: Vault;
  /** Present enables /v1/auth/* and the whole /v1/admin/* console. */
  readonly authDeps?: AuthDeps;
  /** Present enables the cookie-authenticated dashboard API at /v1/me/*. */
  readonly meDeps?: MeDeps;
  /** Present enables the ops-token payout loop API at /v1/ops/*. */
  readonly opsDeps?: OpsDeps;
  /** Present enables the merchant application flow at /v1/apply/*. */
  readonly applyDeps?: ApplyDeps;
  /** Present enables the public customer refund endpoints at /v1/refunds/*. */
  readonly refundDeps?: RefundDeps;
  // 'debug' included because this logger is handed to provider adapters via
  // ProviderContext, and their signature accepts it.
  readonly log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

interface AuthedRequest {
  merchantId: string;
  merchantPublicId: string;
  mode: Mode;
  apiKeyId: string;
}

export type ApiHandler = (req: IncomingMessage, res: ServerResponse) => void;

/**
 * The API request handler on its own, so the combined service
 * (packages/service) can mount the API behind the ingress layer on
 * one port. Behaviour is identical to the standalone server below.
 */
export function createApiHandler(cfg: ApiConfig): ApiHandler {
  const log = cfg.log ?? ((level, msg, fields) => console.log(JSON.stringify({ level, msg, ...fields })));

  return (req, res) => {
    // One short id per request, returned on the generic 500 below and
    // logged on the matching 'unhandled api error' line — so a caller
    // who hits a 500 can quote the id and the exact throw is findable
    // in the Railway api logs. Random hex: no internals leak through
    // it, and it is the ONLY new field on that error shape.
    // Reuse the gateway's id when present so the body request_id,
    // the X-Request-Id header and both log lines all match.
    const inboundId = req.headers['x-request-id'];
    const requestId = (typeof inboundId === 'string' && inboundId.slice(0, 64))
      || `req_${randomBytes(8).toString('hex')}`;
    route(req, res, cfg, log).catch((err) => {
      if (!res.headersSent && ((err as Error).message === 'body too large' || (err as Error).message === 'too_large')) {
        sendError(res, 413, 'payload_too_large', 'Request body too large.', requestId);
        return;
      }
      log('error', 'unhandled api error', { requestId, error: String(err), stack: (err as Error).stack });
      if (!res.headersSent) {
        sendError(res, 500, 'internal_error', 'Something went wrong on our side. If this persists, contact support.', requestId);
      }
    });
  };
}

export function createApiServer(cfg: ApiConfig): Server {
  const server = createServer(createApiHandler(cfg));
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  return server;
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: ApiConfig,
  log: NonNullable<ApiConfig['log']>,
): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname;

  // CORS — applied to every response, not just the checkout/momo routes.
  // `send()` itself never set this, so any browser (Vercel-hosted test
  // consoles included) calling a normal /v1/* route would have the
  // preflight pass but the actual response get blocked client-side with
  // no server-side error to explain why. Session routes called from a
  // listed frontend origin get that origin reflected with credentials
  // allowed; everything else keeps the public `*` (see setCorsHeaders).
  setCorsHeaders(req, res, path);

  // CORS preflight — answered FIRST, before any route dispatch.
  // The auth/admin/me/apply handlers all demand a session and
  // 401 an OPTIONS request that carries no cookie, so a preflight
  // that reaches them never gets an HTTP-ok status and the browser
  // blocks the real request (this broke admin sign-in: the
  // preflight to /v1/admin/auth/login came back 401). A session
  // route preflight from a listed frontend origin gets that origin
  // reflected with credentials allowed; everything else keeps the public star.
  if (req.method === 'OPTIONS') {
    const origin = req.headers.origin;
    const headers: Record<string, string> = {
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key',
      'Access-Control-Max-Age': '86400',
    };
    if (isSessionRoute(path) && origin && frontendOrigins().has(origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Credentials'] = 'true';
      headers['Vary'] = 'Origin';
    } else if (isSessionRoute(path) && origin) {
      headers['Vary'] = 'Origin'; // no ACAO: browser blocks it
    } else {
      headers['Access-Control-Allow-Origin'] = '*';
    }
    res.writeHead(204, headers);
    res.end();
    return;
  }

  if (req.method === 'GET' && path === '/health') {
    return send(res, 200, { status: 'ok' });
  }

  // Public build identity (added 2026-11-27): the deployed commit,
  // so a deploy can be verified without an API key. Railway sets
  // RAILWAY_GIT_COMMIT_SHA on deploys from GitHub; Vercel sets
  // VERCEL_GIT_COMMIT_SHA. 'unknown' when neither is present (a
  // local run). No version endpoint existed before this — GET
  // /v1/version only ever answered 401 from the generic auth gate,
  // which proves nothing about the running build.
  if (req.method === 'GET' && path === '/version') {
    // checkoutRecheck (2026-11-27 never-again guardrail): 'disabled'
    // means the instant-credit re-check failed to load at boot — the
    // checkout page still works, but a payment approved on the handset
    // only credits on the next worker sweep instead of the next page
    // poll. `degraded` is true exactly then, so a deploy check can
    // treat it as a failure without reading the boot log.
    const recheckEnabled = cfg.checkoutRecheckEnabled === true;
    return send(res, 200, {
      status: 'ok',
      commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.GIT_COMMIT_SHA ?? 'unknown',
      // The mode the API booted in (2026-11-27): 'test' unless
      // PRIMEMARKETPAY_MODE=live is set on the host. The worker sweeps
      // both modes regardless, but this is the number to check when
      // anything else behaves mode-scoped.
      mode: cfg.mode ?? 'test',
      checkoutRecheck: recheckEnabled ? 'enabled' : 'disabled',
      degraded: !recheckEnabled,
    });
  }

  // Public — no auth, no client_secret. This is reference data (a list of
  // Nigerian/Ghanaian bank names and codes), needed by the checkout page
  // BEFORE a payment method is even chosen, so it cannot be gated behind
  // the same client_secret the rest of /v1/checkout/ uses.
  //
  // Selected = active, never substituted (same rule as charge routing):
  // bank codes are rail-specific, so the list must come from the rail
  // that will actually use them. For GH that is the bank-method gateway
  // when one is selected (Paystack: its adapter calls Paystack's
  // GET /bank?country=ghana with the admin-set secret key), else the
  // active MoMo gateway (Yebeck lists the Ghana banks), else the
  // configured default when nothing is selected. A selected gateway
  // that is unregistered or cannot list banks refuses plainly — the
  // old behaviour read defaultProviderKey unconditionally, which went
  // stale the moment the admin flipped the gateway toggle after boot
  // and answered 501 not_supported on the live deployment even with a
  // bank-capable gateway selected. For NG there is no Nigeria gateway
  // live: only a registered Flutterwave adapter may answer, anything
  // else is a plain not_supported rather than a Ghana rail's error.
  // Public — the admin-set commission rates (migration 044), so the
  // homepage pricing, dashboards and checkout quote the rate now in
  // force instead of a hard-coded figure. Rates only, no secrets.
  // Read fresh per request; fail-soft to the seeded defaults
  // (1% collection / 5% withdrawal / 3% customer / 2% payout
  // platform) before the migration runs.
  if (req.method === 'GET' && path === '/v1/rates') {
    const sql = (cfg as any).sql;
    const rates = sql ? await getCommissionRates(sql) : DEFAULT_COMMISSION_RATES;
    return send(res, 200, {
      collection_bps: rates.collectionFeeBps,
      collection_percent: rates.collectionFeeBps / 100,
      withdrawal_bps: rates.withdrawalCommissionBps,
      withdrawal_percent: rates.withdrawalCommissionBps / 100,
      customer_bps: rates.customerFeeBps,
      customer_percent: rates.customerFeeBps / 100,
      payout_platform_bps: rates.payoutPlatformFeeBps,
      payout_platform_percent: rates.payoutPlatformFeeBps / 100,
      collection_fee_bps: rates.collectionFeeBps,
      collection_fee_percent: rates.collectionFeeBps / 100,
      withdrawal_commission_bps: rates.withdrawalCommissionBps,
      withdrawal_commission_percent: rates.withdrawalCommissionBps / 100,
      customer_fee_bps: rates.customerFeeBps,
      customer_fee_percent: rates.customerFeeBps / 100,
      payout_platform_fee_bps: rates.payoutPlatformFeeBps,
      payout_platform_fee_percent: rates.payoutPlatformFeeBps / 100,
    });
  }

  if (req.method === 'GET' && path === '/v1/banks') {
    const country = url.searchParams.get('country');
    if (country !== 'NG' && country !== 'GH') {
      return sendError(res, 400, 'invalid_country', 'country must be NG or GH.');
    }
    if (!cfg.providers || !cfg.defaultProviderKey) {
      return sendError(res, 501, 'not_configured', 'No payment provider configured.');
    }
    let providerKey: string;
    if (country === 'NG') {
      if (!cfg.providers.has('flutterwave')) {
        return sendError(res, 501, 'not_supported', 'Nigeria bank list is not available: no Nigeria gateway is live on this deployment.');
      }
      providerKey = 'flutterwave';
    } else {
      const sql = (cfg as any).sql;
      const methodGateways = sql
        ? await getMethodGateways(sql).catch(() => ({ cardGateway: null, bankGateway: null }))
        : { cardGateway: null, bankGateway: null };
      if (methodGateways.bankGateway === 'paystack') {
        // Lazy-ensure so keys saved after boot work without reload —
        // the same pattern charge creation uses. Admin-set keys only;
        // no keys means a plain refusal, never another gateway's list.
        if (!cfg.providers.has('paystack')) {
          await ensurePaystackProvider(
            { providers: cfg.providers, defaultProviderKey: cfg.defaultProviderKey, summary: [] },
            { sql, vault: cfg.vault ?? null },
          ).catch(() => undefined);
        }
        if (!cfg.providers.has('paystack')) {
          return sendError(res, 503, 'gateway_unavailable', 'Paystack is selected for bank payments but its keys are not saved yet. An admin must save them in Settings → Paystack. No other gateway was substituted.');
        }
        providerKey = 'paystack';
      } else {
        const activeGatewayKey = cfg.resolveActiveGatewayKey
          ? await cfg.resolveActiveGatewayKey().catch(() => null)
          : null;
        providerKey = activeGatewayKey ?? cfg.defaultProviderKey;
      }
    }
    const provider = cfg.providers.get(providerKey);
    if (!provider || !('listBanks' in provider) || typeof provider.listBanks !== 'function') {
      return sendError(res, 501, 'not_supported', 'Bank list is not available for the selected gateway. No other gateway was substituted.');
    }
    const result = await provider.listBanks(country, {
      correlationId: `banks-${country}-${Date.now()}`,
      log,
      recordAttempt: () => {},
    });
    if (!result.ok) {
      return sendError(res, 502, 'gateway_error', result.error.message);
    }
    return send(res, 200, { data: result.value });
  }

  if (!path.startsWith('/v1/')) {
    return sendError(res, 404, 'not_found', `No such endpoint: ${path}`);
  }

  // Auth and admin routes carry their OWN session-cookie
  // authentication, so they must be matched BEFORE the API-key
  // check below. Otherwise a browser that has never held an API
  // key gets "No Authorization header" when trying to sign in,
  // which is exactly backwards.
  if (cfg.authDeps && (path.startsWith('/v1/auth/') || path.startsWith('/v1/admin/'))) {
    const handled = await handleAuthRoutes(req, res, path, cfg.authDeps);
    if (handled) return;
  }

  // The dashboard API is cookie-authenticated, so it must also be
  // matched before the API-key check. A browser holds a session,
  // never a secret key.
  if (cfg.meDeps && path.startsWith('/v1/me')) {
    const handled = await handleMeRoutes(req, res, path, cfg.meDeps);
    if (handled) return;
  }

  // The ops API is token-authenticated (no session, no API key), so
  // it too must be matched before the API-key check below.
  if (cfg.opsDeps && path.startsWith('/v1/ops')) {
    const handled = await handleOpsRoutes(req, res, path, cfg.opsDeps);
    if (handled) return;
  }

  if (cfg.applyDeps && path.startsWith('/v1/apply')) {
    const handled = await handleApplyRoutes(req, res, path, cfg.applyDeps);
    if (handled) return;
  }

  // The public refund endpoints are capability-authenticated (the
  // BluPay reference + the paying number verify the request; the
  // rfd_ id is the status capability), so they too are matched
  // before the API-key check.
  if (cfg.refundDeps && path.startsWith('/v1/refunds')) {
    const handled = await handleRefundRoutes(req, res, path, {
      ...cfg.refundDeps,
      readBody: (r) => readBody(r, MAX_BODY_BYTES),
    });
    if (handled) return;
  }

  // Public OTP validate route - authenticated by client_secret
  const publicValidateMatch = /^\/v1\/checkout\/([A-Za-z0-9_]+)\/validate$/.exec(path);
  if (req.method === 'POST' && publicValidateMatch) {
    const url = new URL(req.url ?? '/', `http://localhost`);
    const cs = url.searchParams.get('cs');
    if (!cs) return sendError(res, 401, 'client_secret_required', 'Pass ?cs=cs_... in the URL.');

    // FIXED: this used to always resolve `cfg.defaultProviderKey` — the
    // GLOBAL default — rather than whichever gateway actually handled THIS
    // charge. That's silently wrong the moment two charges route to two
    // different gateways, which is the entire point of routing at all: an
    // OTP for a charge that landed on gateway B would get validated against
    // gateway A's adapter instead. See findIntentWithHandlingProvider().
    const resolved = await cfg.payments.findIntentWithHandlingProvider(publicValidateMatch[1], cs);
    if (!resolved) return sendError(res, 404, 'not_found', 'No payment intent found, or it has no provider attempt yet to validate against.');

    let body: { otp?: string; flw_ref?: string; provider_ref?: string };
    try {
      body = JSON.parse(await readBody(req, MAX_BODY_BYTES)) as { otp?: string; flw_ref?: string; provider_ref?: string };
    } catch {
      return sendError(res, 400, 'invalid_json', 'Request body is not valid JSON.');
    }
    if (!body.otp) return sendError(res, 400, 'otp_required', 'otp is required.');

    // `flw_ref` accepted for backwards compatibility with any existing
    // Flutterwave-specific frontend code; `provider_ref` is the generic name
    // going forward, and either way we now trust the SERVER-resolved
    // provider_ref from the actual attempt row over anything the client
    // sends, rather than requiring the client to know or supply it at all.
    const clientSuppliedRef = body.provider_ref ?? body.flw_ref;
    if (clientSuppliedRef && clientSuppliedRef !== resolved.providerRef) {
      log('warn', 'OTP validate: client-supplied provider ref does not match the server-recorded one — using the server-recorded one', {
        intentId: resolved.intentId, clientSuppliedRef, serverRef: resolved.providerRef,
      });
    }

    const provider = cfg.providers.get(resolved.providerKey);
    if (!provider) {
      return sendError(res, 501, 'not_supported', `No adapter registered for provider '${resolved.providerKey}'.`);
    }
    if (!('validateOtp' in provider)) {
      // CONFIRMED case right now: Moolre. Its official Postman collection
      // documents no OTP-submission endpoint at all — see
      // packages/providers/moolre/v1/index.ts header, open item #1. Money
      // already collected by the gateway is NOT at risk from this 501 — the
      // charge simply stays at `requires_action`/`unknown` and the poller
      // keeps re-checking; nothing here can double-charge or lose track of
      // it. But it does mean the customer's flow cannot complete via this
      // API until that endpoint is confirmed with Moolre support and
      // validateOtp() is implemented for that adapter.
      return sendError(res, 501, 'not_supported', `OTP validation is not implemented for provider '${resolved.providerKey}'.`);
    }
    // For Moolre: OTP handling is two calls (verify, then trigger), and
    // both need the original request's parameters, packed as JSON into
    // next_action.hint at initiation time. Parse and pass them as ctx.meta.
    const storedNextAction = resolved.nextAction as { type?: string; hint?: string } | null;
    const moolreOtpMeta =
      storedNextAction?.type === 'submit_otp' && storedNextAction.hint
        ? (() => { try { return JSON.parse(storedNextAction.hint); } catch { return undefined; } })()
        : undefined;

    const providerCtx: ProviderContext = {
      correlationId: publicValidateMatch[1],
      log,
      recordAttempt: () => {},
      ...(moolreOtpMeta ? { meta: moolreOtpMeta } : {}),
    };
    const result = await (provider as any).validateOtp(resolved.providerRef, body.otp, providerCtx);
    if (!result.ok) return sendError(res, 402, 'otp_invalid', result.error.message);

    // CRITICAL: Moolre's OTP flow is two calls — verify, then trigger — and
    // the trigger call can return a DIFFERENT providerRef than the one
    // captured when the OTP was first requested. If that new reference is
    // never saved, the status poller keeps checking the OLD reference
    // forever, which never resolves — the charge sits at unknown/processing
    // permanently even though the real payment (under the new reference)
    // may actually go on to succeed. This is what "paid but never credited"
    // looks like from the merchant's side. Persist it here.
    if (result.value.providerRef && result.value.providerRef !== resolved.providerRef) {
      try {
        await cfg.payments.updateAttemptProviderRef(resolved.chargeId, result.value.providerRef);
        log('info', 'stored gateway-issued provider_ref after OTP validation', {
          intentId: resolved.intentId,
          providerKey: resolved.providerKey,
          ours: resolved.providerRef,
          theirs: result.value.providerRef,
        });
      } catch (err) {
        log('error', 'FAILED to store gateway provider_ref after OTP validation — this charge cannot be auto-reconciled', {
          intentId: resolved.intentId,
          providerKey: resolved.providerKey,
          theirs: result.value.providerRef,
          error: String(err),
        });
      }
    }

    if (result.value.nextAction) {
      cfg.payments.updateIntentNextAction(resolved.intentId, result.value.nextAction).catch(() => {});
    }
    return send(res, 200, { status: 'requires_action', next_action: result.value.nextAction });
  }

  // Public Yebeck checkout route — authenticated by client_secret, not API key
  // POST /v1/checkout/:id/yebeck?cs=cs_...
  // Body: { phone: string, network: "MTN" | "TELECEL" | "AIRTELTIGO" }
  //
  // Step 1 of the direct MoMo flow (owner order, 2026-11-27 — Yebeck
  // replaces the Payteller hosted checkout, removed entirely): verify
  // the payer's number against Yebeck (POST /account-name) and bind
  // the phone + network + the registered account name to the intent,
  // server-side. NOTHING is charged and no prompt is sent here — the
  // checkout page shows the registered name on a consent screen, and
  // only the payer's confirm calls POST /momo, which sends the prompt.
  // A lookup that finds no account, answers without a name, or
  // cannot run (gateway down, no adapter) fails OPEN with
  // account_name null — the prompt itself is the final check, and
  // a dead number simply never approves it. The lookup never
  // refuses (owner order, 2026-11-27, commit 4b00f0a).
  // The payer never sees the gateway's name anywhere in this flow.
  //
  // Idempotent: a repeat call on an intent that already carries a
  // stored yebeck_ready next_action returns the stored details (200),
  // never a second lookup. A succeeded charge, or a live prompt,
  // reports its current state the same way.
  const yebeckInitiateMatch = /^\/v1\/checkout\/([A-Za-z0-9_]+)\/yebeck$/.exec(path);
  if (req.method === 'POST' && yebeckInitiateMatch) {
    const ybPublicId = yebeckInitiateMatch[1];
    const ybUrl = new URL(req.url ?? '/', 'http://localhost');
    const ybCs = ybUrl.searchParams.get('cs');
    if (!ybCs) return sendError(res, 401, 'client_secret_required', 'Pass ?cs=cs_... in the URL.');

    const ybIntent = await cfg.payments.findIntentByPublicIdAndSecret(ybPublicId, ybCs);
    if (!ybIntent) return sendError(res, 404, 'not_found', 'No payment intent found.');

    // A null body is a valid empty body: several callers POST here
    // with no body at all (the test page's Steps 2–3, and the
    // checkout page's stored-contact auto-verify — owner order
    // 2026-11-27), and JSON.parse('') throws, which used to surface
    // as 400 invalid_json before any field was even looked at.
    // Empty/whitespace-only reads as {} — the missing fields are
    // then resolved from the stored intent contact below, or refused
    // with the usual phone_required / invalid_network. Malformed
    // non-empty JSON still 400s as invalid_json.
    let ybBody: { phone?: string; network?: string };
    try {
      ybBody = (await readJsonBodyOrEmpty(req)) as { phone?: string; network?: string };
    } catch {
      return sendError(res, 400, 'invalid_json', 'Request body is not valid JSON.');
    }
    // The intent already knows its payer: POST /v1/payment_intents
    // stores customer_msisdn + network on the payment_intents row.
    // A call that omits either field falls back to the stored
    // values, so an empty-body call verifies the number the intent
    // was created with — this is what lets the hosted checkout page
    // auto-verify on load (direct MoMo push by default) and what
    // makes the test page's Steps 2–3 work when they send no body.
    // No stored contact (an intent created without a customer
    // phone) still refuses with phone_required below.
    const ybStoredContact = await readStoredIntentContact(cfg, ybPublicId);
    if (!ybBody.phone && ybStoredContact?.phone) ybBody.phone = ybStoredContact.phone;
    if (!ybBody.network && ybStoredContact?.network) ybBody.network = ybStoredContact.network;
    if (!ybBody.phone) return sendError(res, 400, 'phone_required', 'phone is required.');
    if (!ybBody.network || !['MTN', 'TELECEL', 'AIRTELTIGO'].includes(ybBody.network)) {
      return sendError(res, 400, 'invalid_network', 'network must be MTN, TELECEL or AIRTELTIGO.');
    }

    const ybCharge = await cfg.payments.findChargeByPublicId(ybPublicId.replace(/^pi_/, 'chg_'));
    if (!ybCharge) return sendError(res, 404, 'not_found', 'No charge found.');

    // A stored yebeck_ready action means step 1 already ran: return
    // it verbatim (200), never a second lookup.
    const ybStored = (ybCharge.nextAction ?? null) as { type?: string; phone?: string; network?: string; account_name?: string | null } | null;
    if (ybStored?.type === 'yebeck_ready') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      return send(res, 200, {
        status: ybCharge.status,
        phone: ybStored.phone ?? ybBody.phone,
        network: ybStored.network ?? ybBody.network,
        account_name: ybStored.account_name ?? null,
        amount_minor: Number(ybCharge.amountMinor),
        currency: ybCharge.currency,
        next_action: ybStored,
      });
    }

    // Same never-re-initiate guard as the momo route: a succeeded
    // charge reports success, a live prompt reports its in-flight
    // state. Only a charge with no prompt yet reaches the lookup.
    const ybAttemptLive =
      ybCharge.status === 'requires_action' || ybCharge.status === 'processing' ||
      ybCharge.status === 'unknown' || ybCharge.status === 'manual_review';
    if (ybCharge.status === 'succeeded' || ybAttemptLive) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      return send(res, 200, {
        status: ybCharge.status,
        next_action: ybCharge.nextAction ?? null,
        intentId: ybPublicId,
        clientSecret: ybCs,
      });
    }
    if (ybCharge.status === 'expired') {
      return sendError(res, 410, 'checkout_expired', 'This checkout has expired. Create a new payment and try again.');
    }
    const ybMethodRefusal = await merchantMethodRefusal((cfg as any).sql, ybIntent.merchantId, 'mobile_money');
    if (ybMethodRefusal) return sendError(res, 503, 'method_disabled', ybMethodRefusal);

    // Resolve Yebeck as the gateway: lazy-ensure the adapter from
    // current credentials (admin settings or env) so keys saved after
    // boot work even if nobody pressed reload. Then the toggle: an
    // active gateway naming another rail means Yebeck is not the
    // live gateway, and this endpoint must not verify numbers on it.
    // An unset toggle (null) allows it when configured — the same
    // fail-soft posture as the rest of the routing.
    let ybProvider = cfg.providers.get('yebeck');
    if (!ybProvider) {
      await ensureYebeckProvider(
        { providers: cfg.providers, defaultProviderKey: cfg.defaultProviderKey, summary: [] },
        { sql: (cfg as any).sql, vault: cfg.vault ?? null },
      ).catch(() => undefined);
      ybProvider = cfg.providers.get('yebeck');
    }
    const ybActive = cfg.resolveActiveGatewayKey
      ? await cfg.resolveActiveGatewayKey().catch(() => null)
      : null;
    if (!ybProvider || (ybActive !== null && ybActive !== 'yebeck')) {
      return sendError(
        res, 503, 'yebeck_unavailable',
        !ybProvider
          ? 'Yebeck is not configured. An admin must save its credentials in the admin console and set the active gateway to Yebeck.'
          : 'Yebeck is configured, but the active gateway is not Yebeck.',
      );
    }

    // Account-name lookup (Yebeck POST /account-name), via the
    // adapter's lookupAccountName when it exposes one. FAIL OPEN,
    // always (owner order 2026-11-27, PERMANENT): a lookup that
    // finds no name — Yebeck 422, or a 2xx that names nobody —
    // returns 201 with account_name null instead of refusing.
    // The lookup must never block a payment: the checkout page's
    // auto-verify hard-stops on a 422, so a refusal here is a
    // refused payment. The prompt is the final check — a dead
    // number simply never approves it. The two no-name outcomes
    // are logged distinctly so the next one is diagnosable.
    //
    // Raced against YEBECK_LOOKUP_DEADLINE_MS (owner order
    // 2026-11-29): a lookup that misses the deadline fails open
    // the same way, with account_name null — the payer goes
    // straight to consent instead of waiting up to the adapter's
    // 15s timeout for an advisory name. The late answer is
    // discarded: the lookup is a pure read, so dropping it
    // changes nothing downstream.
    let ybAccountName: string | null = null;
    const ybLookup = (ybProvider as unknown as {
      lookupAccountName?: (input: { type: 'momo' | 'bank'; network?: 'mtn' | 'telecel' | 'at'; bankCode?: string; accountNumber: string }) => Promise<string | null>;
    }).lookupAccountName;
    if (typeof ybLookup === 'function') {
      const ybDeadlineMs = cfg.yebeckLookupDeadlineMs ?? YEBECK_LOOKUP_DEADLINE_MS;
      // Capture the narrowed phone/network: the lookup runs
      // inside a closure, where the earlier field checks no
      // longer narrow ybBody's optional fields.
      const ybPhone = ybBody.phone;
      const ybNetwork = ybBody.network;
      // Settle the lookup into a never-rejecting outcome so the
      // race loser can never surface as an unhandled rejection.
      // The async wrapper also catches a synchronous throw from
      // the adapter itself.
      const ybLookupOutcome = (async () => {
        try {
          const name = await ybLookup({
            type: 'momo',
            network: ybNetwork === 'MTN' ? 'mtn' : ybNetwork === 'TELECEL' ? 'telecel' : 'at',
            accountNumber: ybPhone,
          });
          return { done: true as const, name };
        } catch (err: unknown) {
          return { done: true as const, err };
        }
      })();
      let ybTimer: ReturnType<typeof setTimeout> | undefined;
      const ybDeadline = new Promise<{ done: false }>((resolve) => {
        ybTimer = setTimeout(() => resolve({ done: false as const }), ybDeadlineMs);
      });
      const ybOutcome = await Promise.race([ybLookupOutcome, ybDeadline]);
      if (ybTimer) clearTimeout(ybTimer);
      if (!ybOutcome.done) {
        log('warn', 'yebeck account lookup too slow — proceeding without a verified name', {
          chargeId: ybCharge.publicId, deadlineMs: ybDeadlineMs,
        });
        ybAccountName = null;
      } else if ('err' in ybOutcome) {
        // Transport/timeout: the lookup could not run. Fail OPEN
        // with a null name — the prompt is the final check, and a
        // dead number simply never approves it.
        log('warn', 'yebeck account lookup failed — proceeding without a verified name', {
          chargeId: ybCharge.publicId, error: String(ybOutcome.err),
        });
        ybAccountName = null;
      } else {
        const ybRawName = ybOutcome.name;
        if (ybRawName === null) {
          log('warn', 'yebeck account lookup: no account (422) — proceeding without a verified name', {
            chargeId: ybCharge.publicId,
          });
        } else if (!ybRawName.trim()) {
          log('warn', 'yebeck account lookup: answered with no name — proceeding without a verified name', {
            chargeId: ybCharge.publicId,
          });
        }
        ybAccountName = ybRawName && ybRawName.trim() ? ybRawName.trim() : null;
      }
    }

    // Bind the payer's details server-side, in the intent's
    // next_action — the existing server-side store for provider
    // next-step state. POST /momo reads it back, so the phone and
    // network never have to be trusted from the frontend alone.
    // The charge stays 'created' until the prompt is actually sent.
    const ybStoredNextAction = {
      type: 'yebeck_ready',
      phone: ybBody.phone,
      network: ybBody.network,
      account_name: ybAccountName,
    };
    await cfg.payments.updateIntentNextAction(ybIntent.intentId, ybStoredNextAction).catch(() => {});

    res.setHeader('Access-Control-Allow-Origin', '*');
    return send(res, 201, {
      status: 'created',
      phone: ybBody.phone,
      network: ybBody.network,
      account_name: ybAccountName,
      amount_minor: Number(ybCharge.amountMinor),
      amount: toDecimalString({ amount: BigInt(ybCharge.amountMinor), currency: ybCharge.currency as 'GHS' | 'NGN' }),
      currency: ybCharge.currency,
      next_action: ybStoredNextAction,
    });
  }

  // Public MoMo initiate route — authenticated by client_secret, not API key
  // POST /v1/checkout/:id/momo?cs=cs_...
  // Body: { phone: string; network: string }
  // Initiates a MoMo collection for an existing checkout intent.
  // No merchant API key needed — client_secret proves ownership.
  const momoInitiateMatch = /^\/v1\/checkout\/([A-Za-z0-9_]+)\/momo$/.exec(path);
  if (req.method === 'POST' && momoInitiateMatch) {
    const momoPublicId = momoInitiateMatch[1];
    const momoUrl = new URL(req.url ?? '/', 'http://localhost');
    const momoCs  = momoUrl.searchParams.get('cs');
    if (!momoCs) return sendError(res, 401, 'client_secret_required', 'Pass ?cs=cs_... in the URL.');

    const intent = await cfg.payments.findIntentByPublicIdAndSecret(momoPublicId, momoCs);
    if (!intent) return sendError(res, 404, 'not_found', 'No payment intent found.');

    // Same empty-body tolerance as /yebeck above: a POST with no
    // body at all (the test page's Step 3) reads as {}, and the
    // stored yebeck_ready binding below supplies the phone and
    // network. Without a stored binding and without a body this
    // still refuses with phone_required — the tolerance alone never
    // invents a number to prompt.
    let momoBody: { phone?: string; network?: string; email?: string };
    try {
      momoBody = (await readJsonBodyOrEmpty(req)) as { phone?: string; network?: string; email?: string };
    } catch {
      return sendError(res, 400, 'invalid_json', 'Request body is not valid JSON.');
    }

    // Fetch the charge to get amount, currency, reference, description
    const charge = await cfg.payments.findChargeByPublicId(momoPublicId.replace(/^pi_/, 'chg_'));
    if (!charge) return sendError(res, 404, 'not_found', 'No charge found.');

    // The /yebeck step binds the payer's phone + network server-side
    // (next_action type 'yebeck_ready'): the confirm call may carry
    // them again, but the stored values are the fallback — never
    // trust the frontend alone for the number that gets prompted.
    const momoStored = (charge.nextAction ?? null) as { type?: string; phone?: string; network?: string } | null;
    const momoPhone = momoBody.phone ?? (momoStored?.type === 'yebeck_ready' ? momoStored.phone : undefined);
    const momoNetwork = momoBody.network ?? (momoStored?.type === 'yebeck_ready' ? momoStored.network : undefined);

    if (!momoPhone) return sendError(res, 400, 'phone_required', 'phone is required.');
    if (!momoNetwork || !['MTN', 'TELECEL', 'AIRTELTIGO'].includes(momoNetwork)) {
      return sendError(res, 400, 'invalid_network', 'network must be MTN, TELECEL or AIRTELTIGO.');
    }
    // From here on the effective values are used, not the raw body.
    momoBody = { phone: momoPhone, network: momoNetwork, email: momoBody.email };

    // NEVER re-initiate over a live or settled attempt (bug fix,
    // 2026-10-08). Re-initiating used to mint a second prompt and
    // REWRITE the charge's only provider_attempt ref to it: a
    // customer who then approved the FIRST prompt paid a reference
    // no charge pointed at any more — the money settled at the
    // gateway, the charge tracked the unpaid second prompt, failed,
    // and the checkout page told a customer who had paid "Payment
    // not completed". So:
    //   succeeded            → report the success, send nothing.
    //   attempt in flight    → return the in-flight state; the page
    //     (requires_action /     shows the original prompt's await
    //      processing /          screen. A 'created' charge counts as
    //      unknown /             in flight only if a next_action was
    //      manual_review, or     already recorded (proof a prompt
    //      created with a        went out).
    //      recorded next_action)
    //   terminal-dead        → re-initiation is the legitimate retry
    //     (failed / expired /    and falls through.
    //      reversed)
    // A stored 'yebeck_ready' action is NOT a live prompt — it is
    // the /yebeck step's binding, and this call is what sends the
    // prompt. Every other stored next_action on a 'created' charge
    // still counts as in flight, exactly as before.
    const momoStoredType = (charge.nextAction as { type?: string } | null)?.type;
    const attemptLive =
      charge.status === 'requires_action' || charge.status === 'processing' ||
      charge.status === 'unknown' || charge.status === 'manual_review' ||
      (charge.status === 'created' && charge.nextAction != null && momoStoredType !== 'yebeck_ready');
    if (charge.status === 'succeeded') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      return send(res, 200, {
        status: charge.status,
        next_action: charge.nextAction ?? null,
        intentId: momoPublicId,
        clientSecret: momoCs,
      });
    }
    if (attemptLive) {
      // A prompt already on the handset: 409, poll instead — never
      // a second prompt, never a second charge.
      if (momoStoredType === 'await_prompt') {
        return sendError(res, 409, 'already_submitted', 'A payment prompt is already waiting on this number. Approve it on your phone, or wait for it to expire.');
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      return send(res, 200, {
        status: charge.status,
        next_action: charge.nextAction ?? null,
        intentId: momoPublicId,
        clientSecret: momoCs,
      });
    }
    if (charge.status === 'expired') {
      return sendError(res, 410, 'checkout_expired', 'This checkout has expired. Create a new payment and try again.');
    }
    const momoMethodRefusal = await merchantMethodRefusal((cfg as any).sql, intent.merchantId, 'mobile_money');
    if (momoMethodRefusal) return sendError(res, 503, 'method_disabled', momoMethodRefusal);

    // Route through the SELECTED MoMo gateway, resolved per
    // request (migration 043): the active gateway when set —
    // Paystack selected means the direct MoMo push goes through
    // Paystack, and if its keys/toggle are missing the method is
    // disabled plainly, never silently substituted. Unset toggle
    // keeps the historical default.
    const momoActive = cfg.resolveActiveGatewayKey
      ? await cfg.resolveActiveGatewayKey().catch(() => null)
      : null;
    let provider = cfg.providers.get(cfg.defaultProviderKey);
    if (momoActive === 'paystack') {
      if (!cfg.providers.has('paystack')) {
        await ensurePaystackProvider(
          { providers: cfg.providers, defaultProviderKey: cfg.defaultProviderKey, summary: [] },
          { sql: (cfg as any).sql, vault: cfg.vault ?? null },
        ).catch(() => undefined);
      }
      const momoToggles = (cfg as any).sql
        ? await getPaystackToggles((cfg as any).sql).catch(() => ({ momoEnabled: true, cardEnabled: true, bankEnabled: true, payoutsEnabled: true }))
        : { momoEnabled: true, cardEnabled: true, bankEnabled: true, payoutsEnabled: true };
      if (!momoToggles.momoEnabled) {
        return sendError(res, 503, 'gateway_unavailable', 'MoMo payments via Paystack are switched off. No other gateway was substituted.');
      }
      provider = cfg.providers.get('paystack');
      if (!provider) {
        return sendError(res, 503, 'gateway_unavailable', 'Paystack is selected but its keys are not saved yet. No other gateway was substituted.');
      }
      log('info', '[PM-PAYSTACK] direct MoMo push from checkout', { chargeId: charge.publicId, network: momoBody.network });
    } else if (momoActive && cfg.providers.has(momoActive)) {
      provider = cfg.providers.get(momoActive);
    }
    if (!provider) return sendError(res, 503, 'gateway_unavailable', 'No payment gateway available.');

    const newRef    = `${charge.reference}-momo-${Date.now()}`;
    const momoCtx: ProviderContext = {
      correlationId: momoPublicId,
      log,
      // Record the attempt for real (owner order 2026-11-27): this
      // used to be a no-op, so the Yebeck request and response for a
      // checkout initiation were discarded — a failed initiation left
      // no row in provider_attempts and no line in the log, and the
      // exact Yebeck response was unrecoverable. Fire and forget: a
      // failure to record must not fail the payment (same pattern as
      // the callback worker).
      recordAttempt: (rec) => {
        void cfg.payments
          .recordAttempt({
            chargeId: charge.id,
            merchantId: charge.merchantId,
            mode: charge.mode,
            providerKey: rec.providerKey,
            adapterVersion: rec.adapterVersion,
            attemptNumber: rec.attemptNumber,
            operation: rec.operation,
            providerRef: rec.providerRef,
            httpStatus: rec.httpStatus,
            latencyMs: rec.latencyMs,
            outcome: rec.outcome,
            requestBody: rec.requestBody,
            responseBody: rec.responseBody,
          })
          .catch(() => {});
      },
      // See createPaymentIntent: internal merchant id for adapters that
      // mirror it into provider metadata.
      meta: { merchantId: charge.merchantId },
    };

    const callbackBaseUrl = (cfg as any).callbackBaseUrl as string;

    // Fetch description from payment_intents (not on ChargeRow)
    let intentDescription = 'Payment';
    try {
      const sql = (cfg as any).sql;
      const rows = await sql`SELECT description FROM payment_intents WHERE id = ${charge.intentId}::uuid LIMIT 1` as Array<{ description: string | null }>;
      intentDescription = rows[0]?.description ?? 'Payment';
    } catch { /* use default */ }

    const result = await provider.initiateCollection(
      {
        chargeId:       charge.publicId,
        idempotencyKey: newRef,
        amount:         { amount: BigInt(charge.amountMinor), currency: charge.currency as 'GHS' | 'NGN' },
        method:         'mobile_money',
        network:        momoBody.network as 'MTN' | 'TELECEL' | 'AIRTELTIGO',
        reference:      newRef,
        description:    intentDescription,
        customer:       { msisdn: momoBody.phone, email: momoBody.email },
        callbackUrl:    `${callbackBaseUrl}/provider/${provider.key}/callback`,
        returnUrl:      undefined,
        metadata:       {},
      },
      momoCtx,
    );

    if (!result.ok) {
      // A failed initiation MUST leave a clear error line in the api
      // log (owner order 2026-11-27): this used to return the 402
      // silently, so a GH₵10 ZentraPay deposit failing at initiation
      // showed nothing as an error in the Railway log. The Yebeck
      // body is redacted (phones masked) — the full redacted
      // request/response also lands in provider_attempts now.
      log('error', 'checkout initiation rejected by provider', {
        chargeId: charge.publicId,
        intentId: momoPublicId,
        merchantId: charge.merchantId,
        amountMinor: Number(charge.amountMinor),
        currency: charge.currency,
        network: momoBody.network,
        phone: maskPhone(momoBody.phone ?? ''),
        provider: provider.key,
        code: result.error.code,
        message: result.error.message,
        httpStatus: result.error.httpStatus,
        providerCode: result.error.providerCode,
        yebeckBody: redact(result.error.raw),
      });
      return sendError(res, 402, 'payment_failed', result.error.message);
    }

    // Persist the new provider ref as a NEW attempt row — never by
    // overwriting the previous attempt (owner fix, 2026-10-20). The
    // previous prompt's ref must keep resolving to this charge: if
    // the customer approves that old prompt late, its callback has to
    // find this charge, not land as orphaned money. (The guard above
    // already refuses re-initiation over a LIVE attempt; this covers
    // the terminal-dead retry, whose predecessor prompt can still be
    // sitting unexpired in the telco's queue.)
    await cfg.payments.appendAttemptProviderRef({
      chargeId: charge.id,
      merchantId: charge.merchantId,
      mode: charge.mode,
      providerKey: provider.key,
      adapterVersion: provider.version,
      providerRef: result.value.providerRef,
    }).catch(() => {});
    if (result.value.nextAction) {
      await cfg.payments.updateIntentNextAction(intent.intentId, result.value.nextAction).catch(() => {});
    }

    // Move the charge out of 'created' now the prompt is sent:
    // 'created → succeeded' is an ILLEGAL transition (both the
    // app table and the DB trigger refuse it), so a charge left
    // 'created' could never settle — the poller would catch the
    // refusal as "already resolved" and the customer would pay
    // without ever being credited. 'processing' is the legal
    // middle state (created → processing → succeeded). The old
    // Payteller direct-submit did exactly this. Non-fatal on
    // failure: a terminal-dead retry ('failed') cannot move at
    // all, and the prompt is already live.
    try {
      await cfg.payments.updateChargeStatus(charge.id, 'processing');
    } catch (err) {
      log('warn', 'failed to move charge to processing after prompt sent (non-fatal)', {
        chargeId: charge.publicId, error: String(err),
      });
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    return send(res, 201, {
      status:      result.value.status,
      next_action: result.value.nextAction ?? null,
    });
  }

  // Public Paystack hosted-checkout route — card / bank.
  // POST /v1/checkout/:id/paystack?cs=cs_...
  // Body: { method: "card" | "bank", email: string }
  // Initializes Paystack hosted checkout pinned to the chosen
  // channel and returns the authorization_url to redirect to.
  // Card/bank details are entered on Paystack's page, never here.
  // Return from that page is not proof of payment — the checkout
  // poll (verify re-query) and the webhook settle it, credit once.
  const paystackInitiateMatch = /^\/v1\/checkout\/([A-Za-z0-9_]+)\/paystack$/.exec(path);
  if (req.method === 'POST' && paystackInitiateMatch) {
    const psPublicId = paystackInitiateMatch[1];
    const psUrl = new URL(req.url ?? '/', 'http://localhost');
    const psCs = psUrl.searchParams.get('cs');
    if (!psCs) return sendError(res, 401, 'client_secret_required', 'Pass ?cs=cs_... in the URL.');
    const psIntent = await cfg.payments.findIntentByPublicIdAndSecret(psPublicId, psCs);
    if (!psIntent) return sendError(res, 404, 'not_found', 'No payment intent found.');
    let psBody: { method?: string; email?: string };
    try {
      psBody = (await readJsonBodyOrEmpty(req)) as { method?: string; email?: string };
    } catch {
      return sendError(res, 400, 'invalid_json', 'Request body is not valid JSON.');
    }
    const psMethod = psBody.method === 'bank' ? 'bank_transfer' : psBody.method;
    if (psMethod !== 'card' && psMethod !== 'bank_transfer') {
      return sendError(res, 400, 'invalid_method', 'method must be card or bank.');
    }
    const psEmail = String(psBody.email ?? '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(psEmail)) {
      return sendError(res, 400, 'email_required', 'Enter your email for the receipt.');
    }
    const psCharge = await cfg.payments.findChargeByPublicId(psPublicId.replace(/^pi_/, 'chg_'));
    if (!psCharge) return sendError(res, 404, 'not_found', 'No charge found.');
    if (psCharge.status === 'succeeded') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      return send(res, 200, { status: psCharge.status, next_action: psCharge.nextAction ?? null });
    }
    const psStoredType = (psCharge.nextAction as { type?: string; url?: string } | null)?.type;
    if ((psCharge.status === 'processing' || psCharge.status === 'requires_action') && psStoredType === 'redirect') {
      // Hosted page already initialized: hand back the same URL,
      // never initialize a second transaction over a live one.
      res.setHeader('Access-Control-Allow-Origin', '*');
      return send(res, 200, { status: psCharge.status, next_action: psCharge.nextAction ?? null });
    }
    if (psCharge.status === 'expired') {
      return sendError(res, 410, 'checkout_expired', 'This checkout has expired. Create a new payment and try again.');
    }
    const psMethodRefusal = await merchantMethodRefusal((cfg as any).sql, psIntent.merchantId, psMethod);
    if (psMethodRefusal) return sendError(res, 503, 'method_disabled', psMethodRefusal);
    // Selected = active, never substituted.
    const psSql = (cfg as any).sql;
    const psGateways = psSql
      ? await getMethodGateways(psSql).catch(() => ({ cardGateway: null, bankGateway: null }))
      : { cardGateway: null, bankGateway: null };
    const psSelected = psMethod === 'card' ? psGateways.cardGateway : psGateways.bankGateway;
    const psLabel = psMethod === 'card' ? 'Card' : 'Bank';
    if (psSelected !== 'paystack') {
      return sendError(res, 503, 'gateway_unavailable', `${psLabel} payments are not enabled yet.`);
    }
    if (!cfg.providers.has('paystack')) {
      await ensurePaystackProvider(
        { providers: cfg.providers, defaultProviderKey: cfg.defaultProviderKey, summary: [] },
        { sql: psSql, vault: cfg.vault ?? null },
      ).catch(() => undefined);
    }
    const psProvider = cfg.providers.get('paystack');
    if (!psProvider) {
      return sendError(res, 503, 'gateway_unavailable', 'Paystack is selected but its keys are not saved yet. No other gateway was substituted.');
    }
    const psToggles = psSql
      ? await getPaystackToggles(psSql).catch(() => ({ momoEnabled: true, cardEnabled: true, bankEnabled: true, payoutsEnabled: true }))
      : { momoEnabled: true, cardEnabled: true, bankEnabled: true, payoutsEnabled: true };
    if (psMethod === 'card' ? !psToggles.cardEnabled : !psToggles.bankEnabled) {
      return sendError(res, 503, 'gateway_unavailable', `${psLabel} payments via Paystack are switched off. No other gateway was substituted.`);
    }
    let psDescription = 'Payment';
    let psReturnUrl: string | undefined;
    try {
      const rows = await psSql`SELECT description, return_url FROM payment_intents WHERE id = ${psCharge.intentId}::uuid LIMIT 1` as Array<{ description: string | null; return_url: string | null }>;
      psDescription = rows[0]?.description ?? 'Payment';
      psReturnUrl = rows[0]?.return_url ?? undefined;
    } catch { /* defaults stand */ }
    const psRef = `${psCharge.reference}-${psMethod === 'card' ? 'card' : 'bank'}-${Date.now()}`;
    const psCtx: ProviderContext = {
      correlationId: psPublicId,
      log,
      recordAttempt: (rec) => {
        void cfg.payments.recordAttempt({
          chargeId: psCharge.id,
          merchantId: psCharge.merchantId,
          mode: psCharge.mode,
          providerKey: rec.providerKey,
          adapterVersion: rec.adapterVersion,
          attemptNumber: rec.attemptNumber,
          operation: rec.operation,
          providerRef: rec.providerRef,
          httpStatus: rec.httpStatus,
          latencyMs: rec.latencyMs,
          outcome: rec.outcome,
          requestBody: rec.requestBody,
          responseBody: rec.responseBody,
        }).catch(() => {});
      },
      meta: { merchantId: psCharge.merchantId },
    };
    log('info', '[PM-PAYSTACK] hosted checkout requested from checkout page', {
      chargeId: psCharge.publicId, method: psMethod, amountMinor: Number(psCharge.amountMinor),
    });
    const psResult = await psProvider.initiateCollection({
      chargeId: psCharge.publicId,
      idempotencyKey: psRef,
      amount: { amount: BigInt(psCharge.amountMinor), currency: psCharge.currency as 'GHS' | 'NGN' },
      method: psMethod,
      reference: psRef,
      description: psDescription,
      customer: { email: psEmail },
      callbackUrl: `${cfg.callbackBaseUrl}/provider/paystack/callback`,
      returnUrl: psReturnUrl,
      metadata: {},
    }, psCtx);
    if (!psResult.ok) {
      log('error', '[PM-PAYSTACK] hosted checkout initialize rejected', {
        chargeId: psCharge.publicId, code: psResult.error.code, message: psResult.error.message,
      });
      // Provider failure verbatim.
      return sendError(res, 402, 'payment_failed', psResult.error.message);
    }
    await cfg.payments.appendAttemptProviderRef({
      chargeId: psCharge.id,
      merchantId: psCharge.merchantId,
      mode: psCharge.mode,
      providerKey: 'paystack',
      adapterVersion: psProvider.version,
      providerRef: psResult.value.providerRef,
    }).catch(() => {});
    if (psResult.value.nextAction) {
      await cfg.payments.updateIntentNextAction(psIntent.intentId, psResult.value.nextAction).catch(() => {});
    }
    try {
      await cfg.payments.updateChargeStatus(psCharge.id, 'processing');
    } catch (err) {
      log('warn', '[PM-PAYSTACK] failed to move charge to processing after initialize (non-fatal)', {
        chargeId: psCharge.publicId, error: String(err),
      });
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    return send(res, 201, {
      status: psResult.value.status,
      next_action: psResult.value.nextAction ?? null,
    });
  }

  // Public checkout route — authenticated by client_secret, not API key
  const checkoutMatch = /^\/v1\/checkout\/([A-Za-z0-9_]+)$/.exec(path);
  if (req.method === 'GET' && checkoutMatch) {
    return getCheckoutIntent(req, res, cfg, checkoutMatch[1]);
  }

  // Public payment-link routes — the slug is the capability, no API
  // key. Paying a link runs executeCreateIntent under the link's
  // merchant, so there is exactly one intent-creation path.
  if (path.startsWith('/v1/payment_links')) {
    const handled = await handlePaymentLinkRoutes(req, res, path, {
      sql: cfg.sql,
      log,
      readBody: (r) => readBody(r, MAX_BODY_BYTES),
      executeCreateIntent: (ctx, raw, idem) => executeCreateIntent(cfg, ctx, raw, idem, log),
      methods: async (merchantId: string) => {
        const sql = (cfg as any).sql;
        if (!sql) return { mobile_money: true, card: false, bank: false };
        const [gateways, toggles, active] = await Promise.all([
          getMethodGateways(sql).catch(() => ({ cardGateway: null, bankGateway: null })),
          getPaystackToggles(sql).catch(() => ({ momoEnabled: true, cardEnabled: true, bankEnabled: true, payoutsEnabled: true })),
          cfg.resolveActiveGatewayKey ? cfg.resolveActiveGatewayKey().catch(() => null) : Promise.resolve(null),
        ]);
        const paystackSelected = active === 'paystack' || gateways.cardGateway === 'paystack' || gateways.bankGateway === 'paystack';
        if (paystackSelected && !cfg.providers.has('paystack')) {
          await ensurePaystackProvider(
            { providers: cfg.providers, defaultProviderKey: cfg.defaultProviderKey, summary: [] },
            { sql, vault: cfg.vault ?? null },
          ).catch(() => undefined);
        }
        const paystackReady = cfg.providers.has('paystack');
        const platform = {
          mobile_money: active === 'paystack' ? paystackReady && toggles.momoEnabled : true,
          card: gateways.cardGateway === 'paystack' && paystackReady && toggles.cardEnabled,
          bank: gateways.bankGateway === 'paystack' && paystackReady && toggles.bankEnabled,
        };
        const merchant = await getMerchantPaymentMethods(sql, merchantId);
        return {
          ...combinePaymentMethods(platform, merchant),
          method_reasons: {
            mobile_money: !merchant.momo ? 'Turned off for this merchant.' : !platform.mobile_money ? 'Not available right now.' : null,
            card: !merchant.card ? 'Turned off for this merchant.' : !platform.card ? 'Not enabled yet.' : null,
            bank: !merchant.bank ? 'Turned off for this merchant.' : !platform.bank ? 'Not enabled yet.' : null,
          },
        };
      },
    });
    if (handled) return;
  }

  // ---- Authenticate -------------------------------------------------------

  const auth = await authenticateRequest(req, cfg, requiresSecretKey(req.method ?? 'GET'));
  if ('error' in auth) {
    return sendError(res, auth.status, auth.code, auth.message);
  }
  const ctx = auth.ctx;
  cfg.identity.touchApiKey(ctx.apiKeyId);

  // ---- Routes -------------------------------------------------------------

  if (req.method === 'POST' && path === '/v1/payment_intents') {
    return createPaymentIntent(req, res, cfg, ctx, log);
  }

  const intentMatch = /^\/v1\/payment_intents\/([A-Za-z0-9_]+)$/.exec(path);
  if (req.method === 'GET' && intentMatch) {
    return getPaymentIntent(res, cfg, ctx, intentMatch[1]);
  }

  if (req.method === 'POST' && path === '/v1/webhook_endpoints') {
    return createWebhookEndpoint(req, res, cfg, ctx);
  }

  const validateMatch = /^\/v1\/payment_intents\/([A-Za-z0-9_]+)\/validate$/.exec(path);
  if (req.method === 'POST' && validateMatch) {
    return validateOtp(req, res, cfg, ctx, validateMatch[1], log);
  }

  if (req.method === 'GET' && path === '/v1/account') {
    return send(res, 200, { merchant_id: ctx.merchantPublicId, mode: ctx.mode });
  }

  if (req.method === 'POST' && path === '/v1/verify-number') {
    return verifyNumber(req, res, cfg, ctx, log);
  }

  return sendError(res, 404, 'not_found', `No such endpoint: ${req.method} ${path}`);
}

/* ------------------------------------------------------------------ *
 * Authentication
 * ------------------------------------------------------------------ */

/** Publishable keys can read. Anything that moves money needs the secret key. */
function requiresSecretKey(method: string): boolean {
  return method !== 'GET';
}

async function authenticateRequest(
  req: IncomingMessage,
  cfg: ApiConfig,
  needSecret: boolean,
): Promise<{ ctx: AuthedRequest } | { error: true; status: number; code: string; message: string }> {
  const header = req.headers.authorization;
  const presented = header?.startsWith('Bearer ') ? header.slice(7).trim() : header?.trim();

  const parsed = presented ? parseApiKey(presented) : null;
  const found = parsed ? await cfg.identity.findApiKeyByPrefix(parsed.lookupPrefix) : null;

  // The pure decision logic lives in @primemarketpay/identity and is tested
  // exhaustively there; this is only the plumbing.
  const result = authenticate({
    presentedKey: presented,
    parse: parseApiKey,
    verify: verifyKeyHash,
    lookup: () =>
      found
        ? {
            key: { ...found.key, keyType: found.key.keyType, mode: found.key.mode },
            merchant: { id: found.merchant.id, publicId: found.merchant.publicId, status: found.merchant.status as MerchantStatus },
          }
        : null,
    requireSecretKey: needSecret,
  });

  if (!result.ok) {
    return {
      error: true,
      status: httpStatusFor(result.failure),
      code: result.failure.kind,
      message: result.failure.message,
    };
  }

  return {
    ctx: {
      merchantId: result.ctx.merchantId,
      merchantPublicId: result.ctx.merchantPublicId,
      mode: result.ctx.mode,
      apiKeyId: result.ctx.apiKeyId,
    },
  };
}

/* ------------------------------------------------------------------ *
 * POST /v1/verify-number
 * ------------------------------------------------------------------ */

/** Ghana prefix → network, same map the checkout page detects from. */
function detectNetworkFromPhone(phone: string): 'MTN' | 'TELECEL' | 'AIRTELTIGO' | null {
  const d = phone.replace(/\D/g, '');
  const local = d.startsWith('233') && d.length === 12 ? `0${d.slice(3)}` : d;
  const prefix = local.slice(0, 3);
  if (['024', '025', '053', '054', '055', '059'].includes(prefix)) return 'MTN';
  if (['020', '050'].includes(prefix)) return 'TELECEL';
  if (['026', '027', '056', '057'].includes(prefix)) return 'AIRTELTIGO';
  return null;
}

function formatAmountDisplay(amountMinor: bigint, currency: string): string {
  const symbol = currency === 'GHS' ? 'GH₵' : currency === 'NGN' ? '₦' : `${currency} `;
  const major = (amountMinor / 100n).toString();
  const minor = (amountMinor % 100n).toString().padStart(2, '0');
  return `${symbol}${major}.${minor}`;
}

interface VerifyNumberBody {
  phone?: unknown;
  network?: unknown;
  amount_minor?: unknown;
  currency?: unknown;
}

/**
 * POST /v1/verify-number — the explicit verify-first step (owner
 * order, 2026-10-31): a merchant checks that a customer's number
 * holds a live MoMo account BEFORE sending a prompt, and shows the
 * customer the amount they will pay. Only a `verified: true`
 * answer approves sending the prompt; `no_account` means do not
 * send it, and `unavailable` means the check itself could not run
 * (retry later — the prompt endpoint is unchanged and still sends
 * without any check).
 *
 * This endpoint never sends a prompt itself and never gates the
 * prompt endpoint: the 2026-10-30 removal of the automatic
 * pre-prompt gate stands. Verification here is opt-in per payment,
 * driven by the merchant.
 *
 * Quota note: each verification is a provider validation call
 * against the same BluPay daily quota as collections and payouts —
 * verify once per number (e.g. first payment) and reuse the result,
 * don't verify every payment.
 */
async function verifyNumber(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: ApiConfig,
  ctx: AuthedRequest,
  log: NonNullable<ApiConfig['log']>,
): Promise<void> {
  let raw: string;
  try {
    raw = await readBody(req, MAX_BODY_BYTES);
  } catch {
    return sendError(res, 413, 'payload_too_large', 'Request body too large.');
  }
  let body: VerifyNumberBody;
  try {
    body = JSON.parse(raw) as VerifyNumberBody;
  } catch {
    return sendError(res, 400, 'invalid_body', 'Request body must be valid JSON.');
  }
  const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
  if (!phone || phone.replace(/\D/g, '').length < 9) {
    return sendError(res, 400, 'invalid_phone', 'phone is required (a Ghana mobile money number).');
  }
  const networkRaw = typeof body.network === 'string' ? body.network.trim().toUpperCase() : '';
  const network = (['MTN', 'TELECEL', 'AIRTELTIGO'].includes(networkRaw)
    ? networkRaw
    : detectNetworkFromPhone(phone)) as 'MTN' | 'TELECEL' | 'AIRTELTIGO' | null;
  if (!network) {
    return sendError(res, 400, 'invalid_network', 'network is required (MTN, TELECEL or AIRTELTIGO) when it cannot be detected from the number.');
  }
  const currency = typeof body.currency === 'string' && body.currency.trim()
    ? body.currency.trim().toUpperCase()
    : 'GHS';
  let amountMinor: bigint | null = null;
  if (body.amount_minor !== undefined && body.amount_minor !== null) {
    if (typeof body.amount_minor !== 'number' || !Number.isInteger(body.amount_minor) || body.amount_minor <= 0) {
      return sendError(res, 400, 'invalid_amount', 'amount_minor must be a positive integer in minor units (pesewas for GHS).');
    }
    amountMinor = BigInt(body.amount_minor);
  }

  // The checker for the rail that will actually prompt: the active
  // gateway's checker when the active gateway is MojoPay or Yebeck,
  // else the explicit BluPay verification checker. A MojoPay/Yebeck
  // rail with no checker must NOT fall back to BluPay — that would
  // verify against the wrong rail.
  //
  // Yebeck (2026-11-27) publishes an account-name lookup (POST
  // /account-name), wired as the 'yebeck' checker in main.ts — so
  // verify-number works on the live Ghana rail, backed by the rail
  // that will actually prompt.
  let checker: AccountHolderCheck | undefined;
  let activeGateway: string | null = null;
  if (cfg.resolveActiveGatewayKey) {
    try {
      activeGateway = await cfg.resolveActiveGatewayKey();
    } catch { /* an active-gateway lookup must never block verification */ }
  }
  if (activeGateway === 'mojopay' || activeGateway === 'yebeck') {
    checker = cfg.accountHolderCheckForGateway?.(activeGateway);
  } else {
    checker = cfg.numberVerification;
  }
  if (!checker) {
    return sendError(res, 501, 'number_verification_unavailable', 'Number verification is not configured for the active gateway.');
  }

  const canonical = normaliseGhPhone(phone) ?? phone;
  const result = await checker({ network, phone: canonical });
  // The amount the customer will actually pay: requested + the
  // admin-set customer fee (default 3%, migration 044), exactly as
  // createPaymentIntent grosses it up — so the figure the merchant
  // shows here matches the prompt.
  const rates = (cfg as any).sql
    ? await getCommissionRates((cfg as any).sql)
    : DEFAULT_COMMISSION_RATES;
  const feeMinor = amountMinor !== null ? customerFeeMinor(amountMinor, rates.customerFeeBps) : null;
  const totalMinor = amountMinor !== null && feeMinor !== null ? amountMinor + feeMinor : null;
  const amount = {
    requested_minor: amountMinor !== null ? Number(amountMinor) : null,
    customer_fee_minor: feeMinor !== null ? Number(feeMinor) : null,
    total_minor: totalMinor !== null ? Number(totalMinor) : null,
    total_display: totalMinor !== null ? formatAmountDisplay(totalMinor, currency) : null,
    currency,
  };
  if (!result.ok) {
    if (result.reason === 'no_account') {
      log('info', 'number verification: no account', { merchantId: ctx.merchantPublicId, network });
      return send(res, 200, {
        verified: false, reason: 'no_account', can_prompt: false,
        phone: canonical, network, amount,
      });
    }
    return sendError(res, 502, 'verification_unavailable', 'Number verification could not be completed right now. Try again later — do not send the prompt until verification approves it.');
  }
  log('info', 'number verification: approved', { merchantId: ctx.merchantPublicId, network });
  return send(res, 200, {
    verified: true, account_name: result.name, can_prompt: true,
    phone: canonical, network, amount,
  });
}

/* ------------------------------------------------------------------ *
 * POST /v1/payment_intents
 * ------------------------------------------------------------------ */

interface CreateIntentBody {
  amount?: number;
  currency?: string;
  reference?: string;
  description?: string;
  method?: string;
  network?: string;
  /** Required for method='ussd' (Nigeria only) — the customer's own bank's numeric code. */
  bank_code?: string;
  customer?: { phone?: string; email?: string; name?: string };
  return_url?: string;
  metadata?: Record<string, string>;
}

export interface IntentExecution {
  status: number;
  payload: unknown;
  replay?: boolean;
}

/**
 * The HTTP shell for POST /v1/payment_intents: reads the request,
 * then delegates to executeCreateIntent. The split exists so other
 * first-party surfaces — payment links — can create intents through
 * the exact same execution path (same idempotency, same fee
 * rules, same provider call) without holding an API key.
 * There is deliberately ONE implementation of intent creation.
 */
async function createPaymentIntent(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: ApiConfig,
  ctx: AuthedRequest,
  log: NonNullable<ApiConfig['log']>,
): Promise<void> {
  const idempotencyKey = req.headers['idempotency-key'];
  let raw: string;
  try {
    raw = await readBody(req, MAX_BODY_BYTES);
  } catch {
    return sendError(res, 413, 'payload_too_large', 'Request body too large.');
  }
  const out = await executeCreateIntent(
    cfg,
    ctx,
    raw,
    typeof idempotencyKey === 'string' ? idempotencyKey : undefined,
    log,
  );
  if (out.replay) res.setHeader('idempotent-replay', 'true');
  return send(res, out.status, out.payload);
}

/**
 * The name a customer sees for a merchant on a collection (owner
 * order 2026-10-21): Gabi's charges must not carry the merchant's
 * full trade/legal name as the payee/reference — just "Gabi".
 * Scoped by name to the Gabi merchant; every other merchant keeps
 * its trade name (2026-10-15 decision). The MojoPay adapter reads
 * the same value (the request's payeeName) to prefix Gabi's Mojo
 * transaction references "GABI" instead of "PRIMEMARKETPAY".
 */
export function customerPayeeName(merchantName: string): string {
  return /gabi/i.test(merchantName) ? 'Gabi' : merchantName;
}

export async function executeCreateIntent(
  cfg: ApiConfig,
  ctx: AuthedRequest,
  raw: string,
  idempotencyKey: string | undefined,
  log: NonNullable<ApiConfig['log']>,
): Promise<IntentExecution> {
  if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
    return {
      status: 400,
      payload: {
        error: {
          code: 'idempotency_key_required',
          message: 'Send an Idempotency-Key header. Your HTTP client retries on timeout, and the request most likely to time out is the one that already reached the gateway.',
        },
      },
    };
  }

  let body: CreateIntentBody;
  try {
    body = JSON.parse(raw) as CreateIntentBody;
  } catch {
    return { status: 400, payload: { error: { code: 'invalid_json', message: 'Request body is not valid JSON.' } } };
  }

  const invalid = validateCreateIntent(body);
  if (invalid) return { status: 400, payload: { error: { code: invalid.code, message: invalid.message } } };

  const merchantMethods = await getMerchantPaymentMethods((cfg as any).sql, ctx.merchantId);
  if (!merchantMethodEnabled(merchantMethods, body.method ?? "")) {
    return { status: 503, payload: { error: { code: 'method_disabled', message: `${merchantMethodLabel(body.method ?? "")} is turned off for this merchant. Nothing has been taken.` } } };
  }

  // The hash covers the body, so the same key with a different body is caught.
  const requestHash = createHash('sha256').update(raw).digest('hex');
  const claim = await cfg.identity.claimIdempotencyKey(ctx.merchantId, idempotencyKey, ctx.mode, requestHash);

  if (claim.outcome === 'replay') {
    return { status: claim.status, payload: claim.body, replay: true };
  }
  if (claim.outcome === 'conflict') {
    return { status: 409, payload: { error: { code: 'idempotency_key_reuse', message: claim.reason } } };
  }
  if (claim.outcome === 'in_flight') {
    return { status: 409, payload: { error: { code: 'request_in_flight', message: 'A request with this Idempotency-Key is still being processed. Retry shortly.' } } };
  }

  try {
    // Check if payments are globally enabled
    const sql = (cfg as any).sql;
    if (sql) {
      try {
        const [settings] = await sql`SELECT payments_enabled, gateway_message FROM platform_settings LIMIT 1` as Array<{ payments_enabled: boolean; gateway_message: string | null }>;
        if (settings && !settings.payments_enabled) {
          const msg = settings.gateway_message ?? "Gateway unavailable. Please try again later.";
          await cfg.identity.releaseIdempotencyKey(ctx.merchantId, idempotencyKey, ctx.mode).catch(() => {});
          return { status: 503, payload: { error: { code: "gateway_unavailable", message: msg } } };
        }
      } catch {
        // If table doesn't exist yet, allow payments through
      }
    }

    // Active-gateway routing (migration 027, owner order 2026-10-19):
    // this charge routes to the ACTIVE gateway when that provider is
    // registered, else the configured default. Resolved here, once,
    // and used for BOTH the pre-prompt account check (the checker of
    // the rail that will actually prompt) and the provider call
    // below. The chosen provider is recorded on the charge row, so
    // in-flight resolution (poller, callbacks) always uses the
    // RECORDED provider — flipping the toggle never reroutes a
    // charge that already exists.
    const activeGatewayKey = cfg.resolveActiveGatewayKey
      ? await cfg.resolveActiveGatewayKey().catch(() => null)
      : null;
    // Per-method routing (migration 043, owner order 2026-12-25):
    // MoMo rides the active gateway; GHS card/bank ride their own
    // selectors (card_gateway / bank_gateway). Selected = active,
    // never silently substituted: Paystack selected but keys
    // missing / toggle off / unregistered refuses plainly with
    // the method disabled, and no other gateway is tried.
    const refuseGateway = async (message: string) => {
      await cfg.identity.releaseIdempotencyKey(ctx.merchantId, idempotencyKey, ctx.mode).catch(() => {});
      log('warn', '[PM-PAYSTACK] payment refused — gateway not available', { method: body.method, message });
      return { status: 503, payload: { error: { code: 'gateway_unavailable', message } } };
    };
    let routedProviderKey = resolveGatewayKey({
      activeGateway: activeGatewayKey,
      isRegistered: (key) => cfg.providers.has(key),
      defaultKey: cfg.defaultProviderKey,
    });
    const isGhsCardOrBank = (body.currency ?? 'GHS') === 'GHS'
      && (body.method === 'card' || body.method === 'bank_transfer');
    if (isGhsCardOrBank) {
      const methodGateways = sql
        ? await getMethodGateways(sql).catch(() => ({ cardGateway: null, bankGateway: null }))
        : { cardGateway: null, bankGateway: null };
      const selected = body.method === 'card' ? methodGateways.cardGateway : methodGateways.bankGateway;
      const label = body.method === 'card' ? 'Card' : 'Bank';
      if (!selected) {
        return refuseGateway(`${label} payments are not enabled yet. An admin can enable them in Settings → Gateway routing.`);
      }
      routedProviderKey = selected;
    }
    if (routedProviderKey === 'paystack' || activeGatewayKey === 'paystack') {
      // Lazy-ensure so keys saved after boot work without reload.
      if (!cfg.providers.has('paystack')) {
        await ensurePaystackProvider(
          { providers: cfg.providers, defaultProviderKey: cfg.defaultProviderKey, summary: [] },
          { sql, vault: cfg.vault ?? null },
        ).catch(() => undefined);
      }
      if (activeGatewayKey === 'paystack' && body.method === 'mobile_money') {
        routedProviderKey = 'paystack';
      }
      if (routedProviderKey === 'paystack') {
        if (!cfg.providers.has('paystack')) {
          return refuseGateway('Paystack is selected but its keys are not saved yet. An admin must save them in Settings → Paystack. No other gateway was substituted.');
        }
        const toggles = sql
          ? await getPaystackToggles(sql).catch(() => ({ momoEnabled: true, cardEnabled: true, bankEnabled: true, payoutsEnabled: true }))
          : { momoEnabled: true, cardEnabled: true, bankEnabled: true, payoutsEnabled: true };
        const methodOn = body.method === 'mobile_money' ? toggles.momoEnabled
          : body.method === 'card' ? toggles.cardEnabled
          : body.method === 'bank_transfer' ? toggles.bankEnabled
          : false;
        if (!methodOn) {
          const label = body.method === 'mobile_money' ? 'MoMo' : body.method === 'card' ? 'Card' : 'Bank';
          return refuseGateway(`${label} payments via Paystack are switched off in Settings → Paystack. No other gateway was substituted.`);
        }
        log('info', '[PM-PAYSTACK] charge routed to Paystack', { method: body.method, merchantId: ctx.merchantId });
      }
    }
    // Selected = active for EVERY gateway, not just Paystack
    // (audit 2026-12-25): an explicitly selected gateway that is
    // not registered/configured refuses plainly — never a silent
    // substitution with the default rail.
    if (!cfg.providers.has(routedProviderKey)) {
      return refuseGateway(`The selected gateway (${routedProviderKey}) is not configured on this service. An admin must configure it or select another gateway in Settings. No other gateway was substituted.`);
    }
    if (body.method === 'mobile_money' && activeGatewayKey && activeGatewayKey !== routedProviderKey) {
      return refuseGateway(`The selected gateway (${activeGatewayKey}) is not configured on this service. An admin must configure it or select another gateway in Settings. No other gateway was substituted.`);
    }
    // Yebeck defers initiation (2026-11-27): when it is the
    // routed gateway, this function creates the intent + charge
    // WITHOUT calling initiateCollection — charge status
    // 'created', no next_action, no attempt row. The checkout
    // page then drives creation via POST /yebeck (account-name
    // lookup + payer binding) and POST /momo (the prompt), which
    // writes the attempt + next_action and moves the charge to
    // processing. Without this, a fresh intent is born
    // requires_action and the checkout page only ever shows its
    // waiting card — the payer never reaches the pay form and
    // /momo's never-re-initiate guard refuses to send anything.
    // Scoped narrowly to the resolved provider being Yebeck
    // (same resolution as the rest of this path — no new toggle);
    // any other gateway initiates here, exactly as before.
    const deferInitiation = routedProviderKey === 'yebeck' || (routedProviderKey === 'paystack' && body.method === 'mobile_money');
    const accountCheck = cfg.accountHolderCheckForGateway?.(routedProviderKey) ?? cfg.accountHolderCheck;

    // Phone blockade (migration 021, owner decision 2026-10-08): a
    // number blocked for repeated failed initiations cannot start
    // another one until the block lifts. Fails open — no sql or no
    // migration yet means no blockade.
    const guardPhone = normaliseGhPhone(body.customer?.phone);
    // One alert writer for every blockade this request can land —
    // the merchant whose account the attempts came through learns
    // the number was blocked (used by the pre-prompt check below
    // and by the provider-refusal path at dispatch).
    const notifyNumberBlocked = async (info: PhoneBlockInfo) => {
      await insertMerchantNotification(sql, {
        merchantId: ctx.merchantId,
        kind: 'number_blocked',
        title: 'Phone number blocked from payment requests',
        body: `The number ${info.phone} was blocked for ${info.hours} hour${info.hours === 1 ? '' : 's'} after ${FAIL_LIMIT} failed payment initiations in a row on your account. It cannot start new payments until the block lifts.`,
      });
      log('warn', 'phone number blockaded after repeated failed initiations', {
        phone: info.phone, offences: info.offences, hours: info.hours, merchantId: ctx.merchantId,
      });
    };
    if (guardPhone) {
      // Pre-prompt account check — ADVISORY-ONLY (owner order
      // 2026-11-27, PERMANENT, superseding the 2026-10-17 refusal):
      // when a checker is wired, look the number up against the
      // rail that will prompt and LOG the outcome, then ALWAYS
      // proceed to create the intent. The lookup must never block
      // a payment — with a name, with no name, on a genuine 422,
      // or with the lookup down. The prompt itself is the final
      // check: a truly dead number is refused at /momo dispatch
      // with a real provider error. No 402 from this check, no
      // phone-guard strike from it. Runs FIRST among the number
      // gates, ahead of the blockade and in-flight checks below.
      // Only mobile_money with a stated network can be checked;
      // anything else proceeds.
      if (accountCheck && body.method === 'mobile_money' && body.network) {
        const check = await accountCheck({ network: body.network as 'MTN' | 'TELECEL' | 'AIRTELTIGO', phone: guardPhone });
        if (check.ok) {
          log('info', 'account holder check: name found, proceeding', { phone: maskPhone(guardPhone), network: body.network, name: check.name });
        } else {
          // reason 'no_account' = Yebeck 422; 'unavailable' =
          // answered with no name, or the lookup could not run.
          // Either way the intent is created — the line exists so
          // the next failure is diagnosable from the Railway log.
          log('warn', 'account holder check: proceeding without a verified name', { phone: maskPhone(guardPhone), network: body.network, reason: check.reason, error: check.error });
        }
      }

      const block = await getPhoneBlock(sql, guardPhone);
      if (block) {
        await cfg.identity.releaseIdempotencyKey(ctx.merchantId, idempotencyKey, ctx.mode).catch(() => {});
        return {
          status: 429,
          payload: {
            error: {
              code: 'number_blocked',
              message: 'This payment could not be started right now. Please try again later.',
              blocked_until: block.blockedUntil.toISOString(),
            },
          },
        };
      }

      // In-flight wait period (owner decision 2026-10-09; window cut
      // to 10 minutes by owner order 2026-11-10, REVERTING the
      // 2026-10-20 alignment to the prompt's 60-minute life): while a
      // payment for this number is still going, a new initiation waits
      // until the window passes (or until it resolves — a resolved
      // intent no longer blocks). The prompt itself stays approvable
      // for 60 minutes, so a retry in minutes 10–60 can mint a
      // sibling prompt — the known double-pay risk, his explicit call.
      // Fails open, same as the blockade above.
      //
      // The refusal NAMES the in-flight intent (additions only — the
      // original fields are untouched) so a client can reattach the
      // customer to the prompt already on their phone instead of
      // minting a sibling. The checkout credential (client_secret /
      // checkout_url) rides along ONLY when the in-flight intent
      // belongs to the requesting merchant — the normal retry case
      // (same merchant's checkout, same merchant's payment link). A
      // caller from another merchant learns that a payment is in
      // progress, and which intent it is, but gets no way into
      // somebody else's checkout.
      const inFlight = await getInFlightInitiation(sql, guardPhone);
      if (inFlight) {
        await cfg.identity.releaseIdempotencyKey(ctx.merchantId, idempotencyKey, ctx.mode).catch(() => {});
        const mins = Math.max(1, Math.ceil(inFlight.retryAfterSeconds / 60));
        const ownIntent = inFlight.intentMerchantId === ctx.merchantId;
        return {
          status: 429,
          payload: {
            error: {
              code: 'payment_in_progress',
              message: `A payment is already in progress for this number. Please wait for it to complete, or try again in about ${mins} minute${mins === 1 ? '' : 's'}.`,
              retry_after_seconds: inFlight.retryAfterSeconds,
              retry_at: inFlight.retryAt.toISOString(),
              intent_id: inFlight.intentPublicId,
              intent_status: inFlight.intentStatus,
              ...(ownIntent && inFlight.intentClientSecret
                ? {
                    client_secret: inFlight.intentClientSecret,
                    checkout_url: `${process.env.CHECKOUT_BASE_URL ?? 'https://primemarketgateway-murex.vercel.app'}/checkout/${inFlight.intentPublicId}?cs=${inFlight.intentClientSecret}`,
                  }
                : {}),
            },
          },
        };
      }

    }

    // The name the customer sees (owner decision, 2026-10-15): the
    // prompt carries the MERCHANT's trade name as the payee — and as
    // the charge description when the merchant gave none — never the
    // platform's name. Resolved fail-soft: no sql (tests) or a missing
    // row leaves the request exactly as it was, and the provider
    // chain's default name applies.
    let merchantName = '';
    if (sql) {
      try {
        const [m] = await sql`SELECT trading_name, legal_name FROM merchants WHERE id = ${ctx.merchantId}` as Array<{ trading_name: string | null; legal_name: string | null }>;
        merchantName = (m?.trading_name || m?.legal_name || '').trim();
      } catch { /* a name lookup must never block a payment */ }
    }
    // Owner order 2026-10-21: Gabi's collections must not carry the
    // merchant's full name as the payee/reference the customer sees —
    // just "Gabi" (customerPayeeName above). Every other merchant
    // keeps its trade name per the 2026-10-15 decision above. The
    // charge description default below rides the same variable, so
    // it becomes "Gabi" too when the merchant passed none.
    merchantName = customerPayeeName(merchantName);
    const description = typeof body.description === 'string' && body.description.trim() ? body.description : merchantName;

    const provider = cfg.providers.get(routedProviderKey);
    if (!provider) {
      // No gateway is configured on this deployment at all (no
      // provider credentials — e.g. the active gateway is Yebeck
      // but its keys were never saved, and BluPay/MojoPay have no
      // credentials either). That is a configuration state, not a
      // crash: refuse cleanly as 503 so the payer gets a real
      // message instead of a bare 500, and release the idempotency
      // key so the payment can be retried once a gateway is live.
      await cfg.identity.releaseIdempotencyKey(ctx.merchantId, idempotencyKey, ctx.mode).catch(() => {});
      log('warn', 'payment intent refused: no provider configured', { providerKey: routedProviderKey, merchantId: ctx.merchantId });
      return {
        status: 503,
        payload: {
          error: {
            code: 'gateway_unavailable',
            message: 'No payment gateway is configured, so this merchant cannot accept payments yet.',
          },
        },
      };
    }

    const currency = (body.currency ?? 'GHS') as 'GHS' | 'NGN';
    const amount = money(BigInt(body.amount!), currency);
    const reference = body.reference!;

    // ── The deposit fee stack (owner-confirmed 2026-11-23; rates
    // admin-set since 2026-12-26, migration 044) ─────
    // The customer pays the requested amount PLUS the customer fee
    // (default 3%); at settlement the collection fee (default 1%)
    // of the requested amount is deducted when the money comes in,
    // so at the defaults the merchant is credited 99% of the
    // request. (Unpinned legacy charges settle at the 1% default
    // with no customer layer — see payments-repo.)
    //
    // Mechanics (the platform's original customer-pays-fee design):
    //   - the stored charge/intent amount is the GROSSED amount, so the
    //     provider is asked for it, the amount it later reports matches
    //     the stored figure exactly, and settlement's gross is the
    //     money that actually moved;
    //   - the customer fee is PINNED on the charge
    //     (pinnedPrimeMarketPayFeeMinor) and the collection rate is
    //     STAMPED beside it (pinnedCollectionFeeBps), both read
    //     fresh from the admin settings here at creation — an admin
    //     rate change applies to the next charge, never to this one
    //     in flight. Both settlement paths price the charge through
    //     pinnedSettlementFees: pin plus the stamped collection
    //     rate on the requested amount.
    const rates = sql ? await getCommissionRates(sql) : DEFAULT_COMMISSION_RATES;
    const customerFee = customerFeeMinor(amount.amount, rates.customerFeeBps);
    const chargeAmountMinor = amount.amount + customerFee;
    const pinnedPrimeMarketPayFeeMinor: bigint = customerFee;

    // gatewayChargeAmount = what the customer actually pays (requested + fee)
    // chargeAmount        = the same grossed figure, stored in the DB and
    //                       used for all fee calculations.
    const gatewayChargeAmount = money(chargeAmountMinor, currency);
    const chargeAmount        = money(chargeAmountMinor, currency);

    // Ask the gateway first, then persist. The other order would leave a charge
    // row referencing a provider_ref that does not exist if the call fails.
    const providerRef = reference; // MUST match Flutterwave tx_ref exactly - see initiateCollection below. No prefix.

    const created = await cfg.payments.createIntentWithCharge({
      merchantId: ctx.merchantId,
      mode: ctx.mode,
      // Store the GROSSED amount (requested + customer fee) — settlement
      // deducts exactly the pinned fee from it, crediting the merchant
      // the requested amount (see the fee note above createIntentWithCharge).
      amountMinor: chargeAmount.amount,
      currency,
      reference,
      description,
      method: body.method as 'mobile_money' | 'card' | 'bank_transfer' | 'ussd',
      network: body.network as 'MTN' | 'TELECEL' | 'AIRTELTIGO' | undefined,
      bankCode: body.bank_code,
      customerMsisdn: body.customer?.phone,
      customerEmail: body.customer?.email,
      customerName: body.customer?.name,
      returnUrl: body.return_url,
      providerKey: provider.key,
      adapterVersion: provider.version,
      providerRef,
      pinnedPrimeMarketPayFeeMinor,
      pinnedCollectionFeeBps: rates.collectionFeeBps,
      metadata: body.metadata,
      // Yebeck deferral (see above): born 'created', no
      // attempt row, no initiation here.
      initialStatus: deferInitiation ? 'created' : undefined,
    });

    if (deferInitiation) {
      // No provider call was made: the intent + charge exist
      // (status 'created', no next_action) and the checkout page
      // drives creation via POST /yebeck then POST /momo. The
      // merchant-API 201 therefore carries the checkout_url but no
      // next_action — the direct-prompt model (create → verify →
      // prompt). Fee
      // pinning above is unchanged (fees come from the requested
      // amount, not the provider), and the idempotency key is
      // completed with this deferred response, so a replay
      // returns the same intent with no second charge and no
      // initiation.
      const deferredResponse = {
        id: created.intentPublicId,
        object: 'payment_intent',
        status: 'created',
        amount: Number(chargeAmount.amount),
        // The split of `amount` (the total the customer will be charged):
        // the merchant's requested amount and the fee the customer
        // bears on top. Always present since the 2026-10-14
        // customer-fee model.
        merchant_amount: Number(amount.amount),
        fee_charged_to_customer: Number(customerFee),
        currency,
        reference,
        // Never the gateway's name. A merchant who learns their payment went
        // through Yebeck will build on that, and then you cannot change it.
        next_action: null,
        client_secret: created.clientSecret,
        checkout_url: `${process.env.CHECKOUT_BASE_URL ?? 'https://primemarketgateway-murex.vercel.app'}/checkout/${created.intentPublicId}?cs=${created.clientSecret}`,
        created_at: new Date().toISOString(),
      };
      await cfg.identity.completeIdempotencyKey(ctx.merchantId, idempotencyKey, ctx.mode, 201, deferredResponse);
      log('info', 'payment intent created (initiation deferred to checkout)', { intentId: created.intentPublicId, merchantId: ctx.merchantPublicId, amount: Number(chargeAmount.amount) });
      return { status: 201, payload: deferredResponse };
    }

    const providerCtx: ProviderContext = {
      correlationId: created.chargePublicId,
      log,
      recordAttempt: () => {},
      // Adapter pass-through (the ProviderContext.meta mechanism): the
      // internal merchant id, for adapters that mirror it into the
      // provider's own metadata for traceability. Adapters that don't
      // use it ignore it.
      meta: { merchantId: ctx.merchantId },
    };

    const ack = await provider.initiateCollection(
      {
        chargeId: created.chargePublicId,
        reference,
        amount: gatewayChargeAmount,  // customer pays the requested amount plus the 3% fee
        method: body.method as 'mobile_money' | 'card' | 'bank_transfer' | 'ussd',
        network: body.network as 'MTN' | 'TELECEL' | 'AIRTELTIGO' | undefined,
        bankCode: body.bank_code,
        customer: { msisdn: body.customer?.phone, email: body.customer?.email },
        description,
        payeeName: merchantName || undefined,
        callbackUrl: `${cfg.callbackBaseUrl}/provider/${provider.key}/callback`,
        returnUrl: body.return_url,
        metadata: body.metadata,
        idempotencyKey,
      },
      providerCtx,
    );

    if (!ack.ok) {
      // Detailed initiation logging (owner order 2026-11-09): the
      // adapter logs the collect itself, but the charge-level line
      // is what ties a failed pay-page attempt to its merchant and
      // provider outcome in one place.
      log('warn', 'charge initiation rejected by provider', {
        chargeId: created.chargePublicId,
        merchantId: ctx.merchantId,
        provider: provider.key,
        code: ack.error.code,
        message: ack.error.message,
      });
      await cfg.payments.updateChargeStatus(created.chargeId, 'failed');
      // Blockade bookkeeping: a refused initiation extends the
      // number's failure streak; crossing the limit blocks it and
      // alerts the merchant whose account the attempts came through.
      if (guardPhone) {
        await recordInitiationFailure(sql, guardPhone, notifyNumberBlocked);
      }
      const response = {
        error: { code: mapProviderError(ack.error.code), message: ack.error.message, retryable_by_customer: isCustomerRetryable(ack.error.code) },
      };
      await cfg.identity.completeIdempotencyKey(ctx.merchantId, idempotencyKey, ctx.mode, 402, response);
      return { status: 402, payload: response };
    }

    // Initiation accepted. The failure streak deliberately does NOT
    // reset here (owner decision, 2026-10-17): acceptance only means
    // a prompt was sent — the enumeration probes were all accepted
    // and never paid. The streak now resets when a charge actually
    // settles (recordChargeResolution, fed by the worker's
    // finalisation paths), and a charge that resolves failed/expired
    // adds a strike from there too.

    // Store the gateway's OWN reference if it issued one.
    //
    // We wrote our reference to provider_ref before the call, which is correct
    // for gateways that echo it back (Flutterwave uses our string as tx_ref).
    // RushPay mints its own and its /status endpoint accepts only that one, so
    // leaving ours in place makes the charge permanently unpollable: the poller
    // asks about a reference the gateway has never seen and gets not-found,
    // forever, while the customer has already paid.
    //
    // Awaited, not fire-and-forget, unlike next_action below. If this write is
    // lost the charge can never be reconciled by any means — that is worth a
    // few milliseconds on the create path.
    if (ack.value.providerRef && ack.value.providerRef !== providerRef) {
      try {
        await cfg.payments.updateAttemptProviderRef(created.chargeId, ack.value.providerRef);
        log('info', 'stored gateway-issued provider_ref', {
          chargeId: created.chargePublicId,
          providerKey: provider.key,
          ours: providerRef,
          theirs: ack.value.providerRef,
        });
      } catch (err) {
        // Loud, because a charge that reaches this state cannot be polled and
        // will need a human with the log line below to reconcile it by hand.
        log('error', 'FAILED to store gateway provider_ref — this charge cannot be auto-reconciled', {
          chargeId: created.chargePublicId,
          providerKey: provider.key,
          theirs: ack.value.providerRef,
          error: String(err),
        });
      }
    }

    // Record the provider's own settlement deduction when it stated
    // one (migration 027: charges.provider_fee_minor). MojoPay states
    // merchant_settlement_amount on the collection response, so admin
    // gross reporting nets the REAL figure for its charges instead of
    // BluPay's 2% formula. Awaited but not fatal: pre-migration the
    // column does not exist, and a reporting gap must never fail a
    // payment that already reached the gateway.
    if (ack.value.providerFeeDeductionMinor != null) {
      try {
        await cfg.payments.recordChargeProviderFee(created.chargeId, ack.value.providerFeeDeductionMinor);
      } catch (err) {
        log('warn', 'failed to record provider fee deduction on charge (reporting only)', {
          chargeId: created.chargePublicId,
          providerKey: provider.key,
          error: String(err),
        });
      }
    }

    // Persist the next_action so the public checkout route can serve it
    // without contacting the gateway again. Fire-and-forget is intentional:
    // the response is already correct; a DB hiccup here must not block it.
    if (ack.value.nextAction != null) {
      cfg.payments.updateIntentNextAction(created.intentId, ack.value.nextAction).catch((err) => {
        log('warn', 'failed to persist next_action', { intentId: created.intentPublicId, error: String(err) });
      });
    }

    const response = {
      id: created.intentPublicId,
      object: 'payment_intent',
      status: ack.value.status,
      amount: Number(chargeAmount.amount),
      // The split of `amount` (the total the customer was charged): the
      // merchant's requested amount — which is what they are credited
      // at settlement — and the fee the customer bore on top. Always
      // present since the 2026-10-14 customer-fee model.
      merchant_amount: Number(amount.amount),
      fee_charged_to_customer: Number(customerFee),
      currency,
      reference,
      // Never the gateway's name. A merchant who learns their payment went
      // through Nalo will build on that, and then you cannot change it.
      next_action: ack.value.nextAction,
      client_secret: created.clientSecret,
      checkout_url: `${process.env.CHECKOUT_BASE_URL ?? 'https://primemarketgateway-murex.vercel.app'}/checkout/${created.intentPublicId}?cs=${created.clientSecret}`,
      created_at: new Date().toISOString(),
    };

    await cfg.identity.completeIdempotencyKey(ctx.merchantId, idempotencyKey, ctx.mode, 201, response);
    log('info', 'payment intent created', { intentId: created.intentPublicId, merchantId: ctx.merchantPublicId, amount: Number(chargeAmount.amount) });

    return { status: 201, payload: response };
  } catch (err) {
    // Release the key so an immediate retry works. Holding it hostage until
    // expiry means the merchant cannot retry the request that just failed.
    await cfg.identity.releaseIdempotencyKey(ctx.merchantId, idempotencyKey, ctx.mode).catch(() => {});

    const message = String((err as Error).message ?? err);
    if (/duplicate key|unique constraint/i.test(message)) {
      return { status: 409, payload: { error: { code: 'duplicate_reference', message: 'You have already created a payment intent with this reference.' } } };
    }
    throw err;
  }
}

function validateCreateIntent(b: CreateIntentBody): { code: string; message: string } | null {
  if (typeof b.amount !== 'number' || !Number.isInteger(b.amount) || b.amount <= 0) {
    return {
      code: 'invalid_amount',
      // The single most common integration mistake, so the message is explicit.
      message: 'amount must be a positive integer in pesewas (GHS) or kobo (NGN). GHS 50.00 is 5000, not 50.00.',
    };
  }
  // 2026 Nigeria expansion: NGN added alongside GHS. Same 2-decimal minor
  // unit structure (kobo vs pesewas), so no amount-conversion logic
  // changes anywhere else — only this allowlist.
  const currency = b.currency ?? 'GHS';
  if (!['GHS', 'NGN'].includes(currency)) {
    return { code: 'unsupported_currency', message: `Only GHS and NGN are supported. Received ${b.currency}.` };
  }
  // Platform deposit ceiling (owner decision, 2026-10-15): no single
  // deposit above 5,000.00 in the charge currency, judged on the
  // requested amount — the 3% customer fee grosses up from here, so
  // the largest prompt a customer can see is 5,150.00.
  if (b.amount > MAX_DEPOSIT_MINOR) {
    return {
      code: 'amount_above_maximum',
      message: `A single deposit cannot exceed ${currency} 5,000.00. Split larger payments into separate deposits.`,
    };
  }
  if (!b.reference || typeof b.reference !== 'string') {
    return { code: 'reference_required', message: 'reference is required and must be unique within your account.' };
  }
  if (!['mobile_money', 'card', 'bank_transfer', 'ussd'].includes(b.method ?? '')) {
    return { code: 'invalid_method', message: 'method must be one of: mobile_money, card, bank_transfer, ussd.' };
  }
  if (b.method === 'mobile_money') {
    // mobile_money is Ghana-only — Nigeria's equivalent wallet coverage
    // (OPay) is not wired up yet, tracked separately.
    if (currency !== 'GHS') {
      return { code: 'invalid_method_for_currency', message: 'mobile_money is only available for GHS.' };
    }
    if (!['MTN', 'TELECEL', 'AIRTELTIGO'].includes(b.network ?? '')) {
      return { code: 'invalid_network', message: 'mobile_money requires network: MTN, TELECEL or AIRTELTIGO.' };
    }
    if (!b.customer?.phone) {
      return { code: 'customer_phone_required', message: 'mobile_money requires customer.phone.' };
    }
  }
  if (b.method === 'ussd') {
    if (currency !== 'NGN') {
      return { code: 'invalid_method_for_currency', message: 'ussd is only available for NGN.' };
    }
    if (!b.bank_code || typeof b.bank_code !== 'string' || !/^\d{3,}$/.test(b.bank_code)) {
      return { code: 'bank_code_required', message: 'ussd requires bank_code: your bank\'s numeric code (3+ digits), e.g. "058" for GTBank.' };
    }
  }
  // bank_transfer: NGN rides the virtual-account rail; GHS rides
  // the bank gateway selected in Admin Settings (Paystack hosted
  // bank_transfer channel, migration 043) — routing below refuses
  // plainly when no bank gateway is selected.
  if (b.method === 'bank_transfer' && !['NGN', 'GHS'].includes(currency)) {
    return { code: 'invalid_method_for_currency', message: 'bank_transfer is only available for GHS or NGN.' };
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * POST /v1/webhook_endpoints
 * ------------------------------------------------------------------ */

async function createWebhookEndpoint(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: ApiConfig,
  ctx: AuthedRequest,
): Promise<void> {
  if (!cfg.webhooks || !cfg.vault) {
    return sendError(res, 501, 'not_configured', 'Webhook delivery is not configured on this deployment.');
  }

  let body: { url?: string; events?: string[] };
  try {
    body = JSON.parse(await readBody(req, MAX_BODY_BYTES)) as { url?: string; events?: string[] };
  } catch {
    return sendError(res, 400, 'invalid_json', 'Request body is not valid JSON.');
  }

  const url = body.url?.trim();
  if (!url) {
    return sendError(res, 400, 'url_required', 'url is required.');
  }

  // Single source of truth, shared with the repository. Duplicating this rule
  // is what let the route accept a URL the repository then rejected.
  const allowed = checkWebhookUrl(url, ctx.mode);
  if (!allowed.ok) {
    return sendError(res, 400, 'https_required', allowed.reason);
  }

  const secret = mintWebhookSecret();

  try {
    const id = await cfg.webhooks.createEndpoint({
      merchantId: ctx.merchantId,
      mode: ctx.mode,
      url,
      secret: secret.plaintext,
      vault: cfg.vault,
      events: body.events,
    });

    // Shown once, like an API key. Encrypted at rest rather than hashed,
    // because we sign every delivery with it.
    return send(res, 201, {
      id,
      object: 'webhook_endpoint',
      url,
      secret: secret.plaintext,
      events: body.events ?? ['*'],
      message: 'Store this secret now — it is shown only once. Use it to verify the x-primemarketpay-signature header.',
    });
  } catch (err) {
    return sendError(res, 400, 'endpoint_rejected', String((err as Error).message));
  }
}

/* ------------------------------------------------------------------ *
 * GET /v1/payment_intents/:id
 * ------------------------------------------------------------------ */


/* ------------------------------------------------------------------ *
 * GET /v1/checkout/:id?cs=cs_...   (public - no API key needed)
 * ------------------------------------------------------------------ */

async function validateOtp(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: ApiConfig,
  ctx: AuthedRequest,
  publicId: string,
  log: NonNullable<ApiConfig['log']>,
): Promise<void> {
  let body: { otp?: string; flw_ref?: string; provider_ref?: string };
  try {
    body = JSON.parse(await readBody(req, MAX_BODY_BYTES)) as { otp?: string; flw_ref?: string; provider_ref?: string };
  } catch {
    return sendError(res, 400, 'invalid_json', 'Request body is not valid JSON.');
  }

  if (!body.otp) return sendError(res, 400, 'otp_required', 'otp is required.');

  const charge = await cfg.payments.findChargeByPublicId(publicId.replace(/^pi_/, 'chg_'));
  if (!charge || charge.merchantId !== ctx.merchantId) {
    return sendError(res, 404, 'not_found', `No payment intent with id ${publicId}.`);
  }

  // FIXED: this used to always resolve `cfg.defaultProviderKey` regardless
  // of which gateway this specific charge actually routed to — silently
  // wrong the instant routing sends two charges to two different gateways,
  // which is the entire reason routing exists. See
  // findIntentWithHandlingProvider() in the public checkout route above for
  // the same fix applied there.
  const handling = await cfg.payments.findHandlingProviderForCharge(charge.id);
  if (!handling) {
    return sendError(res, 404, 'not_found', `No provider attempt recorded yet for ${publicId} — nothing to validate against.`);
  }

  const clientSuppliedRef = body.provider_ref ?? body.flw_ref;
  if (clientSuppliedRef && clientSuppliedRef !== handling.providerRef) {
    log('warn', 'OTP validate: client-supplied provider ref does not match the server-recorded one — using the server-recorded one', {
      chargeId: charge.publicId, clientSuppliedRef, serverRef: handling.providerRef,
    });
  }

  const provider = cfg.providers.get(handling.providerKey);
  if (!provider) {
    return sendError(res, 501, 'not_supported', `No adapter registered for provider '${handling.providerKey}'.`);
  }
  if (!('validateOtp' in provider)) {
    // See the identical comment on the public /v1/checkout/:id/validate
    // route above — this is the CONFIRMED-true case for Moolre right now.
    return sendError(res, 501, 'not_supported', `OTP validation is not implemented for provider '${handling.providerKey}'.`);
  }

  // Same Moolre OTP context injection as the public route above.
  const chargeNextAction = charge.nextAction as { type?: string; hint?: string } | null;
  const moolreOtpMeta =
    chargeNextAction?.type === 'submit_otp' && chargeNextAction.hint
      ? (() => { try { return JSON.parse(chargeNextAction.hint); } catch { return undefined; } })()
      : undefined;

  const providerCtx: ProviderContext = {
    correlationId: publicId,
    log,
    recordAttempt: () => {},
    ...(moolreOtpMeta ? { meta: moolreOtpMeta } : {}),
  };
  const result = await (provider as any).validateOtp(handling.providerRef, body.otp, providerCtx);

  if (!result.ok) {
    return sendError(res, 402, 'otp_invalid', result.error.message);
  }

  // See the identical block on the public /v1/checkout/:id/validate route
  // above: Moolre's OTP flow is two calls, and the trigger call can return
  // a different providerRef than the one captured at OTP-request time. If
  // it's not persisted, the poller keeps checking the wrong reference
  // forever — the charge never resolves even if the real payment succeeds.
  if (result.value.providerRef && result.value.providerRef !== handling.providerRef) {
    try {
      await cfg.payments.updateAttemptProviderRef(charge.id, result.value.providerRef);
      log('info', 'stored gateway-issued provider_ref after OTP validation', {
        chargeId: charge.publicId,
        providerKey: handling.providerKey,
        ours: handling.providerRef,
        theirs: result.value.providerRef,
      });
    } catch (err) {
      log('error', 'FAILED to store gateway provider_ref after OTP validation — this charge cannot be auto-reconciled', {
        chargeId: charge.publicId,
        providerKey: handling.providerKey,
        theirs: result.value.providerRef,
        error: String(err),
      });
    }
  }

  if (result.value.nextAction) {
    cfg.payments.updateIntentNextAction(charge.intentId, result.value.nextAction).catch(() => {});
  }

  return send(res, 200, { status: 'requires_action', next_action: result.value.nextAction });
}

async function getCheckoutIntent(req: IncomingMessage, res: ServerResponse, cfg: ApiConfig, publicId: string): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const cs = url.searchParams.get('cs');
  if (!cs) return sendError(res, 401, 'client_secret_required', 'Pass ?cs=cs_... in the URL.');

  const intent = await cfg.payments.findIntentByPublicIdAndSecret(publicId, cs);
  if (!intent) return sendError(res, 404, 'not_found', 'No payment intent found.');

  const charge = await cfg.payments.findChargeByPublicId(publicId.replace(/^pi_/, 'chg_'));
  if (!charge) return sendError(res, 404, 'not_found', 'No payment intent found.');

  // Instant credit (owner order, 2026-11-27): this route is polled
  // every 2s by the payer's page in the first minute after the
  // prompt is sent (then 5s, then 15s), and it used to only re-read
  // the STORED status — so a payment approved on the handset waited
  // for the next worker sweep (up to
  // 120s, worst case 30 minutes) before the merchant was credited.
  // When the charge is still settleable, re-query the gateway AT
  // ONCE through the one settlement pipeline (see
  // checkout-recheck.ts) and answer with the fresh status. The
  // re-check is throttled (3s per charge), never flips a charge
  // without provider truth, never double-credits, and never fails
  // this read — any error leaves the stored status standing.
  let status = charge.status;
  if (cfg.recheckCharge && (status === 'unknown' || status === 'processing' || status === 'requires_action')) {
    const outcome = await cfg.recheckCharge(charge.publicId).catch(() => 'skipped' as const);
    if (outcome === 'settled' || outcome === 'still_pending') {
      const fresh = await cfg.payments.findChargeByPublicId(publicId.replace(/^pi_/, 'chg_')).catch(() => null);
      if (fresh) status = fresh.status;
    }
  }

  // Fetch full intent + merchant name
  const sql = (cfg as any).sql;
  let merchantName = 'Merchant';
  let description: string | null = null;
  let method = 'mobile_money';
  let network: string | null = null;
  let customerHint: string | null = null;
  let returnUrl: string | null = null;
  let paymentLinkSlug: string | null = null;

  try {
    const rows = await sql`
      SELECT
        pi.description,
        pi.method,
        pi.network,
        pi.customer_msisdn,
        pi.return_url,
        pi.metadata->>'payment_link_slug' AS payment_link_slug,
        COALESCE(NULLIF(m.trading_name, ''), NULLIF(m.legal_name, ''), 'Merchant') AS merchant_name
      FROM payment_intents pi
      JOIN merchants m ON m.id = pi.merchant_id
      WHERE pi.public_id = ${publicId}
      LIMIT 1
    ` as Array<{ description: string | null; method: string; network: string | null; customer_msisdn: string | null; return_url: string | null; payment_link_slug: string | null; merchant_name: string }>;

    if (rows.length > 0) {
      merchantName = rows[0].merchant_name;
      description  = rows[0].description;
      method       = rows[0].method;
      network      = rows[0].network;
      returnUrl    = rows[0].return_url;
      paymentLinkSlug = rows[0].payment_link_slug ?? null;
      const msisdn = rows[0].customer_msisdn;
      if (msisdn) {
        const local = msisdn.startsWith('233') ? '0' + msisdn.slice(3) : msisdn;
        customerHint = local.length >= 6
          ? local.slice(0, 3) + '*'.repeat(local.length - 6) + local.slice(-3)
          : local;
      }
    }
  } catch (err) {
    // Never swallow this silently again: a failed read used to fall
    // back to the generic 'Merchant' with null network and null
    // customer_hint and no trace anywhere — the checkout page then
    // showed no merchant name and a phone form, with nothing in the
    // logs to say why. The fallback below still serves a usable
    // page, but the failure is now logged with the intent id so the
    // next miss is diagnosable from the api logs.
    cfg.log?.('warn', 'checkout intent read failed — serving generic merchant details', {
      publicId,
      error: String(err),
    });
  }

  // Method availability (migration 043): which methods the payer
  // can actually use right now, and which MoMo flow drives the
  // prompt. Gateway names stay server-side except the flow kind
  // the page needs to render the right steps.
  let methods = { mobile_money: true, card: false, bank: false };
  let momoFlow: 'yebeck' | 'direct' = 'yebeck';
  try {
    const active = cfg.resolveActiveGatewayKey
      ? await cfg.resolveActiveGatewayKey().catch(() => null)
      : null;
    if (active === 'paystack') {
      if (!cfg.providers.has('paystack')) {
        await ensurePaystackProvider(
          { providers: cfg.providers, defaultProviderKey: cfg.defaultProviderKey, summary: [] },
          { sql, vault: cfg.vault ?? null },
        ).catch(() => undefined);
      }
      const toggles = sql
        ? await getPaystackToggles(sql).catch(() => ({ momoEnabled: true, cardEnabled: true, bankEnabled: true, payoutsEnabled: true }))
        : { momoEnabled: true, cardEnabled: true, bankEnabled: true, payoutsEnabled: true };
      const registered = cfg.providers.has('paystack');
      methods.mobile_money = registered && toggles.momoEnabled;
      momoFlow = 'direct';
      const gateways = sql
        ? await getMethodGateways(sql).catch(() => ({ cardGateway: null, bankGateway: null }))
        : { cardGateway: null, bankGateway: null };
      methods.card = gateways.cardGateway === 'paystack' && registered && toggles.cardEnabled;
      methods.bank = gateways.bankGateway === 'paystack' && registered && toggles.bankEnabled;
    } else if (sql) {
      const gateways = await getMethodGateways(sql).catch(() => ({ cardGateway: null, bankGateway: null }));
      if (gateways.cardGateway === 'paystack' || gateways.bankGateway === 'paystack') {
        if (!cfg.providers.has('paystack')) {
          await ensurePaystackProvider(
            { providers: cfg.providers, defaultProviderKey: cfg.defaultProviderKey, summary: [] },
            { sql, vault: cfg.vault ?? null },
          ).catch(() => undefined);
        }
        const toggles = await getPaystackToggles(sql).catch(() => ({ momoEnabled: true, cardEnabled: true, bankEnabled: true, payoutsEnabled: true }));
        const registered = cfg.providers.has('paystack');
        methods.card = gateways.cardGateway === 'paystack' && registered && toggles.cardEnabled;
        methods.bank = gateways.bankGateway === 'paystack' && registered && toggles.bankEnabled;
      }
    }
  } catch { /* availability is advisory; the pay routes enforce */ }

  const merchantMethods = await getMerchantPaymentMethods(sql, charge.merchantId);
  const platformMethods = { ...methods };
  methods = combinePaymentMethods(platformMethods, merchantMethods);
  const methodReasons = {
    mobile_money: !merchantMethods.momo ? 'Turned off for this merchant.' : !platformMethods.mobile_money ? 'Not available right now.' : null,
    card: !merchantMethods.card ? 'Turned off for this merchant.' : !platformMethods.card ? 'Not enabled yet.' : null,
    bank: !merchantMethods.bank ? 'Turned off for this merchant.' : !platformMethods.bank ? 'Not enabled yet.' : null,
  };
  const customerFeeMinor = charge.primemarketpayFeeMinorPinned ?? 0n;
  return send(res, 200, {
    methods,
    method_reasons: methodReasons,
    momo_flow: momoFlow,
    id:            publicId,
    object:        'payment_intent',
    status,
    amount_minor:  Number(charge.amountMinor),
    currency:      charge.currency,
    reference:     charge.reference,
    description,
    merchant_name: merchantName,
    method,
    network,
    customer_hint: customerHint,
    next_action:   charge.nextAction ?? null,
    return_url:    returnUrl,
    // The payment link this intent was created from, when it was
    // one — the hosted checkout offers a fresh payment on the same
    // link after this one completes (Job 4, 2026-11-27). Null for
    // API-created intents and for intents created before the slug
    // was stored.
    payment_link_slug: paymentLinkSlug,
    expires_at:    new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    // The payer's receipt, in GH₵ amounts only (never a %): the
    // principal the merchant asked for, the service fee pinned at
    // creation, and the grossed total amount_minor. The checkout
    // page shows all three; the fee is the pinned value, never
    // recomputed client-side.
    merchant_amount: Number(charge.amountMinor - customerFeeMinor),
    fee_charged_to_customer: Number(customerFeeMinor),
  });
}
async function getPaymentIntent(res: ServerResponse, cfg: ApiConfig, ctx: AuthedRequest, publicId: string): Promise<void> {
  const charge = await cfg.payments.findChargeByPublicId(publicId.replace(/^pi_/, 'chg_'));

  if (!charge || charge.merchantId !== ctx.merchantId) {
    // 404 rather than 403 for another merchant's intent: confirming it exists
    // would let anyone enumerate the platform's payment ids.
    return sendError(res, 404, 'not_found', `No payment intent with id ${publicId}.`);
  }

  // GET used to return ONLY `amount` (the grossed total the customer was
  // charged: requested + customer fee) with no merchant_amount. Merchants
  // verifying by GET then credited the grossed total, over-crediting
  // wallets by the fee (GH₵100 deposit -> GH₵102.00). `amount` stays the
  // grossed total for backward compatibility; `merchant_amount` is now
  // the requested figure merchants must settle against, matching the
  // creation response and the webhook's data.amount.
  const customerFeeMinor = charge.primemarketpayFeeMinorPinned ?? 0n;
  return send(res, 200, {
    id: publicId,
    object: 'payment_intent',
    status: charge.status,
    amount: Number(charge.amountMinor),
    amount_charged: Number(charge.amountMinor),
    merchant_amount: Number(charge.amountMinor - customerFeeMinor),
    fee_charged_to_customer: Number(customerFeeMinor),
    currency: charge.currency,
    reference: charge.reference,
  });
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/** Canonical provider errors → merchant-facing codes. Gateway names never leak. */
function mapProviderError(code: string): string {
  switch (code) {
    case 'INSUFFICIENT_FUNDS': return 'insufficient_funds';
    case 'CUSTOMER_DECLINED': return 'customer_declined';
    case 'CUSTOMER_TIMEOUT': return 'customer_timeout';
    case 'INVALID_NUMBER': return 'invalid_number';
    case 'WRONG_NETWORK': return 'wrong_network';
    case 'LIMIT_EXCEEDED': return 'limit_exceeded';
    case 'PROVIDER_UNAVAILABLE': return 'provider_unavailable';
    case 'VALIDATION_REJECTED': return 'validation_rejected';
    default: return 'payment_failed';
  }
}

function isCustomerRetryable(code: string): boolean {
  return ['INSUFFICIENT_FUNDS', 'CUSTOMER_DECLINED', 'CUSTOMER_TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(code);
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        // Drain and discard, then reject at end: destroying the
        // socket mid-upload gives the caller a reset, not a 413
        // (audit 2026-12-25). Hard-abort only on absurd volume.
        tooLarge = true;
        chunks.length = 0;
        if (size > Math.max(limit * 8, 4 * 1024 * 1024)) req.destroy();
        return;
      }
      if (!tooLarge) chunks.push(c);
    });
    req.on('end', () => tooLarge ? reject(new Error('too_large')) : resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Parse a JSON request body that may be absent entirely. A POST
 * sent with no body (fetch with no `body`, no Content-Type) reads
 * as an empty string, and JSON.parse('') throws — which is how the
 * test page's Steps 2–3 got 400 invalid_json on 2026-11-27. An
 * empty or whitespace-only body reads as {} here; the caller then
 * resolves missing fields from server-side state or refuses with
 * its own field error. Malformed non-empty JSON still throws, and
 * the caller answers 400 invalid_json as before.
 */
async function readJsonBodyOrEmpty(req: IncomingMessage): Promise<unknown> {
  const raw = await readBody(req, MAX_BODY_BYTES);
  if (raw.trim() === '') return {};
  return JSON.parse(raw);
}

/**
 * The payer contact the intent was created with (POST
 * /v1/payment_intents stores customer_msisdn + network on the
 * payment_intents row), for the public checkout steps to fall back
 * to when the caller sends no phone/network. Fails soft to null —
 * no sql (unit-test servers) or a failed read just means no stored
 * contact, and the caller refuses with its usual field error.
 * The phone comes back exactly as stored (233-form from an
 * API-key create, 0-form from a payment link); callers that
 * display it normalise client-side, and the Yebeck adapter
 * normalises either form before the prompt goes out.
 */
async function readStoredIntentContact(
  cfg: ApiConfig,
  publicId: string,
): Promise<{ phone?: string; network?: string } | null> {
  const sql = (cfg as any).sql;
  if (!sql) return null;
  try {
    const rows = (await sql`
      SELECT customer_msisdn, network
      FROM payment_intents
      WHERE public_id = ${publicId}
      LIMIT 1
    `) as Array<{ customer_msisdn: string | null; network: string | null }>;
    if (!rows.length) return null;
    return {
      phone: rows[0].customer_msisdn ?? undefined,
      network: rows[0].network ?? undefined,
    };
  } catch {
    return null;
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function sendError(res: ServerResponse, status: number, code: string, message: string, requestId?: string): void {
  send(res, status, { error: { code, message, ...(requestId ? { request_id: requestId } : {}) } });
}
