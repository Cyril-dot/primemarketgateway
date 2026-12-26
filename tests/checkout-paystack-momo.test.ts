/**
 * Paystack direct MoMo push at checkout (Paystack-only, 2026-12-26).
 *
 * The flow: intent creation defers initiation (charge born
 * 'created', no prompt), POST /v1/checkout/:id/momo-verify runs
 * the advisory Paystack account-name lookup and binds phone +
 * network + name (momo_ready, fail-open, no prompt), the
 * checkout page shows the consent screen, and
 * POST /v1/checkout/:id/momo sends the Paystack prompt straight
 * to the customer's phone — no hosted page, no redirect.
 * Confirmation arrives by
 * signed webhook + verify re-query and credits exactly once
 * (pinned in tests/paystack.test.ts).
 *
 * Contracts pinned here, with a stubbed Paystack adapter:
 *   - /momo with phone + network → 201 processing + await_prompt,
 *     charge moves created → processing, one attempt row, exactly
 *     one prompt. MTN, Telecel and AirtelTigo all prompt directly.
 *   - Paystack not configured (no provider registered — keys not
 *     saved) → plain 503 gateway_unavailable, nothing sent, no
 *     substitute gateway. This is the not-configured refusal the
 *     checkout page shows honestly.
 *   - A second /momo → 409 already_submitted, never a second prompt.
 *   - Expired → 410 checkout_expired; succeeded → 200, sends nothing.
 *   - Bad network / missing phone with no stored contact → 400,
 *     nothing sent. An empty body is never invalid_json.
 *   - /momo-verify → 201 momo_ready with the verified name; a
 *     lookup that finds nothing or throws fails open (201,
 *     account_name null); not configured → 503; a legacy
 *     pre-removal binding heals to momo_ready on read.
 * The payer never sees the gateway's name anywhere in this flow.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { createApiServer } from '@primemarketpay/api';
import type { IdentityRepo, PaymentsRepo, PaymentStatus } from '@primemarketpay/db';

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';

function fakePaystackProvider(
  calls: { initiate: number; initiated: Array<Record<string, unknown>>; lookups: number },
  lookup: string | null | 'throws' = 'AMA SERWAA',
) {
  return {
    key: 'paystack',
    version: 'v1',
    lookupAccountName: async () => {
      calls.lookups += 1;
      if (lookup === 'throws') throw new Error('resolve down');
      return lookup;
    },
    initiateCollection: async (req: Record<string, unknown>) => {
      calls.initiate += 1;
      calls.initiated.push(req);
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
}

interface HarnessOpts {
  status: PaymentStatus;
  /** Whether the Paystack provider is registered (keys saved). */
  withPaystack?: boolean;
  /** Advisory lookup outcome: verified name, null (no account), or throw. */
  lookup?: string | null | 'throws';
  /** Stored next_action the charge already carries. */
  initialNextAction?: unknown;
}

function harness(opts: HarnessOpts) {
  const calls = {
    initiate: 0,
    initiated: [] as Array<Record<string, unknown>>,
    appends: 0,
    statusMoves: [] as Array<{ chargeId: string; status: string }>,
    nextActionWrites: [] as Array<unknown>,
    lookups: 0,
  };
  let storedNextAction: unknown = opts.initialNextAction ?? null;
  const charge = {
    id: 'cu1', publicId: 'chg_test1', intentId: 'iu1', intentPublicId: 'pi_test1',
    reference: 'order-1', merchantId: MERCHANT_ID,
    mode: 'live' as const, amountMinor: 5000n, currency: 'GHS',
    status: opts.status, settledProviderKey: null,
    get nextAction() { return storedNextAction; },
  };

  const providers = new Map<string, never>();
  if (opts.withPaystack !== false) {
    providers.set('paystack', fakePaystackProvider(calls, opts.lookup) as never);
  }

  const payments = {
    async findIntentByPublicIdAndSecret(publicId: string, secret: string) {
      if (publicId !== 'pi_test1' || secret !== 'cs_test') return null;
      return { intentId: 'iu1', publicId: 'pi_test1' };
    },
    async findChargeByPublicId(publicId: string) {
      return publicId === 'chg_test1' ? charge : null;
    },
    async findHandlingProviderForCharge() {
      return storedNextAction ? { providerKey: 'paystack', providerRef: 'PS-TEST-001' } : null;
    },
    async appendAttemptProviderRef() { calls.appends += 1; },
    async updateIntentNextAction(_intentId: string, nextAction: unknown) {
      calls.nextActionWrites.push(nextAction);
      storedNextAction = nextAction;
    },
    async updateAttemptProviderRef() {},
    async updateChargeStatus(chargeId: string, status: string) {
      calls.statusMoves.push({ chargeId, status });
      charge.status = status as PaymentStatus;
      return { changed: true, previous: opts.status };
    },
  } as unknown as PaymentsRepo;

  const server = createApiServer({
    port: 0,
    identity: {} as unknown as IdentityRepo,
    payments,
    providers,
    defaultProviderKey: 'paystack',
    callbackBaseUrl: 'https://primemarketgateway.onrender.com',
    log: () => {},
  });
  return { server, calls, charge, get storedNextAction() { return storedNextAction; } };
}

async function withServer(
  h: ReturnType<typeof harness>,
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

function postMomo(base: string, body?: Record<string, unknown>) {
  return fetch(`${base}/v1/checkout/pi_test1/momo?cs=cs_test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

test('/momo sends the Paystack prompt — 201 processing, charge moves to processing, one attempt', async () => {
  const h = harness({ status: 'created' });
  await withServer(h, async (base) => {
    const res = await postMomo(base, { phone: '0244123456', network: 'MTN' });
    assert.equal(res.status, 201);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, 'processing');
    assert.equal((body.next_action as Record<string, unknown>).type, 'await_prompt');
    assert.equal('checkout_url' in body, false, 'direct push — no hosted redirect');
    assert.equal('fallback_to_hosted' in body, false);
  });
  assert.equal(h.calls.initiate, 1, 'exactly one prompt sent');
  assert.equal(h.calls.appends, 1, 'one attempt row');
  assert.deepEqual(h.calls.statusMoves, [{ chargeId: 'cu1', status: 'processing' }]);
  assert.equal(h.charge.status, 'processing');
  assert.equal((h.storedNextAction as Record<string, unknown>).type, 'await_prompt');
});

test('Telecel and AirtelTigo prompt directly too — 201, no hosted branch', async () => {
  for (const network of ['TELECEL', 'AIRTELTIGO']) {
    const h = harness({ status: 'created' });
    await withServer(h, async (base) => {
      const res = await postMomo(base, { phone: '0244123456', network });
      assert.equal(res.status, 201, network);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.status, 'processing');
    });
    assert.equal(h.calls.initiate, 1, network);
  }
});

test('Paystack not configured → plain 503 gateway_unavailable, nothing sent, no substitution', async () => {
  const h = harness({ status: 'created', withPaystack: false });
  await withServer(h, async (base) => {
    const res = await postMomo(base, { phone: '0244123456', network: 'MTN' });
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'gateway_unavailable');
    assert.match(body.error.message, /not available|switched off/i, 'plain refusal, gateway unnamed to the payer');
  });
  assert.equal(h.calls.initiate, 0, 'no prompt was sent');
  assert.equal(h.calls.appends, 0, 'no attempt row for a refusal');
  assert.equal(h.charge.status, 'created', 'the charge is untouched and can be retried once configured');
});

test('a second /momo after the prompt → 409 already_submitted, never a second prompt', async () => {
  const h = harness({ status: 'created' });
  await withServer(h, async (base) => {
    assert.equal((await postMomo(base, { phone: '0244123456', network: 'MTN' })).status, 201);
    const res = await postMomo(base, { phone: '0244123456', network: 'MTN' });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'already_submitted');
  });
  assert.equal(h.calls.initiate, 1);
});

test('expired charge → 410 checkout_expired, sends nothing', async () => {
  const h = harness({ status: 'expired' });
  await withServer(h, async (base) => {
    const res = await postMomo(base, { phone: '0244123456', network: 'MTN' });
    assert.equal(res.status, 410);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'checkout_expired');
  });
  assert.equal(h.calls.initiate, 0);
});

test('succeeded charge → 200, sends nothing', async () => {
  const h = harness({ status: 'succeeded' });
  await withServer(h, async (base) => {
    assert.equal((await postMomo(base, { phone: '0244123456', network: 'MTN' })).status, 200);
  });
  assert.equal(h.calls.initiate, 0);
});

test('/momo rejects a bad network (400) and a missing phone with no stored contact (400, never invalid_json)', async () => {
  const h = harness({ status: 'created' });
  await withServer(h, async (base) => {
    const badNetwork = await postMomo(base, { phone: '0244123456', network: 'VODAFONE' });
    assert.equal(badNetwork.status, 400);
    const noPhone = await postMomo(base, { network: 'MTN' });
    assert.equal(noPhone.status, 400);
    assert.equal(((await noPhone.json()) as { error: { code: string } }).error.code, 'phone_required');
    // Empty body with no stored contact: same plain refusal.
    const empty = await fetch(`${base}/v1/checkout/pi_test1/momo?cs=cs_test`, { method: 'POST' });
    assert.equal(empty.status, 400);
    assert.notEqual(((await empty.json()) as { error: { code: string } }).error.code, 'invalid_json');
  });
  assert.equal(h.calls.initiate, 0);
});

function postVerify(base: string, body?: Record<string, unknown>) {
  return fetch(`${base}/v1/checkout/pi_test1/momo-verify?cs=cs_test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

test('/momo-verify binds phone + network + verified name (201 momo_ready), sends no prompt', async () => {
  const h = harness({ status: 'created' });
  await withServer(h, async (base) => {
    const res = await postVerify(base, { phone: '0244123456', network: 'MTN' });
    assert.equal(res.status, 201);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.account_name, 'AMA SERWAA');
    assert.equal((body.next_action as Record<string, unknown>).type, 'momo_ready');
    // Empty-body /momo then prompts the bound number.
    const prompt = await fetch(`${base}/v1/checkout/pi_test1/momo?cs=cs_test`, { method: 'POST' });
    assert.equal(prompt.status, 201);
  });
  assert.equal(h.calls.lookups, 1);
  assert.equal(h.calls.initiate, 1, 'exactly one prompt, from /momo only');
});

test('/momo-verify lookup fails open — no account or a throw still binds with account_name null', async () => {
  for (const lookup of [null, 'throws'] as const) {
    const h = harness({ status: 'created', lookup });
    await withServer(h, async (base) => {
      const res = await postVerify(base, { phone: '0244123456', network: 'TELECEL' });
      assert.equal(res.status, 201, String(lookup));
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.account_name, null, 'advisory only — never a refusal');
      assert.equal((body.next_action as Record<string, unknown>).type, 'momo_ready');
    });
    assert.equal(h.calls.initiate, 0, 'verify never prompts');
  }
});

test('/momo-verify with Paystack not configured → plain 503 gateway_unavailable', async () => {
  const h = harness({ status: 'created', withPaystack: false });
  await withServer(h, async (base) => {
    const res = await postVerify(base, { phone: '0244123456', network: 'MTN' });
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'gateway_unavailable');
  });
  assert.equal(h.calls.initiate, 0);
});

test('a legacy pre-removal binding heals to momo_ready and prompts from it', async () => {
  // LEGACY: checkouts bound before the Paystack-only removal carry
  // the old binding type; reads heal it, /momo prompts from it.
  const h = harness({
    status: 'created',
    initialNextAction: { type: 'yebeck_ready', phone: '0244123456', network: 'MTN', account_name: 'AMA SERWAA' },
  });
  await withServer(h, async (base) => {
    const verify = await postVerify(base, { phone: '0244123456', network: 'MTN' });
    assert.equal(verify.status, 200, 'already bound — stored details returned');
    const verifyBody = (await verify.json()) as Record<string, unknown>;
    assert.equal((verifyBody.next_action as Record<string, unknown>).type, 'momo_ready', 'healed on read');
    const prompt = await fetch(`${base}/v1/checkout/pi_test1/momo?cs=cs_test`, { method: 'POST' });
    assert.equal(prompt.status, 201, 'in-flight checkout still prompts');
  });
  assert.equal(h.calls.lookups, 0, 'no second lookup for a bound checkout');
  assert.equal(h.calls.initiate, 1);
});
