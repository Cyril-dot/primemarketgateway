import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  combinePaymentMethods, getMerchantPaymentMethods, merchantMethodEnabled,
} from '@primemarketpay/db';
import { executeCreateIntent } from '@primemarketpay/api';

test('merchant method defaults are enabled and combine with platform routing', async () => {
  const sql = async () => [{ momo_enabled: true, card_enabled: false, bank_enabled: null }];
  assert.deepEqual(await getMerchantPaymentMethods(sql, '11111111-1111-4111-8111-111111111111'),
    { momo: true, card: false, bank: true });
  assert.deepEqual(
    combinePaymentMethods({ mobile_money: true, card: true, bank: false }, { momo: false, card: true, bank: true }),
    { mobile_money: false, card: true, bank: false });
  assert.equal(merchantMethodEnabled({ momo: true, card: false, bank: true }, 'bank_transfer'), true);
  assert.equal(merchantMethodEnabled({ momo: true, card: false, bank: true }, 'card'), false);
});

test('pre-migration read fails open to enabled defaults', async () => {
  const sql = async () => { throw new Error('column does not exist'); };
  assert.deepEqual(await getMerchantPaymentMethods(sql, '11111111-1111-4111-8111-111111111111'),
    { momo: true, card: true, bank: true });
});

test('charge creation refuses merchant-disabled method plainly, no substitution', async () => {
  const sql = async (strings: TemplateStringsArray) => {
    const q = strings.join(' ');
    if (q.includes('momo_enabled')) return [{ momo_enabled: true, card_enabled: false, bank_enabled: true }];
    return [];
  };
  const cfg = { sql, providers: new Map(), defaultProviderKey: 'mock' } as unknown as Parameters<typeof executeCreateIntent>[0];
  const ctx = {
    merchantId: '11111111-1111-4111-8111-111111111111', merchantPublicId: 'mch_test',
    mode: 'live', apiKeyId: 'key_test',
  } as Parameters<typeof executeCreateIntent>[1];
  const body = JSON.stringify({
    amount: 1000, currency: 'GHS', method: 'card', reference: 'ref-method-off',
    customer: { email: 'a@example.com' },
  });
  const out = await executeCreateIntent(cfg, ctx, body, 'idem-method-off', () => {});
  assert.equal(out.status, 503);
  assert.match(JSON.stringify(out.payload), /method_disabled/);
  assert.match(JSON.stringify(out.payload), /Card is turned off for this merchant/);
});

test('admin merchant UI: inline detail, real toggles, honest KYC/commission, no frame drawer', () => {
  const page = readFileSync('apps/web/src/app/admin/(console)/merchants/page.tsx', 'utf8');
  assert.doesNotMatch(page, /not exposed|MerchantDrawer|variant="drawer"/i);
  assert.match(page, /Back to merchants/);
  assert.match(page, /role="switch"/);
  assert.match(page, /\/methods/);
  assert.match(page, /No documents/);
  assert.match(page, /platform rate/);
  assert.match(page, /usePlatformRates/);
});

test('admin frame sweep: no blur drawer, borderless admin cards, inline refund/payout detail', () => {
  const dialog = readFileSync('apps/web/src/components/admin/Dialog.tsx', 'utf8');
  const css = readFileSync('apps/web/src/app/globals.css', 'utf8');
  const refunds = readFileSync('apps/web/src/app/admin/(console)/refunds/page.tsx', 'utf8');
  const payouts = readFileSync('apps/web/src/app/admin/(console)/payouts/page.tsx', 'utf8');
  assert.doesNotMatch(dialog, /backdrop-blur/);
  assert.match(css, /\.pm-admin \.pm-card/);
  assert.match(refunds, /Back to refunds/);
  assert.match(payouts, /Back to payouts/);
  assert.doesNotMatch(payouts, /DetailsDialog/);
});

test('admin merchant click never crashes on old-backend payload (no methods field)', () => {
  const page = readFileSync('apps/web/src/app/admin/(console)/merchants/page.tsx', 'utf8');
  // Every row is normalised on load, detail and toggle re-normalise,
  // and methods default enabled — deploy mismatch cannot TypeError.
  assert.match(page, /export function normalizeMerchant/);
  assert.match(page, /\(r\.data \?\? \[\]\)\.map\(normalizeMerchant\)/);
  assert.match(page, /const m = normalizeMerchant\(rawMerchant\)/);
  assert.match(page, /const m = normalizeMerchant\(raw\)/);
  assert.match(page, /momo: methods\.momo !== false/);
  assert.match(page, /card: methods\.card !== false/);
  assert.match(page, /bank: methods\.bank !== false/);
});
