/**
 * Ledger tests.
 *
 * The unit tests below cover the rules individually. The property tests at the
 * bottom are the ones that matter: they generate thousands of random event
 * sequences and assert the invariants hold for every one.
 *
 * An accounting bug that only appears on the 400th transaction of a particular
 * shape will never be found by hand-written examples. It will be found by a
 * merchant, in production, in a month.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  validateEntry,
  entryTotal,
  balanceEffects,
  reverseEntry,
  LedgerError,
  collectionSucceeded,
  collectionFailed,
  payoutInitiated,
  payoutFailed,
  refundIssued,
  reserveReleased,
  unattributedCredit,
  suspenseResolved,
  balanceDelta,
  normalBalance,
  accountKey,
  specFor,
  CHART_OF_ACCOUNTS,
  ACCOUNT_CODES,
  type JournalEntryInput,
  type EventContext,
} from '@primemarketpay/ledger';
import { calculateWithdrawalCommission, calculateFees } from '@primemarketpay/db';

const CTX: EventContext = {
  merchantId: 'mrc_1',
  currency: 'GHS',
  mode: 'live',
  occurredAt: new Date('2026-08-01T10:00:00Z'),
};

/* ------------------------------------------------------------------ *
 * Sign conventions
 * ------------------------------------------------------------------ */

test('assets and expenses are debit-normal, everything else credit-normal', () => {
  assert.equal(normalBalance('asset'), 'debit');
  assert.equal(normalBalance('expense'), 'debit');
  assert.equal(normalBalance('liability'), 'credit');
  assert.equal(normalBalance('revenue'), 'credit');
  assert.equal(normalBalance('equity'), 'credit');
});

test('balanceDelta follows the normal balance', () => {
  assert.equal(balanceDelta('asset', 'debit', 100n), 100n);
  assert.equal(balanceDelta('asset', 'credit', 100n), -100n);
  assert.equal(balanceDelta('liability', 'credit', 100n), 100n);
  assert.equal(balanceDelta('liability', 'debit', 100n), -100n);
});

test('merchant payable and gateway float cannot go negative', () => {
  assert.equal(specFor(ACCOUNT_CODES.MERCHANT_PAYABLE).allowNegative, false);
  assert.equal(specFor(ACCOUNT_CODES.GATEWAY_FLOAT).allowNegative, false);
  // Suspense can sit either way — its sign isn't the signal, its existence is.
  assert.equal(specFor(ACCOUNT_CODES.SUSPENSE).allowNegative, true);
});

test('account refs reject a merchantId on a platform account and vice versa', () => {
  assert.throws(() => accountKey({ code: ACCOUNT_CODES.FEE_REVENUE, merchantId: 'mrc_1', currency: 'GHS', mode: 'live' }));
  assert.throws(() => accountKey({ code: ACCOUNT_CODES.MERCHANT_PAYABLE, currency: 'GHS', mode: 'live' }));
});

/* ------------------------------------------------------------------ *
 * Validation
 * ------------------------------------------------------------------ */

test('an unbalanced entry is rejected with the difference in the message', () => {
  const bad: JournalEntryInput = {
    idempotencyKey: 'test:1',
    description: 'broken',
    occurredAt: new Date(),
    mode: 'live',
    postings: [
      { account: { code: ACCOUNT_CODES.GATEWAY_FLOAT, currency: 'GHS', mode: 'live' }, direction: 'debit', amount: 5000n },
      { account: { code: ACCOUNT_CODES.MERCHANT_PAYABLE, merchantId: 'mrc_1', currency: 'GHS', mode: 'live' }, direction: 'credit', amount: 4999n },
    ],
  };
  assert.throws(() => validateEntry(bad), (e: LedgerError) => e.code === 'unbalanced' && /difference 1 pesewas/.test(e.message));
});

test('a single-posting entry is rejected', () => {
  assert.throws(
    () =>
      validateEntry({
        idempotencyKey: 'test:2',
        description: 'x',
        occurredAt: new Date(),
        mode: 'live',
        postings: [{ account: { code: ACCOUNT_CODES.SUSPENSE, currency: 'GHS', mode: 'live' }, direction: 'debit', amount: 1n }],
      }),
    (e: LedgerError) => e.code === 'too_few_postings',
  );
});

test('zero and negative amounts are rejected', () => {
  for (const amount of [0n, -100n]) {
    assert.throws(
      () =>
        validateEntry({
          idempotencyKey: 'test:3',
          description: 'x',
          occurredAt: new Date(),
          mode: 'live',
          postings: [
            { account: { code: ACCOUNT_CODES.GATEWAY_FLOAT, currency: 'GHS', mode: 'live' }, direction: 'debit', amount },
            { account: { code: ACCOUNT_CODES.SUSPENSE, currency: 'GHS', mode: 'live' }, direction: 'credit', amount },
          ],
        }),
      (e: LedgerError) => e.code === 'non_positive_amount',
    );
  }
});

test('an empty idempotency key is rejected', () => {
  assert.throws(
    () =>
      validateEntry({
        idempotencyKey: '   ',
        description: 'x',
        occurredAt: new Date(),
        mode: 'live',
        postings: [
          { account: { code: ACCOUNT_CODES.GATEWAY_FLOAT, currency: 'GHS', mode: 'live' }, direction: 'debit', amount: 1n },
          { account: { code: ACCOUNT_CODES.SUSPENSE, currency: 'GHS', mode: 'live' }, direction: 'credit', amount: 1n },
        ],
      }),
    (e: LedgerError) => e.code === 'missing_idempotency_key',
  );
});

/* ------------------------------------------------------------------ *
 * Rules
 * ------------------------------------------------------------------ */

test('a collection credits the merchant gross, then debits every deduction in the same entry', () => {
  const entry = collectionSucceeded({
    ...CTX,
    chargeId: 'chg_1',
    grossMinor: 100_000n,     // GHS 1,000.00
    primemarketpayFeeMinor: 1_950n,  // 1.95%
    gatewayFeeMinor: 1_500n,
    reserveMinor: 5_000n,     // 5%
    providerKey: 'paystack',
  });

  validateEntry(entry);
  const effects = balanceEffects(entry);

  const payable = effects.get(accountKey({ code: ACCOUNT_CODES.MERCHANT_PAYABLE, merchantId: 'mrc_1', currency: 'GHS', mode: 'live' }));
  // 100000 credited, less 1950 fee, less 5000 reserve, less the 1500
  // per-deposit fee — the payable is the NET the instant the entry
  // lands (owner's rule, 2026-10-08); the available balance is
  // never the gross.
  assert.equal(payable, 91_550n);

  const revenue = effects.get(accountKey({ code: ACCOUNT_CODES.FEE_REVENUE, currency: 'GHS', mode: 'live' }));
  // Both fees the merchant was charged: ours, plus the per-deposit
  // fee that passes straight through to the gateway expense below.
  assert.equal(revenue, 3_450n);

  const float = effects.get(accountKey({ code: ACCOUNT_CODES.GATEWAY_FLOAT, scope: 'paystack', currency: 'GHS', mode: 'live' }));
  // 100000 in, less the 1500 the gateway takes from us.
  assert.equal(float, 98_500n);
});

test('a collection with no fees still balances', () => {
  const entry = collectionSucceeded({
    ...CTX,
    chargeId: 'chg_2',
    grossMinor: 100n,
    primemarketpayFeeMinor: 0n,
    gatewayFeeMinor: 0n,
    reserveMinor: 0n,
    providerKey: 'paystack',
  });
  validateEntry(entry);
  assert.equal(entry.postings.length, 2);
  assert.equal(entryTotal(entry), 100n);
});

test('a failed collection posts nothing at all', () => {
  assert.equal(collectionFailed(), null);
});

test('idempotency keys are derived from the event, never from a clock', () => {
  const a = collectionSucceeded({ ...CTX, chargeId: 'chg_9', grossMinor: 100n, primemarketpayFeeMinor: 0n, gatewayFeeMinor: 0n, reserveMinor: 0n, providerKey: 'paystack' });
  const b = collectionSucceeded({ ...CTX, occurredAt: new Date('2027-01-01'), chargeId: 'chg_9', grossMinor: 100n, primemarketpayFeeMinor: 0n, gatewayFeeMinor: 0n, reserveMinor: 0n, providerKey: 'paystack' });
  assert.equal(a.idempotencyKey, b.idempotencyKey, 'same charge must always produce the same key');
});

test('payout and its failure are exact inverses', () => {
  const out = payoutInitiated({ ...CTX, payoutId: 'po_1', amountMinor: 50_000n, providerKey: 'paystack' });
  const back = payoutFailed({ ...CTX, payoutId: 'po_1', amountMinor: 50_000n, providerKey: 'paystack', attempt: 1 });

  validateEntry(out);
  validateEntry(back);

  const combined = new Map<string, bigint>();
  for (const effects of [balanceEffects(out), balanceEffects(back)]) {
    for (const [k, v] of effects) combined.set(k, (combined.get(k) ?? 0n) + v);
  }
  for (const [account, net] of combined) {
    assert.equal(net, 0n, `${account} should net to zero after a failed payout`);
  }
});

test('retried payout failures get distinct idempotency keys', () => {
  const a = payoutFailed({ ...CTX, payoutId: 'po_1', amountMinor: 100n, providerKey: 'paystack', attempt: 1 });
  const b = payoutFailed({ ...CTX, payoutId: 'po_1', amountMinor: 100n, providerKey: 'paystack', attempt: 2 });
  assert.notEqual(a.idempotencyKey, b.idempotencyKey);
});

test('an unattributed credit goes to suspense, never to a merchant', () => {
  const entry = unattributedCredit({ ...CTX, discrepancyId: 'dsc_1', amountMinor: 7_500n, providerKey: 'paystack' });
  validateEntry(entry);
  const keys = [...balanceEffects(entry).keys()];
  assert.equal(keys.some((k) => k.startsWith(ACCOUNT_CODES.SUSPENSE)), true);
  assert.equal(keys.some((k) => k.includes('mrc_1')), false, 'guessing the owner is how you pay the wrong person');
});

test('suspense resolves either to a merchant or to loss', () => {
  const toMerchant = suspenseResolved({ ...CTX, discrepancyId: 'dsc_2', amountMinor: 100n, toMerchant: true });
  const toLoss = suspenseResolved({ ...CTX, discrepancyId: 'dsc_3', amountMinor: 100n, toMerchant: false });
  validateEntry(toMerchant);
  validateEntry(toLoss);
});

test('reserve release moves value between two merchant liabilities', () => {
  const entry = reserveReleased({ ...CTX, releaseId: 'rel_1', amountMinor: 5_000n });
  validateEntry(entry);
  const effects = balanceEffects(entry);
  assert.equal(effects.get(accountKey({ code: ACCOUNT_CODES.MERCHANT_RESERVE, merchantId: 'mrc_1', currency: 'GHS', mode: 'live' })), -5_000n);
  assert.equal(effects.get(accountKey({ code: ACCOUNT_CODES.MERCHANT_PAYABLE, merchantId: 'mrc_1', currency: 'GHS', mode: 'live' })), 5_000n);
});

test('a reversal is an exact mirror and keeps both entries in history', () => {
  const original = collectionSucceeded({ ...CTX, chargeId: 'chg_3', grossMinor: 12_345n, primemarketpayFeeMinor: 241n, gatewayFeeMinor: 185n, reserveMinor: 617n, providerKey: 'paystack' });
  const rev = reverseEntry(original, 'duplicate callback processed');

  validateEntry(rev);
  assert.equal(entryTotal(rev), entryTotal(original));
  assert.notEqual(rev.idempotencyKey, original.idempotencyKey);

  const net = new Map<string, bigint>();
  for (const effects of [balanceEffects(original), balanceEffects(rev)]) {
    for (const [k, v] of effects) net.set(k, (net.get(k) ?? 0n) + v);
  }
  for (const [account, v] of net) assert.equal(v, 0n, `${account} must net to zero`);
});

/* ------------------------------------------------------------------ *
 * Property tests
 * ------------------------------------------------------------------ */

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Generate a random but internally consistent business event. */
function randomEvent(rnd: () => number, i: number): JournalEntryInput | null {
  const merchantId = `mrc_${1 + Math.floor(rnd() * 5)}`;
  const provider = ['paystack', 'paystack', 'paystack'][Math.floor(rnd() * 3)];
  const ctx: EventContext = { merchantId, currency: 'GHS', mode: 'live', occurredAt: new Date(1_700_000_000_000 + i * 1000) };
  const gross = BigInt(100 + Math.floor(rnd() * 5_000_000));

  const roll = rnd();
  if (roll < 0.55) {
    // Fees computed the way the real engine would: bps of gross, floored.
    const fee = (gross * BigInt(150 + Math.floor(rnd() * 200))) / 10_000n;
    const gwFee = (gross * BigInt(100 + Math.floor(rnd() * 100))) / 10_000n;
    const reserve = rnd() < 0.3 ? (gross * 500n) / 10_000n : 0n;
    return collectionSucceeded({ ...ctx, chargeId: `chg_${i}`, grossMinor: gross, primemarketpayFeeMinor: fee, gatewayFeeMinor: gwFee, reserveMinor: reserve, providerKey: provider });
  }
  if (roll < 0.7) return collectionFailed();
  if (roll < 0.8) return payoutInitiated({ ...ctx, payoutId: `po_${i}`, amountMinor: gross, providerKey: provider });
  if (roll < 0.85) return payoutFailed({ ...ctx, payoutId: `po_${i}`, amountMinor: gross, providerKey: provider, attempt: 1 });
  if (roll < 0.92) return refundIssued({ ...ctx, refundId: `rf_${i}`, chargeId: `chg_${i}`, amountMinor: gross, refundFeeMinor: rnd() < 0.5 ? gross / 100n : 0n, providerKey: provider });
  if (roll < 0.97) return reserveReleased({ ...ctx, releaseId: `rel_${i}`, amountMinor: gross });
  return unattributedCredit({ ...ctx, discrepancyId: `dsc_${i}`, amountMinor: gross, providerKey: provider });
}

test('PROPERTY: every generated entry balances', () => {
  for (let seed = 0; seed < 40; seed++) {
    const rnd = mulberry32(seed);
    for (let i = 0; i < 200; i++) {
      const entry = randomEvent(rnd, i);
      if (!entry) continue;
      // Throws on any imbalance, mixed currency, or non-positive amount.
      validateEntry(entry);
    }
  }
});

test('PROPERTY: the trial balance is zero after any sequence of events', () => {
  for (let seed = 0; seed < 40; seed++) {
    const rnd = mulberry32(seed + 1000);
    const balances = new Map<string, bigint>();
    const types = new Map<string, string>();

    for (let i = 0; i < 500; i++) {
      const entry = randomEvent(rnd, i);
      if (!entry) continue;
      validateEntry(entry);

      for (const p of entry.postings) {
        const key = accountKey(p.account);
        const spec = specFor(p.account.code);
        types.set(key, spec.type);
        balances.set(key, (balances.get(key) ?? 0n) + balanceDelta(spec.type, p.direction, p.amount));
      }
    }

    // Assets + expenses, less liabilities + revenue + equity, must be exactly 0.
    let imbalance = 0n;
    for (const [key, bal] of balances) {
      const t = types.get(key)!;
      imbalance += t === 'asset' || t === 'expense' ? bal : -bal;
    }
    assert.equal(imbalance, 0n, `seed ${seed}: trial balance off by ${imbalance} pesewas`);
  }
});

test('PROPERTY: replaying the same event never changes any balance', () => {
  const rnd = mulberry32(7);
  const seen = new Map<string, JournalEntryInput>();
  const applied = new Map<string, bigint>();

  const apply = (entry: JournalEntryInput) => {
    // The real ledger enforces this with a unique index on idempotency_key.
    if (seen.has(entry.idempotencyKey)) return false;
    seen.set(entry.idempotencyKey, entry);
    for (const [k, v] of balanceEffects(entry)) applied.set(k, (applied.get(k) ?? 0n) + v);
    return true;
  };

  const events: JournalEntryInput[] = [];
  for (let i = 0; i < 300; i++) {
    const e = randomEvent(rnd, i);
    if (e) events.push(e);
  }

  for (const e of events) apply(e);
  const snapshot = new Map(applied);

  // Replay everything three times, shuffled — webhooks arrive out of order.
  for (let round = 0; round < 3; round++) {
    for (const e of [...events].sort(() => rnd() - 0.5)) apply(e);
  }

  assert.equal(applied.size, snapshot.size);
  for (const [k, v] of snapshot) {
    assert.equal(applied.get(k), v, `${k} drifted on replay`);
  }
});

test('PROPERTY: reversing every entry returns all balances to zero', () => {
  for (let seed = 0; seed < 20; seed++) {
    const rnd = mulberry32(seed + 2000);
    const net = new Map<string, bigint>();

    for (let i = 0; i < 200; i++) {
      const entry = randomEvent(rnd, i);
      if (!entry) continue;
      for (const [k, v] of balanceEffects(entry)) net.set(k, (net.get(k) ?? 0n) + v);
      for (const [k, v] of balanceEffects(reverseEntry(entry, 'test'))) net.set(k, (net.get(k) ?? 0n) + v);
    }

    for (const [account, v] of net) {
      assert.equal(v, 0n, `${account} did not return to zero after full reversal`);
    }
  }
});

test('PROPERTY: no rule ever produces a fractional or rounded amount', () => {
  // Everything is bigint, so this is really a guard against someone later
  // introducing a Number in a fee calculation and losing a pesewa to rounding.
  const rnd = mulberry32(99);
  for (let i = 0; i < 1000; i++) {
    const entry = randomEvent(rnd, i);
    if (!entry) continue;
    for (const p of entry.postings) {
      assert.equal(typeof p.amount, 'bigint');
      assert.equal(p.amount > 0n, true);
    }
  }
});

test('the chart of accounts is internally consistent', () => {
  const codes = new Set(CHART_OF_ACCOUNTS.map((a) => a.code));
  assert.equal(codes.size, CHART_OF_ACCOUNTS.length, 'duplicate account code');
  for (const spec of CHART_OF_ACCOUNTS) {
    assert.equal(specFor(spec.code), spec);
    assert.ok(spec.description.length > 10, `${spec.code} needs a real description`);
  }
});

/* ------------------------------------------------------------------ *
 * Withdrawal commission
 * ------------------------------------------------------------------ */

test('a withdrawal commission is credited to revenue, not silently netted off', () => {
  // The merchant is debited what they ASKED for. Reducing the debit
  // instead would make the fee invisible in the ledger, which is
  // exactly where it has to be visible.
  const entry = payoutInitiated({
    ...settlementCtx(),
    amountMinor: 100_000n,
    commissionMinor: 10_000n,
  });

  const payable = entry.postings.find((p) => p.account.code === ACCOUNT_CODES.MERCHANT_PAYABLE);
  const float = entry.postings.find((p) => p.account.code === ACCOUNT_CODES.GATEWAY_FLOAT);
  const revenue = entry.postings.find((p) => p.account.code === ACCOUNT_CODES.FEE_REVENUE);

  assert.equal(payable?.amount, 100_000n, 'merchant is debited the gross');
  assert.equal(float?.amount, 90_000n, 'only the net leaves for the gateway');
  assert.equal(revenue?.amount, 10_000n, 'the commission is recorded as revenue');
  validateEntry(entry);
});

test('a zero commission produces no revenue posting at all', () => {
  // Not a zero-amount posting. The ledger rejects those, and an entry
  // full of zeroes is noise in every report that reads it.
  const entry = payoutInitiated({ ...settlementCtx(), amountMinor: 100_000n, commissionMinor: 0n });
  assert.equal(entry.postings.length, 2);
  assert.equal(entry.postings.some((p) => p.account.code === ACCOUNT_CODES.FEE_REVENUE), false);
  validateEntry(entry);
});

test('a failed payout returns the commission too', () => {
  // Keeping a fee on a transfer that never arrived would be charging
  // for a service not rendered, and would leave fee_revenue holding
  // money against a payout that does not exist.
  const out = payoutInitiated({ ...settlementCtx(), amountMinor: 100_000n, commissionMinor: 10_000n });
  const back = payoutFailed({ ...settlementCtx(), amountMinor: 100_000n, commissionMinor: 10_000n, attempt: 1 });

  const net = (e: typeof out, code: string) =>
    e.postings
      .filter((p) => p.account.code === code)
      .reduce((s, p) => s + (p.direction === 'debit' ? p.amount : -p.amount), 0n);

  for (const code of [ACCOUNT_CODES.MERCHANT_PAYABLE, ACCOUNT_CODES.GATEWAY_FLOAT, ACCOUNT_CODES.FEE_REVENUE]) {
    assert.equal(net(out, code) + net(back, code), 0n, `${code} does not return to zero`);
  }
  validateEntry(back);
});

test('a commission that would consume the whole withdrawal is refused', () => {
  assert.throws(
    () => payoutInitiated({ ...settlementCtx(), amountMinor: 1_000n, commissionMinor: 1_000n }),
    /leaves nothing to send/,
  );
});

test('commission arithmetic truncates rather than rounding up', () => {
  // A fraction of a pesewa cannot be moved, and rounding up would take
  // a pesewa the merchant never agreed to.
  const { commissionMinor, netMinor } = calculateWithdrawalCommission(123_456n, { bps: 1000 });
  assert.equal(commissionMinor, 12_345n);
  assert.equal(netMinor, 111_111n);
  assert.equal(commissionMinor + netMinor, 123_456n, 'the parts must equal the whole');
});

test('a cap limits the commission on large withdrawals', () => {
  const { commissionMinor } = calculateWithdrawalCommission(10_000_000n, { bps: 1000, capMinor: 50_000n });
  assert.equal(commissionMinor, 50_000n);
});

test('withdrawal fees are separate from collection fees', () => {
  // Reusing the collection fee here would charge a merchant twice on
  // the same cedi: once coming in, once going out.
  const collection = calculateFees(100_000n, { primemarketpayBps: 195, gatewayBps: 150, reserveBps: 500 });
  const withdrawal = calculateWithdrawalCommission(100_000n, { bps: 1000 });
  assert.notEqual(collection.primemarketpayMinor, withdrawal.commissionMinor);
});


function settlementCtx() {
  return {
    merchantId: '11111111-1111-4111-8111-111111111111',
    currency: 'GHS' as const,
    mode: 'test' as const,
    occurredAt: new Date('2026-08-10T12:00:00Z'),
    payoutId: 'po_test_1',
    providerKey: 'paystack',
  };
}
