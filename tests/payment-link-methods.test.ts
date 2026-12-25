/**
 * v10 payment-link method tests: card/bank pre-intent creation.
 * Direct handler tests with fakes — no DB, no provider.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handlePaymentLinkRoutes } from '@primemarketpay/api';

const LINK = {
  id: '44444444-4444-4444-8444-444444444444',
  merchant_id: '11111111-1111-4111-8111-111111111111',
  merchant_public_id: 'mch_test',
  merchant_status: 'active',
  merchant_name: 'Ama Fabrics',
  slug: 'school-fees-abc123',
  title: 'School Fees',
  description: 'Term 1',
  amount_minor: '25000',
  currency: 'GHS',
  is_active: true,
};

function harness() {
  const created: Array<Record<string, unknown>> = [];
  const sql = async (strings: TemplateStringsArray) => {
    const q = strings.join(' ? ');
    if (q.includes('FROM payment_links')) return [LINK];
    return [];
  };
  const deps = {
    sql,
    log: () => {},
    readBody: async (req: { body?: string }) => req.body ?? '{}',
    executeCreateIntent: async (_ctx: unknown, raw: string) => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      created.push(body);
      return {
        status: 201,
        payload: {
          id: 'pi_test1',
          client_secret: 'cs_test',
          status: 'requires_action',
          next_action: body.method === 'mobile_money' ? null : { type: 'redirect', url: 'https://checkout.example/pay' },
        },
      };
    },
    methods: async () => ({ mobile_money: true, card: true, bank: true }),
  };
  const call = async (method: string, path: string, body?: unknown) => {
    let status = 0;
    let payload = '';
    const res = {
      setHeader: () => {},
      writeHead: (s: number) => { status = s; },
      end: (p: string) => { payload = p; },
    };
    const req = { method, socket: { remoteAddress: '127.0.0.1' }, headers: {}, body: body ? JSON.stringify(body) : undefined };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handled = await handlePaymentLinkRoutes(req as any, res as any, path, deps as any);
    assert.equal(handled, true);
    return { status, json: JSON.parse(payload) as Record<string, any> };
  };
  return { call, created };
}

test('GET link info carries live method availability', async () => {
  const { call } = harness();
  const r = await call('GET', '/v1/payment_links/school-fees-abc123');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.methods, { mobile_money: true, card: true, bank: true });
});

test('card on a link creates a card intent and returns hosted redirect', async () => {
  const { call, created } = harness();
  const r = await call('POST', '/v1/payment_links/school-fees-abc123/pay', {
    method: 'card', email: 'ama@example.com', name: 'Ama Serwaa',
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.next_action.url, 'https://checkout.example/pay');
  assert.equal(created[0]!.method, 'card');
  assert.deepEqual(created[0]!.customer, { name: 'Ama Serwaa', email: 'ama@example.com' });
  assert.match(String(created[0]!.return_url), /\/pay\/school-fees-abc123$/);
});

test('bank on a link maps to bank_transfer intent', async () => {
  const { call, created } = harness();
  const r = await call('POST', '/v1/payment_links/school-fees-abc123/pay', {
    method: 'bank', email: 'ama@example.com',
  });
  assert.equal(r.status, 201);
  assert.equal(created[0]!.method, 'bank_transfer');
});

test('card/bank without a valid email is refused plainly, no intent', async () => {
  const { call, created } = harness();
  const r = await call('POST', '/v1/payment_links/school-fees-abc123/pay', { method: 'card', email: 'nope' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, 'email_required');
  assert.equal(created.length, 0);
});

test('MoMo default unchanged: phone + network required, intent mobile_money', async () => {
  const { call, created } = harness();
  const bad = await call('POST', '/v1/payment_links/school-fees-abc123/pay', { phone: '123', network: 'MTN' });
  assert.equal(bad.status, 400);
  const ok = await call('POST', '/v1/payment_links/school-fees-abc123/pay', { phone: '0241234567', network: 'MTN' });
  assert.equal(ok.status, 201);
  assert.equal(created[0]!.method, 'mobile_money');
  assert.equal(created[0]!.network, 'MTN');
});

test('unknown method refused, no intent', async () => {
  const { call, created } = harness();
  const r = await call('POST', '/v1/payment_links/school-fees-abc123/pay', { method: 'crypto', email: 'a@b.com' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, 'invalid_method');
  assert.equal(created.length, 0);
});
