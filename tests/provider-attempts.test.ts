/**
 * Provider attempts are append-only evidence (migration 004).
 *
 * Regression for the prompt-stacking hole (owner fix, 2026-10-20):
 * checkout re-initiation used to OVERWRITE the charge's latest
 * attempt row with the new prompt's provider_ref. The old prompt
 * stayed approvable at the telco for up to an hour, but its ref no
 * longer resolved to any charge — a customer approving it paid money
 * the platform could only park in the reconciliation queue.
 *
 * Re-initiation now APPENDS attempt N+1. This suite pins the repo
 * contract: old refs keep resolving to their charge, new refs
 * resolve to the same charge, and the ref-correction used by the
 * INITIAL creation flow (updateAttemptProviderRef) still touches
 * only the latest row.
 *
 * The sql fake implements just the statements the repo issues here,
 * against in-memory tables, with Postgres' semantics for the parts
 * that matter (max(attempt_number)+1, latest-first ref resolution).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PaymentsRepo } from '@primemarketpay/db';

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';

interface AttemptRow {
  charge_id: string;
  provider_key: string;
  attempt_number: number;
  provider_ref: string | null;
}

interface ChargeRec {
  id: string;
  public_id: string;
  intent_id: string;
  merchant_id: string;
  mode: string;
  amount: string;
  currency: string;
  status: string;
  settled_provider_key: string | null;
  primemarketpay_fee_minor_pinned: string | null;
  intent_public_id: string;
  reference: string;
}

function makeRepo() {
  const attempts: AttemptRow[] = [];
  const charges = new Map<string, ChargeRec>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.join(' ').replace(/\s+/g, ' ');

    if (text.includes('INSERT INTO payment_intents')) {
      // createIntentWithCharge, statement 1 of 3: remember nothing —
      // the charge insert below carries the intent's public identity
      // positionally from the same call's values.
      return [];
    }
    if (text.includes('INSERT INTO charges')) {
      // The deferral (2026-11-23) made the born status a parameter
      // (${initialStatus}) instead of the literal 'requires_action',
      // so the values are now
      // [id, publicId, intentId, merchantId, mode, amount, currency,
      //  status, pinned] — nine, not eight. Destructure the status
      // from the parameter instead of hard-coding it.
      const [id, publicId, intentId, merchantId, mode, amount, currency, status, pinned] = values as string[];
      // The intent insert ran first with its public id/reference in
      // the same transaction; recover them from the pending intent
      // stash the fake keeps below.
      const pending = pendingIntent;
      charges.set(id!, {
        id: id!, public_id: publicId!, intent_id: intentId!, merchant_id: merchantId!,
        mode: mode!, amount: amount!, currency: currency!, status: status!,
        settled_provider_key: null,
        primemarketpay_fee_minor_pinned: pinned ?? null,
        intent_public_id: pending?.publicId ?? 'pi_unknown',
        reference: pending?.reference ?? 'unknown',
      });
      return [];
    }
    if (text.includes('INSERT INTO provider_attempts')) {
      if (text.includes('MAX(attempt_number)')) {
        // appendAttemptProviderRef: values are
        // [chargeId, merchantId, mode, providerKey, adapterVersion,
        //  chargeId (subquery), operation, providerRef].
        const [chargeId, , , providerKey, , , , providerRef] = values as string[];
        const next = attempts
          .filter((a) => a.charge_id === chargeId)
          .reduce((max, a) => Math.max(max, a.attempt_number), 0) + 1;
        attempts.push({ charge_id: chargeId!, provider_key: providerKey!, attempt_number: next, provider_ref: providerRef! });
        return [];
      }
      // createIntentWithCharge, statement 3 of 3: attempt_number is
      // the literal 1 in the SQL; values are
      // [chargeId, merchantId, mode, providerKey, adapterVersion, providerRef].
      const [chargeId, , , providerKey, , providerRef] = values as string[];
      attempts.push({ charge_id: chargeId!, provider_key: providerKey!, attempt_number: 1, provider_ref: providerRef! });
      return [];
    }
    if (text.includes('UPDATE provider_attempts')) {
      // updateAttemptProviderRef: [providerRef, chargeId] — rewrite
      // ONLY the max-attempt row.
      const [providerRef, chargeId] = values as string[];
      const mine = attempts.filter((a) => a.charge_id === chargeId);
      const latest = mine.reduce((a, b) => (b.attempt_number > a.attempt_number ? b : a), mine[0]!);
      if (latest) latest.provider_ref = providerRef!;
      return [];
    }
    if (text.includes('FROM provider_attempts pa')) {
      // findChargeByProviderRef: [providerKey, providerRef], latest
      // attempt first, joined to its charge.
      const [providerKey, providerRef] = values as string[];
      const match = attempts
        .filter((a) => a.provider_key === providerKey && a.provider_ref === providerRef)
        .sort((a, b) => b.attempt_number - a.attempt_number)[0];
      if (!match) return [];
      const c = charges.get(match.charge_id);
      if (!c) return [];
      return [{
        id: c.id, public_id: c.public_id, intent_id: c.intent_id, merchant_id: c.merchant_id,
        mode: c.mode, amount: c.amount, currency: c.currency, status: c.status,
        settled_provider_key: c.settled_provider_key,
        primemarketpay_fee_minor_pinned: c.primemarketpay_fee_minor_pinned,
        intent_public_id: c.intent_public_id, reference: c.reference,
      }];
    }
    throw new Error(`attempts fake: unhandled statement: ${text.slice(0, 90)}`);
  };

  // The three createIntentWithCharge inserts share one call's values;
  // the fake stashes the intent insert's public id + reference so the
  // charge row can join back to them, as the real JOIN would.
  let pendingIntent: { publicId: string; reference: string } | null = null;
  const baseSql = sql;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wrapped = async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.join(' ').replace(/\s+/g, ' ');
    if (text.includes('INSERT INTO payment_intents')) {
      // values: [intentId, intentPublicId, merchantId, mode, amount,
      // currency, reference, ...]
      pendingIntent = { publicId: String(values[1]), reference: String(values[6]) };
    }
    return baseSql(strings, ...values);
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (wrapped as any).transaction = async (queries: Array<Promise<unknown>>) => { await Promise.all(queries); };

  const repo = new PaymentsRepo(wrapped as never);
  return { repo, attempts, charges };
}

async function createCharge(repo: PaymentsRepo) {
  return repo.createIntentWithCharge({
    merchantId: MERCHANT_ID,
    mode: 'test',
    amountMinor: 5100n,
    currency: 'GHS',
    reference: 'order-1',
    description: 'Test payment',
    method: 'mobile_money',
    network: 'MTN',
    customerMsisdn: '0244123456',
    providerKey: 'mock',
    adapterVersion: 'v1',
    providerRef: 'order-1',
  });
}

test('re-initiation appends: the old ref still resolves, the new ref resolves to the same charge', async () => {
  const { repo, attempts } = makeRepo();
  const created = await createCharge(repo);

  const before = await repo.findChargeByProviderRef('mock', 'order-1');
  assert.ok(before);
  assert.equal(before.publicId, created.chargePublicId);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]!.attempt_number, 1);

  // The checkout retry: a terminal-dead charge re-initiates with a
  // fresh gateway ref. This must APPEND, not overwrite.
  await repo.appendAttemptProviderRef({
    chargeId: created.chargeId,
    merchantId: MERCHANT_ID,
    mode: 'test',
    providerKey: 'mock',
    adapterVersion: 'v1',
    providerRef: 'MOCK-order-1-momo-1729000000000',
  });

  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts.map((a) => a.attempt_number), [1, 2]);
  // The first prompt's evidence is untouched — THE regression check.
  assert.equal(attempts[0]!.provider_ref, 'order-1');
  assert.equal(attempts[1]!.provider_ref, 'MOCK-order-1-momo-1729000000000');

  // A late approval of the FIRST prompt still finds its charge…
  const oldRef = await repo.findChargeByProviderRef('mock', 'order-1');
  assert.ok(oldRef);
  assert.equal(oldRef.id, created.chargeId);
  // …and the new prompt resolves to the very same charge.
  const newRef = await repo.findChargeByProviderRef('mock', 'MOCK-order-1-momo-1729000000000');
  assert.ok(newRef);
  assert.equal(newRef.id, created.chargeId);

  // Ref resolution stays scoped by provider: another gateway
  // presenting the same string matches nothing.
  assert.equal(await repo.findChargeByProviderRef('other-gateway', 'order-1'), null);
});

test('appends keep numbering monotonically across repeated re-initiations', async () => {
  const { repo, attempts } = makeRepo();
  const created = await createCharge(repo);
  for (const ref of ['MOCK-retry-2', 'MOCK-retry-3']) {
    await repo.appendAttemptProviderRef({
      chargeId: created.chargeId, merchantId: MERCHANT_ID, mode: 'test',
      providerKey: 'mock', adapterVersion: 'v1', providerRef: ref,
    });
  }
  assert.deepEqual(attempts.map((a) => a.attempt_number), [1, 2, 3]);
  for (const ref of ['order-1', 'MOCK-retry-2', 'MOCK-retry-3']) {
    const found = await repo.findChargeByProviderRef('mock', ref);
    assert.equal(found?.id, created.chargeId, ref);
  }
});

test('updateAttemptProviderRef still corrects ONLY the latest row (initial-creation flow)', async () => {
  const { repo, attempts } = makeRepo();
  const created = await createCharge(repo);
  await repo.appendAttemptProviderRef({
    chargeId: created.chargeId, merchantId: MERCHANT_ID, mode: 'test',
    providerKey: 'mock', adapterVersion: 'v1', providerRef: 'MOCK-second',
  });
  // The gateway-issued ref correction targets the newest attempt;
  // attempt 1's ref is evidence and survives.
  await repo.updateAttemptProviderRef(created.chargeId, 'MOCK-second-issued');
  assert.equal(attempts[0]!.provider_ref, 'order-1');
  assert.equal(attempts[1]!.provider_ref, 'MOCK-second-issued');
  assert.ok(await repo.findChargeByProviderRef('mock', 'order-1'));
  assert.ok(await repo.findChargeByProviderRef('mock', 'MOCK-second-issued'));
});
