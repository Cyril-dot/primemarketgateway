/**
 * Yebeck direct MoMo — backend wiring (2026-11-27).
 *
 * Covers, with a stubbed adapter (no live credentials, no real DB),
 * the two-step direct-prompt flow that replaces the Payteller
 * hosted checkout:
 *   - POST /v1/checkout/:id/yebeck verifies the number (account-name
 *     lookup) and stores {type:'yebeck_ready', phone, network,
 *     account_name} server-side in the intent's next_action. 201 on
 *     first call, 200 with the stored details on repeat (no second
 *     lookup). The charge stays 'created' — nothing is charged and
 *     no prompt is sent here.
 *   - A lookup that finds no name — a 422, or a 2xx that names
 *     nobody — fails OPEN: 201 with account_name null and the
 *     binding stored, never a refusal. The prompt is the final
 *     check. (Owner order 2026-11-27, PERMANENT: the lookup must
 *     never block a payment. Before this, a null answer 422d —
 *     and the checkout page's auto-verify hard-stops on a 422, so
 *     the payment died before the consent screen.)
 *   - Lookup transport failure → the same 201 with account_name
 *     null (fail open — the prompt is the final check).
 *   - A SLOW lookup (owner order 2026-11-29): the lookup is raced
 *     against a short deadline (2.5s live) — one that misses it
 *     answers 201 with account_name null in ~deadline time instead
 *     of holding the payer for the adapter's full 15s timeout, and
 *     the late answer is discarded, never rewriting the binding.
 *     The prompt is only ever delayed by the deadline, never by a
 *     crawling gateway.
 *   - No Yebeck provider / wrong active gateway → 503.
 *   - POST /v1/checkout/:id/momo sends the prompt through the
 *     Yebeck adapter: 201 processing + await_prompt next_action, the
 *     charge moves to 'processing' (so it can later settle — created
 *     → succeeded is an illegal transition), one attempt row.
 *     The phone/network come from the STORED yebeck_ready binding
 *     when the body omits them.
 *   - Telecel + AT prompt directly too — no hosted branch anywhere.
 *   - A second /momo → 409 already_submitted, never a second prompt.
 *   - Expired charge → 410 checkout_expired; succeeded → 200.
 * The payer never sees the gateway's name anywhere in this flow.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { createApiServer } from '@primemarketpay/api';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import type { IdentityRepo, PaymentsRepo, PaymentStatus } from '@primemarketpay/db';

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';

type LookupMode = 'name' | 'null' | 'empty' | 'throw' | 'absent' | 'slow';

function fakeYebeckProvider(calls: { initiate: number; lookup: number }, lookupMode: LookupMode) {
  const provider: Record<string, unknown> = {
    key: 'yebeck',
    version: 'v1',
    initiateCollection: async () => {
      calls.initiate += 1;
      return {
        ok: true as const,
        value: {
          providerRef: 'MVN-TEST-001',
          status: 'processing' as const,
          nextAction: { type: 'await_prompt' as const },
        },
      };
    },
  };
  if (lookupMode !== 'absent') {
    provider.lookupAccountName = async (input: { network?: string; accountNumber: string }) => {
      calls.lookup += 1;
      assert.equal(input.network, 'mtn', 'lookup maps MTN → mtn');
      if (lookupMode === 'throw') throw new Error('gateway down');
      // 'slow' = a healthy lookup that answers after the deadline
      // (owner order 2026-11-29: the prompt must not wait for it).
      if (lookupMode === 'slow') {
        await new Promise((r) => setTimeout(r, 200));
        return 'Ama Serwaa';
      }
      // 'empty' = Yebeck answered 2xx but named nobody (the ''
      // signal); 'null' = its 422. Both fail open at the step.
      if (lookupMode === 'empty') return '';
      return lookupMode === 'name' ? 'Ama Serwaa' : null;
    };
  }
  return provider;
}

interface HarnessOpts {
  /** Charge status at the start of the test. */
  status: PaymentStatus;
  /** Active-gateway toggle answer: 'yebeck' | another key | null (unset). */
  activeGateway: string | null;
  /** What the adapter lookup does. */
  lookupMode?: LookupMode;
  /** Pre-seed a stored next_action instead of going through /yebeck. */
  preseedNextAction?: Record<string, unknown> | null;
  /** Whether the yebeck provider is in the map at all. */
  withYebeck?: boolean;
  /** Override for the lookup deadline (ms). Tests only. */
  lookupDeadlineMs?: number;
}

function harness(opts: HarnessOpts) {
  const calls = {
    initiate: 0,
    lookup: 0,
    appends: 0,
    statusMoves: [] as Array<{ chargeId: string; status: string }>,
    nextActionWrites: [] as Array<unknown>,
  };
  let storedNextAction: unknown = opts.preseedNextAction ?? null;
  const charge = {
    id: 'cu1', publicId: 'chg_test1', intentId: 'iu1', intentPublicId: 'pi_test1',
    reference: 'order-1', merchantId: MERCHANT_ID,
    mode: 'test' as const, amountMinor: 5000n, currency: 'GHS',
    status: opts.status, settledProviderKey: null,
    get nextAction() { return storedNextAction; },
  };

  const mock = new MockProviderV1({
    providerKey: 'mock', adapterVersion: 'v1', mode: 'test', enabled: true,
    priority: 1, weight: 1, baseUrl: 'https://mock.local', credentials: { callbackToken: 'tok' },
  });

  const providers = new Map<string, never>([['mock', mock as never]]);
  if (opts.withYebeck !== false) {
    providers.set('yebeck', fakeYebeckProvider(calls, opts.lookupMode ?? 'name') as never);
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
      return storedNextAction ? { providerKey: 'yebeck', providerRef: 'MVN-TEST-001' } : null;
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
    defaultProviderKey: 'yebeck',
    callbackBaseUrl: 'https://hooks.test',
    resolveActiveGatewayKey: async () => opts.activeGateway,
    yebeckLookupDeadlineMs: opts.lookupDeadlineMs,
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

function postYebeck(base: string, network = 'MTN', phone = '0244123456') {
  return fetch(`${base}/v1/checkout/pi_test1/yebeck?cs=cs_test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone, network }),
  });
}

function postMomo(base: string, body?: Record<string, unknown>) {
  return fetch(`${base}/v1/checkout/pi_test1/momo?cs=cs_test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

test('/yebeck returns 201, stores yebeck_ready, charge stays created, no prompt sent', async () => {
  const h = harness({ status: 'created', activeGateway: 'yebeck' });
  await withServer(h, async (base) => {
    const res = await postYebeck(base);
    assert.equal(res.status, 201);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, 'created');
    assert.equal(body.phone, '0244123456');
    assert.equal(body.network, 'MTN');
    assert.equal(body.account_name, 'Ama Serwaa');
    assert.equal(body.amount_minor, 5000);
    assert.equal(body.currency, 'GHS');
    const next = body.next_action as Record<string, unknown>;
    assert.equal(next.type, 'yebeck_ready');
    assert.equal(next.phone, '0244123456');
    assert.equal(next.network, 'MTN');
    assert.equal(next.account_name, 'Ama Serwaa');
    // The charge never moved and no prompt was sent.
    assert.equal(h.charge.status, 'created');
    assert.equal(h.calls.initiate, 0);
    assert.equal(h.calls.lookup, 1);
    assert.deepEqual(h.storedNextAction, next);
  });
});

test('repeat /yebeck returns 200 with the stored details — no second lookup', async () => {
  const h = harness({ status: 'created', activeGateway: 'yebeck' });
  await withServer(h, async (base) => {
    assert.equal((await postYebeck(base)).status, 201);
    const res = await postYebeck(base);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.account_name, 'Ama Serwaa');
    assert.equal((body.next_action as Record<string, unknown>).type, 'yebeck_ready');
  });
  assert.equal(h.calls.lookup, 1);
  assert.equal(h.calls.initiate, 0);
});

test('lookup finds no account → 201 with account_name null, binding stored (fail open)', async () => {
  const h = harness({ status: 'created', activeGateway: 'yebeck', lookupMode: 'null' });
  await withServer(h, async (base) => {
    const res = await postYebeck(base);
    assert.equal(res.status, 201);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.account_name, null);
    const next = body.next_action as Record<string, unknown>;
    assert.equal(next.type, 'yebeck_ready');
    assert.equal(next.account_name, null);
    assert.deepEqual(h.storedNextAction, next);
  });
  assert.equal(h.calls.initiate, 0);
});

test('lookup answers with no name → 201 with account_name null (fail open)', async () => {
  const h = harness({ status: 'created', activeGateway: 'yebeck', lookupMode: 'empty' });
  await withServer(h, async (base) => {
    const res = await postYebeck(base);
    assert.equal(res.status, 201);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.account_name, null);
    assert.equal((body.next_action as Record<string, unknown>).account_name, null);
  });
  assert.equal(h.calls.initiate, 0);
});

test('lookup transport failure fails open — 201 with account_name null', async () => {
  const h = harness({ status: 'created', activeGateway: 'yebeck', lookupMode: 'throw' });
  await withServer(h, async (base) => {
    const res = await postYebeck(base);
    assert.equal(res.status, 201);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.account_name, null);
    assert.equal((body.next_action as Record<string, unknown>).account_name, null);
  });
});

test('slow lookup misses the deadline → 201 with account_name null, no 15s wait, late answer discarded', async () => {
  // The lookup answers after 200ms but the deadline is 50ms, so
  // the payer must reach consent in ~50ms instead of waiting out
  // the lookup. The binding is stored with a null name, the charge
  // stays created, and no prompt is sent.
  const h = harness({ status: 'created', activeGateway: 'yebeck', lookupMode: 'slow', lookupDeadlineMs: 50 });
  await withServer(h, async (base) => {
    const started = Date.now();
    const res = await postYebeck(base);
    const elapsed = Date.now() - started;
    assert.equal(res.status, 201);
    assert.ok(elapsed < 150, `deadline must answer fast, took ${elapsed}ms`);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.account_name, null);
    const next = body.next_action as Record<string, unknown>;
    assert.equal(next.type, 'yebeck_ready');
    assert.equal(next.account_name, null);
    assert.equal(h.charge.status, 'created');
    assert.equal(h.calls.initiate, 0);
    // The slow lookup still ran exactly once — it was raced, not
    // skipped.
    assert.equal(h.calls.lookup, 1);
    // Let the slow lookup land: its late answer must NOT rewrite
    // the stored binding (the name stays null — the payer already
    // moved on with no verified name).
    await new Promise((r) => setTimeout(r, 300));
    const stored = h.storedNextAction as Record<string, unknown>;
    assert.equal(stored.type, 'yebeck_ready');
    assert.equal(stored.account_name, null);
  });
});

test('no Yebeck provider → 503 yebeck_unavailable', async () => {
  const h = harness({ status: 'created', activeGateway: 'yebeck', withYebeck: false });
  await withServer(h, async (base) => {
    const res = await postYebeck(base);
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'yebeck_unavailable');
  });
});

test('wrong active gateway → 503 yebeck_unavailable', async () => {
  const h = harness({ status: 'created', activeGateway: 'blupay' });
  await withServer(h, async (base) => {
    const res = await postYebeck(base);
    assert.equal(res.status, 503);
  });
  assert.equal(h.calls.lookup, 0);
});

test('/momo uses the STORED phone/network when the body omits them — 201 processing, charge moves to processing', async () => {
  const h = harness({ status: 'created', activeGateway: 'yebeck' });
  await withServer(h, async (base) => {
    assert.equal((await postYebeck(base)).status, 201);
    const res = await postMomo(base);
    assert.equal(res.status, 201);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, 'processing');
    assert.equal((body.next_action as Record<string, unknown>).type, 'await_prompt');
  });
  assert.equal(h.calls.initiate, 1, 'exactly one prompt sent');
  assert.equal(h.calls.appends, 1, 'one attempt row');
  // The charge left 'created' — without this move it could never
  // legally settle to 'succeeded'.
  assert.deepEqual(h.calls.statusMoves, [{ chargeId: 'cu1', status: 'processing' }]);
  assert.equal(h.charge.status, 'processing');
  assert.equal((h.storedNextAction as Record<string, unknown>).type, 'await_prompt');
});

test('Telecel prompts directly too — 201, no hosted branch', async () => {
  const h = harness({ status: 'created', activeGateway: 'yebeck' });
  await withServer(h, async (base) => {
    assert.equal((await postYebeck(base, 'TELECEL')).status, 201);
    const res = await postMomo(base, { network: 'TELECEL' });
    assert.equal(res.status, 201);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, 'processing');
    assert.equal('checkout_url' in body, false);
    assert.equal('fallback_to_hosted' in body, false);
  });
  assert.equal(h.calls.initiate, 1);
});

test('AirtelTigo prompts directly too — 201', async () => {
  const h = harness({ status: 'created', activeGateway: 'yebeck' });
  await withServer(h, async (base) => {
    assert.equal((await postYebeck(base, 'AIRTELTIGO')).status, 201);
    const res = await postMomo(base, { network: 'AIRTELTIGO' });
    assert.equal(res.status, 201);
  });
  assert.equal(h.calls.initiate, 1);
});

test('a second /momo after the prompt → 409 already_submitted, never a second prompt', async () => {
  const h = harness({ status: 'created', activeGateway: 'yebeck' });
  await withServer(h, async (base) => {
    assert.equal((await postYebeck(base)).status, 201);
    assert.equal((await postMomo(base, { phone: '0244123456', network: 'MTN' })).status, 201);
    const res = await postMomo(base, { phone: '0244123456', network: 'MTN' });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'already_submitted');
  });
  assert.equal(h.calls.initiate, 1);
});

test('expired charge → 410 checkout_expired on both steps', async () => {
  const h = harness({ status: 'expired', activeGateway: 'yebeck' });
  await withServer(h, async (base) => {
    const yb = await postYebeck(base);
    assert.equal(yb.status, 410);
    assert.equal((await yb.json() as { error: { code: string } }).error.code, 'checkout_expired');
    const momo = await postMomo(base, { phone: '0244123456', network: 'MTN' });
    assert.equal(momo.status, 410);
  });
  assert.equal(h.calls.lookup, 0);
  assert.equal(h.calls.initiate, 0);
});

test('succeeded charge → 200 on both steps, sends nothing', async () => {
  const h = harness({ status: 'succeeded', activeGateway: 'yebeck' });
  await withServer(h, async (base) => {
    assert.equal((await postYebeck(base)).status, 200);
    assert.equal((await postMomo(base, { phone: '0244123456', network: 'MTN' })).status, 200);
  });
  assert.equal(h.calls.lookup, 0);
  assert.equal(h.calls.initiate, 0);
});

test('/yebeck rejects a bad network (400) and a missing phone (400)', async () => {
  const h = harness({ status: 'created', activeGateway: 'yebeck' });
  await withServer(h, async (base) => {
    const badNetwork = await fetch(`${base}/v1/checkout/pi_test1/yebeck?cs=cs_test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '0244123456', network: 'VODAFONE' }),
    });
    assert.equal(badNetwork.status, 400);
    const noPhone = await fetch(`${base}/v1/checkout/pi_test1/yebeck?cs=cs_test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ network: 'MTN' }),
    });
    assert.equal(noPhone.status, 400);
  });
  assert.equal(h.calls.lookup, 0);
});
