/**
 * The payout-account flow (owner decisions, 2026-10-14 + 2026-10-15)
 * — the replacement for withdrawal requests:
 *
 *   MOVE      merchant_payable → merchant_payout, free of charge
 *   REQUEST   a payout: the withdrawal commission comes off the
 *             requested amount, the rest is what will be sent; the
 *             row waits in `awaiting_code` for the owner's one-time
 *             -code confirmation (see tests/payout-ops.test.ts for
 *             the completion side). Rows from the short-lived
 *             auto-dispatch flow (status approved, commission taken
 *             at the move) still resolve through the dispatcher.
 *
 * Covered here: the ledger rules (pure), the dispatcher's handling
 * of payout-account rows including automatic resolution, and the
 * dashboard endpoints' validation + the payout row they write.
 * The move's happy path runs the real LedgerRepo against Postgres —
 * its money shape is proven by the rules tests; the endpoint tests
 * cover every path that returns before the ledger is touched.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  validateEntry, balanceEffects, accountKey, specFor,
  ACCOUNT_CODES,
  payoutAccountMove, payoutAccountDisbursed, payoutAccountDisbursementFailed, payoutInitiated,
  type EventContext,
} from '@primemarketpay/ledger';
import { PayoutDispatcher } from '@primemarketpay/worker';
import { handleMeRoutes } from '@primemarketpay/api';
import { hashToken } from '@primemarketpay/identity';

const CTX: EventContext = {
  merchantId: 'mrc_1',
  currency: 'GHS',
  mode: 'live',
  occurredAt: new Date('2026-10-14T12:00:00Z'),
};

const key = (code: string, merchantId?: string, scope?: string) =>
  accountKey({ code: code as never, ...(merchantId ? { merchantId } : {}), ...(scope ? { scope } : {}), currency: 'GHS', mode: 'live' } as never);

/* ------------------------------------------------------------------ *
 * Ledger rules
 * ------------------------------------------------------------------ */

test('the chart carries merchant_payout as a per-merchant liability that may not go negative', () => {
  const spec = specFor(ACCOUNT_CODES.MERCHANT_PAYOUT);
  assert.equal(spec.type, 'liability');
  assert.equal(spec.perMerchant, true);
  assert.equal(spec.allowNegative, false);
});

test('a move debits the main balance, credits the payout account net, and books the commission', () => {
  const entry = payoutAccountMove({ ...CTX, moveId: 'pm_1', amountMinor: 10_000n, commissionMinor: 700n });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYABLE, 'mrc_1')), -10_000n);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), 9_300n);
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)), 700n);
  assert.equal(entry.idempotencyKey, 'payout_account_move:pm_1');
});

test('a move collects the platform fee on top of the moved amount, from the main balance', () => {
  const entry = payoutAccountMove({ ...CTX, moveId: 'pm_4', amountMinor: 10_000n, commissionMinor: 700n, platformFeeMinor: 200n });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  // ₵100 moved at 7%: the payout account is credited ₵93.00; the
  // main balance is debited ₵102.00 — the ₵2.00 platform fee rides
  // on top, collected from the user side in the background.
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYABLE, 'mrc_1')), -10_200n);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), 9_300n);
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)), 900n);
});

test('a move at a 0% rate books no commission posting', () => {
  const entry = payoutAccountMove({ ...CTX, moveId: 'pm_2', amountMinor: 5_000n, commissionMinor: 0n });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), 5_000n);
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)), undefined);
});

test('a move whose commission eats the whole amount is refused', () => {
  assert.throws(() => payoutAccountMove({ ...CTX, moveId: 'pm_3', amountMinor: 100n, commissionMinor: 100n }));
});

test('a disbursement debits the payout account and shares payoutInitiated\u2019s idempotency key', () => {
  const disbursed = payoutAccountDisbursed({ ...CTX, payoutId: 'po_1', amountMinor: 9_300n, providerKey: 'blupay' });
  const initiated = payoutInitiated({ ...CTX, payoutId: 'po_1', amountMinor: 9_300n, commissionMinor: 0n, providerKey: 'blupay' });
  validateEntry(disbursed);
  assert.equal(disbursed.idempotencyKey, initiated.idempotencyKey);
  const fx = balanceEffects(disbursed);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), -9_300n);
  // A credit to the (debit-normal) float: the money has left it —
  // the same sign payoutInitiated produces.
  assert.equal(fx.get(key(ACCOUNT_CODES.GATEWAY_FLOAT, undefined, 'blupay')), -9_300n);
});

test('a disbursement with commission splits gross, net and fee across the three accounts', () => {
  const entry = payoutAccountDisbursed({ ...CTX, payoutId: 'po_2', amountMinor: 10_000n, commissionMinor: 700n, providerKey: 'blupay' });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), -10_000n);
  assert.equal(fx.get(key(ACCOUNT_CODES.GATEWAY_FLOAT, undefined, 'blupay')), -9_300n);
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)), 700n);
  assert.equal(entry.metadata?.grossMinor, '10000');
  assert.equal(entry.metadata?.commissionMinor, '700');
  assert.equal(entry.metadata?.netMinor, '9300');
});

test('a failed disbursement with commission refunds the fee as well as the net', () => {
  const entry = payoutAccountDisbursementFailed({ ...CTX, payoutId: 'po_2', amountMinor: 10_000n, commissionMinor: 700n, providerKey: 'blupay', attempt: 1 });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), 10_000n);
  assert.equal(fx.get(key(ACCOUNT_CODES.GATEWAY_FLOAT, undefined, 'blupay')), 9_300n);
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)), -700n);
});

test('a failed disbursement returns the money to the payout account, not the main balance', () => {
  const entry = payoutAccountDisbursementFailed({ ...CTX, payoutId: 'po_1', amountMinor: 9_300n, providerKey: 'blupay', attempt: 2 });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), 9_300n);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYABLE, 'mrc_1')), undefined);
  assert.equal(entry.idempotencyKey, 'payout_failed:po_1:2');
});

/* ------------------------------------------------------------------ *
 * Dispatcher
 * ------------------------------------------------------------------ */

function dispatcherHarness(payoutStatus: 'succeeded' | 'failed' | 'processing') {
  const entries: Array<{ idempotencyKey: string }> = [];
  const calls = { markPaid: [] as string[], markFailed: [] as string[], markProcessing: [] as string[] };
  const processingRow = {
    id: '33333333-3333-4333-8333-333333333333',
    publicId: 'po_test1',
    merchantId: 'mrc_1',
    mode: 'live' as const,
    amountMinor: 9_300n,
    netMinor: 9_300n,
    currency: 'GHS',
    source: 'payout_account' as const,
    destination: { kind: 'mobile_money' as const, accountNumber: '0244000000', accountName: 'Ama', bankCode: null, network: 'MTN' },
    providerKey: 'blupay',
    providerRef: 'BP_TEST_REF',
    dispatchAttempts: 1,
  };
  const payouts = {
    async findDueForDispatch() { return []; },
    async findProcessing() { return [processingRow]; },
    async markProcessing(id: string) { calls.markProcessing.push(id); return true; },
    async markPaid(id: string) { calls.markPaid.push(id); return true; },
    async markFailed(id: string) { calls.markFailed.push(id); return true; },
    async markFailedBeforeDispatch() { return true; },
    async markUnknown() { return true; },
    async recordDispatchAttemptFailed() {},
  };
  const ledger = { async writeEntry(e: { idempotencyKey: string }) { entries.push(e); return { written: true }; } };
  const provider = {
    key: 'blupay',
    capabilities: { collections: true, payouts: true },
    async initiatePayout() { return { ok: true, value: { providerRef: 'BP_TEST_REF', status: 'processing' } }; },
    async queryPayoutStatus() { return { ok: true, value: { status: payoutStatus, providerRef: 'BP_TEST_REF' } }; },
  };
  const dispatcher = new PayoutDispatcher({
    payouts: payouts as never,
    ledger: ledger as never,
    providers: new Map([['blupay', provider as never]]),
    mode: 'live',
    defaultProviderKey: 'blupay',
    log: () => {},
  });
  return { dispatcher, entries, calls, processingRow };
}

test('dispatching a payout-account row debits merchant_payout via the disbursement rule', async () => {
  const h = dispatcherHarness('processing');
  // A fresh dispatchable row: no provider reference yet (the harness
  // row carries one because pollProcessing reads it back that way).
  const outcome = await h.dispatcher.dispatchOne({ ...h.processingRow, providerRef: null, status: 'approved' } as never);
  assert.equal(outcome.kind, 'sent');
  assert.equal(h.calls.markProcessing.length, 1);
  assert.equal(h.entries.length, 1);
  const entry = h.entries[0] as never as { postings: Array<{ account: { code: string }; direction: string; amount: bigint }> };
  const debit = entry.postings.find((p) => p.direction === 'debit');
  assert.equal(debit?.account.code, 'merchant_payout');
  assert.equal(debit?.amount, 9_300n);
});

test('pollProcessing resolves a succeeded disbursement to paid', async () => {
  const h = dispatcherHarness('succeeded');
  const r = await h.dispatcher.pollProcessing();
  assert.equal(r.resolved, 1);
  assert.equal(h.calls.markPaid.length, 1);
  assert.equal(h.entries.length, 0);
});

test('pollProcessing fails a rejected disbursement and reverses into the payout account', async () => {
  const h = dispatcherHarness('failed');
  const r = await h.dispatcher.pollProcessing();
  assert.equal(r.resolved, 1);
  assert.equal(h.calls.markFailed.length, 1);
  assert.equal(h.entries.length, 1);
  const entry = h.entries[0] as never as { postings: Array<{ account: { code: string }; direction: string }> };
  const credit = entry.postings.find((p) => p.direction === 'credit');
  assert.equal(credit?.account.code, 'merchant_payout');
});

/* ------------------------------------------------------------------ *
 * Dashboard endpoints
 * ------------------------------------------------------------------ */

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'payout-account-test-token';
const COOKIE = { cookie: `primemarketpay_session=${TOKEN}` };

function meHarness(balances: { payable: string; payout: string }, harnessOpts: { reserved?: string; reservedFn?: () => string } = {}) {
  const inserts: Array<{ q: string; values: unknown[] }> = [];
  const dispatched: unknown[] = [];
  // The reservation query text the disburse handler issued, if any —
  // the manual-branch tests assert it counts `requested` rows.
  const reservationQueries: string[] = [];
  // When set (via withMe's third argument), the status the payout row
  // reports after the instant-dispatch hook has run.
  const state: { statusAfterDispatch: string | null; failureReasonAfterDispatch: string | null } = { statusAfterDispatch: null, failureReasonAfterDispatch: null };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ');
    if (q.includes('FROM platform_settings')) return [{ withdrawals_enabled: true }];
    if (q.includes('fee_akwapay_bps_override')) return [{ fee_akwapay_bps_override: null }];
    if (q.includes('requested_commission_bps')) return [];
    if (q.includes('SELECT status FROM merchants')) return [{ status: 'active' }];
    if (q.includes('account_balances')) {
      return [{ balance: values.includes('merchant_payout') ? balances.payout : balances.payable }];
    }
    if (q.includes('INSERT INTO payouts')) { inserts.push({ q, values }); return []; }
    if (q.includes('INSERT INTO payout_moves')) { inserts.push({ q, values }); return []; }
    if (q.includes('SELECT status FROM payouts') || q.includes('SELECT status, failure_reason FROM payouts')) {
      return state.statusAfterDispatch ? [{ status: state.statusAfterDispatch, failure_reason: state.failureReasonAfterDispatch }] : [];
    }
    if (q.includes('AS reserved')) {
      reservationQueries.push(q);
      return [{ reserved: harnessOpts.reservedFn ? harnessOpts.reservedFn() : (harnessOpts.reserved ?? '0') }];
    }
    if (q.includes('FROM payout_moves')) return [];
    if (q.includes('FROM payouts')) return [];
    return [];
  };
  const sessions = {
    async resolve(hash: string) {
      if (hash !== hashToken(TOKEN)) return null;
      return { kind: 'merchant', userId: USER_ID, merchantId: MERCHANT_ID, role: 'owner' };
    },
    async touch() {},
  };
  return { sql, sessions, inserts, dispatched, state, reservationQueries };
}

async function withMe(
  balances: { payable: string; payout: string },
  fn: (base: string, h: ReturnType<typeof meHarness>) => Promise<void>,
  opts: { statusAfterDispatch?: string; failureReasonAfterDispatch?: string; withHook?: boolean; reserved?: string; reservedFn?: () => string; providerKey?: string; providerCanSendPayouts?: (key: string) => boolean; lookupAccountName?: (input: unknown) => Promise<{ ok: boolean; accountName?: string; message?: string }> } = {},
): Promise<void> {
  const h = meHarness(balances, { reserved: opts.reserved, reservedFn: opts.reservedFn });
  if (opts.statusAfterDispatch) h.state.statusAfterDispatch = opts.statusAfterDispatch;
  if (opts.failureReasonAfterDispatch) h.state.failureReasonAfterDispatch = opts.failureReasonAfterDispatch;
  const deps = {
    sessions: h.sessions, identity: {}, sql: h.sql, log: () => {},
    ...((opts.statusAfterDispatch || opts.withHook)
      ? { dispatchPayoutNow: async (p: unknown) => { h.dispatched.push(p); } }
      : {}),
    ...(opts.providerKey
      ? { resolveDisbursementProviderKey: async () => opts.providerKey }
      : {}),
    ...(opts.providerCanSendPayouts
      ? { providerCanSendPayouts: opts.providerCanSendPayouts }
      : {}),
    ...(opts.lookupAccountName
      ? { lookupAccountName: opts.lookupAccountName }
      : {}),
  } as unknown as Parameters<typeof handleMeRoutes>[3];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    handleMeRoutes(req, res, path, deps)
      .then((handled) => { if (!handled) { res.writeHead(404); res.end('{}'); } })
      .catch((e) => { res.writeHead(500); res.end(JSON.stringify({ error: String(e) })); });
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, h);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function post(base: string, path: string, body: unknown) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...COOKIE },
    body: JSON.stringify(body),
  });
}

test('the old withdrawal endpoint answers 410 withdrawals_replaced', async () => {
  await withMe({ payable: '10000', payout: '0' }, async (base) => {
    const res = await post(base, '/v1/me/payouts', { amount_minor: 1000, account: '0244', account_name: 'Ama', network: 'MTN' });
    assert.equal(res.status, 410);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'withdrawals_replaced');
  });
});

test('a disbursement is created approved with NO deduction — the fee lives at the move', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 5000, account: '0244000000', account_name: 'Ama Serwaa', network: 'MTN',
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { status: string; amount_minor: number; commission_minor: number; net_minor: number; commission_percent: number; platform_fee_minor: number; platform_fee_percent: number; provider_fee_minor: number };
    assert.equal(body.status, 'approved');
    assert.equal(body.amount_minor, 5000);
    // The withdrawal commission (5%) and the flat 2% platform fee
    // were taken at the MOVE into the payout account, so no
    // commission comes off here — but the hard-coded 1% BluPay
    // send fee does: a ₵50.00 disbursement sends ₵49.50.
    assert.equal(body.commission_minor, 0);
    assert.equal(body.provider_fee_minor, 50);
    assert.equal(body.net_minor, 4950);
    assert.equal(body.commission_percent, 0);
    assert.equal(body.platform_fee_minor, 0);
    assert.equal(body.platform_fee_percent, 0);
    const insert = h.inserts.find((i) => i.q.includes('INSERT INTO payouts'));
    assert.ok(insert, 'a payouts row was written');
    assert.ok(insert!.q.includes("'approved'::payout_status"), 'created approved — the dispatcher picks it up automatically');
    assert.ok(insert!.q.includes("'payout_account'"), 'sourced from the payout account');
    assert.ok(insert!.values.includes('blupay'), 'provider stamped blupay — the resolved gateway when no toggle is wired (migration 027)');
    assert.ok(insert!.values.includes('5000'), 'gross amount recorded');
    assert.ok(insert!.values.includes('0'), 'zero commission recorded — only the send fee comes off');
    assert.equal(h.dispatched.length, 0, 'no hook wired in this harness — the sweep would dispatch it');
  });
});

test('a disbursement dispatches in the request when the hook is wired, and reports the fresh status', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 5000, account: '0244000000', account_name: 'Ama Serwaa', network: 'MTN',
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, 'paid', 'the response reflects the row after the instant dispatch resolved it');
    assert.equal(h.dispatched.length, 1, 'the send fired in-request — no owner code, no waiting');
    const sent = h.dispatched[0] as { amountMinor: bigint; netMinor: bigint; providerKey: string | null; source: string };
    assert.equal(sent.amountMinor, 5000n);
    assert.equal(sent.netMinor, 5000n, 'the full amount goes out — the fee was taken at the move');
    assert.equal(sent.providerKey, 'blupay');
    assert.equal(sent.source, 'payout_account');
  }, { statusAfterDispatch: 'paid' });
});

test('a disbursement the provider refused at dispatch answers failed, never "on its way" (owner order, 2026-11-27)', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 5000, account: '0244000000', account_name: 'Ama Serwaa', network: 'MTN',
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { status: string; message: string };
    assert.equal(body.status, 'failed');
    assert.match(body.message, /Could not be sent/, 'the merchant is told plainly, not that it is on its way');
    assert.match(body.message, /no such account/, 'the reason travels with the failure');
    assert.match(body.message, /No money left your payout account/, 'and that nothing was debited');
  }, { statusAfterDispatch: 'failed', failureReasonAfterDispatch: 'VALIDATION_REJECTED: no such account' });
});

test('amounts already committed to a send are reserved against the payout balance', async () => {
  // ₵100 in the payout account, ₵60 of it already requested and
  // waiting: a further ₵50 request exceeds what is actually free.
  await withMe({ payable: '0', payout: '10000' }, async (base) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 5000, account: '0244000000', account_name: 'Ama Serwaa', network: 'MTN',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'insufficient_payout_balance');
  }, { reserved: '6000' });
  // …while ₵40 still fits.
  await withMe({ payable: '0', payout: '10000' }, async (base) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 4000, account: '0244000000', account_name: 'Ama Serwaa', network: 'MTN',
    });
    assert.equal(res.status, 201);
  }, { reserved: '6000' });
});

test('a disbursement larger than the payout balance is refused with the real figure', async () => {
  await withMe({ payable: '0', payout: '1000' }, async (base) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 5000, account: '0244000000', account_name: 'Ama Serwaa', network: 'MTN',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'insufficient_payout_balance');
  });
});

test('on MojoPay a balance holding (just over) the amount can send it — the fee comes out of the send', async () => {
  // The owner's live case, 2026-10-20: balance ₵1,620.33, send
  // ₵1,620.00. The short-lived ON TOP model demanded ₵1,636.20 and
  // blocked him; the deducted model debits exactly the amount, so
  // affordability is balance ≥ amount — and the response quotes the
  // fee and what the recipient actually receives.
  await withMe({ payable: '0', payout: '162033' }, async (base) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 162000, account: '0244000000', account_name: 'Ama Serwaa', network: 'MTN',
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { provider: string; provider_fee_minor: number; net_minor: number; amount_minor: number };
    assert.equal(body.provider, 'mojopay');
    assert.equal(body.amount_minor, 162000);
    assert.equal(body.provider_fee_minor, 1620, 'the 1% send fee, deducted at dispatch');
    assert.equal(body.net_minor, 160380, 'the recipient receives amount − fee');
  }, { providerKey: 'mojopay' });
  // A balance of exactly the amount also sends.
  await withMe({ payable: '0', payout: '10000' }, async (base) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 10000, account: '0244000000', account_name: 'Ama Serwaa', network: 'MTN',
    });
    assert.equal(res.status, 201);
  }, { providerKey: 'mojopay' });
  // …but one pesewa short of the amount is still refused.
  await withMe({ payable: '0', payout: '9999' }, async (base) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 10000, account: '0244000000', account_name: 'Ama Serwaa', network: 'MTN',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'insufficient_payout_balance');
  }, { providerKey: 'mojopay' });
});

test('a disbursement in NGN is refused — disbursement is GHS MoMo only', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 5000, currency: 'NGN', account: '0244000000', account_name: 'Ama Serwaa', network: 'MTN',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'unsupported_currency');
  });
});

test('a move larger than the main balance is refused before the ledger is touched', async () => {
  await withMe({ payable: '1000', payout: '0' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/move', { amount_minor: 5000 });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'insufficient_balance');
    assert.equal(h.inserts.length, 0);
  });
});

test('a move of zero is refused as an invalid amount', async () => {
  await withMe({ payable: '1000', payout: '0' }, async (base) => {
    const res = await post(base, '/v1/me/payout-account/move', { amount_minor: 0 });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'invalid_amount');
  });
});

/* ------------------------------------------------------------------ *
 * Yebeck disbursements (owner order, 2026-11-27 — the ≥ GH₵1,000
 * approval lock is REMOVED)
 *
 * A Yebeck disbursement is created `approved` and sent INSTANTLY at
 * ANY amount — no admin involved, no pending state. Payouts parked
 * as `requested` / `pending_approval` by the old lock are re-driven
 * by the worker sweep (see findDueForDispatch), never left pending.
 * The destination lookup against Yebeck (account-name) is
 * ADVISORY-ONLY (owner order, 2026-11-27, the payout-side twin of
 * the 4b00f0a collection fix): a lookup that finds no account,
 * answers without a name, or cannot run never refuses the payout —
 * the disbursement itself is the final check. The verified name,
 * when one comes back, still replaces the caller-supplied one on
 * the row.
 * ------------------------------------------------------------------ */

const YEBECK_LOOKUP = async () => ({ ok: true as const, accountName: 'Ama Serwaa' });

/** Sum of the payout rows this harness has inserted so far — the
 * live reservation a second send must see. Amount is values[4]
 * (id, publicId, merchantId, mode, amount, …) in the INSERT. */
function reservedFromInserts(h: ReturnType<typeof meHarness>): () => string {
  return () => String(h.inserts
    .filter((i) => i.q.includes('INSERT INTO payouts'))
    .reduce((sum, i) => sum + BigInt(String(i.values[4])), 0n));
}

const DISBURSE_BODY = {
  amount_minor: 5000, account: '0244000000', account_name: 'Ama Serwaa', network: 'MTN',
};

test('yebeck below GH₵1,000 sends instantly — 201 approved, provider yebeck, dispatch fired', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', DISBURSE_BODY);
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      status: string; provider: string; provider_fee_minor: number; net_minor: number;
      amount_minor: number; message: string;
    };
    assert.equal(body.status, 'paid', 'the response reflects the row after the instant dispatch resolved it');
    assert.equal(body.provider, 'yebeck');
    assert.equal(body.amount_minor, 5000);
    assert.equal(body.provider_fee_minor, 0, 'Yebeck reports its fee at settlement — nothing pre-deducted');
    assert.equal(body.net_minor, 5000, 'the full amount goes out');
    assert.match(body.message, /^Sent\./, 'the merchant is told the money was sent');
    const insert = h.inserts.find((i) => i.q.includes('INSERT INTO payouts'));
    assert.ok(insert, 'a payouts row was written');
    assert.ok(insert!.q.includes("'approved'::payout_status"), 'created approved — no approval needed below GH₵1,000');
    assert.ok(insert!.values.includes('yebeck'), 'provider stamped yebeck');
    assert.equal(h.dispatched.length, 1, 'the send fired in-request, no admin involved');
  }, { providerKey: 'yebeck', withHook: true, statusAfterDispatch: 'paid', lookupAccountName: YEBECK_LOOKUP });
});

test('yebeck at exactly GH₵1,000 sends instantly — 201, provider yebeck, dispatch fired', async () => {
  await withMe({ payable: '0', payout: '150000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      ...DISBURSE_BODY, amount_minor: 100000,
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      status: string; provider: string; provider_fee_minor: number; net_minor: number;
      amount_minor: number; message: string;
    };
    assert.equal(body.status, 'paid', 'exactly GH₵1,000 sends straight through now — the approval lock is removed');
    assert.equal(body.provider, 'yebeck');
    assert.equal(body.amount_minor, 100000);
    assert.equal(body.provider_fee_minor, 0);
    assert.equal(body.net_minor, 100000);
    assert.match(body.message, /^Sent\./, 'the merchant is told the money was sent');
    assert.doesNotMatch(body.message, /awaiting approval|has to be approved|approval required|sent to the admin/i, 'never the old wording');
    const insert = h.inserts.find((i) => i.q.includes('INSERT INTO payouts'));
    assert.ok(insert, 'a payouts row was written');
    assert.ok(insert!.q.includes("'approved'::payout_status"), 'created approved at any amount — no approval needed');
    assert.ok(insert!.values.includes('yebeck'), 'provider stamped yebeck');
    assert.equal(h.dispatched.length, 1, 'the send fired in-request, no admin involved');
    assert.ok(
      h.reservationQueries.some((q) => q.includes("'requested'::payout_status") && q.includes("'pending_approval'::payout_status")),
      'the reservation query still counts legacy requested and pending_approval rows',
    );
  }, { providerKey: 'yebeck', withHook: true, statusAfterDispatch: 'paid', lookupAccountName: YEBECK_LOOKUP });
});

test('yebeck above GH₵1,000 sends instantly — 201, dispatch fired (GH₵1,500)', async () => {
  await withMe({ payable: '0', payout: '200000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      ...DISBURSE_BODY, amount_minor: 150000,
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { status: string; provider: string; message: string };
    assert.equal(body.status, 'paid', 'GH₵1,500 sends straight through — no pending state at any amount');
    assert.equal(body.provider, 'yebeck');
    assert.match(body.message, /^Sent\./);
    assert.equal(h.dispatched.length, 1, 'the send fired in-request');
    const insert = h.inserts.find((i) => i.q.includes('INSERT INTO payouts'));
    assert.ok(insert!.q.includes("'approved'::payout_status"), 'created approved');
  }, { providerKey: 'yebeck', withHook: true, statusAfterDispatch: 'paid', lookupAccountName: YEBECK_LOOKUP });
});

test('a second send of the same balance while the first is in flight is refused — reservation', async () => {
  // GH₵1,500 in the payout account. The first GH₵1,200 send dispatches
  // at once (the approval lock is removed — it is not parked pending)
  // and its amount stays reserved until the debit lands; a second
  // GH₵500 send then exceeds the GH₵300 free and is refused.
  const hRef: { h?: ReturnType<typeof meHarness> } = {};
  await withMe({ payable: '0', payout: '150000' }, async (base, h) => {
    hRef.h = h;
    const first = await post(base, '/v1/me/payout-account/disburse', {
      ...DISBURSE_BODY, amount_minor: 120000,
    });
    assert.equal(first.status, 201);
    assert.equal(((await first.json()) as { status: string }).status, 'paid');
    assert.equal(h.dispatched.length, 1, 'the first send fired');
    const second = await post(base, '/v1/me/payout-account/disburse', {
      ...DISBURSE_BODY, amount_minor: 50000,
    });
    assert.equal(second.status, 400);
    const body = (await second.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'insufficient_payout_balance');
  }, {
    providerKey: 'yebeck',
    withHook: true,
    statusAfterDispatch: 'paid',
    lookupAccountName: YEBECK_LOOKUP,
    reservedFn: () => (hRef.h ? reservedFromInserts(hRef.h)() : '0'),
  });
});

test('with no lookup wired, a yebeck disburse proceeds with the supplied name — the lookup is advisory-only', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', DISBURSE_BODY);
    assert.equal(res.status, 201);
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, 'paid', 'no lookup wired is not a refusal — the disbursement is the final check');
    assert.equal(h.inserts.filter((i) => i.q.includes('INSERT INTO payouts')).length, 1, 'a row was created');
    assert.equal(h.dispatched.length, 1, 'the send fired');
  }, { providerKey: 'yebeck', withHook: true, statusAfterDispatch: 'paid' });
});

test('lookup finds no account → the payout still proceeds with the supplied name, never a 422', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', DISBURSE_BODY);
    assert.equal(res.status, 201);
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, 'paid', 'a 422 from the lookup never refuses the payout');
    const insert = h.inserts.find((i) => i.q.includes('INSERT INTO payouts'));
    assert.ok(insert, 'a row was created');
    assert.ok(insert!.values.includes('Ama Serwaa'), 'the supplied name stays on the row when the lookup names nobody');
    assert.equal(h.dispatched.length, 1, 'the send fired — the disbursement is the final check');
  }, {
    providerKey: 'yebeck',
    withHook: true,
    statusAfterDispatch: 'paid',
    lookupAccountName: async () => ({ ok: false as const, message: 'The recipient account could not be verified.', reason: 'no_account' as const }),
  });
});

test('lookup answers without a name → the payout still proceeds with the supplied name', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', DISBURSE_BODY);
    assert.equal(res.status, 201);
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, 'paid');
    const insert = h.inserts.find((i) => i.q.includes('INSERT INTO payouts'));
    assert.ok(insert, 'a row was created');
    assert.ok(insert!.values.includes('Ama Serwaa'), 'the supplied name stays on the row');
    assert.equal(h.dispatched.length, 1);
  }, {
    providerKey: 'yebeck',
    withHook: true,
    statusAfterDispatch: 'paid',
    lookupAccountName: async () => ({ ok: false as const, message: 'Yebeck answered but returned no account name for this destination.', reason: 'no_name' as const }),
  });
});

test('lookup throws → the payout still proceeds with the supplied name', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', DISBURSE_BODY);
    assert.equal(res.status, 201);
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, 'paid', 'a lookup that cannot run is not a refusal');
    assert.equal(h.inserts.filter((i) => i.q.includes('INSERT INTO payouts')).length, 1, 'a row was created');
    assert.equal(h.dispatched.length, 1);
  }, {
    providerKey: 'yebeck',
    withHook: true,
    statusAfterDispatch: 'paid',
    lookupAccountName: async () => { throw new Error('Yebeck account-name lookup failed (HTTP 500)'); },
  });
});

test('with a payouts-capable provider, the send still auto-dispatches as approved', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', DISBURSE_BODY);
    assert.equal(res.status, 201);
    const body = (await res.json()) as { status: string; provider: string };
    assert.equal(body.status, 'paid');
    assert.equal(body.provider, 'blupay');
    assert.equal(h.dispatched.length, 1);
    const insert = h.inserts.find((i) => i.q.includes('INSERT INTO payouts'));
    assert.ok(insert!.q.includes("'approved'::payout_status"));
  }, { providerKey: 'blupay', providerCanSendPayouts: () => true, withHook: true, statusAfterDispatch: 'paid' });
});

test('withdrawal-fee quotes a 0 send fee while Yebeck is active', async () => {
  await withMe({ payable: '0', payout: '0' }, async (base) => {
    const res = await fetch(`${base}/v1/me/withdrawal-fee`, { headers: COOKIE });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      withdrawal_fee_bps: number; send_provider: string; send_fee_bps: number; send_fee_percent: number;
    };
    assert.equal(body.withdrawal_fee_bps, 500, 'the 5% default withdrawal commission, no override or request on file');
    assert.equal(body.send_provider, 'yebeck');
    assert.equal(body.send_fee_bps, 0, 'Yebeck reports its fee at settlement — no pre-set send fee');
    assert.equal(body.send_fee_percent, 0);
  }, { providerKey: 'yebeck' });
});

/* ------------------------------------------------------------------ *
 * Optional account name on Yebeck (2026-11-27)
 *
 * The dashboard form demanded an account name the system verifies
 * anyway — the owner typed a guess ("chks") and the send failed at
 * verification. On Yebeck the lookup supplies the verified name, so
 * the name may be left blank; the row carries Yebeck's answer.
 * Rails that do not verify still require it.
 * ------------------------------------------------------------------ */

test('yebeck disburse without a typed account name verifies and sends — the lookup supplies the name', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 5000, account: '0244000000', network: 'MTN',
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { status: string; provider: string };
    assert.equal(body.status, 'paid');
    assert.equal(body.provider, 'yebeck');
    const insert = h.inserts.find((i) => i.q.includes('INSERT INTO payouts'));
    assert.ok(insert, 'a payouts row was written');
    assert.ok(insert!.values.includes('Ama Serwaa'), 'the row carries the VERIFIED name, not a typed guess');
    assert.equal(h.dispatched.length, 1, 'the send fired in-request');
  }, { providerKey: 'yebeck', withHook: true, statusAfterDispatch: 'paid', lookupAccountName: YEBECK_LOOKUP });
});

test('without a typed account name on a rail that does not verify, the disburse is refused', async () => {
  await withMe({ payable: '0', payout: '10000' }, async (base, h) => {
    const res = await post(base, '/v1/me/payout-account/disburse', {
      amount_minor: 5000, account: '0244000000', network: 'MTN',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'destination_required');
    assert.equal(h.inserts.filter((i) => i.q.includes('INSERT INTO payouts')).length, 0, 'no row created');
    assert.equal(h.dispatched.length, 0);
  }, { providerKey: 'blupay', providerCanSendPayouts: () => true, withHook: true });
});
