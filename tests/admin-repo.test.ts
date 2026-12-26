/**
 * Admin merchant writes addressed by public_id (mch_…).
 *
 * The admin console builds its URLs from the merchant's public_id —
 * that is what the list returns and what the detail page carries —
 * but AdminRepo's write methods originally fed the segment straight
 * into `WHERE id = $x::uuid`. A public_id is not a UUID, so Postgres
 * rejected the cast and every dashboard Suspend (and Reject /
 * Reinstate / fee write) answered 500, while the read endpoints —
 * which look up by public_id — worked fine. The repo now resolves
 * either form to the internal id first; these tests pin that, with
 * the internal-UUID form kept working for existing callers.
 *
 * The fake implements just the statements the touched methods issue,
 * against an in-memory merchant map.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AdminRepo } from '@primemarketpay/db';

const INTERNAL_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const PUBLIC_ID = 'mch_1438207195';
const ADMIN_ID = '11111111-2222-3333-4444-555555555555';

interface MerchantRow {
  publicId: string;
  legalName: string;
  /** The name customers know; the one the owner searches by. */
  tradingName: string | null;
  /** Dashboard login email (merchant_users). */
  email: string;
  /** KYB owner's phone, stored in 233 form (business_owners). */
  ownerPhone: string;
  /** MoMo number payouts go to (payouts.destination_account). */
  payoutNumber: string;
  status: string;
  feeAkwaPayBpsOverride: number | null;
  feeReserveBpsOverride: number | null;
  customerFeeBpsOverride: number | null;
  methods: { momo: boolean; card: boolean; bank: boolean };
  sessionsRevoked: boolean;
}

function fakeAdminSql() {
  const merchants = new Map<string, MerchantRow>([
    [INTERNAL_ID, {
      publicId: PUBLIC_ID, legalName: 'Test Merchant', tradingName: 'Seven Up',
      email: 'ops@sevenup.example', ownerPhone: '233536064739',
      payoutNumber: '0551878331', status: 'active',
      feeAkwaPayBpsOverride: null, feeReserveBpsOverride: null, customerFeeBpsOverride: null,
      methods: { momo: true, card: true, bank: true },
      sessionsRevoked: false,
    }],
  ]);
  const audits: Array<{ merchantId: string; action: string }> = [];

  const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(' ');
    if (text.includes('SELECT id FROM merchants WHERE public_id')) {
      const publicId = String(values[0]);
      for (const [id, m] of merchants) {
        if (m.publicId === publicId) return [{ id }];
      }
      return [];
    }
    // The merchant list itself: one canned row carrying every field
    // the mapper reads. Must sit above the kyb_documents branch —
    // the list query embeds that subquery. Applies the search filter
    // the real query applies: the search term is the bound string
    // repeated across the ILIKE/EXISTS branches (8x — status only
    // appears twice), and the 9-digit value is its last-9 form.
    if (text.includes('FROM merchants m')) {
      const m = merchants.get(INTERNAL_ID)!;
      const counts = new Map<string, number>();
      for (const v of values) {
        if (typeof v === 'string' && v) counts.set(v, (counts.get(v) ?? 0) + 1);
      }
      let search: string | null = null;
      for (const [v, n] of counts) if (n >= 3) search = v;
      const digits9 = [...counts.keys()].find((v) => /^\d{9}$/.test(v)) ?? null;
      if (search) {
        const hay = (s: string | null) => (s ?? '').toLowerCase();
        const last9 = (s: string) => s.replace(/\D/g, '').slice(-9);
        const term = search.toLowerCase();
        const hit =
          hay(m.legalName).includes(term) ||
          hay(m.tradingName).includes(term) ||
          hay(PUBLIC_ID).includes(term) ||
          hay(m.email).includes(term) ||
          hay(m.ownerPhone).includes(term) ||
          hay(m.payoutNumber).includes(term) ||
          (digits9 !== null && (last9(m.ownerPhone) === digits9 || last9(m.payoutNumber) === digits9));
        if (!hit) return [];
      }
      return [{
        id: INTERNAL_ID, public_id: PUBLIC_ID, legal_name: m.legalName,
        trading_name: m.tradingName, status: m.status, created_at: '2026-11-11T00:00:00.000Z',
        fee_akwapay_bps_override: m.feeAkwaPayBpsOverride,
        fee_reserve_bps_override: m.feeReserveBpsOverride,
        customer_fee_bps: m.customerFeeBpsOverride,
        momo_enabled: m.methods.momo, card_enabled: m.methods.card, bank_enabled: m.methods.bank,
        uploaded: '0', approved: '0', payable: '0', live_charges: '0',
      }];
    }
    if (text.includes('INSERT INTO audit_log')) {
      audits.push({ merchantId: String(values[0]), action: String(values[2]) });
      return [];
    }
    if (text.includes('UPDATE sessions')) {
      const m = merchants.get(String(values[values.length - 1]));
      if (m) m.sessionsRevoked = true;
      return [];
    }
    if (text.includes("status = 'suspended'::merchant_status")) {
      const m = merchants.get(String(values[values.length - 1]));
      if (m) m.status = 'suspended';
      return [];
    }
    if (text.includes('suspended_at = NULL')) {
      const m = merchants.get(String(values[values.length - 1]));
      if (m) m.status = 'active';
      return [];
    }
    if (text.includes("status = 'kyb_rejected'")) {
      const m = merchants.get(String(values[values.length - 1]));
      if (m) m.status = 'kyb_rejected';
      return [];
    }
    if (text.includes('FROM kyb_documents')) {
      return [{ uploaded: '1', reviewed: '1' }];
    }
    if (text.includes('kyb_reviewed_at')) {
      const m = merchants.get(String(values[values.length - 1]));
      if (m) m.status = 'active';
      return [];
    }
    if (text.includes('SELECT fee_akwapay_bps_override')) {
      const m = merchants.get(String(values[0]));
      return m ? [{
        fee_akwapay_bps_override: m.feeAkwaPayBpsOverride,
        fee_reserve_bps_override: m.feeReserveBpsOverride,
        customer_fee_bps: m.customerFeeBpsOverride,
      }] : [];
    }
    if (text.includes('SELECT momo_enabled')) {
      const m = merchants.get(String(values[0]));
      return m ? [{ momo_enabled: m.methods.momo, card_enabled: m.methods.card, bank_enabled: m.methods.bank }] : [];
    }
    if (text.includes('SET momo_enabled')) {
      const m = merchants.get(String(values[values.length - 1]));
      if (m) m.methods = { momo: values[0] as boolean, card: values[1] as boolean, bank: values[2] as boolean };
      return [];
    }
    if (text.includes('SET fee_akwapay_bps_override')) {
      const m = merchants.get(String(values[values.length - 1]));
      if (m) {
        m.feeAkwaPayBpsOverride = values[0] as number | null;
        m.feeReserveBpsOverride = values[1] as number | null;
        m.customerFeeBpsOverride = values[2] as number | null;
      }
      return [];
    }
    throw new Error(`fakeAdminSql: unhandled statement: ${text.slice(0, 80)}`);
  };

  return { sql: sql as never, merchants, audits };
}

test('suspend by public_id suspends, revokes sessions and audits the internal id', async () => {
  const { sql, merchants, audits } = fakeAdminSql();
  const repo = new AdminRepo(sql);

  const ok = await repo.suspendMerchant(PUBLIC_ID, ADMIN_ID, 'Enumeration probing');
  assert.equal(ok, true);

  const m = merchants.get(INTERNAL_ID)!;
  assert.equal(m.status, 'suspended');
  assert.equal(m.sessionsRevoked, true);
  assert.deepEqual(audits, [{ merchantId: INTERNAL_ID, action: 'merchant.suspended' }]);
});

test('suspend by internal UUID still works (existing callers)', async () => {
  const { sql, merchants } = fakeAdminSql();
  const repo = new AdminRepo(sql);
  assert.equal(await repo.suspendMerchant(INTERNAL_ID, ADMIN_ID, 'reason'), true);
  assert.equal(merchants.get(INTERNAL_ID)!.status, 'suspended');
});

test('suspending an unknown merchant reports false and touches nothing', async () => {
  const { sql, merchants, audits } = fakeAdminSql();
  const repo = new AdminRepo(sql);
  assert.equal(await repo.suspendMerchant('mch_doesnotexist', ADMIN_ID, 'reason'), false);
  assert.equal(merchants.get(INTERNAL_ID)!.status, 'active');
  assert.equal(audits.length, 0);
});

test('reinstate by public_id restores the merchant', async () => {
  const { sql, merchants, audits } = fakeAdminSql();
  const repo = new AdminRepo(sql);
  await repo.suspendMerchant(PUBLIC_ID, ADMIN_ID, 'reason');
  assert.equal(await repo.reinstateMerchant(PUBLIC_ID, ADMIN_ID, 'cleared'), true);
  assert.equal(merchants.get(INTERNAL_ID)!.status, 'active');
  assert.equal(audits[audits.length - 1].action, 'merchant.reinstated');
  assert.equal(await repo.reinstateMerchant('mch_doesnotexist', ADMIN_ID, ''), false);
});

test('reject and approve resolve the public_id too', async () => {
  const { sql, merchants } = fakeAdminSql();
  const repo = new AdminRepo(sql);
  assert.equal(await repo.rejectKyb(PUBLIC_ID, ADMIN_ID, 'bad documents'), true);
  assert.equal(merchants.get(INTERNAL_ID)!.status, 'kyb_rejected');
  assert.equal(await repo.rejectKyb('mch_doesnotexist', ADMIN_ID, 'x'), false);

  const approved = await repo.approveKyb(PUBLIC_ID, ADMIN_ID, {
    dailyCapMinor: 1_000_000n, perTxnMaxMinor: 50_000n, reserveBps: 500, settlementDays: 1,
  });
  assert.equal(approved.ok, true);
  const missing = await repo.approveKyb('mch_doesnotexist', ADMIN_ID, {
    dailyCapMinor: 1_000_000n, perTxnMaxMinor: 50_000n, reserveBps: 500, settlementDays: 1,
  });
  assert.equal(missing.ok, false);
});

test('fee overrides resolve the public_id too', async () => {
  const { sql, merchants } = fakeAdminSql();
  const repo = new AdminRepo(sql);
  const updated = await repo.updateMerchantFees(PUBLIC_ID, ADMIN_ID, { feeBps: 500 });
  assert.deepEqual(updated, { feeAkwaPayBpsOverride: 500, feeReserveBpsOverride: null, customerFeeBpsOverride: null });
  assert.equal(merchants.get(INTERNAL_ID)!.feeAkwaPayBpsOverride, 500);
  const cust = await repo.updateMerchantFees(PUBLIC_ID, ADMIN_ID, { customerFeeBps: 500 });
  assert.equal(cust?.customerFeeBpsOverride, 500, 'per-merchant customer fee saved');
  assert.equal(cust?.feeAkwaPayBpsOverride, 500, 'withdrawal override untouched');
  const cleared = await repo.updateMerchantFees(PUBLIC_ID, ADMIN_ID, { customerFeeBps: null });
  assert.equal(cleared?.customerFeeBpsOverride, null, 'clear returns to platform default');
  assert.equal(await repo.updateMerchantFees('mch_doesnotexist', ADMIN_ID, { feeBps: 500 }), null);
});

/* ---- merchant search across fields (owner order 2026-11-11) ---- */

test('merchant search matches the trading name, not just the legal name', async () => {
  const { sql } = fakeAdminSql();
  const repo = new AdminRepo(sql);
  const [row] = await repo.listMerchants({ search: 'seven' });
  assert.equal(row.publicId, PUBLIC_ID);
  assert.equal(row.tradingName, 'Seven Up');
});

test('merchant search matches the login email', async () => {
  const { sql } = fakeAdminSql();
  const repo = new AdminRepo(sql);
  const [row] = await repo.listMerchants({ search: 'ops@sevenup' });
  assert.equal(row.publicId, PUBLIC_ID);
});

test('merchant search matches a phone typed in local form when stored in 233 form', async () => {
  const { sql } = fakeAdminSql();
  const repo = new AdminRepo(sql);
  const [row] = await repo.listMerchants({ search: '0536064739' });
  assert.equal(row.publicId, PUBLIC_ID);
});

test('merchant search matches the payout MoMo number', async () => {
  const { sql } = fakeAdminSql();
  const repo = new AdminRepo(sql);
  const [row] = await repo.listMerchants({ search: '0551878331' });
  assert.equal(row.publicId, PUBLIC_ID);
});

test('merchant search with no match returns nothing', async () => {
  const { sql } = fakeAdminSql();
  const repo = new AdminRepo(sql);
  assert.deepEqual(await repo.listMerchants({ search: 'zzz-no-such-merchant' }), []);
});

test('merchant methods default enabled, toggle persists and audits', async () => {
  const { sql, merchants, audits } = fakeAdminSql();
  const repo = new AdminRepo(sql);
  const [row] = await repo.listMerchants({});
  assert.deepEqual(row.methods, { momo: true, card: true, bank: true });
  assert.deepEqual(await repo.updateMerchantMethods(PUBLIC_ID, ADMIN_ID, { card: false }),
    { momo: true, card: false, bank: true });
  assert.equal(merchants.get(INTERNAL_ID)!.methods.card, false);
  assert.equal(audits[audits.length - 1].action, 'merchant.methods_updated');
  assert.equal(await repo.updateMerchantMethods('mch_doesnotexist', ADMIN_ID, { card: true }), null);
});
