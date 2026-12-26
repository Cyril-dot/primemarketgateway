/**
 * Payout repository.
 *
 * Two jobs, both from migration 014:
 *
 *   1. queueAutoWithdrawal() — called right after a collection's ledger
 *      entry is written (see status-poller.ts and callback-worker.ts). Turns
 *      "this charge just succeeded" into a payout row, immediately, for a
 *      merchant who has opted in. The row is `approved` on arrival — nobody
 *      has to click anything — and `scheduled_for` holds it only until
 *      the next nightly cutoff (the T+1 maturity hold was removed
 *      2026-10-14 when payouts became instant), so "queued instantly,
 *      paid out at the next cutoff" is really just: insert now,
 *      dispatch shortly after.
 *
 *   2. findDueForDispatch() / mark*() — what packages/worker/src/
 *      payout-dispatcher.ts uses to actually send approved payouts to a
 *      gateway. This carries automated payouts only: rows stamped
 *      provider_key 'manual' are NEVER dispatched (2026-11-23) — the
 *      admin pays those manually outside PrimeMarket Pay and marks them paid,
 *      so findDueForDispatch excludes them outright and dispatchOne
 *      skips any that ever reaches it.
 */

import { randomUUID } from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { calculatePayoutSplit, type Mode, type SweepMode } from './payments-repo.js';
import { getCommissionRates } from './platform-settings.js';

/**
 * The mode gate for a sweep query: when the caller passes 'all' the
 * equality arm carries a valid enum member ('test') and the boolean
 * gate makes the predicate a tautology — 'all' itself is not an
 * api_mode value and must never be bound into a ::api_mode cast
 * (see payments-repo.ts findChargesToPoll). Single modes filter
 * exactly as before.
 */
function sweepModeGate(mode: SweepMode): { all: boolean; modeParam: Mode } {
  return { all: mode === 'all', modeParam: mode === 'all' ? 'test' : mode };
}

/**
 * True when a Postgres error is "column does not exist" (42703) —
 * the pre-migration signal for the dispatch-claim columns
 * (migration 038). Callers that meet it degrade to the old
 * behaviour instead of erroring; the migration, not the code, is
 * what is missing.
 */
function isMissingColumnError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: unknown }).code === '42703'
  );
}

/**
 * The status a payout shows to humans (owner order, 2026-11-27).
 *
 * A payout waiting on admin approval shows as `pending` EVERYWHERE —
 * merchant dashboard, admin queue, API status — never "awaiting
 * approval", never "has to be approved". The stored status stays
 * `requested` (fresh) or `pending_approval` (one of two dual
 * approvals recorded): the approve flow, the dispatcher and the
 * reservation queries are all keyed on those values. Only the
 * presentation changes, at the API boundary (me.ts + admin.ts).
 */
export function presentPayoutStatus(status: string): string {
  if (status === 'requested' || status === 'pending_approval') return 'pending';
  return status;
}

export interface AutoWithdrawSettings {
  enabled: boolean;
  minMinor: bigint;
  maxMinor: bigint | null;
  providerKey: string | null;
}

export interface SettlementDestination {
  kind: 'mobile_money' | 'bank';
  accountNumber: string;
  accountName: string;
  bankCode: string | null;
  network: string | null;
}

export interface QueueAutoWithdrawalInput {
  readonly merchantId: string;
  readonly chargeId: string;      // internal uuid, charges.id
  readonly chargePublicId: string;
  readonly mode: Mode;
  readonly grossMinor: bigint;    // what merchant_payable was credited for this charge
  readonly currency: string;
  /** When the payout unlocks for dispatch. Computed by the caller — see nextPayoutCutoff() in payout-dispatcher.ts. */
  readonly scheduledFor: Date;
  /** Withdrawal commission, same rate the manual /v1/me/payouts endpoint uses. */
  readonly commission: { bps: number; capMinor?: bigint | null };
}

export type QueueAutoWithdrawalResult =
  | { queued: true; payoutId: string; publicId: string; netMinor: bigint }
  | { queued: false; reason: 'auto_withdraw_disabled' | 'withdrawals_disabled' | 'below_minimum' | 'over_maximum' | 'no_settlement_account' | 'already_queued' | 'amount_not_positive' };

export interface MerchantNotificationInput {
  merchantId: string;
  kind: 'payout_approved' | 'payout_rejected' | 'payout_paid' | 'payout_failed' | 'payout_unknown' | 'number_blocked';
  title: string;
  body: string;
  payoutPublicId?: string | null;
}

/** "GHS 450.00" from minor units, for notification copy. */
export function fmtMinor(minor: bigint, currency: string): string {
  const abs = minor < 0n ? -minor : minor;
  return `${currency} ${(abs / 100n).toString()}.${String(abs % 100n).padStart(2, '0')}`;
}

/**
 * Write a per-merchant alert (migration 018). BEST-EFFORT by
 * contract: every caller is moving money, and an alert must never
 * be able to break the movement it describes — failures (the
 * table not migrated yet, a transient DB error) are swallowed.
 */
export async function insertMerchantNotification(
  sql: NeonQueryFunction<false, false>,
  input: MerchantNotificationInput,
): Promise<void> {
  try {
    await sql`
      INSERT INTO merchant_notifications (merchant_id, kind, title, body, payout_public_id)
      VALUES (${input.merchantId}::uuid, ${input.kind}, ${input.title}, ${input.body}, ${input.payoutPublicId ?? null})
    `;
  } catch {
    // Deliberately silent — see the contract above.
  }
}

export interface DispatchablePayout {
  id: string;
  publicId: string;
  /** Null for admin direct withdrawals (source 'admin_withdrawal',
   * owner order 2026-11-28): no merchant is involved, the float
   * funds it. Every consumer must tolerate null — the dispatcher
   * debits platform equity for these rows, never a merchant
   * account, and no merchant notification is ever sent for them. */
  merchantId: string | null;
  mode: Mode;
  amountMinor: bigint;
  netMinor: bigint;
  currency: string;
  source: 'merchant_requested' | 'auto_withdrawal' | 'payout_account' | 'admin_withdrawal';
  destination: SettlementDestination;
  providerKey: string | null;
  /** Admin-supplied narration for the disbursement (migration
   * 041); null on every older row and on rows the caller did not
   * narrate. The dispatcher prefers it over the source-derived
   * default. */
  narration?: string | null;
  /**
   * The row's status as fetched (findDueForDispatch populates it).
   * The dispatcher's first guard: only a dispatchable status
   * (approved / requested / pending_approval) is ever sent. A row
   * that already moved — processing, unknown, paid, failed — is
   * refused, never re-sent. Optional because direct callers
   * (the in-request instant dispatch builds the object from the
   * fresh INSERT) and older test fakes predate it; absent, the
   * dispatch claim below is the enforcement instead.
   */
  status?: 'requested' | 'pending_approval' | 'approved' | 'processing' | 'unknown' | 'paid' | 'failed' | 'rejected' | 'awaiting_code';
  /**
   * The gateway's own reference for a disbursement already
   * accepted (findDueForDispatch populates it). A row carrying one
   * was already sent — the dispatcher refuses it outright and
   * pollProcessing owns it from here. Optional for the same
   * reason as status.
   */
  providerRef?: string | null;
  /**
   * The provider send fee stamped on this payout (migration 027),
   * in minor units. Historical rows may carry a stamped fee from
   * a removed rail; Paystack rows are null (its fee is reported
   * at settlement, never pre-deducted).
   */
  providerFeeMinor: bigint | null;
  dispatchAttempts: number;
}

interface DispatchableRow {
  id: string; public_id: string; merchant_id: string | null; mode: Mode;
  amount_minor: string; net_minor: string; currency: string;
  source: 'merchant_requested' | 'auto_withdrawal' | 'payout_account' | 'admin_withdrawal';
  destination_kind: string; destination_account: string; destination_name: string;
  destination_network: string | null; provider_key: string | null;
  provider_fee_minor?: string | null; provider_ref?: string;
  narration?: string | null;
  status?: string;
  dispatch_attempts: number;
}

function mapDispatchable(r: DispatchableRow): DispatchablePayout {
  return {
    id: r.id,
    publicId: r.public_id,
    merchantId: r.merchant_id,
    mode: r.mode,
    amountMinor: BigInt(r.amount_minor),
    netMinor: BigInt(r.net_minor),
    currency: r.currency,
    source: r.source,
    destination: {
      kind: r.destination_kind as 'mobile_money' | 'bank',
      accountNumber: r.destination_account,
      accountName: r.destination_name,
      bankCode: r.destination_kind === 'bank' ? r.destination_network : null,
      network: r.destination_kind === 'mobile_money' ? r.destination_network : null,
    },
    providerKey: r.provider_key,
    status: r.status as DispatchablePayout['status'],
    providerRef: r.provider_ref ?? null,
    narration: r.narration ?? null,
    providerFeeMinor: r.provider_fee_minor != null ? BigInt(r.provider_fee_minor) : null,
    dispatchAttempts: r.dispatch_attempts,
  };
}

export class PayoutRepo {
  constructor(private readonly sql: NeonQueryFunction<false, false>) {}

  async getAutoWithdrawSettings(merchantId: string): Promise<AutoWithdrawSettings> {
    const [row] = (await this.sql`
      SELECT auto_withdraw_enabled, auto_withdraw_min_minor::text AS min_minor,
             auto_withdraw_max_minor::text AS max_minor, auto_withdraw_provider_key
      FROM merchants WHERE id = ${merchantId}::uuid
    `) as unknown as Array<{
      auto_withdraw_enabled: boolean;
      min_minor: string;
      max_minor: string | null;
      auto_withdraw_provider_key: string | null;
    }>;

    if (!row) {
      return { enabled: false, minMinor: 0n, maxMinor: null, providerKey: 'paystack' };
    }
    return {
      enabled: row.auto_withdraw_enabled,
      minMinor: BigInt(row.min_minor),
      maxMinor: row.max_minor == null ? null : BigInt(row.max_minor),
      // Paystack is the only gateway (2026-12-26): a saved legacy
      // auto-withdraw provider heals to Paystack on read — no SQL
      // needed, and new auto-withdrawals stamp 'paystack'.
      // (Migration 046 also rewrites the stored value.)
      providerKey: 'paystack',
    };
  }

  /**
   * The two rate inputs for this merchant's withdrawal commission, fed
   * into resolveWithdrawalCommissionBps() (payments-repo.ts):
   *
   *   - overrideBps: the admin-set per-merchant override (migration
   *     015). FINAL when present.
   *   - requestedBps: the rate the merchant asked for on the
   *     application that created them (migration 019), if any.
   *
   * Both NULL is normal — most merchants never asked and were never
   * overridden — and resolves to the platform default. The requested
   * lookup tolerates a pre-019 database (column missing) by reporting
   * NULL rather than failing the withdrawal over a missing nicety.
   */
  async withdrawalCommissionInputs(
    merchantId: string,
  ): Promise<{ overrideBps: number | null; requestedBps: number | null; platformBps: number }> {
    const [m] = (await this.sql`
      SELECT fee_akwapay_bps_override FROM merchants WHERE id = ${merchantId}::uuid
    `) as unknown as Array<{ fee_akwapay_bps_override: number | null }>;

    let requestedBps: number | null = null;
    try {
      const [a] = (await this.sql`
        SELECT requested_commission_bps FROM merchant_applications
        WHERE merchant_id = ${merchantId}::uuid
        ORDER BY created_at DESC LIMIT 1
      `) as unknown as Array<{ requested_commission_bps: number | null }>;
      requestedBps = a?.requested_commission_bps ?? null;
    } catch { /* pre-migration-019 database — no request on file */ }

    // The admin-set platform rate (migration 044), read fresh at
    // queue time — the floor of the resolution order. Fail-soft to
    // the 5% default inside getCommissionRates.
    const platformBps = (await getCommissionRates(this.sql)).withdrawalCommissionBps;
    return { overrideBps: m?.fee_akwapay_bps_override ?? null, requestedBps, platformBps };
  }

  async setAutoWithdrawSettings(
    merchantId: string,
    patch: { enabled?: boolean; minMinor?: bigint; maxMinor?: bigint | null; providerKey?: string | null },
  ): Promise<void> {
    await this.sql`
      UPDATE merchants SET
        auto_withdraw_enabled = COALESCE(${patch.enabled ?? null}, auto_withdraw_enabled),
        auto_withdraw_min_minor = COALESCE(${patch.minMinor?.toString() ?? null}::bigint, auto_withdraw_min_minor),
        auto_withdraw_max_minor = CASE WHEN ${patch.maxMinor === undefined} THEN auto_withdraw_max_minor ELSE ${patch.maxMinor?.toString() ?? null}::bigint END,
        auto_withdraw_provider_key = CASE WHEN ${patch.providerKey === undefined} THEN auto_withdraw_provider_key ELSE 'paystack' END
      WHERE id = ${merchantId}::uuid
    `;
  }

  /**
   * Resolves the merchant's primary, verified settlement account — never a
   * value the caller supplies. That is the entire reason auto-withdrawal is
   * allowed to skip the human dual-control step (see migration 014): the
   * destination cannot be redirected by anything in the request path.
   */
  private async primarySettlementAccount(merchantId: string): Promise<SettlementDestination | null> {
    const [row] = (await this.sql`
      SELECT kind, account_number, account_name, bank_code, network
      FROM settlement_accounts
      WHERE merchant_id = ${merchantId}::uuid AND is_primary = true AND verified = true
      LIMIT 1
    `) as unknown as Array<{
      kind: string; account_number: string; account_name: string;
      bank_code: string | null; network: string | null;
    }>;
    if (!row) return null;
    return {
      kind: row.kind as 'mobile_money' | 'bank',
      accountNumber: row.account_number,
      accountName: row.account_name,
      bankCode: row.bank_code,
      network: row.network,
    };
  }

  /**
   * Insert an auto-withdrawal payout for a just-succeeded charge, or explain
   * why it didn't queue one. Idempotent: `payouts_one_per_charge` means a
   * second call for the same charge (poller and callback worker racing to
   * resolve the same charge is a normal, expected race) inserts nothing and
   * this returns `already_queued` rather than erroring.
   */
  async queueAutoWithdrawal(input: QueueAutoWithdrawalInput): Promise<QueueAutoWithdrawalResult> {
    const settings = await this.getAutoWithdrawSettings(input.merchantId);
    if (!settings.enabled) return { queued: false, reason: 'auto_withdraw_disabled' };

    // Platform-wide withdrawals pause (admin console, migration
    // 017): while it is on, automated withdrawals queue nothing —
    // the charge still settles to the merchant's payable balance
    // and can be withdrawn manually once withdrawals reopen.
    const [ps] = (await this.sql`
      SELECT withdrawals_enabled FROM platform_settings LIMIT 1
    `) as unknown as Array<{ withdrawals_enabled: boolean }>;
    if (ps && !ps.withdrawals_enabled) return { queued: false, reason: 'withdrawals_disabled' };
    if (input.grossMinor <= 0n) return { queued: false, reason: 'amount_not_positive' };
    if (input.grossMinor < settings.minMinor) return { queued: false, reason: 'below_minimum' };
    if (settings.maxMinor != null && input.grossMinor > settings.maxMinor) {
      return { queued: false, reason: 'over_maximum' };
    }

    const destination = await this.primarySettlementAccount(input.merchantId);
    if (!destination) return { queued: false, reason: 'no_settlement_account' };

    // The payout deduction: withdrawal commission at the resolved
    // rate PLUS the admin-set platform fee (default 2%, migration
    // 044), forced on every payout since 2026-10-15 (owner
    // decision) — calculatePayoutSplit is the one place that math
    // lives, shared with the manual /v1/me/payouts path. The rate
    // is read fresh here, at payout creation, and the split is
    // stamped on the row — a later rate change never reprices it.
    // commission_minor stores the TOTAL.
    const rates = await getCommissionRates(this.sql);
    let split: ReturnType<typeof calculatePayoutSplit>;
    try {
      split = calculatePayoutSplit(input.grossMinor, {
        bps: input.commission.bps,
        capMinor: input.commission.capMinor ?? null,
        platformFeeBps: rates.payoutPlatformFeeBps,
      });
    } catch {
      return { queued: false, reason: 'amount_not_positive' };
    }
    const commissionMinor = split.totalFeeMinor;
    const netMinor = split.netMinor;

    const id = randomUUID();
    const publicId = `po_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    const inserted = (await this.sql`
      INSERT INTO payouts (
        id, public_id, merchant_id, mode, amount_minor, currency, status,
        destination_kind, destination_account, destination_name, destination_network,
        commission_minor, net_minor, source, charge_id, scheduled_for, provider_key
      )
      VALUES (
        ${id}::uuid, ${publicId}, ${input.merchantId}::uuid, ${input.mode}::api_mode,
        ${input.grossMinor.toString()}::bigint, ${input.currency}, 'approved'::payout_status,
        ${destination.kind}, ${destination.accountNumber}, ${destination.accountName}, ${destination.network},
        ${commissionMinor.toString()}::bigint, ${netMinor.toString()}::bigint,
        'auto_withdrawal', ${input.chargeId}::uuid, ${input.scheduledFor.toISOString()}::timestamptz,
        ${settings.providerKey}
      )
      ON CONFLICT (charge_id) WHERE charge_id IS NOT NULL DO NOTHING
      RETURNING id
    `) as unknown as Array<{ id: string }>;

    if (inserted.length === 0) return { queued: false, reason: 'already_queued' };

    // Approved directly, with no rows in payout_approvals — the
    // amount-approval step was removed (owner order, 2026-11-27),
    // so every payout is created approved and dispatched, at any
    // amount, with no human gate in between.
    return { queued: true, payoutId: id, publicId, netMinor };
  }

  /* ---------------------------------------------------------------- *
   * Dispatch — used by payout-dispatcher.ts
   * ---------------------------------------------------------------- */

  /**
   * Payouts ready to send: `approved` rows whose `scheduled_for`
   * is either NULL (dispatch as soon as approved) or in the past
   * (an auto-withdrawal that has crossed its nightly cutoff) —
   * PLUS `requested` / `pending_approval` rows parked by the
   * ≥ GH₵1,000 approval lock (owner order, 2026-11-27 — the lock
   * is REMOVED, so no new row parks there, but the ones already
   * waiting must be DISPATCHED, not left pending: the sweep picks
   * them up and sends them under the new rule). Rows stamped
   * provider_key 'manual' are NEVER returned (2026-11-23): the
   * admin pays those manually outside PrimeMarket Pay and marks them
   * paid — they must not reach the dispatcher at all. IS
   * DISTINCT FROM (not !=) so unpinned rows, whose provider_key
   * is NULL, still qualify.
   */
  async findDueForDispatch(mode: SweepMode, limit = 25): Promise<DispatchablePayout[]> {
    const gate = sweepModeGate(mode);
    // provider_fee_minor arrives with migration 027; until it runs,
    // the with-fee select throws and we fall back to the plain one
    // (fee reads as null — the dispatcher then computes it live).
    try {
      const rows = (await this.sql`
        SELECT id, public_id, merchant_id, mode, amount_minor::text AS amount_minor,
               net_minor::text AS net_minor, currency, source, status::text AS status,
               destination_kind, destination_account, destination_name, destination_network,
               provider_key, provider_ref, provider_fee_minor::text AS provider_fee_minor, narration, dispatch_attempts
        FROM payouts
        WHERE (${gate.all}::boolean OR mode = ${gate.modeParam}::api_mode)
          AND status IN ('approved', 'requested', 'pending_approval')
          AND (scheduled_for IS NULL OR scheduled_for <= now())
          AND provider_key IS DISTINCT FROM 'manual'
        ORDER BY scheduled_for NULLS FIRST, requested_at
        LIMIT ${limit}
      `) as unknown as DispatchableRow[];
      return rows.map(mapDispatchable);
    } catch {
      const rows = (await this.sql`
        SELECT id, public_id, merchant_id, mode, amount_minor::text AS amount_minor,
               net_minor::text AS net_minor, currency, source, status::text AS status,
               destination_kind, destination_account, destination_name, destination_network,
               provider_key, provider_ref, dispatch_attempts
        FROM payouts
        WHERE (${gate.all}::boolean OR mode = ${gate.modeParam}::api_mode)
          AND status IN ('approved', 'requested', 'pending_approval')
          AND (scheduled_for IS NULL OR scheduled_for <= now())
          AND provider_key IS DISTINCT FROM 'manual'
        ORDER BY scheduled_for NULLS FIRST, requested_at
        LIMIT ${limit}
      `) as unknown as DispatchableRow[];
      return rows.map(mapDispatchable);
    }
  }

  /**
   * Daily dispatch cap support (2026-10-30): how many distinct payouts
   * have had a dispatch attempt stamped today. last_dispatched_at is
   * stamped on EVERY attempt (markProcessing + recordDispatchAttemptFailed),
   * so this counts distinct payouts attempted, not raw provider requests —
   * a payout retried three times today still counts once. That
   * undercounts against a per-request daily quota, so the cap
   * is a soft guard, not an exact meter; the stop-on-429 sweep
   * behaviour is what catches the quota actually running out. Ghana
   * is UTC+0 year-round, so the caller passes a UTC-midnight date.
   */
  async countDispatchedSince(mode: SweepMode, since: Date): Promise<number> {
    const gate = sweepModeGate(mode);
    const [row] = (await this.sql`
      SELECT COUNT(*)::text AS n
      FROM payouts
      WHERE (${gate.all}::boolean OR mode = ${gate.modeParam}::api_mode)
        AND last_dispatched_at >= ${since.toISOString()}::timestamptz
    `) as unknown as Array<{ n: string }>;
    return row ? Number.parseInt(row.n, 10) || 0 : 0;
  }

  /**
   * Payouts the gateway accepted but has not yet finally resolved —
   * PLUS `unknown` rows that carry a provider reference (owner
   * order, 2026-11-27, refined: timeout / unknown is not a failure,
   * it must KEEP being re-queried, never marked failed). An unknown
   * row WITH a reference was accepted once (markProcessing stamped
   * the ref), so its outcome can still be read from the gateway;
   * an unknown row WITHOUT a reference (an initiate that timed out
   * before any reference existed) has nothing to query and waits
   * for the admin to resolve it after checking the gateway.
   */
  async findProcessing(mode: SweepMode, limit = 25): Promise<Array<DispatchablePayout & { providerRef: string }>> {
    const gate = sweepModeGate(mode);
    let rows: DispatchableRow[];
    try {
      rows = (await this.sql`
        SELECT id, public_id, merchant_id, mode, amount_minor::text AS amount_minor,
               net_minor::text AS net_minor, currency, source,
               destination_kind, destination_account, destination_name, destination_network,
               provider_key, provider_ref, provider_fee_minor::text AS provider_fee_minor, narration, dispatch_attempts
        FROM payouts
        WHERE (${gate.all}::boolean OR mode = ${gate.modeParam}::api_mode)
          AND status IN ('processing', 'unknown')
          AND provider_ref IS NOT NULL
        ORDER BY last_dispatched_at ASC NULLS LAST
        LIMIT ${limit}
      `) as unknown as DispatchableRow[];
    } catch {
      rows = (await this.sql`
        SELECT id, public_id, merchant_id, mode, amount_minor::text AS amount_minor,
               net_minor::text AS net_minor, currency, source,
               destination_kind, destination_account, destination_name, destination_network,
               provider_key, provider_ref, dispatch_attempts
        FROM payouts
        WHERE (${gate.all}::boolean OR mode = ${gate.modeParam}::api_mode)
          AND status IN ('processing', 'unknown')
          AND provider_ref IS NOT NULL
        ORDER BY last_dispatched_at ASC NULLS LAST
        LIMIT ${limit}
      `) as unknown as DispatchableRow[];
    }
    return rows.map((r) => ({ ...mapDispatchable(r), providerRef: r.provider_ref as string }));
  }

  /**
   * Stamp the provider send fee actually charged for a payout
   * (migration 027). Best-effort by contract: the dispatcher calls
   * this AFTER the send and the ledger write, and a failure here
   * (e.g. pre-migration) must never lose track of a sent payout —
   * the caller logs and moves on; the fee can be recomputed from
   * the recorded provider + net amount.
   */
  async recordProviderFee(payoutId: string, providerFeeMinor: bigint): Promise<void> {
    await this.sql`
      UPDATE payouts
      SET provider_fee_minor = ${providerFeeMinor.toString()}::bigint
      WHERE id = ${payoutId}::uuid
    `;
  }

  /**
   * Two-strike record for a terminal dispatch refusal (owner order,
   * 2026-11-27, refined: one failed sweep never marks a payout
   * failed — the next sweep checks again, and only the SAME error
   * twice running flips it to `failed`).
   *
   * Stamps the attempt and the reason like
   * recordDispatchAttemptFailed, and counts consecutive failures
   * with the same error code: same code as last time → +1, a
   * different code → back to 1 (a new error gets its own first
   * strike). Returns the strike count. The dispatcher marks the
   * payout failed only when the count reaches 2.
   *
   * Timeout / unknown outcomes must NEVER call this — they are not
   * errors for this rule. Transient (429 / 5xx) failures do not call
   * it either; they defer and retry. Only a definitive provider
   * refusal lands here.
   */
  async recordTerminalDispatchFailure(payoutId: string, reason: string, code: string): Promise<number> {
    const [row] = (await this.sql`
      UPDATE payouts
      SET dispatch_attempts = dispatch_attempts + 1, last_dispatched_at = now(),
          failure_reason = ${reason},
          last_dispatch_error_code = ${code},
          consecutive_dispatch_failures = CASE WHEN last_dispatch_error_code = ${code} THEN consecutive_dispatch_failures + 1 ELSE 1 END
      WHERE id = ${payoutId}::uuid
      RETURNING consecutive_dispatch_failures AS strikes
    `) as unknown as Array<{ strikes: string }>;
    return row ? Number.parseInt(row.strikes, 10) || 1 : 1;
  }

  async markProcessing(payoutId: string, providerKey: string, providerRef: string): Promise<boolean> {
    // Conditional on the payout still being dispatchable: the
    // dispatcher holds the dispatch claim (migration 038) while it
    // calls the provider, so a second dispatcher cannot be here —
    // but if the claim ever fails to protect (pre-migration), this
    // is the second layer: only the first markProcessing wins, and
    // the loser must NOT write the ledger entry (the winner owns
    // it; the idempotency key would dedupe it anyway, but the loser
    // writing it would also stamp its own provider ref over the
    // winner's). Returns false when the row already moved.
    //
    // Since migration 040 this is the UNCLAIMED fallback path: the
    // claimed flow flips the row to `processing` in claimDispatch
    // and stamps the reference with recordDispatchAccepted instead.
    // markProcessing stays for a pre-migration database, where the
    // claim returns 'unavailable' and dispatchOne proceeds exactly
    // as it did before the claim existed.
    const won = (await this.sql`
      UPDATE payouts
      SET status = 'processing'::payout_status, provider_key = ${providerKey}, provider_ref = ${providerRef},
          dispatch_attempts = dispatch_attempts + 1, last_dispatched_at = now(),
          failure_reason = NULL,
          last_dispatch_error_code = NULL, consecutive_dispatch_failures = 0
      WHERE id = ${payoutId}::uuid
        AND status IN ('approved'::payout_status, 'requested'::payout_status, 'pending_approval'::payout_status)
      RETURNING id
    `) as unknown as Array<{ id: string }>;
    return won.length > 0;
  }

  /**
   * Dispatch claim (migrations 038 + 040) — THE double-send block.
   *
   * One atomic UPDATE does three things in the same step: it flips
   * the row from a dispatchable status to `processing`, it stamps
   * the lease (dispatch_claimed_at + token, `leaseSeconds` default
   * 300 — a provider call takes seconds), and it stamps the
   * attempt (last_dispatched_at). Only the first caller wins: the
   * WHERE requires a dispatchable status AND a free lease, so two
   * dispatchers racing the same payout — the 60s sweep and the
   * in-request instant dispatch, or two sweeps — cannot both hold
   * it. The winner calls the provider; every other caller sees
   * 'held' and skips the row.
   *
   * The status flip is the point (owner order, 2026-11-27): while
   * the row is `processing`, findDueForDispatch cannot return it,
   * so no other path can even see it as due. The provider call
   * happens AFTER the flip, which is why the flip is releasable:
   * releaseDispatch flips it back to 'approved' when the provider
   * definitively refused before any money moved (terminal strike
   * 1) or refused transiently (429 / 5xx) — the row returns to
   * exactly the state it was in, due for the next sweep.
   *
   * The claim is the only thing stopping two sends: the gateway
   * cannot dedupe for us. A
   * timed-out send is therefore never re-issued — the row goes to
   * `unknown`, where pollProcessing re-queries it by provider_ref,
   * and a row with no reference at all waits for a human (see
   * findStrandedDispatches).
   *
   * Returns 'unavailable' when the claim columns do not exist yet
   * (migration 038 not run) — the caller then proceeds unclaimed,
   * exactly as before, and logs a warning naming the migration.
   * For a requested / pending_approval row on a pre-040 database
   * the UPDATE throws check_violation (the trigger still forbids
   * those statuses -> processing) — the caller treats any throw
   * the same way: unclaimed fallback, loud log.
   */
  async claimDispatch(payoutId: string, token: string, leaseSeconds = 300): Promise<'claimed' | 'held' | 'unavailable'> {
    try {
      const rows = (await this.sql`
        UPDATE payouts
        SET status = 'processing'::payout_status,
            dispatch_claimed_at = now(), dispatch_claim_token = ${token},
            last_dispatched_at = now()
        WHERE id = ${payoutId}::uuid
          AND status IN ('approved'::payout_status, 'requested'::payout_status, 'pending_approval'::payout_status)
          AND (dispatch_claimed_at IS NULL OR dispatch_claimed_at < now() - (${leaseSeconds}::int * INTERVAL '1 second'))
        RETURNING id
      `) as unknown as Array<{ id: string }>;
      return rows.length > 0 ? 'claimed' : 'held';
    } catch (err) {
      if (isMissingColumnError(err)) return 'unavailable';
      throw err;
    }
  }

  /**
   * Release a dispatch claim: flip the row back to `approved` and
   * clear the lease. Only the holder's own token releases, only
   * while the row is still `processing`, and only while it carries
   * NO provider_ref — a disbursement the gateway accepted can
   * never be released back to dispatchable. Used when the provider
   * refused before any money moved (terminal strike 1, transient
   * 429 / 5xx): the payout returns to exactly the state it was in.
   *
   * Needs migration 040 (processing -> approved was illegal before
   * it): on a pre-040 database the UPDATE throws check_violation
   * and the caller falls back to marking the row `unknown` instead
   * — safe (never re-sent), but the two-strike auto-retry waits on
   * the migration. Returns false when the row had already moved
   * (or the claim columns do not exist yet).
   */
  async releaseDispatch(payoutId: string, token: string): Promise<boolean> {
    try {
      const rows = (await this.sql`
        UPDATE payouts
        SET status = 'approved'::payout_status,
            dispatch_claimed_at = NULL, dispatch_claim_token = NULL
        WHERE id = ${payoutId}::uuid
          AND dispatch_claim_token = ${token}
          AND status = 'processing'::payout_status
          AND provider_ref IS NULL
        RETURNING id
      `) as unknown as Array<{ id: string }>;
      return rows.length > 0;
    } catch (err) {
      if (isMissingColumnError(err)) return false;
      throw err;
    }
  }

  /**
   * Stamp the gateway's reference on a claimed (processing) row
   * after the provider accepted the disbursement. Conditional on
   * the row still being `processing` with NO reference yet: the
   * first acceptance wins, and a second acceptance — a retried
   * provider call, a racing dispatcher — cannot overwrite the
   * winner's reference. Returns false when the row had already
   * moved (an admin marked it paid mid-flight, pollProcessing
   * resolved it): the caller then writes NO ledger entry, the
   * winner owns the rest.
   */
  async recordDispatchAccepted(payoutId: string, providerKey: string, providerRef: string): Promise<boolean> {
    const won = (await this.sql`
      UPDATE payouts
      SET provider_key = ${providerKey}, provider_ref = ${providerRef},
          dispatch_attempts = dispatch_attempts + 1,
          failure_reason = NULL,
          last_dispatch_error_code = NULL, consecutive_dispatch_failures = 0
      WHERE id = ${payoutId}::uuid
        AND status = 'processing'::payout_status
        AND provider_ref IS NULL
      RETURNING id
    `) as unknown as Array<{ id: string }>;
    return won.length > 0;
  }

  /**
   * Payouts the dispatcher claimed but never resolved: `processing`
   * with NO provider reference and a claim older than
   * `olderThanMinutes` (default 10 — the lease is 5 minutes and a
   * provider call times out in 15 seconds, so a claim this old
   * means the process died between the claim and the provider call,
   * or between acceptance and the reference stamp). These rows are
   * invisible to findProcessing (it requires a reference) and to
   * findDueForDispatch (they are not dispatchable) — without this
   * they would sit `processing` forever. pollProcessing marks them
   * `unknown`: the outcome is genuinely unknown (the disbursement
   * may have gone out), so they are NEVER re-sent — a human
   * resolves them after checking the gateway.
   *
   * Only dispatcher-claimed rows qualify (dispatch_claimed_at IS
   * NOT NULL): the ops portal loop also parks rows at `processing`
   * with no reference (begin), and those belong to the admin's
   * manual transfer, not to this recovery.
   */
  async findStrandedDispatches(mode: SweepMode, olderThanMinutes = 10): Promise<Array<DispatchablePayout & { claimedAt: Date }>> {
    const gate = sweepModeGate(mode);
    let rows: Array<DispatchableRow & { dispatch_claimed_at: string }>;
    try {
      rows = (await this.sql`
        SELECT id, public_id, merchant_id, mode, amount_minor::text AS amount_minor,
               net_minor::text AS net_minor, currency, source,
               destination_kind, destination_account, destination_name, destination_network,
               provider_key, provider_fee_minor::text AS provider_fee_minor, dispatch_attempts,
               dispatch_claimed_at
        FROM payouts
        WHERE (${gate.all}::boolean OR mode = ${gate.modeParam}::api_mode)
          AND status = 'processing'::payout_status
          AND provider_ref IS NULL
          AND dispatch_claimed_at IS NOT NULL
          AND dispatch_claimed_at < now() - (${olderThanMinutes}::int * INTERVAL '1 minute')
        ORDER BY dispatch_claimed_at ASC
        LIMIT 25
      `) as unknown as Array<DispatchableRow & { dispatch_claimed_at: string }>;
    } catch (err) {
      if (isMissingColumnError(err)) return [];
      throw err;
    }
    return rows.map((r) => ({ ...mapDispatchable(r), claimedAt: new Date(r.dispatch_claimed_at) }));
  }

  /** Release a dispatch lease — only the holder's own token clears it. */
  async releaseDispatchClaim(payoutId: string, token: string): Promise<void> {
    try {
      await this.sql`
        UPDATE payouts
        SET dispatch_claimed_at = NULL, dispatch_claim_token = NULL
        WHERE id = ${payoutId}::uuid AND dispatch_claim_token = ${token}
      `;
    } catch (err) {
      if (isMissingColumnError(err)) return;
      throw err;
    }
  }

  /** Send attempt itself failed (network error, rejected before a provider_ref existed) — stay `approved` so the next sweep retries. */
  async recordDispatchAttemptFailed(payoutId: string, reason: string): Promise<void> {
    await this.sql`
      UPDATE payouts
      SET dispatch_attempts = dispatch_attempts + 1, last_dispatched_at = now(),
          failure_reason = ${reason}
      WHERE id = ${payoutId}::uuid
    `;
  }

  /**
   * Rate-limit backoff (2026-10-26): push a payout's `scheduled_for` into
   * the future so the next sweep does NOT pick it up immediately. A 429
   * rejection means the provider refused the request before processing it
   * (nothing left), so the payout is safe to retry — but only after the
   * throttle window passes. Without this, a 429'd payout stays due and
   * the next sweep fires it straight back into the same throttle,
   * flapping 429 → sweep → 429. No migration: `scheduled_for` already
   * exists (migration 014); this only updates it. The payout stays
   * `approved` throughout — deferral is a delay, not a status change.
   */
  async deferDispatch(payoutId: string, until: Date): Promise<void> {
    await this.sql`
      UPDATE payouts
      SET scheduled_for = ${until.toISOString()}::timestamptz
      WHERE id = ${payoutId}::uuid
    `;
  }

  /** The payout row's alertable facts, read before a terminal update.
   * merchant_id is null for admin direct withdrawals — callers must
   * not notify a merchant that does not exist for the row. */
  private async payoutFacts(payoutId: string) {
    const [row] = (await this.sql`
      SELECT merchant_id::text AS merchant_id, public_id, source,
             COALESCE(net_minor, amount_minor)::text AS net, currency
      FROM payouts WHERE id = ${payoutId}::uuid
    `) as unknown as Array<{ merchant_id: string | null; public_id: string; source: string; net: string; currency: string }>;
    return row ?? null;
  }

  /**
   * Mark a payout paid. Conditional on the payout still being
   * `processing` or `unknown`: the reversal's mirror — only the
   * resolver that actually moved the row may notify, so two
   * concurrent pollProcessing runs resolving the same payout do
   * not send the merchant two "paid" notices. Returns false when
   * the row had already moved (already paid / already failed).
   */
  async markPaid(payoutId: string): Promise<boolean> {
    const facts = await this.payoutFacts(payoutId);
    const won = (await this.sql`
      UPDATE payouts SET status = 'paid'::payout_status, completed_at = now(), failure_reason = NULL
      WHERE id = ${payoutId}::uuid AND status IN ('processing'::payout_status, 'unknown'::payout_status)
      RETURNING id
    `) as unknown as Array<{ id: string }>;
    if (won.length === 0) return false;
    // No merchant to tell for an admin direct withdrawal (no
    // merchant_id on the row) — the admin sees it on the admin
    // payouts page. A notification to a null merchant would be a
    // meaningless row, so it is skipped, not attempted.
    if (facts && facts.merchant_id) {
      const fromPayoutAccount = facts.source === 'payout_account';
      await insertMerchantNotification(this.sql, {
        merchantId: facts.merchant_id,
        kind: 'payout_paid',
        title: fromPayoutAccount ? 'Disbursement sent' : 'Withdrawal paid',
        body: fromPayoutAccount
          ? `${fmtMinor(BigInt(facts.net), facts.currency)} has been sent to your mobile money. Reference ${facts.public_id}.`
          : `${fmtMinor(BigInt(facts.net), facts.currency)} has been sent to your payout account. Reference ${facts.public_id}.`,
        payoutPublicId: facts.public_id,
      });
    }
    return true;
  }

  /**
   * The merchant-facing 'this payout failed' notice, shared by the two
   * failed paths. `beforeDispatch` is the 2026-11-27 owner rule: the
   * provider refused BEFORE the disbursement was accepted, so no
   * ledger debit ever happened — the copy says so honestly ("no money
   * left your account") instead of claiming an amount was returned.
   * The post-dispatch copy (failPayout) keeps saying the amount is
   * back, because there the initiation entry really was reversed.
   */
  private async notifyPayoutFailed(
    facts: { merchant_id: string | null; public_id: string; source: string; net: string; currency: string },
    reason: string,
    beforeDispatch: boolean,
  ): Promise<void> {
    // Admin direct withdrawals have no merchant to tell.
    if (!facts.merchant_id) return;
    const fromPayoutAccount = facts.source === 'payout_account';
    await insertMerchantNotification(this.sql, {
      merchantId: facts.merchant_id,
      kind: 'payout_failed',
      title: fromPayoutAccount ? 'Disbursement failed' : 'Withdrawal failed',
      body: fromPayoutAccount
        ? beforeDispatch
          ? `Your disbursement of ${fmtMinor(BigInt(facts.net), facts.currency)} could not be sent (${reason}). No money left your payout account — check the details and try again.`
          : `Your disbursement of ${fmtMinor(BigInt(facts.net), facts.currency)} could not be completed (${reason}). The amount is back in your payout account — see Settlements for details.`
        : beforeDispatch
          ? `Your withdrawal of ${fmtMinor(BigInt(facts.net), facts.currency)} could not be sent (${reason}). No money left your balance — check the details and try again.`
          : `Your withdrawal of ${fmtMinor(BigInt(facts.net), facts.currency)} could not be completed (${reason}). The amount has been returned to your balance — see Settlements for details.`,
      payoutPublicId: facts.public_id,
    });
  }

  /**
   * Mark a payout failed after the gateway accepted it. Conditional
   * on the payout still being `processing` or `unknown` — this is
   * the exactly-once block for the ledger reversal in failPayout:
   * two concurrent pollProcessing runs resolving the same payout
   * both call markFailed, but only the winner flips the row, and
   * only the winner writes the reversal (the loser gets false and
   * writes nothing). Without the condition, the reversal's safety
   * rested entirely on both readers seeing the same
   * dispatchAttempts value in the idempotency key — one increment
   * apart and the merchant would be credited twice. Returns false
   * when the row had already moved.
   */
  async markFailed(payoutId: string, reason: string): Promise<boolean> {
    const facts = await this.payoutFacts(payoutId);
    const won = (await this.sql`
      UPDATE payouts SET status = 'failed'::payout_status, failure_reason = ${reason}, completed_at = now()
      WHERE id = ${payoutId}::uuid AND status IN ('processing'::payout_status, 'unknown'::payout_status)
      RETURNING id
    `) as unknown as Array<{ id: string }>;
    if (won.length === 0) return false;
    if (facts) await this.notifyPayoutFailed(facts, reason, false);
    return true;
  }

  /**
   * Terminal dispatch failure BEFORE the gateway accepted anything
   * (owner order, 2026-11-27): the provider definitively refused —
   * dead number, insufficient float, validation — so the payout is
   * `failed` with the reason, not left at `approved` to be retried
   * by every sweep forever. Legal from requested / pending_approval
   * / approved only once migration 036 runs; before that the trigger
   * rejects the UPDATE and the caller falls back to
   * recordDispatchAttemptFailed.
   *
   * Also legal from `processing` since migration 040 — but ONLY
   * while the row carries no provider_ref: the claimed flow's
   * strike-2 fails the row directly from its claimed state, with
   * no release-then-fail window for a sweep to slip a send into.
   * A processing row WITH a reference was accepted by the gateway
   * and must never land here (its path is failPayout, with the
   * ledger reversal); the provider_ref IS NULL guard enforces that.
   *
   * NO ledger entry here, ever: no payoutInitiated entry was written
   * (that happens only after the gateway accepts), so there is
   * nothing to reverse — writing one would credit money that was
   * never debited. The dispatcher must NOT route this through
   * failPayout(), whose reversal belongs to the post-acceptance
   * path only. The attempt stamp (dispatch_attempts +1,
   * last_dispatched_at) is kept so the daily-cap count and the
   * audit trail still see the attempt.
   */
  async markFailedBeforeDispatch(payoutId: string, reason: string): Promise<boolean> {
    const facts = await this.payoutFacts(payoutId);
    const won = (await this.sql`
      UPDATE payouts SET status = 'failed'::payout_status, failure_reason = ${reason}, completed_at = now(),
                         dispatch_attempts = dispatch_attempts + 1, last_dispatched_at = now()
      WHERE id = ${payoutId}::uuid
        AND status IN ('requested'::payout_status, 'pending_approval'::payout_status, 'approved'::payout_status, 'processing'::payout_status)
        AND provider_ref IS NULL
      RETURNING id
    `) as unknown as Array<{ id: string }>;
    if (won.length === 0) return false;
    if (facts) await this.notifyPayoutFailed(facts, reason, true);
    return true;
  }

  /** Gateway never confirmed. Same rule as an ambiguous charge: never re-send blind. Conditional on the payout still being dispatchable or in flight — two concurrent dispatchers timing out the same payout mark it unknown once and notify once. Returns false when the row had already moved. */
  async markUnknown(payoutId: string, reason: string): Promise<boolean> {
    const facts = await this.payoutFacts(payoutId);
    const won = (await this.sql`
      UPDATE payouts SET status = 'unknown'::payout_status, failure_reason = ${reason}
      WHERE id = ${payoutId}::uuid
        AND status IN ('requested'::payout_status, 'pending_approval'::payout_status, 'approved'::payout_status, 'processing'::payout_status)
      RETURNING id
    `) as unknown as Array<{ id: string }>;
    if (won.length === 0) return false;
    // Admin direct withdrawals have no merchant to tell.
    if (facts && facts.merchant_id) {
      await insertMerchantNotification(this.sql, {
        merchantId: facts.merchant_id,
        kind: 'payout_unknown',
        title: 'Withdrawal being checked',
        body: `We're confirming the outcome of your withdrawal of ${fmtMinor(BigInt(facts.net), facts.currency)} with the gateway. It will not be sent twice — we'll update you here.`,
        payoutPublicId: facts.public_id,
      });
    }
    return true;
  }
}
