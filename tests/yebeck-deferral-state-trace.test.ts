/**
 * Yebeck deferral — REAL state trace (2026-11-27).
 *
 * The deferral (create with Yebeck active → charge born 'created',
 * no next_action, no attempt row, no provider call; POST /yebeck
 * verifies the number and binds it; POST /momo sends the prompt and
 * moves the charge to 'processing') is traced here against REAL
 * rows, not stubs that return a canned charge:
 *
 *   - a REAL local Postgres (migrations 001–035 applied to database
 *     `primemarketpay_test`), driven through the REAL PaymentsRepo,
 *     IdentityRepo and LedgerRepo;
 *   - the REAL API server over HTTP (createApiServer on an ephemeral
 *     port): POST /v1/payment_intents, GET /v1/checkout/:id,
 *     POST /v1/checkout/:id/yebeck, POST /v1/checkout/:id/momo;
 *   - the REAL StatusPoller for the verify step.
 *
 * Only the Yebeck HTTP calls are stubbed, at the provider-adapter
 * boundary where the existing suite already stubs them: the
 * initiateCollection / queryCollectionStatus / lookupAccountName
 * functions on the injected 'yebeck' provider object.
 * There are no live Yebeck credentials and no real phone prompt
 * anywhere in this file.
 *
 * Prerequisite (local only): Postgres 16 running with a `primemarketpay_test`
 * database owned by the current user, migrations applied:
 *
 *   createdb primemarketpay_test
 *   for f in packages/db/migrations/*.sql; do psql -d primemarketpay_test -q -f "$f"; done
 *
 * When the database is unreachable the whole file SKIPS (one test
 * reporting the skip) instead of failing — `npm test` must stay
 * green on machines without a local Postgres.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { Pool } from 'pg';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { createApiServer } from '@primemarketpay/api';
import { IdentityRepo, PaymentsRepo, LedgerRepo, type PaymentStatus } from '@primemarketpay/db';
import { mintApiKey } from '@primemarketpay/identity';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import { StatusPoller, type PollableCharge } from '@primemarketpay/worker';

const DB = {
  host: process.env.PRIMEMARKETPAY_TEST_PG_HOST ?? '/var/run/postgresql',
  user: process.env.PRIMEMARKETPAY_TEST_PG_USER ?? 'root',
  database: process.env.PRIMEMARKETPAY_TEST_PG_DATABASE ?? 'primemarketpay_test',
};

/* ------------------------------------------------------------------ *
 * Neon-compatible sql tag over node-postgres.
 *
 * The repos take a NeonQueryFunction: a tagged template whose result
 * is awaitable (resolves to the rows) and can be collected into
 * sql.transaction([...]) for one transaction. node-postgres has no
 * tagged template, so this adapter builds $1..$n parameterised SQL
 * from the template and executes it lazily: awaiting the query runs
 * it once; transaction() runs the collected queries on one client
 * inside BEGIN/COMMIT and returns the per-statement row arrays in
 * order (LedgerRepo.writeEntry indexes into that array).
 * ------------------------------------------------------------------ */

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

/* ------------------------------------------------------------------ *
 * DB availability probe — top-level, so the file skips cleanly
 * without a local Postgres instead of failing every test.
 * ------------------------------------------------------------------ */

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
  test('yebeck deferral state trace — SKIPPED (no local test DB)', (t) => {
    t.skip(
      `No Postgres at ${DB.host} / ${DB.database}. ` +
        `Start one and apply packages/db/migrations/*.sql to run the real state trace.`,
    );
  });
}

const sql = makeSql(pool);
const identity = new IdentityRepo(sql);
const payments = new PaymentsRepo(sql);
const ledger = new LedgerRepo(sql);

let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${++seq}`;

/**
 * A fresh Ghana number per call. The in-flight guard (10-minute
 * window) keys off the phone's last 9 digits GLOBALLY — a hardcoded
 * number collides with the previous run's charge and the create is
 * refused 429 payment_in_progress. Random + a per-process set keeps
 * every test (and every re-run) on its own number.
 */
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
    publicId: uniq('mch_trace'),
    legalName: 'Trace Merchant',
  });
  const key = mintApiKey('test', 'secret');
  await identity.insertApiKey({
    merchantId,
    mode: 'test',
    keyType: 'secret',
    lookupPrefix: key.lookupPrefix,
    keyHash: key.keyHash,
    lastFour: key.lastFour,
    label: 'trace',
  });
  return { merchantId, secret: key.plaintext };
}

interface Counts {
  initiateYebeck: number;
  queryYebeck: number;
  lookupYebeck: number;
  initiateMock: number;
}

function stubYebeckProvider(counts: Counts, grossed: { minor: bigint }) {
  return {
    key: 'yebeck',
    version: 'v1',
    lookupAccountName: async () => {
      counts.lookupYebeck += 1;
      return 'Ama Serwaa';
    },
    initiateCollection: async () => {
      counts.initiateYebeck += 1;
      return {
        ok: true as const,
        value: {
          providerRef: 'MVN-TEST-001',
          status: 'processing' as const,
          nextAction: { type: 'await_prompt' as const },
        },
      };
    },
    queryCollectionStatus: async (providerRef: string) => {
      counts.queryYebeck += 1;
      return {
        ok: true as const,
        value: {
          status: 'succeeded' as const,
          providerRef,
          amount: { amount: grossed.minor, currency: 'GHS' as const },
        },
      };
    },
  };
}

function startServer(opts: { activeGateway: string | null }) {
  const counts: Counts = { initiateYebeck: 0, queryYebeck: 0, lookupYebeck: 0, initiateMock: 0 };
  const grossed = { minor: 0n };

  const mock = new MockProviderV1({
    providerKey: 'mock',
    adapterVersion: 'v1',
    mode: 'test',
    enabled: true,
    priority: 1,
    weight: 1,
    baseUrl: 'https://mock.local',
    credentials: { callbackToken: 'tok' },
  });
  const countingMock = {
    ...mock,
    key: mock.key,
    version: mock.version,
    initiateCollection: async (...args: Parameters<MockProviderV1['initiateCollection']>) => {
      counts.initiateMock += 1;
      return mock.initiateCollection(...args);
    },
  };

  const server = createApiServer({
    port: 0,
    identity,
    payments,
    providers: new Map([
      ['mock', countingMock as never],
      ['yebeck', stubYebeckProvider(counts, grossed) as never],
    ]),
    // /momo routes through the DEFAULT provider: Yebeck when it is
    // the active gateway, the mock otherwise.
    defaultProviderKey: opts.activeGateway === 'yebeck' ? 'yebeck' : 'mock',
    callbackBaseUrl: 'https://hooks.test',
    resolveActiveGatewayKey: async () => opts.activeGateway,
    sql,
    log: () => {},
  });
  return { server, counts, grossed };
}

async function withServer(
  h: ReturnType<typeof startServer>,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  await new Promise<void>((r) => h.server.listen(0, r));
  const { port } = h.server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => h.server.close(() => r()));
  }
}

/* ------------------------------------------------------------------ *
 * Real-row readers — every state assertion below reads the row back
 * from Postgres, never a stub's in-memory copy.
 * ------------------------------------------------------------------ */

interface ChargeState {
  chargeId: string;
  chargePublicId: string;
  intentId: string;
  chargeStatus: PaymentStatus;
  intentStatus: PaymentStatus;
  intentNextAction: unknown | null;
  amountMinor: bigint;
  pinnedFeeMinor: bigint | null;
}

async function readCharge(intentPublicId: string): Promise<ChargeState> {
  const rows = (await sql`
    SELECT c.id AS charge_id, c.public_id AS charge_public_id, c.intent_id,
           c.status AS charge_status, c.amount_minor::text AS amount,
           c.akwapay_fee_minor::text AS pinned_fee,
           i.status AS intent_status, i.next_action AS intent_next_action
    FROM charges c
    JOIN payment_intents i ON i.id = c.intent_id
    WHERE i.public_id = ${intentPublicId}
  `) as unknown as Array<Record<string, unknown>>;
  assert.equal(rows.length, 1, `expected exactly one charge for ${intentPublicId}`);
  const r = rows[0]!;
  return {
    chargeId: r.charge_id as string,
    chargePublicId: r.charge_public_id as string,
    intentId: r.intent_id as string,
    chargeStatus: r.charge_status as PaymentStatus,
    intentStatus: r.intent_status as PaymentStatus,
    intentNextAction: (r.intent_next_action as unknown) ?? null,
    amountMinor: BigInt(r.amount as string),
    pinnedFeeMinor: r.pinned_fee != null ? BigInt(r.pinned_fee as string) : null,
  };
}

async function attemptRows(chargeId: string) {
  const rows = (await sql`
    SELECT provider_key, provider_ref, operation, outcome
    FROM provider_attempts WHERE charge_id = ${chargeId}::uuid ORDER BY created_at ASC
  `) as unknown as Array<Record<string, unknown>>;
  return rows;
}

async function journalEntryCount(): Promise<number> {
  const rows = (await sql`SELECT count(*)::text AS n FROM journal_entries`) as unknown as Array<{ n: string }>;
  return Number(rows[0]!.n);
}

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 5000;
  let last: T = await fn();
  while (!pred(last)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
    last = await fn();
  }
  return last;
}

function createBody(phone: string, amount = 5000) {
  return {
    amount,
    currency: 'GHS',
    reference: uniq('order'),
    description: 'Trace payment',
    method: 'mobile_money',
    network: 'MTN',
    customer: { phone },
  };
}

async function postCreate(base: string, secret: string, body: unknown, idem: string) {
  const res = await fetch(`${base}/v1/payment_intents`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', 'idempotency-key': idem },
    body: JSON.stringify(body),
  });
  return { res, body: (await res.json()) as Record<string, unknown> };
}

/* ------------------------------------------------------------------ *
 * (a)–(e) The full deferred flow, one charge, real rows at each step.
 * ------------------------------------------------------------------ */

if (DB_AVAILABLE) {
  test('deferral: create (created, no attempt, no provider call) → GET (pay form state) → /yebeck (201, still created) → /momo (201 processing) → second /momo (409) → poll (succeeded)', async () => {
    const { secret } = await newMerchant();
    const h = startServer({ activeGateway: 'yebeck' });
    const phone = nextPhone();
    await withServer(h, async (base) => {
      // (a) Create with Yebeck active.
      const { res, body } = await postCreate(base, secret, createBody(phone), uniq('idem'));
      assert.equal(res.status, 201);
      assert.equal(body.status, 'created');
      assert.equal(body.next_action, null);
      assert.equal(typeof body.checkout_url, 'string');
      assert.match(body.checkout_url as string, /\/checkout\/pi_/);
      assert.equal(typeof body.client_secret, 'string');
      assert.equal(body.amount, 5150, 'GHS 50.00 + 3% customer fee = 5150 grossed');
      assert.equal(body.merchant_amount, 5000);
      assert.equal(body.fee_charged_to_customer, 150);
      const intentId = body.id as string;
      const cs = body.client_secret as string;

      let state = await readCharge(intentId);
      assert.equal(state.chargeStatus, 'created');
      assert.equal(state.intentStatus, 'created');
      assert.equal(state.intentNextAction, null);
      assert.equal(state.amountMinor, 5150n);
      assert.equal(state.pinnedFeeMinor, 150n);
      assert.deepEqual(await attemptRows(state.chargeId), [], 'no attempt row: no provider call happened');
      assert.equal(h.counts.initiateYebeck, 0, 'Yebeck initiateCollection never called at creation');
      assert.equal(h.counts.initiateMock, 0, 'no other provider called either');

      // (b) GET /v1/checkout/:id serves the pay-form state.
      const get1 = await fetch(`${base}/v1/checkout/${intentId}?cs=${encodeURIComponent(cs)}`);
      assert.equal(get1.status, 200);
      const checkout1 = (await get1.json()) as Record<string, unknown>;
      assert.equal(checkout1.status, 'created');
      assert.equal(checkout1.next_action, null);

      // (c) POST /yebeck verifies the number and binds it — the
      // charge STAYS 'created': nothing is charged, no prompt sent.
      const yb = await fetch(`${base}/v1/checkout/${intentId}/yebeck?cs=${encodeURIComponent(cs)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone, network: 'MTN' }),
      });
      assert.equal(yb.status, 201);
      const ybBody = (await yb.json()) as Record<string, unknown>;
      assert.equal(ybBody.status, 'created');
      assert.equal(ybBody.account_name, 'Ama Serwaa');
      assert.equal(ybBody.phone, phone);
      assert.equal(ybBody.network, 'MTN');
      const ybStored = ybBody.next_action as Record<string, unknown>;
      assert.equal(ybStored.type, 'yebeck_ready');
      assert.equal(ybStored.phone, phone);
      assert.equal(ybStored.network, 'MTN');
      assert.equal(ybStored.account_name, 'Ama Serwaa');
      assert.equal(h.counts.lookupYebeck, 1, 'exactly one account-name lookup');
      assert.equal(h.counts.initiateYebeck, 0, 'still no prompt sent');

      state = await readCharge(intentId);
      assert.equal(state.chargeStatus, 'created', 'charge stays created after /yebeck');
      assert.equal(state.intentStatus, 'created');
      assert.deepEqual(state.intentNextAction, ybStored);
      assert.deepEqual(await attemptRows(state.chargeId), [], 'still no attempt row');

      // (c-extra) A second POST /yebeck returns the stored binding
      // (200) — no second lookup, nothing created.
      const yb2 = await fetch(`${base}/v1/checkout/${intentId}/yebeck?cs=${encodeURIComponent(cs)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone, network: 'MTN' }),
      });
      assert.equal(yb2.status, 200);
      const yb2Body = (await yb2.json()) as Record<string, unknown>;
      assert.equal(yb2Body.account_name, 'Ama Serwaa');
      assert.equal(h.counts.lookupYebeck, 1, 'no second lookup');
      assert.equal((await attemptRows(state.chargeId)).length, 0);

      // (d) POST /momo sends the prompt: 201 processing, and the
      // charge moves to 'processing' — without that move it could
      // never legally settle (created → succeeded is refused).
      const momo = await fetch(`${base}/v1/checkout/${intentId}/momo?cs=${encodeURIComponent(cs)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone, network: 'MTN' }),
      });
      assert.equal(momo.status, 201);
      const momoBody = (await momo.json()) as Record<string, unknown>;
      assert.equal(momoBody.status, 'processing');
      assert.equal((momoBody.next_action as Record<string, unknown>).type, 'await_prompt');
      assert.equal(h.counts.initiateYebeck, 1, 'exactly one prompt sent');
      assert.equal(h.counts.initiateMock, 0, 'generic provider initiation never ran for this charge');

      state = await waitFor(
        () => readCharge(intentId),
        (s) => s.chargeStatus === 'processing',
        'charge to reach processing after the prompt',
      );
      assert.equal(state.intentStatus, 'processing');
      const storedAfterPrompt = state.intentNextAction as Record<string, unknown>;
      assert.equal(storedAfterPrompt.type, 'await_prompt');
      const attempts = await attemptRows(state.chargeId);
      assert.equal(attempts.length, 1, 'exactly one attempt row, written by /momo');
      assert.equal(attempts[0]!.provider_key, 'yebeck');
      assert.equal(attempts[0]!.provider_ref, 'MVN-TEST-001');
      assert.equal(attempts[0]!.operation, 'collection');

      // (d-extra) A second /momo reports the live prompt (409) and
      // never sends a second one — the never-re-initiate guard.
      const momo2 = await fetch(`${base}/v1/checkout/${intentId}/momo?cs=${encodeURIComponent(cs)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone, network: 'MTN' }),
      });
      assert.equal(momo2.status, 409);
      assert.equal((await momo2.json() as { error: { code: string } }).error.code, 'already_submitted');
      assert.equal(h.counts.initiateYebeck, 1, 'no second prompt');

      // (e) Verify poll: the real StatusPoller asks Yebeck (stubbed
      // HTTP) and settles the real charge + ledger.
      const entriesBefore = await journalEntryCount();
      h.grossed.minor = state.amountMinor;
      const handling = await payments.findHandlingProviderForCharge(state.chargeId);
      assert.deepEqual(handling, { providerKey: 'yebeck', providerRef: 'MVN-TEST-001' });
      const poller = new StatusPoller({
        payments,
        ledger,
        providers: new Map([['yebeck', stubYebeckProvider(h.counts, h.grossed) as never]]),
        mode: 'test',
        feeConfig: { primemarketpayBps: 0, gatewayBps: 300, reserveBps: 0 },
        log: () => {},
      });
      const chargeRow = await payments.findChargeByPublicId(state.chargePublicId);
      assert.ok(chargeRow);
      const pollable: PollableCharge = {
        ...chargeRow,
        providerKey: 'yebeck',
        providerRef: 'MVN-TEST-001',
        pollAttempts: 0,
        createdAt: new Date(),
      };
      const outcome = await poller.pollOne(pollable);
      assert.deepEqual(outcome, { kind: 'resolved', status: 'succeeded', ledgerWritten: true });
      assert.equal(h.counts.queryYebeck, 1, 'exactly one status query');

      state = await readCharge(intentId);
      assert.equal(state.chargeStatus, 'succeeded');
      assert.equal(state.intentStatus, 'succeeded');
      assert.equal(await journalEntryCount(), entriesBefore + 1, 'one settlement journal entry written');

      const get2 = await fetch(`${base}/v1/checkout/${intentId}?cs=${encodeURIComponent(cs)}`);
      assert.equal(get2.status, 200);
      assert.equal(((await get2.json()) as Record<string, unknown>).status, 'succeeded');
    });
  });

  /* ---------------------------------------------------------------- *
   * Regression: a NON-Yebeck gateway still initiates at
   * creation — requires_action + next_action, exactly as before.
   * ---------------------------------------------------------------- */

  test('regression: mock gateway still initiates at creation (requires_action + next_action + attempt row)', async () => {
    const { secret } = await newMerchant();
    const h = startServer({ activeGateway: 'mock' });
    await withServer(h, async (base) => {
      const { res, body } = await postCreate(base, secret, createBody(nextPhone()), uniq('idem'));
      assert.equal(res.status, 201);
      assert.equal(body.status, 'requires_action');
      assert.equal((body.next_action as Record<string, unknown>).type, 'await_prompt');
      assert.equal(h.counts.initiateMock, 1);
      assert.equal(h.counts.initiateYebeck, 0);

      const state = await waitFor(
        () => readCharge(body.id as string),
        (s) => s.intentNextAction != null,
        'next_action to be persisted',
      );
      assert.equal(state.chargeStatus, 'requires_action');
      assert.equal(state.intentStatus, 'requires_action');
      assert.equal((state.intentNextAction as Record<string, unknown>).type, 'await_prompt');
      const attempts = await attemptRows(state.chargeId);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]!.provider_key, 'mock');
      assert.equal(attempts[0]!.provider_ref, `MOCK-${body.reference as string}`);
    });
  });

  test('regression: unset toggle (default gateway) still initiates at creation', async () => {
    const { secret } = await newMerchant();
    const h = startServer({ activeGateway: null });
    await withServer(h, async (base) => {
      const { res, body } = await postCreate(base, secret, createBody(nextPhone()), uniq('idem'));
      assert.equal(res.status, 201);
      assert.equal(body.status, 'requires_action');
      assert.equal((body.next_action as Record<string, unknown>).type, 'await_prompt');
      assert.equal(h.counts.initiateMock, 1);
      assert.equal(h.counts.initiateYebeck, 0);
    });
  });

  /* ---------------------------------------------------------------- *
   * Idempotency replay of a deferred create: same key + same
   * body → same intent, still created, still no initiation.
   * ---------------------------------------------------------------- */

  test('idempotency: replay of a deferred create returns the same intent, still created, still no initiation', async () => {
    const { secret } = await newMerchant();
    const h = startServer({ activeGateway: 'yebeck' });
    await withServer(h, async (base) => {
      const body = createBody(nextPhone());
      const idem = uniq('idem');
      const first = await postCreate(base, secret, body, idem);
      assert.equal(first.res.status, 201);
      assert.equal(first.body.status, 'created');
      const intentId = first.body.id as string;

      const replay = await postCreate(base, secret, body, idem);
      assert.equal(replay.res.status, 201);
      assert.equal(replay.body.id, intentId, 'same intent, no second charge');
      assert.equal(replay.body.status, 'created');
      assert.equal(replay.body.next_action, null);

      const state = await readCharge(intentId);
      assert.equal(state.chargeStatus, 'created');
      assert.deepEqual(await attemptRows(state.chargeId), []);
      assert.equal(h.counts.initiateYebeck, 0);
      const intents = (await sql`
        SELECT count(*)::text AS n FROM payment_intents WHERE public_id = ${intentId}
      `) as unknown as Array<{ n: string }>;
      assert.equal(Number(intents[0]!.n), 1);
    });
  });

  /* ---------------------------------------------------------------- *
   * pay/[slug] → checkout: a link payment runs the same
   * executeCreateIntent path, so it defers the same way.
   * ---------------------------------------------------------------- */

  test('payment link pay with Yebeck active defers like a merchant-API create', async () => {
    const { merchantId } = await newMerchant();
    const slug = uniq('trace-link').toLowerCase().replace(/_/g, '-');
    await sql`
      INSERT INTO payment_links (merchant_id, slug, title, description, amount_minor, currency, is_active)
      VALUES (${merchantId}::uuid, ${slug}, 'Trace link', 'Trace link payment', 5000, 'GHS', true)
    `;
    const h = startServer({ activeGateway: 'yebeck' });
    await withServer(h, async (base) => {
      const res = await fetch(`${base}/v1/payment_links/${slug}/pay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': uniq('idem') },
        body: JSON.stringify({ phone: nextPhone(), network: 'MTN' }),
      });
      assert.equal(res.status, 201);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.status, 'created');
      assert.equal(body.next_action, null);
      assert.equal(h.counts.initiateYebeck, 0);

      const state = await readCharge(body.id as string);
      assert.equal(state.chargeStatus, 'created');
      assert.equal(state.intentStatus, 'created');
      assert.deepEqual(await attemptRows(state.chargeId), []);
    });
  });
}
