/**
 * End-to-end: HTTP callback → ingress → Redis → worker → ledger.
 *
 * Real Neon, real Upstash, real ingress server. The only fake is the gateway
 * itself, because you do not have a Nalo contract yet — and the mock is
 * deliberately hostile in the right places: unsigned callbacks, a status query
 * that can disagree with the body.
 *
 * This is the first point where the whole thing is a system rather than a set
 * of packages. Everything before was verified in isolation.
 *
 * Test mode only. Safe to re-run — each run uses a fresh reference.
 *
 *   npm run e2e
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { neon } from '@neondatabase/serverless';
import { LedgerRepo, PaymentsRepo, calculateFees } from '@primemarketpay/db';
import { RedisQueue, QUEUES } from '@primemarketpay/queue';
import { createIngressServer } from '@primemarketpay/ingress';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import { ACCOUNT_CODES } from '@primemarketpay/ledger';
import { CallbackWorker } from './callback-worker.js';

const MERCHANT_ID = '00000000-0000-4000-8000-00000000ac01';
const CALLBACK_TOKEN = 'e2e-mock-callback-token';
// Settlement fees under the 2026-10-07 model: no platform commission at
// settlement (it moved to withdrawals), 1.5% gateway, 5% reserve.
const FEES = { primemarketpayBps: 0, gatewayBps: 150, reserveBps: 500 };

let failures = 0;

function check(label: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

function ghs(minor: bigint): string {
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  return `${neg ? '-' : ''}GHS ${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}

export async function runE2E(databaseUrl: string): Promise<number> {
  const sql = neon(databaseUrl);
  const ledger = new LedgerRepo(sql);
  const payments = new PaymentsRepo(sql);
  const queue = RedisQueue.fromEnv();

  const provider = new MockProviderV1({
    providerKey: 'mock',
    adapterVersion: 'v1',
    mode: 'test',
    enabled: true,
    priority: 1,
    weight: 1,
    baseUrl: 'https://mock.local',
    credentials: { callbackToken: CALLBACK_TOKEN },
  });

  const worker = new CallbackWorker({
    queue,
    payments,
    ledger,
    providers: new Map([['mock', provider]]),
    mode: 'test',
    feeConfig: FEES,
    log: () => {},
  });

  const { server } = createIngressServer({
    port: 0,
    queue,
    callbackTokens: { mock: CALLBACK_TOKEN },
    log: () => {},
  });

  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  try {
    console.log('\n[1] Setup\n');

    await sql`
      INSERT INTO merchants (id, public_id, legal_name, status)
      VALUES (${MERCHANT_ID}::uuid, 'mch_verify001', 'Verification Merchant', 'active')
      ON CONFLICT (id) DO NOTHING
    `;

    // Drain anything left over from a previous run so counts are meaningful.
    await worker.drain(200);
    check('ingress listening and queue reachable', true, `port ${port}`);

    const payableRef = { code: ACCOUNT_CODES.MERCHANT_PAYABLE, merchantId: MERCHANT_ID, currency: 'GHS' as const, mode: 'test' as const };
    const before = await ledger.balance(payableRef);
    console.log(`  merchant balance before: ${ghs(before)}`);

    /* -------------------------------------------------------------- *
     * A payment that succeeds
     * -------------------------------------------------------------- */

    console.log('\n[2] Creating a charge\n');

    const runId = randomUUID().slice(0, 8);
    const reference = `e2e-success-${runId}`;
    const providerRef = `MOCK-${reference}`;
    const amount = 100_000n; // GHS 1,000.00

    const created = await payments.createIntentWithCharge({
      merchantId: MERCHANT_ID,
      mode: 'test',
      amountMinor: amount,
      currency: 'GHS',
      reference,
      description: 'End-to-end verification',
      method: 'mobile_money',
      network: 'MTN',
      customerMsisdn: '233244123456',
      providerKey: 'mock',
      adapterVersion: 'v1',
      providerRef,
    });

    check('intent and charge created', !!created.chargeId, created.chargePublicId);

    console.log('\n[3] Gateway posts a callback\n');

    const res = await fetch(`${base}/provider/mock/callback/${CALLBACK_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ order_id: providerRef, status: 'COMPLETED', amount: '1000.00' }),
    });

    check('ingress accepted the callback', res.status === 200, `HTTP ${res.status}`);

    const depth = await queue.depth(QUEUES.CALLBACKS);
    check('job is on the queue', depth.pending === 1, JSON.stringify(depth));

    console.log('\n[4] Worker drains\n');

    const handled = await worker.drain(10);
    check('worker processed the job', handled === 1, String(handled));

    const afterDepth = await queue.depth(QUEUES.CALLBACKS);
    check('queue is empty and nothing stuck', afterDepth.pending === 0 && afterDepth.processing === 0, JSON.stringify(afterDepth));

    console.log('\n[5] Money moved\n');

    const expected = calculateFees(amount, FEES);
    const expectedDelta = amount - expected.primemarketpayMinor - expected.reserveMinor;

    const after = await ledger.balance(payableRef);
    const delta = after - before;

    console.log(`  gross           ${ghs(amount)}`);
    console.log(`  primemarketpay fee     ${ghs(expected.primemarketpayMinor)}`);
    console.log(`  reserve held    ${ghs(expected.reserveMinor)}`);
    console.log(`  merchant net    ${ghs(delta)}`);
    console.log('');

    check('merchant balance increased by the net amount', delta === expectedDelta, `${ghs(delta)} vs ${ghs(expectedDelta)}`);

    const revenue = await ledger.balance({ code: ACCOUNT_CODES.FEE_REVENUE, currency: 'GHS', mode: 'test' });
    check('fee revenue recorded', revenue > 0n, ghs(revenue));

    const chargeRow = await payments.findChargeByPublicId(created.chargePublicId);
    check('charge marked succeeded', chargeRow?.status === 'succeeded', chargeRow?.status);
    check('settling gateway recorded', chargeRow?.settledProviderKey === 'mock');

    console.log('\n[6] The same callback again\n');

    await fetch(`${base}/provider/mock/callback/${CALLBACK_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ order_id: providerRef, status: 'COMPLETED', amount: '1000.00' }),
    });
    await worker.drain(10);

    const afterReplay = await ledger.balance(payableRef);
    // Ingress dedupes on the body hash, the worker refuses the terminal
    // transition, and the ledger key would reject it anyway. Three independent
    // guards, because paying a merchant twice is unrecoverable.
    check('replay did not move the balance', afterReplay === after, ghs(afterReplay));

    /* -------------------------------------------------------------- *
     * A forged callback
     * -------------------------------------------------------------- */

    console.log('\n[7] A forged callback\n');

    const forgedRef = `MOCK-e2e-fail-${runId}`;
    await payments.createIntentWithCharge({
      merchantId: MERCHANT_ID,
      mode: 'test',
      amountMinor: amount,
      currency: 'GHS',
      reference: `e2e-fail-${runId}`,
      description: 'Forged callback test',
      method: 'mobile_money',
      network: 'MTN',
      providerKey: 'mock',
      adapterVersion: 'v1',
      providerRef: forgedRef,
    });

    const beforeForged = await ledger.balance(payableRef);

    // Someone who knows the callback URL claims a payment succeeded. The
    // gateway will say otherwise when asked.
    await fetch(`${base}/provider/mock/callback/${CALLBACK_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ order_id: forgedRef, status: 'COMPLETED', amount: '1000.00' }),
    });
    await worker.drain(10);

    const afterForged = await ledger.balance(payableRef);
    check('forged success did NOT credit the merchant', afterForged === beforeForged, ghs(afterForged));

    console.log('\n[8] A bad token\n');

    const badRes = await fetch(`${base}/provider/mock/callback/not-the-token`, {
      method: 'POST',
      body: JSON.stringify({ order_id: providerRef, status: 'COMPLETED' }),
    });
    check('wrong token rejected at ingress', badRes.status === 404, `HTTP ${badRes.status}`);

    console.log('\n[9] The books still balance\n');

    const tb = await ledger.trialBalance('test');
    for (const row of tb) {
      check(`trial balance zero for ${row.currency}`, row.imbalanceMinor === 0n, String(row.imbalanceMinor));
    }

    console.log(`\n${failures === 0 ? 'END TO END: all checks passed.' : `${failures} check(s) FAILED.`}\n`);
    return failures;
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  const envPath = resolve(process.cwd(), '.env');
  if (existsSync(envPath)) {
    try {
      (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(envPath);
    } catch {
      /* the specific errors below are clearer */
    }
  }

  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set. Add it to .env (the pooled Neon string).');
    process.exit(1);
  }
  if (!process.env.UPSTASH_REDIS_REST_URL) {
    console.error('Upstash is not configured. Add UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to .env.');
    process.exit(1);
  }

  runE2E(url)
    .then((f) => process.exit(f === 0 ? 0 : 1))
    .catch((err) => {
      console.error(`\nE2E error: ${err.message}`);
      console.error(err.stack);
      process.exit(1);
    });
}
