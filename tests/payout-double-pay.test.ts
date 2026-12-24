/**
 * Payout double-pay blocks (owner order, 2026-11-27 — "permanent fix
 * so payout is not double-paid or over-paid").
 *
 * What is proven here, against the real PayoutDispatcher:
 *
 *   - two dispatchers racing the same payout send once (the atomic
 *     claim: approved -> processing, only if still approved, in the
 *     same step that records the attempt);
 *   - a timed-out dispatch is never re-sent: the retry is refused,
 *     and the row waits for a human;
 *   - a payout the gateway already accepted is never re-sent —
 *     pollProcessing re-queries it to paid instead;
 *   - a retry with no provider ref on file is refused, and a
 *     stranded claim (processing, no ref, old claim) is recovered
 *     to `unknown`, never re-sent;
 *   - an over-amount dispatch is refused (net above requested, or
 *     a send fee that pushes the send above the requested amount);
 *   - markPaid twice is a no-op; a failed payout reverses exactly
 *     once;
 *   - the sweep never re-dispatches a processing row; a parked
 *     `requested` row dispatches through the claim (migration 040).
 *
 * The fake PayoutRepo below mirrors the real repo's conditional
 * semantics exactly (every status flip is conditional on the row
 * still being where the caller thinks it is, and reports whether
 * it won) — the repo-level tests at the bottom run the REAL
 * PayoutRepo over an in-memory sql fake, so the SQL itself is
 * exercised too.
 *
 * Yebeck takes no reference or idempotency key on a disbursement
 * (see the adapter header: the POST body carries amount +
 * narration + recipient only), so none of this relies on the
 * gateway deduping for us — the claim + re-query-first are the
 * blocks.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PayoutDispatcher } from '@primemarketpay/worker';
import { PayoutRepo, providerSendFeeMinor, type DispatchablePayout, type PayoutRepo as PayoutRepoType } from '@primemarketpay/db';
import type { PaymentProvider, ProviderResult, PayoutAck } from '@primemarketpay/providers-contract';

const MERCHANT = '11111111-1111-4111-8111-111111111111';

/* ------------------------------------------------------------------ *
 * In-memory PayoutRepo — conditional semantics mirroring the real one
 * ------------------------------------------------------------------ */

type RowStatus = 'requested' | 'pending_approval' | 'approved' | 'processing' | 'unknown' | 'paid' | 'failed' | 'rejected' | 'awaiting_code';

interface Row {
  id: string;
  publicId: string;
  status: RowStatus;
  providerRef: string | null;
  token: string | null;
  claimedAt: Date | null;
  amountMinor: bigint;
  netMinor: bigint;
  dispatchAttempts: number;
  lastErrorCode: string | null;
  consecutive: number;
  failureReason: string | null;
  scheduledFor: Date | null;
  notifications: string[];
}

const DISPATCHABLE: RowStatus[] = ['approved', 'requested', 'pending_approval'];

function fakePayouts() {
  const rows = new Map<string, Row>();
  const calls = { markPaidWins: 0, markFailedWins: 0 };

  function seed(input: Partial<Row> & { id: string; publicId: string }): Row {
    const row: Row = {
      status: 'approved',
      providerRef: null,
      token: null,
      claimedAt: null,
      amountMinor: 10_000n,
      netMinor: 9_500n,
      dispatchAttempts: 0,
      lastErrorCode: null,
      consecutive: 0,
      failureReason: null,
      scheduledFor: null,
      notifications: [],
      ...input,
    };
    rows.set(row.id, row);
    return row;
  }

  const repo = {
    rows,
    calls,
    seed,
    async claimDispatch(id: string, token: string, leaseSeconds = 300): Promise<'claimed' | 'held' | 'unavailable'> {
      const row = rows.get(id);
      if (!row) return 'held';
      const leaseFree = row.claimedAt === null || row.claimedAt.getTime() < Date.now() - leaseSeconds * 1000;
      if (!DISPATCHABLE.includes(row.status) || !leaseFree) return 'held';
      row.status = 'processing';
      row.claimedAt = new Date();
      row.token = token;
      return 'claimed';
    },
    async releaseDispatch(id: string, token: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row || row.token !== token || row.status !== 'processing' || row.providerRef !== null) return false;
      row.status = 'approved';
      row.token = null;
      row.claimedAt = null;
      return true;
    },
    async releaseDispatchClaim(id: string, token: string): Promise<void> {
      const row = rows.get(id);
      if (row && row.token === token) {
        row.token = null;
        row.claimedAt = null;
      }
    },
    async recordDispatchAccepted(id: string, _providerKey: string, providerRef: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row || row.status !== 'processing' || row.providerRef !== null) return false;
      row.providerRef = providerRef;
      row.dispatchAttempts += 1;
      return true;
    },
    async markProcessing(id: string, _providerKey: string, providerRef: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row || !DISPATCHABLE.includes(row.status)) return false;
      row.status = 'processing';
      row.providerRef = providerRef;
      row.dispatchAttempts += 1;
      return true;
    },
    async markPaid(id: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row || (row.status !== 'processing' && row.status !== 'unknown')) return false;
      row.status = 'paid';
      row.failureReason = null;
      row.notifications.push('payout_paid');
      calls.markPaidWins += 1;
      return true;
    },
    async markFailed(id: string, reason: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row || (row.status !== 'processing' && row.status !== 'unknown')) return false;
      row.status = 'failed';
      row.failureReason = reason;
      row.notifications.push('payout_failed');
      calls.markFailedWins += 1;
      return true;
    },
    async markFailedBeforeDispatch(id: string, reason: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row) return false;
      const dispatchable = DISPATCHABLE.includes(row.status) || row.status === 'processing';
      if (!dispatchable || row.providerRef !== null) return false;
      row.status = 'failed';
      row.failureReason = reason;
      row.dispatchAttempts += 1;
      row.notifications.push('payout_failed');
      return true;
    },
    async markUnknown(id: string, reason: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row) return false;
      const ok = DISPATCHABLE.includes(row.status) || row.status === 'processing';
      if (!ok) return false;
      row.status = 'unknown';
      row.failureReason = reason;
      row.notifications.push('payout_unknown');
      return true;
    },
    async recordTerminalDispatchFailure(id: string, reason: string, code: string): Promise<number> {
      const row = rows.get(id);
      if (!row) return 1;
      row.dispatchAttempts += 1;
      row.failureReason = reason;
      row.consecutive = row.lastErrorCode === code ? row.consecutive + 1 : 1;
      row.lastErrorCode = code;
      return row.consecutive;
    },
    async recordDispatchAttemptFailed(id: string, reason: string): Promise<void> {
      const row = rows.get(id);
      if (row) {
        row.dispatchAttempts += 1;
        row.failureReason = reason;
      }
    },
    async deferDispatch(id: string, until: Date): Promise<void> {
      const row = rows.get(id);
      if (row) row.scheduledFor = until;
    },
    async countDispatchedSince(): Promise<number> {
      return 0;
    },
    async findDueForDispatch(): Promise<DispatchablePayout[]> {
      return [...rows.values()]
        .filter((r) => DISPATCHABLE.includes(r.status))
        .map((r) => toPayout(r));
    },
    async findProcessing(): Promise<Array<DispatchablePayout & { providerRef: string }>> {
      return [...rows.values()]
        .filter((r) => (r.status === 'processing' || r.status === 'unknown') && r.providerRef !== null)
        .map((r) => ({ ...toPayout(r), providerRef: r.providerRef as string }));
    },
    async findStrandedDispatches(_mode: string, olderThanMinutes = 10): Promise<Array<DispatchablePayout & { claimedAt: Date }>> {
      return [...rows.values()]
        .filter(
          (r) =>
            r.status === 'processing' &&
            r.providerRef === null &&
            r.claimedAt !== null &&
            r.claimedAt.getTime() < Date.now() - olderThanMinutes * 60_000,
        )
        .map((r) => ({ ...toPayout(r), claimedAt: r.claimedAt as Date }));
    },
    async recordProviderFee(): Promise<void> {},
    async withdrawalCommissionInputs(): Promise<{ overrideBps: number | null; requestedBps: number | null }> {
      return { overrideBps: null, requestedBps: null };
    },
  };

  function toPayout(r: Row): DispatchablePayout {
    return {
      id: r.id,
      publicId: r.publicId,
      merchantId: MERCHANT,
      mode: 'live',
      amountMinor: r.amountMinor,
      netMinor: r.netMinor,
      currency: 'GHS',
      source: 'merchant_requested',
      destination: {
        kind: 'mobile_money',
        accountNumber: '0248774213',
        accountName: 'Test User',
        bankCode: null,
        network: 'MTN',
      },
      providerKey: null,
      status: r.status,
      providerRef: r.providerRef,
      providerFeeMinor: null,
      dispatchAttempts: r.dispatchAttempts,
    };
  }

  return { repo, rows, calls, toPayout };
}

/* ------------------------------------------------------------------ *
 * Harness
 * ------------------------------------------------------------------ */

function fakeLedger() {
  const entries: Array<{ idempotencyKey: string }> = [];
  return {
    entries,
    async writeEntry(entry: { idempotencyKey: string }) {
      const replay = entries.some((e) => e.idempotencyKey === entry.idempotencyKey);
      if (!replay) entries.push({ idempotencyKey: entry.idempotencyKey });
      return { entryId: 'e1', written: !replay, postingCount: 6 };
    },
  };
}

function stubProvider(behavior: {
  initiate?: (req: { amount: { amount: bigint } }) => ProviderResult<PayoutAck>;
  queryStatus?: (ref: string) => ProviderResult<{ status: string; providerRef: string }>;
}) {
  const calls = { initiate: [] as Array<{ amount: { amount: bigint } }>, query: [] as string[] };
  const provider = {
    key: 'yebeck',
    version: 'v1',
    capabilities: { payouts: true },
    async initiatePayout(req: { amount: { amount: bigint } }) {
      calls.initiate.push(req);
      if (!behavior.initiate) throw new Error('stub provider: no initiate behaviour set');
      return behavior.initiate(req);
    },
    async queryPayoutStatus(ref: string) {
      calls.query.push(ref);
      if (!behavior.queryStatus) throw new Error('stub provider: no queryStatus behaviour set');
      return behavior.queryStatus(ref);
    },
  } as unknown as PaymentProvider;
  return { provider, calls };
}

function ok<T>(value: T): ProviderResult<T> {
  return { ok: true, value } as ProviderResult<T>;
}

function err(code: string, message: string, httpStatus?: number): ProviderResult<never> {
  return { ok: false, error: { code, message, ...(httpStatus !== undefined ? { httpStatus } : {}) } } as ProviderResult<never>;
}

function dispatcher(
  payouts: unknown,
  ledger: ReturnType<typeof fakeLedger>,
  provider: PaymentProvider,
  extra: Record<string, unknown> = {},
) {
  return new PayoutDispatcher({
    payouts: payouts as PayoutRepoType,
    ledger: ledger as never,
    providers: new Map([['yebeck', provider]]),
    mode: 'all',
    defaultProviderKey: 'yebeck',
    log: () => {},
    dispatchIntervalMs: 0,
    sleep: async () => {},
    ...extra,
  } as never);
}

function payout(over: Partial<DispatchablePayout> = {}): DispatchablePayout {
  return {
    id: 'po-uuid-1',
    publicId: 'po_test1',
    merchantId: MERCHANT,
    mode: 'live',
    amountMinor: 10_000n,
    netMinor: 9_500n,
    currency: 'GHS',
    source: 'merchant_requested',
    destination: {
      kind: 'mobile_money',
      accountNumber: '0248774213',
      accountName: 'Test User',
      bankCode: null,
      network: 'MTN',
    },
    providerKey: null,
    status: 'approved',
    providerRef: null,
    providerFeeMinor: null,
    dispatchAttempts: 0,
    ...over,
  };
}

/* ------------------------------------------------------------------ *
 * The race — the claim itself
 * ------------------------------------------------------------------ */

test('two dispatchers racing the same payout send once', async () => {
  const h = fakePayouts();
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1' });
  const ledger = fakeLedger();
  const { provider, calls } = stubProvider({
    initiate: () => ok({ providerRef: 'MVN-1', status: 'processing', raw: {} }),
  });
  const d1 = dispatcher(h.repo, ledger, provider);
  const d2 = dispatcher(h.repo, ledger, provider);
  const p = payout();

  const [o1, o2] = await Promise.all([d1.dispatchOne(p), d2.dispatchOne(p)]);

  // Exactly one provider call, exactly one ledger debit.
  assert.equal(calls.initiate.length, 1, 'the gateway must see one disbursement, not two');
  assert.equal(ledger.entries.length, 1, 'one payout_initiated entry');
  assert.equal(ledger.entries[0]?.idempotencyKey, 'payout_initiated:po_test1');
  // The provider was told to send exactly the pinned net (less the
  // rail's send fee, zero on Yebeck) — never the gross, never more.
  const sent = calls.initiate[0]?.amount.amount;
  assert.equal(sent, 9_500n - providerSendFeeMinor(9_500n, 'yebeck'));
  // One winner, one skip — and the row is processing with the ref.
  const kinds = [o1.kind, o2.kind].sort();
  assert.deepEqual(kinds, ['sent', 'skipped']);
  assert.equal(h.rows.get('po-uuid-1')?.status, 'processing');
  assert.equal(h.rows.get('po-uuid-1')?.providerRef, 'MVN-1');
});

test('the sweep never re-dispatches a processing row', async () => {
  const h = fakePayouts();
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1', status: 'processing', providerRef: 'MVN-1' });
  const ledger = fakeLedger();
  const { provider, calls } = stubProvider({
    initiate: () => ok({ providerRef: 'MVN-2', status: 'processing', raw: {} }),
  });
  const d = dispatcher(h.repo, ledger, provider);

  const out = await d.sweep();

  assert.equal(out.examined, 0);
  assert.equal(out.sent, 0);
  assert.equal(calls.initiate.length, 0, 'a processing row is not due, so the sweep must not touch the gateway');
});

test('a parked requested row dispatches through the claim (migration 040)', async () => {
  const h = fakePayouts();
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1', status: 'requested' });
  const ledger = fakeLedger();
  const { provider, calls } = stubProvider({
    initiate: () => ok({ providerRef: 'MVN-1', status: 'processing', raw: {} }),
  });
  const d = dispatcher(h.repo, ledger, provider);

  const out = await d.dispatchOne(payout({ status: 'requested' }));

  assert.equal(out.kind, 'sent');
  assert.equal(calls.initiate.length, 1);
  assert.equal(h.rows.get('po-uuid-1')?.status, 'processing');
  assert.equal(h.rows.get('po-uuid-1')?.providerRef, 'MVN-1');
});

/* ------------------------------------------------------------------ *
 * Re-query before re-send — the timed-out dispatch
 * ------------------------------------------------------------------ */

test('a timed-out dispatch is never re-sent — the retry is refused and the row waits for a human', async () => {
  const h = fakePayouts();
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1' });
  const ledger = fakeLedger();
  const { provider, calls } = stubProvider({
    // The gateway times out: we do not know whether the money moved.
    initiate: () => err('AMBIGUOUS', 'yebeck.payout timed out'),
  });
  const d = dispatcher(h.repo, ledger, provider);

  const out = await d.dispatchOne(payout());
  assert.equal(out.kind, 'unknown');
  assert.equal(calls.initiate.length, 1);
  assert.equal(h.rows.get('po-uuid-1')?.status, 'unknown');
  assert.equal(h.rows.get('po-uuid-1')?.providerRef, null);

  // The retry — same payout, no reference on file — is refused, not
  // blindly re-sent. The claim cannot save this: the row is unknown
  // and therefore not dispatchable.
  const retry = await d.dispatchOne(h.toPayout(h.rows.get('po-uuid-1')!));
  assert.equal(retry.kind, 'skipped');
  assert.equal((retry as { reason?: string }).reason, 'not_dispatchable');
  assert.equal(calls.initiate.length, 1, 'still exactly one provider call');

  // pollProcessing has nothing to re-query (no reference) and sends
  // nothing either — the row waits for a human to check the gateway.
  const polled = await d.pollProcessing();
  assert.equal(polled.examined, 0);
  assert.equal(polled.resolved, 0);
  assert.equal(calls.initiate.length, 1);
  assert.equal(h.rows.get('po-uuid-1')?.status, 'unknown');
});

test('a payout the gateway already accepted is never re-sent — pollProcessing re-queries it to paid', async () => {
  const h = fakePayouts();
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1', status: 'processing', providerRef: 'MVN-9' });
  const ledger = fakeLedger();
  const { provider, calls } = stubProvider({
    initiate: () => ok({ providerRef: 'MVN-OTHER', status: 'processing', raw: {} }),
    queryStatus: () => ok({ status: 'succeeded', providerRef: 'MVN-9' }),
  });
  const d = dispatcher(h.repo, ledger, provider);

  // A direct re-dispatch attempt is refused: the reference is on file.
  const retry = await d.dispatchOne(h.toPayout(h.rows.get('po-uuid-1')!));
  assert.equal(retry.kind, 'skipped');
  assert.equal((retry as { reason?: string }).reason, 'already_dispatched');
  assert.equal(calls.initiate.length, 0, 'the gateway must never see a second disbursement for this payout');

  // Resolution goes through the re-query, not a re-send.
  const polled = await d.pollProcessing();
  assert.equal(polled.examined, 1);
  assert.equal(polled.resolved, 1);
  assert.equal(calls.query.length, 1);
  assert.equal(calls.query[0], 'MVN-9');
  assert.equal(h.rows.get('po-uuid-1')?.status, 'paid');
  assert.equal(calls.initiate.length, 0);
});

test('a retry with no provider ref on file is refused — a stranded claim recovers to unknown, never re-sent', async () => {
  const h = fakePayouts();
  // The process died between the claim and the provider call: the
  // row is processing, no reference, claim 20 minutes old.
  const twentyMinutesAgo = new Date(Date.now() - 20 * 60_000);
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1', status: 'processing', claimedAt: twentyMinutesAgo, token: 'dead-token' });
  const ledger = fakeLedger();
  const { provider, calls } = stubProvider({
    initiate: () => ok({ providerRef: 'MVN-1', status: 'processing', raw: {} }),
  });
  const d = dispatcher(h.repo, ledger, provider);

  // The recovery marks it unknown — it does NOT re-send it.
  const polled = await d.pollProcessing();
  assert.equal(polled.resolved, 1);
  assert.equal(calls.initiate.length, 0);
  assert.equal(h.rows.get('po-uuid-1')?.status, 'unknown');

  // And a retry of the unknown row is refused outright.
  const retry = await d.dispatchOne(h.toPayout(h.rows.get('po-uuid-1')!));
  assert.equal(retry.kind, 'skipped');
  assert.equal((retry as { reason?: string }).reason, 'not_dispatchable');
  assert.equal(calls.initiate.length, 0);
});

test('a fresh claim is not stranded — pollProcessing leaves a young processing row alone', async () => {
  const h = fakePayouts();
  const oneMinuteAgo = new Date(Date.now() - 60_000);
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1', status: 'processing', claimedAt: oneMinuteAgo, token: 'live-token' });
  const ledger = fakeLedger();
  const { provider } = stubProvider({});
  const d = dispatcher(h.repo, ledger, provider);

  const polled = await d.pollProcessing();
  assert.equal(polled.resolved, 0);
  assert.equal(h.rows.get('po-uuid-1')?.status, 'processing', 'a dispatch still in flight must not be escalated');
});

/* ------------------------------------------------------------------ *
 * Amount — never over-paid
 * ------------------------------------------------------------------ */

test('an over-amount dispatch is refused — net above the requested amount', async () => {
  const h = fakePayouts();
  // A corrupt row: the net exceeds what was requested.
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1', amountMinor: 10_000n, netMinor: 10_500n });
  const ledger = fakeLedger();
  const { provider, calls } = stubProvider({
    initiate: () => ok({ providerRef: 'MVN-1', status: 'processing', raw: {} }),
  });
  const d = dispatcher(h.repo, ledger, provider);
  const p = payout({ amountMinor: 10_000n, netMinor: 10_500n });

  // Strike 1: refused, still approved, nothing sent.
  const first = await d.dispatchOne(p);
  assert.equal(first.kind, 'failed');
  assert.equal(calls.initiate.length, 0, 'the gateway must never be told to send more than requested');
  assert.equal(h.rows.get('po-uuid-1')?.status, 'approved');

  // Strike 2 with the same refusal: failed, and still nothing sent.
  const second = await d.dispatchOne(p);
  assert.equal(second.kind, 'failed');
  assert.equal(calls.initiate.length, 0);
  assert.equal(h.rows.get('po-uuid-1')?.status, 'failed');
  assert.equal(ledger.entries.length, 0);
});

test('an over-amount dispatch is refused — a send fee that pushes the send above the requested amount', async () => {
  const h = fakePayouts();
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1' });
  const ledger = fakeLedger();
  const { provider, calls } = stubProvider({
    initiate: () => ok({ providerRef: 'MVN-1', status: 'processing', raw: {} }),
  });
  // A misconfigured fee schedule returning a NEGATIVE fee would make
  // the provider send more than the requested amount — refused.
  const d = dispatcher(h.repo, ledger, provider, {
    sendFeeMinorFor: () => -1_000n,
  });

  const out = await d.dispatchOne(payout());
  assert.equal(out.kind, 'failed');
  assert.equal(calls.initiate.length, 0);
  assert.equal(h.rows.get('po-uuid-1')?.status, 'approved');
});

test('a non-positive net is refused, never sent', async () => {
  const h = fakePayouts();
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1', amountMinor: 10_000n, netMinor: 0n });
  const ledger = fakeLedger();
  const { provider, calls } = stubProvider({
    initiate: () => ok({ providerRef: 'MVN-1', status: 'processing', raw: {} }),
  });
  const d = dispatcher(h.repo, ledger, provider);

  const out = await d.dispatchOne(payout({ amountMinor: 10_000n, netMinor: 0n }));
  assert.equal(out.kind, 'failed');
  assert.equal(calls.initiate.length, 0);
});

/* ------------------------------------------------------------------ *
 * markPaid once, reversal once
 * ------------------------------------------------------------------ */

test('markPaid twice is a no-op — two concurrent polls pay the merchant once', async () => {
  const h = fakePayouts();
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1', status: 'processing', providerRef: 'MVN-9' });
  const ledger = fakeLedger();
  const { provider } = stubProvider({
    queryStatus: () => ok({ status: 'succeeded', providerRef: 'MVN-9' }),
  });
  const d = dispatcher(h.repo, ledger, provider);

  const [r1, r2] = await Promise.all([d.pollProcessing(), d.pollProcessing()]);
  assert.equal(r1.resolved + r2.resolved, 1, 'exactly one poll may resolve the payout');
  assert.equal(h.calls.markPaidWins, 1);
  assert.equal(h.rows.get('po-uuid-1')?.status, 'paid');
  assert.deepEqual(h.rows.get('po-uuid-1')?.notifications, ['payout_paid'], 'one paid notice, not two');

  // And the repo itself: a second markPaid is a no-op.
  assert.equal(await h.repo.markPaid('po-uuid-1'), false);
});

test('a failed payout reverses exactly once — two concurrent polls write one reversal', async () => {
  const h = fakePayouts();
  h.repo.seed({ id: 'po-uuid-1', publicId: 'po_test1', status: 'processing', providerRef: 'MVN-9' });
  const ledger = fakeLedger();
  const { provider } = stubProvider({
    queryStatus: () => ok({ status: 'failed', providerRef: 'MVN-9' }),
  });
  const d = dispatcher(h.repo, ledger, provider);

  const [r1, r2] = await Promise.all([d.pollProcessing(), d.pollProcessing()]);
  assert.equal(r1.resolved + r2.resolved, 1);
  assert.equal(h.calls.markFailedWins, 1);
  const reversals = ledger.entries.filter((e) => e.idempotencyKey === 'payout_failed:po_test1:0');
  assert.equal(reversals.length, 1, 'one reversal entry — the merchant is credited back exactly once');
  assert.equal(h.rows.get('po-uuid-1')?.status, 'failed');
});

/* ------------------------------------------------------------------ *
 * Repo level — the real PayoutRepo over an in-memory sql fake
 * ------------------------------------------------------------------ */

function repoSqlFake() {
  const rows = new Map<string, Row>();
  function seed(input: Partial<Row> & { id: string; publicId: string }): Row {
    const row: Row = {
      status: 'approved',
      providerRef: null,
      token: null,
      claimedAt: null,
      amountMinor: 10_000n,
      netMinor: 9_500n,
      dispatchAttempts: 0,
      lastErrorCode: null,
      consecutive: 0,
      failureReason: null,
      scheduledFor: null,
      notifications: [],
      ...input,
    };
    rows.set(row.id, row);
    return row;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.join(' ').replace(/\s+/g, ' ');

    if (text.includes('UPDATE payouts') && text.includes("SET status = 'processing'")) {
      // claimDispatch: values are [token, payoutId, leaseSeconds].
      const [token, payoutId, leaseSeconds] = values as [string, string, number];
      const row = rows.get(payoutId);
      const leaseFree = !row?.claimedAt || row.claimedAt.getTime() < Date.now() - leaseSeconds * 1000;
      if (row && DISPATCHABLE.includes(row.status) && leaseFree) {
        row.status = 'processing';
        row.claimedAt = new Date();
        row.token = token;
        return [{ id: payoutId }];
      }
      return [];
    }
    if (text.includes('SELECT merchant_id::text AS merchant_id')) {
      // payoutFacts: values are [payoutId].
      const row = rows.get(String(values[0]));
      return row ? [{ merchant_id: MERCHANT, public_id: row.publicId, source: 'merchant_requested', net: row.netMinor.toString(), currency: 'GHS' }] : [];
    }
    if (text.includes("SET status = 'paid'")) {
      // markPaid: values are [payoutId].
      const row = rows.get(String(values[0]));
      if (row && (row.status === 'processing' || row.status === 'unknown')) {
        row.status = 'paid';
        row.failureReason = null;
        return [{ id: row.id }];
      }
      return [];
    }
    if (text.includes('INSERT INTO merchant_notifications')) return [];
    throw new Error(`payout repo fake: unhandled statement: ${text.slice(0, 90)}`);
  };

  return { sql, seed, rows };
}

test('repo level: two concurrent claimDispatch calls — one claimed, one held', async () => {
  const { sql, seed } = repoSqlFake();
  seed({ id: 'po-uuid-1', publicId: 'po_test1' });
  const repo = new PayoutRepo(sql as never);

  const [first, second] = await Promise.all([
    repo.claimDispatch('po-uuid-1', 'token-a'),
    repo.claimDispatch('po-uuid-1', 'token-b'),
  ]);

  assert.deepEqual([first, second].sort(), ['claimed', 'held']);
});

test('repo level: markPaid twice — the second call is a no-op', async () => {
  const { sql, seed } = repoSqlFake();
  seed({ id: 'po-uuid-1', publicId: 'po_test1', status: 'processing', providerRef: 'MVN-9' });
  const repo = new PayoutRepo(sql as never);

  assert.equal(await repo.markPaid('po-uuid-1'), true);
  assert.equal(await repo.markPaid('po-uuid-1'), false, 'already paid — the second mark must not win');
});
