/**
 * MojoPay provider adapter (v1) — direct MoMo collections and payouts
 * over the MojoPay Omni API (https://omni.mojo-pay.com/v1).
 *
 * Built 2026-10-19 when the owner ordered MojoPay added as a full
 * second rail beside BluPay, with an admin toggle choosing the active
 * gateway. The round trip was proven live the same day before this
 * adapter was written: direct-push collection CL_13FEED310B SUCCEEDED,
 * portal settlement move, API payout PO_6D9BC28D SUCCEEDED in ~5s with
 * a stated payout fee of ₵0.00.
 *
 * Design rules carried over from the BluPay adapter:
 *
 *   - DIRECT MOMO PUSH ONLY. Collections are POST /v1/collections —
 *     a prompt on the customer's handset. MojoPay also offers hosted
 *     checkout sessions; this platform never uses them.
 *   - Our reference is the lookup key. The merchant_reference we send
 *     is a PRIMEMARKETPAY reference minted deterministically from
 *     chargeId|idempotencyKey (payoutId|idempotencyKey for payouts),
 *     and it is what we persist as providerRef: status queries
 *     (GET /v1/transactions/verify/{ref}, GET /v1/payouts/{ref}) and
 *     webhook payloads both echo it. MojoPay's own CL_/PO_ ids ride in
 *     `raw` / providerTransactionId for support.
 *   - Callbacks are DOORBELLS. A webhook never settles anything; it
 *     only triggers a status re-query, exactly like BluPay.
 *   - 'processing' is NOT success — for collections it means the
 *     prompt is on the handset (requires_action), for payouts it
 *     means the money has not landed yet.
 *   - Token: OAuth client-credentials, cached in-process until 60s
 *     before its 1200s expiry. A 401 invalidates the cache so the
 *     next call re-mints; money calls are never retried.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  Ok,
  Err,
  ProviderError,
  toDecimalString,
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
import { HttpClient, msisdn } from '@primemarketpay/providers-shared';
import {
  getHeader,
  minorFromDecimalString,
  mojoOnTopSubmitMinor,
  parseErrorBody,
  parseWebhookEvent,
  resolveProviderCode,
  settlementDeductionMinor,
  toCanonicalStatus,
  toErrorCode,
  verifyMojoPaySignature,
  NETWORK_TO_PROVIDER_CODE,
} from './mapper.js';

const KEY = 'mojopay';
const VERSION = 'v1';

export const MOJOPAY_DEFAULT_BASE_URL = 'https://omni.mojo-pay.com/v1';

/** How long the MoMo PIN prompt stays actionable before the checkout gives up on it. */
const PROMPT_TTL_MS = 5 * 60_000;
/** Refresh the OAuth token this long before its stated expiry. */
const TOKEN_REFRESH_MARGIN_MS = 60_000;
/** How long the fetched mobile-provider list is trusted. */
const PROVIDER_CODES_TTL_MS = 10 * 60_000;

export interface MojoPayCredentials {
  clientId: string;
  clientSecret: string;
  /**
   * The webhook signing secret MojoPay generates when the webhook URL
   * is saved on the API client in their portal (shown once). Optional:
   * without it, callbacks are accepted as well-formed doorbells behind
   * the ingress path token instead of being signature-verified.
   */
  webhookSecret?: string;
}

export class MojoPayProviderV1 implements PaymentProvider {
  readonly key = KEY;
  readonly version = VERSION;
  readonly mode: 'test' | 'live';
  readonly capabilities: ProviderCapabilities;

  private readonly http: HttpClient;
  private readonly baseUrl: string;
  private readonly creds: MojoPayCredentials;

  private tokenState: { accessToken: string; expiresAtMs: number } | null = null;
  private tokenInflight: Promise<string> | null = null;
  private providerCodesCache: { codes: string[]; fetchedAtMs: number } | null = null;

  constructor(cfg: ProviderConfigRow) {
    this.mode = cfg.mode;
    this.baseUrl = (cfg.baseUrl || MOJOPAY_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.creds = cfg.credentials as unknown as MojoPayCredentials;
    this.http = new HttpClient({ providerKey: KEY, adapterVersion: VERSION, defaultTimeoutMs: 20_000 });

    this.capabilities = {
      collections: true,
      payouts: true,
      nativeRefunds: false,
      hostedCheckout: false,
      statusQuery: true,
      cards: false,
      bankTransfer: false,
      directMomoPrompt: true,
      networks: ['MTN', 'TELECEL', 'AIRTELTIGO'],
      currencies: ['GHS'], // the MojoPay merchant account is GHS-only
      minAmount: 100n, // GHS 1.00 — proven end-to-end on production
      maxAmount: null,
      ...cfg.capabilitiesOverride,
    };
  }

  supportsNetwork(n: Network): boolean {
    return this.capabilities.networks.includes(n);
  }

  supportsMethod(m: PaymentMethod): boolean {
    return m === 'mobile_money' && this.capabilities.collections;
  }

  /* ---------------------------------------------------------------- *
   * OAuth token — client credentials, cached until 60s before expiry.
   * Concurrent callers share one in-flight mint.
   * ---------------------------------------------------------------- */

  private async getAccessToken(ctx: ProviderContext): Promise<string> {
    if (this.tokenState && Date.now() < this.tokenState.expiresAtMs - TOKEN_REFRESH_MARGIN_MS) {
      return this.tokenState.accessToken;
    }
    if (!this.tokenInflight) {
      this.tokenInflight = this.fetchToken(ctx).finally(() => {
        this.tokenInflight = null;
      });
    }
    return this.tokenInflight;
  }

  private async fetchToken(ctx: ProviderContext): Promise<string> {
    const res = await this.http.send(
      {
        method: 'POST',
        url: `${this.baseUrl}/oauth/token`,
        json: { client_id: this.creds.clientId, client_secret: this.creds.clientSecret },
        operation: 'mojopay.oauth_token',
      },
      ctx,
    );
    const body = asRecord(res.json);
    const token = str(body.access_token);
    if (res.status < 200 || res.status >= 300 || !token) {
      const parsed = parseErrorBody(res.json);
      throw this.http.error(toErrorCode(res.status, parsed), `MojoPay OAuth failed (HTTP ${res.status}): ${parsed.message}`, {
        httpStatus: res.status,
        providerCode: parsed.code,
        raw: res.json,
      });
    }
    const expiresInSec = num(body.expires_in) ?? 1200;
    this.tokenState = { accessToken: token, expiresAtMs: Date.now() + expiresInSec * 1000 };
    return token;
  }

  private async apiCall(
    ctx: ProviderContext,
    opts: {
      method: 'GET' | 'POST';
      path: string;
      json?: unknown;
      idempotencyKey?: string;
      operation: string;
      chargeId?: string;
      retryable?: boolean;
    },
  ): Promise<{ status: number; json: unknown }> {
    const token = await this.getAccessToken(ctx);
    const res = await this.http.send(
      {
        method: opts.method,
        url: `${this.baseUrl}${opts.path}`,
        headers: {
          authorization: `Bearer ${token}`,
          ...(opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : {}),
        },
        json: opts.json,
        operation: opts.operation,
        chargeId: opts.chargeId,
        retryable: opts.retryable,
      },
      ctx,
    );
    // A 401 means the cached token died early (revoked / clock skew).
    // Drop it so the NEXT call re-mints; this call still reports its
    // own outcome — money calls are never silently retried.
    if (res.status === 401) this.tokenState = null;
    return res;
  }

  /* ---------------------------------------------------------------- *
   * Provider codes — fetched from MojoPay metadata and cached, so the
   * adapter resolves against the live list, not a hardcoded guess.
   * ---------------------------------------------------------------- */

  private async providerCodes(ctx: ProviderContext): Promise<string[] | null> {
    if (this.providerCodesCache && Date.now() - this.providerCodesCache.fetchedAtMs < PROVIDER_CODES_TTL_MS) {
      return this.providerCodesCache.codes;
    }
    try {
      const res = await this.apiCall(ctx, {
        method: 'GET',
        path: '/metadata/mobile_providers',
        operation: 'mojopay.mobile_providers',
        retryable: true,
      });
      if (res.status >= 200 && res.status < 300) {
        const codes = extractProviderCodes(res.json);
        if (codes.length > 0) {
          this.providerCodesCache = { codes, fetchedAtMs: Date.now() };
          return codes;
        }
      }
    } catch {
      // Metadata is an optimisation, not a dependency: fall through to
      // the stale cache or the documented mapping.
    }
    return this.providerCodesCache?.codes ?? null;
  }

  /* ---------------------------------------------------------------- *
   * Collections — POST /v1/collections, direct MoMo push only.
   * ---------------------------------------------------------------- */

  async initiateCollection(req: CollectionRequest, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>> {
    try {
      if (req.method !== 'mobile_money') {
        return Err(this.http.error('VALIDATION_REJECTED', `mojopay handles mobile_money only, got '${req.method}'`));
      }
      if (req.amount.currency !== 'GHS') {
        return Err(this.http.error('VALIDATION_REJECTED', `mojopay is GHS-only, got '${req.amount.currency}'`));
      }
      if (!req.customer.msisdn) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires customer.msisdn'));
      }
      if (!req.network) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires a network'));
      }

      const codes = await this.providerCodes(ctx);
      const providerCode = resolveProviderCode(req.network, codes);
      if (!providerCode) {
        return Err(this.http.error('VALIDATION_REJECTED', `Network ${req.network} is not offered by MojoPay.`));
      }

      // Owner order 2026-10-21: Gabi's transaction references sent to
      // MojoPay carry "GABI", not the platform's "PRIMEMARKETPAY" — the
      // payeeName reaching this adapter is already the customer-facing
      // name the API resolved ('Gabi' for the Gabi merchant). Only the
      // prefix changes; the deterministic suffix (the dedupe anchor)
      // is untouched, and payouts keep PRIMEMARKETPAY.
      const reference = mintMojoReference(`${req.chargeId}|${req.idempotencyKey}`, req.payeeName === 'Gabi' ? 'GABI' : 'PRIMEMARKETPAY');
      // Canonical MSISDN is the international 233… form MojoPay takes.
      const mobile = msisdn.normalise(req.customer.msisdn);

      // This account's MojoPay fee mode is 'on_top': MojoPay adds its
      // own 1.8% to whatever we submit and charges it to the payer.
      // Submitting the pinned gross would stack that 1.8% on top of
      // the platform's pinned customer fee (a ₵300 charge prompted
      // ₵311.50). Owner order 2026-10-23: the payer's total on this
      // rail is the pinned gross and nothing more — so submit the
      // grossed-down amount whose submission + MojoPay's on-top fee
      // lands exactly on the pin (mojoOnTopSubmitMinor). MojoPay's
      // fee then comes out of the pin, and MojoPay settles the
      // submitted amount to us in full.
      const submitMinor = mojoOnTopSubmitMinor(req.amount.amount);

      const res = await this.apiCall(ctx, {
        method: 'POST',
        path: '/collections',
        json: {
          mobile,
          provider: providerCode,
          // MojoPay takes the amount as a major-unit decimal string —
          // rendered by the one canonical formatter, never by hand.
          amount: toDecimalString({ ...req.amount, amount: submitMinor }),
          currency: 'GHS',
          merchant_reference: reference,
          description: req.description || 'PrimeMarket Pay payment',
        },
        // MojoPay requires a fresh Idempotency-Key UUID per money POST;
        // OUR dedupe anchor is the deterministic merchant_reference.
        idempotencyKey: randomUUID(),
        operation: 'mojopay.collection',
        chargeId: req.chargeId,
      });

      const body = asRecord(res.json);
      if (res.status < 200 || res.status >= 300) {
        const parsed = parseErrorBody(res.json);
        return Err(
          this.http.error(toErrorCode(res.status, parsed), `MojoPay collection rejected (HTTP ${res.status}): ${parsed.message}`, {
            httpStatus: res.status,
            providerCode: parsed.code,
            raw: res.json,
          }),
        );
      }

      const status = toCanonicalStatus(body.status);
      if (status === 'failed') {
        return Err(
          this.http.error('PROVIDER_ERROR', `MojoPay reported the collection as failed at initiation: ${str(body.message) ?? 'no reason given'}`, {
            httpStatus: res.status,
            raw: res.json,
          }),
        );
      }

      // What the payer's pin loses to MojoPay before the money
      // settles to us: the charge's pinned gross minus MojoPay's
      // stated settlement (the grossed-down submission, which settles
      // in full) — i.e. MojoPay's on-top fee. Recorded on the charge
      // so admin gross reporting uses the REAL figure for this rail
      // instead of BluPay's 2% formula.
      const deduction = settlementDeductionMinor(body, req.amount.amount);
      return Ok({
        providerRef: reference,
        status: status === 'succeeded' ? 'succeeded' : 'requires_action',
        nextAction: { type: 'await_prompt', expiresAt: new Date(Date.now() + PROMPT_TTL_MS).toISOString() },
        ...(deduction !== null ? { providerFeeDeductionMinor: deduction } : {}),
        raw: res.json,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  async queryCollectionStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const res = await this.apiCall(ctx, {
        method: 'GET',
        path: `/transactions/verify/${encodeURIComponent(providerRef)}`,
        operation: 'mojopay.collection_status',
        retryable: true,
      });
      if (res.status === 404) {
        return Ok({ status: 'unknown', providerRef });
      }
      if (res.status < 200 || res.status >= 300) {
        const parsed = parseErrorBody(res.json);
        return Err(
          this.http.error(toErrorCode(res.status, parsed), `MojoPay collection status failed (HTTP ${res.status}): ${parsed.message}`, {
            httpStatus: res.status,
            providerCode: parsed.code,
            raw: res.json,
          }),
        );
      }
      const body = unwrapData(res.json);
      return Ok({
        status: toCanonicalStatus(body.status),
        providerRef,
        providerTransactionId: str(body.id),
        // No amount: status-payload amounts are never used for
        // settlement — the charge's own pinned amount is the truth.
        raw: res.json,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Payouts — POST /v1/payouts from the payout wallet. MoMo only in
   * v1 (the platform's MojoPay rail disburses to MoMo; the recipient
   * receives the full amount — MojoPay's stated fee rides in
   * providerFeeMinor, observed ₵0.00 live).
   * ---------------------------------------------------------------- */

  async initiatePayout(req: PayoutRequest, ctx: ProviderContext): Promise<ProviderResult<PayoutAck>> {
    try {
      if (req.amount.currency !== 'GHS') {
        return Err(this.http.error('VALIDATION_REJECTED', `mojopay is GHS-only, got '${req.amount.currency}'`));
      }
      if (req.destination.kind !== 'mobile_money') {
        return Err(this.http.error('VALIDATION_REJECTED', 'mojopay payouts from this platform are mobile-money only'));
      }

      const codes = await this.providerCodes(ctx);
      const providerCode = resolveProviderCode(req.destination.network, codes);
      if (!providerCode) {
        return Err(this.http.error('VALIDATION_REJECTED', `Network ${req.destination.network} is not offered by MojoPay.`));
      }

      const reference = mintMojoReference(`${req.payoutId}|${req.idempotencyKey}`);
      const res = await this.apiCall(ctx, {
        method: 'POST',
        path: '/payouts',
        json: {
          type: 'mobile_money',
          currency: 'GHS',
          amount: toDecimalString(req.amount),
          merchant_reference: reference,
          mobile: msisdn.normalise(req.destination.msisdn),
          provider: providerCode,
          narration: req.narration || 'PrimeMarket Pay payout',
        },
        idempotencyKey: randomUUID(),
        operation: 'mojopay.payout',
      });

      const body = asRecord(res.json);
      if (res.status < 200 || res.status >= 300) {
        const parsed = parseErrorBody(res.json);
        return Err(
          this.http.error(toErrorCode(res.status, parsed), `MojoPay payout rejected (HTTP ${res.status}): ${parsed.message}`, {
            httpStatus: res.status,
            providerCode: parsed.code,
            raw: res.json,
          }),
        );
      }

      const fee = minorFromDecimalString(body.fee_amount);
      return Ok({
        providerRef: reference,
        // 'processing' stays 'processing' — accepted is NOT landed.
        status: toCanonicalStatus(body.status),
        ...(fee !== null ? { providerFeeMinor: fee } : {}),
        raw: res.json,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  async queryPayoutStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const res = await this.apiCall(ctx, {
        method: 'GET',
        path: `/payouts/${encodeURIComponent(providerRef)}`,
        operation: 'mojopay.payout_status',
        retryable: true,
      });
      if (res.status === 404) {
        return Ok({ status: 'unknown', providerRef });
      }
      if (res.status < 200 || res.status >= 300) {
        const parsed = parseErrorBody(res.json);
        return Err(
          this.http.error(toErrorCode(res.status, parsed), `MojoPay payout status failed (HTTP ${res.status}): ${parsed.message}`, {
            httpStatus: res.status,
            providerCode: parsed.code,
            raw: res.json,
          }),
        );
      }
      const body = unwrapData(res.json);
      return Ok({
        status: toCanonicalStatus(body.status),
        providerRef,
        providerTransactionId: str(body.id),
        raw: res.json,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Callbacks — MojoPay webhooks are configured PER API CLIENT in
   * their portal. The signature header is
   *   MojoPay-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "{t}.{body}">
   * with the client webhook secret (±300s tolerance, events deduped
   * on their EVT_ id by the ingress content-hash + worker).
   *
   * Even with a valid signature the event asserts NOTHING (status
   * `unknown`, requiresStatusQuery) — the signature proves the knock
   * came from MojoPay, and settlement still comes only from the
   * status re-query. Without a configured secret, the adapter accepts
   * a well-formed doorbell (the ingress path token already gated
   * delivery), the platform's posture for unsigned providers.
   * ---------------------------------------------------------------- */

  verifyCallback(raw: RawCallback): VerificationResult {
    if (this.creds.webhookSecret) {
      const header = getHeader(raw.headers, 'mojopay-signature');
      if (!header) {
        return { ok: false, reason: 'MojoPay callback is missing its MojoPay-Signature header', alert: true };
      }
      const ok = verifyMojoPaySignature(this.creds.webhookSecret, raw.body, header, Math.floor(Date.now() / 1000));
      if (!ok) {
        return { ok: false, reason: 'MojoPay callback signature mismatch or stale timestamp', alert: true };
      }
      return { ok: true, method: 'hmac' };
    }

    const event = parseWebhookEvent(raw.body);
    if (!event || (!event.id && !event.type)) {
      return { ok: false, reason: 'MojoPay callback body was not a recognisable webhook event', alert: true };
    }
    // method 'none': no secret is configured to verify against. The
    // authentication already happened at ingress (path token); this
    // check established only that the body is an actionable doorbell.
    return { ok: true, method: 'none' };
  }

  parseCallback(raw: RawCallback): ProviderResult<ParsedCallbackEvent> {
    const event = parseWebhookEvent(raw.body);
    if (!event) {
      return Err(this.http.error('VALIDATION_REJECTED', 'MojoPay callback body was not valid JSON'));
    }
    const providerRef = str(event.data.merchant_reference) ?? str(event.data.id) ?? '';
    if (!providerRef) {
      return Err(this.http.error('VALIDATION_REJECTED', 'MojoPay callback carried no merchant_reference to resolve'));
    }
    return Ok({
      providerRef,
      // The payload's own status is deliberately NOT mapped: a
      // callback is a knock, not a statement. `unknown` +
      // requiresStatusQuery makes the worker re-query by our
      // persisted reference and trust only that answer. The kind IS
      // taken from MojoPay's event type (collection.* / payout.*) —
      // it only routes the re-query, it settles nothing.
      status: 'unknown',
      kind: event.type.startsWith('collection') ? 'collection' : event.type.startsWith('payout') ? 'payout' : 'unknown',
      requiresStatusQuery: true,
      raw: event,
    });
  }

  /* ---------------------------------------------------------------- *
   * Gateway wallets — GET /v1/balance. Mirrors the BluPay adapter's
   * extra (non-contract) methods, which the admin gateway routes
   * probe for by name. The headline figure is the PAYOUT wallet:
   * that is the float disbursements leave from. Returns null on any
   * failure so admin surfaces degrade to "unavailable".
   * ---------------------------------------------------------------- */

  async getGatewayBalance(): Promise<{
    accountName: string | null;
    accountNumber: string | null;
    accountType: string | null;
    availableBalanceMajor: number;
    currency: string;
  } | null> {
    try {
      const res = await this.apiCall(silentContext(), {
        method: 'GET',
        path: '/balance',
        operation: 'mojopay.balance',
        retryable: true,
      });
      if (res.status < 200 || res.status >= 300) return null;
      const body = unwrapData(res.json);
      const payoutMinor = minorFromDecimalString(body.payout_wallet);
      if (payoutMinor === null) return null;
      return {
        // MojoPay's balance answer carries no account identity — the
        // wallet is simply the merchant's payout float.
        accountName: null,
        accountNumber: null,
        accountType: 'payout wallet',
        availableBalanceMajor: Number(payoutMinor) / 100,
        currency: 'GHS',
      };
    } catch {
      return null;
    }
  }

  /**
   * The available-balance convention the admin gateway routes probe
   * for (sweep + stats): major units as a plain number, null when
   * unknown. GHS only — this provider settles nothing else.
   */
  async getAvailableBalance(currency: string): Promise<number | null> {
    if (currency !== 'GHS') return null;
    const b = await this.getGatewayBalance();
    return b ? b.availableBalanceMajor : null;
  }

  /* ---------------------------------------------------------------- *
   * Health — GET /v1/balance. Read-only, no money, and the fastest
   * end-to-end proof that credentials + token + API are alive.
   * ---------------------------------------------------------------- */

  async healthCheck(): Promise<HealthStatus> {
    const t0 = Date.now();
    try {
      const res = await this.apiCall(silentContext(), {
        method: 'GET',
        path: '/balance',
        operation: 'mojopay.balance',
        retryable: true,
      });
      const latencyMs = Date.now() - t0;
      if (res.status < 200 || res.status >= 300) {
        const parsed = parseErrorBody(res.json);
        return { state: 'down', detail: `MojoPay answered the balance check with HTTP ${res.status}: ${parsed.message}` };
      }
      if (latencyMs > 5_000) {
        return { state: 'degraded', latencyMs, detail: 'balance check slow' };
      }
      return { state: 'healthy', latencyMs };
    } catch (err) {
      return { state: 'down', detail: `MojoPay balance check failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/**
 * Our MojoPay reference: a prefix + 12 base36 chars derived
 * deterministically from the seed (chargeId|idempotencyKey or
 * payoutId|idempotencyKey). Deterministic matters: a retried dispatch
 * re-derives the SAME merchant_reference, so MojoPay sees the same
 * logical operation rather than a second send. The prefix is
 * 'PRIMEMARKETPAY' for the platform; Gabi's collections use 'GABI' (owner
 * order 2026-10-21 — see initiateCollection).
 */
export function mintMojoReference(seed: string, prefix = 'PRIMEMARKETPAY'): string {
  const digest = createHash('sha256').update(seed).digest();
  let n = 0n;
  for (const byte of digest.subarray(0, 8)) n = (n << 8n) | BigInt(byte);
  return `${prefix}${n.toString(36).toUpperCase().padStart(12, '0').slice(0, 12)}`;
}

function asProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  return new ProviderError({
    code: 'PROVIDER_ERROR',
    message: `Unhandled MojoPay adapter error: ${String(err)}`,
    providerKey: KEY,
    adapterVersion: VERSION,
    cause: err,
  });
}

function silentContext(): ProviderContext {
  return { recordAttempt: () => {}, log: () => {}, correlationId: 'healthcheck' };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** MojoPay wraps some reads in { data: … }; accept either shape. */
function unwrapData(value: unknown): Record<string, unknown> {
  const record = asRecord(value);
  const inner = record.data;
  return inner && typeof inner === 'object' && !Array.isArray(inner) ? (inner as Record<string, unknown>) : record;
}

function extractProviderCodes(json: unknown): string[] {
  const record = asRecord(json);
  const list = Array.isArray(json)
    ? json
    : Array.isArray(record.data)
      ? record.data
      : Array.isArray(record.providers)
        ? record.providers
        : [];
  const codes: string[] = [];
  for (const item of list as unknown[]) {
    if (typeof item === 'string') codes.push(item);
    else if (item && typeof item === 'object') {
      const r = item as Record<string, unknown>;
      const code = str(r.code) ?? str(r.name) ?? str(r.provider);
      if (code) codes.push(code);
    }
  }
  return codes;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export const mojopayV1Factory = (cfg: ProviderConfigRow) => new MojoPayProviderV1(cfg);

export {
  NETWORK_TO_PROVIDER_CODE,
  resolveProviderCode,
  toCanonicalStatus,
  toErrorCode,
  minorFromDecimalString,
} from './mapper.js';

export { MojoPayCashout, type MojoPayCashoutConfig, type CashoutResult } from './cashout.js';
export { MojoPayValidation, type AccountHolderResult, type MomoNetwork } from './validation.js';
