/**
 * MojoPay refund cashout — the MojoPay twin of BluPayChainCashout,
 * with the identical outcome contract:
 *
 *   { ok: true,  providerRef }               the money landed (status SUCCEEDED)
 *   { ok: false, pending: false, detail }    definitively rejected — safe to mark failed
 *   { ok: false, pending: true,  detail }    accepted / outcome unknown — the request
 *                                            STAYS approved for a human or a retry;
 *                                            it is NEVER resent blindly from here.
 *
 * A MojoPay payout is asynchronous: POST /v1/payouts answering
 * 'processing' is an acceptance, not a landing. So the send polls
 * GET /v1/payouts/{merchant_reference} for a short window and reports
 * 'pending' when the window closes without a terminal state — the
 * same discipline as the BluPay chain sender polling /blupay/status.
 *
 * Nothing in here throws: every failure mode is one of the outcomes
 * above, so the refund decider can rely on the result alone.
 */

import { randomBytes } from 'node:crypto';
import { MojoPayClient, type MojoPayClientConfig } from './client.js';
import { networkForMsisdn, resolveProviderCode, toCanonicalStatus } from './mapper.js';

export type MojoPayCashoutConfig = MojoPayClientConfig & {
  /** Status polls after an accepted send (default 10, like the BluPay sender). */
  pollAttempts?: number;
  /** Delay between polls in ms (default 3000). */
  pollIntervalMs?: number;
};

export type CashoutResult =
  | { ok: true; providerRef: string }
  | { ok: false; pending: boolean; detail: string };

export class MojoPayCashout {
  private readonly client: MojoPayClient;
  private readonly pollAttempts: number;
  private readonly pollIntervalMs: number;

  constructor(cfg: MojoPayCashoutConfig) {
    this.client = new MojoPayClient(cfg);
    this.pollAttempts = cfg.pollAttempts ?? 10;
    this.pollIntervalMs = cfg.pollIntervalMs ?? 3000;
  }

  static isConfigured(cfg: MojoPayCashoutConfig): boolean {
    return MojoPayClient.isConfigured(cfg);
  }

  async sendRefund(input: {
    amountMinor: bigint;
    /** Canonical MSISDN, 233… */
    msisdn: string;
    recipientName: string;
    description: string;
    /**
     * Deterministic gateway reference for this refund (derived from
     * the refund request's public_id by the caller). When supplied
     * it is used as the merchant_reference AND as the
     * idempotency-key header, instead of minting fresh ones — so a
     * retry replays the SAME gateway transaction instead of paying
     * the customer twice.
     */
    reference?: string;
  }): Promise<CashoutResult> {
    if (!this.client.configured) {
      return { ok: false, pending: false, detail: 'MojoPay cashout is not configured (client credentials missing)' };
    }
    const reference = input.reference ?? mintRefundReference();
    const provider = resolveProviderCode(networkForMsisdn(input.msisdn), null);
    const amount = (Number(input.amountMinor) / 100).toFixed(2);

    let created: { status: number; json: unknown };
    try {
      created = await this.client.request(
        'POST',
        '/payouts',
        {
          type: 'mobile_money',
          currency: 'GHS',
          amount,
          merchant_reference: reference,
          mobile: input.msisdn,
          provider,
          narration: input.description,
        },
        { 'idempotency-key': reference },
      );
    } catch (err) {
      // The request may or may not have reached MojoPay. That is the
      // definition of pending: do not mark failed, do not resend.
      return { ok: false, pending: true, detail: `MojoPay payout request outcome unknown (${err instanceof Error ? err.message : String(err)}) — not resent` };
    }

    const body = (created.json ?? {}) as Record<string, unknown>;
    if (created.status < 200 || created.status >= 300) {
      return { ok: false, pending: false, detail: `MojoPay payout rejected (HTTP ${created.status}): ${describeBody(body)}` };
    }

    const providerId = typeof body.id === 'string' ? body.id : reference;
    const initial = toCanonicalStatus(body.status);
    if (initial === 'succeeded') return { ok: true, providerRef: providerId };
    if (initial === 'failed') {
      return { ok: false, pending: false, detail: `MojoPay reported the payout as failed at initiation: ${describeBody(body)}` };
    }

    for (let attempt = 0; attempt < this.pollAttempts; attempt++) {
      if (attempt > 0) await sleep(this.pollIntervalMs);
      let statusRes: { status: number; json: unknown };
      try {
        statusRes = await this.client.request('GET', `/payouts/${encodeURIComponent(reference)}`);
      } catch {
        continue; // a failed poll says nothing about the payout; keep waiting
      }
      if (statusRes.status === 404) continue;
      if (statusRes.status < 200 || statusRes.status >= 300) continue;
      const statusBody = unwrap((statusRes.json ?? {}) as Record<string, unknown>);
      const status = toCanonicalStatus(statusBody.status);
      if (status === 'succeeded') {
        return { ok: true, providerRef: typeof statusBody.id === 'string' ? statusBody.id : providerId };
      }
      if (status === 'failed') {
        return { ok: false, pending: false, detail: `MojoPay reported the payout as failed: ${describeBody(statusBody)}` };
      }
    }

    return {
      ok: false,
      pending: true,
      detail: `MojoPay accepted the payout (ref ${providerId}) but it had not settled after ${this.pollAttempts} checks — left approved, not resent`,
    };
  }
}

function mintRefundReference(): string {
  return `PRIMEMARKETPAY${randomBytes(9).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12).toUpperCase().padEnd(12, '0')}`;
}

function unwrap(body: Record<string, unknown>): Record<string, unknown> {
  const inner = body.data;
  return inner && typeof inner === 'object' && !Array.isArray(inner) ? (inner as Record<string, unknown>) : body;
}

function describeBody(body: Record<string, unknown>): string {
  const err = (body.error ?? null) as Record<string, unknown> | null;
  if (err && typeof err.message === 'string') return err.message;
  if (typeof body.message === 'string') return body.message;
  try {
    return JSON.stringify(body).slice(0, 200);
  } catch {
    return 'unparseable response body';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
