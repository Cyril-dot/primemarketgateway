/**
 * Ingress entry point.
 *
 *   npm run ingress
 *
 * Refuses to start without at least one callback token configured. A running
 * ingress with no tokens accepts nothing and looks perfectly healthy, which is
 * a worse failure than not starting.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { RedisQueue } from '@primemarketpay/queue';
import { createIngressServer, callbackTokensFromEnv } from './server.js';

function loadEnv(): void {
  const path = resolve(process.cwd(), '.env');
  if (!existsSync(path)) return;
  try {
    (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(path);
  } catch {
    /* the specific missing-variable errors below are clearer */
  }
}

export async function main(): Promise<void> {
  loadEnv();

  const port = Number(process.env.INGRESS_PORT || process.env.PORT || 3001);
  const tokens = callbackTokensFromEnv();

  if (Object.keys(tokens).length === 0) {
    console.error(
      [
        'No callback tokens configured — ingress would accept nothing.',
        '',
        'Add at least one to your .env. These are secrets YOU generate, not values',
        'from the gateway; they go in the callback URL you send with each charge.',
        '',
        `  NALOPAY_CALLBACK_TOKEN=${randomBytes(32).toString('base64url')}`,
        `  EXPRESSPAY_CALLBACK_TOKEN=${randomBytes(32).toString('base64url')}`,
        `  FLUTTERWAVE_CALLBACK_TOKEN=${randomBytes(32).toString('base64url')}`,
        '',
        '(those are freshly generated — safe to copy)',
      ].join('\n'),
    );
    process.exit(1);
  }

  let queue: RedisQueue;
  try {
    queue = RedisQueue.fromEnv();
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }

  // Fail fast if Redis is unreachable. Starting anyway would mean returning 500
  // to every callback while appearing to run fine.
  const latency = await queue.ping();

  const { server, stats } = createIngressServer({ port, queue, callbackTokens: tokens });

  server.listen(port, () => {
    console.log(`ingress listening on http://localhost:${port}`);
    console.log(`redis round trip ${latency}ms`);
    console.log(`providers configured: ${Object.keys(tokens).join(', ')}`);
    console.log('');
    console.log('callback URLs:');
    for (const [provider, token] of Object.entries(tokens)) {
      // Printed in full because you need to paste them into gateway config.
      // They are secrets — do not screenshot this.
      console.log(`  ${provider}  /provider/${provider}/callback/${token}`);
    }
  });

  const shutdown = (signal: string) => {
    console.log(`\n${signal} — draining`);
    // Finish in-flight requests. A callback cut off mid-flight is a payment
    // the gateway thinks it delivered and we never recorded.
    server.close(() => {
      console.log(JSON.stringify(stats));
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isMain = process.argv[1] !== undefined && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((err) => {
    console.error(`ingress failed to start: ${err.message}`);
    process.exit(1);
  });
}
