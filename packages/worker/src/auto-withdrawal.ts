/**
 * Auto-withdrawal: the bit that runs the instant a collection succeeds.
 *
 * Shared between callback-worker.ts and status-poller.ts because a charge
 * can be resolved by EITHER path — a real callback, or the poller giving up
 * waiting for one — and both must queue the withdrawal identically. Writing
 * this twice is exactly how the two paths would drift.
 *
 * The actual sending of money is a separate concern, in
 * payout-dispatcher.ts. This file only ever inserts an `approved` payout row
 * with `scheduled_for` set in the future; it never talks to a gateway.
 */

import type { PayoutRepo, Mode } from '@primemarketpay/db';
import { resolveWithdrawalCommissionBps } from '@primemarketpay/db';

/**
 * Ghana (Africa/Accra) has run UTC+0 year-round since abolishing DST decades
 * ago, so "10pm Accra time" and "22:00 UTC" are the same instant with no
 * timezone-conversion step needed. `cutoffHourUtc` is still a parameter, not
 * a hardcoded 22, in case PrimeMarket Pay ever operates in a second timezone or the
 * business wants a different cutoff — see AUTO_WITHDRAWAL_CUTOFF_HOUR_UTC in
 * .env.example.
 */
export function nextPayoutCutoff(now: Date, cutoffHourUtc: number): Date {
  // The NEXT nightly cutoff: today's, if it is still ahead, otherwise
  // tomorrow's. The T+1 maturity hold (owner decision 2026-10-09 —
  // a charge settled today could only join TOMORROW's batch) was
  // removed 2026-10-14 when payouts became instant: a morning
  // collection now joins TONIGHT's batch.
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), cutoffHourUtc, 0, 0, 0));
  return now < today ? today : new Date(today.getTime() + 86_400_000);
}

export interface AutoWithdrawConfig {
  /** Combined-service job toggle: false = never queue auto-withdrawals. */
  readonly enabled?: boolean;
  readonly cutoffHourUtc: number;
  /**
   * Only the CAP is global config. The commission RATE is per merchant
   * and is resolved at queue time (admin override > merchant's requested
   * rate > admin-set platform rate — resolveWithdrawalCommissionBps), so it
   * cannot live on this env-built object. FEE_WITHDRAWAL_BPS used to set
   * a single global rate here; it no longer sets the rate anywhere.
   */
  readonly commission: { capMinor?: bigint | null };
}

export interface QueueOnSuccessInput {
  readonly merchantId: string;
  readonly chargeId: string;       // internal uuid
  readonly chargePublicId: string;
  readonly mode: Mode;
  /** What actually landed in merchant_payable for this charge: the settled amount minus every settlement deduction (the 3% per-deposit fee, any platform fee, any reserve). No commission is taken at settlement — the commission comes off this withdrawal itself, below. */
  readonly creditedMinor: bigint;
  readonly currency: string;
  readonly now?: Date;
}

/**
 * Never throws. A failure here must not undo or delay the collection itself
 * — the money is already correctly recorded in the ledger regardless of
 * whether this succeeds. Worst case on an error: the charge's proceeds sit
 * in the merchant's payable balance and go out on their next MANUAL
 * withdrawal or the next successful auto-withdrawal attempt instead — never
 * silently lost, just not yet queued.
 */
export async function queueAutoWithdrawalOnSuccess(
  payouts: PayoutRepo,
  cfg: AutoWithdrawConfig,
  input: QueueOnSuccessInput,
  log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void,
): Promise<void> {
  if (cfg.enabled === false) return;
  if (input.creditedMinor <= 0n) return; // nothing settled to this merchant on this entry (e.g. fee-only correction)

  try {
    const scheduledFor = nextPayoutCutoff(input.now ?? new Date(), cfg.cutoffHourUtc);
    // Per-merchant rate, resolved the same way the manual withdrawal
    // endpoint resolves it (override > requested > admin-set
    // platform rate, read fresh in withdrawalCommissionInputs) — an
    // auto-withdrawal must never be priced differently from a manual
    // one for the same merchant.
    const bps = resolveWithdrawalCommissionBps(
      await payouts.withdrawalCommissionInputs(input.merchantId),
    );
    const result = await payouts.queueAutoWithdrawal({
      merchantId: input.merchantId,
      chargeId: input.chargeId,
      chargePublicId: input.chargePublicId,
      mode: input.mode,
      grossMinor: input.creditedMinor,
      currency: input.currency,
      scheduledFor,
      commission: { bps, capMinor: cfg.commission.capMinor },
    });

    if (result.queued) {
      log('info', 'auto-withdrawal queued', {
        chargeId: input.chargePublicId,
        payoutId: result.publicId,
        netMinor: result.netMinor.toString(),
        scheduledFor: scheduledFor.toISOString(),
      });
    } else if (result.reason !== 'auto_withdraw_disabled' && result.reason !== 'already_queued') {
      // 'disabled' and 'already_queued' are routine and not worth a log line
      // on every single charge; everything else (no settlement account, over
      // the safety ceiling) is worth knowing about.
      log('warn', 'auto-withdrawal not queued', { chargeId: input.chargePublicId, reason: result.reason });
    }
  } catch (err) {
    log('error', 'auto-withdrawal queueing failed — proceeds remain in merchant_payable, unaffected', {
      chargeId: input.chargePublicId,
      error: String(err),
    });
  }
}

/** Reads AUTO_WITHDRAWAL_* from the environment. Returns null (feature off) if the provider key isn't set. */
function parseCapMinor(raw: string | undefined): bigint | null {
  if (!raw || raw.trim() === '') return null;
  try {
    const v = BigInt(raw.trim());
    if (v < 0n) throw new Error('negative');
    return v;
  } catch {
    console.error(`[worker] FEE_WITHDRAWAL_CAP_MINOR=${raw} is not a valid minor-unit amount — cap ignored`);
    return null;
  }
}

export function autoWithdrawConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AutoWithdrawConfig {
  return {
    enabled: env.AUTO_WITHDRAWAL_ENABLED !== 'false' && env.WORKER_AUTO_WITHDRAWAL !== 'false',
    cutoffHourUtc: Number(env.AUTO_WITHDRAWAL_CUTOFF_HOUR_UTC ?? 22),
    commission: {
      // The cap stays an env-configured platform-wide safety ceiling.
      // The rate is NOT read from env anymore (FEE_WITHDRAWAL_BPS is
      // retired): it is resolved per merchant at queue time.
      capMinor: parseCapMinor(env.FEE_WITHDRAWAL_CAP_MINOR),
    },
  };
}
