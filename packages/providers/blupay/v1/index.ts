/**
 * BluPay Africa adapter, v1 — reached through the two-proxy chain.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * TOPOLOGY (the platform's settled chain design, applied to BluPay on
 * 2026-10-14 as the LibertePay replacement): this adapter NEVER talks to
 * BluPay directly. Every call goes to the chain's Proxy 1
 * (BLUPAY_CHAIN_URL), which re-seals and relays to Proxy 2 on the
 * alwaysdata box — the only hop whose egress IP BluPay has whitelisted —
 * and Proxy 2's BluPay leg (chain.js ADAPTERS.blupay) alone holds the
 * BluPay API key + merchant UUID:
 *
 *   this adapter ──sealed HTTPS──▶ Proxy 1 ──▶ Proxy 2 ──▶ BluPay
 *
 * Chain wire format (from ~/workspace/payment-proxy/chain.js, the single
 * source of truth for the chain): POST JSON to {CHAIN_URL}/blupay/{op}
 * with headers `x-chain-ts` (ms epoch) and `x-chain-sig` = hex
 * HMAC-SHA256 over `${ts}.${rawBody}` keyed by the gate→proxy1 seal
 * (BLUPAY_CHAIN_SEAL). Proxy 2 translates each op to the BluPay call,
 * injecting the merchant's own identity (merchantId = the BLU code,
 * payeeName) from its own environment, and passes BluPay's answer
 * through untouched (HTTP status + JSON body).
 *
 * PROVEN against BluPay on 2026-10-14 before this adapter was written:
 * the full staging suite (collections, MoMo payouts, wallet funding,
 * balance/status, telco detection, bank list + name enquiry, virtual
 * accounts), and a live production collection of GHS 1.00 — reference
 * BP0REt2JOY7ea, settled successful, net 0.98 after the 2% fee.
 *
 * Money-movement rules this adapter enforces, all from that evidence:
 *
 *   1. THE NUMBER DECIDES THE PROCESSOR. BluPay rejects a collection
 *      whose `processor` disagrees with the number's telco, so before
 *      any money call the adapter asks BluPay which telco the number
 *      belongs to (determine-processor, a read) and sends THAT
 *      processor. The caller's declared network is a cross-check that
 *      only ever produces a warning log.
 *   2. IDENTITY ANCHORS ON BLUPAY'S REFERENCE. The BP… reference
 *      BluPay returns at initiation is the providerRef persisted on the
 *      charge/payout — status is fetched by it, and callbacks carry it.
 *      OUR minted PRIMEMARKETPAY reference rides as `clientTransactionRef` AND
 *      as the `x-idempotency-key` (applied by the chain leg), derived
 *      deterministically from charge/payout id + idempotency key, so a
 *      retry re-derives the same pair and BluPay's idempotency stops a
 *      second debit.
 *   3. NO AMOUNT IS EVER READ BACK from a status payload: BluPay
 *      reports the NET-of-fee amount (a GHS 1.00 collection reports
 *      0.98), which can never equal our charge amount — reading it
 *      would trip the poller's mismatch escalation on every settle.
 *   4. TWO WALLETS, ONE BALANCE. Collections settle OUTSIDE the payout
 *      wallet (a successful collection leaves the wallet balance at
 *      0.00); payouts draw only from the pre-funded payout wallet. The
 *      balance this adapter exposes is that payout float.
 *
 * CALLBACKS: BluPay signs its webhooks (HMAC-SHA512, header
 * `x-webhook-signature` = "sha512=<hex>", `x-webhook-timestamp` in
 * seconds, 300s tolerance — per the provider's webhook docs). When a
 * webhook secret is configured (BLUPAY_WEBHOOK_SECRET) verifyCallback
 * checks that signature for real. But even a validly-signed callback is
 * treated as a DOORBELL, exactly like every other provider on this
 * platform: parseCallback asserts no status and no amount, and the
 * worker settles exclusively by status re-query through the chain. The
 * ingress path token (BLUPAY_CALLBACK_TOKEN) gates delivery before any
 * of this runs. Without a secret, verifyCallback falls back to
 * doorbell well-formedness (a body carrying BluPay's reference), the
 * same posture the platform took for unsigned providers.
 */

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
import { HttpClient, msisdn, hmacSha256Hex, hmacSha512Hex, secureCompare } from '@primemarketpay/providers-shared';
import {
  toProcessor,
  isProcessor,
  mintPrimeMarketPayReference,
  toCanonicalStatus,
  toErrorCode,
  type BluPayEnvelope,
} from './mapper.js';
import { isCloudflareBlock, resolveFallbackChainUrl } from './chain-failover.js';

const KEY = 'blupay';
const VERSION = 'v1';

/** How long the MoMo PIN prompt stays actionable before the checkout gives up on it. */
const PROMPT_TTL_MS = 5 * 60_000;

/** BluPay's documented webhook timestamp tolerance, in seconds. */
const WEBHOOK_MAX_AGE_S = 300;

export interface BluPayCredentials {
  /**
   * The gate→proxy1 chain seal (hex). Signs every request this adapter
   * sends to Proxy 1. NOT the BluPay API key — that exists only on
   * Proxy 2's host and never reaches this codebase.
   */
  chainSeal: string;
  /**
   * Optional explicit overflow worker (BLUPAY_CHAIN_URL_FALLBACK).
   * When empty, the adapter falls back to the other Cloudflare
   * account's worker automatically (see chain-failover.ts).
   */
  fallbackChainUrl?: string;
  /**
   * Optional seal for the fallback worker
   * (BLUPAY_CHAIN_SEAL_FALLBACK). Defaults to chainSeal — the two
   * accounts' shinobi workers share the same seal, so the default
   * is correct unless the fallback worker was deployed with a
   * different PREV_SECRET.
   */
  fallbackChainSeal?: string;
  /**
   * The webhook secret BluPay issued when the webhook was registered
   * (shown once). Optional: without it, callbacks are accepted as
   * well-formed doorbells behind the ingress path token instead of
   * being signature-verified.
   */
  webhookSecret?: string;
}

type BluPayResponse = { httpStatus: number; body: BluPayEnvelope };

export class BluPayProviderV1 implements PaymentProvider {
  readonly key = KEY;
  readonly version = VERSION;
  readonly mode: 'test' | 'live';
  readonly capabilities: ProviderCapabilities;

  private readonly http: HttpClient;
  private readonly baseUrl: string;
  private readonly fallbackUrl: string | null;
  private readonly fallbackSeal: string;
  private readonly creds: BluPayCredentials;

  constructor(cfg: ProviderConfigRow) {
    this.mode = cfg.mode;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.creds = cfg.credentials as unknown as BluPayCredentials;
    // Automatic overflow: an explicit fallback env wins; otherwise
    // the other Cloudflare account's worker (chain-failover.ts).
    // Null when neither is available — then behaviour is exactly
    // as before, no host switch.
    const explicit = (this.creds.fallbackChainUrl ?? '').replace(/\/+$/, '');
    const resolved = explicit || resolveFallbackChainUrl(this.baseUrl);
    this.fallbackUrl = resolved && resolved !== this.baseUrl ? resolved : null;
    this.fallbackSeal = this.creds.fallbackChainSeal || this.creds.chainSeal;

    this.http = new HttpClient({ providerKey: KEY, adapterVersion: VERSION, defaultTimeoutMs: 20_000 });

    this.capabilities = {
      collections: true,
      payouts: true,
      nativeRefunds: false,
      hostedCheckout: false,
      statusQuery: true,
      cards: false,
      // Bank payouts exist on BluPay but key off BluPay's own bank
      // routing ids, which our payout destinations do not carry — v1
      // is MoMo-only (see initiatePayout). This flag describes
      // virtual-account bank-transfer COLLECTIONS, which BluPay does
      // not offer to us either.
      bankTransfer: false,
      directMomoPrompt: true,
      networks: ['MTN', 'TELECEL', 'AIRTELTIGO'],
      currencies: ['GHS'], // the BluPay merchant account is GHS-only
      minAmount: 100n, // GHS 1.00 — the smallest amount proven end-to-end on production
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
   * Chain transport — one sealed POST to Proxy 1.
   *
   * SIGNING INVARIANT: the signature is computed over
   * JSON.stringify(payload), and HttpClient's encodeBody serialises
   * the SAME object with JSON.stringify — byte-identical output for
   * the same object — so the bytes signed here are the bytes Proxy 1
   * verifies. (The adapter's test suite pins this by recomputing the
   * HMAC from the actual captured wire body.)
   * ---------------------------------------------------------------- */

  private async chainCall(
    op: '/blupay/collect' | '/blupay/cashout' | '/blupay/status' | '/blupay/balance' | '/blupay/processor',
    payload: Record<string, unknown>,
    ctx: ProviderContext,
    opts: { operation: string; chargeId?: string; retryable?: boolean; timeoutMs?: number },
  ): Promise<ProviderResult<BluPayResponse>> {
    if (!this.creds.chainSeal) {
      // Fail closed, loudly and specifically: a deployment that selects
      // this provider without its seal must learn that from an error
      // message, not from a silently hanging charge.
      return Err(
        this.http.error(
          'AUTH_ERROR',
          'blupay is selected but BLUPAY_CHAIN_SEAL is not set — the adapter cannot sign chain requests. ' +
            'Set BLUPAY_CHAIN_SEAL to the gate→proxy1 seal, or select a different provider.',
        ),
      );
    }

    const rawBody = JSON.stringify(payload);

    // One sealed attempt against one worker. The caller below
    // decides whether a Cloudflare block justifies a second
    // attempt on the other account's worker.
    const attempt = async (url: string, seal: string) => {
      const ts = String(Date.now());
      const sig = hmacSha256Hex(seal, `${ts}.${rawBody}`);
      const res = await this.http.send(
        {
          method: 'POST',
          url: `${url}${op}`,
          headers: { 'x-chain-ts': ts, 'x-chain-sig': sig },
          json: payload,
          operation: opts.operation,
          chargeId: opts.chargeId,
          retryable: opts.retryable ?? false, // money calls never retry; reads opt in explicitly
          timeoutMs: opts.timeoutMs,
        },
        ctx,
      );
      return res;
    };

    try {
      let res = await attempt(this.baseUrl, this.creds.chainSeal);

      // AUTOMATIC OVERFLOW (owner order 2026-10-31): a proven
      // Cloudflare platform block (1015/1027) means Cloudflare
      // stopped this request before the box or BluPay ever saw
      // it, so re-issuing it on the other account's worker
      // cannot double-debit. One fallback attempt only, then
      // whatever the fallback answers is the answer. A plain
      // BluPay 429 deliberately does NOT trigger this — see
      // chain-failover.ts.
      if (isCloudflareBlock(res.status, res.text ?? '') && this.fallbackUrl) {
        ctx.log('warn', '[BluPay] primary Cloudflare worker blocked — failing over to the other account', {
          operation: opts.operation,
          chargeId: opts.chargeId,
          primaryStatus: res.status,
          fallbackUrl: this.fallbackUrl,
        });
        res = await attempt(this.fallbackUrl, this.fallbackSeal);
        // Log the fallback's answer too — without it the log shows
        // the failover but never whether the other worker got
        // through (owner order 2026-11-09: detailed collect logging).
        ctx.log('warn', '[BluPay] failover attempt answered', {
          operation: opts.operation,
          chargeId: opts.chargeId,
          fallbackStatus: res.status,
          fallbackUrl: this.fallbackUrl,
        });
      }

      const body = (res.json ?? {}) as BluPayEnvelope;

      if (res.status === 401) {
        return Err(
          this.http.error('AUTH_ERROR', `The chain rejected our seal on ${op} (HTTP 401) — BLUPAY_CHAIN_SEAL does not match the seal Proxy 1 expects.`, {
            httpStatus: 401,
            raw: res.text?.slice(0, 300),
          }),
        );
      }
      if (res.status === 502 || (typeof body.error === 'string' && typeof body.message !== 'string')) {
        // A hop answered without a BluPay body: chain.js returns 502
        // { error: "hop failure" } when a downstream hop throws, and
        // Proxy 2 returns { error: "blupay leg not configured…" } when
        // its BluPay env is missing. BluPay's own error bodies always
        // carry `message` alongside `error`, so a message-less error
        // body is the chain's, not the provider's. Either way BluPay
        // never saw a request — this is our plumbing, not an outcome.
        return Err(
          this.http.error('PROVIDER_ERROR', `Chain call ${op} failed in the chain (HTTP ${res.status}): ${typeof body.error === 'string' ? body.error : 'hop failure'}`, {
            httpStatus: res.status,
            raw: res.text?.slice(0, 300),
          }),
        );
      }

      return Ok({ httpStatus: res.status, body });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /**
   * Ask BluPay which telco a number belongs to and return its processor
   * spelling. Falls back to the caller's declared network when the
   * lookup cannot answer — a failed read must not block a payment whose
   * declared network is probably right — but a SUCCESSFUL lookup always
   * wins over the declaration, because BluPay rejects a processor that
   * disagrees with the number and the number is the ground truth.
   */
  private async resolveProcessor(
    accountNumber: string,
    declared: Network,
    ctx: ProviderContext,
    chargeId?: string,
  ): Promise<string> {
    const fallback = toProcessor(declared);
    const res = await this.chainCall(
      '/blupay/processor',
      { mobileNumber: accountNumber },
      ctx,
      { operation: 'blupay.determineProcessor', chargeId, retryable: true },
    );
    if (!res.ok) {
      ctx.log('warn', '[BluPay] determine-processor failed — falling back to declared network', { declared, chargeId });
      return fallback;
    }
    const processor = res.value.body.data?.processor;
    if (!isProcessor(processor)) {
      ctx.log('warn', '[BluPay] determine-processor returned no usable processor — falling back to declared network', { declared, chargeId });
      return fallback;
    }
    if (processor !== fallback) {
      ctx.log('warn', '[BluPay] declared network disagrees with the number — using the number\'s telco', {
        declared,
        resolved: processor,
        chargeId,
      });
    }
    return processor;
  }

  /* ---------------------------------------------------------------- *
   * Collections — chain /blupay/collect (BluPay POST /transactions)
   * ---------------------------------------------------------------- */

  async initiateCollection(req: CollectionRequest, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>> {
    try {
      if (req.method !== 'mobile_money') {
        return Err(this.http.error('VALIDATION_REJECTED', `blupay handles mobile_money only, got '${req.method}'`));
      }
      if (req.amount.currency !== 'GHS') {
        return Err(this.http.error('VALIDATION_REJECTED', `blupay is GHS-only, got '${req.amount.currency}'`));
      }
      if (!req.customer.msisdn) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires customer.msisdn'));
      }
      if (!req.network) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires a network'));
      }

      // BluPay format is the international 233… form — which IS our
      // canonical MSISDN.
      const accountNumber = msisdn.normalise(req.customer.msisdn);
      const processor = await this.resolveProcessor(accountNumber, req.network, ctx, req.chargeId);
      const reference = mintPrimeMarketPayReference(`${req.chargeId}|${req.idempotencyKey}`);
      const customerName =
        [req.customer.firstName, req.customer.lastName].filter(Boolean).join(' ').trim() || 'Customer';

      // Detailed collect logging (owner order 2026-11-09): the request
      // line proves what the adapter actually sent — above all whether
      // a payeeName rode along — and the outcome lines prove what
      // BluPay answered. No secrets and no phone number are logged;
      // chargeId + clientTransactionRef trace the charge end to end.
      ctx.log('info', '[BluPay] collect request', {
        chargeId: req.chargeId,
        amount: toDecimalString(req.amount),
        processor,
        clientTransactionRef: reference,
        payeeNameReceived: req.payeeName ?? null,
        payeeNameSent: false,
        chainUrl: this.baseUrl,
      });

      const res = await this.chainCall(
        '/blupay/collect',
        {
          // BluPay takes the amount as a major-unit string ("1.00") —
          // rendered by the one canonical formatter, never by hand.
          amount: toDecimalString(req.amount),
          customer: {
            mobileNumber: accountNumber,
            name: customerName,
            // BluPay validates customer.email as an email (proven live
            // 2026-10-14: an empty string is rejected 402
            // "customer.email must be an email"). PrimeMarket Pay charges
            // routinely carry no customer email — the payment-link flow
            // collects a phone number only — so a missing email falls
            // back to a per-customer system address at our own domain.
            // A customer-supplied email is passed through untouched.
            email: req.customer.email ? req.customer.email : `${accountNumber}@momo.primemarketpay.com`,
          },
          processor,
          currency: 'GHS',
          clientTransactionRef: reference,
          description: req.description,
          // NO payeeName is sent, deliberately. The merchant's trade
          // name used to ride here and override the chain's platform
          // default (owner decision, 2026-10-15) — but BluPay now
          // rejects ANY non-default payee name with 403 "Access
          // denied: Unauthorized Merchant/Service". Proven live
          // 2026-11-09 by direct-to-box A/B tests, same box/IP/key
          // minutes apart: no payeeName → pending (BP0RwZiPipKk4,
          // BP0Rwa7jBGIUa, prompts arrived); payeeName "7up" → 403
          // (twice, incl. after the box IP was whitelisted);
          // payeeName "KDBN" → 403. The live 7up payment link
          // failed the same way. Omitting it lets the chain default
          // ("PRIMEMARKETPAY PAY") apply, which BluPay accepts — so the
          // customer now sees PRIMEMARKETPAY PAY on the prompt instead of
          // the merchant name. req.payeeName is still accepted on
          // the request (no contract change); it is just not
          // forwarded to BluPay.
        },
        ctx,
        { operation: 'blupay.collect', chargeId: req.chargeId, retryable: false },
      );
      if (!res.ok) {
        ctx.log('warn', '[BluPay] collect transport failed', {
          chargeId: req.chargeId,
          code: res.error.code,
          message: res.error.message,
        });
        return res;
      }

      const { httpStatus, body } = res.value;
      if (httpStatus !== 200 || body.status !== 'success') {
        ctx.log('warn', '[BluPay] collect rejected by provider', {
          chargeId: req.chargeId,
          httpStatus,
          providerMessage: body.message ?? null,
          errorCode: toErrorCode(httpStatus, body.message),
        });
        return Err(
          // Customer-facing: never name the upstream provider and
          // never repeat its raw wording (owner order 2026-11-09).
          // The customer sees PrimeMarket Pay and is pointed at support;
          // the provider's own message stays in `raw` for logs and
          // debugging, and the error code still carries the kind.
          this.http.error(toErrorCode(httpStatus, body.message), 'PrimeMarket Pay could not start this payment. Please contact support.', {
            httpStatus,
            raw: body,
          }),
        );
      }

      const data = body.data ?? {};
      const providerRef = data.transactionReference;
      if (typeof providerRef !== 'string' || !providerRef) {
        return Err(this.http.error('PROVIDER_ERROR', 'PrimeMarket Pay could not start this payment. Please contact support.', { raw: body }));
      }
      ctx.log('info', '[BluPay] collect accepted', {
        chargeId: req.chargeId,
        providerRef,
        transactionStatus: data.transactionStatus ?? data.status ?? null,
      });

      // Accepted = the PIN prompt is on the customer's handset (or, for
      // an instantly-resolved collection, already settled). Settlement
      // is confirmed via status re-query, never assumed from here.
      const status = toCanonicalStatus(data);
      return Ok({
        providerRef,
        status: status === 'succeeded' ? 'succeeded' : 'requires_action',
        nextAction: { type: 'await_prompt', expiresAt: new Date(Date.now() + PROMPT_TTL_MS).toISOString() },
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  async queryCollectionStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    return this.queryStatus(providerRef, ctx);
  }

  /* ---------------------------------------------------------------- *
   * Payouts — chain /blupay/cashout (BluPay POST /transactions/cashout)
   *
   * MoMo destinations only in v1: BluPay bank payouts key off BluPay's
   * own bank routing ids (from its payout-enabled bank list), which our
   * payout destinations do not carry. MoMo payouts draw from the
   * merchant's pre-funded BluPay payout wallet; an under-funded wallet
   * answers "Insufficient Balance" → INSUFFICIENT_FUNDS, surfaced as-is.
   * ---------------------------------------------------------------- */

  async initiatePayout(req: PayoutRequest, ctx: ProviderContext): Promise<ProviderResult<PayoutAck>> {
    try {
      if (req.amount.currency !== 'GHS') {
        return Err(this.http.error('VALIDATION_REJECTED', `blupay is GHS-only, got '${req.amount.currency}'`));
      }
      if (req.destination.kind !== 'mobile_money') {
        return Err(
          this.http.error(
            'VALIDATION_REJECTED',
            `blupay v1 pays out to mobile_money only, got '${req.destination.kind}' — BluPay bank payouts need BluPay bank routing ids, which payout destinations do not carry yet`,
          ),
        );
      }

      const accountNumber = msisdn.normalise(req.destination.msisdn);
      const processor = await this.resolveProcessor(accountNumber, req.destination.network, ctx, req.payoutId);
      const reference = mintPrimeMarketPayReference(`${req.payoutId}|${req.idempotencyKey}`);

      const res = await this.chainCall(
        '/blupay/cashout',
        {
          customers: [
            {
              amount: toDecimalString(req.amount),
              mobileNumber: accountNumber,
              name: req.destination.accountName ?? 'Customer',
              // Same BluPay email validation as collections — payouts
              // carry no email in our model, so always the system
              // fallback (see initiateCollection).
              email: `${accountNumber}@momo.primemarketpay.com`,
              processor,
              clientTransactionRef: reference,
              description: req.narration,
            },
          ],
          currency: 'GHS',
        },
        ctx,
        { operation: 'blupay.cashout', chargeId: req.payoutId, retryable: false },
      );
      if (!res.ok) return res;

      const { httpStatus, body } = res.value;
      if (httpStatus !== 200 || body.status !== 'success') {
        return Err(
          this.http.error(toErrorCode(httpStatus, body.message), `BluPay payout rejected: ${body.message ?? `HTTP ${httpStatus}`}`, {
            httpStatus,
            raw: body,
          }),
        );
      }

      // Cashout answers with an ARRAY of per-customer results; v1 sends
      // exactly one customer, so element 0 is the payout.
      const first = Array.isArray(body.data) ? (body.data[0] as Record<string, unknown> | undefined) : undefined;
      const providerRef = first?.transactionRef ?? first?.transactionReference;
      if (typeof providerRef !== 'string' || !providerRef) {
        return Err(this.http.error('PROVIDER_ERROR', 'BluPay accepted the payout but returned no transaction reference to track it by.', { raw: body }));
      }

      return Ok({ providerRef, status: 'processing', raw: body });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  async queryPayoutStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    return this.queryStatus(providerRef, ctx);
  }

  /**
   * Shared by both status queries — chain /blupay/status (BluPay
   * GET /transactions/:reference), queried BY BLUPAY'S REFERENCE, the
   * handle BluPay itself issues and echoes on callbacks.
   */
  private async queryStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const res = await this.chainCall(
        '/blupay/status',
        { transactionReference: providerRef },
        ctx,
        { operation: 'blupay.status', retryable: true },
      );
      if (!res.ok) return res;

      const { httpStatus, body } = res.value;
      if (httpStatus === 200 && body.status === 'success') {
        return Ok({
          status: toCanonicalStatus(body.data),
          // amount deliberately omitted — BluPay reports the NET of
          // its fee (see mapper.ts); the poller would flag every
          // settled charge as an amount mismatch.
          providerRef,
          // providerTransactionId deliberately omitted — the BP
          // reference IS the identity here; the telco's own reference
          // stays preserved in `raw` for support.
          raw: body,
        });
      }

      if (httpStatus === 404) {
        // A reference we were issued that BluPay cannot find is NOT a
        // failed payment — it is an unresolved one (propagation lag
        // and never-persisted rejections both look like this). Report
        // `unknown` and let the poller's escalation path decide.
        ctx.log('warn', '[BluPay] status query: transaction not found for our reference — reporting unknown', { providerRef });
        return Ok({ status: 'unknown', providerRef, raw: body });
      }

      return Err(
        this.http.error(toErrorCode(httpStatus, body.message), `BluPay status query failed: ${body.message ?? `HTTP ${httpStatus}`}`, {
          httpStatus,
          raw: body,
        }),
      );
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Callbacks — signed doorbells (see file header).
   *
   * BluPay's scheme (provider docs, "Webhook Signature
   * Verification"): HMAC-SHA512 over the re-serialised JSON payload,
   * keyed by the webhook secret, sent as `x-webhook-signature:
   * sha512=<hex>` alongside `x-webhook-timestamp` (unix seconds). The
   * payload is re-serialised here exactly as their verification does —
   * parse, then JSON.stringify — because that is the byte string they
   * sign; V8 preserves key order through a parse/stringify round trip,
   * so this reproduces it. The 300s timestamp tolerance is theirs.
   *
   * Even with a valid signature the event asserts NOTHING (status
   * `unknown`, requiresStatusQuery) — the signature proves the knock
   * came from BluPay, and settlement still comes only from the sealed
   * status re-query. Without a configured secret, the adapter accepts
   * a well-formed doorbell (the ingress path token already gated
   * delivery), the platform's posture for unsigned providers.
   * ---------------------------------------------------------------- */

  verifyCallback(raw: RawCallback): VerificationResult {
    const secret = this.creds.webhookSecret;
    if (secret) {
      const ts = raw.headers['x-webhook-timestamp'] ?? raw.headers['X-Webhook-Timestamp'];
      const sig = raw.headers['x-webhook-signature'] ?? raw.headers['X-Webhook-Signature'];
      if (!ts || !sig) {
        return { ok: false, reason: 'BluPay callback is missing its signature headers', alert: true };
      }
      const ageS = Math.floor(Date.now() / 1000) - Number.parseInt(ts, 10);
      if (!Number.isFinite(ageS) || ageS > WEBHOOK_MAX_AGE_S || ageS < -60) {
        return { ok: false, reason: 'BluPay callback timestamp is outside the 300s tolerance', alert: true };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.body);
      } catch {
        return { ok: false, reason: 'BluPay callback body was not valid JSON', alert: true };
      }
      const expected = `sha512=${hmacSha512Hex(secret, JSON.stringify(parsed))}`;
      if (!secureCompare(expected, sig)) {
        return { ok: false, reason: 'BluPay callback signature mismatch', alert: true };
      }
      return { ok: true, method: 'hmac' };
    }

    const doorbell = parseDoorbell(raw.body);
    if (!doorbell.ok) {
      return { ok: false, reason: doorbell.reason, alert: true };
    }
    // method 'none': no secret is configured to verify against. The
    // authentication already happened at ingress (path token); this
    // check established only that the body is an actionable doorbell.
    return { ok: true, method: 'none' };
  }

  parseCallback(raw: RawCallback): ProviderResult<ParsedCallbackEvent> {
    const doorbell = parseDoorbell(raw.body);
    if (!doorbell.ok) {
      return Err(this.http.error('VALIDATION_REJECTED', doorbell.reason));
    }
    return Ok({
      providerRef: doorbell.providerRef,
      // The payload's own status/amount fields are deliberately NOT
      // mapped: BluPay reports net-of-fee amounts, and a callback is a
      // knock, not a statement. `unknown` + requiresStatusQuery makes
      // the worker re-query by our persisted reference and trust only
      // that answer.
      status: 'unknown',
      // Never inferred. Collections and payouts share the BP reference
      // space and the payload carries no kind marker we can trust; the
      // worker resolves events by charge lookup
      // (findChargeByProviderRef), so a collection doorbell resolves
      // and re-queries there, while a payout doorbell finds no charge
      // and lands in reconciliation — payouts are settled by the
      // payout status path, not by callbacks.
      kind: 'unknown',
      requiresStatusQuery: true,
      raw: doorbell.payload,
    });
  }

  /* ---------------------------------------------------------------- *
   * Gateway wallet — the BluPay PAYOUT wallet behind the chain's
   * /blupay/balance. This is the float payouts draw from; collections
   * settle outside it (see file header, rule 4), so it is also the
   * ONLY wallet balance the BluPay API exposes. Returns null on any
   * failure so admin surfaces can degrade to "unavailable" instead of
   * inventing a number.
   * ---------------------------------------------------------------- */

  async getGatewayBalance(): Promise<{
    accountName: string | null;
    accountNumber: string | null;
    accountType: string | null;
    availableBalanceMajor: number;
    currency: string;
  } | null> {
    const res = await this.chainCall('/blupay/balance', {}, silentContext(), {
      operation: 'blupay.balance',
      retryable: true,
      timeoutMs: 10_000,
    });
    if (!res.ok || res.value.httpStatus !== 200 || res.value.body.status !== 'success') return null;
    const bal = Number(res.value.body.data?.balance);
    if (!Number.isFinite(bal)) return null;
    return {
      // BluPay's balance answer carries no account identity — the
      // wallet is simply the merchant's payout float.
      accountName: null,
      accountNumber: null,
      accountType: 'payout wallet',
      availableBalanceMajor: bal,
      currency: 'GHS',
    };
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
   * Health — chain /blupay/balance (BluPay wallet balance). Read-only,
   * no money, and the fastest end-to-end proof that chain + whitelist
   * + key are all alive at once.
   * ---------------------------------------------------------------- */

  async healthCheck(): Promise<HealthStatus> {
    const t0 = Date.now();
    const res = await this.chainCall('/blupay/balance', {}, silentContext(), { operation: 'blupay.balance', timeoutMs: 5_000 });
    const latencyMs = Date.now() - t0;

    if (!res.ok) {
      return { state: 'down', detail: `BluPay chain balance check failed: ${res.error.message}` };
    }
    if (res.value.httpStatus !== 200 || res.value.body.status !== 'success') {
      return {
        state: 'down',
        detail: `BluPay answered the balance check with HTTP ${res.value.httpStatus}: ${res.value.body.message ?? ''} — if this is the "Access denied" message, Proxy 2's egress has lost its BluPay whitelist entry.`,
      };
    }
    if (latencyMs > 5_000) {
      return { state: 'degraded', latencyMs, detail: 'chain balance check slow' };
    }
    return { state: 'healthy', latencyMs };
  }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/** Field spellings a BluPay callback may carry its reference under. */
const CALLBACK_REF_FIELDS = ['transactionReference', 'transactionRef'] as const;

type DoorbellParse =
  | { ok: true; providerRef: string; payload: Record<string, unknown> }
  | { ok: false; reason: string };

/**
 * Read a callback body as a doorbell: valid JSON whose payload — nested
 * under `data`, the shape BluPay's webhook sample uses, or at the top
 * level — carries BluPay's transaction reference. Our PRIMEMARKETPAY reference
 * (echoed as clientTransactionRef) is deliberately NOT accepted here:
 * the worker resolves events by the persisted providerRef, which for
 * this provider is the BP reference.
 */
function parseDoorbell(body: string): DoorbellParse {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'BluPay callback body was not valid JSON' };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'BluPay callback body was not a JSON object' };
  }
  const record = payload as Record<string, unknown>;
  const scopes: Record<string, unknown>[] = [record];
  const data = record.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    scopes.unshift(data as Record<string, unknown>);
  }
  for (const scope of scopes) {
    for (const field of CALLBACK_REF_FIELDS) {
      const value = scope[field];
      if (typeof value === 'string' && value) {
        return { ok: true, providerRef: value, payload: record };
      }
    }
  }
  return { ok: false, reason: 'BluPay callback carried no transaction reference' };
}

function asProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  return new ProviderError({
    code: 'PROVIDER_ERROR',
    message: `Unhandled BluPay adapter error: ${String(err)}`,
    providerKey: KEY,
    adapterVersion: VERSION,
    cause: err,
  });
}

function silentContext(): ProviderContext {
  return { recordAttempt: () => {}, log: () => {}, correlationId: 'healthcheck' };
}

export const blupayV1Factory = (cfg: ProviderConfigRow) => new BluPayProviderV1(cfg);

export {
  toProcessor,
  isProcessor,
  mintPrimeMarketPayReference,
  toCanonicalStatus,
  toErrorCode,
  type BluPayEnvelope,
} from './mapper.js';

export {
  BluPayPortalFunding,
  processorForMsisdn,
  type PortalFundingConfig,
  type FundingResult,
} from './funding.js';

export {
  BluPayPortalValidation,
  telcoForNetwork,
  toLocalMsisdn,
  type PortalValidationConfig,
  type AccountHolderResult,
  type MomoNetwork,
} from './validation.js';

export {
  BluPayChainValidation,
  type BluPayChainValidationConfig,
} from './chain-validation.js';

export {
  ACCOUNT1_WORKER,
  ACCOUNT2_WORKER,
  isCloudflareBlock,
  resolveFallbackChainUrl,
} from './chain-failover.js';

export {
  BluPayChainCashout,
  type BluPayChainCashoutConfig,
  type CashoutResult,
} from './chain-cashout.js';
