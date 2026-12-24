/**
 * RushPay adapter, v1.
 *
 * Implements PaymentProvider against the RushPay Merchant API v2
 * (https://core.rushpay.cash/api/v1).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE FLOW, AND WHY IT IS THREE CALLS
 * ─────────────────────────────────────────────────────────────────────────
 *
 *   1. POST /merchant/payments/create              X-API-Key
 *        → payment_reference, status "pending"
 *   2. POST /merchant/payments/widget-session      X-API-Key
 *        → widget_session_token (expires in ~900s)
 *   3. POST /merchant/payments/initiate-mobile-money
 *        X-RushPay-Widget-Session  (NOT the API key)
 *        → the push lands on the handset
 *
 * Then GET /merchant/payments/status?payment_reference=... to settle.
 *
 * The middle call is the surprising one. RushPay's initiate endpoints belong
 * to their browser widget, and they authenticate with a short-lived session
 * scoped to ONE payment_reference — the whole point being that a browser can
 * act without ever holding the merchant's API key. Sending X-API-Key to
 * initiate-mobile-money returns "X-RushPay-Widget-Session header required".
 * A server is allowed to mint and spend that session itself; verified live.
 *
 * All three calls happen inside initiateCollection(). One PrimeMarket Pay collection
 * is one RushPay charge, or it is an error — never a half-created payment
 * somebody has to reconcile by hand.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * VERIFIED LIVE (2026-08-12), NOT GUESSED
 * ─────────────────────────────────────────────────────────────────────────
 *
 * The initiate call takes `phone` and `provider` — NOT `phone_number` and
 * `network`, which is what the endpoint's name suggests and what an earlier
 * version of this adapter sent. Its success response:
 *
 *   { "reference": "DEP_D88794FABA10385D",
 *     "requires_otp": false,
 *     "display_text": "Please complete the authorisation process by
 *                      inputting your PIN on your mobile device",
 *     "charge_status": "pay_offline",
 *     "amount": "1.00",
 *     "deposit_fee": "0.02",
 *     "deposit_total": "1.02",
 *     "deposit_fee_mode": "added_to_total",
 *     "payment_reference": "API...",
 *     "provider": "mtn",
 *     "source": "paystack",
 *     "authorization_url": null }
 *
 * Two things in there change behaviour and must not be hardcoded:
 *
 *   requires_otp — false for MTN today, routed via Paystack. It is a FIELD,
 *     not a constant. If RushPay reroutes, or another network behaves
 *     differently, it can be true, and the customer then needs an OTP box
 *     rather than a "check your phone" message. We branch on it.
 *
 *   deposit_fee / deposit_total — the customer is debited MORE than the
 *     amount we asked for (GHS 1.02 to deliver GHS 1.00), because
 *     deposit_fee_mode is "added_to_total". Our ledger records the gross we
 *     requested, which stays correct, but the figure on the customer's
 *     handset differs. We surface it in `raw` so a checkout can show the
 *     real number instead of letting the customer discover it mid-payment.
 *
 * Still NOT verified:
 *   - whether callbacks are signed. Nothing in the docs says they are, so
 *     this adapter treats them as unsigned (see verifyCallback).
 *   - the exact `provider` strings beyond "MTN", which is confirmed working.
 */

import {
  Ok,
  Err,
  ProviderError,
  toDecimalString,
  fromDecimalString,
  type PaymentProvider,
  type ProviderConfigRow,
  type ProviderContext,
  type ProviderResult,
  type CollectionRequest,
  type CollectionAck,
  type PayoutRequest,
  type PayoutAck,
  type StatusResult,
  type RawCallback,
  type ParsedCallbackEvent,
  type VerificationResult,
  type ProviderCapabilities,
  type HealthStatus,
  type Network,
  type PaymentMethod,
} from '@primemarketpay/providers-contract';
import { HttpClient, msisdn, secureCompare, ipAllowed } from '@primemarketpay/providers-shared';
import { toCanonicalStatus, toErrorCode, toRushPayNetwork } from './mapper.js';

const KEY = 'rushpay';
const VERSION = 'v1';

/** How long a MoMo push stays actionable on the handset. */
const PROMPT_TTL_MS = 5 * 60_000;

export interface RushPayCredentials {
  /** From the RushPay dashboard → API Keys. Server-side only, never shipped to a browser. */
  apiKey: string;
  /** Our own secret, appended to callback_url so we can tell real callbacks from noise. */
  callbackToken: string;
  /** Optional comma-separated allowlist for callback source IPs. */
  allowedIps?: string;
  /** 'LOCAL' (0244123456) or 'INTERNATIONAL' (233244123456). [VERIFY] against a live call. */
  msisdnFormat?: 'LOCAL' | 'INTERNATIONAL';
  /**
   * Override the outbound User-Agent.
   *
   * RushPay's API sits behind Cloudflare, and as of 2026-08-12 requests from
   * datacentre IPs get a "Just a moment..." browser challenge (HTTP 403 with
   * an HTML body) that no server can solve. The same call from a residential
   * connection succeeds with the same key.
   *
   * Cloudflare's Browser Integrity Check keys partly on User-Agent, so a
   * browser-shaped UA sometimes clears it. Sometimes. If the challenge is a
   * Managed Challenge rather than BIC, no header will help and you need the
   * relay described in RUSHPAY_RELAY.md instead.
   *
   * This is a workaround for a misconfiguration on their side — an API path
   * should never be behind a browser challenge. Remove it once RushPay
   * excludes /api/v1/* and the default UA works again.
   */
  userAgent?: string;
  /**
   * Sent as X-Relay-Token when RUSHPAY_BASE_URL points at our own relay.
   *
   * Ignored by RushPay itself, so it is harmless when talking to them
   * directly. The relay rejects anything without it — an open forwarder on
   * the public internet is found and abused within hours, and this one has
   * API keys passing through it.
   */
  relayToken?: string;
}

interface RushPayEnvelope<T> {
  success?: boolean;
  message?: string;
  error?: string;
  data?: T;
}

interface CreateData {
  payment_reference?: string;
  status?: string;
  amount?: string;
  currency?: string;
}

interface WidgetSessionData {
  widget_session_token?: string;
  expires_in?: number;
}

interface InitiateMomoData {
  reference?: string;
  requires_otp?: boolean;
  display_text?: string;
  charge_status?: string;
  deposit_fee?: string;
  deposit_total?: string;
  deposit_fee_mode?: string;
  provider?: string;
  source?: string;
  authorization_url?: string | null;
}

interface StatusData {
  payment_reference?: string;
  status?: string;
  amount?: string;
  paid_at?: string;
}

export class RushPayProviderV1 implements PaymentProvider {
  readonly key = KEY;
  readonly version = VERSION;
  readonly mode: 'test' | 'live';
  readonly capabilities: ProviderCapabilities;

  private readonly http: HttpClient;
  private readonly baseUrl: string;
  private readonly creds: RushPayCredentials;
  private readonly allowedIps: readonly string[];
  private readonly msisdnFormat: 'LOCAL' | 'INTERNATIONAL';

  constructor(cfg: ProviderConfigRow) {
    this.mode = cfg.mode;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.creds = cfg.credentials as unknown as RushPayCredentials;
    this.msisdnFormat = this.creds.msisdnFormat ?? 'LOCAL';
    this.allowedIps = (this.creds.allowedIps ?? '').split(',').map((s) => s.trim()).filter(Boolean);

    this.http = new HttpClient({
      providerKey: KEY,
      adapterVersion: VERSION,
      defaultTimeoutMs: 20_000,
      // Undefined falls back to the honest "PrimeMarket Pay/1.0" default. Only set
      // this if Cloudflare is challenging you — see RushPayCredentials.
      userAgent: this.creds.userAgent || undefined,
    });

    this.capabilities = {
      collections: true,
      payouts: false,          // RushPay has a Payouts product; not contracted on this account yet
      nativeRefunds: false,
      hostedCheckout: false,   // deliberately not used — see the header
      statusQuery: true,       // GET /merchant/payments/status
      cards: false,            // RushPay has a card initiate endpoint; out of scope for this adapter
      bankTransfer: false,
      directMomoPrompt: true,  // the entire point of this gateway
      networks: ['MTN', 'TELECEL', 'AIRTELTIGO'],
      currencies: ['GHS'],
      minAmount: 100n,         // GHS 1.00
      maxAmount: null,
      ...cfg.capabilitiesOverride,
    };
  }

  /**
   * Auth headers for every outbound call.
   *
   * The relay token rides alongside the API key rather than replacing it:
   * RushPay ignores the extra header, so the same code path works whether we
   * are talking to them directly or through our own relay. One less thing to
   * get wrong when the relay is eventually deleted.
   */
  private authHeaders(): Record<string, string> {
    return { 'x-api-key': this.creds.apiKey, ...this.relayHeaders() };
  }

  /**
   * Relay token only — for calls that authenticate with a widget session
   * instead of the API key. Sending the key alongside would be harmless, but
   * a request carrying two credentials invites confusion about which one is
   * actually doing the work.
   */
  private relayHeaders(): Record<string, string> {
    return this.creds.relayToken ? { 'x-relay-token': this.creds.relayToken } : {};
  }

  supportsNetwork(n: Network): boolean {
    return this.capabilities.networks.includes(n);
  }

  supportsMethod(m: PaymentMethod): boolean {
    // Mobile money only. Returning true for cards here would let the router
    // send card traffic to an adapter that cannot complete it, and the
    // customer would discover that at the checkout, not us.
    return m === 'mobile_money' && this.capabilities.collections;
  }

  /* ---------------------------------------------------------------- *
   * Collections
   * ---------------------------------------------------------------- */

  async initiateCollection(req: CollectionRequest, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>> {
    try {
      if (req.method !== 'mobile_money') {
        return Err(this.http.error('VALIDATION_REJECTED', `RushPay adapter handles mobile_money only, got '${req.method}'`));
      }
      if (!req.customer.msisdn) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires customer.msisdn'));
      }
      if (!req.network) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires a network'));
      }

      const canonical = msisdn.normalise(req.customer.msisdn);
      if (msisdn.networkLooksMismatched(canonical, req.network)) {
        // Warn only, never block. Ghana has had number portability since 2011,
        // so a 024 number legitimately lives on Telecel. Refusing here would
        // reject real customers to protect a prefix table.
        ctx.log('warn', '[RushPay] declared network disagrees with prefix — proceeding anyway', {
          declared: req.network,
          chargeId: req.chargeId,
        });
      }

      /* ---- Step 1: create the payment ------------------------------- */

      const created = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/merchant/payments/create`,
          headers: this.authHeaders(),
          json: {
            // RushPay takes a DECIMAL STRING, not minor units. Sending 14999
            // here charges GHS 14,999.00 instead of GHS 149.99.
            amount: toDecimalString(req.amount),
            description: req.description,
            // Our secret lives in the path so an unsigned callback still has
            // to prove it knows something only we and RushPay share.
            callback_url: `${req.callbackUrl}/${this.creds.callbackToken}`,
            // §7: attribution depends entirely on this round-tripping. If
            // RushPay ever drops metadata from its callback, the status query
            // in step 3 is what saves us — which is why requiresStatusQuery
            // is hardcoded true below.
            metadata: {
              ...req.metadata,
              chargeId: req.chargeId,
              ref: req.reference,
              idempotencyKey: req.idempotencyKey,
            },
          },
          operation: 'rushpay.create',
          chargeId: req.chargeId,
          // Safe to retry: this only mints a pending record, it does not
          // touch anyone's wallet. The debit happens in step 2.
          retryable: true,
          maxRetries: 2,
        },
        ctx,
      );

      const createdBody = created.json as RushPayEnvelope<CreateData> | null;
      if (!createdBody?.success) {
        // Include the RAW body, not just a parsed message.
        //
        // RushPay's application always answers with JSON — {success:false,
        // message:"..."} — so a rejection carrying NO parseable body did not
        // come from RushPay at all. It came from something in front of them:
        // a WAF, a CDN, a bot filter. That distinction is the whole diagnosis
        // and it is invisible if you only log `body.message`, because there
        // isn't one. Hours were lost to a bare "HTTP 403" before this line
        // existed.
        const msg = createdBody?.message ?? createdBody?.error ?? describeBodylessFailure(created.status, created.text);
        return Err(
          this.http.error(toErrorCode(created.status, msg), `RushPay payment create rejected: ${msg}`, {
            httpStatus: created.status,
            raw: created.text?.slice(0, 500),
          }),
        );
      }

      const paymentReference = createdBody.data?.payment_reference;
      if (!paymentReference) {
        return Err(
          this.http.error('PROVIDER_ERROR', 'RushPay accepted the create but returned no payment_reference', {
            httpStatus: created.status,
          }),
        );
      }

      /* ---- Step 2: mint a widget session ----------------------------- */
      //
      // The initiate endpoint will not accept X-API-Key. It wants a
      // short-lived session scoped to this one payment_reference. Safe to
      // retry: minting a session moves no money.

      const session = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/merchant/payments/widget-session`,
          headers: this.authHeaders(),
          json: { payment_reference: paymentReference },
          operation: 'rushpay.widgetSession',
          chargeId: req.chargeId,
          retryable: true,
          maxRetries: 2,
        },
        ctx,
      );

      const sessionBody = session.json as RushPayEnvelope<WidgetSessionData> | null;
      const widgetToken = sessionBody?.data?.widget_session_token;
      if (!sessionBody?.success || !widgetToken) {
        const msg = sessionBody?.message ?? sessionBody?.error ?? describeBodylessFailure(session.status, session.text);
        ctx.log('error', '[RushPay] widget-session failed AFTER create — payment_reference is orphaned at RushPay', {
          chargeId: req.chargeId,
          paymentReference,
        });
        return Err(
          this.http.error(toErrorCode(session.status, msg), `RushPay widget session rejected: ${msg}`, {
            httpStatus: session.status,
            raw: { paymentReference },
          }),
        );
      }

      /* ---- Step 3: push the prompt to the handset -------------------- */

      const accountNumber = msisdn.render(canonical, this.msisdnFormat);

      const initiated = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/merchant/payments/initiate-mobile-money`,
          // The session REPLACES the API key here. Sending both is harmless;
          // sending only the key is a 400.
          headers: {
            ...this.relayHeaders(),
            'x-rushpay-widget-session': widgetToken,
          },
          json: {
            payment_reference: paymentReference,
            // `phone` and `provider`. NOT `phone_number` and `network` —
            // verified live; the obvious names are the wrong ones.
            phone: accountNumber,
            provider: toRushPayNetwork(req.network),
          },
          operation: 'rushpay.initiateMomo',
          chargeId: req.chargeId,
          // NEVER retry a debit. A timeout here means we do not know whether
          // the prompt went out; retrying could put two prompts on one phone.
          // The charge is left for the status poller to resolve instead.
          retryable: false,
        },
        ctx,
      );

      const initBody = initiated.json as RushPayEnvelope<InitiateMomoData> | null;
      if (!initBody?.success) {
        const msg = initBody?.message ?? initBody?.error ?? describeBodylessFailure(initiated.status, initiated.text);

        // The payment_reference EXISTS at RushPay even though the push failed.
        // Log it loudly: if this turns out to be a false negative — the push
        // did land — this is the only line connecting our chargeId to their
        // reference, and support will need it.
        ctx.log('error', '[RushPay] momo initiate failed AFTER create — payment_reference is orphaned at RushPay', {
          chargeId: req.chargeId,
          paymentReference,
          httpStatus: initiated.status,
          message: msg,
        });

        return Err(
          this.http.error(toErrorCode(initiated.status, msg), `RushPay MoMo initiate rejected: ${msg}`, {
            httpStatus: initiated.status,
            raw: { paymentReference },
          }),
        );
      }

      const d = initBody.data ?? {};

      // requires_otp is a FIELD, not a constant. False for MTN via Paystack
      // today; if RushPay reroutes or another network behaves differently it
      // can be true, and then the customer needs an OTP box rather than a
      // "check your phone" message. Hardcoding await_prompt here would strand
      // that customer on a screen that never advances.
      const nextAction = d.requires_otp
        ? {
            type: 'submit_otp' as const,
            hint: d.display_text ?? 'Enter the OTP sent to your phone',
          }
        : {
            type: 'await_prompt' as const,
            expiresAt: new Date(Date.now() + PROMPT_TTL_MS).toISOString(),
          };

      // The customer is debited deposit_total, which is MORE than the amount
      // we asked for when deposit_fee_mode is "added_to_total". We do not
      // adjust the ledger — the gross we requested is what we are owed — but
      // a checkout that shows our figure while the handset shows theirs
      // generates support tickets, so pass it up where a UI can read it.
      if (d.deposit_total && d.deposit_total !== toDecimalString(req.amount)) {
        ctx.log('info', '[RushPay] customer is charged more than the requested amount (provider fee)', {
          chargeId: req.chargeId,
          requested: toDecimalString(req.amount),
          customerPays: d.deposit_total,
          fee: d.deposit_fee,
          feeMode: d.deposit_fee_mode,
        });
      }

      return Ok({
        // Their handle, and what every later status query and callback keys on.
        // NOTE: this is the payment_reference from step 1, NOT d.reference —
        // that one (DEP_...) is their internal charge id and the status
        // endpoint does not accept it.
        providerRef: paymentReference,
        status: 'requires_action',
        nextAction,
        raw: {
          create: createdBody,
          initiate: initBody,
          // Hoisted so a checkout does not have to know RushPay's envelope.
          customerPays: d.deposit_total,
          fee: d.deposit_fee,
          feeMode: d.deposit_fee_mode,
          displayText: d.display_text,
        },
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Status query — how every `unknown` charge gets resolved
   * ---------------------------------------------------------------- */

  async queryCollectionStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const res = await this.http.send(
        {
          method: 'GET',
          url: `${this.baseUrl}/merchant/payments/status?payment_reference=${encodeURIComponent(providerRef)}`,
          headers: this.authHeaders(),
          operation: 'rushpay.status',
          retryable: true, // read-only
          maxRetries: 2,
        },
        ctx,
      );

      const body = res.json as RushPayEnvelope<StatusData> | null;
      if (!body?.success) {
        const msg = body?.message ?? body?.error ?? describeBodylessFailure(res.status, res.text);
        return Err(
          this.http.error(toErrorCode(res.status, msg), `RushPay status query failed: ${msg}`, {
            httpStatus: res.status,
          }),
        );
      }

      const rawAmount = body.data?.amount;
      return Ok({
        status: toCanonicalStatus(body.data?.status),
        amount: rawAmount === undefined ? undefined : safeAmount(String(rawAmount)),
        providerRef,
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Payouts — not contracted
   * ---------------------------------------------------------------- */

  async initiatePayout(_req: PayoutRequest): Promise<ProviderResult<PayoutAck>> {
    return Err(
      this.http.error('VALIDATION_REJECTED', 'RushPay payouts are not enabled on this adapter — route payouts to another provider'),
    );
  }

  async queryPayoutStatus(_ref: string): Promise<ProviderResult<StatusResult>> {
    return Err(this.http.error('VALIDATION_REJECTED', 'RushPay payouts unsupported'));
  }

  /* ---------------------------------------------------------------- *
   * Callbacks
   * ---------------------------------------------------------------- */

  /**
   * RushPay's docs describe a callback_url but publish no signature scheme —
   * no HMAC header, no shared hash. So we do not pretend to verify one.
   *
   * Our substitute is the same one the NALOPAY adapter uses: a secret path
   * token that we mint, keep server-side, and send on every single create
   * call. An attacker who wants to forge a callback has to guess it.
   *
   * Runs in webhooks-ingress with a 50ms budget: no I/O, no DB.
   *
   * [VERIFY] If RushPay later documents a signature header, add it here and
   * change the returned method from 'shared_secret' to 'hmac'.
   */
  verifyCallback(raw: RawCallback): VerificationResult {
    const supplied = raw.pathParams?.token ?? '';
    if (!supplied || !secureCompare(supplied, this.creds.callbackToken)) {
      return { ok: false, reason: 'bad callback token', alert: true };
    }
    if (raw.sourceIp && !ipAllowed(raw.sourceIp, this.allowedIps)) {
      return { ok: false, reason: `source IP not allowlisted: ${raw.sourceIp}`, alert: true };
    }
    return { ok: true, method: 'shared_secret' };
  }

  parseCallback(raw: RawCallback): ProviderResult<ParsedCallbackEvent> {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw.body) as Record<string, unknown>;
    } catch {
      payload = Object.fromEntries(new URLSearchParams(raw.body).entries());
    }

    // RushPay wraps most responses in {success, data}. A callback may arrive
    // either wrapped or flat depending on the product, so accept both rather
    // than dropping a real settlement over an envelope.
    const data = (isObject(payload.data) ? payload.data : payload) as Record<string, unknown>;

    const providerRef = str(data.payment_reference) ?? str(payload.payment_reference);
    if (!providerRef) {
      return Err(
        this.http.error('VALIDATION_REJECTED', 'RushPay callback carried no payment_reference — cannot be matched to any attempt'),
      );
    }

    const rawAmount = data.amount;

    return Ok({
      providerRef,
      status: toCanonicalStatus(str(data.status)),
      amount: rawAmount === undefined || rawAmount === null ? undefined : safeAmount(String(rawAmount)),
      metadata: isObject(data.metadata) ? (data.metadata as Record<string, unknown>) : undefined,
      kind: 'collection',
      // The body is UNSIGNED. Treat it as a doorbell, not a statement: the
      // worker re-queries /status before anything touches the ledger, and the
      // credited figure comes from our own intent rather than this payload.
      requiresStatusQuery: true,
      raw: payload,
    });
  }

  /* ---------------------------------------------------------------- *
   * Health
   * ---------------------------------------------------------------- */

  /**
   * RushPay publishes no health endpoint, so we probe the cheapest
   * authenticated read there is: a status query for a reference that cannot
   * exist. A 4xx proves the API is up AND our key is accepted, which is
   * more than a 200 from an unauthenticated ping would tell us.
   */
  async healthCheck(): Promise<HealthStatus> {
    const t0 = Date.now();
    try {
      const res = await this.http.send(
        {
          method: 'GET',
          url: `${this.baseUrl}/merchant/payments/status?payment_reference=healthcheck-nonexistent`,
          headers: this.authHeaders(),
          operation: 'rushpay.health',
          retryable: false,
          timeoutMs: 5_000,
        },
        silentContext(),
      );

      const latencyMs = Date.now() - t0;

      // 401/403 means our key is wrong. That is "down" for our purposes —
      // the service is fine but we cannot use it, and reporting healthy
      // would keep the router sending charges into a wall.
      if (res.status === 401 || res.status === 403) {
        return { state: 'down', detail: `RushPay rejected our API key (HTTP ${res.status})` };
      }
      if (res.status >= 500) {
        return { state: 'down', detail: `RushPay returned HTTP ${res.status}` };
      }
      if (latencyMs > 5_000) {
        return { state: 'degraded', latencyMs, detail: 'status endpoint slow' };
      }
      return { state: 'healthy', latencyMs };
    } catch (err) {
      return { state: 'down', detail: String(err) };
    }
  }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/**
 * Turns an unparseable error response into something a human can act on.
 *
 * A 403 from RushPay's own application arrives as JSON with a `message`. A 403
 * with an HTML body, or an empty one, was produced by infrastructure sitting in
 * front of them — most often Cloudflare, which challenges datacentre IPs. Those
 * two failures need completely different fixes, and "HTTP 403" tells you
 * neither. Hours went into that distinction; keep this.
 */
function describeBodylessFailure(status: number, text: string | undefined): string {
  const snippet = (text ?? '').trim();

  if (!snippet) {
    return `HTTP ${status} with an EMPTY body — this did not come from RushPay's application, ` +
      `which always returns JSON. Something in front of them refused the request (WAF / CDN / bot filter). ` +
      `Check whether your server's outbound IP is allowed.`;
  }

  const looksLikeHtml = /^\s*<(!doctype|html)/i.test(snippet);
  if (looksLikeHtml) {
    const title = /<title[^>]*>([^<]{0,120})<\/title>/i.exec(snippet)?.[1]?.trim();
    return `HTTP ${status} with an HTML body${title ? ` ("${title}")` : ''} — a block page, not a RushPay API response. ` +
      `Almost always a WAF or CDN rejecting the caller before RushPay sees it.`;
  }

  return `HTTP ${status}: ${snippet.slice(0, 200)}`;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function safeAmount(s: string) {
  try {
    return fromDecimalString(s);
  } catch {
    // A malformed amount must not throw inside a callback parse. The worker
    // re-queries anyway; an absent amount is recoverable, a crashed parse
    // loses the whole event.
    return undefined;
  }
}

function asProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  return new ProviderError({
    code: 'PROVIDER_ERROR',
    message: `Unhandled RushPay adapter error: ${String(err)}`,
    providerKey: KEY,
    adapterVersion: VERSION,
    cause: err,
  });
}

function silentContext(): ProviderContext {
  return { recordAttempt: () => {}, log: () => {}, correlationId: 'healthcheck' };
}

export const rushpayV1Factory = (cfg: ProviderConfigRow) => new RushPayProviderV1(cfg);
