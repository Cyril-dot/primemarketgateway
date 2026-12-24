/**
 * Flutterwave v3 adapter.
 *
 * WHY v3 EXISTS ALONGSIDE v4
 *
 * v4 is current, but v3 is what most Ghanaian merchants already hold
 * credentials for, and it is what every tutorial and Stack Overflow
 * answer describes. A live v3 account is also markedly easier to get.
 *
 * THE POINT OF THIS ADAPTER: NO HOSTED CHECKOUT
 *
 * `POST /v3/charges?type=mobile_money_ghana` is server to server. You
 * collect the phone number on your own page, we call this, and the
 * customer gets a push prompt on their handset.
 *
 * There is no Flutterwave page anywhere in that flow. Not hidden behind
 * yours, not framed under it, simply absent. That is the legitimate way
 * to keep another brand out of your checkout, which is why this adapter
 * never touches their hosted `/payments` endpoint and declares
 * hostedCheckout: false so the router cannot send traffic there.
 *
 * Some networks still return a redirect for their own authorisation
 * step, usually an MNO voucher or OTP page rather than a Flutterwave
 * one. We surface it: a customer who must approve something has to be
 * able to see it.
 */

import {
  Ok,
  Err,
  ProviderError,
  toMajorNumber,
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
  type CanonicalStatus,
  type Network,
  type PaymentMethod,
} from '@primemarketpay/providers-contract';
import { HttpClient, msisdn, secureCompare } from '@primemarketpay/providers-shared';

const KEY = 'flutterwave';
const VERSION = 'v3';

export interface FlutterwaveV3Credentials {
  /** FLWSECK-... from Settings, API Keys. Server only. */
  secretKey: string;
  /** FLWPUBK-..., only needed if you also use their inline JS. */
  publicKey?: string;
  /** The dashboard "secret hash", compared against the verif-hash header. */
  secretHash: string;
}

/** Their network names differ from ours, and still predate two rebrands. */
const NETWORK_MAP: Partial<Record<Network, string>> = {
  MTN: 'MTN',
  AIRTELTIGO: 'AIRTEL',
  TELECEL: 'VODAFONE',
};

export class FlutterwaveProviderV3 implements PaymentProvider {
  readonly key = KEY;
  readonly version = VERSION;
  readonly mode: 'test' | 'live';
  readonly capabilities: ProviderCapabilities;

  private readonly http: HttpClient;
  private readonly baseUrl: string;
  private readonly creds: FlutterwaveV3Credentials;

  constructor(cfg: ProviderConfigRow) {
    this.mode = cfg.mode;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.creds = cfg.credentials as unknown as FlutterwaveV3Credentials;
    this.http = new HttpClient({ providerKey: KEY, adapterVersion: VERSION, defaultTimeoutMs: 25_000 });

    this.capabilities = {
      collections: true,
      payouts: true,
      nativeRefunds: true,
      // False on purpose. We do not use their hosted page, so advertising
      // it would let the router send card traffic down a path this
      // adapter does not implement.
      hostedCheckout: false,
      statusQuery: true,
      cards: false,
      bankTransfer: false,
      directMomoPrompt: true,
      networks: ['MTN', 'TELECEL', 'AIRTELTIGO'],
      currencies: ['GHS'],
      minAmount: 100n,          // GHS 1.00. Below this the fees exceed the charge.
      maxAmount: null,          // Their own limits apply and change; we do not duplicate them.
      ...cfg.capabilitiesOverride,
    };
  }

  supportsNetwork(n: Network): boolean {
    return this.capabilities.networks.includes(n);
  }

  supportsMethod(m: PaymentMethod): boolean {
    // Only mobile money. Cards through v3 direct charge would put card
    // data on our servers and drag the whole platform into PCI scope.
    return m === 'mobile_money';
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.creds.secretKey}` };
  }

  /* ---------------------------------------------------------------- *
   * Collection
   * ---------------------------------------------------------------- */

  async initiateCollection(req: CollectionRequest, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>> {
    try {
      if (!req.customer.msisdn || !req.network) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money requires customer.msisdn and network'));
      }

      const network = NETWORK_MAP[req.network];
      if (!network) {
        return Err(this.http.error('VALIDATION_REJECTED', `Flutterwave does not carry ${req.network}`));
      }

      // v3 wants the local form, 0244123456.
      const local = msisdn.toProviderFormat(req.customer.msisdn, 'LOCAL');

      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/charges?type=mobile_money_ghana`,
          headers: this.headers(),
          json: {
            // Our reference is their idempotency handle. A retry with the
            // same tx_ref cannot create a second charge.
            tx_ref: req.reference,
            // v3 takes a decimal amount. This is the only place that
            // conversion happens, through the same function the ledger
            // uses, so the two cannot disagree.
            amount: toMajorNumber(req.amount),
            currency: req.amount.currency,
            network,
            phone_number: local,
            email: req.customer.email ?? `${req.chargeId}@customers.primemarketpay.com`,
            fullname: [req.customer.firstName, req.customer.lastName].filter(Boolean).join(' ') || 'Customer',
            redirect_url: req.returnUrl,
            meta: { ...req.metadata, chargeId: req.chargeId },
          },
          operation: 'flutterwave.v3.charge',
          chargeId: req.chargeId,
          retryable: false,
        },
        ctx,
      );

      const body = res.json as FlwV3Charge | null;

      if (!isSuccess(res.status) || body?.status !== 'success') {
        return Err(this.mapError(body, res.status));
      }

      // Prefer our own tx_ref as the handle. Their numeric id only exists
      // once a charge was accepted, and the case we most need to resolve
      // later is the one where we never got a usable response.
      const providerRef = req.reference;
      const redirect = body.meta?.authorization?.redirect;

      if (redirect) {
        return Ok({
          providerRef,
          status: 'requires_action',
          // The MNO's own authorisation step, not a Flutterwave checkout.
          nextAction: { type: 'redirect', url: redirect, flw_ref: body.data?.flw_ref ?? '' },
          raw: body,
        });
      }

      return Ok({
        providerRef,
        status: 'requires_action',
        nextAction: {
          type: 'await_prompt',
          ussdFallback: req.network === 'MTN' ? '*170#' : '*110#',
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        },
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /**
   * Ask what actually happened.
   *
   * By tx_ref, not by their transaction id, for the reason above.
   */
  async validateOtp(flwRef: string, otp: string, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>> {
    try {
      const res = await this.http.send(
        {
          method: 'POST',
          url: `/validate-charge`,
          headers: this.headers(),
          json: { flw_ref: flwRef, otp, type: 'mobile_money_ghana' },
          operation: 'flutterwave.v3.validateOtp',
          retryable: false,
        },
        ctx,
      );

      const body = res.json as FlwV3Charge | null;
      if (!isSuccess(res.status) || body?.status !== 'success') {
        return Err(this.mapError(body, res.status));
      }

      return Ok({
        providerRef: flwRef,
        status: 'requires_action',
        nextAction: {
          type: 'await_prompt',
          ussdFallback: '*170#',
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        },
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  async queryCollectionStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const res = await this.http.send(
        {
          method: 'GET',
          url: `${this.baseUrl}/transactions/verify_by_reference?tx_ref=${encodeURIComponent(providerRef)}`,
          headers: this.headers(),
          operation: 'flutterwave.v3.verify',
          retryable: true,
        },
        ctx,
      );

      const body = res.json as FlwV3Verify | null;

      if (!isSuccess(res.status) || body?.status !== 'success') {
        // "No transaction found" is a real answer rather than an error:
        // the charge never reached them, so nobody was debited.
        const notFound = res.status === 404 || /no transaction|not found/i.test(body?.message ?? '');
        return Ok({
          status: notFound ? 'failed' : 'unknown',
          providerRef,
          raw: body ?? {},
        });
      }

      const data = body.data;
      return Ok({
        status: toCanonical(data?.status),
        providerRef,
        amount: data?.amount !== undefined ? fromDecimalString(Number(data.amount).toFixed(2)) : undefined,
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Payouts
   * ---------------------------------------------------------------- */

  async initiatePayout(req: PayoutRequest, ctx: ProviderContext): Promise<ProviderResult<PayoutAck>> {
    try {
      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/transfers`,
          headers: this.headers(),
          json: req.destination.kind === 'mobile_money'
            ? {
                account_bank: req.destination.network,
                account_number: msisdn.toProviderFormat(req.destination.msisdn, 'LOCAL'),
                amount: toMajorNumber(req.amount),
                currency: req.amount.currency,
                beneficiary_name: req.destination.accountName,
                reference: req.reference,
                narration: req.narration,
              }
            : {
                account_bank: req.destination.bankCode,
                account_number: req.destination.accountNumber,
                amount: toMajorNumber(req.amount),
                currency: req.amount.currency,
                beneficiary_name: req.destination.accountName,
                reference: req.reference,
                narration: req.narration,
              },
          operation: 'flutterwave.v3.transfer',
          retryable: false,
        },
        ctx,
      );

      const body = res.json as FlwV3Transfer | null;
      if (!isSuccess(res.status) || body?.status !== 'success' || !body.data?.id) {
        return Err(this.mapError(body, res.status));
      }

      return Ok({ providerRef: String(body.data.id), status: 'processing', raw: body });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  async queryPayoutStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const res = await this.http.send(
        {
          method: 'GET',
          url: `${this.baseUrl}/transfers/${encodeURIComponent(providerRef)}`,
          headers: this.headers(),
          operation: 'flutterwave.v3.transferStatus',
          retryable: true,
        },
        ctx,
      );

      const body = res.json as FlwV3Transfer | null;
      if (!isSuccess(res.status) || body?.status !== 'success') {
        return Ok({ status: 'unknown', providerRef, raw: body ?? {} });
      }
      return Ok({ status: toCanonical(body.data?.status), providerRef, raw: body });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Callbacks
   * ---------------------------------------------------------------- */

  /**
   * v3 sends `verif-hash`, which is the dashboard secret VERBATIM rather
   * than an HMAC over the body.
   *
   * That proves the sender knows the secret but says nothing about the
   * payload, so a body altered in transit would still verify. Every v3
   * callback is therefore a doorbell only, and the worker re-queries
   * before the ledger is touched.
   *
   * The comparison is still constant time: leaking the secret a byte at
   * a time through response timing would be worse again.
   */
  verifyCallback(raw: RawCallback): VerificationResult {
    const supplied = raw.headers['verif-hash'] ?? raw.headers['Verif-Hash'] ?? '';
    if (!supplied || !this.creds.secretHash || !secureCompare(supplied, this.creds.secretHash)) {
      return { ok: false, reason: 'verif-hash mismatch', alert: true };
    }
    return { ok: true, method: 'shared_secret' };
  }

  parseCallback(raw: RawCallback): ProviderResult<ParsedCallbackEvent> {
    let payload: FlwV3Webhook;
    try {
      payload = JSON.parse(raw.body) as FlwV3Webhook;
    } catch {
      return Err(this.http.error('VALIDATION_REJECTED', 'Flutterwave v3 callback body was not JSON'));
    }

    const data = payload.data ?? {};
    const ref = data.tx_ref ?? payload.txRef;
    if (!ref) {
      return Err(this.http.error('VALIDATION_REJECTED', 'Flutterwave v3 callback carried no tx_ref'));
    }

    const flwRef = data.flw_ref;
    return Ok({
      providerRef: ref,
      // Claimed, never believed. requiresStatusQuery is what stops a
      // forged callback from moving money.
      status: toCanonical(data.status),
      amount: data.amount !== undefined ? fromDecimalString(Number(data.amount).toFixed(2)) : undefined,
      metadata: { ...data.meta, ...(flwRef ? { flw_ref: flwRef } : {}) },
      kind: (payload.event ?? '').startsWith('transfer') ? 'payout' : 'collection',
      requiresStatusQuery: true,
      raw: payload,
    });
  }

  async healthCheck(): Promise<HealthStatus> {
    const t0 = Date.now();
    try {
      const res = await fetch(`${this.baseUrl}/banks/GH`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(8_000),
      });
      const latencyMs = Date.now() - t0;
      if (!res.ok) return { state: 'down', detail: `HTTP ${res.status}` };
      return latencyMs > 5_000
        ? { state: 'degraded', latencyMs, detail: 'slow response from Flutterwave' }
        : { state: 'healthy', latencyMs };
    } catch (err) {
      return { state: 'down', detail: String(err) };
    }
  }

  private mapError(body: FlwV3Base | null, httpStatus: number): ProviderError {
    const msg = body?.message ?? `HTTP ${httpStatus}`;
    const m = msg.toLowerCase();

    let code: Parameters<HttpClient['error']>[0];
    if (httpStatus === 401 || httpStatus === 403) code = 'AUTH_ERROR';
    else if (m.includes('insufficient')) code = 'INSUFFICIENT_FUNDS';
    else if (/invalid|required|must be|not supported|unsupported/.test(m)) code = 'VALIDATION_REJECTED';
    else if (httpStatus >= 500 || /unavailable|try again/.test(m)) code = 'PROVIDER_UNAVAILABLE';
    // Anything unrecognised is ambiguous, which is failover-unsafe. An
    // unmapped message might mean the charge went through.
    else code = 'AMBIGUOUS';

    return this.http.error(code, `Flutterwave v3: ${msg}`);
  }
}

/* ------------------------------------------------------------------ */

function toCanonical(raw: string | undefined): CanonicalStatus {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'successful':
    case 'success':
    case 'completed':
      return 'succeeded';
    case 'failed':
    case 'declined':
    case 'cancelled':
      return 'failed';
    case 'pending':
    case 'processing':
      return 'processing';
    default:
      // Never infer failure from a status we do not recognise. That is
      // how customers get charged twice.
      return 'unknown';
  }
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

function asProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  return new ProviderError({
    code: 'PROVIDER_ERROR',
    message: `Unhandled Flutterwave v3 adapter error: ${String(err)}`,
    providerKey: KEY,
    adapterVersion: VERSION,
    cause: err,
  });
}

interface FlwV3Base {
  status?: string;
  message?: string;
}

interface FlwV3Charge extends FlwV3Base {
  data?: { id?: number | string; flw_ref?: string; status?: string };
  meta?: { authorization?: { redirect?: string; mode?: string } };
}

interface FlwV3Verify extends FlwV3Base {
  data?: { id?: number | string; status?: string; amount?: number; tx_ref?: string; processor_response?: string };
}

interface FlwV3Transfer extends FlwV3Base {
  data?: { id?: number | string; status?: string };
}

interface FlwV3Webhook {
  event?: string;
  txRef?: string;
  data?: { tx_ref?: string; flw_ref?: string; status?: string; amount?: number; meta?: Record<string, unknown> };
}
