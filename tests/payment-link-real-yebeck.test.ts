/**
 * Payment-link + REAL Yebeck adapter reproduction (2026-11-27).
 *
 * The owner reports payment-link payments are debited but never
 * credited for ALL new merchants, while the worker log shows 7 charges
 * polled every ~20s with 0 resolved and 3–4 "reconciliation: charge
 * check failed" per sweep. The existing deferral trace test stubs the
 * Yebeck provider at the adapter boundary, so a break INSIDE the real
 * adapter's query path (or in the sweep's charge selection) is
 * invisible to it. This file drives the REAL YebeckProviderV1 against
 * a stub Yebeck HTTP server that returns the LIVE response shapes
 * (verified 2026-11-26: `{success, data: {reference, status}}`,
 * paid status is the string "successful"), through the REAL payment-
 * link flow, the REAL StatusPoller and the REAL ReconciliationSweep,
 * against the REAL local Postgres.
 *
 * No live keys, no live Yebeck, no real phone prompt anywhere here.
 * When the local DB is unreachable the file SKIPS like the trace test.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { Pool } from 'pg';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { createApiServer } from '@primemarketpay/api';
import { IdentityRepo, PaymentsRepo, LedgerRepo } from '@primemarketpay/db';
import { mintApiKey } from '@primemarketpay/identity';
import { YebeckProviderV1 } from '@primemarketpay/provider-yebeck';
import { StatusPoller, ReconciliationSweep, type PollableCharge } from '@primemarketpay/worker';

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
  (tag as unknown as { transaction: unknown }).transaction = async (batch: LazyQuery[]) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out: unknown[][] = [];
      for (const q of batch) {
        const r = await client.query(q.text, q.values);
        out.push(r.rows as unknown[]);
      }
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };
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
  test('payment-link real-yebeck — SKIPPED (no local test DB)', (t) => {
    t.skip(`No Postgres at ${DB.host} / ${DB.database}.`);
  });
}

const sql = makeSql(pool);
const identity = new IdentityRepo(sql);
const payments = new PaymentsRepo(sql);
const ledger = new LedgerRepo(sql);

let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${++seq}`;
const usedPhones = new Set<string>();
function nextPhone(): string {
  for (;;) {
    const phone = `0244${String(100000 + Math.floor(Math.random() * 900000))}`;
    if (!usedPhones.has(phone)) {
      usedPhones.add(phone);
      return phone;
    }
  }
}

async function newMerchant() {
  const merchantId = await identity.createMerchant({
    publicId: uniq('mch_rp'),
    legalName: 'Recovery Merchant',
  });
  const key = mintApiKey('test', 'secret');
  await identity.insertApiKey({
    merchantId,
    mode: 'test',
    keyType: 'secret',
    lookupPrefix: key.lookupPrefix,
    keyHash: key.keyHash,
    lastFour: key.lastFour,
    label: 'repro',
  });
  return { merchantId, secret: key.plaintext };
}

/* ------------------------------------------------------------------ *
 * Stub Yebeck HTTP server — live response shapes only.
 * ------------------------------------------------------------------ */

type StatusShape = 'documented' | 'top-level' | 'uppercase' | 'collections-404' | 'amount-mismatch';

interface StubState {
  /** Per-reference status the status endpoints report. */
  statusByRef: Map<string, string>;
  /** Per-reference amount (major GHS) as POSTed — the gross the customer was prompted for. */
  amountByRef: Map<string, number>;
  /**
   * Per-reference amount (major GHS) the status endpoints REPORT.
   * When set, the status read reports this instead of the POSTed
   * gross — the way to model Yebeck reporting the requested amount
   * (gross minus the 2% pin) rather than the total it collected.
   */
  reportedAmountByRef: Map<string, number>;
  /** How GET /collections/:ref and GET /status/:ref render the status. */
  shape: StatusShape;
  requests: string[];
}

function startStubYebeck(): Promise<{ server: http.Server; base: string; state: StubState }> {
  const state: StubState = { statusByRef: new Map(), amountByRef: new Map(), reportedAmountByRef: new Map(), shape: 'documented', requests: [] };
  // Unique per stub instance: tests share one DB, so a ref minted by an
  // earlier test's stub must never collide with this stub's refs — a
  // collision would let this stub answer for another test's charge.
  const stubTag = Math.random().toString(36).slice(2, 6).toUpperCase();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    state.requests.push(`${req.method} ${path}`);
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (status: number, json: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      if (req.method === 'POST' && path === '/api/v1/collections') {
        const ref = `MVN-TEST-${stubTag}-${String(state.statusByRef.size + 1).padStart(4, '0')}`;
        state.statusByRef.set(ref, 'pending');
        state.amountByRef.set(ref, typeof parsed.amount === 'number' ? parsed.amount : 1);
        return send(201, {
          success: true,
          data: {
            reference: ref,
            status: 'pending',
            amount: parsed.amount ?? 1,
            fee: 0,
            gateway: 'doss',
            customer_name: 'Customer',
            narration: null,
          },
        });
      }
      if (req.method === 'POST' && path === '/api/v1/account-name') {
        return send(200, { success: true, data: { account_name: 'Ama Serwaa' } });
      }
      const colMatch = path.match(/^\/api\/v1\/collections\/(.+)$/);
      const statusMatch = path.match(/^\/api\/v1\/status\/(.+)$/);
      const ref = colMatch?.[1] ?? statusMatch?.[1];
      if (req.method === 'GET' && ref) {
        const status = state.statusByRef.get(decodeURIComponent(ref));
        if (status === undefined) return send(404, { success: false, message: 'not found' });
        if (colMatch && state.shape === 'collections-404') {
          return send(404, { success: false, message: 'not found' });
        }
        // The status read reports the override when set (Yebeck
        // reporting the requested, not the gross), else the POSTed gross.
        const amount = state.reportedAmountByRef.get(decodeURIComponent(ref)) ?? state.amountByRef.get(decodeURIComponent(ref)) ?? 1;
        const record = { reference: ref, status, amount, fee: 0, gateway: 'doss' };
        switch (state.shape) {
          case 'top-level':
            return send(200, { success: true, status, reference: ref, amount, fee: 0 });
          case 'amount-mismatch':
            // Yebeck reports GH₵0.50 while the charge's gross is
            // GH₵1.02 (requested 1.00 + 2% customer fee): a figure
            // that reconciles to NEITHER the gross NOR the requested
            // — a genuine shortfall the poller must escalate, never
            // settle. (Reporting the requested 1.00 is NOT a
            // mismatch: the owner's 2026-11-27 rule confirms on
            // reported + 2% == gross.)
            return send(200, { success: true, data: { ...record, amount: 0.5 } });
          case 'uppercase':
            return send(200, { success: true, data: { ...record, status: status.toUpperCase() } });
          default:
            return send(200, { success: true, data: record });
        }
      }
      return send(404, { success: false, message: 'unknown route' });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, base: `http://127.0.0.1:${port}`, state });
    });
  });
}

function realYebeck(baseUrl: string) {
  return new YebeckProviderV1({
    providerKey: 'yebeck',
    adapterVersion: 'v1',
    mode: 'live',
    enabled: true,
    priority: 1,
    weight: 1,
    baseUrl,
    credentials: { apiKey: 'ybk_test_stub_key', callbackToken: 'tok' },
  });
}

function startApi(yebeck: YebeckProviderV1) {
  return createApiServer({
    port: 0,
    identity,
    payments,
    providers: new Map([['yebeck', yebeck as never]]),
    defaultProviderKey: 'yebeck',
    callbackBaseUrl: 'https://hooks.test',
    resolveActiveGatewayKey: async () => 'yebeck',
    sql,
    log: () => {},
  });
}

async function withApi(
  server: ReturnType<typeof createApiServer>,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

async function readCharge(intentPublicId: string) {
  const rows = (await sql`
    SELECT c.id AS charge_id, c.public_id AS charge_public_id, c.intent_id,
           c.status AS charge_status, c.amount_minor::text AS amount,
           i.status AS intent_status, i.next_action AS intent_next_action
    FROM charges c
    JOIN payment_intents i ON i.id = c.intent_id
    WHERE i.public_id = ${intentPublicId}
  `) as unknown as Array<Record<string, unknown>>;
  assert.equal(rows.length, 1);
  const r = rows[0]!;
  return {
    chargeId: r.charge_id as string,
    chargePublicId: r.charge_public_id as string,
    chargeStatus: r.charge_status as string,
    intentStatus: r.intent_status as string,
    amountMinor: BigInt(r.amount as string),
  };
}

async function attemptRows(chargeId: string) {
  return (await sql`
    SELECT provider_key, provider_ref, operation, outcome
    FROM provider_attempts WHERE charge_id = ${chargeId}::uuid ORDER BY created_at ASC
  `) as unknown as Array<Record<string, unknown>>;
}

async function journalEntryCount(): Promise<number> {
  const rows = (await sql`SELECT count(*)::text AS n FROM journal_entries`) as unknown as Array<{ n: string }>;
  return Number(rows[0]!.n);
}

/** Settlement entries for ONE charge — immune to other charges a real sweep settles in the shared test DB. */
async function journalEntriesFor(chargePublicId: string): Promise<number> {
  const rows = (await sql`SELECT count(*)::text AS n FROM journal_entries WHERE idempotency_key = ${`collection_succeeded:${chargePublicId}`}`) as unknown as Array<{ n: string }>;
  return Number(rows[0]!.n);
}

async function merchantBalanceMinor(merchantId: string): Promise<bigint> {
  // Test charges settle in mode 'test'; the payable balance is the
  // ledger's maintained cache (account_balances via ledger_accounts).
  return ledger.balance({ code: 'merchant_payable', merchantId, currency: 'GHS', mode: 'live' });
}

/** Drive one payment-link charge to 'processing' through the real API + real adapter. */
async function driveToProcessing(base: string, slug: string, phone: string) {
  const pay = await fetch(`${base}/v1/payment_links/${slug}/pay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': uniq('idem') },
    body: JSON.stringify({ phone, network: 'MTN' }),
  });
  if (pay.status !== 201) assert.fail(`pay failed: ${await pay.text()}`);
  const payBody = (await pay.json()) as Record<string, unknown>;
  assert.equal(payBody.status, 'created');
  const intentId = payBody.id as string;
  const cs = payBody.client_secret as string;
  assert.equal(typeof cs, 'string');

  const yb = await fetch(`${base}/v1/checkout/${intentId}/yebeck?cs=${encodeURIComponent(cs)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone, network: 'MTN' }),
  });
  if (yb.status !== 201) assert.fail(`yebeck failed: ${await yb.text()}`);

  const momo = await fetch(`${base}/v1/checkout/${intentId}/momo?cs=${encodeURIComponent(cs)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone, network: 'MTN' }),
  });
  if (momo.status !== 201) assert.fail(`momo failed: ${await momo.text()}`);
  const momoBody = (await momo.json()) as Record<string, unknown>;
  assert.equal(momoBody.status, 'processing');

  const state = await readCharge(intentId);
  assert.equal(state.chargeStatus, 'processing');
  const attempts = await attemptRows(state.chargeId);
  assert.equal(attempts.length, 1);
  const ref = attempts[0]!.provider_ref as string;
  assert.match(ref, /^MVN-TEST-/);
  return { intentId, state, ref };
}

function makePoller(yebeck: YebeckProviderV1) {
  return new StatusPoller({
    payments,
    ledger,
    providers: new Map([['yebeck', yebeck as never]]),
    mode: 'all',
    feeConfig: { primemarketpayBps: 0, gatewayBps: 300, reserveBps: 0 },
    log: () => {},
  });
}

async function pollableFor(chargePublicId: string, ref: string): Promise<PollableCharge> {
  const row = await payments.findChargeByPublicId(chargePublicId);
  assert.ok(row);
  return { ...row, providerKey: 'yebeck', providerRef: ref, pollAttempts: 0, createdAt: new Date() };
}

if (DB_AVAILABLE) {
  test('payment-link + real adapter: Yebeck-successful collection settles + credits exactly once', async () => {
    const { server: stub, base: stubBase, state: stubState } = await startStubYebeck();
    const yebeck = realYebeck(stubBase);
    const api = startApi(yebeck);
    try {
      const { merchantId } = await newMerchant();
      const slug = uniq('rp-link').toLowerCase().replace(/_/g, '-');
      await sql`
        INSERT INTO payment_links (merchant_id, slug, title, description, amount_minor, currency, is_active)
        VALUES (${merchantId}::uuid, ${slug}, 'Repro link', 'Repro link payment', 100, 'GHS', true)
      `;
      await withApi(api, async (base) => {
        const { intentId, state, ref } = await driveToProcessing(base, slug, nextPhone());
        // The customer approves the prompt on the handset: Yebeck flips to successful.
        stubState.statusByRef.set(ref, 'successful');
        const entriesBefore = await journalEntryCount();
        const balanceBefore = await merchantBalanceMinor(merchantId);

        const poller = makePoller(yebeck);
        const outcome = await poller.pollOne(await pollableFor(state.chargePublicId, ref));
        assert.deepEqual(outcome, { kind: 'resolved', status: 'succeeded', ledgerWritten: true });

        const after = await readCharge(intentId);
        assert.equal(after.chargeStatus, 'succeeded');
        assert.equal(after.intentStatus, 'succeeded');
        assert.equal(await journalEntryCount(), entriesBefore + 1, 'one settlement journal entry');
        // GH₵1.00 requested, 2% customer fee → gross 102; merchant credited 100 − 1% gateway = 99.
        assert.equal(await merchantBalanceMinor(merchantId), balanceBefore + 99n);

        // Repeated polls never double-credit.
        const again = await poller.pollOne(await pollableFor(state.chargePublicId, ref));
        assert.equal(again.kind, 'resolved');
        assert.equal(await journalEntryCount(), entriesBefore + 1, 'no second journal entry');
        assert.equal(await merchantBalanceMinor(merchantId), balanceBefore + 99n);
      });
    } finally {
      await new Promise<void>((r) => stub.close(() => r()));
    }
  });

  for (const shape of ['top-level', 'uppercase', 'collections-404'] as StatusShape[]) {
    test(`payment-link + real adapter: status shape '${shape}' still resolves`, async () => {
      const { server: stub, base: stubBase, state: stubState } = await startStubYebeck();
      stubState.shape = shape;
      const yebeck = realYebeck(stubBase);
      const api = startApi(yebeck);
      try {
        const { merchantId } = await newMerchant();
        const slug = uniq('rp-link').toLowerCase().replace(/_/g, '-');
        await sql`
          INSERT INTO payment_links (merchant_id, slug, title, description, amount_minor, currency, is_active)
          VALUES (${merchantId}::uuid, ${slug}, 'Repro link', 'Repro link payment', 100, 'GHS', true)
        `;
        await withApi(api, async (base) => {
          const { state: st, ref } = await driveToProcessing(base, slug, nextPhone());
          stubState.statusByRef.set(ref, 'successful');
          const poller = makePoller(yebeck);
          const outcome = await poller.pollOne(await pollableFor(st.chargePublicId, ref));
          assert.equal(outcome.kind, 'resolved', `shape ${shape}: ${JSON.stringify(outcome)}`);
          assert.equal((outcome as { status?: string }).status, 'succeeded');
        });
      } finally {
        await new Promise<void>((r) => stub.close(() => r()));
      }
    });
  }

  test('payment-link + real adapter: amount mismatch escalates to manual_review, never throws', async () => {
    const { server: stub, base: stubBase, state: stubState } = await startStubYebeck();
    stubState.shape = 'amount-mismatch';
    const yebeck = realYebeck(stubBase);
    const api = startApi(yebeck);
    try {
      const { merchantId } = await newMerchant();
      const slug = uniq('rp-link').toLowerCase().replace(/_/g, '-');
      await sql`
        INSERT INTO payment_links (merchant_id, slug, title, description, amount_minor, currency, is_active)
        VALUES (${merchantId}::uuid, ${slug}, 'Repro link', 'Repro link payment', 100, 'GHS', true)
      `;
      await withApi(api, async (base) => {
        const { intentId, state: st, ref } = await driveToProcessing(base, slug, nextPhone());
        stubState.statusByRef.set(ref, 'successful');
        const poller = makePoller(yebeck);
        // Must NOT throw IllegalStatusTransitionError (processing →
        // manual_review is illegal): the poller must route through
        // 'unknown' and land the charge in manual_review with a review
        // item, so a human sees it instead of the charge stalling
        // forever with a "poll failed" on every sweep.
        const outcome = await poller.pollOne(await pollableFor(st.chargePublicId, ref));
        assert.equal(outcome.kind, 'escalated', `expected escalation, got ${JSON.stringify(outcome)}`);
        assert.equal((outcome as { reason?: string }).reason, 'amount_mismatch');
        const after = await readCharge(intentId);
        assert.equal(after.chargeStatus, 'manual_review');
        const review = (await sql`
          SELECT reason FROM review_items WHERE charge_id = ${st.chargeId}::uuid
        `) as unknown as Array<{ reason: string }>;
        assert.equal(review.length, 1);
        assert.equal(review[0]!.reason, 'amount_mismatch');
      });
    } finally {
      await new Promise<void>((r) => stub.close(() => r()));
    }
  });

  test('payment-link + real adapter: Yebeck reporting the REQUESTED amount (gross − 2% pin) settles + credits requested − 1%', async () => {
    const { server: stub, base: stubBase, state: stubState } = await startStubYebeck();
    const yebeck = realYebeck(stubBase);
    const api = startApi(yebeck);
    try {
      const { merchantId } = await newMerchant();
      const slug = uniq('rp-link').toLowerCase().replace(/_/g, '-');
      // GH₵510 requested — the live stuck charge's amount (chg_139fec90cbf0433a).
      await sql`
        INSERT INTO payment_links (merchant_id, slug, title, description, amount_minor, currency, is_active)
        VALUES (${merchantId}::uuid, ${slug}, 'Repro link', 'Repro link payment', 51000, 'GHS', true)
      `;
      await withApi(api, async (base) => {
        const { intentId, state, ref } = await driveToProcessing(base, slug, nextPhone());
        // Yebeck reports the requested (GH₵510.00), not the gross
        // (GH₵520.20) the customer was prompted for — owner's rule
        // (2026-11-27): when confirming, ADD the 2%.
        stubState.statusByRef.set(ref, 'successful');
        stubState.reportedAmountByRef.set(ref, 510);
        const entriesBefore = await journalEntryCount();
        const balanceBefore = await merchantBalanceMinor(merchantId);

        const poller = makePoller(yebeck);
        const outcome = await poller.pollOne(await pollableFor(state.chargePublicId, ref));
        assert.deepEqual(outcome, { kind: 'resolved', status: 'succeeded', ledgerWritten: true });

        const after = await readCharge(intentId);
        assert.equal(after.chargeStatus, 'succeeded');
        assert.equal(after.intentStatus, 'succeeded');
        assert.equal(await journalEntryCount(), entriesBefore + 1, 'one settlement journal entry');
        // GH₵510 requested, 2% pin GH₵10.20 → gross 520.20; merchant
        // credited requested − 1% gateway = 510 − 5.10 = GH₵504.90.
        assert.equal(await merchantBalanceMinor(merchantId), balanceBefore + 50490n);

        // Repeated polls never double-credit.
        const again = await poller.pollOne(await pollableFor(state.chargePublicId, ref));
        assert.equal(again.kind, 'resolved');
        assert.equal(await journalEntryCount(), entriesBefore + 1, 'no second journal entry');
        assert.equal(await merchantBalanceMinor(merchantId), balanceBefore + 50490n);
      });
    } finally {
      await new Promise<void>((r) => stub.close(() => r()));
    }
  });

  test('reconciliation sweep re-drives a manual_review amount_mismatch charge and settles it once Yebeck reports the requested', async () => {
    const { server: stub, base: stubBase, state: stubState } = await startStubYebeck();
    const yebeck = realYebeck(stubBase);
    const api = startApi(yebeck);
    try {
      const { merchantId } = await newMerchant();
      const slug = uniq('rp-link').toLowerCase().replace(/_/g, '-');
      await sql`
        INSERT INTO payment_links (merchant_id, slug, title, description, amount_minor, currency, is_active)
        VALUES (${merchantId}::uuid, ${slug}, 'Repro link', 'Repro link payment', 51000, 'GHS', true)
      `;
      await withApi(api, async (base) => {
        const { intentId, state, ref } = await driveToProcessing(base, slug, nextPhone());
        const poller = makePoller(yebeck);
        // Replay the live 14:34:41 stall: Yebeck first reports a figure
        // that reconciles to nothing → the charge escalates to
        // manual_review with an open amount_mismatch item.
        stubState.shape = 'amount-mismatch';
        stubState.statusByRef.set(ref, 'successful');
        const escalated = await poller.pollOne(await pollableFor(state.chargePublicId, ref));
        assert.equal(escalated.kind, 'escalated', `expected escalation, got ${JSON.stringify(escalated)}`);
        assert.equal((await readCharge(intentId)).chargeStatus, 'manual_review');

        // Now Yebeck reports the requested (GH₵510): the sweep's
        // re-drive must settle it on the next run — manual_review is
        // NOT in NON_TERMINAL, so without the re-drive it would sit
        // parked forever after the comparison was fixed.
        stubState.shape = 'documented';
        stubState.reportedAmountByRef.set(ref, 510);
        assert.equal(await journalEntriesFor(state.chargePublicId), 0, 'no settlement entry before the sweep');
        const balanceBefore = await merchantBalanceMinor(merchantId);
        const sweep = new ReconciliationSweep({
          payments,
          ledger,
          providers: new Map([['yebeck', yebeck as never]]),
          poller,
          feeConfig: { primemarketpayBps: 0, gatewayBps: 300, reserveBps: 0 },
          mode: 'all',
          log: () => {},
        });
        const result = await sweep.run();
        // >= 1, not == 1: the shared test DB holds other manual_review
        // charges from earlier tests in this file, which the re-drive
        // also (harmlessly) re-checks.
        assert.ok(result.resolve.manualReviewRedriven >= 1, `sweep result: ${JSON.stringify(result)}`);
        assert.ok(result.resolve.resolved >= 1, `sweep result: ${JSON.stringify(result)}`);
        assert.equal((await readCharge(intentId)).chargeStatus, 'succeeded');
        assert.equal(await journalEntriesFor(state.chargePublicId), 1, 'one settlement journal entry');
        assert.equal(await merchantBalanceMinor(merchantId), balanceBefore + 50490n);

        // A second sweep credits nothing twice.
        const again = await sweep.run();
        assert.equal(await journalEntriesFor(state.chargePublicId), 1, 'no second journal entry');
        assert.equal(await merchantBalanceMinor(merchantId), balanceBefore + 50490n);
        assert.equal((await readCharge(intentId)).chargeStatus, 'succeeded');
      });
    } finally {
      await new Promise<void>((r) => stub.close(() => r()));
    }
  });

  test('reconciliation repair: a succeeded-but-uncredited charge gets its credit exactly once', async () => {
    const { server: stub, base: stubBase, state: stubState } = await startStubYebeck();
    const yebeck = realYebeck(stubBase);
    const api = startApi(yebeck);
    try {
      const { merchantId } = await newMerchant();
      const slug = uniq('rp-link').toLowerCase().replace(/_/g, '-');
      await sql`
        INSERT INTO payment_links (merchant_id, slug, title, description, amount_minor, currency, is_active)
        VALUES (${merchantId}::uuid, ${slug}, 'Repro link', 'Repro link payment', 100, 'GHS', true)
      `;
      await withApi(api, async (base) => {
        const { intentId, state, ref } = await driveToProcessing(base, slug, nextPhone());
        stubState.statusByRef.set(ref, 'successful');
        // Simulate the stuck live state: the charge reached 'succeeded'
        // (e.g. by a poller run whose ledger write was lost) but no
        // journal entry exists. Do it with plain SQL so no settlement
        // code runs.
        await sql`UPDATE charges SET status = 'succeeded' WHERE id = ${state.chargeId}::uuid`;
        await sql`UPDATE payment_intents SET status = 'succeeded' WHERE public_id = ${intentId}`;
        const entriesBefore = await journalEntryCount();
        const balanceBefore = await merchantBalanceMinor(merchantId);

        const poller = makePoller(yebeck);
        const sweep = new ReconciliationSweep({
          payments,
          ledger,
          providers: new Map([['yebeck', yebeck as never]]),
          poller,
          feeConfig: { primemarketpayBps: 0, gatewayBps: 300, reserveBps: 0 },
          mode: 'all',
          log: () => {},
        });
        const result = await sweep.run();
        assert.equal(result.settlementRepair.repaired, 1, `repair result: ${JSON.stringify(result)}`);
        assert.equal(await journalEntryCount(), entriesBefore + 1, 'one repair journal entry');
        assert.equal(await merchantBalanceMinor(merchantId), balanceBefore + 99n);

        // A second sweep repairs nothing — idempotent.
        const again = await sweep.run();
        assert.equal(again.settlementRepair.repaired, 0);
        assert.equal(await journalEntryCount(), entriesBefore + 1);
      });
    } finally {
      await new Promise<void>((r) => stub.close(() => r()));
    }
  });

  test('sweeps see a processing charge whose provider ref was never stamped (no attempt row)', async () => {    const { server: stub, base: stubBase } = await startStubYebeck();
    const yebeck = realYebeck(stubBase);
    const api = startApi(yebeck);
    try {
      const { merchantId } = await newMerchant();
      const slug = uniq('rp-link').toLowerCase().replace(/_/g, '-');
      await sql`
        INSERT INTO payment_links (merchant_id, slug, title, description, amount_minor, currency, is_active)
        VALUES (${merchantId}::uuid, ${slug}, 'Repro link', 'Repro link payment', 100, 'GHS', true)
      `;
      await withApi(api, async (base) => {
        // Create, then simulate a /momo whose attempt-row append was
        // lost: charge in 'processing', zero attempt rows.
        const pay = await fetch(`${base}/v1/payment_links/${slug}/pay`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': uniq('idem') },
          body: JSON.stringify({ phone: nextPhone(), network: 'MTN' }),
        });
        assert.equal(pay.status, 201);
        const payBody = (await pay.json()) as Record<string, unknown>;
        const intentId = payBody.id as string;
        const st = await readCharge(intentId);
        assert.equal(st.chargeStatus, 'created');
        assert.deepEqual(await attemptRows(st.chargeId), []);
        await sql`UPDATE charges SET status = 'processing' WHERE id = ${st.chargeId}::uuid`;
        await sql`UPDATE payment_intents SET status = 'processing' WHERE public_id = ${intentId}`;

        const poller = makePoller(yebeck);
        // Wide limit: the shared test DB accumulates due charges from
        // every suite run, and the default 25 returns the oldest
        // first — this test's fresh charge would fall outside it.
        const swept = await poller.sweep(500);
        assert.ok(swept.examined >= 1, `poller sweep saw 0 charges — the ref-less charge is invisible: ${JSON.stringify(swept)}`);
        const review = (await sql`
          SELECT reason FROM review_items WHERE charge_id = ${st.chargeId}::uuid
        `) as unknown as Array<{ reason: string }>;
        assert.ok(review.length >= 1, 'a review item must exist for the ref-less charge');
        assert.equal(review[0]!.reason, 'missing_provider_ref');
      });
    } finally {
      await new Promise<void>((r) => stub.close(() => r()));
    }
  });

  test('stuck-charge alarm: a processing charge older than 15 min counts, a fresh one does not', async () => {
    const { server: stub, base: stubBase } = await startStubYebeck();
    const yebeck = realYebeck(stubBase);
    const api = startApi(yebeck);
    try {
      const { merchantId } = await newMerchant();
      const slug = uniq('rp-link').toLowerCase().replace(/_/g, '-');
      await sql`
        INSERT INTO payment_links (merchant_id, slug, title, description, amount_minor, currency, is_active)
        VALUES (${merchantId}::uuid, ${slug}, 'Repro link', 'Repro link payment', 100, 'GHS', true)
      `;
      await withApi(api, async (base) => {
        const { state: st } = await driveToProcessing(base, slug, nextPhone());
        // Per-charge check (the suite shares one DB across parallel
        // files, so the GLOBAL stuck count is polluted by other
        // tests' charges — assert on this charge's own row, and on
        // the global count only as a delta).
        const isStuck = async () => {
          const rows = (await sql`
            SELECT count(*)::text AS n FROM charges
            WHERE public_id = ${st.chargePublicId}
              AND status IN ('processing', 'unknown', 'requires_action')
              AND created_at < now() - make_interval(mins => 15)
          `) as unknown as Array<{ n: string }>;
          return Number(rows[0]!.n);
        };
        assert.equal(await isStuck(), 0, 'fresh processing charge is not stuck');
        const countBefore = (await payments.countStuckCharges('live')).count;
        // Backdate the same charge past the 15-minute threshold.
        await sql`UPDATE charges SET created_at = now() - interval '20 minutes' WHERE id = ${st.chargeId}::uuid`;
        assert.equal(await isStuck(), 1, 'the same charge is stuck once backdated');
        const stuck = await payments.countStuckCharges('live');
        assert.ok(stuck.count >= countBefore + 1, `stuck count rose by at least this charge: ${countBefore} -> ${stuck.count}`);
        assert.ok((stuck.oldestAgeMinutes ?? 0) >= 15, `oldest stuck age ${stuck.oldestAgeMinutes}`);
      });
    } finally {
      await new Promise<void>((r) => stub.close(() => r()));
    }
  });

  test('GET /version reports the checkout re-check state (never-again flag)', async () => {
    const { server: stub, base: stubBase } = await startStubYebeck();
    const yebeck = realYebeck(stubBase);
    // The test server wires no re-check (like a build whose import
    // failed): /version must say so, loudly.
    const apiOff = startApi(yebeck);
    await withApi(apiOff, async (base) => {
      const res = await fetch(`${base}/version`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.checkoutRecheck, 'disabled');
      assert.equal(body.degraded, true);
    });
    // And with the flag on, it says enabled.
    const apiOn = createApiServer({
      port: 0,
      identity,
      payments,
      providers: new Map([['yebeck', yebeck as never]]),
      defaultProviderKey: 'yebeck',
      callbackBaseUrl: 'https://hooks.test',
      resolveActiveGatewayKey: async () => 'yebeck',
      sql,
      log: () => {},
      checkoutRecheckEnabled: true,
    });
    await withApi(apiOn, async (base) => {
      const res = await fetch(`${base}/version`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.checkoutRecheck, 'enabled');
      assert.equal(body.degraded, false);
    });
    await new Promise<void>((r) => stub.close(() => r()));
  });
}
