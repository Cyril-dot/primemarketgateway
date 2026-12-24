/**
 * Phone-number initiation blockade (migration 021, owner decision
 * 2026-10-08; limit raised 2 → 3 on 2026-10-17, 3 → 5 on 2026-10-18): FAIL_LIMIT failed
 * initiations in a row → 1-hour block; a repeat blockade → 24 hours;
 * a success resets the streak; the merchant is notified when a
 * block lands.
 *
 * The guard module talks to Postgres through a tagged-template sql
 * function; this fake implements just the module's four statements
 * against an in-memory map, with the same semantics the SQL carries
 * (streak increment, block imposition with the offence-based hours,
 * streak reset).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FAIL_LIMIT,
  IN_FLIGHT_WINDOW_MINUTES,
  getInFlightInitiation,
  getPhoneBlock,
  normaliseGhPhone,
  phoneBlockadePrefix,
  recordChargeFailure,
  recordChargeResolution,
  recordChargeSuccess,
  recordInitiationFailure,
  recordInitiationSuccess,
  type PhoneBlockInfo,
} from '@primemarketpay/api';

interface GuardRow {
  consecutive_failures: number;
  offences: number;
  blocked_until: Date | null;
}

function fakeSql() {
  const rows = new Map<string, GuardRow>();
  const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(' ');
    if (text.includes('information_schema')) return [{ ok: 1 }];
    const phone = String(values[0]);
    if (text.includes('INSERT INTO phone_initiation_guards')) {
      const row = rows.get(phone) ?? { consecutive_failures: 0, offences: 0, blocked_until: null };
      row.consecutive_failures += 1;
      rows.set(phone, row);
      return [{ consecutive_failures: row.consecutive_failures, offences: row.offences, blocked_until: row.blocked_until }];
    }
    if (text.includes('offences = offences + 1')) {
      // The module passes the block length as a bound 'N hour(s)'
      // interval parameter and the phone as the last value.
      const interval = values.map(String).find((v) => /^\d+ hours?$/.test(v)) ?? '1 hour';
      const phoneValue = String(values[values.length - 1]);
      const row = rows.get(phoneValue);
      if (!row) return [];
      row.offences += 1;
      row.consecutive_failures = 0;
      const hours = Number(interval.split(' ')[0]);
      row.blocked_until = new Date(Date.now() + hours * 3_600_000);
      return [{ offences: row.offences, blocked_until: row.blocked_until }];
    }
    if (text.includes('SET consecutive_failures = 0')) {
      const row = rows.get(phone);
      if (row) row.consecutive_failures = 0;
      return [];
    }
    if (text.includes('SELECT offences, blocked_until')) {
      const row = rows.get(phone);
      return row ? [{ offences: row.offences, blocked_until: row.blocked_until }] : [];
    }
    throw new Error(`fakeSql: unhandled statement: ${text.slice(0, 80)}`);
  };
  return { sql: sql as never, rows };
}

const PHONE = '233244123456';

test('normaliseGhPhone unifies local, +233 and 233 forms and rejects junk', () => {
  assert.equal(normaliseGhPhone('0244123456'), PHONE);
  assert.equal(normaliseGhPhone('+233244123456'), PHONE);
  assert.equal(normaliseGhPhone('233244123456'), PHONE);
  assert.equal(normaliseGhPhone('244 123 456'), PHONE);
  assert.equal(normaliseGhPhone(''), null);
  assert.equal(normaliseGhPhone(undefined), null);
  assert.equal(normaliseGhPhone('12'), null);
});

test('three failed initiations in a row block the number for 1 hour and notify once', async () => {
  const { sql } = fakeSql();
  const notices: PhoneBlockInfo[] = [];
  const notify = (info: PhoneBlockInfo) => { notices.push(info); };

  for (let i = 0; i < FAIL_LIMIT - 1; i++) {
    assert.equal(await recordInitiationFailure(sql, PHONE, notify), null);
  }
  assert.equal(await getPhoneBlock(sql, PHONE), null);

  const second = await recordInitiationFailure(sql, PHONE, notify);
  assert.ok(second);
  assert.equal(second.offences, 1);
  assert.equal(second.hours, 1);
  assert.ok(second.blockedUntil.getTime() > Date.now());
  assert.ok(second.blockedUntil.getTime() <= Date.now() + 3_600_000);
  assert.equal(notices.length, 1);

  const active = await getPhoneBlock(sql, PHONE);
  assert.ok(active);
  assert.equal(active.offences, 1);
});

test('a second blockade lasts 24 hours', async () => {
  const { sql, rows } = fakeSql();
  const notices: PhoneBlockInfo[] = [];
  const notify = (info: PhoneBlockInfo) => { notices.push(info); };

  for (let i = 0; i < FAIL_LIMIT; i++) await recordInitiationFailure(sql, PHONE, notify);
  // First block expires. Rows are keyed by prefix (migration 025).
  rows.get(phoneBlockadePrefix(PHONE))!.blocked_until = new Date(Date.now() - 1_000);
  assert.equal(await getPhoneBlock(sql, PHONE), null);

  for (let i = 0; i < FAIL_LIMIT - 1; i++) {
    assert.equal(await recordInitiationFailure(sql, PHONE, notify), null);
  }
  const second = await recordInitiationFailure(sql, PHONE, notify);
  assert.ok(second);
  assert.equal(second.offences, 2);
  assert.equal(second.hours, 24);
  assert.ok(second.blockedUntil.getTime() > Date.now() + 23 * 3_600_000);
  assert.equal(notices.length, 2);
});

test('a successful initiation resets the streak', async () => {
  const { sql } = fakeSql();
  await recordInitiationFailure(sql, PHONE);
  await recordInitiationSuccess(sql, PHONE);
  for (let i = 0; i < FAIL_LIMIT - 1; i++) {
    assert.equal(await recordInitiationFailure(sql, PHONE), null);
  }
  assert.equal(await getPhoneBlock(sql, PHONE), null);
  const tripping = await recordInitiationFailure(sql, PHONE);
  assert.ok(tripping);
  assert.equal(tripping.hours, 1);
});

test('the guard fails open without a database handle', async () => {
  assert.equal(await getPhoneBlock(undefined, PHONE), null);
  assert.equal(await recordInitiationFailure(undefined, PHONE), null);
  await recordInitiationSuccess(undefined, PHONE);
});

/* Prefix keying (owner decision, 2026-10-16; migration 025): the
   blockade is kept per first-6-digits prefix — the local 0… form's
   first 6 — so numbers that differ only in their ending share one
   streak and one blockade. */

test('phoneBlockadePrefix takes the first 6 digits of the local form', () => {
  // canonical 233536600886 = local 0536600886 → local first 6 = 053660.
  assert.equal(phoneBlockadePrefix('233536600886'), '23353660');
  assert.equal(phoneBlockadePrefix('233244123456'), '23324412');
  assert.equal(phoneBlockadePrefix(normaliseGhPhone('0536600886')!), '23353660');
  // A different ending under the same prefix maps to the same key;
  // a different 6th local digit does not.
  assert.equal(phoneBlockadePrefix('233536609999'), '23353660');
  assert.notEqual(phoneBlockadePrefix('233536610000'), '23353660');
  // Non-Ghana numbers key on their first 6 digits.
  assert.equal(phoneBlockadePrefix('15551234567'), '155512');
});

test('failures from different numbers sharing a prefix add up to one blockade', async () => {
  const { sql } = fakeSql();
  const a = '233536600886';
  const b = '233536601111'; // same first 6 local digits, different ending
  const c = '233536609999'; // never failed itself
  const other = '233536610000'; // different prefix (local 053661…)

  const nums = [a, b];
  for (let i = 0; i < FAIL_LIMIT - 1; i++) {
    assert.equal(await recordInitiationFailure(sql, nums[i % 2]!), null);
  }
  const tripped = await recordInitiationFailure(sql, a);
  assert.ok(tripped);
  assert.equal(tripped.offences, 1);
  assert.equal(tripped.hours, 1);

  // The blockade covers the whole prefix, not just the failing numbers.
  const blockForC = await getPhoneBlock(sql, c);
  assert.ok(blockForC);
  assert.equal(blockForC.offences, 1);
  assert.ok(await getPhoneBlock(sql, a));
  assert.ok(await getPhoneBlock(sql, b));
  // A number outside the prefix is untouched.
  assert.equal(await getPhoneBlock(sql, other), null);
});

test('a success from any number in the prefix resets the shared streak', async () => {
  const { sql } = fakeSql();
  const a = '233536600886';
  const b = '233536601111';
  await recordInitiationFailure(sql, a);
  await recordInitiationSuccess(sql, b);
  for (let i = 0; i < FAIL_LIMIT - 1; i++) {
    assert.equal(await recordInitiationFailure(sql, a), null);
  }
  assert.equal(await getPhoneBlock(sql, a), null);
  assert.ok(await recordInitiationFailure(sql, b));
});

/* Post-acceptance failures (owner decision, 2026-10-17): a charge
   that was accepted and later resolves failed/expired strikes the
   same prefix pool as a refused initiation, and only a SUCCEEDED
   charge resets the streak — acceptance alone no longer does. */

test('charge failures from different numbers sharing a prefix add up to one blockade', async () => {
  const { sql } = fakeSql();
  const a = '233558781192'; // local 0558781192 — the 2026-10-17 sweep range
  const b = '233558781194';
  const c = '233558789999'; // never failed itself

  const nums = [a, b];
  for (let i = 0; i < FAIL_LIMIT - 1; i++) {
    assert.equal(await recordChargeFailure(sql, nums[i % 2]!), null);
  }
  const tripped = await recordChargeFailure(sql, a);
  assert.ok(tripped);
  assert.equal(tripped.offences, 1);
  assert.equal(tripped.hours, 1);
  assert.ok(await getPhoneBlock(sql, c));
});

test('refused initiations and charge failures share one streak', async () => {
  const { sql } = fakeSql();
  const a = '233558781192';
  for (let i = 0; i < FAIL_LIMIT - 1; i++) {
    assert.equal(i % 2 === 0
      ? await recordInitiationFailure(sql, a)
      : await recordChargeFailure(sql, a), null);
  }
  const tripped = await recordChargeFailure(sql, a);
  assert.ok(tripped);
  assert.equal(tripped.offences, 1);
});

test('a succeeded charge resets the streak; a bare acceptance would not', async () => {
  const { sql } = fakeSql();
  const a = '233558781192';
  await recordChargeFailure(sql, a);
  await recordChargeSuccess(sql, a);
  for (let i = 0; i < FAIL_LIMIT - 1; i++) {
    assert.equal(await recordChargeFailure(sql, a), null);
  }
  assert.equal(await getPhoneBlock(sql, a), null);
  assert.ok(await recordChargeFailure(sql, a));
});

/* recordChargeResolution: the worker-facing feed. The fake answers
   the module's charge→intent number lookup with a fixed msisdn and
   delegates everything else to the guard fake. */
function resolutionFake(msisdn: string) {
  const base = fakeSql();
  const baseSql = base.sql as unknown as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    // The module selects `pi.customer_msisdn AS msisdn` — the row key
    // is the alias, exactly as Postgres would return it.
    if (strings.join(' ').includes('customer_msisdn')) return [{ msisdn }];
    return baseSql(strings, ...values);
  };
  return { sql: sql as never, rows: base.rows };
}

test('recordChargeResolution strikes by charge id and notifies the charge merchant on blockade', async () => {
  const { sql } = resolutionFake('0558781192');
  const notices: Array<{ merchantId: string; info: PhoneBlockInfo }> = [];
  const notifyMerchant = (merchantId: string, info: PhoneBlockInfo) => { notices.push({ merchantId, info }); };

  for (let i = 0; i < FAIL_LIMIT - 1; i++) {
    await recordChargeResolution(sql, `charge-${i + 1}`, 'merchant-1', i % 2 === 0 ? 'failed' : 'expired', notifyMerchant);
    assert.equal(notices.length, 0);
    assert.equal(await getPhoneBlock(sql, '233558781192'), null);
  }

  await recordChargeResolution(sql, 'charge-trip', 'merchant-1', 'failed', notifyMerchant);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.merchantId, 'merchant-1');
  assert.equal(notices[0]!.info.hours, 1);
  // The blockade covers the whole prefix, not just the resolved number.
  assert.ok(await getPhoneBlock(sql, '233558780000'));
});

test('recordChargeResolution on succeeded resets the streak', async () => {
  const { sql } = resolutionFake('0558781192');
  await recordChargeResolution(sql, 'charge-1', 'merchant-1', 'failed');
  await recordChargeResolution(sql, 'charge-2', 'merchant-1', 'succeeded');
  for (let i = 0; i < FAIL_LIMIT - 1; i++) {
    await recordChargeResolution(sql, `charge-f${i}`, 'merchant-1', 'failed');
  }
  assert.equal(await getPhoneBlock(sql, '233558781192'), null);
  await recordChargeResolution(sql, 'charge-trip', 'merchant-1', 'failed');
  assert.ok(await getPhoneBlock(sql, '233558781192'));
});

test('recordChargeResolution fails open without a database handle', async () => {
  await recordChargeResolution(undefined, 'charge-1', 'merchant-1', 'failed');
  await recordChargeResolution(undefined, 'charge-1', 'merchant-1', 'succeeded');
});

/* In-flight wait period: the fake returns the rows the SQL would —
   the module's own job is the retry maths (start + window), the
   stale-row belt check, and carrying the in-flight intent's identity
   through for the 429 reattach. Rows default to a requires_action
   intent owned by merchant-1; pass a partial row to override. */
interface IntentRowLike {
  created_at: Date;
  public_id?: string;
  status?: string;
  merchant_id?: string;
  client_secret?: string | null;
}

function intentsFake(rows: Array<Date | IntentRowLike>) {
  const sql = async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    const text = strings.join(' ');
    if (text.includes('FROM payment_intents')) {
      return rows.map((r) => {
        const row: IntentRowLike = r instanceof Date ? { created_at: r } : r;
        return {
          public_id: 'pi_inflight1',
          status: 'requires_action',
          merchant_id: 'merchant-1',
          client_secret: 'cs_inflight',
          ...row,
        };
      });
    }
    throw new Error(`intentsFake: unhandled statement: ${text.slice(0, 80)}`);
  };
  return sql as never;
}

test('an in-flight payment makes the number wait out the window, and names the intent', async () => {
  const started = new Date(Date.now() - 3 * 60_000);
  const info = await getInFlightInitiation(intentsFake([started]), PHONE);
  assert.ok(info);
  assert.equal(info.retryAt.getTime(), started.getTime() + IN_FLIGHT_WINDOW_MINUTES * 60_000);
  const remaining = IN_FLIGHT_WINDOW_MINUTES - 3;
  assert.ok(info.retryAfterSeconds > (remaining - 1) * 60 && info.retryAfterSeconds <= remaining * 60);
  // The 429 reattach rides on these: which intent, in what state,
  // owned by whom, with which checkout credential.
  assert.equal(info.intentPublicId, 'pi_inflight1');
  assert.equal(info.intentStatus, 'requires_action');
  assert.equal(info.intentMerchantId, 'merchant-1');
  assert.equal(info.intentClientSecret, 'cs_inflight');
});

test('the window is 10 minutes: 5 minutes in, still locked', async () => {
  // Owner order 2026-11-10 reverted the 60-minute window to 10.
  // This RE-OPENS the prompt-stacking hole the 60-minute window
  // closed on 2026-10-20: the telco prompt stays approvable for an
  // hour, so a retry in minutes 10–60 mints a sibling prompt. That
  // is his explicit call, recorded here so nobody "fixes" it back
  // silently. Inside the 10 minutes the number must still be locked.
  assert.equal(IN_FLIGHT_WINDOW_MINUTES, 10);
  const started = new Date(Date.now() - 5 * 60_000);
  const info = await getInFlightInitiation(intentsFake([started]), PHONE);
  assert.ok(info);
  assert.ok(info.retryAfterSeconds > 4 * 60 && info.retryAfterSeconds <= 5 * 60);
});

test('no in-flight payment — or one older than the window — lets the number initiate', async () => {
  assert.equal(await getInFlightInitiation(intentsFake([]), PHONE), null);
  const stale = new Date(Date.now() - (IN_FLIGHT_WINDOW_MINUTES + 1) * 60_000);
  assert.equal(await getInFlightInitiation(intentsFake([stale]), PHONE), null);
});

test('the in-flight lookup fails open without a database handle', async () => {
  assert.equal(await getInFlightInitiation(undefined, PHONE), null);
});
