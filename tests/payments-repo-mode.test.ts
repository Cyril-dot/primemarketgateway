/**
 * Mode-blind sweeps (2026-11-27).
 *
 * The API boots in 'test' unless PRIMEMARKETPAY_MODE=live is set, but real
 * merchants on sk_live_ keys create mode='live' charges — so the
 * worker sweeps must look at BOTH modes ('all'), or a live charge
 * whose customer approves the prompt and closes the page sits at
 * 'processing' forever. These pin the repo half of that fix:
 *
 *   - findChargesToPoll('all') returns test + live charges, while
 *     ('live') returns only live (and ('test') only test);
 *   - findChargesForSweep behaves the same way;
 *   - the 'all' query never binds the literal 'all' into a
 *     ::api_mode cast — 'all' is not an enum value, so the equality
 *     arm always carries a valid mode and only the boolean gate
 *     decides whether it applies.
 *
 * The fake `sql` tag simulates the SQL semantics of the mode gate:
 * it reads the bound values (gate boolean first, mode second) and
 * filters the canned rows the way Postgres would.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PaymentsRepo } from '@primemarketpay/db';

const MERCHANT = '11111111-1111-4111-8111-111111111111';

function row(publicId: string, mode: 'test' | 'live', status = 'processing') {
  return {
    id: `id-${publicId}`,
    public_id: publicId,
    intent_id: 'int-uuid',
    merchant_id: MERCHANT,
    mode,
    amount: '10000',
    currency: 'GHS',
    status,
    settled_provider_key: null,
    primemarketpay_fee_minor_pinned: null,
    poll_attempts: 0,
    created_at: new Date('2026-11-27T10:00:00Z').toISOString(),
    intent_public_id: `pi_${publicId}`,
    reference: `order-${publicId}`,
    provider_key: 'paystack',
    provider_ref: `PS-${publicId}`,
  };
}

function fakeSql(rows: Array<ReturnType<typeof row>>) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    calls.push({ text, values });
    // The mode gate is the first two bound values: a boolean
    // (true = 'all', the predicate is a tautology) and the mode
    // the equality arm compares against. Filter like Postgres.
    const [all, modeParam] = values as [boolean, string];
    const visible = all === true ? rows : rows.filter((r) => r.mode === modeParam);
    return Promise.resolve(visible);
  };
  return { sql: tag as never, calls };
}

test("findChargesToPoll('all') returns test + live charges", async () => {
  const { sql, calls } = fakeSql([row('chg_test1', 'test'), row('chg_live1', 'live')]);
  const found = await new PaymentsRepo(sql).findChargesToPoll('all');
  assert.deepEqual(found.map((c) => c.publicId).sort(), ['chg_live1', 'chg_test1']);
  assert.deepEqual(found.map((c) => c.mode).sort(), ['live', 'test']);
  // The gate is open and the cast arm binds a VALID enum member.
  assert.equal(calls[0].values[0], true);
  assert.equal(calls[0].values[1], 'test');
});

test("findChargesToPoll('live') returns only live charges", async () => {
  const { sql, calls } = fakeSql([row('chg_test1', 'test'), row('chg_live1', 'live')]);
  const found = await new PaymentsRepo(sql).findChargesToPoll('live');
  assert.deepEqual(found.map((c) => c.publicId), ['chg_live1']);
  assert.equal(calls[0].values[0], false);
  assert.equal(calls[0].values[1], 'live');
});

test("findChargesToPoll('test') returns only test charges", async () => {
  const { sql } = fakeSql([row('chg_test1', 'test'), row('chg_live1', 'live')]);
  const found = await new PaymentsRepo(sql).findChargesToPoll('test');
  assert.deepEqual(found.map((c) => c.publicId), ['chg_test1']);
});

test("findChargesForSweep('all') returns test + live charges, ('live') only live", async () => {
  const { sql, calls } = fakeSql([row('chg_test1', 'test'), row('chg_live1', 'live')]);
  const repo = new PaymentsRepo(sql);
  const since = new Date('2026-11-20T00:00:00Z');
  const all = await repo.findChargesForSweep('all', since, 'processing', null);
  assert.deepEqual(all.map((c) => c.publicId).sort(), ['chg_live1', 'chg_test1']);
  assert.equal(calls[0].values[0], true, 'sweep gate is open for all');
  assert.equal(calls[0].values[1], 'test', 'cast arm still binds a valid enum member');
  const live = await repo.findChargesForSweep('live', since, 'processing', null);
  assert.deepEqual(live.map((c) => c.publicId), ['chg_live1']);
  assert.equal(calls[1].values[0], false);
  assert.equal(calls[1].values[1], 'live');
});
