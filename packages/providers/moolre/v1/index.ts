/**
 * Moolre adapter, v1.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * VERIFIED — 2026-08-18, against the official Moolre API Postman collection
 * (docs.moolre.com endpoint catalogue). Endpoints, header names, request
 * field names, and status semantics below are taken from that collection's
 * real example request/response bodies — this is NOT a guess dressed up as
 * one, the way the first version of this file was.
 *
 * What this file does NOT fully carry yet: a live-confirmed success case.
 * Two things specifically remain open — see the comments at the call sites:
 *
 *   1. CONFIRMED 2026-08-21, directly from Moolre's own live interactive
 *      docs (docs.moolre.com/api/payments/initiate — the actual rendered
 *      page, not a search result or a third-party writeup): the OTP flow
 *      on this endpoint is THREE calls, not two. Their own documented
 *      "Payment Lifecycle" is:
 *        (1) initial call, no otpcode — triggers the OTP if required
 *        (2) VERIFY call — same params + otpcode — verifies the code only
 *        (3) TRIGGER call — same params again, WITHOUT otpcode — this is
 *            what actually sends the MoMo PIN prompt to the customer
 *      A version of this adapter tried on 2026-08-21 stopped after step
 *      (2) — treating the verify call's success (code TR099) as if it
 *      meant the push was in flight. It doesn't. That's why live testing
 *      showed a clean "success" response with no push ever arriving: step
 *      (3) was never being called. validateOtp() below now makes both
 *      calls. Confirm this actually delivers a push on the next live test
 *      before trusting it fully — this is built from the real documented
 *      lifecycle, but has not yet been proven end-to-end against a live
 *      response for THIS specific sequence.
 *   2. Whether the GUID `data` string returned by a successful collection
 *      create call is valid as the `id` for a later `idtype: 2` status
 *      query. The collection documents `idtype: 2 = Moolre Generated ID`
 *      but its own example responses use two different ID shapes in two
 *      different places (a GUID at creation, a short numeric
 *      `transactionid` in the status response) without saying which one
 *      `idtype: 2` actually expects. This adapter assumes the GUID works;
 *      confirm with one real sandbox call.
 *   3. CONFIRMED, not a guess: this account's `data` field on a collection
 *      create call sometimes comes back as the literal string `"all"`
 *      instead of a GUID — not a rare edge case, roughly a third of all
 *      collection attempts on this account since the very first one ever
 *      made (2026-08-18), mixed in with genuinely valid GUIDs on other
 *      attempts using identical request code. That inconsistency rules out
 *      anything in this adapter as the cause — the same code path can't
 *      produce a valid GUID on one call and "all" on the next by itself.
 *      Ask Moolre support directly what `data: "all"` means before
 *      building anything else on top of it.
 *
 * Run one real collection and one real payout against sandbox, record the
 * actual responses the way NALOPAY_API.md does, and delete this header's
 * caveats one by one as each is confirmed. Until then this adapter is
 * "built correctly from Moolre's own docs," not "proven against Moolre."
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
import { HttpClient, msisdn, secureCompare, ipAllowed, hmacSha256Hex } from '@primemarketpay/providers-shared';
import {
  toCanonicalStatus,
  toErrorCode,
  envelopeAccepted,
  toMoolreCollectionChannel,
  toMoolreTransferChannel,
  MOOLRE_BANK_TRANSFER_CHANNEL,
} from './mapper.js';

const KEY = 'moolre';
const VERSION = 'v1';

/** How long a USSD collection prompt stays actionable on the handset before we give up on it client-side. */
const PROMPT_TTL_MS = 5 * 60_000;

export interface MoolreCredentials {
  /** Moolre username. Header `X-API-USER` on every call. CONFIRMED. */
  apiUser: string;
  /**
   * Public API key. Header `X-API-PUBKEY`, used ONLY for the collection
   * (`/open/transact/payment`) call. CONFIRMED — collections and payouts
   * authenticate with genuinely different key/header pairs, not one shared
   * scheme; see `apiKey` below for the payout side.
   */
  apiPubKey: string;
  /**
   * Private API key. Header `X-API-KEY`, REQUIRED for payouts
   * (`/open/transact/transfer`) — the collection example explicitly notes
   * "Your API Key (Private Key only)" for that endpoint. Also accepted
   * (alongside the public key) for status/validate calls, per those
   * endpoints' notes: "accepts both Public Key and Private Key". This was
   * previously modelled as an optional signing secret; it is not optional
   * — without it, payouts (and therefore the whole automated-withdrawal
   * feature) cannot be sent at all.
   */
  apiKey: string;
  /** Your Moolre wallet/account number. Sent as `accountnumber` on every request — this is YOUR account, never the customer's. */
  accountNumber: string;
  /** Our own secret, appended to the callback path registered ON YOUR MOOLRE ACCOUNT. See the note on the callback URL below — this is NOT sent per-request. */
  callbackToken: string;
  /**
   * The "Secret Key" shown on Moolre's dashboard Callbacks page, right next
   * to the Callback URL field — separate from `apiKey` (the private API
   * key used to authenticate our OUTGOING calls to Moolre). This one is for
   * verifying Moolre's INCOMING callbacks are genuinely signed by them.
   *
   * NOT CONFIRMED: the Postman collection documents no signature scheme at
   * all for the webhook payload, so exactly how this secret is used —
   * which header carries the signature, what's hashed, which algorithm —
   * is not established from any source this adapter has seen. See
   * verifyCallback() below for how this is used defensively rather than
   * assumed.
   */
  webhookSecret?: string;
  /** Optional comma-separated allowlist for callback source IPs. */
  allowedIps?: string;
}

interface MoolreEnvelope<T> {
  status: number | string;
  code: string;
  message: string | string[] | null;
  data: T;
  go?: unknown;
}

interface StatusData {
  txstatus: number | string;
  txtype?: number;
  accountnumber?: string;
  payer?: string;
  payee?: string;
  amount?: string | number;
  value?: string | number;
  transactionid?: string;
  externalref?: string;
  thirdpartyref?: string;
  ts?: string;
}

interface TransferData {
  txstatus?: number | string;
  receiver?: string;
  transactionid?: string;
  externalref?: string;
  thirdpartyref?: string;
  receivername?: string;
  amount?: string | number;
  amountfee?: string | number;
  networkfee?: string | number;
  fee?: string | number;
}

/**
 * The collection context needed to re-submit the original payment request
 * with an OTP code appended. Populated by the caller (server.ts passes it
 * through validateOtp's `ctx.meta` field — see the call site comment there).
 *
 * All fields mirror the original POST /open/transact/payment body exactly,
 * so validateOtp can reproduce it verbatim with `otpcode` added.
 */
/**
 * The collection context needed to re-submit the original payment request
 * — first WITH otpcode to verify, then again WITHOUT it to trigger the
 * actual push. CONFIRMED necessary for both calls per Moolre's own
 * documented lifecycle (docs.moolre.com/api/payments/initiate): both the
 * verify and trigger calls repeat the SAME original parameters.
 */
export interface MoolreOtpContext {
  /** Original `externalref` — MUST be the same value across all three calls; Moolre links them by it. */
  externalref: string;
  /** Local 0-prefixed phone, e.g. "0241234567". */
  payer: string;
  /** Decimal string, e.g. "1.00". */
  amount: string;
  /** Currency code, e.g. "GHS". */
  currency: string;
  /** Collection channel code ("13" = MTN, "6" = Telecel, "7" = AirtelTigo). */
  channel: string;
}

export class MoolreProviderV1 implements PaymentProvider {
  readonly key = KEY;
  readonly version = VERSION;
  readonly mode: 'test' | 'live';
  readonly capabilities: ProviderCapabilities;

  private readonly http: HttpClient;
  private readonly baseUrl: string;
  private readonly creds: MoolreCredentials;
  private readonly allowedIps: readonly string[];

  constructor(cfg: ProviderConfigRow) {
    this.mode = cfg.mode;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, ''); // CONFIRMED default: https://api.moolre.com
    this.creds = cfg.credentials as unknown as MoolreCredentials;
    this.allowedIps = (this.creds.allowedIps ?? '').split(',').map((s) => s.trim()).filter(Boolean);

    this.http = new HttpClient({ providerKey: KEY, adapterVersion: VERSION, defaultTimeoutMs: 20_000 });

    this.capabilities = {
      collections: true,
      payouts: true,
      nativeRefunds: false,
      hostedCheckout: false,
      statusQuery: true,
      cards: false,
      bankTransfer: true, // CONFIRMED: transfer channel 2 = Instant Bank Transfer, wired below
      directMomoPrompt: true,
      networks: ['MTN', 'TELECEL', 'AIRTELTIGO'],
      currencies: ['GHS'], // collection/transfer examples are GHS; the collection also mentions NGN on a couple of OTHER endpoints (Payment Links, Payment ID) not used by this adapter — left out until those are wired up
      minAmount: 100n, // GHS 1.00 matches every example amount in the collection; not a documented floor, just what's consistently demonstrated
      maxAmount: null,
      ...cfg.capabilitiesOverride,
    };
  }

  /** CONFIRMED: collections authenticate with the PUBLIC key. */
  private collectionHeaders(): Record<string, string> {
    return { 'X-API-USER': this.creds.apiUser, 'X-API-PUBKEY': this.creds.apiPubKey };
  }

  /** CONFIRMED: payouts/transfers require the PRIVATE key — the public key will not work here. */
  private transferHeaders(): Record<string, string> {
    return { 'X-API-USER': this.creds.apiUser, 'X-API-KEY': this.creds.apiKey };
  }

  /** CONFIRMED: status/validate accept either key; the private key is used since it is guaranteed present whenever payouts are configured. */
  private readHeaders(): Record<string, string> {
    return { 'X-API-USER': this.creds.apiUser, 'X-API-KEY': this.creds.apiKey || this.creds.apiPubKey };
  }

  supportsNetwork(n: Network): boolean {
    return this.capabilities.networks.includes(n);
  }

  supportsMethod(m: PaymentMethod): boolean {
    return m === 'mobile_money' && this.capabilities.collections;
  }

  /* ---------------------------------------------------------------- *
   * Collections — POST /open/transact/payment (CONFIRMED endpoint)
   * ---------------------------------------------------------------- */

  async initiateCollection(req: CollectionRequest, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>> {
    try {
      if (req.method !== 'mobile_money') {
        return Err(this.http.error('VALIDATION_REJECTED', `Moolre adapter handles mobile_money only, got '${req.method}'`));
      }
      if (!req.customer.msisdn) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires customer.msisdn'));
      }
      if (!req.network) {
        return Err(this.http.error('VALIDATION_REJECTED', 'mobile_money collection requires a network'));
      }

      const canonical = msisdn.normalise(req.customer.msisdn);
      if (msisdn.networkLooksMismatched(canonical, req.network)) {
        ctx.log('warn', '[Moolre] declared network disagrees with prefix — proceeding anyway', {
          declared: req.network,
          chargeId: req.chargeId,
        });
      }

      // CONFIRMED: `payer` uses the LOCAL 0-prefixed format ("0241234567"),
      // per the collection's example body — not the international format
      // some other adapters expect.
      const payer = msisdn.render(canonical, 'LOCAL');
      const channel = toMoolreCollectionChannel(req.network);
      const amountStr = toDecimalString(req.amount);

      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/open/transact/payment`,
          headers: this.collectionHeaders(),
          json: {
            type: 1, // CONFIRMED: "Must be 1"
            channel, // CONFIRMED collection-specific codes (13/6/7)
            currency: req.amount.currency,
            payer,
            amount: amountStr, // CONFIRMED: decimal string like "1.00"
            externalref: req.chargeId, // CONFIRMED field name; CONFIRMED it must be unique (duplicate → HTTP 400, code TP13)
            accountnumber: this.creds.accountNumber, // CONFIRMED: this is OUR account, never the customer's — the request has no field for a customer account at all
          },
          operation: 'moolre.payment',
          chargeId: req.chargeId,
          retryable: false, // never retry a debit-initiating call blind
        },
        ctx,
      );

      const body = res.json as MoolreEnvelope<string> | null;
      const httpOk = res.status >= 200 && res.status < 300;
      const accepted = httpOk && body != null && envelopeAccepted(body.status);

      if (!accepted) {
        const msg = messageOf(body) ?? describeBodylessFailure(res.status, res.text);
        return Err(
          this.http.error(toErrorCode(res.status, msg), `Moolre collection rejected: ${msg}`, {
            httpStatus: res.status,
            providerCode: body?.code,
            raw: res.text?.slice(0, 500),
          }),
        );
      }

      // CONFIRMED: on success (code TR099 in the collection's own example),
      // `data` is a bare GUID string, not an object.
      const providerRef = typeof body!.data === 'string' ? body!.data : undefined;
      if (!providerRef) {
        return Err(this.http.error('PROVIDER_ERROR', 'Moolre accepted the request but returned no transaction reference in `data`', { httpStatus: res.status, providerCode: body?.code }));
      }

      // CONFIRMED 2026-08-21, from Moolre's own live docs page
      // (docs.moolre.com/api/payments/initiate): code TP14 means an OTP
      // was just sent to the customer. Completing it needs TWO more calls to this
      // same endpoint (see validateOtp() below) — a verify call WITH
      // otpcode, then a trigger call WITHOUT it. The original request's
      // parameters are needed for both, so they're packed into the hint.
      if (body!.code === 'TP14') {
        ctx.log('warn', '[Moolre] collection requires OTP — customer will see OTP input; validateOtp() will verify then trigger per Moolre\'s documented 3-call lifecycle', {
          chargeId: req.chargeId,
        });

        const otpCtx: MoolreOtpContext = {
          externalref: req.chargeId,
          payer,
          amount: amountStr,
          currency: req.amount.currency,
          channel,
        };

        return Ok({
          providerRef,
          status: 'requires_action',
          nextAction: {
            type: 'submit_otp',
            hint: JSON.stringify(otpCtx),
          },
          raw: body,
        });
      }

      return Ok({
        providerRef,
        status: 'requires_action',
        nextAction: { type: 'await_prompt', expiresAt: new Date(Date.now() + PROMPT_TTL_MS).toISOString() },
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * OTP handling — verify, THEN trigger. Two separate calls.
   *
   * CONFIRMED 2026-08-21 from Moolre's own live interactive docs page
   * (docs.moolre.com/api/payments/initiate — the actual rendered "Payment
   * Lifecycle" walkthrough, not a search result or third-party summary).
   * Their documented steps, verbatim in structure:
   *
   *   1. Initial request (no otpcode) — sends the OTP if required.
   *   2. Customer supplies the code via your UI.
   *   3. VERIFY call — same params as step 1, PLUS otpcode. Verifies the
   *      code only. Response: success or failure of VERIFICATION.
   *   4. TRIGGER call — same params AGAIN, this time WITHOUT otpcode.
   *      THIS is what actually sends the MoMo PIN prompt to the customer.
   *   5. Customer approves on their phone. Settlement follows.
   *
   * A version of this method tried earlier stopped after step 3 — treating
   * verification success (code TR099) as if it meant the push was already
   * in flight. Per Moolre's own documented lifecycle, it doesn't: steps 3
   * and 4 are separate, and skipping 4 means no push is ever sent even
   * though step 3 legitimately succeeded. That is the most likely
   * explanation for why an earlier live test showed a clean "accepted"
   * response with nothing arriving on the phone.
   *
   * NOT YET independently reproduced end-to-end by this adapter — built
   * faithfully from Moolre's own documented steps, but confirm on the next
   * real OTP-gated transaction that a push actually arrives after this.
   * ---------------------------------------------------------------- */

  async validateOtp(
    providerRef: string,
    otp: string,
    ctx: ProviderContext,
  ): Promise<ProviderResult<CollectionAck>> {
    try {
      const meta = (ctx as any).meta as MoolreOtpContext | undefined;
      if (!meta?.externalref || !meta.payer || !meta.amount || !meta.currency || !meta.channel) {
        return Err(
          this.http.error(
            'VALIDATION_REJECTED',
            '[Moolre] validateOtp called without the required OTP context (externalref, payer, amount, currency, channel). ' +
            'server.ts must populate ctx.meta from the stored next_action.hint before calling this method.',
          ),
        );
      }

      const baseJson = {
        type: 1,
        channel: meta.channel,
        currency: meta.currency,
        payer: meta.payer,
        amount: meta.amount,
        externalref: meta.externalref,
        accountnumber: this.creds.accountNumber,
      };

      // ── Step 3: VERIFY — same params + otpcode ──────────────────────
      ctx.log('info', '[Moolre] OTP step 1/2: verifying code', { externalref: meta.externalref, providerRef });

      const verifyRes = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/open/transact/payment`,
          headers: this.collectionHeaders(),
          json: { ...baseJson, otpcode: otp },
          operation: 'moolre.otpVerify',
          retryable: false, // never retry an OTP submit — wrong OTP could lock the customer's account
        },
        ctx,
      );

      const verifyBody = verifyRes.json as MoolreEnvelope<string> | null;
      const verifyOk = verifyRes.status >= 200 && verifyRes.status < 300
        && verifyBody != null && envelopeAccepted(verifyBody.status);

      if (!verifyOk) {
        const msg = messageOf(verifyBody) ?? describeBodylessFailure(verifyRes.status, verifyRes.text);
        ctx.log('warn', '[Moolre] OTP verification rejected', {
          providerRef, httpStatus: verifyRes.status, code: verifyBody?.code, msg,
        });
        return Err(
          this.http.error(toErrorCode(verifyRes.status, msg), `Moolre OTP verification rejected: ${msg}`, {
            httpStatus: verifyRes.status,
            providerCode: verifyBody?.code,
            raw: verifyRes.text?.slice(0, 500),
          }),
        );
      }

      // Code rejected specifically (docs list 400_INVALID_OTP as its own
      // response) — surface as a clean "try a different code" error, not
      // a generic failure.
      if (verifyBody!.code === 'TP14' || String(verifyBody!.code).toUpperCase().includes('INVALID')) {
        ctx.log('warn', '[Moolre] OTP not accepted at verify step', { providerRef, code: verifyBody?.code });
        return Err(this.http.error('VALIDATION_REJECTED', 'That code was not accepted. Check it and try again.', { providerCode: verifyBody?.code }));
      }

      ctx.log('info', '[Moolre] OTP step 1/2 done — verified', { providerRef, code: verifyBody?.code });

      // ── Step 4: TRIGGER — same params again, WITHOUT otpcode ────────
      ctx.log('info', '[Moolre] OTP step 2/2: triggering payment prompt', { externalref: meta.externalref, providerRef });

      const triggerRes = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/open/transact/payment`,
          headers: this.collectionHeaders(),
          json: baseJson, // no otpcode this time — CONFIRMED per docs
          operation: 'moolre.otpTrigger',
          retryable: false,
        },
        ctx,
      );

      const triggerBody = triggerRes.json as MoolreEnvelope<string> | null;
      const triggerOk = triggerRes.status >= 200 && triggerRes.status < 300
        && triggerBody != null && envelopeAccepted(triggerBody.status);

      if (!triggerOk) {
        const msg = messageOf(triggerBody) ?? describeBodylessFailure(triggerRes.status, triggerRes.text);
        ctx.log('error', '[Moolre] OTP verified but the trigger call failed — customer will NOT get a push', {
          providerRef, httpStatus: triggerRes.status, code: triggerBody?.code, msg,
        });
        return Err(
          this.http.error(toErrorCode(triggerRes.status, msg), `Moolre payment trigger failed after OTP verification: ${msg}`, {
            httpStatus: triggerRes.status,
            providerCode: triggerBody?.code,
            raw: triggerRes.text?.slice(0, 500),
          }),
        );
      }

      // If Moolre asks for TP14 again here, something is inconsistent with
      // their own documented lifecycle (verification just succeeded) —
      // surface it distinctly rather than silently looping.
      if (triggerBody!.code === 'TP14') {
        ctx.log('error', '[Moolre] trigger call unexpectedly returned TP14 again after successful verification', { providerRef });
        return Err(this.http.error('PROVIDER_ERROR', 'Moolre asked for OTP verification again immediately after accepting one. Try the whole payment again.', { providerCode: 'TP14' }));
      }

      const newProviderRef = typeof triggerBody!.data === 'string' ? triggerBody!.data : providerRef;

      ctx.log('info', '[Moolre] OTP step 2/2 done — payment prompt triggered, should now be on the customer\'s phone', {
        providerRef: newProviderRef, code: triggerBody?.code,
      });

      return Ok({
        providerRef: newProviderRef,
        status: 'requires_action',
        nextAction: {
          type: 'await_prompt',
          expiresAt: new Date(Date.now() + PROMPT_TTL_MS).toISOString(),
        },
        raw: triggerBody,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  async queryCollectionStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    return this.queryStatus(providerRef, ctx);
  }

  /* ---------------------------------------------------------------- *
   * Payouts — POST /open/transact/transfer (CONFIRMED endpoint).
   * The reason Moolre was added: this is what makes automated withdrawal
   * possible (see packages/worker/src/payout-dispatcher.ts).
   * ---------------------------------------------------------------- */

  async initiatePayout(req: PayoutRequest, ctx: ProviderContext): Promise<ProviderResult<PayoutAck>> {
    try {
      let channel: string;
      let receiver: string;
      let sublistid: string | undefined;

      if (req.destination.kind === 'mobile_money') {
        channel = toMoolreTransferChannel(req.destination.network); // CONFIRMED transfer-specific codes (1/6/7) — different from collection's
        receiver = msisdn.render(msisdn.normalise(req.destination.msisdn), 'LOCAL'); // CONFIRMED: local 0-prefixed, e.g. transfer example "0241234567"
      } else if (req.destination.kind === 'bank') {
        // CONFIRMED: channel 2 = Instant Bank Transfer, requires `sublistid`
        // = the bank's code from GET /open/transact/data?country=gha&data=banks.
        // The caller (PayoutRepo / SettlementDestination) is expected to
        // have already resolved and stored that code as `bankCode` — this
        // adapter does not look banks up itself.
        if (!req.destination.bankCode) {
          return Err(this.http.error('VALIDATION_REJECTED', 'Moolre bank payout requires a bank code (sublistid) — resolve it via GET /open/transact/data?data=banks first'));
        }
        channel = MOOLRE_BANK_TRANSFER_CHANNEL;
        receiver = req.destination.accountNumber;
        sublistid = req.destination.bankCode;
      } else {
        return Err(this.http.error('VALIDATION_REJECTED', `Moolre adapter does not support payout destination kind '${(req.destination as { kind: string }).kind}'`));
      }

      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/open/transact/transfer`,
          headers: this.transferHeaders(), // CONFIRMED: private key, not public
          json: {
            type: 1, // CONFIRMED
            channel,
            currency: req.amount.currency,
            amount: toDecimalString(req.amount),
            receiver, // CONFIRMED field name — not "accountnumber", which is always OUR account below
            ...(sublistid ? { sublistid } : {}),
            externalref: req.payoutId, // CONFIRMED field name
            accountnumber: this.creds.accountNumber,
          },
          operation: 'moolre.transfer',
          chargeId: req.payoutId,
          retryable: false, // never retry a payout blind — see payout-dispatcher.ts
        },
        ctx,
      );

      const body = res.json as MoolreEnvelope<TransferData> | null;
      const httpOk = res.status >= 200 && res.status < 300;
      const accepted = httpOk && body != null && envelopeAccepted(body.status);

      if (!accepted) {
        const msg = messageOf(body) ?? describeBodylessFailure(res.status, res.text);
        return Err(
          this.http.error(toErrorCode(res.status, msg), `Moolre payout rejected: ${msg}`, {
            httpStatus: res.status,
            providerCode: body?.code,
            raw: res.text?.slice(0, 500),
          }),
        );
      }

      // CONFIRMED: successful transfer's `data` is an OBJECT (unlike the
      // collection's bare-string `data`), with `transactionid` as the
      // numeric handle to use for a later status query.
      const providerRef = body!.data?.transactionid;
      if (!providerRef) {
        return Err(this.http.error('PROVIDER_ERROR', 'Moolre accepted the payout but returned no transactionid in `data`', { httpStatus: res.status, providerCode: body?.code }));
      }

      return Ok({
        providerRef,
        status: toCanonicalStatus(body!.data?.txstatus) === 'succeeded' ? 'succeeded' : 'processing',
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  async queryPayoutStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    return this.queryStatus(providerRef, ctx);
  }

  /**
   * Shared by both status queries. CONFIRMED single endpoint for both
   * products: `POST /open/transact/status`.
   *
   * CONFIRMED body shape: `{ type: 1, idtype, id, accountnumber }` where
   * `idtype: 1 = your externalref, 2 = Moolre-generated id`. Since the
   * PaymentProvider contract only hands this method a `providerRef` (not
   * the original chargeId/payoutId), `idtype: 2` is used with the
   * providerRef captured at creation — see this file's header, item 2, for
   * the one thing about that pairing that isn't yet proven by a live call.
   */
  /**
   * CONFIRMED from Moolre's own live docs (docs.moolre.com/api/payments/status):
   * `idtype: 1 = your externalref` is the primary, always-reliable way to
   * check status — it queries by the reference WE chose, which is always
   * exactly what we sent them, never subject to any inconsistency on
   * Moolre's side. `idtype: 2` (their returned reference) is used only as
   * a fallback when no externalref is available in context, since this
   * account has been observed returning inconsistent/malformed references
   * (the literal string "all" instead of a GUID, on some but not all
   * collection attempts) — querying by OUR OWN reference sidesteps that
   * entirely.
   */
  private async queryStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const externalref = (ctx as any).meta?.externalref as string | undefined;
      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/open/transact/status`,
          headers: this.readHeaders(),
          json: externalref
            ? { type: 1, idtype: 1, id: externalref, accountnumber: this.creds.accountNumber }
            : { type: 1, idtype: 2, id: providerRef, accountnumber: this.creds.accountNumber },
          operation: 'moolre.status',
          retryable: true, // read-only
          maxRetries: 2,
        },
        ctx,
      );

      const body = res.json as MoolreEnvelope<StatusData> | null;
      const httpOk = res.status >= 200 && res.status < 300;
      if (!httpOk || body == null || !envelopeAccepted(body.status)) {
        const msg = messageOf(body) ?? describeBodylessFailure(res.status, res.text);
        return Err(this.http.error(toErrorCode(res.status, msg), `Moolre status query failed: ${msg}`, { httpStatus: res.status, providerCode: body?.code }));
      }

      const rawAmount = body.data?.amount ?? body.data?.value;
      return Ok({
        status: toCanonicalStatus(body.data?.txstatus),
        amount: rawAmount === undefined ? undefined : safeAmount(String(rawAmount)),
        providerRef,
        raw: body,
      });
    } catch (err) {
      return Err(asProviderError(err));
    }
  }

  /* ---------------------------------------------------------------- *
   * Callbacks
   * ---------------------------------------------------------------- */

  /**
   * IMPORTANT — differs from every other adapter in this repo: the
   * collection's `POST /open/account/create` (and presumably `/update`)
   * shows a `callback` field set ONCE, on the ACCOUNT, not passed per
   * transaction. There is no `callback_url` field on either the payment or
   * transfer request bodies. That means the callback URL — including our
   * secret path token — must be REGISTERED with Moolre once, via their
   * account-update API or dashboard, not sent by this adapter on every
   * call. Point it at:
   *
   *   {PUBLIC_CALLBACK_BASE_URL}/moolre/{MOOLRE_CALLBACK_TOKEN}
   *
   * (the ingress prints this exact URL on startup once MOOLRE_* env vars
   * are set — see SETUP.md). This adapter cannot self-register it; nothing
   * in packages/worker or packages/api calls /open/account/update on boot,
   * by design, since re-registering a webhook URL is an infrequent,
   * deliberate action rather than something to redo on every deploy.
   *
   * PRIMARY check, CONFIRMED to work: the secret path token above. We
   * control that end-to-end — it's in the URL we ourselves registered — so
   * it's treated as authoritative and REQUIRED regardless of anything else
   * below.
   *
   * SECONDARY check, NOT CONFIRMED: Moolre's dashboard shows a "Secret Key"
   * directly next to the Callback URL field on their Callbacks page — a
   * strong signal they DO sign callbacks (the same pattern Flutterwave and
   * Paystack use), but the Postman collection this adapter was built from
   * documents no signature scheme at all, so which header carries it and
   * what's actually hashed is unknown. This checks a handful of the most
   * common header/scheme conventions defensively: if one of them matches,
   * good, extra confidence; if a candidate header is present but doesn't
   * match ANY tried scheme, that's logged as a warning rather than a hard
   * rejection, specifically because a wrong guess about an unconfirmed
   * scheme must never be able to make this reject Moolre's real callbacks.
   * If NO recognisable signature header is present at all, this silently
   * proceeds on the path-token check alone — sending no signature is
   * exactly what "no scheme confirmed yet" looks like, not evidence of
   * anything wrong.
   *
   * None of this weakens the actual money-safety guarantee either way:
   * parseCallback() always sets requiresStatusQuery: true, so a callback —
   * signed, unsigned, or forged past this check entirely — never directly
   * credits anything by itself. It only ever prompts a fresh
   * queryCollectionStatus()/queryPayoutStatus() call, whose answer is what
   * actually gets trusted. This check exists to reduce noise and enable
   * alerting on likely-spoofed traffic, not as the last line of defence.
   */
  verifyCallback(raw: RawCallback): VerificationResult {
    const supplied = raw.pathParams?.token ?? '';
    if (!supplied || !secureCompare(supplied, this.creds.callbackToken)) {
      return { ok: false, reason: 'bad callback token', alert: true };
    }
    if (raw.sourceIp && !ipAllowed(raw.sourceIp, this.allowedIps)) {
      return { ok: false, reason: `source IP not allowlisted: ${raw.sourceIp}`, alert: true };
    }

    if (this.creds.webhookSecret) {
      const sigCheck = this.tryVerifySignature(raw);
      if (sigCheck === 'matched') {
        return { ok: true, method: 'hmac' };
      }
      if (sigCheck === 'present_but_unmatched') {
        // Do NOT reject on this alone — see the long comment above for why
        // an unconfirmed scheme guessing wrong must never block a real
        // callback. Surfaced as a signal to go confirm the real scheme with
        // Moolre, not as a security decision.
        // eslint-disable-next-line no-console
        console.warn('[Moolre] callback carried a signature-looking header that did not match any tried scheme — path token still passed, so this callback is still accepted. Confirm the real signature scheme with Moolre and update tryVerifySignature().');
      }
      // 'absent' — no candidate header found at all. Expected until the
      // scheme is confirmed; not logged, to avoid noise on every callback.
    }

    return { ok: true, method: 'shared_secret' };
  }

  /**
   * Tries a small set of common conventions against `webhookSecret`. NONE
   * of these are confirmed for Moolre specifically — they're the shapes
   * Flutterwave/Paystack/most providers use, tried defensively. Delete the
   * ones that don't apply and keep the one that does, the moment Moolre's
   * actual scheme is confirmed (ask their support, or check a captured
   * real callback for whichever header shows up).
   */
  private tryVerifySignature(raw: RawCallback): 'matched' | 'present_but_unmatched' | 'absent' {
    const secret = this.creds.webhookSecret!;
    const headers = raw.headers ?? {};
    const candidates = [
      headers['x-moolre-signature'],
      headers['moolre-signature'],
      headers['x-signature'],
      headers['x-webhook-signature'],
    ].filter((v): v is string => Boolean(v));

    if (candidates.length === 0) return 'absent';

    const expected = hmacSha256Hex(secret, raw.body);
    for (const candidate of candidates) {
      if (secureCompare(candidate.trim().toLowerCase(), expected.toLowerCase())) {
        return 'matched';
      }
    }
    return 'present_but_unmatched';
  }

  /**
   * CONFIRMED shape from the collection's "Payment Webhook" definition:
   * `{ status: 1, code: "P01", message: "Transaction Successful", data: {...} }`.
   * `data` is documented only as "the transaction details" with no example
   * body — assumed to match the status-query `data` shape (`txstatus`,
   * `externalref`, `transactionid`, `amount`, ...) since that is the only
   * transaction-details shape the collection ever shows. No signature or
   * HMAC field is documented anywhere on this payload, consistent with the
   * shared-secret path-token approach above.
   */
  parseCallback(raw: RawCallback): ProviderResult<ParsedCallbackEvent> {
    let payload: MoolreEnvelope<StatusData>;
    try {
      payload = JSON.parse(raw.body) as MoolreEnvelope<StatusData>;
    } catch {
      return Err(this.http.error('VALIDATION_REJECTED', 'Moolre callback body was not valid JSON'));
    }

    const data = payload.data ?? ({} as StatusData);
    const providerRef = data.transactionid;
    if (!providerRef) {
      return Err(this.http.error('VALIDATION_REJECTED', 'Moolre callback carried no transactionid in data — cannot be matched to any attempt'));
    }

    const externalRef = data.externalref;
    const looksLikePayout = Boolean(externalRef && externalRef.startsWith('po_'));
    const rawAmount = data.amount ?? data.value;

    return Ok({
      providerRef,
      status: toCanonicalStatus(data.txstatus),
      amount: rawAmount === undefined ? undefined : safeAmount(String(rawAmount)),
      metadata: externalRef ? { externalref: externalRef } : undefined,
      kind: looksLikePayout ? 'payout' : 'collection',
      // Unsigned body — the worker re-queries /open/transact/status before
      // anything touches the ledger. Same doorbell-not-statement posture as
      // every other adapter here whose callback isn't provably signed.
      requiresStatusQuery: true,
      raw: payload,
    });
  }

  /* ---------------------------------------------------------------- *
   * Health
   * ---------------------------------------------------------------- */

  /**
   * CONFIRMED endpoint and response shape: `POST /open/account/status`
   * returns wallet balance/name on success, or `{status:0, code:"AIN04"}`
   * with HTTP 401 if API access isn't activated for the account — both
   * documented in the collection with real example bodies, which makes
   * this a considerably better health probe than the original version's
   * guess-a-nonexistent-reference trick.
   */
  async healthCheck(): Promise<HealthStatus> {
    const t0 = Date.now();
    try {
      const res = await this.http.send(
        {
          method: 'POST',
          url: `${this.baseUrl}/open/account/status`,
          headers: this.readHeaders(),
          json: { type: 1, accountnumber: this.creds.accountNumber },
          operation: 'moolre.health',
          retryable: false,
          timeoutMs: 5_000,
        },
        silentContext(),
      );

      const latencyMs = Date.now() - t0;

      if (res.status === 401 || res.status === 403) {
        return { state: 'down', detail: `Moolre rejected our credentials (HTTP ${res.status})` };
      }
      if (res.status >= 500) {
        return { state: 'down', detail: `Moolre returned HTTP ${res.status}` };
      }
      if (latencyMs > 5_000) {
        return { state: 'degraded', latencyMs, detail: 'account status endpoint slow' };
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

function messageOf(body: MoolreEnvelope<unknown> | null): string | undefined {
  if (!body?.message) return undefined;
  return Array.isArray(body.message) ? body.message.join(' ') : body.message; // CONFIRMED: `message` is sometimes an array of lines (e.g. Initiate Transfer's success example)
}

function describeBodylessFailure(status: number, text: string | undefined): string {
  const snippet = (text ?? '').trim();
  if (!snippet) {
    return `HTTP ${status} with an EMPTY body — check network reachability and credentials before assuming Moolre itself rejected this.`;
  }
  const looksLikeHtml = /^\s*<(!doctype|html)/i.test(snippet);
  if (looksLikeHtml) {
    return `HTTP ${status} with an HTML body — almost certainly a WAF/CDN block page, not a Moolre API response.`;
  }
  return `HTTP ${status}: ${snippet.slice(0, 200)}`;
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
    message: `Unhandled Moolre adapter error: ${String(err)}`,
    providerKey: KEY,
    adapterVersion: VERSION,
    cause: err,
  });
}

function silentContext(): ProviderContext {
  return { recordAttempt: () => {}, log: () => {}, correlationId: 'healthcheck' };
}

export const moolreV1Factory = (cfg: ProviderConfigRow) => new MoolreProviderV1(cfg);
