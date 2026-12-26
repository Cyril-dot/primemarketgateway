/**
 * Platform gateway settings — Paystack is the only gateway
 * (owner order, 2026-12-26; migration 046).
 *
 * Every other gateway was removed. The stored selector columns
 * (active_gateway / card_gateway / bank_gateway) are kept for
 * schema compatibility, but they no longer choose anything:
 * every read HEALS whatever value is stored — an old selection,
 * NULL, or an unreadable row — to 'paystack'. No manual SQL is
 * needed and an old payload naming a removed gateway can never
 * crash routing or resurrect that gateway. Migration 046 also
 * rewrites the stored values and narrows the constraints, but
 * the code heal below does not depend on it having run.
 *
 * Method availability is NOT decided here any more: it is the
 * Paystack per-method toggles (paystack_settings), the
 * per-merchant method flags, and whether Paystack is configured
 * at all. When Paystack is not configured the method is plainly
 * disabled — there is no other gateway to substitute.
 *
 * Historical rows keep their original provider labels (payouts,
 * provider_attempts, ledger entries). Those labels are rendering
 * / accounting data only; new traffic always routes to Paystack,
 * and a historical payout pinned to a removed provider is never
 * silently re-sent through Paystack (see payout-dispatcher).
 *
 * THE SEND FEE. Paystack transfer fees are provider-reported at
 * settlement, never pre-deducted from the sent amount, so the
 * in-ledger send-fee schedule is 0 for every provider key.
 * Historical payout rows that already carry a stamped
 * provider_fee_minor keep that stamp untouched.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';
import {
  DEFAULT_COLLECTION_FEE_BPS,
  DEFAULT_CUSTOMER_FEE_BPS,
  DEFAULT_PAYOUT_PLATFORM_FEE_BPS,
  DEFAULT_WITHDRAWAL_COMMISSION_BPS,
} from './payments-repo.js';


export type GatewayKey = 'paystack';

type Sql = NeonQueryFunction<false, false>;

/**
 * The active gateway: always 'paystack'. The stored value is
 * deliberately not consulted for routing — a saved selection
 * naming a removed gateway heals to Paystack on read, and a
 * missing column/row or a failed read heals the same way. The
 * `sql` parameter is kept so existing call sites do not change.
 */
export async function getActiveGateway(_sql: Sql): Promise<GatewayKey> {
  return 'paystack';
}

/**
 * The withdrawals pause (migration 017), read the same fail-soft way
 * as the gateway toggle: true ONLY when a settings row exists AND
 * withdrawals_enabled is false. A missing row, a missing column
 * (pre-migration 017) or any read error means NOT paused — exactly
 * the rule the merchant API's withdrawalsPaused() helper uses, so
 * the console toggle and the request gates can never disagree about
 * whether new withdrawals are paused.
 *
 * Since migration 028 this switch gates REQUESTS only (move /
 * disburse / automated queueing). It no longer gates the dispatcher
 * — sending approved payouts is the payouts switch below, so the
 * two can be opened and closed independently.
 */
export async function withdrawalsPaused(sql: Sql): Promise<boolean> {
  try {
    const rows = (await sql`
      SELECT withdrawals_enabled FROM platform_settings LIMIT 1
    `) as unknown as Array<{ withdrawals_enabled: boolean }>;
    const row = rows[0];
    return row ? row.withdrawals_enabled === false : false;
  } catch {
    return false;
  }
}

/**
 * The payouts pause (migration 028), read the same fail-soft way:
 * true ONLY when a settings row exists AND payouts_enabled is false.
 * A missing row, a missing column (pre-migration 028) or any read
 * error means NOT paused — sending stays open by default, never
 * paused by accident.
 *
 * Owner order, 2026-10-27: the dispatcher reads this before every
 * send, so an approved payout waits out a payouts pause instead of
 * going out on the next sweep or the in-request instant dispatch.
 * Paused payouts are NOT failed and NOT deferred: they stay
 * approved and due, and the first sweep after the pause lifts sends
 * them normally. This switch is independent of withdrawals: payouts
 * can be open while withdrawals are paused (the approved queue
 * drains, no new requests come in), and vice versa.
 */
export async function payoutsPaused(sql: Sql): Promise<boolean> {
  try {
    const rows = (await sql`
      SELECT payouts_enabled FROM platform_settings LIMIT 1
    `) as unknown as Array<{ payouts_enabled: boolean }>;
    const row = rows[0];
    return row ? row.payouts_enabled === false : false;
  } catch {
    return false;
  }
}

/**
 * The routing rule as a pure function. Paystack is the only
 * gateway, so new traffic always resolves to 'paystack' —
 * whatever pin, stored selection, default, or registration
 * state an old caller passes in. The parameters are kept so
 * existing call sites do not change.
 *
 * NOTE: this is for NEW routing only. A historical payout row
 * pinned to a removed provider must not be re-sent through
 * Paystack; the dispatcher checks the recorded pin before it
 * ever consults this resolver, and parks such rows visibly.
 */
export function resolveGatewayKey(_input: {
  /** Legacy pin input — ignored for new routing. */
  pin?: string | null;
  /** Legacy stored selection — healed to Paystack. */
  activeGateway?: string | null;
  /** Legacy registration probe — ignored. */
  isRegistered: (key: string) => boolean;
  /** Legacy configured default — ignored. */
  defaultKey: string;
}): GatewayKey {
  return 'paystack';
}

/* ------------------------------------------------------------------ *
 * Provider send fees
 * ------------------------------------------------------------------ */

/**
 * The in-ledger send fee, in basis points of the sent amount.
 * Always 0: Paystack's transfer fee is provider-reported at
 * settlement and is never pre-deducted from the amount the
 * recipient receives. Kept as a function so quote/dispatch
 * call sites keep one pricing seam.
 */
export function sendFeeBpsForProvider(_providerKey: string, _env: NodeJS.ProcessEnv = process.env): number {
  return 0;
}

/** The send fee in minor units for a given sent amount — always 0 (see above). */
export function providerSendFeeMinor(_sentMinor: bigint, _providerKey: string, _env: NodeJS.ProcessEnv = process.env): bigint {
  return 0n;
}

/**
 * Per-method gateway selectors (migration 043 columns). Card and
 * bank both ride Paystack now; a stored NULL or any other legacy
 * value heals to 'paystack' on read. Whether the method is
 * actually offered is decided by the Paystack toggles, the
 * per-merchant method flags, and Paystack being configured.
 */
export interface MethodGateways {
  cardGateway: GatewayKey;
  bankGateway: GatewayKey;
}

export async function getMethodGateways(_sql: Sql): Promise<MethodGateways> {
  return { cardGateway: 'paystack', bankGateway: 'paystack' };
}

/* ------------------------------------------------------------------ *
 * Commission rates (owner order, 2026-12-26; migration 044)
 *
 * The percentage/commission rates are set by the admin — Admin →
 * Settings → Fees & commissions — not hard-coded. The four rates
 * live on the platform_settings singleton:
 *
 *   collectionFeeBps        merchant-side deduction at settlement
 *                           (default 100 = 1%)
 *   withdrawalCommissionBps platform commission on withdrawals when
 *                           no per-merchant override/request exists
 *                           (default 500 = 5%)
 *   customerFeeBps          customer-borne gross-up pinned on the
 *                           charge at creation (default 300 = 3%)
 *   payoutPlatformFeeBps    flat platform fee stacked on
 *                           auto-withdrawal payouts (default 200 = 2%)
 *
 * Reads are FRESH from the DB at transaction creation / payout move
 * time — no cache — so an admin change applies to new transactions
 * immediately. In-flight and settled money keeps its stamped fees:
 * the customer fee and collection rate are pinned on the charge at
 * creation, payout splits are stored on the payout/move row.
 *
 * Reads FAIL SOFT to the defaults (the exact values the hard-coded
 * constants carried) before migration 044 runs, when the row is
 * missing, or when a stored value is somehow out of range — pricing
 * must never break because a settings read did.
 * ------------------------------------------------------------------ */

export interface CommissionRates {
  collectionFeeBps: number;
  withdrawalCommissionBps: number;
  customerFeeBps: number;
  payoutPlatformFeeBps: number;
}

/** The seeded defaults — identical to the old hard-coded constants. */
export const DEFAULT_COMMISSION_RATES: CommissionRates = {
  collectionFeeBps: DEFAULT_COLLECTION_FEE_BPS,
  withdrawalCommissionBps: DEFAULT_WITHDRAWAL_COMMISSION_BPS,
  customerFeeBps: DEFAULT_CUSTOMER_FEE_BPS,
  payoutPlatformFeeBps: DEFAULT_PAYOUT_PLATFORM_FEE_BPS,
};

/** Every admin-set rate is validated to 0–2000 bps (0–20%). */
export const MAX_COMMISSION_RATE_BPS = 2_000;

const RATE_FIELDS = [
  'collectionFeeBps',
  'withdrawalCommissionBps',
  'customerFeeBps',
  'payoutPlatformFeeBps',
] as const satisfies ReadonlyArray<keyof CommissionRates>;

/** True when `value` is a whole number of basis points, 0–2000. */
export function isValidCommissionRateBps(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_COMMISSION_RATE_BPS
  );
}

/**
 * Validate a partial rate patch. Returns a plain error message
 * naming the offending field, or null when every supplied rate is
 * a whole number of basis points between 0 and 2000 (0–20%).
 */
export function validateCommissionRates(
  patch: Partial<Record<keyof CommissionRates, unknown>>,
): string | null {
  const labels: Record<keyof CommissionRates, string> = {
    collectionFeeBps: 'collection_fee_bps',
    withdrawalCommissionBps: 'withdrawal_commission_bps',
    customerFeeBps: 'customer_fee_bps',
    payoutPlatformFeeBps: 'payout_platform_fee_bps',
  };
  for (const field of RATE_FIELDS) {
    const value = patch[field];
    if (value === undefined) continue;
    if (!isValidCommissionRateBps(value)) {
      return `${labels[field]} must be a whole number of basis points between 0 and ${MAX_COMMISSION_RATE_BPS} (0%–20%).`;
    }
  }
  return null;
}

/**
 * The live admin-set rates, read fresh from platform_settings.
 * Fail-soft per rate: a missing column (pre-migration 044), a
 * missing row, a NULL, or an out-of-range stored value falls back
 * to that rate's default — never to a guess, never an exception.
 */
export async function getCommissionRates(sql: Sql): Promise<CommissionRates> {
  try {
    const rows = (await sql`
      SELECT collection_fee_bps, withdrawal_commission_bps,
             customer_fee_bps, payout_platform_fee_bps
      FROM platform_settings WHERE id = TRUE
    `) as unknown as Array<{
      collection_fee_bps: number | null;
      withdrawal_commission_bps: number | null;
      customer_fee_bps: number | null;
      payout_platform_fee_bps: number | null;
    }>;
    const row = rows[0];
    const pick = (value: number | null | undefined, fallback: number): number =>
      isValidCommissionRateBps(value) ? value : fallback;
    return {
      // Collection percentage removed (owner correction 2026-12-26):
      // forced zero whatever is stored; migration 048 heals the row.
      collectionFeeBps: 0,
      withdrawalCommissionBps: pick(row?.withdrawal_commission_bps, DEFAULT_COMMISSION_RATES.withdrawalCommissionBps),
      customerFeeBps: pick(row?.customer_fee_bps, DEFAULT_COMMISSION_RATES.customerFeeBps),
      payoutPlatformFeeBps: pick(row?.payout_platform_fee_bps, DEFAULT_COMMISSION_RATES.payoutPlatformFeeBps),
    };
  } catch {
    return { ...DEFAULT_COMMISSION_RATES };
  }
}

/**
 * Save admin-set rates (partial patch; unsupplied rates keep their
 * current values). Validates first and throws a plain Error on a
 * bad rate. The update, the settings updated_at/updated_by stamp
 * and the audit_log row land in one transaction, so a rate change
 * is never applied without its audit trail. Throws when the
 * columns do not exist yet (pre-migration 044) — the admin route
 * maps that to a plain migration_required answer.
 */
export async function updateCommissionRates(
  sql: Sql,
  patch: Partial<CommissionRates>,
  adminId: string,
): Promise<CommissionRates> {
  const invalid = validateCommissionRates(patch);
  if (invalid) throw new Error(invalid);
  const before = await getCommissionRates(sql);
  // Collection percentage is removed — a supplied value is ignored
  // and the stored rate heals to zero on every save.
  const after: CommissionRates = { ...before, ...patch, collectionFeeBps: 0 };
  await sql.transaction([
    sql`
      UPDATE platform_settings SET
        collection_fee_bps = ${after.collectionFeeBps},
        withdrawal_commission_bps = ${after.withdrawalCommissionBps},
        customer_fee_bps = ${after.customerFeeBps},
        payout_platform_fee_bps = ${after.payoutPlatformFeeBps},
        updated_at = NOW(),
        updated_by = ${adminId}::uuid
      WHERE id = TRUE
    `,
    sql`
      INSERT INTO audit_log (merchant_id, actor_user_id, actor_type, action, metadata)
      VALUES (NULL, ${adminId}::uuid, 'internal_admin',
              'platform.commission_rates_updated',
              ${JSON.stringify({ before, after })}::jsonb)
    `,
  ]);
  return after;
}

/**
 * A merchant's own customer-fee percentage (migration 048), or null
 * when the merchant is on the platform default
 * (platform_settings.customer_fee_bps). Fail-soft to null before
 * the migration runs or on any read error — the platform default
 * then prices the charge, never a guess.
 */
export async function getMerchantCustomerFeeBps(
  sql: Sql,
  merchantId: string,
): Promise<number | null> {
  try {
    const rows = (await sql`
      SELECT customer_fee_bps FROM merchants WHERE id = ${merchantId}::uuid
    `) as unknown as Array<{ customer_fee_bps: number | null }>;
    const value = rows[0]?.customer_fee_bps;
    return isValidCommissionRateBps(value) ? value : null;
  } catch {
    return null;
  }
}
