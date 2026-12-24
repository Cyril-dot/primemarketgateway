/**
 * Status transition legality — enforced in application code.
 *
 * updateChargeStatus used to delegate legality entirely to the
 * database trigger (migrations 004/016). The repo now mirrors that
 * table (LEGAL_STATUS_TRANSITIONS) and refuses illegal moves BEFORE
 * any UPDATE runs. The case that matters (owner requirement,
 * 2026-10-20): a late success callback must never resurrect a failed
 * or expired charge — sibling isolation cannot depend on a trigger
 * that a production database might be missing.
 *
 * The sql fake implements just the three statements updateChargeStatus
 * issues, against in-memory charge/intent rows, in the style of
 * provider-attempts.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PaymentsRepo,
  IllegalStatusTransitionError,
  isLegalStatusTransition,
  type PaymentStatus,
} from '@primemarketpay/db';

function makeRepo() {
  const charges = new Map<string, { status: PaymentStatus; intentId: string }>();
  const intents = new Map<string, { status: PaymentStatus }>();
  let seq = 0;

  function seed(status: PaymentStatus): string {
    seq += 1;
    const chargeId = `chg-uuid-${seq}`;
    const intentId = `int-uuid-${seq}`;
    charges.set(chargeId, { status, intentId });
    intents.set(intentId, { status });
    return chargeId;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.join(' ').replace(/\s+/g, ' ');

    if (text.includes('SELECT status FROM charges')) {
      const rec = charges.get(String(values[0]));
      return rec ? [{ status: rec.status }] : [];
    }
    if (text.includes('UPDATE payment_intents SET status')) {
      // values: [status, chargeId, status]
      const [status, chargeId] = values as [PaymentStatus, string];
      const charge = charges.get(chargeId);
      const intent = charge && intents.get(charge.intentId);
      if (intent && intent.status !== status) intent.status = status;
      return [];
    }
    if (text.includes('UPDATE charges SET status')) {
      // values: [status, settledKey, fees…, status, chargeId, previous]
      // — the conditional claim (2026-11-27): the row moves only
      // while it still holds the previous status, and RETURNING id
      // reports whether the claim won.
      const status = values[0] as PaymentStatus;
      const chargeId = String(values[values.length - 2]);
      const previous = values[values.length - 1] as PaymentStatus;
      const rec = charges.get(chargeId);
      if (rec && rec.status === previous) {
        rec.status = status;
        return [{ id: chargeId }];
      }
      return [];
    }
    throw new Error(`transitions fake: unhandled statement: ${text.slice(0, 90)}`);
  };

  const repo = new PaymentsRepo(sql as never);
  return { repo, seed, charges, intents };
}

test('failed → succeeded is refused in application code, before any UPDATE runs', async () => {
  const { repo, seed, charges, intents } = makeRepo();
  const id = seed('failed');

  await assert.rejects(
    repo.updateChargeStatus(id, 'succeeded'),
    (err: unknown) => {
      assert.ok(err instanceof IllegalStatusTransitionError);
      // Same shape as the database trigger's refusal, so callers that
      // tolerate one tolerate the other.
      assert.equal((err as IllegalStatusTransitionError).code, '23514');
      assert.equal((err as Error).message, 'Illegal status transition failed → succeeded on charges');
      return true;
    },
  );

  // Neither the charge nor its intent moved — the refusal precedes
  // both UPDATEs.
  assert.equal(charges.get(id)?.status, 'failed');
  assert.equal(intents.get(charges.get(id)!.intentId)?.status, 'failed');
});

test('every terminal state refuses every outgoing move', async () => {
  const { repo, seed, charges } = makeRepo();
  const terminals: PaymentStatus[] = ['failed', 'expired', 'reversed'];
  const targets: PaymentStatus[] = ['succeeded', 'failed', 'expired', 'processing', 'manual_review'];

  for (const from of terminals) {
    for (const to of targets) {
      if (from === to) continue; // same-status is a no-op, tested below
      const id = seed(from);
      await assert.rejects(
        repo.updateChargeStatus(id, to),
        IllegalStatusTransitionError,
        `${from} → ${to} must be refused`,
      );
      assert.equal(charges.get(id)?.status, from, `${from} charge must not move to ${to}`);
    }
  }
});

test('unknown → processing is refused — the state machine’s headline rule', async () => {
  // Allowing this would let a retry path re-issue a charge whose
  // customer may already have been debited.
  const { repo, seed, charges } = makeRepo();
  const id = seed('unknown');
  await assert.rejects(repo.updateChargeStatus(id, 'processing'), IllegalStatusTransitionError);
  assert.equal(charges.get(id)?.status, 'unknown');
});

test('succeeded can only be reversed; created cannot jump straight to succeeded', async () => {
  const { repo, seed } = makeRepo();
  await assert.rejects(repo.updateChargeStatus(seed('succeeded'), 'failed'), IllegalStatusTransitionError);
  await assert.rejects(repo.updateChargeStatus(seed('created'), 'succeeded'), IllegalStatusTransitionError);
  await assert.rejects(repo.updateChargeStatus(seed('processing'), 'manual_review'), IllegalStatusTransitionError);
});

test('same-status is a no-op, not a refusal — even for terminal states', async () => {
  const { repo, seed } = makeRepo();
  for (const status of ['failed', 'expired', 'succeeded', 'requires_action'] as PaymentStatus[]) {
    const id = seed(status);
    const result = await repo.updateChargeStatus(id, status);
    assert.deepEqual(result, { changed: false, previous: status });
  }
});

test('the legal table still moves charge and intent together (004 as amended by 016)', async () => {
  const { repo, seed, charges, intents } = makeRepo();
  const legal: Array<[PaymentStatus, PaymentStatus]> = [
    ['created', 'requires_action'], ['created', 'processing'], ['created', 'failed'], ['created', 'expired'],
    ['requires_action', 'processing'], ['requires_action', 'succeeded'], ['requires_action', 'failed'],
    ['requires_action', 'expired'], ['requires_action', 'unknown'], ['requires_action', 'manual_review'],
    ['processing', 'succeeded'], ['processing', 'failed'], ['processing', 'unknown'],
    ['unknown', 'succeeded'], ['unknown', 'failed'], ['unknown', 'manual_review'],
    ['manual_review', 'succeeded'], ['manual_review', 'failed'],
    ['succeeded', 'reversed'],
  ];

  for (const [from, to] of legal) {
    assert.equal(isLegalStatusTransition(from, to), true, `${from} → ${to} must be legal`);
    const id = seed(from);
    const result = await repo.updateChargeStatus(id, to);
    assert.deepEqual(result, { changed: true, previous: from }, `${from} → ${to}`);
    assert.equal(charges.get(id)?.status, to);
    assert.equal(intents.get(charges.get(id)!.intentId)?.status, to, 'the intent tracks the charge');
  }
});

test('the exported legality helper agrees with the trigger table on illegal pairs', () => {
  const illegal: Array<[PaymentStatus, PaymentStatus]> = [
    ['failed', 'succeeded'], ['expired', 'succeeded'], ['reversed', 'succeeded'],
    ['unknown', 'processing'], ['processing', 'manual_review'], ['succeeded', 'failed'],
    ['created', 'succeeded'], ['created', 'manual_review'], ['manual_review', 'processing'],
  ];
  for (const [from, to] of illegal) {
    assert.equal(isLegalStatusTransition(from, to), false, `${from} → ${to} must be illegal`);
  }
});
