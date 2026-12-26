/**
 * Platform gateway settings — the active-gateway toggle and the
 * per-rail send-fee schedule (owner order, 2026-10-19; migration 027).
 *
 * THE TOGGLE. `platform_settings.active_gateway` names the gateway
 * that carries NEW traffic. The routing rule, applied at charge
 * creation and at payout dispatch, is:
 *
 *   1. a pin wins (per-merchant provider pin / a payout row's
 *      recorded provider),
 *   2. else the active gateway, when that provider is registered,
 *   3. else the configured default provider.
 *
 * In-flight work is never rerouted by a flip: charges and payouts
 * resolve through the provider recorded on their own rows.
 *
 * Reads FAIL SOFT: before migration 027 runs (or if the settings row
 * is unreachable) getActiveGateway returns null and routing falls
 * back to the default provider — exactly today's behaviour.
 *
 * THE SEND FEE. Sending money on the MojoPay rail costs the platform
 * a settlement skim when funds move from the collection wallet into
 * the payout pot (proven live 2026-10-19: ₵11.00 moved, ₵10.90
 * landed — 1% taken on the portion still in T+1 hold, released funds
 * free). The owner ordered that cost passed through, not absorbed —
 * and (correction, 2026-10-20, after the on-top model blocked a
 * merchant holding exactly the amount he wanted to send) DEDUCTED
 * FROM the sent amount: the funding account is debited exactly the
 * entered amount and the recipient receives amount − fee. The rate
 * is MOJOPAY_MOVE_FEE_BPS (default 100 = 1%), applied to the sent
 * amount, floored to the pesewa. Since 2026-10-25 the BluPay rail
 * carries the same 1% as a hard-coded in-ledger send fee
 * (BLUPAY_SEND_FEE_BPS), so both rails deduct it from the send.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';
import {
  DEFAULT_COLLECTION_FEE_BPS,
  DEFAULT_CUSTOMER_FEE_BPS,
  DEFAULT_PAYOUT_PLATFORM_FEE_BPS,
  DEFAULT_WITHDRAWAL_COMMISSION_BPS,
} from './payments-repo.js';


export type GatewayKey = 'blupay' | 'mojopay' | 'yebeck' | 'paystack';

type Sql = NeonQueryFunction<false, false>;

/**
 * The platform_settings.active_gateway value, or null when the column
 * does not exist yet (pre-migration 027), the row is missing, or the
 * read fails for any reason. Callers treat null as "no toggle set".
 */
export async function getActiveGateway(sql: Sql): Promise<GatewayKey | null> {
  try {
    const rows = (await sql`
      SELECT active_gateway FROM platform_settings WHERE id = TRUE
    `) as unknown as Array<{ active_gateway: string | null }>;
    const value = rows[0]?.active_gateway;
    return value === 'blupay' || value === 'mojopay' || value === 'yebeck' || value === 'paystack' ? value : null;
  } catch {
    return null;
  }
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
 * The routing rule as a pure function, so every seam (charge
 * creation, payout dispatch, refund send, admin reporting) resolves
 * the same way and the rule is unit-testable without a database.
 */
export function resolveGatewayKey(input: {
  /** A recorded/per-merchant pin. Always wins when set. */
  pin?: string | null;
  /** The toggle value (null = unset / pre-migration). */
  activeGateway?: string | null;
  /** Whether a provider key is registered + enabled in this process. */
  isRegistered: (key: string) => boolean;
  /** The configured default (today: blupay). */
  defaultKey: string;
}): string {
  if (input.pin) return input.pin;
  if (input.activeGateway && input.isRegistered(input.activeGateway)) return input.activeGateway;
  return input.defaultKey;
}

/* ------------------------------------------------------------------ *
 * Provider send fees
 * ------------------------------------------------------------------ */

/** Default MojoPay move-fee rate: 100bps = 1% of the sent amount (owner order 2026-11-04: remove the 0.5% added 2026-10-25, back from 1.5% to 1%). */
export const MOJOPAY_MOVE_FEE_DEFAULT_BPS = 100;

/** MOJOPAY_MOVE_FEE_BPS from the environment, defaulting to 100. */
export function mojopayMoveFeeBps(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MOJOPAY_MOVE_FEE_BPS;
  if (raw === undefined || raw.trim() === '') return MOJOPAY_MOVE_FEE_DEFAULT_BPS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return MOJOPAY_MOVE_FEE_DEFAULT_BPS;
  return Math.min(parsed, 10_000);
}

/** BluPay send-fee rate: 100bps = 1% of the sent amount, HARD-CODED
 * (owner order 2026-11-04: remove the 0.5% added 2026-10-25, back
 * from 1.5% to 1% — same as the MojoPay rail, so both rails deduct
 * the send fee from what the recipient receives).
 * Deliberately NOT env-driven: no environment value changes it.
 * BluPay's wallet-side billing (amount + fee, outside this ledger)
 * is a separate provider arrangement and is unchanged by this. */
export const BLUPAY_SEND_FEE_BPS = 100;

/**
 * The send fee, in basis points of the sent amount, for a provider.
 * Both rails now carry a pass-through fee deducted from the amount
 * the provider is told to send: MojoPay at MOJOPAY_MOVE_FEE_BPS
 * (default 1%), BluPay at the hard-coded 1% above. This function
 * only prices it; the deduction lives in the dispatcher and the
 * ledger settlement rules.
 */
export function sendFeeBpsForProvider(providerKey: string, env: NodeJS.ProcessEnv = process.env): number {
  if (providerKey === 'mojopay') return mojopayMoveFeeBps(env);
  if (providerKey === 'blupay') return BLUPAY_SEND_FEE_BPS;
  return 0;
}

/** The send fee in minor units for a given sent amount (floored, like every fee here). */
export function providerSendFeeMinor(sentMinor: bigint, providerKey: string, env: NodeJS.ProcessEnv = process.env): bigint {
  const bps = sendFeeBpsForProvider(providerKey, env);
  if (bps <= 0 || sentMinor <= 0n) return 0n;
  return (sentMinor * BigInt(bps)) / 10_000n;
}

/**
 * Per-method gateway selectors (migration 043): which gateway
 * carries card and bank collections. MoMo rides active_gateway.
 * NULL means the method is not enabled — checkout says so plainly
 * and never substitutes another gateway. Fail soft pre-migration.
 */
export interface MethodGateways {
  cardGateway: GatewayKey | null;
  bankGateway: GatewayKey | null;
}

export async function getMethodGateways(sql: Sql): Promise<MethodGateways> {
  try {
    const rows = (await sql`
      SELECT card_gateway, bank_gateway FROM platform_settings WHERE id = TRUE
    `) as unknown as Array<{ card_gateway: string | null; bank_gateway: string | null }>;
    const row = rows[0];
    const pick = (v: string | null | undefined): GatewayKey | null =>
      v === 'paystack' ? 'paystack' : null;
    return { cardGateway: pick(row?.card_gateway), bankGateway: pick(row?.bank_gateway) };
  } catch {
    return { cardGateway: null, bankGateway: null };
  }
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
      collectionFeeBps: pick(row?.collection_fee_bps, DEFAULT_COMMISSION_RATES.collectionFeeBps),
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
  const after: CommissionRates = { ...before, ...patch };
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
