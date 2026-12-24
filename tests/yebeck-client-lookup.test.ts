/**
 * Yebeck account-name lookup — what "no account" really means
 * (2026-11-27).
 *
 * The lookup feeds the payer-side account check and the /yebeck
 * step. Both fail open on a missing name (owner order 2026-11-27,
 * PERMANENT: the lookup is advisory-only and must never block a
 * payment — a null answer is logged, never a 402, never a
 * phone-guard strike; the prompt itself is the final check). So
 * the distinction between "Yebeck says no account" and "the call
 * itself failed" must still live in the adapter, not be blurred
 * into one null:
 *
 *   - 422 → null (genuine not-found)
 *   - 401 / 429 / 5xx → THROW (bad key, gateway error — the caller
 *     reports 'unavailable' and fails open instead of 402ing and
 *     striking the number for a config fault)
 *   - 200 with a name → the name; 200 without one → '' (empty
 *     string — Yebeck answered but named nobody, a DISTINCT
 *     outcome from its 422, so callers can fail open on it instead
 *     of conflating it with "no account")
 *   - timeout / transport → throw (already the client's contract)
 *
 * Before this fix the client returned null on ANY non-2xx and the
 * adapter wrapper swallowed throws into null too, so a wrong key
 * or a Yebeck outage read exactly like "no MoMo account on that
 * network" — five of those in a row blockaded the number.
 *
 * (2026-11-27, second half of the same story: the client ALSO
 * returned null on a 2xx with account_name null, so a live number
 * Yebeck answered without naming 402d as "no account" — the
 * owner's own MTN number on 7UP BET. The '' signal closes that
 * conflation. Owner order 2026-11-27, PERMANENT: the lookup must
 * never block a payment — the create path is advisory-only and
 * the /yebeck step fails open on a missing name.)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { YebeckClient } from '@primemarketpay/provider-yebeck/client.js';
import { YebeckProviderV1 } from '@primemarketpay/provider-yebeck';

function stubFetch(status: number, json: unknown, seen: { url?: string; body?: unknown }) {
  return (async (url: string | URL, init?: { body?: string }) => {
    seen.url = String(url);
    seen.body = init?.body ? JSON.parse(init.body as string) : undefined;
    return {
      status,
      text: async () => JSON.stringify(json),
    };
  }) as unknown as typeof fetch;
}

const INPUT = { type: 'momo' as const, network: 'mtn' as const, accountNumber: '233248774213' };

test('client: 200 with a name returns the name, and posts the Yebeck shape', async () => {
  const seen: { url?: string; body?: unknown } = {};
  const client = new YebeckClient({
    apiKey: 'ybk_live_test',
    fetchImpl: stubFetch(200, { data: { account_name: 'CHUKS OTTIH' } }, seen),
  });
  assert.equal(await client.lookupAccountName(INPUT), 'CHUKS OTTIH');
  assert.ok(String(seen.url).endsWith('/account-name'));
  assert.deepEqual(seen.body, { type: 'momo', network: 'mtn', account_number: '233248774213' });
});

test('client: 422 returns null (genuine not-found)', async () => {
  const client = new YebeckClient({
    apiKey: 'ybk_live_test',
    fetchImpl: stubFetch(422, { message: 'Account not found' }, {}),
  });
  assert.equal(await client.lookupAccountName(INPUT), null);
});

test('client: 200 without a name returns empty string, NOT null', async () => {
  const client = new YebeckClient({
    apiKey: 'ybk_live_test',
    fetchImpl: stubFetch(200, { data: {} }, {}),
  });
  // '' is the distinct "answered, named nobody" signal — only the
  // 422 above is "no account". A null here used to 402 the payer
  // as account_not_found (owner's own MTN number, 7UP BET).
  assert.equal(await client.lookupAccountName(INPUT), '');
});

test('client: 200 with account_name explicitly null returns empty string', async () => {
  const client = new YebeckClient({
    apiKey: 'ybk_live_test',
    fetchImpl: stubFetch(200, { data: { account_name: null } }, {}),
  });
  assert.equal(await client.lookupAccountName(INPUT), '');
});

test('client: 401 throws instead of reading as "no account"', async () => {
  const client = new YebeckClient({
    apiKey: 'ybk_live_WRONG',
    fetchImpl: stubFetch(401, { message: 'Unauthorized' }, {}),
  });
  await assert.rejects(() => client.lookupAccountName(INPUT), /HTTP 401/);
});

test('client: 500 throws instead of reading as "no account"', async () => {
  const client = new YebeckClient({
    apiKey: 'ybk_live_test',
    fetchImpl: stubFetch(500, { message: 'Internal error' }, {}),
  });
  await assert.rejects(() => client.lookupAccountName(INPUT), /HTTP 500/);
});

test('adapter: 422 propagates as null, 401 propagates as a throw, 200 without a name propagates as empty string', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const cfg = {
      providerKey: 'yebeck',
      adapterVersion: 'v1',
      mode: 'live' as const,
      enabled: true,
      priority: 0,
      weight: 1,
      baseUrl: 'https://api.yebeck.com/api/v1',
      credentials: { apiKey: 'ybk_live_test' },
    };
    globalThis.fetch = stubFetch(422, { message: 'Account not found' }, {}) as unknown as typeof fetch;
    const notFound = new YebeckProviderV1(cfg);
    assert.equal(await notFound.lookupAccountName(INPUT), null);

    globalThis.fetch = stubFetch(401, { message: 'Unauthorized' }, {}) as unknown as typeof fetch;
    const badKey = new YebeckProviderV1(cfg);
    await assert.rejects(() => badKey.lookupAccountName(INPUT), /HTTP 401/);

    globalThis.fetch = stubFetch(200, { data: { account_name: null } }, {}) as unknown as typeof fetch;
    const noName = new YebeckProviderV1(cfg);
    assert.equal(await noName.lookupAccountName(INPUT), '');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('adapter: lookupAccountName survives being detached from the instance', async () => {
  // 2026-11-27: every caller in the api and the worker extracts
  // this method as a bare function and calls it unbound
  // (main.ts yebeckAccountCheck + the disbursement dep wrapper,
  // server.ts /yebeck, worker payout-dispatcher). A prototype
  // method loses `this` there, so `this.client` threw "Cannot
  // read properties of undefined (reading 'client')" on every
  // dashboard payout verification — the owner saw exactly that
  // on the Settlements page. The method is bound on the instance,
  // so detachment must keep working: 200 with a name returns the
  // name, 422 returns null.
  const originalFetch = globalThis.fetch;
  try {
    const cfg = {
      providerKey: 'yebeck',
      adapterVersion: 'v1',
      mode: 'live' as const,
      enabled: true,
      priority: 0,
      weight: 1,
      baseUrl: 'https://api.yebeck.com/api/v1',
      credentials: { apiKey: 'ybk_live_test' },
    };
    globalThis.fetch = stubFetch(200, { data: { account_name: 'CHUKS OTTIH' } }, {}) as unknown as typeof fetch;
    const provider = new YebeckProviderV1(cfg);
    const detached = provider.lookupAccountName;
    assert.equal(await detached(INPUT), 'CHUKS OTTIH');

    // The HttpClient binds fetch at construction, so a fresh
    // provider is needed after swapping the stub — detach from
    // that one too.
    globalThis.fetch = stubFetch(422, { message: 'Account not found' }, {}) as unknown as typeof fetch;
    const detachedNotFound = new YebeckProviderV1(cfg).lookupAccountName;
    assert.equal(await detachedNotFound(INPUT), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
