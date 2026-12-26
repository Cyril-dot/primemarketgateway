/**
 * Merchant API tests.
 *
 * A real HTTP server on an ephemeral port; repos and provider are fakes so no
 * database is needed. Auth and idempotency get the most attention because they
 * are where a bug means either "another merchant's data" or "charged twice".
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { createApiServer, type AuthDeps } from '@primemarketpay/api';
import { mintApiKey } from '@primemarketpay/identity';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import type { IdentityRepo, PaymentsRepo } from '@primemarketpay/db';

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';

function provider() {
  return new MockProviderV1({
    providerKey: 'mock',
    adapterVersion: 'v1',
    mode: 'test',
    enabled: true,
    priority: 1,
    weight: 1,
    baseUrl: 'https://mock.local',
    credentials: { callbackToken: 'tok' },
  });
}

function fakes(opts: { merchantStatus?: string; revoked?: boolean } = {}) {
  const secret = mintApiKey('test', 'secret');
  const publishable = mintApiKey('test', 'publishable');
  const live = mintApiKey('live', 'secret');

  const keys = new Map(
    [secret, publishable, live].map((k) => [
      k.lookupPrefix,
      {
        key: {
          id: `key_${k.lookupPrefix}`,
          merchantId: MERCHANT_ID,
          mode: k.mode,
          keyType: k.keyType,
          keyHash: k.keyHash,
          revokedAt: opts.revoked ? new Date(Date.now() - 1000) : null,
        },
        merchant: { id: MERCHANT_ID, publicId: 'mch_test', status: opts.merchantStatus ?? 'active' },
      },
    ]),
  );

  const idem = new Map<string, { hash: string; status?: number; body?: unknown; done: boolean }>();
  const created: unknown[] = [];

  const identity = {
    async findApiKeyByPrefix(prefix: string) {
      return keys.get(prefix) ?? null;
    },
    touchApiKey() {},
    async claimIdempotencyKey(_m: string, key: string, _mode: string, hash: string) {
      const existing = idem.get(key);
      if (!existing) {
        idem.set(key, { hash, done: false });
        return { outcome: 'proceed' as const };
      }
      if (existing.hash !== hash) return { outcome: 'conflict' as const, reason: 'different body' };
      if (existing.done) return { outcome: 'replay' as const, status: existing.status!, body: existing.body };
      return { outcome: 'in_flight' as const };
    },
    async completeIdempotencyKey(_m: string, key: string, _mode: string, status: number, body: unknown) {
      const e = idem.get(key)!;
      idem.set(key, { ...e, status, body, done: true });
    },
    async releaseIdempotencyKey(_m: string, key: string) {
      idem.delete(key);
    },
  } as unknown as IdentityRepo;

  const payments = {
    async createIntentWithCharge(input: unknown) {
      created.push(input);
      const n = created.length;
      return { intentId: `iu${n}`, chargeId: `cu${n}`, intentPublicId: `pi_test${n}`, chargePublicId: `chg_test${n}` };
    },
    async updateChargeStatus() {
      return { changed: true, previous: 'created' };
    },
    // The real PaymentsRepo has both of these; the fake missing them
    // made every creation 500 in this harness (the handler calls
    // updateIntentNextAction fire-and-forget, but a missing method
    // throws synchronously). Long-standing harness gap, fixed
    // 2026-10-14 — it was the root of the 3 red api tests.
    async updateAttemptProviderRef() {},
    async updateIntentNextAction() {},
    async findChargeByPublicId(publicId: string) {
      if (publicId !== 'chg_test1') return null;
      return {
        id: 'cu1', publicId: 'chg_test1', intentId: 'iu1', intentPublicId: 'pi_test1',
        reference: 'order-1', merchantId: MERCHANT_ID,
        mode: 'test' as const, amountMinor: 5000n, currency: 'GHS',
        status: 'requires_action' as const, settledProviderKey: null,
      };
    },
  } as unknown as PaymentsRepo;

  return { identity, payments, secret, publishable, live, created };
}

type AccountHolderCheck = (input: { network: 'MTN' | 'TELECEL' | 'AIRTELTIGO'; phone: string }) => Promise<
  | { ok: true; name: string }
  | { ok: false; reason: 'no_account' | 'unavailable'; error?: string }
>;

async function withApi(
  opts: Parameters<typeof fakes>[0],
  fn: (base: string, f: ReturnType<typeof fakes>) => Promise<void>,
  extra: { accountHolderCheck?: AccountHolderCheck; authDeps?: AuthDeps; mode?: 'test' | 'live'; sql?: unknown } = {},
): Promise<void> {
  const f = fakes(opts);
  const server = createApiServer({
    port: 0,
    mode: extra.mode,
    identity: f.identity,
    payments: f.payments,
    providers: new Map([['paystack', provider()]]),
    defaultProviderKey: 'paystack',
    callbackBaseUrl: 'https://hooks.test',
    accountHolderCheck: extra.accountHolderCheck,
    authDeps: extra.authDeps,
    sql: extra.sql,
    log: () => {},
  });

  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, f);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const VALID_BODY = {
  amount: 5000,
  currency: 'GHS',
  reference: 'order-1',
  method: 'mobile_money',
  network: 'MTN',
  customer: { phone: '0244123456' },
};

function post(base: string, key: string, body: unknown, idem = 'idem-1') {
  return fetch(`${base}/v1/payment_intents`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'idempotency-key': idem },
    body: JSON.stringify(body),
  });
}

/**
 * A sql tag that records every query text and answers no rows.
 * The phone guard's table probe then reads "table absent", so the
 * blockade and in-flight guards fail open — and any strike would
 * still show up as an INSERT into phone_initiation_guards.
 */
function recordingSql(queries: string[]) {
  const tag = (strings: TemplateStringsArray, ..._values: unknown[]) => {
    queries.push(strings.join(' '));
    return Promise.resolve([] as unknown[]);
  };
  (tag as unknown as { transaction: unknown }).transaction = async () => [];
  return tag;
}

/* ------------------------------------------------------------------ *
 * Build identity — GET /version (2026-11-27)
 * ------------------------------------------------------------------ */

test('GET /version reports the boot mode', async () => {
  // No mode configured → 'test', the same default resolveMode()
  // applies when PRIMEMARKETPAY_MODE is unset on the host.
  await withApi({}, async (base) => {
    const res = await fetch(`${base}/version`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string; commit: string; mode: string };
    assert.equal(body.status, 'ok');
    assert.equal(typeof body.commit, 'string');
    assert.equal(body.mode, 'test');
  });
  // A live-booted server says so — this is how the live mode is
  // checked without Railway logs.
  await withApi({}, async (base) => {
    const res = await fetch(`${base}/version`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { mode: string };
    assert.equal(body.mode, 'live');
  }, { mode: 'live' });
});

/* ------------------------------------------------------------------ *
 * Auth
 * ------------------------------------------------------------------ */

test('a valid secret key creates a payment intent', async () => {
  await withApi({}, async (base, f) => {
    const res = await post(base, f.secret.plaintext, VALID_BODY);
    assert.equal(res.status, 201);
    const body = (await res.json()) as { id: string; status: string; next_action: unknown; checkout_url: string };
    assert.match(body.id, /^pi_/);
    assert.equal(body.status, 'created');
    assert.equal(body.next_action, null);
    assert.match(body.checkout_url, /\/checkout\//);
  });
});

test('creation grosses up by the 3% customer fee and pins it (owner order 2026-11-27)', async () => {
  await withApi({}, async (base, f) => {
    const res = await post(base, f.secret.plaintext, { ...VALID_BODY, amount: 10000 }, 'fee-1');
    assert.equal(res.status, 201);
    const body = (await res.json()) as { amount: number; merchant_amount: number; fee_charged_to_customer: number };
    // The customer is charged ₵103.00 for a ₵100 request; the split is explicit.
    assert.equal(body.amount, 10300);
    assert.equal(body.merchant_amount, 10000);
    assert.equal(body.fee_charged_to_customer, 300);
    // Stored grossed, fee pinned.
    const stored = f.created[0] as { amountMinor: bigint; pinnedPrimeMarketPayFeeMinor?: bigint };
    assert.equal(stored.amountMinor, 10300n);
    assert.equal(stored.pinnedPrimeMarketPayFeeMinor, 300n);
  });
});

/* ------------------------------------------------------------------ *
 * Pre-prompt account check — ADVISORY-ONLY (owner order 2026-11-27,
 * PERMANENT, superseding the 2026-10-17 refusal): a wired checker
 * looks the number up and the outcome is logged, but the intent is
 * ALWAYS created — with a name, with no name, on a genuine 422, or
 * with the lookup down. The prompt itself is the final check.
 * ------------------------------------------------------------------ */

test('a no-account answer is advisory only — the intent is created, no strike', async () => {
  const seen: Array<{ network: string; phone: string }> = [];
  const queries: string[] = [];
  await withApi({}, async (base, f) => {
    const res = await post(base, f.secret.plaintext, VALID_BODY, 'chk-no-account');
    assert.equal(res.status, 201);
    const body = (await res.json()) as { id: string; status: string };
    assert.match(body.id, /^pi_/);
    // The charge IS created — the check never refuses any more.
    assert.equal(f.created.length, 1);
    // The checker still ran and saw the network and the canonical
    // 233… number.
    assert.deepEqual(seen, [{ network: 'MTN', phone: '233244123456' }]);
    // No phone-guard strike: nothing was ever inserted into the
    // guard table (the probe SELECT mentions the table name; only
    // an INSERT is a strike).
    assert.ok(
      !queries.some((q) => q.includes('INSERT INTO phone_initiation_guards')),
      queries.join('\n'),
    );
  }, {
    accountHolderCheck: async (input) => {
      seen.push(input);
      return { ok: false, reason: 'no_account' };
    },
    sql: recordingSql(queries),
  });
});

test('an unavailable checker fails open and the intent is created', async () => {
  await withApi({}, async (base, f) => {
    const res = await post(base, f.secret.plaintext, VALID_BODY, 'chk-unavailable');
    assert.equal(res.status, 201);
    assert.equal(f.created.length, 1);
  }, {
    accountHolderCheck: async () => ({ ok: false, reason: 'unavailable', error: 'portal down' }),
  });
});

test('a verified account proceeds to the provider as before', async () => {
  await withApi({}, async (base, f) => {
    const res = await post(base, f.secret.plaintext, VALID_BODY, 'chk-ok');
    assert.equal(res.status, 201);
    assert.equal(f.created.length, 1);
  }, {
    accountHolderCheck: async () => ({ ok: true, name: 'TEST HOLDER' }),
  });
});

test('no key is rejected', async () => {
  await withApi({}, async (base) => {
    const res = await fetch(`${base}/v1/account`);
    assert.equal(res.status, 401);
  });
});

/* ------------------------------------------------------------------ *
 * Logout: a browser form POST asks for a page (Accept: text/html),
 * so it answers 303 to the login page; an API client asking for JSON
 * keeps 200 {ok:true}. The session cookie is cleared either way.
 * Logout touches only deps.sessions.revoke (and only when a cookie
 * token is present), so the fake needs nothing else.
 * ------------------------------------------------------------------ */

const LOGOUT_AUTH_DEPS = {
  sessions: { revoke: async () => {} },
  log: () => {},
} as unknown as AuthDeps;

test('merchant logout redirects a browser form POST to /login, JSON for API clients', async () => {
  await withApi({}, async (base) => {
    const html = await fetch(`${base}/v1/auth/logout`, {
      method: 'POST',
      headers: { accept: 'text/html,application/xhtml+xml' },
      redirect: 'manual',
    });
    assert.equal(html.status, 303);
    assert.ok((html.headers.get('location') ?? '').endsWith('/login'));
    assert.match(html.headers.get('set-cookie') ?? '', /^primemarketpay_session=;/);

    const json = await fetch(`${base}/v1/auth/logout`, {
      method: 'POST',
      headers: { accept: 'application/json' },
    });
    assert.equal(json.status, 200);
    assert.deepEqual(await json.json(), { ok: true });
    assert.match(json.headers.get('set-cookie') ?? '', /^primemarketpay_session=;/);
  }, { authDeps: LOGOUT_AUTH_DEPS });
});

test('admin logout redirects a browser form POST to /admin/login, JSON for API clients', async () => {
  await withApi({}, async (base) => {
    const html = await fetch(`${base}/v1/admin/auth/logout`, {
      method: 'POST',
      headers: { accept: 'text/html,application/xhtml+xml' },
      redirect: 'manual',
    });
    assert.equal(html.status, 303);
    assert.ok((html.headers.get('location') ?? '').endsWith('/admin/login'));
    assert.match(html.headers.get('set-cookie') ?? '', /^primemarketpay_admin=;/);

    const json = await fetch(`${base}/v1/admin/auth/logout`, {
      method: 'POST',
      headers: { accept: 'application/json' },
    });
    assert.equal(json.status, 200);
    assert.deepEqual(await json.json(), { ok: true });
    assert.match(json.headers.get('set-cookie') ?? '', /^primemarketpay_admin=;/);
  }, { authDeps: LOGOUT_AUTH_DEPS });
});

/* ------------------------------------------------------------------ *
 * CORS for cross-origin browser calls (2026-11-23)
 *
 * The web UI calls the API straight at its host, so the session
 * routes must reflect a listed frontend origin with credentials
 * allowed; anything else keeps the public `*`. The headers are
 * set before routing, so they ride on error responses too.
 * ------------------------------------------------------------------ */

test('session routes reflect a listed frontend origin with credentials; unlisted origins get no ACAO', async () => {
  await withApi({}, async (base) => {
    const listed = await fetch(`${base}/v1/auth/logout`, {
      method: 'POST',
      headers: { accept: 'application/json', origin: 'https://primemarketgateway-murex.vercel.app' },
    });
    assert.equal(listed.headers.get('access-control-allow-origin'), 'https://primemarketgateway-murex.vercel.app');
    assert.equal(listed.headers.get('access-control-allow-credentials'), 'true');
    assert.match(listed.headers.get('vary') ?? '', /Origin/);

    const other = await fetch(`${base}/v1/auth/logout`, {
      method: 'POST',
      headers: { accept: 'application/json', origin: 'https://evil.example' },
    });
    assert.equal(other.headers.get('access-control-allow-origin'), null, 'no ACAO for unlisted origin on session route (audit 2026-12-25)');
    assert.equal(other.headers.get('access-control-allow-credentials'), null);

    // A public route keeps `*` even from a listed origin.
    const pub = await fetch(`${base}/health`, {
      headers: { origin: 'https://primemarketgateway-murex.vercel.app' },
    });
    assert.equal(pub.headers.get('access-control-allow-origin'), '*');
    assert.equal(pub.headers.get('access-control-allow-credentials'), null);
  }, { authDeps: LOGOUT_AUTH_DEPS });
});

test('preflight on a session route reflects a listed origin with credentials', async () => {
  await withApi({}, async (base) => {
    const listed = await fetch(`${base}/v1/auth/login`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://primemarketgateway-murex.vercel.app',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    assert.equal(listed.status, 204);
    assert.equal(listed.headers.get('access-control-allow-origin'), 'https://primemarketgateway-murex.vercel.app');
    assert.equal(listed.headers.get('access-control-allow-credentials'), 'true');

    const pub = await fetch(`${base}/v1/checkout/pi_x`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://primemarketgateway-murex.vercel.app',
        'access-control-request-method': 'GET',
      },
    });
    assert.equal(pub.status, 204);
    assert.equal(pub.headers.get('access-control-allow-origin'), '*');
    assert.equal(pub.headers.get('access-control-allow-credentials'), null);
  }, { authDeps: LOGOUT_AUTH_DEPS });
});

test('a publishable key cannot create a payment', async () => {
  await withApi({}, async (base, f) => {
    const res = await post(base, f.publishable.plaintext, VALID_BODY);
    assert.equal(res.status, 401);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'wrong_key_type');
  });
});

test('a publishable key can read', async () => {
  await withApi({}, async (base, f) => {
    const res = await fetch(`${base}/v1/account`, { headers: { authorization: `Bearer ${f.publishable.plaintext}` } });
    assert.equal(res.status, 200);
  });
});

test('a revoked key is rejected', async () => {
  await withApi({ revoked: true }, async (base, f) => {
    const res = await post(base, f.secret.plaintext, VALID_BODY);
    assert.equal(res.status, 401);
  });
});

test('a suspended merchant gets 403, not 401', async () => {
  await withApi({ merchantStatus: 'suspended' }, async (base, f) => {
    const res = await post(base, f.secret.plaintext, VALID_BODY);
    assert.equal(res.status, 403);
  });
});

test('a live key on a merchant that is not active is refused', async () => {
  await withApi({ merchantStatus: 'pending_kyb' }, async (base, f) => {
    const res = await post(base, f.live.plaintext, VALID_BODY);
    assert.equal(res.status, 401);
    const body = (await res.json()) as { error: { message: string } };
    assert.match(body.error.message, /business verification is still in review/);
  });
});

/* ------------------------------------------------------------------ *
 * Validation
 * ------------------------------------------------------------------ */

test('a decimal amount is rejected with a message that explains pesewas', async () => {
  await withApi({}, async (base, f) => {
    const res = await post(base, f.secret.plaintext, { ...VALID_BODY, amount: 50.0 });
    // 50.0 is an integer in JS, so use a real decimal.
    const res2 = await post(base, f.secret.plaintext, { ...VALID_BODY, amount: 50.5 }, 'idem-2');
    assert.equal(res2.status, 400);
    const body = (await res2.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'invalid_amount');
    assert.match(body.error.message, /5000, not 50\.00/);
    void res;
  });
});

test('zero and negative amounts are rejected', async () => {
  await withApi({}, async (base, f) => {
    for (const [i, amount] of [0, -100].entries()) {
      const res = await post(base, f.secret.plaintext, { ...VALID_BODY, amount }, `idem-neg-${i}`);
      assert.equal(res.status, 400);
    }
  });
});

test('a deposit above the 5,000 platform maximum is rejected; exactly 5,000 is accepted', async () => {
  await withApi({}, async (base, f) => {
    // GH₵5,000.01 — one pesewa over the ceiling (owner decision, 2026-10-15).
    const over = await post(base, f.secret.plaintext, { ...VALID_BODY, amount: 500_001 }, 'idem-over-max');
    assert.equal(over.status, 400);
    const body = (await over.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'amount_above_maximum');
    assert.match(body.error.message, /5,000\.00/);
    assert.equal(f.created.length, 0, 'a refused deposit creates nothing');

    // Exactly GH₵5,000.00 passes validation and creates (stored
    // grossed at 515,000 with the customer fee, like every charge).
    const atMax = await post(base, f.secret.plaintext, { ...VALID_BODY, amount: 500_000 }, 'idem-at-max');
    assert.equal(atMax.status, 201);
    assert.equal(f.created.length, 1);
  });
});

test('mobile_money without a network or phone is rejected', async () => {
  await withApi({}, async (base, f) => {
    const noNetwork = await post(base, f.secret.plaintext, { ...VALID_BODY, network: undefined }, 'i1');
    assert.equal(noNetwork.status, 400);

    const noPhone = await post(base, f.secret.plaintext, { ...VALID_BODY, customer: {} }, 'i2');
    assert.equal(noPhone.status, 400);
  });
});

test('a non-GHS currency is rejected', async () => {
  await withApi({}, async (base, f) => {
    const res = await post(base, f.secret.plaintext, { ...VALID_BODY, currency: 'USD' });
    assert.equal(res.status, 400);
  });
});

/* ------------------------------------------------------------------ *
 * Idempotency
 * ------------------------------------------------------------------ */

test('a missing Idempotency-Key is refused', async () => {
  await withApi({}, async (base, f) => {
    const res = await fetch(`${base}/v1/payment_intents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.secret.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify(VALID_BODY),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'idempotency_key_required');
  });
});

test('the same key with the same body replays, and charges once', async () => {
  await withApi({}, async (base, f) => {
    const first = await post(base, f.secret.plaintext, VALID_BODY, 'k1');
    const second = await post(base, f.secret.plaintext, VALID_BODY, 'k1');

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(second.headers.get('idempotent-replay'), 'true');
    assert.deepEqual(await first.json(), await second.json());
    // The point: one charge, not two.
    assert.equal(f.created.length, 1);
  });
});

test('the same key with a different body is a 409', async () => {
  await withApi({}, async (base, f) => {
    await post(base, f.secret.plaintext, VALID_BODY, 'k2');
    const res = await post(base, f.secret.plaintext, { ...VALID_BODY, amount: 9999 }, 'k2');

    // Guessing which body they meant could charge a customer an amount they
    // never intended. Refusing is the only safe answer.
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'idempotency_key_reuse');
    assert.equal(f.created.length, 1);
  });
});

/* ------------------------------------------------------------------ *
 * Reads and leakage
 * ------------------------------------------------------------------ */

test('a payment intent can be read back', async () => {
  await withApi({}, async (base, f) => {
    const res = await fetch(`${base}/v1/payment_intents/pi_test1`, {
      headers: { authorization: `Bearer ${f.secret.plaintext}` },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { amount: number; status: string };
    assert.equal(body.amount, 5000);
  });
});

test('an unknown intent is 404', async () => {
  await withApi({}, async (base, f) => {
    const res = await fetch(`${base}/v1/payment_intents/pi_nope`, {
      headers: { authorization: `Bearer ${f.secret.plaintext}` },
    });
    assert.equal(res.status, 404);
  });
});

test('the response never names the gateway', async () => {
  await withApi({}, async (base, f) => {
    const res = await post(base, f.secret.plaintext, VALID_BODY);
    const text = JSON.stringify(await res.json());
    // A merchant who learns their payment went via a particular gateway will
    // build on that, and then you cannot change gateways.
    for (const leak of ['mock', 'paystack']) {
      assert.equal(text.toLowerCase().includes(leak), false, `response leaked "${leak}"`);
    }
  });
});

test('health needs no authentication', async () => {
  await withApi({}, async (base) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
  });
});

test('unknown endpoints are 404', async () => {
  await withApi({}, async (base, f) => {
    const res = await fetch(`${base}/v1/nope`, { headers: { authorization: `Bearer ${f.secret.plaintext}` } });
    assert.equal(res.status, 404);
  });
});

/* ------------------------------------------------------------------ *
 * A session is valid before a merchant exists
 * ------------------------------------------------------------------ */

test('the dashboard API must not require a merchant to authenticate', async () => {
  // Regression, and the second of its kind.
  //
  // Whether a merchant exists is AUTHORISATION, not authentication. The
  // guard here once required one, so a freshly registered user got 401
  // from every dashboard call and was bounced back to the login page
  // they had just successfully used. Indistinguishable from a bad
  // password, and impossible to diagnose from the outside.
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../packages/api/src/me.ts', import.meta.url), 'utf8');

  const guard = source.slice(
    source.indexOf('if (!subject'),
    source.indexOf('not_authenticated'),
  );

  assert.doesNotMatch(
    guard,
    /!subject\.merchantId/,
    'a missing merchant must not make a valid session unauthenticated',
  );
  // The authorisation check must still exist, just separately.
  assert.match(source, /no_merchant/, 'routes needing a merchant must still refuse without one');
});
