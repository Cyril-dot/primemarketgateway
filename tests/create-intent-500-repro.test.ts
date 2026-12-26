/**
 * Create-intent 500 regression (Paystack-only).
 *
 * Root cause this file found: createIntentWithCharge listed the
 * `metadata` column in its INSERT, passing an explicit NULL when
 * the caller sent no metadata — but the column is NOT NULL
 * DEFAULT '{}', and an explicit NULL overrides the default. Every
 * API-key create without metadata 500d. Fix: pass '{}' when
 * metadata is absent (packages/db/src/payments-repo.ts).
 *
 * Cases (real api server over HTTP against real local Postgres,
 * Paystack stubbed at the provider boundary only):
 *   (a) Create WITHOUT metadata → 201, deferred shape: status
 *       'created', amount = requested + 3% customer fee at the
 *       default rate, no next_action, checkout_url on the live
 *       web origin, and the provider is NOT called at creation
 *       (initiation defers to checkout /momo).
 *   (b) A forced throw outside the create try block → 500 WITH a
 *       request_id that matches the 'unhandled api error' log line.
 *
 * Prerequisite (local only): Postgres with a `primemarketpay_test`
 * database, migrations applied. Without it the file SKIPS.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { Pool } from 'pg';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { createApiServer } from '@primemarketpay/api';
import { IdentityRepo, PaymentsRepo } from '@primemarketpay/db';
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
  test('create-intent 500 repro — SKIPPED (no local test DB)', (t) => {
    t.skip(
      `No Postgres at ${DB.host} / ${DB.database}. ` +
        `Start one and apply packages/db/migrations/*.sql to run the real state trace.`,
    );
  });
}

const sql = makeSql(pool);
const identity = new IdentityRepo(sql);
const payments = new PaymentsRepo(sql);

let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${++seq}`;

/**
 * A fresh 233… number per intent-creating case. The in-flight guard
 * (10-minute window) keys off the phone's last 9 digits GLOBALLY,
 * so a hardcoded number collides with the same test's previous run
 * (or a parallel suite run) and the create is refused 429
 * payment_in_progress. Only case (a) keeps the owner's exact number:
 * it 402s before any intent is created, so it can never collide.
 */
const usedPhones = new Set<string>();
function nextPhone(): string {
  // A fully random 233… number, so its blockade PREFIX (first 8
  // canonical digits) differs per run: it can never be caught by a
  // block imposed on the owner's 024877 prefix (see case (a)).
  for (;;) {
    const phone = `233${String(100000000 + Math.floor(Math.random() * 900000000))}`;
    if (!usedPhones.has(phone)) {
      usedPhones.add(phone);
      return phone;
    }
  }
}

async function newLiveMerchant() {
  const merchantId = await identity.createMerchant({
    publicId: uniq('mch_500'),
    legalName: 'Five Hundred Repro Merchant',
  });
  const key = mintApiKey('live', 'secret');
  await identity.insertApiKey({
    merchantId,
    mode: 'live',
    keyType: 'secret',
    lookupPrefix: key.lookupPrefix,
    keyHash: key.keyHash,
    lastFour: key.lastFour,
    label: 'repro',
  });
  return { merchantId, secret: key.plaintext };
}

const initiateCalls = { count: 0 };

function startServer(opts?: {
  identityOverride?: unknown;
  log?: (level: string, msg: string, fields?: Record<string, unknown>) => void;
}) {
  const paystack = {
    key: 'paystack',
    version: 'v1',
    initiateCollection: async () => {
      initiateCalls.count += 1;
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
    identity: (opts?.identityOverride ?? identity) as never,
    payments,
    providers: new Map([['paystack', paystack as never]]),
    defaultProviderKey: 'paystack',
    callbackBaseUrl: 'https://primemarketgateway.onrender.com',
    sql,
    log: ((level: string, msg: string, fields?: Record<string, unknown>) =>
      (opts?.log ?? (() => {}))(level, msg, fields)) as never,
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

/** A plain create body — no metadata field. */
function createBody(phone: string, reference: string) {
  return {
    amount: 100,
    currency: 'GHS',
    reference,
    description: 'test payment',
    method: 'mobile_money',
    network: 'MTN',
    customer: { phone },
  };
}

async function postCreate(base: string, secret: string, body: unknown, idem: string) {
  const res = await fetch(`${base}/v1/payment_intents`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'idempotency-key': idem,
    },
    body: JSON.stringify(body),
  });
  return { res, body: (await res.json()) as Record<string, unknown> };
}

if (DB_AVAILABLE) {
  test('create without metadata → 201 deferred, provider not called, never 500', async () => {
    const { secret } = await newLiveMerchant();
    const server = startServer();
    initiateCalls.count = 0;
    await withServer(server, async (base) => {
      const { res, body } = await postCreate(
        base,
        secret,
        createBody(nextPhone(), uniq('test-nometa')),
        uniq('idem'),
      );
      assert.equal(res.status, 201, JSON.stringify(body));
      assert.equal(body.status, 'created', 'initiation defers to checkout');
      assert.equal(body.amount, 103, 'GH₵1.00 requested + 3% customer fee at the default rate = 103 grossed');
      assert.equal(body.merchant_amount, 100);
      assert.equal(body.fee_charged_to_customer, 3);
      assert.equal(body.next_action, null);
      assert.equal(typeof body.client_secret, 'string');
      assert.match(body.checkout_url as string, /primemarketgateway-murex\.vercel\.app\/checkout\/pi_/);
      assert.equal(initiateCalls.count, 0, 'no prompt at creation — checkout /momo sends it after consent');
    });
  });

  test('generic 500 carries a request_id that matches the logged line', async () => {
    // Force the one throw site that sits OUTSIDE executeCreateIntent's
    // try block (claimIdempotencyKey): the top-level catch must answer
    // with a request_id, and the 'unhandled api error' log line must
    // carry the SAME id. No internals leak into the response.
    const { secret } = await newLiveMerchant();
    const logged: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
    const throwingIdentity = Object.assign(
      Object.create(Object.getPrototypeOf(identity)),
      identity,
      {
        claimIdempotencyKey: async () => {
          throw new Error('boom-test: idempotency store down');
        },
      },
    );
    const server = startServer({
      identityOverride: throwingIdentity,
      log: (level, msg, fields) => {
        logged.push({ level, msg, fields });
      },
    });
    await withServer(server, async (base) => {
      const { res, body } = await postCreate(
        base,
        secret,
        createBody(nextPhone(), uniq('test-reqid')),
        uniq('idem'),
      );
      assert.equal(res.status, 500, JSON.stringify(body));
      const err = body.error as Record<string, unknown>;
      assert.equal(err.code, 'internal_error');
      assert.match(err.request_id as string, /^req_[0-9a-f]{16}$/);
      const line = logged.find((l) => l.msg === 'unhandled api error');
      assert.ok(line, 'expected an unhandled api error log line');
      assert.equal(line!.fields?.requestId, err.request_id);
      assert.match(String(line!.fields?.error), /boom-test/);
    });
  });
}
