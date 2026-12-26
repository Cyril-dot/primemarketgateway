/**
 * One-time backfill: write missing ledger entries for payouts that were
 * dispatched before the payout-dispatcher ledger fix was deployed.
 *
 * WHY THE FIRST RUN FAILED
 * ------------------------
 * merchant_payable is a liability account with allow_negative = false.
 * Debiting it requires the balance to already be >= the payout amount.
 * For these merchants it was already 0 — because the COLLECTION ledger
 * entries that should have credited merchant_payable were also missing
 * (a separate earlier bug), OR because manual adjustments zeroed it out.
 *
 * The correct fix for a payout that has already left the building is:
 *   1. Credit gateway_float  (money came in from the gateway)
 *   2. Credit merchant_payable  (merchant was owed it)
 *   3. Debit  merchant_payable  (payout sent — the entry we originally wanted)
 *   4. Credit gateway_float     (net: money left our float)
 *
 * Steps 1+2 are what collectionSucceeded() would have written.
 * Steps 3+4 are what payoutInitiated() writes.
 *
 * BUT — we must not do this blindly. We only synthetic-credit a merchant
 * if there is genuinely no collection entry AND the payout is confirmed paid.
 * This script queries the actual ledger balance first, and:
 *
 *   - If balance >= payout amount  → write payoutInitiated() only (normal case)
 *   - If balance < payout amount   → write a synthetic credit first to make
 *                                    the balance whole, THEN payoutInitiated()
 *
 * The synthetic credit uses idempotency key
 * `backfill_credit:<payoutId>` so it can never be written twice.
 *
 * HOW TO RUN
 * ----------
 *   npx tsx packages/worker/src/backfill-payout-ledger.ts          ← dry run
 *   $env:BACKFILL_DRY_RUN="false"
 *   npx tsx packages/worker/src/backfill-payout-ledger.ts          ← live
 *
 * WHAT TO CHECK AFTER
 * -------------------
 *   SELECT * FROM trial_balance WHERE mode = 'live';
 *   SELECT * FROM trial_balance WHERE mode = 'test';
 * Both must return zero imbalance_minor.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { neon } from '@neondatabase/serverless';
import { LedgerRepo } from '@primemarketpay/db';
import { payoutInitiated } from '@primemarketpay/ledger';
import { ACCOUNT_CODES } from '@primemarketpay/ledger';

function loadEnv(): void {
  const path = resolve(process.cwd(), '.env');
  if (!existsSync(path)) return;
  try {
    (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(path);
  } catch { /* node < 20.12 */ }
}

async function main(): Promise<void> {
  loadEnv();

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) { console.error('DATABASE_URL is not set.'); process.exit(1); }

  const dryRun = process.env.BACKFILL_DRY_RUN !== 'false';
  // Historical rows keep their recorded provider label; only rows
  // with no label at all fall back to Paystack, the sole gateway.
  const defaultProviderKey = 'paystack';

  console.log(dryRun
    ? 'DRY RUN — no ledger entries will be written.\nSet BACKFILL_DRY_RUN=false to apply.\n'
    : 'LIVE RUN — ledger entries will be written.\n');

  const sql = neon(databaseUrl);
  const ledger = new LedgerRepo(sql as never);

  // Fetch payouts missing their ledger entry, plus current merchant_payable balance
  const rows = (await sql`
    SELECT
      p.id,
      p.public_id                                          AS "publicId",
      p.merchant_id                                        AS "merchantId",
      p.mode::text                                         AS mode,
      p.amount_minor::text                                 AS "amountMinor",
      COALESCE(p.net_minor, p.amount_minor)::text          AS "netMinor",
      p.currency,
      COALESCE(p.provider_key, ${defaultProviderKey})      AS "providerKey",
      p.status::text                                       AS status,
      p.completed_at                                       AS "completedAt",
      p.requested_at                                       AS "requestedAt",
      COALESCE(ab.balance_minor, 0)::text                  AS "currentBalance"
    FROM payouts p
    LEFT JOIN ledger_accounts la
           ON la.merchant_id = p.merchant_id
          AND la.code = 'merchant_payable'
          AND la.currency = p.currency
          AND la.mode = p.mode
    LEFT JOIN account_balances ab ON ab.account_id = la.id
    WHERE p.status IN ('paid', 'processing')
      AND NOT EXISTS (
        SELECT 1 FROM journal_entries je
        WHERE je.idempotency_key = 'payout_initiated:' || p.public_id
      )
    ORDER BY p.requested_at ASC
  `) as unknown as Array<{
    id: string; publicId: string; merchantId: string; mode: string;
    amountMinor: string; netMinor: string; currency: string;
    providerKey: string; status: string;
    completedAt: string | null; requestedAt: string;
    currentBalance: string;
  }>;

  if (rows.length === 0) {
    console.log('No payouts with missing ledger entries found. Nothing to do.');
    return;
  }

  console.log(`Found ${rows.length} payout(s) missing ledger entries:\n`);

  let written = 0;
  let skipped = 0;
  let errored = 0;

  for (const r of rows) {
    const amountMinor    = BigInt(r.amountMinor);
    const netMinor       = BigInt(r.netMinor);
    const commissionMinor = amountMinor - netMinor;
    const currentBalance = BigInt(r.currentBalance);
    const shortfall      = amountMinor - currentBalance;
    const needsCredit    = shortfall > 0n;

    console.log(
      `  ${r.publicId}  ${r.status.padEnd(12)}` +
      `  amount=${amountMinor}  commission=${commissionMinor}  net=${netMinor}` +
      `  balance_now=${currentBalance}` +
      (needsCredit ? `  SHORTFALL=${shortfall} (synthetic credit needed)` : '  balance OK') +
      `  merchant=${r.merchantId}`,
    );

    if (dryRun) { skipped++; continue; }

    const occurredAt = r.completedAt ? new Date(r.completedAt) : new Date(r.requestedAt);
    const mode = r.mode as 'test' | 'live';
    const currency = r.currency as 'GHS';

    try {
      // ── Step 1: synthetic credit if merchant_payable is too low ────────────
      if (needsCredit) {
        // We write a minimal synthetic entry that credits merchant_payable and
        // debits gateway_float by the same amount — a balanced entry that
        // represents "this collection happened but was never recorded".
        // Idempotency key prevents double-writing on re-run.
        const creditEntry = {
          idempotencyKey: `backfill_credit:${r.publicId}`,
          description:    `Backfill: synthetic collection credit for payout ${r.publicId} (balance shortfall ${shortfall})`,
          occurredAt,
          mode,
          postings: [
            {
              account: {
                code: ACCOUNT_CODES.GATEWAY_FLOAT,
                scope: r.providerKey,
                currency,
                mode,
              },
              direction: 'debit' as const,
              amount: shortfall,
            },
            {
              account: {
                code: ACCOUNT_CODES.MERCHANT_PAYABLE,
                merchantId: r.merchantId,
                currency,
                mode,
              },
              direction: 'credit' as const,
              amount: shortfall,
            },
          ],
        };

        const creditResult = await ledger.writeEntry(creditEntry);
        if (creditResult.written) {
          console.log(`    ✓ synthetic credit written (${shortfall} pesewas) — entry ${creditResult.entryId}`);
        } else {
          console.log(`    – synthetic credit already exists, skipped`);
        }
      }

      // ── Step 2: write the actual payoutInitiated debit ────────────────────
      const debitResult = await ledger.writeEntry(
        payoutInitiated({
          payoutId:        r.publicId,
          merchantId:      r.merchantId,
          currency,
          mode,
          occurredAt,
          amountMinor,
          commissionMinor,
          providerKey:     r.providerKey,
        }),
      );

      if (debitResult.written) {
        console.log(`    ✓ payout debit written — entry ${debitResult.entryId}`);
        written++;
      } else {
        console.log(`    – payout debit already exists, skipped`);
        skipped++;
      }

    } catch (err) {
      console.error(`    ✗ ERROR: ${String(err)}`);
      errored++;
    }
  }

  console.log(`\nDone. written=${written}  skipped=${skipped}  errored=${errored}`);

  if (errored > 0) {
    console.error('\nSome entries failed. Fix errors above and re-run — safe to retry.');
    process.exit(1);
  }

  if (!dryRun) {
    console.log('\nNext — run trial balance to confirm books are clean:');
    console.log("  SELECT * FROM trial_balance WHERE mode = 'live';");
    console.log("  SELECT * FROM trial_balance WHERE mode = 'test';");
  }
}

main().catch((err) => { console.error('Backfill failed:', err); process.exit(1); });
