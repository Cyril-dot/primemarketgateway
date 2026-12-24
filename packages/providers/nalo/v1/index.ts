/**
 * NALOPAY adapter, v1.
 *
 * Confirmed from official Nalo Postman docs (2026-09-08):
 *
 * Auth:
 *   POST /clientapi/generate-payment-token/
 *   Header: Authorization: Basic <128-hex>
 *   Body:   { merchant_id }
 *   → JWT token, used as header: token: <JWT>
 *
 * Collection fields (POST /clientapi/collection/):
 *   merchant_id, service_name ("MOMO_TRANSACTION"), trans_hash,
 *   account_number, account_name, network ("MTN"|"AT"|"TELECEL"),
 *   amount (number), reference, callback, description, extra_data
 *
 * Callback fields: order_id, status, amount, charges,
 *                  amount_after_charges, reference, extra_data
 * Callback signature: Nalopay-Signature: t=...,s=...
 *   Verify: HMAC-SHA256(secret_key, "{t}.{raw_body}")
 */

import {
  Ok,
  Err,
  ProviderError,
  toDecimalString,
  fromDecimalString,
  money,
  isLegalTransition,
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
  type Money,
} from '@primemarketpay/providers-contract';
import { HttpClient, msisdn, secureCompare, ipAllowed, hmacSha256Hex } from '@primemarketpay/providers-shared';
import { signCollection, signCheckout } from './signer.js';
import { toNaloNetwork, toCanonicalStatus, toErrorCode, SUCCESS_CODES } from './mapper.js';
import { NaloTokenProvider, type NaloCredentials } from './auth.js';

const KEY     = 'nalo';
const VERSION = 'v1';

export class NaloProviderV1 implements PaymentProvider {
  readonly key     = KEY;
  readonly version = VERSION;
  readonly mode: 'test' | 'live';
  readonly capabilities: ProviderCapabilities;

  private readonly http:         HttpClient;
  private readonly tokens:       NaloTokenProvider;
  private readonly baseUrl:      string;
  private readonly creds:        NaloCredentials;
  private readonly allowedIps:   readonly string[];
  private readonly msisdnFormat: 'LOCAL' | 'INTERNATIONAL';

  constructor(cfg: ProviderConfigRow) {
    this.mode         = cfg.mode;
    this.baseUrl      = cfg.baseUrl.replace(/\/+$/, '');
    this.creds        = cfg.credentials as unknown as NaloCredentials;
    this.msisdnFormat = this.creds.msisdnFormat ?? 'LOCAL';
    this.allowedIps   = (this.creds.allowedIps ?? '').split(',').map(s => s.trim()).filter(Boolean);

    // If NALOPAY_PROXY_URL is set, route all Nalo requests through it.
    // The Cloudflare Worker reads X-Target-URL and forwards to Nalo.
    const proxyUrl = process.env.NALOPAY_PROXY_URL;
    const fetchImpl = proxyUrl
      ? (url: string | URL | Request, init?: RequestInit) => {
          const targetUrl = url.toString();
          const headers = new Headers((init?.headers as Record<string, string> | undefined) ?? {});
          headers.set('X-Target-URL', targetUrl);
          return fetch(proxyUrl, { ...init, headers });
        }
      : undefined;

    this.http = new HttpClient({
      providerKey:      KEY,
      adapterVersion:   VERSION,
      defaultTimeoutMs: 20_000,
      ...(fetchImpl ? { fetchImpl: fetchImpl as typeof fetch } : {}),
    });
    this.tokens = new NaloTokenProvider(this.http, this.baseUrl, this.creds.basicAuth, this.creds.merchantId);

    this.capabilities = {
      collections:      true,
      payouts:          false,
      nativeRefunds:    false,
      hostedCheckout:   true,
      statusQuery:      true,
      cards:            true,
      bankTransfer:     true,
      directMomoPrompt: true,
      networks:         ['MTN', 'TELECEL', 'AIRTELTIGO'],
      currencies:       ['GHS'],
      minAmount:        100n,   // GHS 1.00 (docs show min 0.01 but we enforce 1.00)
      maxAmount:        null,
      ...cfg.capabilitiesOverride,
    };
  }

  supportsNetwork(n: Network): boolean {
    return this.capabilities.networks.includes(n);
  }

  supportsMethod(m: PaymentMethod): boolean {
    if (m === 'mobile_money') return this.capabilities.collections;
    if (m === 'card')         return this.capabilities.cards;
    return this.capabilities.bankTransfer;
  }

  /* ---------------------------------------------------------------- *
   * Collections
   * ---------------------------------------------------------------- */

  async initiateCollection(
    req: CollectionRequest,
    ctx: ProviderContext,
  ): Promise<ProviderResult<CollectionAck>> {
    try {
      return req.method === 'mobile_money'
        ? await this.momoCollection(req, ctx)
        : await this.hostedCheckout(req, ctx);
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /**
   * Direct MoMo push — POST /clientapi/collection/
   *
   * Confirmed field names from official docs:
   *   service_name: "MOMO_TRANSACTION"
   *   network: "MTN" | "AT" | "TELECEL"
   *   account_number, account_name, amount (number), description
   */
  private async momoCollection(
    req: CollectionRequest,
    ctx: ProviderContext,
  ): Promise<ProviderResult<CollectionAck>> {
    if (!req.customer.msisdn) {
      return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires customer.msisdn'));
    }
    if (!req.network) {
      return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires a network'));
    }

    const canonical     = msisdn.normalise(req.customer.msisdn);
    const accountNumber = msisdn.render(canonical, this.msisdnFormat);

    if (msisdn.networkLooksMismatched(canonical, req.network)) {
      ctx.log('warn', '[MoMo] declared network disagrees with prefix — proceeding (MNP)', {
        declared: req.network, chargeId: req.chargeId,
      });
    }

    const signed = signCollection(this.creds.secretKey, {
      merchantId:    this.creds.merchantId,
      accountNumber,
      amount:        req.amount,
      reference:     req.reference,
    });

    const token = await this.tokens.currentToken(ctx);

    const payload = {
      merchant_id:    this.creds.merchantId,
      service_name:   'MOMO_TRANSACTION',
      trans_hash:     signed.transHash,
      account_number: signed.accountNumber,
      account_name:   [req.customer.firstName, req.customer.lastName].filter(Boolean).join(' ') || 'Customer',
      network:        toNaloNetwork(req.network),
      amount:         signed.amount,                 // decimal string e.g. "55.00" — must match hash exactly
      reference:      signed.reference,
      callback:       `${req.callbackUrl}/${this.creds.callbackToken}`,
      description:    req.description,
      extra_data:     { ...req.metadata, chargeId: req.chargeId, ref: req.reference },
    };

    // DEBUG: log exact payload so we can compare against direct call
    ctx.log('info', '[nalo.collection] outbound payload', {
      merchant_id:    payload.merchant_id,
      service_name:   payload.service_name,
      account_number: payload.account_number,
      network:        payload.network,
      amount:         payload.amount,
      reference:      payload.reference,
      callback:       payload.callback,
      trans_hash:     payload.trans_hash,
      hash_input:     `${this.creds.merchantId}${signed.accountNumber}${signed.amount}${signed.reference}`,
    });

    const res = await this.http.send(
      {
        method:  'POST',
        url:     `${this.baseUrl}/clientapi/collection/`,
        headers: { token },
        json:    payload,
        operation: 'nalo.collection',
        chargeId:  req.chargeId,
        retryable: false,
      },
      ctx,
    );

    const body = res.json as NaloEnvelope<{
      order_id?:  string;
      status?:    string;
      amount?:    number;
      otp_code?:  string;
      timestamp?: string;
    }> | null;

    if (!body?.success) {
      if (res.status === 401) this.tokens.invalidate();
      return Err(this.http.error(
        toErrorCode(body?.code, body?.error?.description, res.status),
        `NALOPAY collection rejected: ${body?.error?.description ?? `HTTP ${res.status}`}`,
        { providerCode: body?.code, httpStatus: res.status },
      ));
    }

    const orderId = body.data?.order_id;
    if (!orderId) {
      return Err(this.http.error('PROVIDER_ERROR',
        'NALOPAY accepted the collection but returned no order_id',
        { providerCode: body.code }));
    }

    const ussd = body.data?.otp_code && body.data.otp_code !== 'None'
      ? body.data.otp_code : undefined;

    return Ok({
      providerRef: orderId,
      status:      'requires_action',
      nextAction:  { type: 'await_prompt', expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(), ussdFallback: ussd },
      raw:         body,
    });
  }

  /**
   * Hosted checkout — POST /checkout/session/
   * Confirmed structure from official docs.
   */
  private async hostedCheckout(
    req: CollectionRequest,
    ctx: ProviderContext,
  ): Promise<ProviderResult<CollectionAck>> {
    const orderId = req.chargeId;
    const signed  = signCheckout(this.creds.secretKey, {
      merchantId: this.creds.merchantId,
      orderId,
      totalPrice: req.amount,
      reference:  req.reference,
    });

    const token = await this.tokens.currentToken(ctx);

    const res = await this.http.send(
      {
        method:  'POST',
        url:     `${this.baseUrl}/checkout/session/`,
        headers: { token },
        json: {
          merchant: {
            merchant_id:   this.creds.merchantId,
            order_id:      signed.orderId,
            customer_name: [req.customer.firstName, req.customer.lastName].filter(Boolean).join(' ') || 'Customer',
            referral_url:  req.returnUrl ?? '',
            callback_url:  `${req.callbackUrl}/${this.creds.callbackToken}`,
            trans_hash:    signed.transHash,
            reference:     signed.reference,
            mode:          'ANY',  // let customer choose MoMo or Card on Nalo's page
          },
          summary: {
            products: [{
              name:  req.description || "Payment",
              count: 1,
              price: signed.totalPrice,
            }],
            item_count:  1,
            total_price: signed.totalPrice,
          },
        },
        operation: 'nalo.checkout',
        chargeId:  req.chargeId,
        retryable: false,
      },
      ctx,
    );

    const body = res.json as NaloEnvelope<{ order_id?: string; checkout_url?: string; checkout_timeout?: number }> | null;

    if (!body?.success) {
      if (res.status === 401) this.tokens.invalidate();
      return Err(this.http.error(
        toErrorCode(body?.code, body?.error?.description, res.status),
        `NALOPAY checkout rejected: ${body?.error?.description ?? `HTTP ${res.status}`}`,
        { providerCode: body?.code, httpStatus: res.status },
      ));
    }

    const url = body.data?.checkout_url;
    if (!url || url.startsWith('None')) {
      return Err(this.http.error('PROVIDER_UNAVAILABLE',
        'NALOPAY returned an unprovisioned checkout_url',
        { providerCode: body?.code }));
    }

    const timeoutSec = body.data?.checkout_timeout ?? 1800;
    return Ok({
      providerRef: body.data?.order_id ?? orderId,
      status:      'requires_action',
      nextAction:  { type: 'redirect', url, expiresAt: new Date(Date.now() + timeoutSec * 1000).toISOString() },
      raw:         body,
    });
  }

  /* ---------------------------------------------------------------- *
   * Status query — POST /clientapi/collection-status/
   * ---------------------------------------------------------------- */

  async queryCollectionStatus(
    providerRef: string,
    ctx:         ProviderContext,
  ): Promise<ProviderResult<StatusResult>> {
    try {
      const token = await this.tokens.currentToken(ctx);
      const res   = await this.http.send(
        {
          method:     'POST',
          url:        `${this.baseUrl}/clientapi/collection-status/`,
          headers:    { token },
          json:       { merchant_id: this.creds.merchantId, order_id: providerRef },
          operation:  'nalo.collectionStatus',
          retryable:  true,
          maxRetries: 2,
        },
        ctx,
      );

      const body = res.json as NaloEnvelope<{
        status?:               string;
        amount?:               number | string;
        charges?:              number | string;
        amount_after_charges?: number | string;
        reference?:            string;
        extra_data?:           unknown;
      }> | null;

      if (!body?.success) {
        return Err(this.http.error(
          toErrorCode(body?.code, body?.error?.description, res.status),
          `NALOPAY status query failed: ${body?.error?.description ?? `HTTP ${res.status}`}`,
          { providerCode: body?.code, httpStatus: res.status },
        ));
      }

      const rawAmount = body.data?.amount;
      return Ok({
        status:      toCanonicalStatus(body.data?.status),
        amount:      rawAmount === undefined
                       ? undefined
                       : fromDecimalString(typeof rawAmount === 'number' ? rawAmount.toFixed(2) : String(rawAmount)),
        providerRef,
        raw:         body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  async initiatePayout(_req: PayoutRequest): Promise<ProviderResult<PayoutAck>> {
    return Err(this.http.error('VALIDATION_REJECTED',
      'NALOPAY disbursement is not contracted — route payouts to another provider'));
  }

  async queryPayoutStatus(_ref: string): Promise<ProviderResult<StatusResult>> {
    return Err(this.http.error('VALIDATION_REJECTED', 'NALOPAY payouts unsupported'));
  }

  /* ---------------------------------------------------------------- *
   * Callbacks
   * Nalopay-Signature: t=<unix>,s=<hex>
   * Verify: HMAC-SHA256(secret_key, "{t}.{raw_body}")
   * ---------------------------------------------------------------- */

  verifyCallback(raw: RawCallback): VerificationResult {
    const sigHeader = raw.headers['nalopay-signature'];
    if (sigHeader && this.creds.secretKey) {
      const parts = Object.fromEntries(
        sigHeader.split(',').map(p => { const i = p.indexOf('='); return [p.slice(0,i), p.slice(i+1)]; })
      );
      const t = parts['t'];
      const s = parts['s'];
      if (t && s) {
        const expected = hmacSha256Hex(this.creds.secretKey, `${t}.${raw.body}`);
        if (!secureCompare(expected, s)) {
          return { ok: false, reason: 'Nalopay-Signature mismatch', alert: true };
        }
        return { ok: true, method: 'hmac' };
      }
    }

    // Fallback: path token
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

    const orderId = str(payload.order_id);
    if (!orderId) {
      return Err(this.http.error('VALIDATION_REJECTED',
        'Callback carried no order_id — cannot match to any attempt'));
    }

    const rawAmount = payload.amount;

    return Ok({
      providerRef:         orderId,
      status:              toCanonicalStatus(str(payload.status)),
      amount:              rawAmount == null ? undefined : safeAmount(String(rawAmount)),
      metadata: {
        order_id:             orderId,
        reference:            str(payload.reference),
        charges:              payload.charges,
        amount_after_charges: payload.amount_after_charges,
        extra_data:           payload.extra_data,
      } as Record<string, unknown>,
      kind:                'collection',
      requiresStatusQuery: true,
      raw:                 payload,
    });
  }

  async healthCheck(): Promise<HealthStatus> {
    const t0 = Date.now();
    try {
      await this.tokens.currentToken(silentContext());
      const latencyMs = Date.now() - t0;
      return latencyMs > 5_000
        ? { state: 'degraded', latencyMs, detail: 'token mint slow' }
        : { state: 'healthy', latencyMs };
    } catch (err) {
      return { state: 'down', detail: String(err) };
    }
  }
}

/* ------------------------------------------------------------------ *
 * Internal types
 * ------------------------------------------------------------------ */

interface NaloEnvelope<T> {
  success?: boolean;
  code?:    string;
  data?:    T;
  error?:   { cause?: string; description?: string };
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function safeAmount(s: string): Money | undefined {
  try { return fromDecimalString(s); } catch { return undefined; }
}

function asProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  return new ProviderError({
    code:           'PROVIDER_ERROR',
    message:        `Unhandled NALOPAY adapter error: ${String(err)}`,
    providerKey:    KEY,
    adapterVersion: VERSION,
    cause:          err,
  });
}

function silentContext(): ProviderContext {
  return { recordAttempt: () => {}, log: () => {}, correlationId: 'healthcheck' };
}

export const naloV1Factory = (cfg: ProviderConfigRow) => new NaloProviderV1(cfg);
export { isLegalTransition, toDecimalString };
