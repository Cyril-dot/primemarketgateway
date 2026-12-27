/**
 * Paystack provider adapter (v1) — Ghana GHS collections and
 * payouts over the Paystack API (https://api.paystack.co).
 * Documented endpoints only (paystack.com/docs, checked
 * 2026-12-25); nothing here is invented.
 *
 * Collections (owner order, 2026-12-25 — DIRECT MoMo push):
 *   - MoMo: POST /charge with mobile_money {phone, provider} — the
 *     authorisation prompt goes straight to the customer's phone.
 *     Documented Ghana answer is `pay_offline` + display_text; the
 *     customer authorises within 180 seconds, then charge.success
 *     fires. `send_otp` is not documented for Ghana MoMo but is
 *     handled defensively (POST /charge/submit_otp) if it appears.
 *   - Card / bank: POST /transaction/initialize hosted checkout,
 *     channels pinned to ["card"] / ["bank_transfer"] so the page
 *     offers exactly the method the customer picked. ("bank" /
 *     Pay-with-Bank is Nigeria-only in the docs — never sent for
 *     Ghana.) Return from the hosted page is NOT proof of payment;
 *     verify + webhook settle it.
 *   - Truth: GET /transaction/verify/:reference. Only `success`
 *     is money, and the amount/currency must match before credit.
 *
 * Payouts: POST /transferrecipient (mobile_money MTN/VOD/ATL, or
 * ghipss bank) then POST /transfer (source balance, currency GHS,
 * deterministic reference — a retry replays the SAME reference so
 * Paystack cannot double-credit). Status `otp` means the transfer
 * exists and waits for the business OTP (Dashboard → Developers →
 * Transfer approvals); it is processing, never failed, never
 * resent blind. GET /transfer/verify/:reference is the truth.
 *
 * Webhooks: {event, data}. Signature verified on the RAW body —
 * legacy x-paystack-signature (hex HMAC-SHA512 keyed with the
 * secret key) and the newer Paystack-Signature t=,v1=whk_:hex
 * form (HMAC-SHA512 over "t.rawBody" keyed with the whsec_
 * signing secret, 300s tolerance). Callbacks are doorbells:
 * parseCallback sets requiresStatusQuery so the worker re-queries
 * before touching the ledger, which also makes duplicate
 * deliveries credit exactly once.
 *
 * Auth: Authorization: Bearer <secret key>. Mode comes from the
 * key prefix (sk_test_ / sk_live_). Amounts are pesewas on the
 * wire — our canonical minor unit, no conversion.
 */

import {
  Ok,
  Err,
  ProviderError,
  money,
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
  type NextAction,
} from '@primemarketpay/providers-contract';
import { HttpClient, hmacSha512Hex, secureCompare } from '@primemarketpay/providers-shared';
import { PaystackClient } from './client.js';
import {
  PAYSTACK_DEFAULT_BASE_URL,
  asRecord,
  chargeStatusToCanonical,
  envelope,
  modeFromSecretKey,
  num,
  paystackReference,
  paystackTransferReference,
  refundStatusToCanonical,
  str,
  toLocalMsisdn,
  toPaystackChargeProvider,
  toPaystackRecipientBankCode,
  transactionStatusToCanonical,
  transferStatusToCanonical,
} from './mapper.js';

export { PaystackClient } from './client.js';
export type { PaystackClientConfig, PaystackCallResult } from './client.js';
export { modeFromSecretKey, paystackReference, paystackTransferReference } from './mapper.js';

const KEY = 'paystack';
const VERSION = 'v1';
const TIMEOUT_MS = 20_000;
/** Documented Ghana MoMo authorisation window: 180 seconds. */
const PROMPT_TTL_MS = 180_000;
/** Documented minimum transaction: GH₵0.10. */
const MIN_AMOUNT_MINOR = 10n;

export interface PaystackCredentials {
  secretKey: string;
  publicKey?: string;
  /** whsec_ webhook signing secret, when the business generated one. */
  webhookSecret?: string;
  /** Live sample-email pool for charges with no customer email. */
  fallbackEmails?: string[];
  /** Test seam only — production registration never sets this. */
  fetchImpl?: typeof fetch;
}

function maskPhone(local: string | null): string {
  if (!local || local.length < 7) return '***';
  return `${local.slice(0, 4)}***${local.slice(-3)}`;
}

/** Owner-supplied live sample mails (2026-12-26), used only when
 * the customer gave no email. Override via credentials/env. */
export const DEFAULT_SAMPLE_EMAILS = [
  'omegasite313@gmail.com',
  'royalgolld@gmail.com',
  'gabrieltuguu@gmail.com',
  'megasupport3@gmail.com',
] as const;

const RESERVED_EMAIL_DOMAIN = /(^|\.)(example|test|localhost|invalid|sample|placeholder|demo)(\.|$)/i;

/** Format Paystack accepts: real domain, no sample/test/localhost. */
export function isUsableEmail(email: string): boolean {
  if (!/^[a-z0-9][a-z0-9._-]*@[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(email)) return false;
  const domain = email.slice(email.lastIndexOf('@') + 1);
  return !RESERVED_EMAIL_DOMAIN.test(domain);
}

function hashRef(reference: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < reference.length; i++) {
    h ^= reference.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  return at > 1 ? `${email[0]}***@${email.slice(at + 1)}` : '***';
}


/** Map a Paystack charge-action status to the checkout next step. */
function chargeNextAction(data: Record<string, unknown>, status: string): NextAction {
  if (status !== 'requires_action') return { type: 'none' };
  const hint = str(data.display_text);
  switch (str(data.status)) {
    case 'send_otp': return { type: 'submit_otp', input: 'otp', hint: hint ?? 'Enter the code sent to your phone by SMS. Never your MoMo PIN.' };
    case 'send_phone': return { type: 'submit_otp', input: 'phone', hint: hint ?? 'Enter the phone number linked to this payment.' };
    case 'send_birthday': return { type: 'submit_otp', input: 'birthday', hint: hint ?? 'Enter your date of birth to approve this payment.' };
    case 'open_url': {
      const url = str(data.url) ?? str(data.authorization_url);
      return url ? { type: 'redirect', url } : { type: 'await_prompt', expiresAt: new Date(Date.now() + PROMPT_TTL_MS).toISOString() };
    }
    default: return { type: 'await_prompt', expiresAt: new Date(Date.now() + PROMPT_TTL_MS).toISOString() };
  }
}

export class PaystackProviderV1 implements PaymentProvider {
  readonly key = KEY;
  readonly version = VERSION;
  readonly mode: 'test' | 'live';
  readonly capabilities: ProviderCapabilities;

  private readonly http: HttpClient;
  private readonly client: PaystackClient;
  private readonly baseUrl: string;
  private readonly creds: PaystackCredentials;

  constructor(cfg: ProviderConfigRow) {
    this.baseUrl = (cfg.baseUrl || PAYSTACK_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.creds = cfg.credentials as unknown as PaystackCredentials;
    this.mode = modeFromSecretKey(this.creds.secretKey) ?? cfg.mode;
    this.http = new HttpClient({
      providerKey: KEY,
      adapterVersion: VERSION,
      defaultTimeoutMs: TIMEOUT_MS,
      ...(this.creds.fetchImpl ? { fetchImpl: this.creds.fetchImpl } : {}),
    });
    this.client = new PaystackClient({
      secretKey: this.creds.secretKey,
      baseUrl: this.baseUrl,
      timeoutMs: TIMEOUT_MS,
      ...(this.creds.fetchImpl ? { fetchImpl: this.creds.fetchImpl } : {}),
    });
    this.capabilities = {
      collections: true,
      payouts: true,
      nativeRefunds: true,
      hostedCheckout: true,
      statusQuery: true,
      cards: true,
      bankTransfer: true,
      directMomoPrompt: true,
      networks: ['MTN', 'TELECEL', 'AIRTELTIGO'],
      currencies: ['GHS'],
      minAmount: MIN_AMOUNT_MINOR,
      maxAmount: null,
      ...cfg.capabilitiesOverride,
    };
  }

  supportsNetwork(n: Network): boolean {
    return this.capabilities.networks.includes(n);
  }

  supportsMethod(m: PaymentMethod): boolean {
    return m === 'mobile_money' || m === 'card' || m === 'bank_transfer';
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.creds.secretKey}` };
  }

  private fail(code: ProviderError['code'], message: string, extra: { providerCode?: string; httpStatus?: number; raw?: unknown } = {}): ProviderError {
    return new ProviderError({ code, message, providerKey: KEY, adapterVersion: VERSION, ...extra });
  }

  /**
   * Paystack requires an email on every charge/initialize and
   * rejects sample/placeholder domains ("Invalid Email Address
   * Passed" live, 2026-12-26 — the old checkout+<ref>@primemarketpay.com
   * fallback). Real customer email always wins. MoMo payers may
   * skip email, so fall back to the owner's live sample-mail pool
   * (admin/env-configurable). STABLE PER PHONE NUMBER, never
   * rotated per attempt: Paystack docs say "Unable to process
   * transaction" is its fraud system hotlisting after multiple
   * failed/varied attempts in a short period (clears ~24h) —
   * live 2026-12-27 the same MTN number was charged under a
   * different pool email on every retry and prompts stopped.
   * One number always presents the same email, like one customer.
   * No phone (hosted card/bank): stable per reference.
   * Paystack receipts for email-less charges land in these inboxes.
   */
  private emailFor(req: CollectionRequest, reference: string): string {
    const email = req.customer.email?.trim().toLowerCase();
    if (email && isUsableEmail(email)) return email;
    const pool = (this.creds.fallbackEmails ?? []).map((e) => e.trim().toLowerCase()).filter(isUsableEmail);
    const list = pool.length ? pool : [...DEFAULT_SAMPLE_EMAILS];
    const local = req.customer.msisdn ? toLocalMsisdn(req.customer.msisdn) : null;
    return list[hashRef(local ?? reference) % list.length]!;
  }

  async initiateCollection(req: CollectionRequest, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>> {
    const reference = paystackReference(req.reference);
    const amountMinor = req.amount.amount;
    if (req.amount.currency !== 'GHS') {
      return Err(this.fail('VALIDATION_REJECTED', `Paystack Ghana collections are GHS only; got ${req.amount.currency}.`));
    }
    if (amountMinor < MIN_AMOUNT_MINOR) {
      return Err(this.fail('VALIDATION_REJECTED', 'Paystack minimum transaction is GH₵0.10.'));
    }
    try {
      if (req.method === 'mobile_money') return await this.chargeMomo(req, ctx, reference);
      if (req.method === 'card' || req.method === 'bank_transfer') {
        return await this.initializeHosted(req, ctx, reference);
      }
      return Err(this.fail('VALIDATION_REJECTED', `Paystack does not collect by ${req.method} in Ghana.`));
    } catch (err) {
      if (err instanceof ProviderError) return Err(err);
      return Err(this.fail('UNKNOWN', `Paystack collection failed unexpectedly: ${String(err)}`));
    }
  }

  /** Direct MoMo push: POST /charge, prompt straight to the handset. */
  private async chargeMomo(req: CollectionRequest, ctx: ProviderContext, reference: string): Promise<ProviderResult<CollectionAck>> {
    if (!req.network) return Err(this.fail('VALIDATION_REJECTED', 'A mobile network is required for a MoMo charge.'));
    const local = req.customer.msisdn ? toLocalMsisdn(req.customer.msisdn) : null;
    if (!local) return Err(this.fail('INVALID_NUMBER', 'A valid Ghana MoMo number is required.'));
    const provider = toPaystackChargeProvider(req.network);
    const email = this.emailFor(req, reference);
    ctx.log('info', '[PM-PAYSTACK] direct MoMo charge sending', {
      reference, amountMinor: req.amount.amount.toString(), network: req.network,
      phone: maskPhone(local), mode: this.mode, email: maskEmail(email),
    });
    const res = await this.http.send({
      method: 'POST',
      url: `${this.baseUrl}/charge`,
      headers: this.headers(),
      json: {
        amount: Number(req.amount.amount),
        email,
        currency: 'GHS',
        reference,
        mobile_money: { phone: local, provider },
        metadata: { charge_id: req.chargeId, ...(req.metadata ?? {}) },
      },
      operation: 'paystack.v1.charge',
      chargeId: req.chargeId,
    }, ctx);
    const env = envelope(res.json);
    if (!env.ok) {
      // Paystack refusal shape: message "Charge attempted",
      // data.message "Unable to process transaction",
      // code unprocessed_transaction = fraud-system hotlist
      // (docs: multiple failed attempts, clears ~24h; also fires
      // while a prompt for the number is already pending).
      // Never show the customer raw "Charge attempted".
      const dataMessage = str(env.data.message);
      const providerCode = str((res.json as Record<string, unknown>)?.code);
      const hotlisted = providerCode === 'unprocessed_transaction'
        || /unable to process/i.test(dataMessage ?? '');
      const message = hotlisted
        ? 'Payment could not be started. If a prompt is already on your phone, approve it there. Otherwise wait a while and try once. No money was taken.'
        : (dataMessage ?? env.message);
      ctx.log('warn', '[PM-PAYSTACK] direct MoMo charge refused', {
        reference, httpStatus: res.status, message: env.message, dataMessage, providerCode,
      });
      return Err(this.fail(this.http.httpStatusToCode(res.status), message, {
        httpStatus: res.status, raw: res.json, ...(providerCode ? { providerCode } : {}),
      }));
    }
    const status = chargeStatusToCanonical(env.data.status);
    const displayText = str(env.data.display_text);
    const nextAction = chargeNextAction(env.data, status);
    ctx.log('info', '[PM-PAYSTACK] direct MoMo charge answered', {
      reference, paystackStatus: str(env.data.status), status, message: env.message,
    });
    return Ok({
      providerRef: str(env.data.reference) ?? reference,
      status,
      nextAction,
      raw: { message: env.message, display_text: displayText, paystack_status: str(env.data.status) },
    });
  }

  /** Hosted checkout for card / bank_transfer: POST /transaction/initialize. */
  private async initializeHosted(req: CollectionRequest, ctx: ProviderContext, reference: string): Promise<ProviderResult<CollectionAck>> {
    const channel = req.method === 'card' ? 'card' : 'bank_transfer';
    const email = this.emailFor(req, reference);
    ctx.log('info', '[PM-PAYSTACK] hosted checkout initialize sending', {
      reference, amountMinor: req.amount.amount.toString(), channel, mode: this.mode, email: maskEmail(email),
    });
    const res = await this.http.send({
      method: 'POST',
      url: `${this.baseUrl}/transaction/initialize`,
      headers: this.headers(),
      json: {
        amount: Number(req.amount.amount),
        email,
        currency: 'GHS',
        reference,
        channels: [channel],
        ...(req.returnUrl ? { callback_url: req.returnUrl } : {}),
        metadata: { charge_id: req.chargeId, ...(req.metadata ?? {}) },
      },
      operation: 'paystack.v1.initialize',
      chargeId: req.chargeId,
    }, ctx);
    const env = envelope(res.json);
    const authorizationUrl = str(env.data.authorization_url);
    if (!env.ok || !authorizationUrl) {
      ctx.log('warn', '[PM-PAYSTACK] hosted checkout initialize refused', { reference, httpStatus: res.status, message: env.message });
      return Err(this.fail(this.http.httpStatusToCode(res.status), env.message, { httpStatus: res.status, raw: res.json }));
    }
    ctx.log('info', '[PM-PAYSTACK] hosted checkout ready', { reference, channel });
    return Ok({
      providerRef: str(env.data.reference) ?? reference,
      status: 'requires_action',
      nextAction: { type: 'redirect', url: authorizationUrl },
      raw: { message: env.message, access_code: str(env.data.access_code), channel },
    });
  }

  /**
   * Defensive OTP step: POST /charge/submit_otp. Ghana MoMo is
   * documented as pay_offline with no OTP, but if Paystack ever
   * answers send_otp the checkout OTP box lands here.
   */
  async validateOtp(providerRef: string, otp: string, ctx: ProviderContext, input: 'otp' | 'phone' | 'birthday' = 'otp'): Promise<ProviderResult<CollectionAck>> {
    ctx.log('info', '[PM-PAYSTACK] charge OTP submitting', { reference: providerRef });
    try {
      const res = await this.http.send({
        method: 'POST',
        url: `${this.baseUrl}/charge/submit_${input}`,
        headers: this.headers(),
        json: input === 'otp' ? { otp, reference: providerRef } : input === 'phone' ? { phone: otp, reference: providerRef } : { birthday: otp, reference: providerRef },
        operation: 'paystack.v1.submitOtp',
      }, ctx);
      const env = envelope(res.json);
      if (!env.ok) {
        return Err(this.fail(this.http.httpStatusToCode(res.status), env.message, { httpStatus: res.status, raw: res.json }));
      }
      const status = chargeStatusToCanonical(env.data.status);
      ctx.log('info', '[PM-PAYSTACK] charge OTP answered', { reference: providerRef, paystackStatus: str(env.data.status), status });
      return Ok({
        providerRef: str(env.data.reference) ?? providerRef,
        status,
        nextAction: chargeNextAction(env.data, status),
        raw: { message: env.message, paystack_status: str(env.data.status) },
      });
    } catch (err) {
      if (err instanceof ProviderError) return Err(err);
      return Err(this.fail('UNKNOWN', `Paystack OTP submit failed unexpectedly: ${String(err)}`));
    }
  }

  async queryCollectionStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const res = await this.http.send({
        method: 'GET',
        url: `${this.baseUrl}/transaction/verify/${encodeURIComponent(providerRef)}`,
        headers: this.headers(),
        operation: 'paystack.v1.verify',
        retryable: true,
      }, ctx);
      const env = envelope(res.json);
      if (!env.ok) {
        // A reference Paystack cannot see yet is not failed money —
        // the charge may still be landing. Report unknown so the
        // poller keeps asking instead of failing the customer.
        if (res.status === 404 || /not found/i.test(env.message)) {
          ctx.log('warn', '[PM-PAYSTACK] verify: reference not visible yet', { reference: providerRef, message: env.message });
          return Ok({ status: 'unknown', providerRef, raw: { message: env.message } });
        }
        return Err(this.fail(this.http.httpStatusToCode(res.status), env.message, { httpStatus: res.status, raw: res.json }));
      }
      const status = transactionStatusToCanonical(env.data.status);
      const amount = num(env.data.amount);
      const fees = num(env.data.fees);
      ctx.log('info', '[PM-PAYSTACK] verify answered', {
        reference: providerRef, paystackStatus: str(env.data.status), status,
        amountMinor: amount, channel: str(env.data.channel),
      });
      return Ok({
        status,
        ...(amount !== undefined ? { amount: money(BigInt(amount), 'GHS') } : {}),
        providerRef: str(env.data.reference) ?? providerRef,
        ...(num(env.data.id) !== undefined ? { providerTransactionId: String(env.data.id) } : {}),
        ...(fees !== undefined ? { providerFeeMinor: BigInt(fees) } : {}),
        raw: {
          message: env.message,
          gateway_response: str(env.data.gateway_response),
          channel: str(env.data.channel),
          currency: str(env.data.currency),
          paid_at: str(env.data.paid_at),
        },
      });
    } catch (err) {
      if (err instanceof ProviderError) return Err(err);
      return Err(this.fail('UNKNOWN', `Paystack verify failed unexpectedly: ${String(err)}`));
    }
  }

  async initiatePayout(req: PayoutRequest, ctx: ProviderContext): Promise<ProviderResult<PayoutAck>> {
    const reference = paystackTransferReference(req.reference);
    if (req.amount.currency !== 'GHS') {
      return Err(this.fail('VALIDATION_REJECTED', `Paystack Ghana transfers are GHS only; got ${req.amount.currency}.`));
    }
    try {
      // 1. Recipient. Creating one is harmless to repeat; the
      // transfer reference below is the double-credit guard.
      const recipientBody = req.destination.kind === 'mobile_money'
        ? (() => {
            const local = toLocalMsisdn(req.destination.msisdn);
            if (!local) return null;
            return {
              type: 'mobile_money',
              name: req.destination.accountName ?? 'Merchant',
              account_number: local,
              bank_code: toPaystackRecipientBankCode(req.destination.network),
              currency: 'GHS',
            };
          })()
        : {
            type: 'ghipss',
            name: req.destination.accountName,
            account_number: req.destination.accountNumber,
            bank_code: req.destination.bankCode,
            currency: 'GHS',
          };
      if (!recipientBody) return Err(this.fail('INVALID_NUMBER', 'A valid Ghana MoMo number is required for the payout.'));
      ctx.log('info', '[PM-PAYSTACK] transfer recipient creating', {
        reference, kind: req.destination.kind, amountMinor: req.amount.amount.toString(),
      });
      const recipRes = await this.http.send({
        method: 'POST',
        url: `${this.baseUrl}/transferrecipient`,
        headers: this.headers(),
        json: recipientBody,
        operation: 'paystack.v1.transferRecipient',
      }, ctx);
      const recipEnv = envelope(recipRes.json);
      const recipientCode = str(recipEnv.data.recipient_code);
      if (!recipEnv.ok || !recipientCode) {
        ctx.log('warn', '[PM-PAYSTACK] transfer recipient refused', { reference, httpStatus: recipRes.status, message: recipEnv.message });
        return Err(this.fail(this.http.httpStatusToCode(recipRes.status), recipEnv.message, { httpStatus: recipRes.status, raw: recipRes.json }));
      }

      // 2. Transfer. Same deterministic reference on every retry —
      // Paystack answers a duplicate instead of paying twice.
      ctx.log('info', '[PM-PAYSTACK] transfer sending', { reference, recipientCode, amountMinor: req.amount.amount.toString() });
      const res = await this.http.send({
        method: 'POST',
        url: `${this.baseUrl}/transfer`,
        headers: this.headers(),
        json: {
          source: 'balance',
          amount: Number(req.amount.amount),
          recipient: recipientCode,
          reference,
          reason: req.narration.slice(0, 100),
          currency: 'GHS',
        },
        operation: 'paystack.v1.transfer',
      }, ctx);
      const env = envelope(res.json);
      if (!env.ok) {
        // Duplicate reference: the first transfer may be live.
        // Query it — never send a second one under a new reference.
        if (res.status === 409 || /duplicate|already exists/i.test(env.message)) {
          ctx.log('warn', '[PM-PAYSTACK] transfer duplicate reference — querying the original', { reference, message: env.message });
          const existing = await this.queryPayoutStatus(reference, ctx);
          if (existing.ok) {
            return Ok({
              providerRef: reference,
              status: existing.value.status === 'unknown' ? 'processing' : existing.value.status,
              raw: { message: env.message, duplicate: true, transfer_code: str(asRecord(existing.value.raw).transfer_code) },
            });
          }
          return Ok({ providerRef: reference, status: 'processing', raw: { message: env.message, duplicate: true } });
        }
        ctx.log('warn', '[PM-PAYSTACK] transfer refused', { reference, httpStatus: res.status, message: env.message });
        return Err(this.fail(this.http.httpStatusToCode(res.status), env.message, { httpStatus: res.status, raw: res.json }));
      }
      const status = transferStatusToCanonical(env.data.status);
      const transferCode = str(env.data.transfer_code);
      ctx.log('info', '[PM-PAYSTACK] transfer answered', {
        reference, transferCode, paystackStatus: str(env.data.status), status, message: env.message,
      });
      return Ok({
        providerRef: reference,
        // `otp` = transfer created, waiting for the business OTP.
        // Processing — the admin finalizes it; never resent blind.
        status: status === 'unknown' ? 'processing' : status,
        raw: {
          message: env.message,
          transfer_code: transferCode,
          paystack_status: str(env.data.status),
          otp_required: env.data.status === 'otp',
        },
      });
    } catch (err) {
      if (err instanceof ProviderError) return Err(err);
      return Err(this.fail('UNKNOWN', `Paystack payout failed unexpectedly: ${String(err)}`));
    }
  }

  async queryPayoutStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    try {
      const res = await this.http.send({
        method: 'GET',
        url: `${this.baseUrl}/transfer/verify/${encodeURIComponent(providerRef)}`,
        headers: this.headers(),
        operation: 'paystack.v1.transferVerify',
        retryable: true,
      }, ctx);
      const env = envelope(res.json);
      if (!env.ok) {
        if (res.status === 404 || /not found/i.test(env.message)) {
          return Ok({ status: 'unknown', providerRef, raw: { message: env.message } });
        }
        return Err(this.fail(this.http.httpStatusToCode(res.status), env.message, { httpStatus: res.status, raw: res.json }));
      }
      const status = transferStatusToCanonical(env.data.status);
      const amount = num(env.data.amount);
      const fee = num(env.data.fee_charged);
      ctx.log('info', '[PM-PAYSTACK] transfer verify answered', {
        reference: providerRef, paystackStatus: str(env.data.status), status,
      });
      return Ok({
        status,
        ...(amount !== undefined ? { amount: money(BigInt(amount), 'GHS') } : {}),
        providerRef: str(env.data.reference) ?? providerRef,
        ...(str(env.data.transfer_code) ? { providerTransactionId: str(env.data.transfer_code) } : {}),
        ...(fee !== undefined ? { providerFeeMinor: BigInt(fee) } : {}),
        raw: {
          message: env.message,
          gateway_response: str(env.data.gateway_response),
          transfer_code: str(env.data.transfer_code),
          paystack_status: str(env.data.status),
          otp_required: env.data.status === 'otp',
        },
      });
    } catch (err) {
      if (err instanceof ProviderError) return Err(err);
      return Err(this.fail('UNKNOWN', `Paystack transfer verify failed unexpectedly: ${String(err)}`));
    }
  }

  /**
   * Signature check on the RAW body, no I/O. Two documented forms:
   * legacy x-paystack-signature (HMAC-SHA512 of raw body keyed
   * with the secret key) and Paystack-Signature
   * t=<unix>,v1=<whk_keyid>:<hex> (HMAC-SHA512 of "t.rawBody"
   * keyed with the whsec_ signing secret, 300s tolerance).
   */
  verifyCallback(raw: RawCallback): VerificationResult {
    const headers = Object.fromEntries(
      Object.entries(raw.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const modern = headers['paystack-signature'];
    if (modern && this.creds.webhookSecret) {
      const parts = Object.fromEntries(
        modern.split(',').map((p) => {
          const i = p.indexOf('=');
          return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as [string, string];
        }),
      );
      const t = Number(parts.t);
      const v1 = (parts.v1 ?? '').split(':').pop() ?? '';
      if (!Number.isFinite(t) || !v1) {
        return { ok: false, reason: 'malformed Paystack-Signature header', alert: true };
      }
      if (Math.abs(Math.floor(Date.now() / 1000) - t) > 300) {
        return { ok: false, reason: 'Paystack-Signature timestamp outside 300s tolerance', alert: true };
      }
      const expected = hmacSha512Hex(this.creds.webhookSecret, `${t}.${raw.body}`);
      if (secureCompare(expected, v1)) return { ok: true, method: 'hmac' };
      // A wrong whsec_ in Admin Settings (e.g. the WHK_ webhook-URL
      // code pasted as the secret, live 2026-12-26) must not kill
      // charge.success when Paystack also sent the legacy
      // secret-key signature — fall through and try that before
      // rejecting. Still fail-closed: one of the two must verify.
      if (!headers['x-paystack-signature']) {
        return { ok: false, reason: 'Paystack-Signature HMAC mismatch', alert: true };
      }
    }
    const legacy = headers['x-paystack-signature'];
    if (legacy) {
      if (!this.creds.secretKey) return { ok: false, reason: 'no Paystack secret key configured', alert: true };
      const expected = hmacSha512Hex(this.creds.secretKey, raw.body);
      return secureCompare(expected, legacy.trim())
        ? { ok: true, method: 'hmac' }
        : { ok: false, reason: 'x-paystack-signature HMAC mismatch', alert: true };
    }
    return { ok: false, reason: 'missing Paystack signature header', alert: true };
  }

  parseCallback(raw: RawCallback): ProviderResult<ParsedCallbackEvent> {
    let json: unknown;
    try {
      json = JSON.parse(raw.body);
    } catch {
      return Err(this.fail('VALIDATION_REJECTED', 'Paystack callback body is not JSON.'));
    }
    const body = asRecord(json);
    const event = str(body.event) ?? '';
    const data = asRecord(body.data);
    const reference = str(data.reference) ?? '';
    const amount = num(data.amount);

    if (event === 'charge.success') {
      return Ok({
        providerRef: reference,
        status: 'succeeded',
        ...(amount !== undefined ? { amount: money(BigInt(amount), 'GHS') } : {}),
        kind: 'collection',
        // Doorbell, not statement: worker re-queries verify and
        // checks amount/currency before crediting — duplicate
        // deliveries then credit exactly once.
        requiresStatusQuery: true,
        raw: { event, channel: str(data.channel), currency: str(data.currency) },
      });
    }
    if (event.startsWith('transfer.')) {
      return Ok({
        providerRef: reference,
        status: transferStatusToCanonical(data.status ?? event.slice('transfer.'.length)),
        ...(amount !== undefined ? { amount: money(BigInt(amount), 'GHS') } : {}),
        kind: 'payout',
        requiresStatusQuery: true,
        raw: { event, transfer_code: str(data.transfer_code) },
      });
    }
    if (event.startsWith('refund.')) {
      const transaction = asRecord(data.transaction);
      return Ok({
        providerRef: str(transaction.reference) ?? reference,
        status: refundStatusToCanonical(data.status ?? event.slice('refund.'.length)),
        ...(amount !== undefined ? { amount: money(BigInt(amount), 'GHS') } : {}),
        kind: 'refund',
        requiresStatusQuery: false,
        raw: { event, refund_id: num(data.id) },
      });
    }
    // No charge.failed event exists in the docs — failures surface
    // through verify. Anything unrecognised is recorded and ignored.
    return Ok({
      providerRef: reference,
      status: 'unknown',
      kind: 'unknown',
      requiresStatusQuery: false,
      raw: { event },
    });
  }

  async listBanks(country: 'NG' | 'GH', ctx: ProviderContext): Promise<ProviderResult<BankListEntry[]>> {
    if (country !== 'GH') {
      return Err(this.fail('VALIDATION_REJECTED', 'Paystack Ghana adapter lists Ghana banks only.'));
    }
    try {
      const res = await this.http.send({
        method: 'GET',
        url: `${this.baseUrl}/bank?country=ghana&type=ghipps`,
        headers: this.headers(),
        operation: 'paystack.v1.listBanks',
        retryable: true,
      }, ctx);
      const raw = asRecord(res.json).data;
      const banks = Array.isArray(raw)
        ? raw
            .map((b) => {
              const rec = asRecord(b);
              return { code: str(rec.code) ?? '', name: str(rec.name) ?? '' };
            })
            .filter((b) => b.code && b.name)
        : [];
      const env = envelope(res.json);
      if (!env.ok) return Err(this.fail(this.http.httpStatusToCode(res.status), env.message, { httpStatus: res.status }));
      return Ok(banks);
    } catch (err) {
      if (err instanceof ProviderError) return Err(err);
      return Err(this.fail('UNKNOWN', `Paystack bank list failed unexpectedly: ${String(err)}`));
    }
  }

  /**
   * Advisory account-name lookup (GET /bank/resolve) — the shape
   * the API/worker payout and checkout paths already consume:
   *   name   — the account holder's name
   *   null   — Paystack definitively could not resolve the account
   *   ''     — Paystack answered but named nobody
   * Transport / 5xx failures THROW, so callers treat them as
   * "unavailable" and fail open; a lookup must never refuse a
   * payout or a prompt by itself.
   */
  async lookupAccountName(input: {
    type: 'momo' | 'bank';
    network?: 'mtn' | 'telecel' | 'at';
    bankCode?: string;
    accountNumber: string;
  }): Promise<string | null> {
    const bankCode = input.type === 'momo'
      ? (input.network === 'mtn' ? 'MTN' : input.network === 'telecel' ? 'VOD' : 'ATL')
      : (input.bankCode ?? '');
    if (!bankCode || !input.accountNumber) return null;
    const res = await this.client.resolveAccount(input.accountNumber, bankCode);
    if (res.ok) return res.accountName?.trim() ? res.accountName.trim() : '';
    if (res.status === 400 || res.status === 422) return null;
    throw new Error(`Paystack account resolve failed (${res.status}): ${res.message}`);
  }

  async healthCheck(): Promise<HealthStatus> {
    const t0 = Date.now();
    try {
      const res = await this.client.getBalances();
      const latencyMs = Date.now() - t0;
      if (res.ok) return { state: 'healthy', latencyMs };
      return { state: 'degraded', latencyMs, detail: res.message };
    } catch (err) {
      return { state: 'down', detail: String(err) };
    }
  }
}

export const paystackV1Factory = (cfg: ProviderConfigRow) => new PaystackProviderV1(cfg);
