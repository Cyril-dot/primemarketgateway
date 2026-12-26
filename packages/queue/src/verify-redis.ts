/**
 * Live verification against a real Upstash Redis.
 *
 * Exercises the full job lifecycle including the failure paths, which are the
 * ones that matter: a crashed worker, an exhausted retry budget, a duplicate
 * delivery. Those are exactly the situations where a queue quietly loses a
 * payment, and they never happen while you are watching.
 *
 * Uses the `primemarketpay-test` prefix, so it cannot touch real queues. Safe to
 * re-run — it purges its own namespace first.
 *
 *   npm run verify:redis
 */

import { RedisQueue, QueueError, QUEUES, type QueueJob } from './queue.js';

let failures = 0;

function check(label: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

const Q = QUEUES.CALLBACKS;

export async function verifyRedis(url: string, token: string): Promise<number> {
  const q = new RedisQueue({ url, token, prefix: 'primemarketpay-test' });

  console.log('\n[1] Connectivity\n');
  const latency = await q.ping();
  console.log(`  round trip ${latency}ms`);
  check('reachable', latency >= 0);
  // Upstash is HTTP, so this is a real network round trip rather than a socket
  // ping. Anything over ~300ms usually means the Redis region is far from here.
  if (latency > 300) console.log(`  note: ${latency}ms is high — check the database region`);

  await q.purge(Q);

  console.log('\n[2] Enqueue and claim\n');

  const { enqueued, jobId } = await q.enqueue(Q, 'provider.callback', {
    providerKey: 'paystack',
    body: '{"order_id":"ORD-1","status":"COMPLETED"}',
  });
  check('job enqueued', enqueued && jobId !== '');

  let depth = await q.depth(Q);
  check('one job pending', depth.pending === 1, JSON.stringify(depth));

  const claimed = await q.claim<{ providerKey: string }>(Q);
  check('job claimed', claimed !== null && claimed.payload.providerKey === 'paystack');

  depth = await q.depth(Q);
  // The job is not gone — it is held in processing until acknowledged. That is
  // what makes a crash recoverable.
  check('claimed job moved to processing', depth.pending === 0 && depth.processing === 1, JSON.stringify(depth));

  console.log('\n[3] Acknowledge\n');

  await q.ack(Q, claimed!);
  depth = await q.depth(Q);
  check('processing list drained after ack', depth.processing === 0, JSON.stringify(depth));

  console.log('\n[4] Empty queue\n');
  check('claim on empty queue returns null', (await q.claim(Q)) === null);

  console.log('\n[5] Dedupe\n');

  const first = await q.enqueue(Q, 'provider.callback', { n: 1 }, { dedupeKey: 'delivery-abc', dedupeTtlSeconds: 60 });
  const second = await q.enqueue(Q, 'provider.callback', { n: 2 }, { dedupeKey: 'delivery-abc', dedupeTtlSeconds: 60 });

  check('first delivery enqueued', first.enqueued === true);
  // Gateways redeliver constantly. The consumer is idempotent anyway, so this
  // is a cost optimisation rather than a correctness guarantee.
  check('duplicate delivery suppressed', second.enqueued === false);

  depth = await q.depth(Q);
  check('only one job queued', depth.pending === 1, JSON.stringify(depth));

  await q.ack(Q, (await q.claim(Q))!);

  console.log('\n[6] Retry and dead-letter\n');

  await q.enqueue(Q, 'provider.callback', { willFail: true });
  let job = (await q.claim(Q))!;

  const outcome1 = await q.fail(Q, job, 'simulated failure', 3);
  check('first failure retries', outcome1 === 'retried');

  job = (await q.claim(Q))!;
  check('attempt count incremented', job.attempts === 1, String(job.attempts));

  await q.fail(Q, job, 'again', 3);
  job = (await q.claim(Q))!;
  const outcome3 = await q.fail(Q, job, 'and again', 3);
  check('retries exhaust into dead-letter', outcome3 === 'dead_lettered');

  depth = await q.depth(Q);
  check('dead-letter holds the job', depth.dead === 1, JSON.stringify(depth));
  check('nothing left pending or processing', depth.pending === 0 && depth.processing === 0, JSON.stringify(depth));

  const dead = await q.deadLetters(Q);
  // Every dead letter is a payment we failed to process. Discarding them
  // silently is how money goes missing without anyone noticing.
  check('dead letter retains the error', JSON.stringify(dead[0]).includes('and again'));

  await q.purge(Q);

  console.log('\n[7] Crash recovery\n');

  await q.enqueue(Q, 'provider.callback', { orphan: true });
  const orphan = await q.claim(Q);
  check('job claimed then worker "dies"', orphan !== null);

  // olderThanMs = 0 simulates the job having been stuck long enough to reclaim.
  const recovered = await q.recoverStale(Q, 0);
  check('stale job recovered', recovered === 1, String(recovered));

  depth = await q.depth(Q);
  check('recovered job is pending again', depth.pending === 1 && depth.processing === 0, JSON.stringify(depth));

  await q.purge(Q);

  console.log('\n[8] Live queue protection\n');

  const liveQueue = new RedisQueue({ url, token, prefix: 'primemarketpay' });
  let refused = false;
  try {
    await liveQueue.purge(Q);
  } catch (err) {
    refused = err instanceof QueueError;
  }
  check('purging a non-test queue is refused', refused);

  console.log(`\n${failures === 0 ? 'All checks passed.' : `${failures} check(s) FAILED.`}\n`);
  return failures;
}

const isMain = process.argv[1] !== undefined && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  const { existsSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const envPath = resolve(process.cwd(), '.env');
  if (existsSync(envPath)) {
    try {
      (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(envPath);
    } catch {
      /* the missing-variable message below is clearer than a parse error */
    }
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!url || !token) {
    console.error(
      [
        'Upstash Redis is not configured.',
        '',
        'Add these to your .env, from the REST API section of the Upstash console:',
        '',
        '  UPSTASH_REDIS_REST_URL=https://xxx.upstash.io',
        '  UPSTASH_REDIS_REST_TOKEN=Axxxx...',
      ].join('\n'),
    );
    process.exit(1);
  }

  console.log(`Verifying Redis → ${new URL(url).hostname}`);

  verifyRedis(url, token)
    .then((f) => process.exit(f === 0 ? 0 : 1))
    .catch((err) => {
      console.error(`\nVerification error: ${err.message}`);
      process.exit(1);
    });
}
