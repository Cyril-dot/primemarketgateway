/**
 * Auto-sweep retry tick (owner order, 2026-11-27).
 *
 * A failed auto-sweep used to retry ONLY on the next settlement event —
 * so if no customer paid for hours, money sat in the Yebeck float for
 * hours with nothing in the log after the first failure. The worker
 * loop now re-evaluates the sweep on a timer (SWEEP_RETRY_INTERVAL_MS,
 * default 5 minutes) via onSweepTick.
 *
 * This test boots the real loop with a tiny interval and proves the
 * tick fires repeatedly — and that a tick that THROWS does not kill
 * the loop (the loop catches it, logs it, and ticks again).
 *
 * The interval constant is read at module load, so the env var is set
 * at the top of THIS file and the worker is imported dynamically
 * inside the test — a static import would hoist above the assignment.
 * Each test file runs in its own node:test subprocess, so the fresh
 * module load sees the small interval.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.SWEEP_RETRY_INTERVAL_MS = '300';

test('the auto-sweep retry tick fires on a timer and survives a throwing tick', async () => {
  const { startEmbeddedWorker } = await import('@primemarketpay/worker');

  let calls = 0;
  const tick = async () => {
    calls++;
    if (calls === 1) throw new Error('sweep blew up once');
  };

  // A recording fake for the neon tagged-template client. Every query
  // resolves empty — no charges, no due payouts, no webhooks — so the
  // loop stays idle and only the tick is observed.
  const sql = () => Promise.resolve([]);
  (sql as unknown as { transaction: unknown }).transaction = async () => [];

  const stop = startEmbeddedWorker({
    sql: sql as never,
    providers: new Map() as never,
    mode: 'test',
    onSweepTick: tick,
  });

  try {
    const deadline = Date.now() + 5_000;
    while (calls < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(calls >= 2, `the sweep tick fired at least twice in 5s (got ${calls}) — the timer re-evaluates the float`);
  } finally {
    stop();
  }
});
