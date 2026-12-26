/**
 * Direct MoMo push by default + empty-body tolerance (Paystack-only).
 *
 * Intent creation defers initiation: the charge is born 'created'
 * with no prompt. POST /v1/checkout/:id/momo-verify runs the
 * advisory Paystack account-name lookup and binds phone + network
 * + name server-side (momo_ready); after the customer confirms on
 * the consent screen, POST /v1/checkout/:id/momo sends the
 * Paystack prompt, reading the binding when its body is empty.
 *
 * Cases (real server over HTTP against real local Postgres;
 * Paystack stubbed at the provider boundary only):
 *   (a) /momo-verify with NO body falls back to the intent's
 *       stored phone/network and binds it (201, never
 *       400 invalid_json, no prompt yet); /momo with NO body then
 *       prompts the bound number exactly once.
 *   (b) /momo {phone, network} in 233-form sends exactly one prompt.
 *   (c) /momo-verify with a {} body falls back to the stored
 *       contact the same way.
 *   (f) /momo-verify (and /momo) with NO body and NO stored
 *       contact/binding still refuse with 400 phone_required —
 *       the tolerance never invents a number to prompt.
 *   (g) GET /v1/checkout/:id returns the REAL merchant name —
 *       trading name when set, legal name otherwise — plus the
 *       stored network and a masked customer hint.
 *   (h) Approving a merchant application copies the application's
 *       trading_name onto the merchant row.
 *
 * No real payment or prompt is ever sent from here — the Paystack
 * adapter is stubbed.
 *
 * Prerequisite (local only): Postgres with a `primemarketpay_test`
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

interface PaystackCalls {
  initiate: number;
  initiatedMsisdn: string[];
}

function startServer(calls: PaystackCalls) {
  const paystack = {
    key: 'paystack',
    version: 'v1',
    initiateCollection: async (req: { customer?: { msisdn?: string } }) => {
      calls.initiate += 1;
      if (req.customer?.msisdn) calls.initiatedMsisdn.push(req.customer.msisdn);
      return {
        ok: true as const,
        value: {
          providerRef: 'PS-TEST-001',
          status: 'processing' as const,
          nextAction: { type: 'await_prompt' as const },
        },
      };
    },
  };
  const server = createApiServer({
    port: 0,
    identity: identity as never,
    payments,
    providers: new Map([['paystack', paystack as never]]),
    defaultProviderKey: 'paystack',
    callbackBaseUrl: 'https://primemarketgateway.onrender.com',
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
function postNoBody(base: string, id: string, cs: string, step: 'momo' | 'momo-verify') {
  return fetch(`${base}/v1/checkout/${id}/${step}?cs=${encodeURIComponent(cs)}`, { method: 'POST' });
}

function postJson(base: string, id: string, cs: string, step: 'momo' | 'momo-verify', body: unknown) {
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
  test('(a) /momo-verify NO body binds the stored contact; /momo NO body prompts it once', async () => {
    const calls: PaystackCalls = { initiate: 0, initiatedMsisdn: [] };
    const { secret } = await newLiveMerchant();
    const server = startServer(calls);
    await withServer(server, async (base) => {
      const phone = nextPhone();
      const { id, cs } = await createIntent(base, secret, phone);
      const verify = await postNoBody(base, id, cs, 'momo-verify');
      assert.equal(verify.status, 201, JSON.stringify(await verify.clone().json().catch(() => null)));
      const verifyBody = (await verify.json()) as Record<string, unknown>;
      assert.equal((verifyBody.next_action as Record<string, unknown>).type, 'momo_ready');
      assert.equal(calls.initiate, 0, 'verify sends no prompt');
      const res = await postNoBody(base, id, cs, 'momo');
      assert.equal(res.status, 201, JSON.stringify(await res.clone().json().catch(() => null)));
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.status, 'processing');
      assert.equal((body.next_action as Record<string, unknown>).type, 'await_prompt');
      assert.equal(calls.initiate, 1, 'exactly one prompt sent');
      assert.deepEqual(calls.initiatedMsisdn, [phone], 'prompted the bound number');
    });
  });

  test('(b) /momo {phone, network} in 233-form → 201, exactly one prompt', async () => {
    const calls: PaystackCalls = { initiate: 0, initiatedMsisdn: [] };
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

  test('(c) /momo-verify with a {} body falls back to the stored contact the same way', async () => {
    const calls: PaystackCalls = { initiate: 0, initiatedMsisdn: [] };
    const { secret } = await newLiveMerchant();
    const server = startServer(calls);
    await withServer(server, async (base) => {
      const phone = nextPhone();
      const { id, cs } = await createIntent(base, secret, phone);
      const verify = await postJson(base, id, cs, 'momo-verify', {});
      assert.equal(verify.status, 201, JSON.stringify(await verify.clone().json().catch(() => null)));
      const res = await postJson(base, id, cs, 'momo', {});
      assert.equal(res.status, 201, JSON.stringify(await res.clone().json().catch(() => null)));
      assert.equal(calls.initiate, 1);
      assert.deepEqual(calls.initiatedMsisdn, [phone]);
    });
  });

  test('(f) NO body and NO stored contact/binding → 400 phone_required, no prompt', async () => {
    const calls: PaystackCalls = { initiate: 0, initiatedMsisdn: [] };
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
      const verify = await postNoBody(base, id, cs, 'momo-verify');
      assert.equal(verify.status, 400);
      assert.equal(((await verify.json()) as { error: { code: string } }).error.code, 'phone_required');
      const res = await postNoBody(base, id, cs, 'momo');
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'phone_required');
      assert.equal(calls.initiate, 0, 'no prompt without a number');
    });
  });

  test('(g) GET /v1/checkout/:id returns the real merchant name: trading name when set, legal name otherwise', async () => {
    const calls: PaystackCalls = { initiate: 0, initiatedMsisdn: [] };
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
