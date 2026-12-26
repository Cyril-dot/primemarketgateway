/**
 * Per-charge stuck list + last-settlement proof (2026-11-27).
 *
 * Owner order, same day: the admin Overview banner showed only "7
 * payments stuck" and the owner answered "see not credited still" —
 * a count cannot answer which payments, or why. `listStuckCharges`
 * returns one row per unresolved live charge with the plain-language
 * blocker, and `platformStats.lastSettlementAt` is the newest
 * collection_succeeded journal entry: proof the repaired sweep is
 * actually crediting. This file seeds the four shapes that matter
 * against the REAL local Postgres and pins the reason each gets:
 *
 *   - processing with a Paystack ref, old  -> "Awaiting provider answer"
 *   - processing with NO attempt row     -> "No provider reference"
 *   - manual_review + open review item   -> "Review: amount_mismatch …"
 *     (manual_review is NOT in the sweep's NON_TERMINAL set, so it
 *     must still surface here or it vanishes from every admin list)
 *   - processing 4 days old              -> in the list, isToday false
 *     (the pre-Paystack leftover shape, e.g. the 2026-11-23 charge)
 *   - processing 2 minutes old / succeeded -> NOT in the list
 *
 * DB-gated like the other real-Postgres files: skips cleanly when
 * no local DB is present. No live keys, no live Paystack anywhere.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';

import { Pool } from 'pg';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { AdminRepo } from '@primemarketpay/db';

const DB = {
  host: process.env.PRIMEMARKETPAY_TEST_PG_HOST ?? '/var/run/postgresql',
  user: process.env.PRIMEMARKETPAY_TEST_PG_USER ?? 'root',
  database: process.env.PRIMEMARKETPAY_TEST_PG_DATABASE ?? 'primemarketpay_test',
};

/* Neon-compatible sql tag over node-postgres (same adapter as the trace test). */
class LazyQuery {
  readonly text: string;
  readonly values: unknown[];
  private result: Promise<unknown[]> | null = null;
  constructor(
    private readonly pool: Pool,
    strings: TemplateStringsArray,
    values: unknown[],
  ) {
    let text = '';
    const params: unknown[] = [];
    strings.forEach((s, i) => {
      text += s;
      if (i < values.length) {
        params.push(values[i]);
        text += `$${params.length}`;
      }
    });
    this.text = text;
    this.values = params;
  }
  private exec(): Promise<unknown[]> {
    if (!this.result) {
      this.result = this.pool.query(this.text, this.values).then((r) => r.rows as unknown[]);
    }
    return this.result;
  }
  then<TResult1 = unknown[], TResult2 = never>(
    onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.exec().then(onFulfilled, onRejected);
  }
  catch<TResult = never>(
    onRejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<unknown[] | TResult> {
    return this.exec().catch(onRejected);
  }
}

function makeSql(pool: Pool) {
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) =>
    new LazyQuery(pool, strings, values);
  return tag as unknown as NeonQueryFunction<false, false>;
}

const pool = new Pool(DB);
let DB_AVAILABLE = false;
try {
  await pool.query('SELECT 1');
  DB_AVAILABLE = true;
} catch {
  DB_AVAILABLE = false;
}

after(async () => {
  await pool.end().catch(() => {});
});

if (!DB_AVAILABLE) {
  test('stuck-charges list — SKIPPED (no local test DB)', (t) => {
    t.skip(`No Postgres at ${DB.host} / ${DB.database}.`);
  });
} else {
  const TAG = Math.random().toString(36).slice(2, 8);
  const pid = (kind: string) => `chg_stuck_${TAG}_${kind}`;
  const sql = makeSql(pool);
  const repo = new AdminRepo(sql);

  async function seed() {
    const m = await pool.query(
      `INSERT INTO merchants (public_id, legal_name, status)
       VALUES ($1, $2, 'active') RETURNING id`,
      [`mch_stuck_${TAG}`, 'Stuck List Test Merchant'],
    );
    const merchantId = m.rows[0].id as string;
    const intent = await pool.query(
      `INSERT INTO payment_intents (public_id, merchant_id, mode, amount_minor, reference, method, network, client_secret)
       VALUES ($1, $2, 'live', 10200, $3, 'mobile_money', 'MTN', 'cs_' || encode(gen_random_bytes(16), 'hex')) RETURNING id`,
      [`pi_stuck_${TAG}`, merchantId, `ref_stuck_${TAG}`],
    );
    const intentId = intent.rows[0].id as string;

    const charge = async (kind: string, status: string, age: string, fee: number) => {
      const c = await pool.query(
        `INSERT INTO charges (public_id, intent_id, merchant_id, mode, amount_minor, currency, status, akwapay_fee_minor, created_at)
         VALUES ($1, $2, $3, 'live', 10200, 'GHS', $4, $5, now() - $6::interval) RETURNING id`,
        [pid(kind), intentId, merchantId, status, fee, age],
      );
      return c.rows[0].id as string;
    };

    // processing, 60 min old, WITH a Paystack ref.
    const withRef = await charge('ref', 'processing', '60 minutes', 200);
    await pool.query(
      `INSERT INTO provider_attempts (charge_id, merchant_id, mode, provider_key, adapter_version, operation, provider_ref, outcome, started_at)
       VALUES ($1, $2, 'live', 'paystack', 'v1', 'collection', 'PS-STUCK-TEST', 'ok', now())`,
      [withRef, merchantId],
    );
    // processing, 60 min old, NO attempt row at all.
    await charge('noref', 'processing', '60 minutes', 200);
    // manual_review, 30 min old, with an open amount_mismatch item.
    const manual = await charge('manual', 'manual_review', '30 minutes', 200);
    await pool.query(
      `INSERT INTO review_items (charge_id, merchant_id, mode, reason, detail, amount_minor, provider_key, provider_ref)
       VALUES ($1, $2, 'live', 'amount_mismatch', 'expected 102, got 100', 10200, 'paystack', 'PS-STUCK-TEST')`,
      [manual, merchantId],
    );
    // processing, 4 days old — the pre-Paystack leftover shape.
    const old = await charge('old', 'processing', '4 days', 200);
    await pool.query(
      `INSERT INTO provider_attempts (charge_id, merchant_id, mode, provider_key, adapter_version, operation, provider_ref, outcome, started_at)
       VALUES ($1, $2, 'live', 'paystack', 'v1', 'collection', 'PS-STUCK-OLD', 'ok', now())`,
      [old, merchantId],
    );
    // processing, 2 minutes old — under the 15-minute threshold.
    await charge('fresh', 'processing', '2 minutes', 200);
    // succeeded — never stuck.
    await charge('done', 'succeeded', '60 minutes', 200);
  }

  test('listStuckCharges returns one row per unresolved charge with its blocker', async () => {
    await seed();
    // Wide limit: the shared test DB accumulates stuck rows from
    // every suite run, and the default 20 returns the oldest first —
    // this test's fresh rows would fall outside it.
    const rows = await repo.listStuckCharges('live', 500);
    const mine = rows.filter((r) => r.publicId.startsWith(`chg_stuck_${TAG}_`));
    assert.equal(mine.length, 4, `expected 4 of my rows, got ${mine.map((r) => r.publicId).join(', ')}`);

    const byId = new Map(mine.map((r) => [r.publicId, r]));

    const withRef = byId.get(pid('ref'))!;
    assert.equal(withRef.status, 'processing');
    assert.equal(withRef.isToday, true);
    assert.equal(withRef.hasRef, true);
    assert.equal(withRef.providerKey, 'paystack');
    assert.equal(withRef.requestedMinor, 10000, 'requested = amount − pinned 2% fee');
    assert.match(withRef.reason, /Awaiting provider answer/);

    const noRef = byId.get(pid('noref'))!;
    assert.equal(noRef.hasRef, false);
    assert.match(noRef.reason, /No provider reference/);

    const manual = byId.get(pid('manual'))!;
    assert.equal(manual.status, 'manual_review');
    assert.equal(manual.isToday, true);
    assert.equal(manual.reviewReason, 'amount_mismatch');
    assert.match(manual.reason, /Review: amount_mismatch — expected 102, got 100/);

    const old = byId.get(pid('old'))!;
    assert.equal(old.isToday, false, 'a 4-day-old charge is not today');
    assert.ok(old.ageMinutes >= 4 * 24 * 60 - 1);

    // The two that must NOT appear.
    assert.equal(byId.has(pid('fresh')), false, 'a 2-minute-old charge is under the threshold');
    assert.equal(byId.has(pid('done')), false, 'a succeeded charge is never stuck');
  });

  test('platformStats.lastSettlementAt tracks the newest collection_succeeded entry', async () => {
    const before = new Date();
    await pool.query(
      `INSERT INTO journal_entries (idempotency_key, description, occurred_at, mode)
       VALUES ($1, 'test settlement', now(), 'live')`,
      [`collection_succeeded:${pid('ref')}`],
    );
    const stats = await repo.platformStats('live');
    assert.ok(stats.lastSettlementAt, 'lastSettlementAt should be set once a settlement exists');
    assert.ok(
      new Date(stats.lastSettlementAt as string).getTime() >= before.getTime() - 2000,
      `lastSettlementAt ${stats.lastSettlementAt} should be at/after the insert`,
    );
  });
}
