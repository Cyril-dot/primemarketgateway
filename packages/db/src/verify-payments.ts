/**
 * Live verification of the payments schema.
 *
 * Same idea as verify.ts: the constraints that matter here only exist in
 * Postgres, so the only way to know they work is to try to violate them.
 *
 * The one to watch is the status transition trigger. Every payment system has
 * a state machine written down somewhere; the question is whether the database
 * enforces it or whether it is merely a diagram in a doc while some retry path
 * quietly moves a charge from `unknown` back to `processing` and re-issues it.
 *
 * Writes to mode='test' only. Safe to re-run.
 *
 *   npm run verify:payments
 */

import { neon } from '@neondatabase/serverless';
import { randomUUID } from 'node:crypto';
import { pooledUrl, describeConnection } from './env.js';

let failures = 0;

function check(label: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

const MERCHANT_ID = '00000000-0000-4000-8000-00000000ac01';

export async function verifyPayments(databaseUrl: string): Promise<number> {
  const sql = neon(databaseUrl);

  console.log('\n[1] Schema\n');

  const tables = (await sql`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  `) as unknown as Array<{ tablename: string }>;
  const names = tables.map((t) => t.tablename);

  for (const t of ['payment_intents', 'charges', 'provider_attempts', 'raw_callbacks', 'idempotency_keys']) {
    check(`table ${t}`, names.includes(t));
  }

  await sql`
    INSERT INTO merchants (id, public_id, legal_name, status)
    VALUES (${MERCHANT_ID}::uuid, 'mch_verify001', 'Verification Merchant', 'active')
    ON CONFLICT (id) DO NOTHING
  `;

  console.log('\n[2] Creating an intent and a charge\n');

  const runId = randomUUID().slice(0, 8);
  const intentId = randomUUID();
  const chargeId = randomUUID();

  await sql`
    INSERT INTO payment_intents (id, public_id, merchant_id, mode, amount_minor, currency, reference, description, method, network, customer_msisdn, status)
    VALUES (${intentId}::uuid, ${'pi_' + runId}, ${MERCHANT_ID}::uuid, 'test'::api_mode,
            100000, 'GHS', ${'order-' + runId}, 'Verification order',
            'mobile_money'::payment_method, 'MTN'::mno_network, '233244123456', 'created'::payment_status)
  `;

  await sql`
    INSERT INTO charges (id, public_id, intent_id, merchant_id, mode, amount_minor, currency, status)
    VALUES (${chargeId}::uuid, ${'chg_' + runId}, ${intentId}::uuid, ${MERCHANT_ID}::uuid,
            'test'::api_mode, 100000, 'GHS', 'created'::payment_status)
  `;

  check('intent and charge created', true);

  console.log('\n[3] Amounts are integers, and positive\n');

  let zeroRejected = false;
  try {
    await sql`
      INSERT INTO payment_intents (id, public_id, merchant_id, mode, amount_minor, currency, reference, method, network)
      VALUES (${randomUUID()}::uuid, ${'pi_zero_' + runId}, ${MERCHANT_ID}::uuid, 'test'::api_mode,
              0, 'GHS', ${'order-zero-' + runId}, 'mobile_money'::payment_method, 'MTN'::mno_network)
    `;
  } catch {
    zeroRejected = true;
  }
  check('zero-amount intent rejected', zeroRejected);

  let noNetworkRejected = false;
  try {
    // mobile_money without a network is unroutable: you cannot send a prompt
    // without knowing which MNO to send it to.
    await sql`
      INSERT INTO payment_intents (id, public_id, merchant_id, mode, amount_minor, currency, reference, method)
      VALUES (${randomUUID()}::uuid, ${'pi_nonet_' + runId}, ${MERCHANT_ID}::uuid, 'test'::api_mode,
              100, 'GHS', ${'order-nonet-' + runId}, 'mobile_money'::payment_method)
    `;
  } catch {
    noNetworkRejected = true;
  }
  check('mobile_money without a network rejected', noNetworkRejected);

  console.log('\n[4] Duplicate references\n');

  let dupRejected = false;
  try {
    // A retried API call with the same merchant reference must not create a
    // second intent — that is how one order becomes two charges.
    await sql`
      INSERT INTO payment_intents (id, public_id, merchant_id, mode, amount_minor, currency, reference, method, network)
      VALUES (${randomUUID()}::uuid, ${'pi_dup_' + runId}, ${MERCHANT_ID}::uuid, 'test'::api_mode,
              100000, 'GHS', ${'order-' + runId}, 'mobile_money'::payment_method, 'MTN'::mno_network)
    `;
  } catch {
    dupRejected = true;
  }
  check('duplicate merchant reference rejected', dupRejected);

  console.log('\n[5] The state machine\n');

  await sql`UPDATE charges SET status = 'requires_action'::payment_status WHERE id = ${chargeId}::uuid`;
  await sql`UPDATE charges SET status = 'processing'::payment_status WHERE id = ${chargeId}::uuid`;
  check('created → requires_action → processing allowed', true);

  let illegalBlocked = false;
  try {
    // Skipping straight back to created makes no sense and would let a retry
    // path re-run a charge that is already in flight.
    await sql`UPDATE charges SET status = 'created'::payment_status WHERE id = ${chargeId}::uuid`;
  } catch (err) {
    illegalBlocked = /Illegal status transition/.test(String(err));
  }
  check('processing → created refused', illegalBlocked);

  await sql`UPDATE charges SET status = 'unknown'::payment_status, unknown_since = now() WHERE id = ${chargeId}::uuid`;

  let unknownToProcessing = false;
  try {
    // THE important one. `unknown` means money may already have moved. Going
    // back to processing would permit a re-issue and double-debit the customer.
    await sql`UPDATE charges SET status = 'processing'::payment_status WHERE id = ${chargeId}::uuid`;
  } catch (err) {
    unknownToProcessing = /Illegal status transition/.test(String(err));
  }
  check('unknown → processing refused', unknownToProcessing);

  await sql`UPDATE charges SET status = 'succeeded'::payment_status WHERE id = ${chargeId}::uuid`;
  check('unknown → succeeded allowed', true);

  let terminalBlocked = false;
  try {
    await sql`UPDATE charges SET status = 'failed'::payment_status WHERE id = ${chargeId}::uuid`;
  } catch (err) {
    terminalBlocked = /Illegal status transition/.test(String(err));
  }
  check('succeeded → failed refused', terminalBlocked);

  // Re-delivering the same callback must be a harmless no-op, not an error.
  await sql`UPDATE charges SET status = 'succeeded'::payment_status WHERE id = ${chargeId}::uuid`;
  check('repeating the same status is a no-op', true);

  console.log('\n[6] Provider attempts\n');

  const providerRef = `ORD-${runId}`;

  await sql`
    INSERT INTO provider_attempts (charge_id, merchant_id, mode, provider_key, adapter_version, attempt_number, operation, provider_ref, outcome, error_code, failed_over, started_at, latency_ms)
    VALUES (${chargeId}::uuid, ${MERCHANT_ID}::uuid, 'test'::api_mode, 'mock', 'v1', 1, 'collection', NULL, 'error', 'PROVIDER_UNAVAILABLE', true, now(), 812)
  `;
  await sql`
    INSERT INTO provider_attempts (charge_id, merchant_id, mode, provider_key, adapter_version, attempt_number, operation, provider_ref, outcome, started_at, latency_ms)
    VALUES (${chargeId}::uuid, ${MERCHANT_ID}::uuid, 'test'::api_mode, 'paystack', 'v1', 2, 'collection', ${providerRef}, 'ok', now(), 1204)
  `;

  const attempts = (await sql`
    SELECT provider_key, attempt_number, outcome, failed_over
    FROM provider_attempts WHERE charge_id = ${chargeId}::uuid ORDER BY attempt_number
  `) as unknown as Array<{ provider_key: string; attempt_number: number; outcome: string; failed_over: boolean }>;

  // One charge, two attempts (a failed-over first try, then the
  // Paystack attempt). The merchant sees one payment; you keep the
  // evidence of both, which is what you need when someone claims a
  // double debit.
  check('failover recorded as two attempts', attempts.length === 2, attempts.map((a) => `${a.provider_key}#${a.attempt_number}`).join(' → '));
  check('first attempt marked failed over', attempts[0]?.failed_over === true);

  console.log('\n[7] Callback lookup\n');

  const found = (await sql`
    SELECT charge_id FROM provider_attempts
    WHERE provider_key = 'paystack' AND provider_ref = ${providerRef}
  `) as unknown as Array<{ charge_id: string }>;

  // This is the exact query an inbound callback performs, scoped
  // by provider so a reference string can never cross gateways.
  check('callback resolves provider_ref to a charge', found[0]?.charge_id === chargeId);

  console.log('\n[8] Attempts are evidence\n');

  let deleteBlocked = false;
  try {
    await sql`DELETE FROM provider_attempts WHERE charge_id = ${chargeId}::uuid`;
  } catch (err) {
    deleteBlocked = /append-only/.test(String(err));
  }
  check('DELETE on provider_attempts raises', deleteBlocked);

  console.log('\n[9] Idempotency keys\n');

  const key = `idem_${runId}`;
  await sql`
    INSERT INTO idempotency_keys (merchant_id, key, mode, request_hash, locked_at)
    VALUES (${MERCHANT_ID}::uuid, ${key}, 'test'::api_mode, 'hash-abc', now())
  `;

  let dupKeyRejected = false;
  try {
    await sql`
      INSERT INTO idempotency_keys (merchant_id, key, mode, request_hash)
      VALUES (${MERCHANT_ID}::uuid, ${key}, 'test'::api_mode, 'hash-xyz')
    `;
  } catch {
    dupKeyRejected = true;
  }
  check('reusing an idempotency key is rejected', dupKeyRejected);

  console.log('\n[10] Mode isolation\n');

  const liveRows = (await sql`
    SELECT count(*)::int AS n FROM charges WHERE mode = 'live'::api_mode
  `) as unknown as Array<{ n: number }>;
  // Nothing in this script writes live rows. If this is non-zero, something
  // else has, and you want to know before real money is involved.
  check('no live charges exist yet', liveRows[0].n === 0, String(liveRows[0].n));

  console.log(`\n${failures === 0 ? 'All checks passed.' : `${failures} check(s) FAILED.`}\n`);
  return failures;
}

const isMain = process.argv[1] !== undefined && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  let url: string;
  try {
    url = pooledUrl();
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }

  console.log(`Verifying payments schema → ${describeConnection(url)}`);

  verifyPayments(url)
    .then((f) => process.exit(f === 0 ? 0 : 1))
    .catch((err) => {
      console.error(`\nVerification error: ${err.message}`);
      process.exit(1);
    });
}
