/**
 * Admin Withdraw tab — Paystack ready-balance payout only
 * (owner order 2026-12-26: Yebeck and every other gateway removed).
 * Source-level checks: client component, no DOM harness in suite.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const page = readFileSync(
  new URL('../apps/web/src/app/admin/(console)/withdraw/page.tsx', import.meta.url),
  'utf8',
);
const sidebar = readFileSync(
  new URL('../apps/web/src/components/admin/AdminSidebar.tsx', import.meta.url),
  'utf8',
);

test('the Withdraw tab sits in the admin sidebar under Money', () => {
  assert.ok(sidebar.includes('{ label: "Withdraw", href: "/admin/withdraw"'), 'sidebar has the Withdraw tab');
  const moneyAt = sidebar.indexOf('label: "Money"');
  const withdrawAt = sidebar.indexOf('{ label: "Withdraw", href: "/admin/withdraw"');
  const peopleAt = sidebar.indexOf('label: "People"');
  assert.ok(moneyAt > -1 && withdrawAt > moneyAt && withdrawAt < peopleAt, 'Withdraw lives in the Money group');
});

test('payout opens only on ready-for-disbursement money, via Paystack', () => {
  assert.ok(page.includes('/admin/payouts/readiness?merchant_id='), 'readiness checked per merchant first');
  assert.ok(page.includes('ready_minor'), 'ready amount drives the gate');
  assert.ok(page.includes('overReady'), 'amount above ready is blocked');
  assert.ok(page.includes('Pending, opens tomorrow'), 'today money opens tomorrow, stated plainly');
  assert.ok(page.includes('Create payout request'), 'creation is a request awaiting authorization');
  assert.ok(!/yebeck|blupay|mojopay/i.test(page), 'no removed gateway named');
});

test('the form posts same-origin with idempotency and pesewas amount', () => {
  assert.ok(page.includes('"/admin/payouts/paystack"'), 'posts to Paystack payout endpoint');
  assert.ok(page.includes('amount_minor: minor'), 'amount in pesewas');
  assert.ok(page.includes('Idempotency-Key'), 'idempotency key sent');
  assert.ok(!page.includes('API_BASE'), 'never uses the direct API base');
});

test('networks are the three Ghana MoMo networks', () => {
  assert.ok(page.includes('"MTN"'), 'MTN offered');
  assert.ok(page.includes('"TELECEL"'), 'Telecel offered');
  assert.ok(page.includes('"AIRTELTIGO"'), 'AirtelTigo offered under its API value');
});

test('ready balance is a live read, never a hardcoded figure', () => {
  assert.ok(page.includes('Check ready balance'), 'explicit readiness check');
  assert.ok(page.includes('No figure is shown until the backend answers'), 'no figure before backend answers');
  assert.ok(page.includes('Above the ready amount'), 'over-ready warning shown');
});
