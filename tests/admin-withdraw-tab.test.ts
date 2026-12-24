/**
 * Admin Withdraw tab (owner order 2026-11-28).
 *
 * The admin console had no way to withdraw — POST /v1/admin/withdraw
 * was API-only. The tab is one spare form that posts to it through
 * the same-origin session rewrite. These are source-level checks:
 * the tab is a client component with no DOM harness in this suite.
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
  assert.ok(sidebar.includes('["Withdraw", "/admin/withdraw"]'), 'sidebar has the Withdraw tab');
  const moneyAt = sidebar.indexOf('label: "Money"');
  const withdrawAt = sidebar.indexOf('["Withdraw", "/admin/withdraw"]');
  const peopleAt = sidebar.indexOf('label: "People"');
  assert.ok(moneyAt > -1 && withdrawAt > moneyAt && withdrawAt < peopleAt, 'Withdraw lives in the Money group');
});

test('the form posts to the admin withdraw endpoint same-origin', () => {
  assert.ok(page.includes('api<WithdrawResult>("/admin/withdraw", {'), 'posts via the api() helper');
  assert.ok(page.includes('method: "POST"'), 'POSTs');
  assert.ok(!page.includes('primemarketpayweb-production'), 'never calls the Railway host directly');
  assert.ok(!page.includes('API_BASE'), 'never uses the direct API base');
  assert.ok(!page.includes('/me/'), 'admin console only — no merchant-side withdraw');
});

test('the amount is shaped to pesewas and the net shown equals the amount', () => {
  assert.ok(page.includes('function ghsToMinor'), 'a GH₵ → pesewas conversion exists');
  assert.ok(page.includes('amount_minor: minor'), 'the request carries amount_minor in pesewas');
  assert.ok(page.includes('is sent in full'), 'the page says the amount is sent in full');
  assert.ok(page.includes('no commission'), 'the page says no commission');
  assert.ok(page.includes('You withdraw {ghs(minor)}'), 'the preview shows the entered amount as the sent amount');
});

test('a fresh Idempotency-Key rides every submit and the button is disabled while sending', () => {
  assert.ok(page.includes('"Idempotency-Key": crypto.randomUUID()'), 'idempotency key sent');
  assert.ok(page.includes('disabled={submitting}'), 'button disabled while the request is in flight');
  assert.ok(page.includes('if (submitting) return;'), 'a second submit while sending is a no-op');
});

test('networks are the three Ghana MoMo networks the endpoint accepts', () => {
  assert.ok(page.includes('"MTN"'), 'MTN offered');
  assert.ok(page.includes('"TELECEL"'), 'Telecel offered');
  assert.ok(page.includes('"AIRTELTIGO"'), 'AirtelTigo offered under its API value');
});

test('a 409 migration_required reads as the migration message, not a bug', () => {
  assert.ok(page.includes('e.code === "migration_required"'), 'the 409 code is mapped');
  assert.ok(
    page.includes('Migration 041 has not been run yet — withdrawals are unavailable until it is run.'),
    'the migration message is shown',
  );
});

test('insufficient float and forbidden roles surface plainly', () => {
  assert.ok(page.includes('e.status === 403'), 'a 403 is mapped');
  assert.ok(page.includes('Only finance and owner accounts can withdraw.'), 'the role note is shown');
  assert.ok(page.includes('api("/admin/payouts")'), 'the role is probed from the payouts list on mount');
});

test('the result shows the actual amount sent, the masked destination and the provider ref', () => {
  assert.ok(page.includes('ghs(result.net_minor)'), 'the actual amount sent is shown');
  assert.ok(page.includes('result.destination.account'), 'the destination is shown');
  assert.ok(page.includes('result.provider_ref'), 'the provider ref is shown');
});

/* ---- live balance card (owner order 2026-11-28) ----
 * The balance sits on the RIGHT of the form — two columns on
 * desktop, stacked below the form on phones — and is a live
 * read from GET /v1/admin/balance, never a baked-in figure. */

test('the balance card sits beside the form on desktop and stacks below it on phones', () => {
  assert.ok(page.includes('lg:grid-cols-[minmax(0,560px)_320px]'), 'two columns on desktop: form left, balance right');
  assert.ok(page.includes('<aside'), 'the balance is a card beside the form, not a banner on top');
  assert.ok(page.includes('Available balance'), 'the card is labelled');
  const gridAt = page.indexOf('lg:grid-cols-[minmax(0,560px)_320px]');
  const asideAt = page.indexOf('<aside');
  assert.ok(gridAt > -1 && asideAt > gridAt, 'the card sits in the right column of the same grid');
});

test('the balance comes from a live read, never a hardcoded figure', () => {
  assert.ok(page.includes('api<{ available_minor: number }>("/admin/balance")'), 'a live read on the balance endpoint');
  assert.ok(!page.includes('14956') && !page.includes('14,956'), 'no demo balance is baked into the page');
  assert.ok(page.includes('loadBalance()'), 'the read is a function that runs again on demand');
});

test('an unreadable balance shows unavailable and never a stale number', () => {
  assert.ok(page.includes('Balance unavailable — could not reach Yebeck.'), 'the unavailable state is shown');
  assert.ok(page.includes('setBalance("unavailable")'), 'a failed read clears the balance, even after an earlier success');
});

test('an amount above the shown balance warns before submit', () => {
  assert.ok(page.includes('More than the available balance — the withdrawal will be refused.'), 'the over-balance warning is shown');
  assert.ok(page.includes('overBalance'), 'the warning is driven by the live balance');
});

test('the balance re-reads after a successful withdrawal, and a Refresh button re-reads it on demand', () => {
  const successAt = page.indexOf('setResult(r);');
  const reloadAt = page.indexOf('void loadBalance();', successAt);
  assert.ok(successAt > -1 && reloadAt > successAt, 'the balance is re-read once the withdrawal lands');
  assert.ok(page.includes('Refresh'), 'a Refresh control exists on the balance card');
  assert.ok(page.includes('disabled={balanceLoading}'), 'refresh is disabled while a read is in flight');
});
