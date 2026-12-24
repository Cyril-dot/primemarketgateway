/**
 * expressPay adapter, v1.  (expressPay Ghana Ltd, Accra)
 *
 * Shape of this API, and why the adapter looks the way it does:
 *
 *   POST /api/submit.php    form-encoded, returns { status, token, order-id }
 *   → redirect customer to  /api/checkout.php?token=<token>
 *   POST /api/query.php     form-encoded, returns { result, result-text, ... }
 *
 * Three consequences worth naming up front:
 *
 * 1. IT IS HOSTED-CHECKOUT ONLY for our purposes. There is a Merchant Direct API
 *    that accepts raw PANs, and we will not touch it — that is PCI-DSS SAQ-D
 *    scope (architecture §9), and it is not a v1 problem. Card data stays on
 *    expressPay's page.
 *
 * 2. NO DIRECT MOMO PROMPT. The customer picks MoMo on expressPay's page. So
 *    this adapter declares directMomoPrompt=false, and the routing engine will
 *    not select it for a charge that has already collected an MSISDN and
 *    promised the customer a push prompt. Failing over from Nalo-momo to
 *    expressPay is a *different customer experience*, not a transparent retry.
 *
 * 3. THE CALLBACK CARRIES NO STATUS. expressPay POSTs the token to your post-url
 *    and expects you to call query.php. So `requiresStatusQuery` is true and
 *    non-negotiable here — unlike Nalo, where it's defence in depth, on
 *    expressPay it is the only way to learn the outcome at all.
 *
 * Credentials are a merchant-id + api-key pair sent in the form body of every
 * call. They are effectively a bearer secret: redact them everywhere.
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

const KEY = 'expresspay';
const VERSION = 'v1';

export interface ExpressPayCredentials {
  merchantId: string;
  apiKey: string;
  /** Our own path secret, since expressPay does not sign its post-url callback. */
  callbackToken: string;
  allowedIps?: string;
}

/**
 * query.php result codes.
 *   1 = Success, 2 = Declined, 3 = No transaction data available, 4 = Pending
 *
 * `3` is the subtle one. "No transaction data available" is NOT a failure — it
 * usually means the customer hasn't finished on the hosted page yet, or the
 * token was issued seconds ago. Mapping it to `failed` would abandon live
 * charges; we map it to `processing` and let the poller keep asking, escalating
 * to manual review only after the backoff schedule is exhausted.
 */
const RESULT_MAP: Record<number, 'succeeded' | 'failed' | 'processing'> = {
  1: 'succeeded',
  2: 'failed',
  3: 'processing',
  4: 'processing',
};

export class ExpressPayProviderV1 implements PaymentProvider {
  readonly key = KEY;
  readonly version = VERSION;
  readonly mode: 'test' | 'live';
  readonly capabilities: ProviderCapabilities;

  private readonly http: HttpClient;
  private readonly baseUrl: string;
  private readonly creds: ExpressPayCredentials;
  private readonly allowedIps: readonly string[];

  constructor(cfg: ProviderConfigRow) {
    this.mode = cfg.mode;
    // sandbox.expresspaygh.com in test, expresspaygh.com in live — from config,
    // never from a ternary in code, so a mode flip is a DB update not a deploy.
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.creds = cfg.credentials as unknown as ExpressPayCredentials;
    this.allowedIps = (this.creds.allowedIps ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    this.http = new HttpClient({ providerKey: KEY, adapterVersion: VERSION, defaultTimeoutMs: 25_000 });

    this.capabilities = {
      collections: true,
      payouts: false,
      nativeRefunds: false,
      hostedCheckout: true,
      statusQuery: true,
      cards: true,
      bankTransfer: false,
      directMomoPrompt: false, // see note 2 in the file header
      networks: ['MTN', 'TELECEL', 'AIRTELTIGO'],
      currencies: ['GHS'],
      minAmount: 100n,
      maxAmount: null,
      ...cfg.capabilitiesOverride,
    };
  }

  supportsNetwork(n: Network): boolean {
    return this.capabilities.networks.includes(n);
  }

  supportsMethod(m: PaymentMethod): boolean {
    if (m === 'bank_transfer') return false;
    return true;
  }

  /* ---------------------------------------------------------------- *
   * Collection — submit.php, then hand back the checkout redirect
   * ---------------------------------------------------------------- */

  async initiateCollection(req: CollectionRequest, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>> {
    try {
      const form: Record<string, string> = {
        'merchant-id': this.creds.merchantId,
        'api-key': this.creds.apiKey,
        currency: req.amount.currency,
        amount: toDecimalString(req.amount),
        // expressPay's order-id is ours and must be unique. We use the chargeId
        // so a query.php response can be tied back without a lookup table.
        'order-id': req.chargeId,
        'order-desc': req.description,
        'redirect-url': req.returnUrl ?? '',
        // post-url is the server-to-server callback. Our shared secret rides in
        // the path because expressPay does not sign this request.
        'post-url': `${req.callbackUrl}/${this.creds.callbackToken}`,
        'account-number': req.customer.msisdn ? msisdn.render(msisdn.normalise(req.customer.msisdn), 'LOCAL') : req.chargeId.slice(0, 12),
      };

      if (req.customer.firstName) form.firstname = req.customer.firstName;
      if (req.customer.lastName) form.lastname = req.customer.lastName;
      if (req.customer.email) form.email = req.customer.email;
      if (req.customer.msisdn) form.phonenumber = msisdn.render(msisdn.normalise(req.customer.msisdn), 'LOCAL');

      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/api/submit.php`,
          form,
          operation: 'expresspay.submit',
          chargeId: req.chargeId,
          retryable: false, // creates a payable invoice; never blind-retry
        },
        ctx,
      );

      const body = res.json as ExpressPaySubmitResponse | null;

      // status: 1 = success. Anything else is a rejection with a `message`.
      if (!body || body.status !== 1 || !body.token) {
        const msg = body?.message ?? `HTTP ${res.status}`;
        return Err(this.http.error(submitErrorCode(msg, res.status), `expressPay submit rejected: ${msg}`, { httpStatus: res.status, raw: body }));
      }

      // The token IS the transaction handle for query.php and for the callback.
      return Ok({
        providerRef: body.token,
        status: 'requires_action',
        nextAction: {
          type: 'redirect',
          url: `${this.baseUrl}/api/checkout.php?token=${encodeURIComponent(body.token)}`,
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        },
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Status — query.php. On expressPay this is the primary signal, not a fallback.
   * ---------------------------------------------------------------- */

  async queryCollectionStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/api/query.php`,
          form: {
            'merchant-id': this.creds.merchantId,
            'api-key': this.creds.apiKey,
            token: providerRef,
          },
          operation: 'expresspay.query',
          retryable: true,
          maxRetries: 2,
        },
        ctx,
      );

      const body = res.json as ExpressPayQueryResponse | null;
      if (!body || typeof body.result !== 'number') {
        return Err(this.http.error('PROVIDER_ERROR', `expressPay query returned an unreadable body (HTTP ${res.status})`, { httpStatus: res.status, raw: body }));
      }

      const status = RESULT_MAP[body.result] ?? 'unknown';

      // result 2 (declined) is terminal, so surface WHY for the checkout UI.
      if (status === 'failed') {
        ctx.log('info', '[expresspay] charge declined', { resultText: body['result-text'], providerRef });
      }

      return Ok({
        status,
        amount: body.amount ? safeAmount(String(body.amount)) : undefined,
        providerRef,
        providerTransactionId: body['transaction-id'],
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  async initiatePayout(_req: PayoutRequest): Promise<ProviderResult<PayoutAck>> {
    return Err(this.http.error('VALIDATION_REJECTED', 'expressPay adapter does not implement payouts'));
  }

  async queryPayoutStatus(_ref: string): Promise<ProviderResult<StatusResult>> {
    return Err(this.http.error('VALIDATION_REJECTED', 'expressPay adapter does not implement payouts'));
  }

  /* ---------------------------------------------------------------- *
   * Callback — a doorbell with no message
   * ---------------------------------------------------------------- */

  verifyCallback(raw: RawCallback): VerificationResult {
    const supplied = raw.pathParams?.token ?? '';
    if (!supplied || !secureCompare(supplied, this.creds.callbackToken)) {
      return { ok: false, reason: 'bad callback token', alert: true };
    }
    if (raw.sourceIp && !ipAllowed(raw.sourceIp, this.allowedIps)) {
      // expressPay documents IP verification on their side; ask them for theirs
      // and populate allowedIps. Until then this is a no-op (empty = allow).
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

    const token = str(payload.token) ?? str(payload['transaction-token']);
    if (!token) {
      return Err(this.http.error('VALIDATION_REJECTED', 'expressPay callback carried no token — nothing to correlate'));
    }

    return Ok({
      providerRef: token,
      // NOT a status. The callback tells us "something happened to this token",
      // and query.php tells us what. Reporting `processing` here keeps the
      // charge open until the worker's status query resolves it.
      status: 'processing',
      metadata: undefined, // expressPay round-trips no metadata; correlation is by order-id/token
      kind: 'collection',
      requiresStatusQuery: true, // mandatory, not defensive
      raw: payload,
    });
  }

  async healthCheck(): Promise<HealthStatus> {
    const t0 = Date.now();
    try {
      // No dedicated health endpoint. A query for a bogus token still exercises
      // auth and reachability, and returns result 3 rather than an error.
      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/api/query.php`,
          form: { 'merchant-id': this.creds.merchantId, 'api-key': this.creds.apiKey, token: 'healthcheck-probe' },
          operation: 'expresspay.health',
          retryable: false,
          timeoutMs: 8_000,
        },
        silentContext(),
      );
      const latencyMs = Date.now() - t0;
      if (res.status >= 500) return { state: 'down', detail: `HTTP ${res.status}` };
      return latencyMs > 5_000 ? { state: 'degraded', latencyMs, detail: 'slow query.php' } : { state: 'healthy', latencyMs };
    } catch (err) {
      return { state: 'down', detail: String(err) };
    }
  }
}

/* ------------------------------------------------------------------ *
 * Wire shapes
 * ------------------------------------------------------------------ */

interface ExpressPaySubmitResponse {
  status?: number;
  token?: string;
  'order-id'?: string;
  message?: string;
}

interface ExpressPayQueryResponse {
  result?: number;
  'result-text'?: string;
  'order-id'?: string;
  token?: string;
  currency?: string;
  amount?: string | number;
  'auth-code'?: string;
  'transaction-id'?: string;
  'date-processed'?: string;
}

function submitErrorCode(message: string, httpStatus: number) {
  const m = message.toLowerCase();
  if (m.includes('invalid credentials') || m.includes('api-key') || m.includes('merchant')) return 'AUTH_ERROR' as const;
  if (m.includes('invalid ip')) return 'AUTH_ERROR' as const; // your server IP isn't verified with expressPay
  if (m.includes('duplicate') || m.includes('order-id')) return 'DUPLICATE_REFERENCE' as const;
  if (httpStatus >= 500) return 'PROVIDER_UNAVAILABLE' as const;
  return 'VALIDATION_REJECTED' as const;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function safeAmount(s: string) {
  try {
    return fromDecimalString(s);
  } catch {
    return undefined;
  }
}

function asProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  return new ProviderError({
    code: 'PROVIDER_ERROR',
    message: `Unhandled expressPay adapter error: ${String(err)}`,
    providerKey: KEY,
    adapterVersion: VERSION,
    cause: err,
  });
}

function silentContext(): ProviderContext {
  return { recordAttempt: () => {}, log: () => {}, correlationId: 'healthcheck' };
}

export const expressPayV1Factory = (cfg: ProviderConfigRow) => new ExpressPayProviderV1(cfg);
