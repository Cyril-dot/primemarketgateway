/**
 * Session resolver tests — SessionRepo.resolve() against a fake
 * SQL layer, with NO fake session object in between.
 *
 * Why this file exists: the merchant profile bug of 2026-10-13.
 * PATCH /v1/me/profile gated business-field saves on
 * subject.role, but resolve() never SELECTed merchant_users.role,
 * so every real merchant session carried role === undefined and
 * every save 403'd. The route tests passed because their fake
 * session supplied a role the real resolver never produced.
 *
 * The fake below simulates Postgres column selection honestly:
 * a row key is present ONLY when the query text selects that
 * column under that alias. Drop `mu.role AS merchant_role` from
 * the SELECT and the merchant test fails, exactly as production
 * behaved — a route-level fake can never catch that class.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SessionRepo } from '@primemarketpay/db';

const MERCHANT_USER_ID = '22222222-2222-4222-8222-222222222222';
const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_USER_ID = '33333333-3333-4333-8333-333333333333';

/** A stored sessions+users row, before column selection. */
interface StoredRow {
  merchant_user_id: string | null;
  admin_user_id: string | null;
  merchant_id: string | null;
  merchant_role: string | null;
  merchant_status: string | null;
  admin_role: string | null;
  disabled_at: string | null;
}

const ALIASES: Array<[needle: string, key: keyof StoredRow]> = [
  ['mu.merchant_id', 'merchant_id'],
  ['mu.role AS merchant_role', 'merchant_role'],
  ['m.status AS merchant_status', 'merchant_status'],
  ['au.role AS admin_role', 'admin_role'],
  ['au.disabled_at', 'disabled_at'],
];

function repoReturning(stored: StoredRow | null) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ..._values: any[]) => {
    if (!stored) return [];
    const q = strings.join(' ');
    const row: Record<string, string | null> = {
      merchant_user_id: stored.merchant_user_id,
      admin_user_id: stored.admin_user_id,
    };
    for (const [needle, key] of ALIASES) {
      if (q.includes(needle)) row[key] = stored[key];
    }
    return [row];
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new SessionRepo(sql as any);
}

const merchantRow: StoredRow = {
  merchant_user_id: MERCHANT_USER_ID,
  admin_user_id: null,
  merchant_id: MERCHANT_ID,
  merchant_role: 'owner',
  merchant_status: 'active',
  admin_role: null,
  disabled_at: null,
};

test('merchant session carries its role from merchant_users', async () => {
  const subject = await repoReturning(merchantRow).resolve('hash');
  assert.ok(subject);
  assert.equal(subject.kind, 'merchant');
  assert.equal(subject.userId, MERCHANT_USER_ID);
  assert.equal(subject.merchantId, MERCHANT_ID);
  assert.equal(subject.role, 'owner');
});

test('merchant session carries a non-owner role too', async () => {
  const subject = await repoReturning({ ...merchantRow, merchant_role: 'viewer' }).resolve('hash');
  assert.ok(subject);
  assert.equal(subject.role, 'viewer');
});

test('admin session carries its role from admin_users', async () => {
  const subject = await repoReturning({
    merchant_user_id: null,
    admin_user_id: ADMIN_USER_ID,
    merchant_id: null,
    merchant_role: null,
    merchant_status: null,
    admin_role: 'super_admin',
    disabled_at: null,
  }).resolve('hash');
  assert.ok(subject);
  assert.equal(subject.kind, 'admin');
  assert.equal(subject.role, 'super_admin');
});

test('suspended merchant session resolves to null', async () => {
  const subject = await repoReturning({ ...merchantRow, merchant_status: 'suspended' }).resolve('hash');
  assert.equal(subject, null);
});

test('unknown token resolves to null', async () => {
  const subject = await repoReturning(null).resolve('hash');
  assert.equal(subject, null);
});
