/**
 * Auto-sweep storage (migration 035, owner order 2026-11-27).
 *
 *   - sweep_wallets: one destination wallet per admin, in the order
 *     they were set. The sweep rotates over them.
 *   - sweep_logs: append-only record of every sweep disbursement.
 *     One row per Yebeck call (GH₵10,000 cap per call), all chunks
 *     of one sweep to the same wallet. Never deleted.
 *   - platform_settings.sweep_threshold_minor: the trigger.
 */
import { randomUUID } from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';

export const DEFAULT_SWEEP_THRESHOLD_MINOR = 500_000n; // GH₵5,000
export const MAX_SWEEP_CHUNK_MINOR = 1_000_000n; // GH₵10,000 — Yebeck's per-disbursement cap
/** A 'sending' sweep younger than this blocks a second sweep of the same crossing. */
export const SWEEP_IN_FLIGHT_WINDOW_MS = 10 * 60 * 1000;

export interface SweepWallet {
  id: string;
  adminUserId: string;
  adminName: string;
  destinationKind: 'mobile_money' | 'bank';
  accountNumber: string;
  network: string | null;
  bankCode: string | null;
  accountName: string;
  createdAt: string;
}

export interface SweepLogRow {
  id: string;
  amountMinor: bigint;
  adminUserId: string | null;
  adminName: string;
  destinationKind: string;
  destinationAccount: string;
  destinationNetwork: string | null;
  destinationBankCode: string | null;
  yebeckReference: string | null;
  status: 'sending' | 'sent' | 'failed';
  failureReason: string | null;
  createdAt: string;
  completedAt: string | null;
}

/**
 * Round-robin pick, pure and unit-tested: the wallet AFTER the one
 * the last sweep went to, in set order, wrapping to the first.
 * No sweeps yet (or the last wallet is gone) → the first wallet.
 */
export function pickNextWallet(
  wallets: Pick<SweepWallet, 'adminUserId'>[],
  lastAdminUserId: string | null,
): number {
  if (wallets.length === 0) return -1;
  if (lastAdminUserId === null) return 0;
  const lastIdx = wallets.findIndex((w) => w.adminUserId === lastAdminUserId);
  if (lastIdx === -1) return 0;
  return (lastIdx + 1) % wallets.length;
}

export class SweepRepo {
  constructor(private readonly sql: NeonQueryFunction<false, false>) {}

  async getThresholdMinor(): Promise<bigint> {
    try {
      const [row] = (await this.sql`
        SELECT sweep_threshold_minor::text AS threshold FROM platform_settings LIMIT 1
      `) as Array<{ threshold: string | null }>;
      return row?.threshold != null ? BigInt(row.threshold) : DEFAULT_SWEEP_THRESHOLD_MINOR;
    } catch {
      // Pre-migration 035: the column does not exist yet — the
      // default stands and the sweep simply never fires without
      // wallets anyway.
      return DEFAULT_SWEEP_THRESHOLD_MINOR;
    }
  }

  async setThresholdMinor(minor: bigint): Promise<void> {
    await this.sql`
      UPDATE platform_settings SET sweep_threshold_minor = ${minor.toString()}::bigint WHERE id = TRUE
    `;
  }

  async listWallets(): Promise<SweepWallet[]> {
    const rows = (await this.sql`
      SELECT id::text AS id, admin_user_id::text AS admin_user_id, admin_name,
             destination_kind, account_number, network, bank_code, account_name,
             created_at::text AS created_at
      FROM sweep_wallets WHERE is_active ORDER BY created_at ASC
    `) as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      id: r.id as string,
      adminUserId: r.admin_user_id as string,
      adminName: r.admin_name as string,
      destinationKind: r.destination_kind as 'mobile_money' | 'bank',
      accountNumber: r.account_number as string,
      network: r.network,
      bankCode: r.bank_code,
      accountName: r.account_name as string,
      createdAt: r.created_at as string,
    }));
  }

  async upsertWallet(input: {
    adminUserId: string;
    adminName: string;
    destinationKind: 'mobile_money' | 'bank';
    accountNumber: string;
    network: string | null;
    bankCode: string | null;
    accountName: string;
  }): Promise<SweepWallet> {
    const [row] = (await this.sql`
      INSERT INTO sweep_wallets (id, admin_user_id, admin_name, destination_kind, account_number, network, bank_code, account_name, is_active)
      VALUES (${randomUUID()}::uuid, ${input.adminUserId}::uuid, ${input.adminName}, ${input.destinationKind},
              ${input.accountNumber}, ${input.network}, ${input.bankCode}, ${input.accountName}, TRUE)
      ON CONFLICT (admin_user_id) DO UPDATE
        SET admin_name = EXCLUDED.admin_name, destination_kind = EXCLUDED.destination_kind,
            account_number = EXCLUDED.account_number, network = EXCLUDED.network,
            bank_code = EXCLUDED.bank_code, account_name = EXCLUDED.account_name,
            is_active = TRUE, updated_at = now()
      RETURNING id::text AS id, admin_user_id::text AS admin_user_id, admin_name,
                destination_kind, account_number, network, bank_code, account_name,
                created_at::text AS created_at
    `) as Array<Record<string, string | null>>;
    return {
      id: row!.id as string,
      adminUserId: row!.admin_user_id as string,
      adminName: row!.admin_name as string,
      destinationKind: row!.destination_kind as 'mobile_money' | 'bank',
      accountNumber: row!.account_number as string,
      network: row!.network,
      bankCode: row!.bank_code,
      accountName: row!.account_name as string,
      createdAt: row!.created_at as string,
    };
  }

  async deleteWallet(adminUserId: string): Promise<boolean> {
    const rows = (await this.sql`
      DELETE FROM sweep_wallets WHERE admin_user_id = ${adminUserId}::uuid RETURNING id
    `) as Array<unknown>;
    return rows.length > 0;
  }

  /** Who the last sweep (sent or still sending) went to — the round-robin cursor. */
  async getLastSweepAdminUserId(): Promise<string | null> {
    const [row] = (await this.sql`
      SELECT admin_user_id::text AS admin_user_id FROM sweep_logs
      WHERE status IN ('sending', 'sent') ORDER BY created_at DESC LIMIT 1
    `) as Array<{ admin_user_id: string | null }>;
    return row?.admin_user_id ?? null;
  }

  /**
   * Insert one sweep chunk as 'sending'. With the guard, the insert
   * is atomic with its own NOT EXISTS check: a second settlement
   * event racing this one finds the 'sending' row and inserts
   * nothing (zero rows back) instead of double-sweeping the same
   * crossing. Later chunks of the SAME sweep skip the guard — they
   * belong to the event the first chunk already claimed.
   */
  async insertSweepLog(
    wallet: SweepWallet,
    amountMinor: bigint,
    opts: { guardInFlight: boolean },
  ): Promise<string | null> {
    const windowSeconds = SWEEP_IN_FLIGHT_WINDOW_MS / 1000;
    const rows = (await this.sql`
      INSERT INTO sweep_logs (id, amount_minor, admin_user_id, admin_name, destination_kind,
                             destination_account, destination_network, destination_bank_code, status)
      SELECT ${randomUUID()}::uuid, ${amountMinor.toString()}::bigint,
             ${wallet.adminUserId}::uuid, ${wallet.adminName}, ${wallet.destinationKind},
             ${wallet.accountNumber}, ${wallet.network}, ${wallet.bankCode}, 'sending'
      WHERE (NOT ${opts.guardInFlight}::boolean OR NOT EXISTS (
        SELECT 1 FROM sweep_logs
        WHERE status = 'sending' AND created_at > now() - (${windowSeconds}::int * interval '1 second')
      ))
      RETURNING id::text AS id
    `) as Array<{ id: string }>;
    return rows.length ? rows[0]!.id : null;
  }

  async completeSweep(
    logId: string,
    outcome: { yebeckReference: string } | { failureReason: string },
  ): Promise<void> {
    if ('yebeckReference' in outcome) {
      await this.sql`
        UPDATE sweep_logs SET status = 'sent', yebeck_reference = ${outcome.yebeckReference},
                              completed_at = now() WHERE id = ${logId}::uuid
      `;
    } else {
      await this.sql`
        UPDATE sweep_logs SET status = 'failed', failure_reason = ${outcome.failureReason},
                              completed_at = now() WHERE id = ${logId}::uuid
      `;
    }
  }

  async listSweeps(limit = 100): Promise<SweepLogRow[]> {
    const rows = (await this.sql`
      SELECT id::text AS id, amount_minor::text AS amount_minor,
             admin_user_id::text AS admin_user_id, admin_name,
             destination_kind, destination_account, destination_network, destination_bank_code,
             yebeck_reference, status, failure_reason,
             created_at::text AS created_at, completed_at::text AS completed_at
      FROM sweep_logs ORDER BY created_at DESC LIMIT ${limit}
    `) as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      id: r.id as string,
      amountMinor: BigInt(r.amount_minor as string),
      adminUserId: r.admin_user_id,
      adminName: r.admin_name as string,
      destinationKind: r.destination_kind as string,
      destinationAccount: r.destination_account as string,
      destinationNetwork: r.destination_network,
      destinationBankCode: r.destination_bank_code,
      yebeckReference: r.yebeck_reference,
      status: r.status as 'sending' | 'sent' | 'failed',
      failureReason: r.failure_reason,
      createdAt: r.created_at as string,
      completedAt: r.completed_at,
    }));
  }

  /** Per-day totals (UTC days) + grand total, over SENT sweeps only. */
  async sweepTotals(): Promise<{ perDay: Array<{ day: string; totalMinor: bigint }>; grandTotalMinor: bigint }> {
    const days = (await this.sql`
      SELECT to_char(created_at, 'YYYY-MM-DD') AS day, SUM(amount_minor)::text AS total
      FROM sweep_logs WHERE status = 'sent' GROUP BY 1 ORDER BY 1 DESC
    `) as Array<{ day: string; total: string }>;
    const [grand] = (await this.sql`
      SELECT COALESCE(SUM(amount_minor), 0)::text AS total FROM sweep_logs WHERE status = 'sent'
    `) as Array<{ total: string }>;
    return {
      perDay: days.map((d) => ({ day: d.day, totalMinor: BigInt(d.total) })),
      grandTotalMinor: BigInt(grand?.total ?? '0'),
    };
  }
}
