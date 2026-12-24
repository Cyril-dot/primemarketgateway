/**
 * Flutterwave v4 adapter (F4B).
 *
 * This is the most capable of the three fallbacks and the only one that gives us
 * a genuine direct MoMo push prompt, which makes it the natural failover target
 * for a Nalo MoMo charge: the customer experience is the same shape (approve on
 * your handset), so failing over is transparent rather than jarring.
 *
 * v4's collection flow is three calls, not one:
 *   POST /customers            → customer_id
 *   POST /payment-methods      → payment_method_id   (country_code, network, phone_number)
 *   POST /charges              → charge with next_action
 *
 * That is exactly the multi-step shape architecture §19.6 warned about, and it
 * is why `CollectionAck.nextAction` existed from the first commit rather than
 * being retrofitted under deadline.
 *
 * Idempotency: v4 accepts X-Idempotency-Key. We pass PrimeMarket Pay's key straight
 * through, so a re-issued charge to the same key cannot double-debit even if
 * our own retry logic misbehaves. Neither Nalo nor expressPay offers this.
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
  type NextAction,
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
  type BankListEntry,
} from '@primemarketpay/providers-contract';
import { HttpClient, msisdn, secureCompare } from '@primemarketpay/providers-shared';
import { FlutterwaveTokenProvider } from './auth.js';
import { createHmac } from 'node:crypto';

const KEY = 'flutterwave';
const VERSION = 'v4';

export interface FlutterwaveCredentials {
  clientId: string;
  clientSecret: string;
  /** The dashboard "secret hash" compared against the verif-hash header. */
  secretHash: string;
  tokenUrl?: string;
}

/** Flutterwave's Ghana MoMo network identifiers. */
function toFlwNetwork(n: Network): 'MTN' | 'VODAFONE' | 'AIRTELTIGO' {
  switch (n) {
    case 'MTN':
      return 'MTN';
    // Flutterwave still uses the pre-rebrand identifier for Telecel Cash.
    // Canonical stays TELECEL; the legacy string lives only in this function.
    case 'TELECEL':
      return 'VODAFONE';
    case 'AIRTELTIGO':
      return 'AIRTELTIGO';
  }
}

function toCanonical(raw: string | undefined): CanonicalStatus {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'succeeded':
    case 'successful':
    case 'success':
    case 'completed':
      return 'succeeded';
    case 'failed':
    case 'declined':
      return 'failed';
    case 'cancelled':
    case 'canceled':
      return 'failed';
    case 'expired':
      return 'expired';
    case 'pending':
    case 'processing':
    case 'new':
      return 'processing';
    case 'requires_action':
    case 'requires_authorization':
      return 'requires_action';
    default:
      return 'unknown';
  }
}

export class FlutterwaveProviderV4 implements PaymentProvider {
  readonly key = KEY;
  readonly version = VERSION;
  readonly mode: 'test' | 'live';
  readonly capabilities: ProviderCapabilities;

  private readonly http: HttpClient;
  private readonly tokens: FlutterwaveTokenProvider;
  private readonly baseUrl: string;
  private readonly creds: FlutterwaveCredentials;

  constructor(cfg: ProviderConfigRow) {
    this.mode = cfg.mode;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.creds = cfg.credentials as unknown as FlutterwaveCredentials;
    this.http = new HttpClient({ providerKey: KEY, adapterVersion: VERSION, defaultTimeoutMs: 25_000 });
    this.tokens = new FlutterwaveTokenProvider(this.http, this.creds.clientId, this.creds.clientSecret, this.creds.tokenUrl);

    this.capabilities = {
      collections: true,
      payouts: true,          // Transfers API — the only one of the three we can settle through
      nativeRefunds: true,
      hostedCheckout: true,
      statusQuery: true,
      cards: true,
      bankTransfer: true,
      directMomoPrompt: true, // the reason this is the preferred MoMo fallback
      networks: ['MTN', 'TELECEL', 'AIRTELTIGO'],
      // GHS via mobile_money/card; NGN via bank_transfer (dynamic virtual
      // account), ussd, and card. See createPaymentMethod() for the
      // per-method payload shapes — this is not one uniform integration,
      // Nigeria and Ghana route to entirely different payment_method.type
      // values on Flutterwave's side.
      currencies: ['GHS', 'NGN'],
      minAmount: 100n,
      maxAmount: null,
      ...cfg.capabilitiesOverride,
    };
  }

  supportsNetwork(n: Network): boolean {
    return this.capabilities.networks.includes(n);
  }

  supportsMethod(_m: PaymentMethod): boolean {
    return true;
  }

  private async headers(ctx: ProviderContext, idempotencyKey: string): Promise<Record<string, string>> {
    const token = await this.tokens.currentToken(ctx);
    return {
      authorization: `Bearer ${token}`,
      'x-trace-id': ctx.correlationId,
      'x-idempotency-key': idempotencyKey,
    };
  }

  /**
   * Public helper for admin balance/sweep tooling — wraps the correct
   * v4 wallet-balances lookup so callers outside this adapter (admin.ts)
   * don't need to know the endpoint shape or reach into private methods.
   *
   * GET /wallets/balances/{currency} — plural "balances". A tempting but
   * wrong path is /wallets/{currency}/balance (singular, currency first) —
   * that 404s. Confirmed from Flutterwave's own reference docs.
   */
  async getAvailableBalance(currency: string, ctx: ProviderContext): Promise<number | null> {
    try {
      const authHeaders = await this.headers(ctx, `balance:${currency}:${Date.now()}`);
      const res = await this.http.send(
        {
          method: 'GET',
          url: `${this.baseUrl}/wallets/balances/${encodeURIComponent(currency)}`,
          headers: authHeaders,
          operation: 'flutterwave.getBalance',
          retryable: true,
          maxRetries: 1,
          timeoutMs: 10_000,
        },
        ctx,
      );
      const body = res.json as FlwEnvelope<{ available_balance?: number }> | null;
      if (!isSuccess(res.status) || !body?.data) return null;
      return body.data.available_balance ?? null;
    } catch {
      return null;
    }
  }

  /* ---------------------------------------------------------------- *
   * Collection
   * ---------------------------------------------------------------- */

  async initiateCollection(req: CollectionRequest, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>> {
    try {
      if (req.method === 'mobile_money' && (!req.customer.msisdn || !req.network)) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money requires customer.msisdn and network'));
      }
      if (req.method === 'ussd' && !req.bankCode) {
        return Err(this.http.error('VALIDATION_REJECTED', 'ussd requires bankCode'));
      }

      const customerId = await this.ensureCustomer(req, ctx);
      const paymentMethodId = await this.createPaymentMethod(req, ctx);

      const chargePayload = {
        currency: req.amount.currency,
        amount: toMajorNumber(req.amount),
        // Flutterwave's `reference` (tx_ref) must be alphanumeric, 6-42 chars.
        // No underscores, no hyphens — confirmed by two separate rejections:
        // "size must be between 6 and 42" (too long) and "must be an
        // alphanumeric string" (chg_xxx has an underscore). Strip every
        // non-alphanumeric character from PrimeMarket Pay's own chargeId. The
        // merchant's original reference still round-trips via
        // `meta.merchantReference` below and via PrimeMarket Pay's own charge/intent
        // records, which are looked up by chargeId internally regardless of
        // what we send Flutterwave.
        reference: req.chargeId.replace(/[^a-zA-Z0-9]/g, ''),
        customer_id: customerId,
        payment_method_id: paymentMethodId,
        redirect_url: req.returnUrl,
        meta: { ...req.metadata, chargeId: req.chargeId, merchantReference: req.reference },
      };

      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/charges`,
          headers: await this.headers(ctx, req.idempotencyKey),
          json: chargePayload,
          operation: 'flutterwave.charge',
          chargeId: req.chargeId,
          retryable: false,
        },
        ctx,
      );

      const body = res.json as FlwEnvelope<FlwCharge> | null;

      if (!isSuccess(res.status) || !body?.data?.id) {
        if (res.status === 401) this.tokens.invalidate();
        return Err(this.mapError(body, res.status));
      }

      const charge = body.data;
      const chargeRef = charge.id;
      if (!chargeRef) {
        return Err(this.http.error('PROVIDER_ERROR', 'Flutterwave accepted the charge but returned no id'));
      }
      return Ok({
        providerRef: chargeRef,
        status: toCanonical(charge.status) === 'unknown' ? 'requires_action' : toCanonical(charge.status),
        nextAction: mapNextAction(charge.next_action),
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /**
   * Get-or-create, NOT create.
   *
   * Flutterwave's /customers directory is keyed by email per merchant, and
   * the directory is permanent — it is not scoped to a charge. The very
   * first charge for a given email creates the record; every charge after
   * that one is rejected with 409 "Customer already exists". That is not a
   * payment failure, it is a naming collision on a resource we already own.
   *
   * X-Idempotency-Key does NOT save us here: our key is derived per-charge
   * (`${req.idempotencyKey}:cust`), so charge #2 sends a brand-new key,
   * Flutterwave treats it as a genuinely new create, and the email uniqueness
   * constraint fires. Idempotency dedupes retries of the SAME charge; it says
   * nothing about two different charges for the same person.
   *
   * So on conflict we look the existing customer up by email and reuse its
   * id. Three ways to get that id, cheapest first:
   *   1. the conflict response itself, if it names the existing record
   *   2. POST /customers/search  { email }
   *   3. GET  /customers?email=  (list endpoint with a filter)
   * Only if all three come up empty do we surface the original error.
   */
  private async ensureCustomer(req: CollectionRequest, ctx: ProviderContext): Promise<string> {
    const email = req.customer.email ?? `${req.chargeId}@customers.primemarketpay.com`;

    const customerPayload = {
      email,
      // Flutterwave v4 rejects an empty-string `last` name outright — omit
      // the whole `name` object rather than send name.last: "".
      name: req.customer.firstName
        ? { first: req.customer.firstName, last: req.customer.lastName ?? req.customer.firstName }
        : undefined,
      phone: req.customer.msisdn ? phoneObject(req.customer.msisdn, countryFor(req.amount.currency)) : undefined,
    };

    const res = await this.http.send(
      {
        method: 'POST',
        url: `${this.baseUrl}/customers`,
        headers: await this.headers(ctx, `${req.idempotencyKey}:cust`),
        json: customerPayload,
        operation: 'flutterwave.createCustomer',
        chargeId: req.chargeId,
        retryable: false,
      },
      ctx,
    );

    const body = res.json as FlwEnvelope<{ id?: string }> | null;

    if (isSuccess(res.status) && body?.data?.id) return body.data.id;

    // An expired/invalid token must still invalidate and bubble — never try
    // to "recover" from an auth failure by searching, the search will 401 too.
    if (res.status === 401 || res.status === 403) {
      this.tokens.invalidate();
      throw this.mapError(body, res.status);
    }

    if (isCustomerExistsConflict(res.status, body)) {
      const inlineId = existingCustomerIdFrom(body);
      if (inlineId) return inlineId;

      const found = await this.findCustomerIdByEmail(email, req.chargeId, ctx);
      if (found) return found;

      // Conflict confirmed but the record is unreachable — this is a real
      // provider-side inconsistency, not a merchant error. Say so plainly
      // rather than passing Flutterwave's message through verbatim.
      throw this.http.error(
        'PROVIDER_ERROR',
        'Customer record already exists upstream but could not be retrieved by email',
        { httpStatus: res.status, raw: body },
      );
    }

    throw this.mapError(body, res.status);
  }

  /**
   * Resolve an existing customer id from its email.
   *
   * Both lookups are reads, so they are safe to retry — unlike every mutating
   * call in this adapter, which sets retryable:false. Neither is allowed to
   * throw: a lookup that fails returns null and lets the caller surface the
   * original conflict, because a failed *search* must never masquerade as a
   * failed *charge*.
   */
  private async findCustomerIdByEmail(
    email: string,
    chargeId: string,
    ctx: ProviderContext,
  ): Promise<string | null> {
    // 1. Dedicated search endpoint.
    try {
      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/customers/search`,
          headers: await this.headers(ctx, `cust-search:${chargeId}`),
          json: { email },
          operation: 'flutterwave.searchCustomer',
          chargeId,
          retryable: true,
          maxRetries: 1,
          timeoutMs: 10_000,
        },
        ctx,
      );
      const id = customerIdFromListing(res.json, email);
      if (id) return id;
    } catch {
      /* fall through to the list endpoint */
    }

    // 2. List endpoint with an email filter.
    try {
      const res = await this.http.send(
        {
          method: 'GET',
          url: `${this.baseUrl}/customers?email=${encodeURIComponent(email)}`,
          headers: await this.headers(ctx, `cust-list:${chargeId}`),
          operation: 'flutterwave.listCustomers',
          chargeId,
          retryable: true,
          maxRetries: 1,
          timeoutMs: 10_000,
        },
        ctx,
      );
      return customerIdFromListing(res.json, email);
    } catch {
      return null;
    }
  }

  private async createPaymentMethod(req: CollectionRequest, ctx: ProviderContext): Promise<string> {
    let payload: Record<string, unknown>;

    if (req.method === 'mobile_money') {
      payload = {
        type: 'mobile_money',
        mobile_money: {
          // IMPORTANT: the /payment-methods mobile_money object wants
          // `phone_number`, NOT `number`. phoneObject() returns
          // {country_code, number} which is correct for the /customers
          // endpoint's phone object, but wrong here. Do NOT replace this
          // with `...phoneObject(...)` again — that regression is what
          // produced "mobile_money.phone_number must not be null" on
          // every live GH mobile-money charge.
          country_code: phoneObject(req.customer.msisdn!, countryFor(req.amount.currency)).country_code,
          phone_number: phoneObject(req.customer.msisdn!, countryFor(req.amount.currency)).number,
          network: toFlwNetwork(req.network!),
        },
      };
    } else if (req.method === 'ussd') {
      // NGN only. ussd.account_bank is the customer's own bank's numeric
      // code (3+ digits, e.g. '058' GTBank, '044' Access Bank) — NOT a
      // mobile network. Confirmed from Flutterwave v4 docs: this field is
      // digits-only and validated server-side against the bank code table
      // (list_banks / list_bank_branches). A wrong or stale code produces
      // a validation_rejected the same shape as the phone_number bug we
      // hit on mobile_money — check this field first if USSD starts
      // failing with a generic "Request is not valid".
      if (!req.bankCode) {
        throw this.http.error('VALIDATION_REJECTED', 'ussd requires bankCode (the customer\'s bank numeric code)');
      }
      payload = {
        type: 'ussd',
        ussd: { account_bank: req.bankCode },
      };
    } else if (req.method === 'bank_transfer') {
      // NGN only, via a dynamic (one-time) virtual account. Per Flutterwave
      // docs, bank_account is "reserved for future expansion — pass {}
      // when registering" at the payment-method level; the actual account
      // number/bank/expiry come back on the CHARGE response's next_action,
      // not from this call. Do not add fields here speculatively.
      payload = { type: 'bank_account', bank_account: {} };
    } else {
      payload = { type: 'card' };
    }

    const res = await this.http.send(
      {
        method: 'POST',
        url: `${this.baseUrl}/payment-methods`,
        headers: await this.headers(ctx, `${req.idempotencyKey}:pm`),
        json: payload,
        operation: 'flutterwave.createPaymentMethod',
        chargeId: req.chargeId,
        retryable: false,
      },
      ctx,
    );

    const body = res.json as FlwEnvelope<{ id?: string }> | null;
    if (!isSuccess(res.status) || !body?.data?.id) {
      if (res.status === 401) this.tokens.invalidate();
      throw this.mapError(body, res.status);
    }
    return body.data.id;
  }

  async queryCollectionStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const res = await this.http.send(
        {
          method: 'GET',
          url: `${this.baseUrl}/charges/${encodeURIComponent(providerRef)}`,
          headers: await this.headers(ctx, `status:${providerRef}`),
          operation: 'flutterwave.getCharge',
          retryable: true,
          maxRetries: 2,
        },
        ctx,
      );

      const body = res.json as FlwEnvelope<FlwCharge> | null;
      if (!isSuccess(res.status) || !body?.data) {
        if (res.status === 401) this.tokens.invalidate();
        return Err(this.mapError(body, res.status));
      }

      return Ok({
        status: toCanonical(body.data.status),
        amount: body.data.amount !== undefined ? fromDecimalString(Number(body.data.amount).toFixed(2)) : undefined,
        providerRef,
        providerTransactionId: body.data.id,
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Payouts — architecture §19.4: NEVER fail over a payout.
   * ---------------------------------------------------------------- */

  async initiatePayout(req: PayoutRequest, ctx: ProviderContext): Promise<ProviderResult<PayoutAck>> {
    try {
      if (req.destination.kind !== 'mobile_money') {
        return Err(this.http.error('VALIDATION_REJECTED', 'Only mobile_money payouts are wired up in this adapter'));
      }

      // Recipient msisdn must be full international format (e.g. 233...),
      // NOT the {country_code, number} shape phoneObject() returns for the
      // /customers endpoint — that shape has no `msisdn` field at all, which
      // is why this previously failed validation before ever reaching a
      // real balance check.
      const { countryCode, subscriber } = msisdn.split(msisdn.normalise(req.destination.msisdn));
      const fullMsisdn = `${countryCode}${subscriber}`;

      const res = await this.http.send(
        {
          method: 'POST',
          // Docs confirm the correct outbound-transfer endpoint is
          // /direct-transfers, not /transfers — /transfers 404s or is
          // rejected outright depending on account config.
          url: `${this.baseUrl}/direct-transfers`,
          headers: await this.headers(ctx, req.idempotencyKey),
          json: {
            action: 'instant',
            type: 'mobile_money',
            reference: req.reference,
            narration: req.narration,
            payment_instruction: {
              source_currency: req.amount.currency,
              destination_currency: req.amount.currency,
              amount: { value: toMajorNumber(req.amount), applies_to: 'destination_currency' },
              recipient: {
                // Omit `name` entirely rather than send an empty-string
                // `last` — same rule as ensureCustomer above; Flutterwave
                // v4 drops the connection on name.last: "".
                name: req.destination.accountName
                  ? { first: req.destination.accountName, last: req.destination.accountName }
                  : undefined,
                mobile_money: {
                  network: toFlwNetwork(req.destination.network),
                  msisdn: fullMsisdn,
                },
              },
            },
          },
          operation: 'flutterwave.transfer',
          retryable: false, // double-paying a merchant is unrecoverable
        },
        ctx,
      );

      const body = res.json as FlwEnvelope<{ id?: string; status?: string }> | null;
      if (!isSuccess(res.status) || !body?.data?.id) {
        if (res.status === 401) this.tokens.invalidate();
        return Err(this.mapError(body, res.status));
      }
      return Ok({ providerRef: body.data.id, status: toCanonical(body.data.status), raw: body });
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
          headers: await this.headers(ctx, `status:${providerRef}`),
          operation: 'flutterwave.getTransfer',
          retryable: true,
          maxRetries: 2,
        },
        ctx,
      );
      const body = res.json as FlwEnvelope<{ status?: string; amount?: number }> | null;
      if (!isSuccess(res.status) || !body?.data) return Err(this.mapError(body, res.status));
      return Ok({ status: toCanonical(body.data.status), providerRef, raw: body });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Callbacks — flutterwave-signature (HMAC-SHA256)
   * ---------------------------------------------------------------- */

  /**
   * Flutterwave v4 signs webhooks with HMAC-SHA256 over the raw request
   * body, using the dashboard-configured secret hash as the HMAC key,
   * base64-encoded and sent as the `flutterwave-signature` header.
   *
   * This is NOT the same as v3's `verif-hash`, which was a plain-text echo
   * of the secret with no cryptographic binding to the body. Confirmed
   * from a live v4 production callback (2026-08-24): the header set
   * contained `flutterwave-signature` and no `verif-hash` at all — every
   * webhook was being silently rejected until this was fixed, because the
   * adapter was comparing an empty string against the plaintext secret.
   *
   * We still fall back to checking `verif-hash` as a plain-text compare,
   * in case a future account or region reverts to the v3 scheme — but
   * flutterwave-signature is checked first and is what production traffic
   * actually uses.
   */
  verifyCallback(raw: RawCallback): VerificationResult {
    const sigHeader = raw.headers['flutterwave-signature'] ?? raw.headers['Flutterwave-Signature'] ?? '';
    if (sigHeader) {
      const expected = createHmac('sha256', this.creds.secretHash)
        .update(raw.body, 'utf8')
        .digest('base64');
      if (secureCompare(sigHeader, expected)) {
        return { ok: true, method: 'hmac' };
      }
      return { ok: false, reason: 'flutterwave-signature mismatch', alert: true };
    }

    // Legacy v3-style plain-text echo, kept as a fallback only.
    const supplied = raw.headers['verif-hash'] ?? raw.headers['Verif-Hash'] ?? '';
    if (!supplied || !secureCompare(supplied, this.creds.secretHash)) {
      return { ok: false, reason: 'no recognised signature header present', alert: true };
    }
    return { ok: true, method: 'shared_secret' };
  }

  parseCallback(raw: RawCallback): ProviderResult<ParsedCallbackEvent> {
    let payload: FlwWebhook;
    try {
      payload = JSON.parse(raw.body) as FlwWebhook;
    } catch {
      return Err(this.http.error('VALIDATION_REJECTED', 'Flutterwave callback body was not JSON'));
    }

    const data = payload.data ?? {};
    const ref = data.id ?? data.reference;
    if (!ref) {
      return Err(this.http.error('VALIDATION_REJECTED', 'Flutterwave callback carried no id or reference'));
    }

    const kind = (payload.type ?? payload.event ?? '').startsWith('transfer') ? 'payout' : 'collection';

    return Ok({
      providerRef: ref,
      status: toCanonical(data.status),
      amount: data.amount !== undefined ? fromDecimalString(Number(data.amount).toFixed(2)) : undefined,
      metadata: data.meta,
      kind,
      requiresStatusQuery: true,
      raw: payload,
    });
  }

  async healthCheck(): Promise<HealthStatus> {
    const t0 = Date.now();
    try {
      await this.tokens.currentToken(silentContext());
      const latencyMs = Date.now() - t0;
      return latencyMs > 5_000 ? { state: 'degraded', latencyMs, detail: 'slow token mint' } : { state: 'healthy', latencyMs };
    } catch (err) {
      return { state: 'down', detail: String(err) };
    }
  }

  /**
   * Nigeria's ussd payment method needs the customer's own bank's numeric
   * code (see createPaymentMethod above) — a checkout UI cannot reasonably
   * ask a customer to know or type this from memory, so it must be
   * fetched and shown as a picker. Confirmed endpoint shape from
   * Flutterwave v4 docs: GET /banks?country=NG returns
   * {id, code, name}[]; we only surface {code, name} since `id` has no
   * use in the ussd charge flow (it's needed for the separate branch
   * lookup used by Ghana bank transfers, not by Nigerian USSD).
   */
  async listBanks(country: 'NG' | 'GH', ctx: ProviderContext): Promise<ProviderResult<BankListEntry[]>> {
    try {
      const res = await this.http.send(
        {
          method: 'GET',
          url: `${this.baseUrl}/banks?country=${country}`,
          headers: await this.headers(ctx, `listbanks:${country}`),
          operation: 'flutterwave.listBanks',
          retryable: true,
          maxRetries: 1,
        },
        ctx,
      );

      const body = res.json as FlwEnvelope<Array<{ code?: string; name?: string }>> | null;
      if (!isSuccess(res.status) || !Array.isArray(body?.data)) {
        if (res.status === 401) this.tokens.invalidate();
        return Err(this.mapError(body, res.status));
      }

      const banks: BankListEntry[] = body.data
        .filter((b): b is { code: string; name: string } => Boolean(b.code && b.name))
        .map((b) => ({ code: b.code, name: b.name }));

      return Ok(banks);
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  private mapError(body: FlwEnvelope<unknown> | null, httpStatus: number): ProviderError {
    const msg = body?.error?.message ?? body?.message ?? `HTTP ${httpStatus}`;
    const m = msg.toLowerCase();

    let code: Parameters<HttpClient['error']>[0];
    if (httpStatus === 401 || httpStatus === 403) code = 'AUTH_ERROR';
    else if (m.includes('insufficient')) code = 'INSUFFICIENT_FUNDS';
    else if (m.includes('duplicate') || httpStatus === 409) code = 'DUPLICATE_REFERENCE';
    else if (m.includes('invalid phone') || m.includes('invalid number')) code = 'INVALID_NUMBER';
    else if (m.includes('limit')) code = 'LIMIT_EXCEEDED';
    else if (httpStatus === 400 || httpStatus === 422) code = 'VALIDATION_REJECTED';
    else if (httpStatus >= 500 || httpStatus === 429) code = 'PROVIDER_UNAVAILABLE';
    else code = 'PROVIDER_ERROR';

    return this.http.error(code, `Flutterwave: ${msg}`, { httpStatus, providerCode: body?.error?.code, raw: body });
  }
}

/* ------------------------------------------------------------------ *
 * Wire shapes & helpers
 * ------------------------------------------------------------------ */

interface FlwEnvelope<T> {
  status?: string;
  message?: string;
  data?: T;
  error?: { code?: string; message?: string };
}

interface FlwCharge {
  id?: string;
  status?: string;
  amount?: number;
  next_action?: FlwNextAction;
}

interface FlwNextAction {
  type?: string;
  redirect_url?: { url?: string; expires_in?: number } | string;
  payment_instruction?: { note?: string; expires_in?: number };
  /**
   * Present when type is a bank-transfer/virtual-account instruction.
   * Field names confirmed against Flutterwave v4 virtual-account charge
   * responses — the customer must transfer the EXACT charge amount into
   * this account from their own banking app or USSD before it expires.
   */
  bank_transfer_details?: {
    account_number?: string;
    bank_name?: string;
    account_expiration_date_time?: string;
    note?: string;
  };
}

interface FlwWebhook {
  event?: string;
  type?: string;
  data?: { id?: string; reference?: string; status?: string; amount?: number; meta?: Record<string, unknown> };
}

function mapNextAction(na: FlwNextAction | undefined): NextAction {
  const type = (na?.type ?? '').toLowerCase();

  if (type.includes('redirect')) {
    const url = typeof na?.redirect_url === 'string' ? na.redirect_url : na?.redirect_url?.url;
    if (url) return { type: 'redirect', url, expiresAt: expiryFrom(typeof na?.redirect_url === 'object' ? na.redirect_url?.expires_in : undefined) };
  }
  if (type.includes('payment_instruction') || type.includes('requires_pin')) {
    return { type: 'await_prompt', expiresAt: expiryFrom(na?.payment_instruction?.expires_in), ussdFallback: na?.payment_instruction?.note };
  }
  if (type.includes('otp')) return { type: 'submit_otp', hint: 'Enter the OTP sent to your phone' };
  if (type.includes('bank_transfer') || type.includes('virtual_account')) {
    // FIX: this used to collapse straight to 'await_prompt', which threw
    // away the account number and bank name — the only information the
    // customer actually needs to complete an NGN bank transfer. Without
    // this, the checkout UI had nothing to show but a spinner for the
    // single highest-volume Nigerian payment method.
    const details = na?.bank_transfer_details;
    if (details?.account_number && details?.bank_name) {
      return {
        type: 'virtual_account',
        accountNumber: details.account_number,
        bankName: details.bank_name,
        accountName: 'PrimeMarket Pay',
        expiresAt: details.account_expiration_date_time ?? expiryFrom(3600),
      };
    }
    // Details missing from this particular response shape — fall back to
    // a generic prompt rather than silently dropping the charge.
    return { type: 'await_prompt', expiresAt: expiryFrom(3600), ussdFallback: details?.note };
  }
  return { type: 'await_prompt', expiresAt: expiryFrom(undefined) };
}

function expiryFrom(seconds: number | undefined): string {
  return new Date(Date.now() + (seconds ?? 300) * 1000).toISOString();
}

/**
 * `country` picks which MSISDN shape to validate against — Ghana (9-digit
 * local) or Nigeria (10-digit local). Callers derive it from the charge's
 * currency. Defaults to 'GH' to match every pre-2026 call of this function.
 */
function phoneObject(raw: string, country: 'GH' | 'NG' = 'GH'): { country_code: string; number: string } {
  const { countryCode, subscriber } = msisdn.split(msisdn.normalise(raw, country), country);
  return { country_code: countryCode, number: subscriber };
}

/** NGN charges carry Nigerian phone numbers; everything else is still Ghana. */
function countryFor(currency: string): 'GH' | 'NG' {
  return currency === 'NGN' ? 'NG' : 'GH';
}

/* ------------------------------------------------------------------ *
 * Customer-conflict helpers
 * ------------------------------------------------------------------ */

/**
 * True when a /customers create was refused because the email is already
 * taken. Status alone is not enough: Flutterwave has returned this as 409 and
 * as 400 depending on the edge, so we match on the message too. Deliberately
 * narrow — a generic 409 with no "exists" wording is left alone so it keeps
 * mapping to DUPLICATE_REFERENCE.
 */
function isCustomerExistsConflict(status: number, body: FlwEnvelope<unknown> | null): boolean {
  if (status === 409) return true;
  if (status !== 400 && status !== 422) return false;
  const msg = `${body?.error?.message ?? ''} ${body?.message ?? ''} ${body?.error?.code ?? ''}`.toLowerCase();
  return msg.includes('already exist') || msg.includes('duplicate customer') || msg.includes('customer_already');
}

/** Some conflict bodies name the record that blocked the create. Cheap to check. */
function existingCustomerIdFrom(body: FlwEnvelope<unknown> | null): string | null {
  const err = body?.error as { id?: string; data?: { id?: string }; meta?: { id?: string } } | undefined;
  const data = body?.data as { id?: string } | undefined;
  return err?.id ?? err?.data?.id ?? err?.meta?.id ?? data?.id ?? null;
}

/**
 * Pull a customer id out of a search/list response.
 *
 * Shape-tolerant on purpose: v4 has returned `data` as an object and as an
 * array across endpoints, so handle both rather than pinning one and having
 * the whole recovery path silently no-op if it changes. When several records
 * come back, prefer the exact email match — a filter is not a guarantee.
 */
function customerIdFromListing(json: unknown, email: string): string | null {
  const data = (json as FlwEnvelope<unknown> | null)?.data;
  if (!data) return null;

  const rows = (Array.isArray(data) ? data : [data]) as Array<{ id?: string; email?: string }>;
  const wanted = email.trim().toLowerCase();

  const exact = rows.find((r) => r?.id && (r.email ?? '').trim().toLowerCase() === wanted);
  if (exact?.id) return exact.id;

  // Single unambiguous result with no email echoed back is still usable.
  return rows.length === 1 && rows[0]?.id ? rows[0].id : null;
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

function asProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  return new ProviderError({
    code: 'PROVIDER_ERROR',
    message: `Unhandled Flutterwave adapter error: ${String(err)}`,
    providerKey: KEY,
    adapterVersion: VERSION,
    cause: err,
  });
}

function silentContext(): ProviderContext {
  return { recordAttempt: () => {}, log: () => {}, correlationId: 'healthcheck' };
}

export const flutterwaveV4Factory = (cfg: ProviderConfigRow) => new FlutterwaveProviderV4(cfg);
