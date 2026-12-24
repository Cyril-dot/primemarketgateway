/**
 * Direct MoMo push by default + empty-body tolerance (2026-11-27).
 *
 * The owner tested the PrimeMarket Pay tab at 09:58 GMT: Step 1 create
 * returned 201 (GH₵1.00, MTN 0248774213), then Step 3 failed:
 * POST /v1/checkout/{id}/momo with NO body → 400 invalid_json
 * "Request body is not valid JSON." The test page sends a null body
 * (fetch with no `body`, no Content-Type); the API JSON.parsed the
 * empty string, which throws. The same null-body pattern existed at
 * Step 2 (/yebeck).
 *
 * Cases (real server over HTTP against real local Postgres,
 * migrations 001–035; Yebeck stubbed at the provider boundary
 * only — same harness as tests/create-intent-500-repro.test.ts):
 *   (a) The owner's exact Step 3 shape — /momo, no body, no Step 2
 *       first — must reach validation (400 phone_required), never
 *       400 invalid_json.
 *   (b) The test page's Step 3 shape — /momo {phone, network} in
 *       233-form — sends exactly one prompt (201 processing).
 *   (c) /momo with no body but a stored yebeck_ready binding
 *       (Step 2 ran) sends the prompt from the stored binding.
 *   (d) /yebeck with no body falls back to the intent's stored
 *       customer_msisdn + network (the direct-by-default server
 *       path the hosted checkout page auto-verifies through).
 *   (e) /yebeck with a {} body falls back the same way.
 *   (f) /yebeck with no body and NO stored contact still refuses
 *       with 400 phone_required — the tolerance never invents a
 *       number to prompt.
 *   (g) GET /v1/checkout/:id returns the REAL merchant name for an
 *       API-created intent — trading name when one is set, legal
 *       name otherwise — plus the stored network and a masked
 *       customer hint (the data the checkout page auto-verifies
 *       from and renders "Pay to …" from).
 *   (h) Approving a merchant application copies the application's
 *       trading_name onto the merchant row (it used to be dropped,
 *       so every approved merchant's checkout showed the legal name
 *       and the dashboard showed no trading name at all).
 *
 * No real payment or prompt is ever sent from here — the Yebeck
 * adapter is stubbed; the owner runs the live GH₵1 retest himself.
 *
 * Prerequisite (local only): Postgres 16 with a `primemarketpay_test`
 * database, migrations applied. Without it the file SKIPS.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { createApiServer } from '@primemarketpay/api';
import { AdminRepo, IdentityRepo, PaymentsRepo } from '@primemarketpay/db';
import { mintApiKey } from '@primemarketpay/identity';

const DB = {
  host: process.env.PRIMEMARKETPAY_TEST_PG_HOST ?? '/var/run/postgresql',
  user: process.env.PRIMEMARKETPAY_TEST_PG_USER ?? 'root',
  database: process.env.PRIMEMARKETPAY_TEST_PG_DATABASE ?? 'primemarketpay_test',
};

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
    onRejected?: ((reason: unknown) => TResult | Promise<TResult>) | null,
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
  test('checkout direct-by-default — SKIPPED (no local test DB)', (t) => {
    t.skip(
      `No Postgres at ${DB.host} / ${DB.database}. ` +
        `Start one and apply packages/db/migrations/*.sql to run the real state trace.`,
    );
  });
}

const sql = makeSql(pool);
const identity = new IdentityRepo(sql);
const payments = new PaymentsRepo(sql);
const adminRepo = new AdminRepo(sql);

let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${++seq}`;

/**
 * A fresh 233… number per intent-creating case. The in-flight guard
 * (10-minute window) keys off the phone GLOBALLY, so a hardcoded
 * number collides with the same test's previous run and the create
 * is refused 429 payment_in_progress.
 */
const usedPhones = new Set<string>();
function nextPhone(): string {
  for (;;) {
    const phone = `233${String(100000000 + Math.floor(Math.random() * 900000000))}`;
    if (!usedPhones.has(phone)) {
      usedPhones.add(phone);
      return phone;
    }
  }
}

async function newLiveMerchant(opts?: { tradingName?: string }) {
  const merchantId = await identity.createMerchant({
    publicId: uniq('mch_direct'),
    legalName: 'Direct Default Merchant Ltd',
  });
  if (opts?.tradingName) {
    await sql`UPDATE merchants SET trading_name = ${opts.tradingName} WHERE id = ${merchantId}::uuid`;
  }
  const key = mintApiKey('live', 'secret');
  await identity.insertApiKey({
    merchantId,
    mode: 'live',
    keyType: 'secret',
    lookupPrefix: key.lookupPrefix,
    keyHash: key.keyHash,
    lastFour: key.lastFour,
    label: 'direct-default',
  });
  return { merchantId, secret: key.plaintext };
}

interface YebeckCalls {
  initiate: number;
  lookup: number;
  lookupInputs: Array<{ network?: string; accountNumber: string }>;
  initiatedMsisdn: string[];
}

function startServer(calls: YebeckCalls) {
  const yebeck = {
    key: 'yebeck',
    version: 'v1',
    lookupAccountName: async (input: { type: string; network?: string; accountNumber: string }) => {
      calls.lookup += 1;
      calls.lookupInputs.push({ network: input.network, accountNumber: input.accountNumber });
      return 'Direct Holder';
    },
    initiateCollection: async (req: { customer?: { msisdn?: string } }) => {
      calls.initiate += 1;
      if (req.customer?.msisdn) calls.initiatedMsisdn.push(req.customer.msisdn);
      return {
        ok: true as const,
        value: {
          providerRef: 'YEB-TEST-001',
          status: 'processing' as const,
          nextAction: { type: 'await_prompt' as const },
        },
      };
    },
  };
  const accountHolderCheckForGateway = (gatewayKey: string) => {
    if (gatewayKey !== 'yebeck') return undefined;
    return async (input: { network: string; phone: string }) => {
      const name = await (yebeck as unknown as {
        lookupAccountName: (i: { type: string; network?: string; accountNumber: string }) => Promise<string | null>;
      }).lookupAccountName({
        type: 'momo',
        network: input.network === 'MTN' ? 'mtn' : input.network === 'TELECEL' ? 'telecel' : 'at',
        accountNumber: input.phone,
      });
      return name && name.trim()
        ? { ok: true, name: name.trim() }
        : { ok: false, reason: 'no_account' as const };
    };
  };
  const server = createApiServer({
    port: 0,
    identity: identity as never,
    payments,
    providers: new Map([['yebeck', yebeck as never]]),
    defaultProviderKey: 'yebeck',
    callbackBaseUrl: 'https://hooks.test',
    resolveActiveGatewayKey: async () => 'yebeck',
    accountHolderCheckForGateway: accountHolderCheckForGateway as never,
    sql,
    log: (() => {}) as never,
  });
  return server;
}

async function withServer(
  server: ReturnType<typeof startServer>,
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

async function createIntent(base: string, secret: string, phone: string) {
  const res = await fetch(`${base}/v1/payment_intents`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'idempotency-key': uniq('idem'),
    },
    body: JSON.stringify({
      amount: 100,
      currency: 'GHS',
      reference: uniq('test-direct'),
      description: 'test payment',
      method: 'mobile_money',
      network: 'MTN',
      customer: { phone },
    }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(res.status, 201, JSON.stringify(body));
  return { id: body.id as string, cs: body.client_secret as string };
}

/** POST with NO body at all — fetch with no `body`, no Content-Type. */
function postNoBody(base: string, id: string, cs: string, step: 'yebeck' | 'momo') {
  return fetch(`${base}/v1/checkout/${id}/${step}?cs=${encodeURIComponent(cs)}`, { method: 'POST' });
}

function postJson(base: string, id: string, cs: string, step: 'yebeck' | 'momo', body: unknown) {
  return fetch(`${base}/v1/checkout/${id}/${step}?cs=${encodeURIComponent(cs)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function getCheckout(base: string, id: string, cs: string) {
  const res = await fetch(`${base}/v1/checkout/${id}?cs=${encodeURIComponent(cs)}`);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

if (DB_AVAILABLE) {
  test("(a) owner's exact Step 3 shape: /momo with NO body and no Step 2 first → 400 phone_required, never invalid_json", async () => {
    const calls: YebeckCalls = { initiate: 0, lookup: 0, lookupInputs: [], initiatedMsisdn: [] };
    const { secret } = await newLiveMerchant();
    const server = startServer(calls);
    await withServer(server, async (base) => {
      const { id, cs } = await createIntent(base, secret, nextPhone());
      const res = await postNoBody(base, id, cs, 'momo');
      assert.equal(res.status, 400, 'no stored binding and no body: refused, not a JSON error');
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'phone_required');
      assert.equal(calls.initiate, 0, 'no prompt was sent');
    });
  });

  test('(b) test-page Step 3 shape: /momo {phone, network} in 233-form → 201, exactly one prompt', async () => {
    const calls: YebeckCalls = { initiate: 0, lookup: 0, lookupInputs: [], initiatedMsisdn: [] };
    const { secret } = await newLiveMerchant();
    const server = startServer(calls);
    await withServer(server, async (base) => {
      const phone = nextPhone();
      const { id, cs } = await createIntent(base, secret, phone);
      const res = await postJson(base, id, cs, 'momo', { phone, network: 'MTN' });
      assert.equal(res.status, 201, JSON.stringify(await res.clone().json().catch(() => null)));
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.status, 'processing');
      assert.equal((body.next_action as Record<string, unknown>).type, 'await_prompt');
      assert.equal(calls.initiate, 1, 'exactly one prompt sent');
      assert.deepEqual(calls.initiatedMsisdn, [phone], 'prompted the number from the body');
    });
  });

  test('(c) /momo with NO body but a stored yebeck_ready binding → 201 from the stored binding', async () => {
    const calls: YebeckCalls = { initiate: 0, lookup: 0, lookupInputs: [], initiatedMsisdn: [] };
    const { secret } = await newLiveMerchant();
    const server = startServer(calls);
    await withServer(server, async (base) => {
      const phone = nextPhone();
      const { id, cs } = await createIntent(base, secret, phone);
      assert.equal((await postJson(base, id, cs, 'yebeck', { phone, network: 'MTN' })).status, 201);
      const res = await postNoBody(base, id, cs, 'momo');
      assert.equal(res.status, 201, JSON.stringify(await res.clone().json().catch(() => null)));
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.status, 'processing');
      assert.equal(calls.initiate, 1, 'exactly one prompt sent');
      assert.deepEqual(calls.initiatedMsisdn, [phone], 'prompted the stored number');
    });
  });

  test("(d) /yebeck with NO body falls back to the intent's stored phone/network → 201, lookup ran on the stored number", async () => {
    const calls: YebeckCalls = { initiate: 0, lookup: 0, lookupInputs: [], initiatedMsisdn: [] };
    const { secret } = await newLiveMerchant();
    const server = startServer(calls);
    await withServer(server, async (base) => {
      const phone = nextPhone();
      const { id, cs } = await createIntent(base, secret, phone);
      const lookupsBefore = calls.lookup;
      const res = await postNoBody(base, id, cs, 'yebeck');
      assert.equal(res.status, 201, JSON.stringify(await res.clone().json().catch(() => null)));
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.phone, phone, 'verified the stored number');
      assert.equal(body.network, 'MTN');
      assert.equal(body.account_name, 'Direct Holder');
      assert.equal((body.next_action as Record<string, unknown>).type, 'yebeck_ready');
      assert.equal(calls.lookup, lookupsBefore + 1, 'exactly one lookup for the verify');
      assert.deepEqual(calls.lookupInputs.slice(-1), [{ network: 'mtn', accountNumber: phone }]);
      assert.equal(calls.initiate, 0, 'verify sends no prompt');
      // The charge never moved: nothing is charged at verify.
      const read = await getCheckout(base, id, cs);
      assert.equal(read.status, 'created');
    });
  });

  test('(e) /yebeck with a {} body falls back the same way', async () => {
    const calls: YebeckCalls = { initiate: 0, lookup: 0, lookupInputs: [], initiatedMsisdn: [] };
    const { secret } = await newLiveMerchant();
    const server = startServer(calls);
    await withServer(server, async (base) => {
      const phone = nextPhone();
      const { id, cs } = await createIntent(base, secret, phone);
      const lookupsBefore = calls.lookup;
      const res = await postJson(base, id, cs, 'yebeck', {});
      assert.equal(res.status, 201);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.phone, phone);
      assert.equal(body.network, 'MTN');
      assert.equal(calls.lookup, lookupsBefore + 1);
    });
  });

  test('(f) /yebeck with NO body and NO stored contact → 400 phone_required, no lookup', async () => {
    const calls: YebeckCalls = { initiate: 0, lookup: 0, lookupInputs: [], initiatedMsisdn: [] };
    const { secret } = await newLiveMerchant();
    const server = startServer(calls);
    await withServer(server, async (base) => {
      const phone = nextPhone();
      const { id, cs } = await createIntent(base, secret, phone);
      // Strip the stored phone the way an intent created without
      // a customer phone would carry none. (The network stays: the
      // payment_intents CHECK momo_needs_network forbids nulling
      // it on a mobile_money intent.)
      await sql`UPDATE payment_intents SET customer_msisdn = NULL WHERE public_id = ${id}`;
      const lookupsBefore = calls.lookup;
      const res = await postNoBody(base, id, cs, 'yebeck');
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'phone_required');
      assert.equal(calls.lookup, lookupsBefore, 'no lookup without a number');
    });
  });

  test('(g) GET /v1/checkout/:id returns the real merchant name: trading name when set, legal name otherwise', async () => {
    const calls: YebeckCalls = { initiate: 0, lookup: 0, lookupInputs: [], initiatedMsisdn: [] };
    const trading = await newLiveMerchant({ tradingName: 'Direct Trading Co' });
    const legalOnly = await newLiveMerchant();
    const server = startServer(calls);
    await withServer(server, async (base) => {
      const phoneA = nextPhone();
      const a = await createIntent(base, trading.secret, phoneA);
      const readA = await getCheckout(base, a.id, a.cs);
      assert.equal(readA.merchant_name, 'Direct Trading Co');
      assert.equal(readA.network, 'MTN');
      assert.match(readA.customer_hint as string, /^0\d{2}\*+\d{3}$/);

      const phoneB = nextPhone();
      const b = await createIntent(base, legalOnly.secret, phoneB);
      const readB = await getCheckout(base, b.id, b.cs);
      assert.equal(readB.merchant_name, 'Direct Default Merchant Ltd');
      assert.equal(readB.network, 'MTN');
      assert.match(readB.customer_hint as string, /^0\d{2}\*+\d{3}$/);
    });
  });

  test("(h) approval copies the application's trading_name onto the merchant row", async () => {
    const { merchantId: setupMerchantId } = await newLiveMerchant();
    const userId = randomUUID();
    const appPublicId = uniq('app_direct');
    await sql`INSERT INTO merchant_users (id, merchant_id, email, password_hash, role, full_name, email_verified_at)
      VALUES (${userId}::uuid, ${setupMerchantId}::uuid, ${uniq('owner') + '@example.test'}, 'x', 'owner'::merchant_role, 'Test Owner', now())`;
    const [app] = (await sql`INSERT INTO merchant_applications (public_id, user_id, legal_name, trading_name, status)
      VALUES (${appPublicId}, ${userId}::uuid, 'Approval Legal Ltd', 'Approval Trading', 'submitted'::application_status)
      RETURNING id`) as unknown as Array<{ id: string }>;
    for (const doc of ['merchant_terms', 'privacy_notice', 'acceptable_use']) {
      await sql`INSERT INTO terms_acceptances (user_id, application_id, document, version)
        VALUES (${userId}::uuid, ${app.id}::uuid, ${doc}, '2026-08-01')`;
    }
    // approveApplication records kyb_reviewed_by on the merchant
    // row, which FK-references admin_users — the approver must be a
    // real admin row, not a bare UUID.
    const adminId = randomUUID();
    await sql`INSERT INTO admin_users (id, email, name, password_hash, role)
      VALUES (${adminId}::uuid, ${uniq('admin') + '@example.test'}, 'Test Admin', 'x', 'owner'::admin_role)`;
    const result = await adminRepo.approveApplication(appPublicId, adminId, {
      dailyCapMinor: 1000000n,
      perTxnMaxMinor: 500000n,
      reserveBps: 0,
      settlementDays: 1,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.merchantPublicId);
    const rows = (await sql`SELECT legal_name, trading_name FROM merchants WHERE public_id = ${result.merchantPublicId}`) as Array<{
      legal_name: string | null;
      trading_name: string | null;
    }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].legal_name, 'Approval Legal Ltd');
    assert.equal(rows[0].trading_name, 'Approval Trading');
  });
}
