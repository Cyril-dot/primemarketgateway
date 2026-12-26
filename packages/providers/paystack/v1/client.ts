/**
 * Minimal Paystack API client for the adapter's standalone helpers
 * (balance / test connection, native refund, transfer finalize,
 * bank list, account resolve) — the split: the
 * PaymentProvider implementation goes through the shared
 * HttpClient (attempt recording + timeout-is-AMBIGUOUS), while
 * these operational paths use raw fetch with their own
 * never-fake-it contracts.
 *
 * Every method returns Paystack's own message verbatim — the
 * admin test-connection panel and refund queue show the
 * provider's words, never a paraphrase.
 */

import { PAYSTACK_DEFAULT_BASE_URL, asRecord, envelope, num, str } from './mapper.js';

export interface PaystackClientConfig {
  secretKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export interface PaystackCallResult {
  status: number;
  ok: boolean;
  /** Paystack's message, verbatim. */
  message: string;
  data: Record<string, unknown>;
  json: unknown;
}

export class PaystackClient {
  private readonly secretKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(cfg: PaystackClientConfig) {
    this.secretKey = cfg.secretKey ?? '';
    this.baseUrl = (cfg.baseUrl || PAYSTACK_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  static isConfigured(cfg: PaystackClientConfig): boolean {
    return Boolean(cfg.secretKey);
  }

  get configured(): boolean {
    return Boolean(this.secretKey);
  }

  /** One authenticated call. Throws on timeout / transport failure. */
  async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<PaystackCallResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.secretKey}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { json = null; }
      const env = envelope(json);
      return {
        status: res.status,
        ok: res.status >= 200 && res.status < 300 && env.ok,
        message: env.message,
        data: env.data,
        json,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * GET /balance — the test-connection probe. 200 + status:true
   * means the secret key is accepted. Balances are pesewas.
   */
  async getBalances(): Promise<PaystackCallResult & { balances: Array<{ currency: string; balanceMinor: number }> }> {
    const res = await this.request('GET', '/balance');
    const raw = asRecord(res.json).data;
    const balances = Array.isArray(raw)
      ? raw.map((b) => {
          const rec = asRecord(b);
          return { currency: str(rec.currency) ?? 'GHS', balanceMinor: num(rec.balance) ?? 0 };
        })
      : [];
    return { ...res, balances };
  }

  /**
   * POST /refund — native refund of a Paystack transaction.
   * `transaction` is the original reference; amount in pesewas,
   * omit for a full refund. Our deterministic refund reference
   * rides along (documented on the classic API; a duplicate
   * answers 409, which is exactly the replay protection we want).
   */
  async createRefund(input: {
    transaction: string;
    amountMinor?: bigint;
    reference?: string;
    customerNote?: string;
    merchantNote?: string;
  }): Promise<PaystackCallResult> {
    return this.request('POST', '/refund', {
      transaction: input.transaction,
      ...(input.amountMinor !== undefined ? { amount: Number(input.amountMinor) } : {}),
      currency: 'GHS',
      ...(input.reference ? { reference: input.reference } : {}),
      ...(input.customerNote ? { customer_note: input.customerNote } : {}),
      ...(input.merchantNote ? { merchant_note: input.merchantNote } : {}),
    });
  }

  /** POST /transfer/finalize_transfer — OTP confirmation for a queued transfer. */
  async finalizeTransfer(transferCode: string, otp: string): Promise<PaystackCallResult> {
    return this.request('POST', '/transfer/finalize_transfer', {
      transfer_code: transferCode,
      otp,
    });
  }

  /** POST /transfer/resend_otp — ask Paystack to resend the transfer OTP. */
  async resendTransferOtp(transferCode: string): Promise<PaystackCallResult> {
    return this.request('POST', '/transfer/resend_otp', {
      transfer_code: transferCode,
      reason: 'resend_otp',
    });
  }

  /** GET /bank?country=ghana&type=mobile_money|ghipps — codes for recipients. */
  async listBanks(type: 'mobile_money' | 'ghipps'): Promise<PaystackCallResult & { banks: Array<{ code: string; name: string }> }> {
    const res = await this.request('GET', `/bank?country=ghana&type=${type}`);
    const raw = asRecord(res.json).data;
    const banks = Array.isArray(raw)
      ? raw
          .map((b) => {
            const rec = asRecord(b);
            return { code: str(rec.code) ?? '', name: str(rec.name) ?? '' };
          })
          .filter((b) => b.code && b.name)
      : [];
    return { ...res, banks };
  }

  /**
   * GET /bank/resolve?account_number=…&bank_code=… — the account
   * name behind a bank account or Ghana MoMo wallet (MoMo bank
   * codes are the recipient codes MTN / VOD / ATL). Advisory
   * only: callers fail open on anything but a definitive answer.
   */
  async resolveAccount(accountNumber: string, bankCode: string): Promise<PaystackCallResult & { accountName: string | null }> {
    const qs = new URLSearchParams({ account_number: accountNumber, bank_code: bankCode });
    const res = await this.request('GET', `/bank/resolve?${qs.toString()}`);
    return { ...res, accountName: str(res.data.account_name) ?? null };
  }
}
