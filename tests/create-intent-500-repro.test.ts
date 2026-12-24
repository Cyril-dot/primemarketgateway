/**
 * Create-intent 500 repro (2026-11-27).
 *
 * The owner tested the PrimeMarket Pay tab on primemarketpay-api-test at 09:40 GMT:
 * POST /v1/payment_intents, amount 100 pesewas (GH₵1.00), network MTN,
 * phone 0248774213 → 233248774213, reference test-62e4b35f, description
 * "test payment", Bearer sk_live key, fresh Idempotency-Key — and got
 * HTTP 500 {"error":{"code":"internal_error",...}} on the live api
 * (commit 741bead). The pay-link create path returned 402s, not 500s,
 * at 08:46 on the previous build.
 *
 * This replays the EXACT request shape through the REAL api server
 * over HTTP against a REAL local Postgres (migrations 001–035), with
 * the Yebeck adapter stubbed at the provider boundary only — the same
 * harness as tests/yebeck-deferral-state-trace.test.ts. The
 * account-holder checker mirrors main.ts yebeckAccountCheck exactly:
 * a lookup throw becomes 'unavailable' (fail open), a null lookup
 * becomes 'no_account'.
 *
 * ROOT CAUSE (found by this file, 2026-11-27): 741bead started
 * listing the `metadata` column in createIntentWithCharge's INSERT,
 * passing an explicit NULL when the caller sent no metadata — but the
 * column is NOT NULL DEFAULT '{}' (migration 004), and an explicit
 * NULL overrides the default. Every API-key create without metadata
 * 500d with `null value in column "metadata" ... violates not-null
 * constraint`. Payment links never hit it (they always stamp a
 * metadata object), and the 08:46 pay-link 402s never reached the
 * INSERT at all (account check refuses first). Fix: pass '{}' when
 * metadata is absent (packages/db/src/payments-repo.ts). The Yebeck
 * lookup throw was already fail-open (main.ts yebeckAccountCheck
 * catches it) — case (b) pins that.
 *
 * Cases:
 *   (a) Yebeck lookup returns null (422) → ADVISORY-ONLY: the
 *       intent is created (201), no phone-guard strike. (Owner
 *       order 2026-11-27, PERMANENT: the lookup must never block a
 *       payment. Before this, case (a) 402d account_not_found —
 *       which is how the owner's own MTN number died on 7UP BET.)
 *   (a2) Yebeck lookup returns '' (2xx, no name) → 201, never 500.
 *   (b) Yebeck lookup THROWS (401/429/5xx — the 9094343 behaviour) →
 *       the create must NOT 500: the gate fails open and the intent
 *       is created (201).
 *   (c) Yebeck lookup returns a name → 201, Yebeck-deferred shape
 *       (status 'created', amount 102 = 100 + 2% fee, no next_action).
 *   (d) A forced throw outside the create try block → 500 WITH a
 *       request_id that matches the 'unhandled api error' log line.
 *
 * Prerequisite (local only): Postgres 16 with a `primemarketpay_test`
 * database, migrations applied — see the header of
 * yebeck-deferral-state-trace.test.ts. Without the database the file
 * SKIPS instead of failing.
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
const usedPhones = new Set<string>(['233248774213']);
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

type LookupBehaviour = 'null' | 'empty' | 'throws' | 'name';

/**
 * The yebeck provider stub: lookupAccountName behaves per case.
 * The checker below is main.ts yebeckAccountCheck verbatim in
 * behaviour — a throw becomes { ok: false, reason: 'unavailable' },
 * a null becomes 'no_account', an empty string becomes
 * 'unavailable' (answered, named nobody — never "no account").
 */
function startServer(lookup: LookupBehaviour, opts?: {
  identityOverride?: unknown;
  log?: (level: string, msg: string, fields?: Record<string, unknown>) => void;
}) {
  const yebeck = {
    key: 'yebeck',
    version: 'v1',
    lookupAccountName: async () => {
      if (lookup === 'throws') throw new Error('Yebeck lookup failed: 401 Unauthorized');
      if (lookup === 'null') return null;
      if (lookup === 'empty') return '';
      return 'Test Holder';
    },
  };
  const accountHolderCheckForGateway = (gatewayKey: string) => {
    if (gatewayKey !== 'yebeck') return undefined;
    return async (input: { network: string; phone: string }) => {
      const fn = (yebeck as unknown as {
        lookupAccountName?: (i: { type: string; network?: string; accountNumber: string }) => Promise<string | null>;
      }).lookupAccountName;
      if (typeof fn !== 'function') return { ok: false, reason: 'unavailable' as const };
      try {
        const name = await fn({
          type: 'momo',
          network: input.network === 'MTN' ? 'mtn' : input.network === 'TELECEL' ? 'telecel' : 'at',
          accountNumber: input.phone,
        });
        if (name === null) return { ok: false, reason: 'no_account' as const };
        return name.trim()
          ? { ok: true, name: name.trim() }
          : { ok: false, reason: 'unavailable' as const };
      } catch (err) {
        return { ok: false, reason: 'unavailable' as const, error: String(err) };
      }
    };
  };
  const server = createApiServer({
    port: 0,
    identity: (opts?.identityOverride ?? identity) as never,
    payments,
    providers: new Map([['yebeck', yebeck as never]]),
    defaultProviderKey: 'yebeck',
    callbackBaseUrl: 'https://hooks.test',
    resolveActiveGatewayKey: async () => 'yebeck',
    accountHolderCheckForGateway: accountHolderCheckForGateway as never,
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

/** The owner's exact Step 1 body — no metadata field, as the test page sends it. */
function ownerBody(phone: string, reference: string) {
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
  test('owner shape, lookup null (422) → advisory only → 201, no strike, never 500', async () => {
    const { secret } = await newLiveMerchant();
    const server = startServer('null');
    await withServer(server, async (base) => {
      const { res, body } = await postCreate(
        base,
        secret,
        ownerBody('233248774213', 'test-62e4b35f'),
        uniq('idem'),
      );
      assert.equal(res.status, 201, JSON.stringify(body));
      assert.equal(body.status, 'created');
      assert.equal(body.amount, 103);
      assert.equal(body.merchant_amount, 100);
      // The advisory check struck nothing: no guard row for the
      // 024877 prefix exists after the create.
      const rows = (await sql`SELECT phone FROM phone_initiation_guards WHERE phone = '23324877'`) as Array<{ phone: string }>;
      assert.equal(rows.length, 0);
    });
  });

  test('owner shape, lookup returns empty (2xx, no name) → 201, never 500', async () => {
    const { secret } = await newLiveMerchant();
    const server = startServer('empty');
    await withServer(server, async (base) => {
      const { res, body } = await postCreate(
        base,
        secret,
        ownerBody(nextPhone(), uniq('test-empty')),
        uniq('idem'),
      );
      assert.equal(res.status, 201, JSON.stringify(body));
      assert.equal(body.status, 'created');
      assert.equal(body.amount, 103);
      assert.equal(body.merchant_amount, 100);
    });
  });

  test('owner shape, lookup THROWS (401/429/5xx) → fail open → 201, never 500', async () => {
    const { secret } = await newLiveMerchant();
    const server = startServer('throws');
    await withServer(server, async (base) => {
      // Different phone from the 402 case: the in-flight guard keys
      // off the phone globally, and a fresh intent below would 429
      // on the same number inside its 10-minute window.
      const { res, body } = await postCreate(
        base,
        secret,
        ownerBody(nextPhone(), uniq('test-throw')),
        uniq('idem'),
      );
      assert.equal(res.status, 201, JSON.stringify(body));
      assert.equal(body.status, 'created');
      assert.equal(body.amount, 103, 'GH₵1.00 requested + 3% customer fee = 103 grossed');
      assert.equal(body.merchant_amount, 100);
      assert.equal(body.fee_charged_to_customer, 3);
      assert.equal(body.next_action, null);
      assert.equal(typeof body.client_secret, 'string');
      assert.match(body.checkout_url as string, /\/checkout\/pi_/);
    });
  });

  test('generic 500 carries a request_id that matches the logged line', async () => {
    // Force the one throw site that sits OUTSIDE executeCreateIntent's
    // try block (claimIdempotencyKey): the top-level catch must answer
    // with a request_id, and the 'unhandled api error' log line must
    // carry the SAME id, so the owner can match a 500 to its throw
    // in the Railway api logs. No internals leak into the response.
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
    const server = startServer('name', {
      identityOverride: throwingIdentity,
      log: (level, msg, fields) => {
        logged.push({ level, msg, fields });
      },
    });
    await withServer(server, async (base) => {
      const { res, body } = await postCreate(
        base,
        secret,
        ownerBody(nextPhone(), uniq('test-reqid')),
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

  test('owner shape, lookup returns a name → 201 deferred create', async () => {
    const { secret } = await newLiveMerchant();
    const server = startServer('name');
    await withServer(server, async (base) => {
      const { res, body } = await postCreate(
        base,
        secret,
        ownerBody(nextPhone(), uniq('test-name')),
        uniq('idem'),
      );
      assert.equal(res.status, 201, JSON.stringify(body));
      assert.equal(body.status, 'created');
      assert.equal(body.amount, 102);
      assert.equal(body.merchant_amount, 100);
      assert.equal(body.fee_charged_to_customer, 2);
    });
  });
}
