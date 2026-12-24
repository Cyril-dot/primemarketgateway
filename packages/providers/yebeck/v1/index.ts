/**
 * Yebeck provider adapter (v1) — direct MoMo collections and payouts
 * over the Yebeck API (https://api.yebeck.com/api/v1).
 *
 * Live only. Yebeck has no test mode, no sandbox and no test keys —
 * this adapter's mode is 'live' unconditionally and there is no
 * test-key path anywhere in the package.
 *
 * Verified live 2026-11-26: a GH₵1 MTN collection went
 * pending → successful, fee 0, gateway "doss".
 *
 * Design rules carried over from the MojoPay adapter:
 *
 *   - DIRECT MOMO PUSH ONLY. Collections are POST /collections — a
 *     prompt on the customer's handset. There is no hosted checkout.
 *   - The provider's reference is the lookup key. Yebeck's create
 *     bodies take NO merchant reference (no reference field is
 *     documented for POST /collections or POST /disbursements), so
 *     our charge/payout reference is NOT sent; the "MVN-…" reference
 *     Yebeck returns is what we persist as providerRef, and status
 *     queries (GET /collections/{reference}, GET /status/{reference},
 *     GET /disbursements/{reference}) and webhook payloads echo it.
 *     Our reference rides only in `raw` for support.
 *   - Callbacks are DOORBELLS. Yebeck documents NO signature scheme,
 *     so verifyCallback only checks the body parses as a well-formed
 *     event, and parseCallback ALWAYS sets requiresStatusQuery — the
 *     worker re-queries by reference before touching the ledger.
 *   - 'processing' is NOT success — for collections it means the
 *     prompt is on the handset, for payouts it means the money has
 *     not landed yet.
 *   - Auth: `Authorization: Bearer <key>` on every authenticated
 *     call. GET /banks is PUBLIC and is called without it (it is
 *     also what healthCheck probes).
 *   - Timeouts: 15s per call. No retries on POSTs — idempotency is
 *     the caller's key, and Yebeck documents no idempotency header
 *     to send it in, so a timed-out POST is AMBIGUOUS (the shared
 *     HttpClient throws that) and must be resolved by status query.
 */

import {
  Ok,
  Err,
  ProviderError,
  money,
  toMajorNumber,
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
  type BankListEntry,
} from '@primemarketpay/providers-contract';
import { HttpClient, msisdn } from '@primemarketpay/providers-shared';
import { YebeckClient, YEBECK_DEFAULT_BASE_URL } from './client.js';
import {
  extractFailureReason,
  minorFromMajor,
  parseBankList,
  parseCallbackBody,
  parseErrorBody,
  str,
  toCanonicalStatus,
  toErrorCode,
  toYebeckNetwork,
  unwrapData,
} from './mapper.js';

const KEY = 'yebeck';
const VERSION = 'v1';

/** How long the MoMo prompt stays actionable before checkout gives up on it. */
const PROMPT_TTL_MS = 30 * 60_000;
/** Yebeck's per-disbursement cap, in minor units (GH₵10,000). */
const MAX_DISBURSEMENT_MINOR = 1_000_000n;
/** Per-call timeout (brief). The shared client turns a timeout into AMBIGUOUS. */
const TIMEOUT_MS = 15_000;

export interface YebeckCredentials {
  /** Bearer API key. Resolved from Secrets Manager by the caller. */
  apiKey: string;
}

export class YebeckProviderV1 implements PaymentProvider {
  readonly key = KEY;
  readonly version = VERSION;
  /** Live only — Yebeck has no test mode. cfg.mode is ignored. */
  readonly mode: 'test' | 'live' = 'live';
  readonly capabilities: ProviderCapabilities;

  private readonly http: HttpClient;
  private readonly client: YebeckClient;
  private readonly baseUrl: string;
  private readonly creds: YebeckCredentials;

  constructor(cfg: ProviderConfigRow) {
    // Config rows normally carry the full base incl. /api/v1; tolerate
    // a bare host so a misconfigured row still lands on the right path.
    const rawBase = (cfg.baseUrl || YEBECK_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.baseUrl = rawBase.endsWith('/api/v1') ? rawBase : `${rawBase}/api/v1`;
    this.creds = cfg.credentials as unknown as YebeckCredentials;
    this.http = new HttpClient({ providerKey: KEY, adapterVersion: VERSION, defaultTimeoutMs: TIMEOUT_MS });
    this.client = new YebeckClient({ apiKey: this.creds.apiKey, baseUrl: this.baseUrl, timeoutMs: TIMEOUT_MS });

    this.capabilities = {
      collections: true,
      payouts: true,
      nativeRefunds: false,
      hostedCheckout: false,
      statusQuery: true,
      cards: false,
      bankTransfer: true,
      directMomoPrompt: true,
      networks: ['MTN', 'TELECEL', 'AIRTELTIGO'],
      currencies: ['GHS'], // Yebeck is Ghana-only, GHS-only
      // GH₵1.00 — the lowest amount proven live on this rail
      // (2026-11-26 MTN collection). Yebeck documents no minimum.
      minAmount: 100n,
      // null: collections carry no documented cap. The GH₵10,000
      // DISBURSEMENT cap is enforced per call in initiatePayout.
      maxAmount: null,
      ...cfg.capabilitiesOverride,
    };
  }

  supportsNetwork(n: Network): boolean {
    return this.capabilities.networks.includes(n);
  }

  supportsMethod(m: PaymentMethod): boolean {
    return m === 'mobile_money' || m === 'bank_transfer';
  }

  private authHeaders(): Record<string, string> {
    return { authorization: `Bearer ${this.creds.apiKey}` };
  }

  /* ---------------------------------------------------------------- *
   * Collections — POST /collections, direct MoMo push only.
   * ---------------------------------------------------------------- */

  async initiateCollection(req: CollectionRequest, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>> {
    try {
      if (req.method !== 'mobile_money') {
        return Err(this.http.error('VALIDATION_REJECTED', `yebeck handles mobile_money only, got '${req.method}'`));
      }
      if (req.amount.currency !== 'GHS') {
        return Err(this.http.error('VALIDATION_REJECTED', `yebeck is GHS-only, got '${req.amount.currency}'`));
      }
      if (!req.customer.msisdn) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires customer.msisdn'));
      }
      if (!req.network) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires a network'));
      }
      const network = toYebeckNetwork(req.network);
      if (!network) {
        return Err(this.http.error('VALIDATION_REJECTED', `Network ${req.network} is not offered by Yebeck.`));
      }
      // Yebeck takes the 233-form digits exactly as our canonical form.
      const customerMsisdn = normaliseMsisdn(req.customer.msisdn);
      if (!customerMsisdn) {
        return Err(this.http.error('INVALID_NUMBER', `Not a valid Ghanaian MSISDN: ${req.customer.msisdn}`));
      }

      const customerName = [req.customer.firstName, req.customer.lastName].filter(Boolean).join(' ') || 'Customer';

      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/collections`,
          headers: this.authHeaders(),
          json: {
            // Yebeck takes the amount as a major-unit NUMBER in GHS.
            amount: toMajorNumber(req.amount),
            network,
            customer_msisdn: customerMsisdn,
            customer_name: customerName,
            narration: req.description || 'PrimeMarket Pay payment',
          },
          operation: 'yebeck.collection',
          chargeId: req.chargeId,
          retryable: false,
        },
        ctx,
      );

      if (res.status < 200 || res.status >= 300) {
        const parsed = parseErrorBody(res.json);
        // The reason can sit in the nested data record, not the top
        // level — check both before falling back to the generic text.
        const reason = extractFailureReason(unwrapData(res.json), res.json) ?? parsed.message;
        return Err(
          this.http.error(toErrorCode(res.status, { code: parsed.code, message: reason }), `Yebeck collection rejected (HTTP ${res.status}): ${reason}`, {
            httpStatus: res.status,
            providerCode: parsed.code,
            raw: res.json,
          }),
        );
      }

      const data = unwrapData(res.json);
      const reference = str(data.reference);
      if (!reference) {
        return Err(
          this.http.error('PROVIDER_ERROR', 'Yebeck accepted the collection but returned no reference', {
            httpStatus: res.status,
            raw: res.json,
          }),
        );
      }

      const status = toCanonicalStatus(data.status);
      if (status === 'failed') {
        // The reason can sit in data.reason / data.error / data.detail
        // or the top-level envelope — never report "no reason given"
        // while a reason is present somewhere in the response.
        const reason = extractFailureReason(data, res.json) ?? 'no reason given';
        return Err(
          this.http.error('PROVIDER_ERROR', `Yebeck reported the collection as failed at initiation: ${reason}`, {
            httpStatus: res.status,
            raw: res.json,
          }),
        );
      }

      // Yebeck states its fee on the collection (observed GH₵0.00
      // live). fee is major-unit GHS; *100 → pesewas. A stated 0 is
      // still a stated fee, so include 0n rather than omitting it.
      const fee = minorFromMajor(data.fee);
      return Ok({
        providerRef: reference,
        status,
        nextAction: { type: 'await_prompt', expiresAt: new Date(Date.now() + PROMPT_TTL_MS).toISOString() },
        ...(fee !== null ? { providerFeeDeductionMinor: fee } : {}),
        raw: res.json,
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
          url: `${this.baseUrl}/collections/${encodeURIComponent(providerRef)}`,
          headers: this.authHeaders(),
          operation: 'yebeck.collection_status',
          retryable: true,
        },
        ctx,
      );
      if (res.status === 404) {
        // Fall back to the dedicated status endpoint — same shape.
        const fallback = await this.http.send(
          {
            method: 'GET',
            url: `${this.baseUrl}/status/${encodeURIComponent(providerRef)}`,
            headers: this.authHeaders(),
            operation: 'yebeck.collection_status_fallback',
            retryable: true,
          },
          ctx,
        );
        if (fallback.status === 404) {
          return Ok({ status: 'unknown', providerRef });
        }
        if (fallback.status < 200 || fallback.status >= 300) {
          const parsed = parseErrorBody(fallback.json);
          return Err(
            this.http.error(
              toErrorCode(fallback.status, parsed),
              `Yebeck collection status failed (HTTP ${fallback.status}): ${parsed.message}`,
              { httpStatus: fallback.status, providerCode: parsed.code, raw: fallback.json },
            ),
          );
        }
        return Ok(toStatusResult(providerRef, fallback.json));
      }
      if (res.status < 200 || res.status >= 300) {
        const parsed = parseErrorBody(res.json);
        return Err(
          this.http.error(toErrorCode(res.status, parsed), `Yebeck collection status failed (HTTP ${res.status}): ${parsed.message}`, {
            httpStatus: res.status,
            providerCode: parsed.code,
            raw: res.json,
          }),
        );
      }
      return Ok(toStatusResult(providerRef, res.json));
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Payouts — POST /disbursements. MoMo (recipient_msisdn + network)
   * or bank (recipient_bank_code + recipient_account_number).
   * ---------------------------------------------------------------- */

  async initiatePayout(req: PayoutRequest, ctx: ProviderContext): Promise<ProviderResult<PayoutAck>> {
    try {
      if (req.amount.currency !== 'GHS') {
        return Err(this.http.error('VALIDATION_REJECTED', `yebeck is GHS-only, got '${req.amount.currency}'`));
      }
      if (req.amount.amount > MAX_DISBURSEMENT_MINOR) {
        return Err(
          this.http.error('LIMIT_EXCEEDED', `Yebeck disbursements are capped at GH₵10,000; got ${req.amount.amount / 100n} GHS`),
        );
      }

      const body: Record<string, unknown> = {
        amount: toMajorNumber(req.amount),
        narration: req.narration || 'PrimeMarket Pay payout',
      };
      if (req.destination.kind === 'mobile_money') {
        const network = toYebeckNetwork(req.destination.network);
        if (!network) {
          return Err(this.http.error('VALIDATION_REJECTED', `Network ${req.destination.network} is not offered by Yebeck.`));
        }
        const recipientMsisdn = normaliseMsisdn(req.destination.msisdn);
        if (!recipientMsisdn) {
          return Err(this.http.error('INVALID_NUMBER', `Not a valid Ghanaian MSISDN: ${req.destination.msisdn}`));
        }
        body.channel = 'mobile_money';
        body.recipient_name = req.destination.accountName ?? 'Customer';
        body.recipient_msisdn = recipientMsisdn;
        body.network = network;
      } else {
        body.channel = 'bank_transfer';
        body.recipient_name = req.destination.accountName;
        body.recipient_bank_code = req.destination.bankCode;
        body.recipient_account_number = req.destination.accountNumber;
      }

      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/disbursements`,
          headers: this.authHeaders(),
          json: body,
          operation: 'yebeck.payout',
          retryable: false,
        },
        ctx,
      );

      if (res.status < 200 || res.status >= 300) {
        const parsed = parseErrorBody(res.json);
        // Same as collections: the reason can sit in the nested data
        // record, not the top level — check both.
        const reason = extractFailureReason(unwrapData(res.json), res.json) ?? parsed.message;
        return Err(
          this.http.error(toErrorCode(res.status, { code: parsed.code, message: reason }), `Yebeck payout rejected (HTTP ${res.status}): ${reason}`, {
            httpStatus: res.status,
            providerCode: parsed.code,
            raw: res.json,
          }),
        );
      }

      const data = unwrapData(res.json);
      const reference = str(data.reference);
      if (!reference) {
        // Yebeck accepted the disbursement (2xx) but gave us no
        // reference to query it by — the money may have moved and
        // there is nothing to re-query, so this is AMBIGUOUS, not a
        // plain failure: the dispatcher must move the payout to
        // `unknown` for a human to resolve, never mark it failed
        // (money may have left) and never blind-retry it.
        return Err(
          this.http.error('AMBIGUOUS', 'Yebeck accepted the payout but returned no reference — money may have moved, query impossible without a reference', {
            httpStatus: res.status,
            raw: res.json,
          }),
        );
      }

      const status = toCanonicalStatus(data.status);
      if (status === 'failed') {
        // Same as collections: never report "no reason given" while a
        // reason is present somewhere in the response.
        const reason = extractFailureReason(data, res.json) ?? 'no reason given';
        return Err(
          this.http.error('PROVIDER_ERROR', `Yebeck reported the payout as failed at initiation: ${reason}`, {
            httpStatus: res.status,
            raw: res.json,
          }),
        );
      }

      // Docs fee example: GH₵500 → 7.5. Major-unit GHS; *100 → pesewas.
      const fee = minorFromMajor(data.fee);
      return Ok({
        providerRef: reference,
        // 'processing' stays 'processing' — accepted is NOT landed.
        status,
        ...(fee !== null ? { providerFeeMinor: fee } : {}),
        raw: res.json,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  async queryPayoutStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const res = await this.http.send(
        {
          method: 'GET',
          url: `${this.baseUrl}/disbursements/${encodeURIComponent(providerRef)}`,
          headers: this.authHeaders(),
          operation: 'yebeck.payout_status',
          retryable: true,
        },
        ctx,
      );
      if (res.status === 404) {
        // Fall back to the dedicated status endpoint — same shape.
        // Mirrors queryCollectionStatus exactly: a 404 on the
        // per-resource read must not strand a sent payout at
        // 'processing' forever. Before this, a disbursement whose
        // reference was not found under /disbursements/ read as
        // 'unknown' on every poll, so pollProcessing could never
        // mark it paid — the payout sat 'processing' after the
        // money had already landed.
        const fallback = await this.http.send(
          {
            method: 'GET',
            url: `${this.baseUrl}/status/${encodeURIComponent(providerRef)}`,
            headers: this.authHeaders(),
            operation: 'yebeck.payout_status_fallback',
            retryable: true,
          },
          ctx,
        );
        if (fallback.status === 404) {
          return Ok({ status: 'unknown', providerRef });
        }
        if (fallback.status < 200 || fallback.status >= 300) {
          const parsed = parseErrorBody(fallback.json);
          return Err(
            this.http.error(
              toErrorCode(fallback.status, parsed),
              `Yebeck payout status failed (HTTP ${fallback.status}): ${parsed.message}`,
              { httpStatus: fallback.status, providerCode: parsed.code, raw: fallback.json },
            ),
          );
        }
        return Ok(toStatusResult(providerRef, fallback.json));
      }
      if (res.status < 200 || res.status >= 300) {
        const parsed = parseErrorBody(res.json);
        return Err(
          this.http.error(toErrorCode(res.status, parsed), `Yebeck payout status failed (HTTP ${res.status}): ${parsed.message}`, {
            httpStatus: res.status,
            providerCode: parsed.code,
            raw: res.json,
          }),
        );
      }
      return Ok(toStatusResult(providerRef, res.json));
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Callbacks — Yebeck documents NO signature scheme, so there is
   * nothing to verify against. verifyCallback only establishes that
   * the body parses as a well-formed event with a reference to
   * resolve; parseCallback ALWAYS sets requiresStatusQuery, and the
   * payload's status is never trusted for settlement — the worker
   * re-queries by reference and trusts only that answer.
   * ---------------------------------------------------------------- */

  verifyCallback(raw: RawCallback): VerificationResult {
    const event = parseCallbackBody(raw.body);
    if (!event || !str(event.data.reference)) {
      return { ok: false, reason: 'Yebeck callback body was not a recognisable webhook event (needs an event string and a data.reference)', alert: false };
    }
    // method 'none': Yebeck publishes no signature to verify against.
    // The ingress path token already gated delivery; this check
    // established only that the body is an actionable doorbell.
    return { ok: true, method: 'none' };
  }

  parseCallback(raw: RawCallback): ProviderResult<ParsedCallbackEvent> {
    const event = parseCallbackBody(raw.body);
    if (!event) {
      return Err(this.http.error('VALIDATION_REJECTED', 'Yebeck callback body was not valid JSON'));
    }
    const providerRef = str(event.data.reference);
    if (!providerRef) {
      return Err(this.http.error('VALIDATION_REJECTED', 'Yebeck callback carried no data.reference to resolve'));
    }
    const amountMinor = minorFromMajor(event.data.amount);
    let payload: unknown = null;
    try {
      payload = JSON.parse(raw.body) as unknown;
    } catch {
      payload = null;
    }
    const kind = event.event === 'collection.successful' ? 'collection' : event.event === 'disbursement.successful' ? 'payout' : 'unknown';
    return Ok({
      providerRef,
      status: kind === 'unknown' ? 'unknown' : 'succeeded',
      ...(amountMinor !== null ? { amount: money(amountMinor, 'GHS') } : {}),
      metadata: {
        event: event.event,
        reference: providerRef,
        network: str(event.data.network) ?? null,
        customer_contact: str(event.data.customer_contact) ?? null,
      },
      kind,
      // Doorbell, not a statement: the worker re-queries by
      // reference before touching the ledger. Always true — even
      // for the .successful events, because the payload is unsigned.
      requiresStatusQuery: true,
      raw: payload,
    });
  }

  /* ---------------------------------------------------------------- *
   * Banks — GET /banks is PUBLIC (no auth). Ghana only; Yebeck
   * lists Ghana banks (codes 3003xx).
   * ---------------------------------------------------------------- */

  async listBanks(country: 'NG' | 'GH', ctx: ProviderContext): Promise<ProviderResult<BankListEntry[]>> {
    try {
      if (country !== 'GH') {
        return Err(this.http.error('VALIDATION_REJECTED', 'Yebeck lists Ghana banks only'));
      }
      const res = await this.http.send(
        {
          method: 'GET',
          url: `${this.baseUrl}/banks`,
          operation: 'yebeck.banks',
          retryable: true,
        },
        ctx,
      );
      if (res.status < 200 || res.status >= 300) {
        const parsed = parseErrorBody(res.json);
        return Err(
          this.http.error(toErrorCode(res.status, parsed), `Yebeck bank list failed (HTTP ${res.status}): ${parsed.message}`, {
            httpStatus: res.status,
            providerCode: parsed.code,
            raw: res.json,
          }),
        );
      }
      return Ok(parseBankList(res.json));
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Gateway wallet — GET /account-balance, via the standalone client.
   * Mirrors the MojoPay adapter's extra (non-contract) methods, which
   * the admin gateway routes probe for by name. Returns null on any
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
      const balance = await this.client.getAccountBalance();
      if (!balance) return null;
      return {
        // Yebeck's balance answer carries no account identity — the
        // wallet is simply the merchant's Yebeck float.
        accountName: null,
        accountNumber: null,
        accountType: 'yebeck wallet',
        availableBalanceMajor: balance.available,
        currency: balance.currency,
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

  /**
   * POST /account-name — resolve a MoMo number or bank account to its
   * holder name. Null ONLY when Yebeck answers 422 (no account on
   * that network); '' when Yebeck answers 2xx but names nobody —
   * a distinct outcome, never a refusal. Throws when the call
   * itself fails (bad key, gateway error, timeout) — callers
   * translate a throw into 'unavailable' instead of reading a
   * failure as "no account", which would 402 the payer and strike
   * the number toward its blockade for a config fault.
   *
   * (Owner order 2026-11-27, PERMANENT: the lookup must never
   * block a payment. The payer-side checks are advisory-only /
   * fail open; only money-out paths still treat a missing name
   * as a refusal.)
   *
   * An arrow-function property, deliberately: every caller in the
   * api and the worker extracts this method as a bare function and
   * calls it unbound, and a prototype method loses `this` there —
   * `this.client` threw "Cannot read properties of undefined
   * (reading 'client')" on every dashboard payout verification
   * (2026-11-27). Bound here, it survives detachment.
   */
  lookupAccountName = async (input: {
    type: 'momo' | 'bank';
    network?: 'mtn' | 'telecel' | 'at';
    bankCode?: string;
    accountNumber: string;
  }): Promise<string | null> => {
    return this.client.lookupAccountName(input);
  };

  /* ---------------------------------------------------------------- *
   * Health — GET /banks. Public, read-only, no money, and the
   * fastest end-to-end proof that the API is alive. No auth header:
   * the endpoint is public by design.
   * ---------------------------------------------------------------- */

  async healthCheck(): Promise<HealthStatus> {
    const t0 = Date.now();
    try {
      const res = await this.http.send(
        {
          method: 'GET',
          url: `${this.baseUrl}/banks`,
          operation: 'yebeck.health',
          retryable: true,
        },
        silentContext(),
      );
      const latencyMs = Date.now() - t0;
      if (res.status < 200 || res.status >= 300) {
        const parsed = parseErrorBody(res.json);
        return { state: 'down', detail: `Yebeck answered the bank-list check with HTTP ${res.status}: ${parsed.message}` };
      }
      if (latencyMs > 5_000) {
        return { state: 'degraded', latencyMs, detail: 'bank-list check slow' };
      }
      return { state: 'healthy', latencyMs };
    } catch (err) {
      return { state: 'down', detail: `Yebeck bank-list check failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/** The record that actually carries the status: Yebeck's reads wrap
 *  { success, data: { …status… } }, but a disbursement read may nest
 *  one level deeper (data.disbursement / data.payout) or name the
 *  field `state`. Resolve to the innermost record that names a
 *  status, and never read a status off a wrapper that has none —
 *  an unread status maps to 'unknown', and a payout stuck on
 *  'unknown' can never be marked paid. */
function statusRecord(data: Record<string, unknown>): Record<string, unknown> {
  if (typeof data.status === 'string' || typeof data.state === 'string') return data;
  for (const key of ['disbursement', 'payout', 'transaction', 'result']) {
    const inner = data[key];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const rec = inner as Record<string, unknown>;
      if (typeof rec.status === 'string' || typeof rec.state === 'string') return rec;
    }
  }
  return data;
}

function toStatusResult(providerRef: string, json: unknown): StatusResult {
  const data = unwrapData(json);
  const rec = statusRecord(data);
  const statusValue = rec.status ?? rec.state;
  // Amount / fee / transaction id ride on the same record as the
  // status when nested, and on the top level otherwise.
  const amountMinor = minorFromMajor(rec.amount ?? data.amount);
  const txnId = str(rec.provider_reference) ?? str(data.provider_reference) ?? str(rec.id) ?? str(data.id);
  // Yebeck states its fee on the status read too — surfaced for
  // settlement reporting, never hard-coded, never re-deducted.
  const fee = minorFromMajor(rec.fee ?? data.fee);
  return {
    status: toCanonicalStatus(statusValue),
    ...(amountMinor !== null ? { amount: money(amountMinor, 'GHS') } : {}),
    providerRef,
    providerTransactionId: txnId && txnId !== providerRef ? txnId : undefined,
    ...(fee !== null ? { providerFeeMinor: fee } : {}),
    raw: json,
  };
}

/** Canonical 233-form MSISDN, or null when the input is not a valid Ghanaian number. */
function normaliseMsisdn(input: string): string | null {
  try {
    return msisdn.normalise(input, 'GH');
  } catch {
    return null;
  }
}

function asProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  return new ProviderError({
    code: 'PROVIDER_ERROR',
    message: `Unhandled Yebeck adapter error: ${String(err)}`,
    providerKey: KEY,
    adapterVersion: VERSION,
    cause: err,
  });
}

function silentContext(): ProviderContext {
  return { recordAttempt: () => {}, log: () => {}, correlationId: 'healthcheck' };
}

export const yebeckV1Factory = (cfg: ProviderConfigRow) => new YebeckProviderV1(cfg);

export {
  NETWORK_TO_YEBECK,
  toYebeckNetwork,
  toCanonicalStatus,
  toErrorCode,
  minorFromMajor,
  parseCallbackBody,
} from './mapper.js';

export { YebeckClient, type YebeckClientConfig, YEBECK_DEFAULT_BASE_URL } from './client.js';
