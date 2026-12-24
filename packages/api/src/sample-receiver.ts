/**
 * A sample merchant webhook receiver.
 *
 *   npm run receiver
 *
 * Two purposes. First, it lets you watch a real signed delivery arrive locally.
 * Second, it IS the sample code — this is what you paste into the docs, so it
 * has to be correct and small enough that a merchant will actually read it.
 *
 * Everything a merchant must get right is here, and each of the three things is
 * easy to get subtly wrong:
 *
 *   1. verify against the RAW BODY, before any JSON parsing
 *   2. reject old timestamps, or a captured event can be replayed forever
 *   3. compare in constant time, or the signature leaks a byte at a time
 *
 * Plus the fourth thing, which is not about signatures at all: be idempotent.
 * Delivery is at-least-once. You WILL receive the same event twice.
 */

import { createServer, type IncomingMessage } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_SECONDS = 300;

/**
 * Verify an PrimeMarket Pay webhook signature.
 *
 * Header format:  t=<unix-seconds>,v1=<hmac-sha256 of "t.body">
 */
export function verifySignature(rawBody: string, header: string, secret: string): { ok: boolean; reason?: string } {
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const [k, v] = p.split('=');
      return [k?.trim(), v?.trim()];
    }),
  ) as { t?: string; v1?: string };

  if (!parts.t || !parts.v1) return { ok: false, reason: 'malformed signature header' };

  const timestamp = Number(parts.t);
  if (!Number.isFinite(timestamp)) return { ok: false, reason: 'bad timestamp' };

  // Without this window, anyone who captures one valid delivery can replay it
  // forever — and the signature stays valid, because it always was.
  const age = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
  if (age > TOLERANCE_SECONDS) return { ok: false, reason: `timestamp too old (${age}s)` };

  // Sign the raw bytes. If you JSON.parse first and re-stringify, key order and
  // whitespace change and this will never match.
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');

  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(parts.v1, 'hex');
  if (a.length !== b.length) return { ok: false, reason: 'signature length mismatch' };

  // `===` on a signature leaks it a byte at a time through timing. The fix
  // costs nothing.
  if (!timingSafeEqual(a, b)) return { ok: false, reason: 'signature mismatch' };

  return { ok: true };
}

function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function startReceiver(secret: string, port = 4000): void {
  // Real merchants persist this. In memory is fine for a demo; the point is
  // that the check exists at all.
  const seen = new Set<string>();

  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }

    const rawBody = await readRawBody(req);
    const header = (req.headers['x-primemarketpay-signature'] as string) ?? '';

    const verified = verifySignature(rawBody, header, secret);
    if (!verified.ok) {
      console.log(`\n  REJECTED: ${verified.reason}`);
      // 400, not 200. A 200 tells PrimeMarket Pay we accepted something we did not.
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: verified.reason }));
      return;
    }

    const event = JSON.parse(rawBody) as { id: string; type: string; sequence: number; data: Record<string, unknown> };

    if (seen.has(event.id)) {
      console.log(`\n  duplicate ${event.id} — ignored`);
      // Still 200. We have it; stop retrying.
      res.writeHead(200).end('{"received":true}');
      return;
    }
    seen.add(event.id);

    console.log(`\n  VERIFIED  ${event.type}`);
    console.log(`    event    ${event.id}`);
    console.log(`    sequence ${event.sequence}`);
    console.log(`    amount   GHS ${(Number(event.data.amount) / 100).toFixed(2)}`);
    console.log(`    ref      ${event.data.reference || '(none)'}`);

    // Respond FAST, then do the work. A handler that writes to three tables
    // before responding will time out under load and land in the retry queue
    // for work it already did.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"received":true}');
  });

  server.listen(port, () => {
    console.log(`sample receiver listening on http://localhost:${port}`);
    console.log('register it with:');
    console.log('');
    console.log(`  POST /v1/webhook_endpoints  {"url":"http://localhost:${port}"}`);
    console.log('');
    console.log('waiting for events (ctrl-c to stop)');
  });
}

const isMain = process.argv[1] !== undefined && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  const secret = process.env.WEBHOOK_SECRET ?? process.argv[2];
  if (!secret) {
    console.error('Pass the whsec_... secret returned when you registered the endpoint:');
    console.error('');
    console.error('  npm run receiver -- whsec_xxxxx');
    process.exit(1);
  }
  startReceiver(secret, Number(process.env.RECEIVER_PORT ?? 4000));
}
