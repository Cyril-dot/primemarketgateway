/**
 * BluPay cashout THROUGH THE SEALED CHAIN — built for customer
 * refunds (owner order, 2026-10-19).
 *
 * The full adapter's initiatePayout is wired to payout rows and the
 * payout-account machinery; a refund is a one-off wallet send back
 * to a customer, so this is a lean sibling of chain-validation.ts:
 * same seal, same chain, three calls —
 *   POST {chain}/blupay/processor { mobileNumber }  → data.processor
 *   POST {chain}/blupay/cashout   { customers: […], currency }
 *   POST {chain}/blupay/status    { transactionReference } (polled)
 *
 * Contract: sendRefund resolves { ok: true, providerRef } once
 * BluPay reports the send 'successful', and { ok: false, pending }
 * otherwise — pending means BluPay accepted but has not settled
 * inside the poll window; callers must NOT blindly re-send (the
 * money may still land), which is why pending is its own outcome.
 * Nothing here throws.
 */

import { randomBytes } from 'node:crypto';

import { hmacSha256Hex } from '@primemarketpay/providers-shared';

export interface BluPayChainCashoutConfig {
  chainUrl: string;
  chainSeal: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Status polls after the send is accepted. Default 10 × 3s. */
  pollAttempts?: number;
  pollIntervalMs?: number;
}

export type CashoutResult =
  | { ok: true; providerRef: string }
  | { ok: false; pending: boolean; detail: string };

function mintPrimeMarketPayRef(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = randomBytes(12);
  let ref = 'PRIMEMARKETPAY';
  for (let i = 0; i < 12; i++) ref += alphabet[bytes[i] % alphabet.length];
  return ref;
}

function processorFallback(msisdn: string): string {
  const local = msisdn.startsWith('233') ? `0${msisdn.slice(3)}` : msisdn;
  const prefix = local.slice(0, 3);
  if (['020', '050'].includes(prefix)) return 'telecel';
  if (['026', '027', '056', '057'].includes(prefix)) return 'airtel';
  return 'mtn';
}

export class BluPayChainCashout {
  private readonly chainUrl: string;
  private readonly chainSeal: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly pollAttempts: number;
  private readonly pollIntervalMs: number;

  constructor(cfg: BluPayChainCashoutConfig) {
    this.chainUrl = cfg.chainUrl.replace(/\/+$/, '');
    this.chainSeal = cfg.chainSeal;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.timeoutMs = cfg.timeoutMs ?? 15_000;
    this.pollAttempts = cfg.pollAttempts ?? 10;
    this.pollIntervalMs = cfg.pollIntervalMs ?? 3_000;
  }

  static isConfigured(cfg: Partial<BluPayChainCashoutConfig>): boolean {
    return Boolean(cfg.chainUrl && cfg.chainSeal);
  }

  private async chainCall(op: string, payload: Record<string, unknown>): Promise<{ status: number; body: any }> {
    const rawBody = JSON.stringify(payload);
    const ts = String(Date.now());
    const sig = hmacSha256Hex(this.chainSeal, `${ts}.${rawBody}`);
    const res = await this.fetchImpl(`${this.chainUrl}${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-chain-ts': ts, 'x-chain-sig': sig },
      body: rawBody,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  }

  async sendRefund(input: {
    amountMinor: bigint;
    msisdn: string; // canonical 233… form
    recipientName: string;
    description: string;
    /**
     * Deterministic gateway reference for this refund (derived from
     * the refund request's public_id by the caller). When supplied
     * it is used as the clientTransactionRef instead of minting a
     * fresh one, so a retry replays the SAME gateway transaction
     * instead of paying the customer twice.
     */
    reference?: string;
  }): Promise<CashoutResult> {
    const reference = input.reference ?? mintPrimeMarketPayRef();
    try {
      let processor = processorFallback(input.msisdn);
      try {
        const proc = await this.chainCall('/blupay/processor', { mobileNumber: input.msisdn });
        if (proc.body?.data?.processor) processor = String(proc.body.data.processor);
      } catch {
        // determine-processor is advisory — the fallback stands.
      }

      const amount = (Number(input.amountMinor) / 100).toFixed(2);
      const send = await this.chainCall('/blupay/cashout', {
        customers: [
          {
            amount,
            mobileNumber: input.msisdn,
            name: input.recipientName || 'Customer',
            email: `${input.msisdn}@momo.primemarketpay.com`,
            processor,
            clientTransactionRef: reference,
            description: input.description,
          },
        ],
        currency: 'GHS',
      });
      if (send.status < 200 || send.status >= 300 || send.body?.status !== 'success') {
        return { ok: false, pending: false, detail: `cashout refused: ${send.body?.message ?? `http ${send.status}`}` };
      }

      for (let attempt = 0; attempt < this.pollAttempts; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, this.pollIntervalMs));
        const st = await this.chainCall('/blupay/status', { transactionReference: reference });
        const data = st.body?.data ?? {};
        const status = String(data.status ?? '').toLowerCase();
        if (status === 'successful' || status === 'success') {
          const providerRef = data.transactionReference ?? data.reference ?? data.transactionRef ?? reference;
          return { ok: true, providerRef: String(providerRef) };
        }
        if (status === 'failed' || status === 'rejected' || status === 'cancelled') {
          return { ok: false, pending: false, detail: `blupay send ${status}: ${data.statusMessage ?? data.telcoStatusMessage ?? ''}`.trim() };
        }
      }
      return { ok: false, pending: true, detail: 'send accepted by BluPay but not settled inside the poll window — verify before any re-send' };
    } catch (err) {
      return { ok: false, pending: false, detail: String(err) };
    }
  }
}
