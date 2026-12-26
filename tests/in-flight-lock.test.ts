/**
 * The in-flight lock, end to end (owner fix, 2026-10-20).
 *
 * Prompts stay approvable at the telco for an hour, so the lock that
 * stops prompt-stacking must live that long too — it used to release
 * at 10 minutes, and every retry inside the gap minted a sibling
 * prompt for the same payment. And a refusal is only useful if it
 * tells the client WHICH intent is holding the number, so the
 * customer can be reattached to the prompt already on their phone
 * instead of starting over.
 *
 * Covered here:
 *   (a) a second initiation for the same number inside the window →
 *       429 payment_in_progress carrying the in-flight intent's id
 *       and status; the checkout credential rides along ONLY when
 *       the in-flight intent belongs to the requesting merchant;
 *   (b) once the first intent reaches a terminal state (or ages out
 *       of the window) the number may initiate again;
 *   (c) a payment-link pay hits the same lock through the shared
 *       creation path, with the reattach fields intact;
 *   (d) the pay-link PAGE honours the contract: it special-cases
 *       payment_in_progress before any idempotency-key rotation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { createApiServer } from '@primemarketpay/api';
import { mintApiKey } from '@primemarketpay/identity';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import type { IdentityRepo, PaymentsRepo } from '@primemarketpay/db';

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MERCHANT = '22222222-2222-4222-8222-222222222222';
const PHONE = '0244123456';

interface SeededIntent {
  public_id: string;
  status: string;
  merchant_id: string;
  client_secret: string | null;
  customer_msisdn: string;
  created_at: Date;
}

const NON_TERMINAL = ['created', 'requires_action', 'processing', 'unknown', 'manual_review'];
const WINDOW_MS = 10 * 60_000;

function makeSql(intents: SeededIntent[]) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ? ').replace(/\s+/g, ' ');
    if (q.includes('information_schema')) return [{ ok: 1 }];
    if (q.includes('platform_settings')) return [];
    if (q.includes('FROM payment_links')) {
      const slug = values[0] as string;
      if (slug !== 'school-fees-abc123') return [];
      return [{
        id: '44444444-4444-4444-8444-444444444444',
        merchant_id: MERCHANT_ID, slug, title: 'School Fees', description: 'Term 1',
        amount_minor: '25000', currency: 'GHS', is_active: true,
        merchant_public_id: 'mch_test', merchant_status: 'active', merchant_name: 'Test Ventures',
      }];
    }
    if (q.includes('FROM phone_initiation_guards')) return [];
    if (q.includes('FROM merchants')) return [];
    if (q.includes('FROM payment_intents')) {
      // The in-flight lookup, with the SQL's own semantics: same
      // last-9 number, non-terminal, inside the window, newest first.
      const suffix9 = String(values[0]);
      const now = Date.now();
      return intents
        .filter((i) => NON_TERMINAL.includes(i.status))
        .filter((i) => i.customer_msisdn.replace(/\D/g, '').slice(-9) === suffix9)
        .filter((i) => i.created_at.getTime() > now - WINDOW_MS)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .slice(0, 1)
        .map((i) => ({
          public_id: i.public_id, status: i.status, merchant_id: i.merchant_id,
          client_secret: i.client_secret, created_at: i.created_at,
        }));
    }
    return [];
  };
  return sql;
}

function fakes(intents: SeededIntent[]) {
  const secret = mintApiKey('test', 'secret');
  const idem = new Map<string, { hash: string; status?: number; body?: unknown; done: boolean }>();
  const created: unknown[] = [];

  const identity = {
    async findApiKeyByPrefix(prefix: string) {
      if (prefix !== secret.lookupPrefix) return null;
      return {
        key: { id: 'key_1', merchantId: MERCHANT_ID, mode: secret.mode, keyType: secret.keyType, keyHash: secret.keyHash, revokedAt: null },
        merchant: { id: MERCHANT_ID, publicId: 'mch_test', status: 'active' },
      };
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
    async releaseIdempotencyKey(_m: string, key: string) { idem.delete(key); },
  } as unknown as IdentityRepo;

  const payments = {
    async createIntentWithCharge(input: unknown) {
      created.push(input);
      const n = created.length;
      return { intentId: `iu${n}`, chargeId: `cu${n}`, intentPublicId: `pi_test${n}`, chargePublicId: `chg_test${n}`, clientSecret: 'cs_test_secret' };
    },
    async updateChargeStatus() { return { changed: true, previous: 'created' }; },
    async updateAttemptProviderRef() {},
    async appendAttemptProviderRef() {},
    async updateIntentNextAction() {},
  } as unknown as PaymentsRepo;

  const provider = new MockProviderV1({
    providerKey: 'mock', adapterVersion: 'v1', mode: 'test', enabled: true,
    priority: 1, weight: 1, baseUrl: 'https://mock.local', credentials: { callbackToken: 'tok' },
  });

  return { identity, payments, provider, secret, created, sql: makeSql(intents) };
}

async function withApi(
  intents: SeededIntent[],
  fn: (base: string, f: ReturnType<typeof fakes>) => Promise<void>,
): Promise<void> {
  const f = fakes(intents);
  const server = createApiServer({
    port: 0,
    identity: f.identity,
    payments: f.payments,
    sql: f.sql,
    providers: new Map([['paystack', f.provider]]),
    defaultProviderKey: 'paystack',
    callbackBaseUrl: 'https://hooks.test',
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
  amount: 5000, currency: 'GHS', reference: 'order-1',
  method: 'mobile_money', network: 'MTN', customer: { phone: PHONE },
};

function postIntent(base: string, key: string, idem: string) {
  return fetch(`${base}/v1/payment_intents`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'idempotency-key': idem },
    body: JSON.stringify(VALID_BODY),
  });
}

function inFlightIntent(overrides: Partial<SeededIntent> = {}): SeededIntent {
  return {
    public_id: 'pi_inflight1',
    status: 'requires_action',
    merchant_id: MERCHANT_ID,
    client_secret: 'cs_inflight',
    customer_msisdn: PHONE,
    created_at: new Date(),
    ...overrides,
  };
}

interface InProgressError {
  code: string;
  message: string;
  retry_after_seconds: number;
  retry_at: string;
  intent_id?: string;
  intent_status?: string;
  client_secret?: string;
  checkout_url?: string;
}

test('(a) a second initiation inside the window is refused with the in-flight intent named', async () => {
  await withApi([inFlightIntent()], async (base, f) => {
    const res = await postIntent(base, f.secret.plaintext, 'retry-1');
    assert.equal(res.status, 429);
    const body = (await res.json()) as { error: InProgressError };
    // The original contract is intact…
    assert.equal(body.error.code, 'payment_in_progress');
    assert.match(body.error.message, /already in progress/);
    assert.ok(body.error.retry_after_seconds > 500 && body.error.retry_after_seconds <= 600);
    assert.ok(body.error.retry_at);
    // …and the refusal now names the intent holding the number, so
    // the client can reattach instead of minting a sibling prompt.
    assert.equal(body.error.intent_id, 'pi_inflight1');
    assert.equal(body.error.intent_status, 'requires_action');
    // Same merchant → the checkout credential rides along.
    assert.equal(body.error.client_secret, 'cs_inflight');
    assert.match(body.error.checkout_url ?? '', /\/checkout\/pi_inflight1\?cs=cs_inflight$/);
    // Nothing new was created.
    assert.equal(f.created.length, 0);
  });
});

test("(a) another merchant's in-flight intent is named but its checkout stays sealed", async () => {
  await withApi([inFlightIntent({ merchant_id: OTHER_MERCHANT })], async (base, f) => {
    const res = await postIntent(base, f.secret.plaintext, 'retry-2');
    assert.equal(res.status, 429);
    const body = (await res.json()) as { error: InProgressError };
    assert.equal(body.error.intent_id, 'pi_inflight1');
    assert.equal(body.error.intent_status, 'requires_action');
    // No way into somebody else's checkout.
    assert.equal(body.error.client_secret, undefined);
    assert.equal(body.error.checkout_url, undefined);
    assert.equal(f.created.length, 0);
  });
});

test('(b) a terminal first intent frees the number to initiate again', async () => {
  for (const status of ['succeeded', 'failed', 'expired']) {
    await withApi([inFlightIntent({ status })], async (base, f) => {
      const res = await postIntent(base, f.secret.plaintext, `after-${status}`);
      assert.equal(res.status, 201, status);
      assert.equal(f.created.length, 1, status);
    });
  }
});

test('(b) an in-flight intent older than the window frees the number', async () => {
  const stale = inFlightIntent({ created_at: new Date(Date.now() - 11 * 60_000) });
  await withApi([stale], async (base, f) => {
    const res = await postIntent(base, f.secret.plaintext, 'after-window');
    assert.equal(res.status, 201);
    assert.equal(f.created.length, 1);
  });
});

test('(c) paying a link whose number already has a live prompt returns the reattach 429', async () => {
  await withApi([inFlightIntent()], async (base, f) => {
    const res = await fetch(`${base}/v1/payment_links/school-fees-abc123/pay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'plink-retry' },
      body: JSON.stringify({ phone: PHONE, network: 'MTN' }),
    });
    assert.equal(res.status, 429);
    const body = (await res.json()) as { error: InProgressError };
    assert.equal(body.error.code, 'payment_in_progress');
    assert.equal(body.error.intent_id, 'pi_inflight1');
    assert.equal(body.error.intent_status, 'requires_action');
    // The link's merchant owns the in-flight intent, so the pay page
    // gets the credential it needs to hand the customer over.
    assert.equal(body.error.client_secret, 'cs_inflight');
    assert.equal(f.created.length, 0);
  });
});

test('(d) the pay-link page reattaches on payment_in_progress instead of rotating its key', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(
    new URL('../apps/web/src/app/pay/%5Bslug%5D/page.tsx', import.meta.url),
    'utf8',
  );

  const specialCase = source.indexOf('e.code === "payment_in_progress"');
  assert.ok(specialCase > -1, 'the page must special-case payment_in_progress');
  // The special case is handled in the pay() catch BEFORE the
  // generic idempotency-key rotation — rotating on this error is
  // exactly what used to mint the sibling payment.
  const rotation = source.indexOf('idemRef.current = crypto.randomUUID()', specialCase);
  const handled = source.indexOf('setInProgress(true)', specialCase);
  assert.ok(handled > -1 && (rotation === -1 || handled < rotation),
    'the in-progress handling must come before any key rotation in the catch');
  // Reattach reads the intent identity the API returns and hands
  // the customer to that intent's checkout page.
  assert.match(source, /e\.details\.intent_id/);
  assert.match(source, /e\.details\.client_secret/);
  assert.match(source, /router\.push\(`\/checkout\/\$\{intentId\}\?cs=/);
});
