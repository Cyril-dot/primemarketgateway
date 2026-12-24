/**
 * Auto-sweep (owner order, 2026-11-27).
 *
 * The Yebeck float is platform money and the owner does not trust
 * the gateway to hold it: on every successful collection settlement
 * the worker checks the Yebeck available balance, and when it
 * reaches the threshold (default GH₵5,000, admin-settable) the FULL
 * available balance is disbursed to an admin-set wallet — no
 * commission, no customer fee, it is the platform's own money.
 *
 * Round-robin: if several admins have a wallet set, the first sweep
 * goes to the first-configured, the next to the second, then back.
 * One wallet set → every sweep there. None set → no sweep.
 *
 * Yebeck caps one disbursement at GH₵10,000, so a bigger balance is
 * swept in chunks, one sweep_logs row per chunk, all to the same
 * wallet. The first chunk atomically claims the sweep (a 'sending'
 * row younger than 10 minutes blocks a second settlement event
 * from double-sweeping the same crossing). A failed disbursement is
 * logged failed with Yebeck's reason and NOT retried — the next
 * settlement event re-evaluates the balance. maybeSweep never
 * throws: a sweep must never break settlement.
 */
import { money, type Network, type PayoutRequest, type ProviderContext, type ProviderResult, type PayoutAck } from '@primemarketpay/providers-contract';
import {
  SweepRepo,
  pickNextWallet,
  DEFAULT_SWEEP_THRESHOLD_MINOR,
  MAX_SWEEP_CHUNK_MINOR,
  type SweepWallet,
} from '@primemarketpay/db';

export interface SweepAdapter {
  getAvailableBalance: (currency: 'GHS') => Promise<number | null>;
  initiatePayout: (req: PayoutRequest, ctx: ProviderContext) => Promise<ProviderResult<PayoutAck>>;
}

export interface SweepDeps {
  repo: SweepRepo;
  adapter: SweepAdapter;
  log: (level: 'info' | 'warn' | 'error' | 'debug', message: string, meta?: Record<string, unknown>) => void;
}

export type SweepOutcome =
  | { swept: false; reason: 'no-wallet' | 'below-threshold' | 'balance-unavailable' | 'in-flight' | 'error' }
  | { swept: true; wallet: SweepWallet; totalMinor: bigint; chunks: number };

export async function maybeSweep(deps: SweepDeps): Promise<SweepOutcome> {
  try {
    const wallets = await deps.repo.listWallets();
    if (wallets.length === 0) return { swept: false, reason: 'no-wallet' };

    const threshold = await deps.repo.getThresholdMinor();
    let balance = await deps.adapter.getAvailableBalance('GHS');
    if (balance === null || balance === undefined) {
      return { swept: false, reason: 'balance-unavailable' };
    }
    let balanceMinor = BigInt(Math.floor(balance * 100));
    if (balanceMinor < threshold) return { swept: false, reason: 'below-threshold' };

    const lastAdminUserId = await deps.repo.getLastSweepAdminUserId();
    const idx = pickNextWallet(wallets, lastAdminUserId);
    const wallet = wallets[idx]!;

    // Sweep the FULL available balance, chunked at Yebeck's
    // GH₵10,000 per-disbursement cap, re-checking the balance
    // before each chunk so a chunk never exceeds what is there.
    let remaining = balanceMinor;
    let chunks = 0;
    let sweptMinor = 0n;
    let first = true;
    while (remaining > 0n) {
      balance = await deps.adapter.getAvailableBalance('GHS');
      if (balance === null || balance === undefined) break;
      balanceMinor = BigInt(Math.floor(balance * 100));
      const chunk = remaining < balanceMinor ? remaining : balanceMinor;
      const sized = chunk > MAX_SWEEP_CHUNK_MINOR ? MAX_SWEEP_CHUNK_MINOR : chunk;
      if (sized <= 0n) break;

      const logId = await deps.repo.insertSweepLog(wallet, sized, { guardInFlight: first });
      if (logId === null) {
        // Another settlement event claimed this crossing first.
        return chunks > 0
          ? { swept: true, wallet, totalMinor: sweptMinor, chunks }
          : { swept: false, reason: 'in-flight' };
      }

      const req: PayoutRequest = {
        payoutId: logId,
        reference: `sweep-${logId.slice(0, 8)}`,
        amount: money(sized, 'GHS'),
        destination:
          wallet.destinationKind === 'mobile_money'
            ? {
                kind: 'mobile_money' as const,
                msisdn: wallet.accountNumber,
                network: wallet.network as Network,
                accountName: wallet.accountName,
              }
            : {
                kind: 'bank' as const,
                accountNumber: wallet.accountNumber,
                bankCode: wallet.bankCode ?? '',
                accountName: wallet.accountName,
              },
        narration: `PrimeMarket Pay auto-sweep to ${wallet.adminName}`,
        idempotencyKey: `sweep:${logId}`,
      };

      const result = await deps.adapter.initiatePayout(req, {
        correlationId: req.reference,
        log: deps.log,
        recordAttempt: () => {},
      });
      if (!result.ok) {
        const reason = `${result.error.code}: ${result.error.message}`;
        await deps.repo.completeSweep(logId, { failureReason: reason });
        deps.log('warn', 'auto-sweep disbursement failed — logged, not retried', {
          admin: wallet.adminName, amountMinor: sized.toString(), reason,
        });
        // Do not try the next chunk: the next settlement event
        // re-evaluates the balance and sweeps what is still there.
        break;
      }
      await deps.repo.completeSweep(logId, { yebeckReference: result.value.providerRef });
      remaining -= sized;
      sweptMinor += sized;
      chunks += 1;
      first = false;
    }

    if (chunks === 0) return { swept: false, reason: 'below-threshold' };
    deps.log('info', 'auto-sweep sent', {
      admin: wallet.adminName, totalMinor: sweptMinor.toString(), chunks,
    });
    return { swept: true, wallet, totalMinor: sweptMinor, chunks };
  } catch (err) {
    deps.log('error', 'auto-sweep failed — settlement is unaffected', { error: String(err) });
    return { swept: false, reason: 'error' };
  }
}

export { DEFAULT_SWEEP_THRESHOLD_MINOR };

/**
 * The `onCollectionSettled` handler the entry points wire into the
 * embedded worker. The adapter is resolved lazily on every call —
 * Yebeck may not be registered at boot (no key saved yet), and a
 * reload can swap it in later. No adapter → no sweep, silently.
 * Never throws out of the returned function.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function makeCollectionSettledHandler(sql: any, getAdapter: () => SweepAdapter | null, log: SweepDeps['log']) {
  const repo = new SweepRepo(sql);
  return async (_charge: { id: string; merchantId: string }): Promise<void> => {
    const adapter = getAdapter();
    if (!adapter) return;
    await maybeSweep({ repo, adapter, log });
  };
}
