/**
 * Webhook ingress.
 *
 * The most boring service you own, deliberately. It does four things:
 *
 *   1. check the secret path token
 *   2. capture the RAW request bytes
 *   3. push onto Redis
 *   4. return 200
 *
 * And nothing else. No database. No gateway credentials. No JSON parsing beyond
 * what step 3 needs. Every additional thing this service does is another way
 * for a payment notification to be lost.
 *
 * WHY NO DATABASE HERE
 *
 * Neon's compute scales to zero. The first Postgres query after an idle period
 * pays a cold start of a few hundred milliseconds. Gateways give you a handful
 * of seconds before declaring a delivery failed and retrying. On a quiet Sunday
 * morning that combination turns this endpoint into a retry storm — on the one
 * service that must never wobble. So the durable write is to Redis, which is
 * always warm, and Postgres work happens in the worker afterwards.
 *
 * WHY RAW BYTES
 *
 * Signatures are computed over the bytes the sender transmitted. Parsing JSON
 * and re-serialising it changes key order and whitespace, and the signature
 * will never match again. The body is captured as a string and passed through
 * untouched; the worker verifies against exactly what arrived.
 *
 * WHY NO GATEWAY CREDENTIALS
 *
 * This process is the most exposed thing you run — it is the one with a public
 * URL that anyone can POST to. It holds one secret per gateway (the callback
 * path token) and nothing else. An attacker who fully compromises it cannot
 * move money, because it has no ability to.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { RedisQueue, QUEUES } from '@primemarketpay/queue';

/** 256KB. Real callbacks are a few hundred bytes; anything larger is an attack or a bug. */
const MAX_BODY_BYTES = 256 * 1024;

export interface IngressConfig {
  readonly port: number;
  readonly queue: RedisQueue;
  /** providerKey → callback path token. */
  readonly callbackTokens: Readonly<Record<string, string>>;
  readonly log?: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

export interface IngressStats {
  received: number;
  accepted: number;
  rejectedToken: number;
  rejectedUnknownProvider: number;
  rejectedTooLarge: number;
  queueFailures: number;
  duplicates: number;
}

export type IngressHandler = (req: IncomingMessage, res: ServerResponse) => void;

/**
 * The ingress request handler on its own, so the combined service
 * (packages/service) can mount webhook ingress and the API behind one
 * port. Behaviour is identical to the standalone server below.
 */
export function createIngressHandler(cfg: IngressConfig): { handler: IngressHandler; stats: IngressStats } {
  const log = cfg.log ?? defaultLog;
  const stats: IngressStats = {
    received: 0,
    accepted: 0,
    rejectedToken: 0,
    rejectedUnknownProvider: 0,
    rejectedTooLarge: 0,
    queueFailures: 0,
    duplicates: 0,
  };

  const handler: IngressHandler = (req, res) => {
    handle(req, res, cfg, stats, log).catch((err) => {
      log('error', 'unhandled ingress error', { error: String(err) });
      // A 500 makes the gateway retry, which is what we want if we genuinely
      // failed to durably record the callback.
      if (!res.headersSent) send(res, 500, { error: 'internal' });
    });
  };

  return { handler, stats };
}

export function createIngressServer(cfg: IngressConfig): { server: Server; stats: IngressStats } {
  const { handler, stats } = createIngressHandler(cfg);
  const server = createServer(handler);

  // Gateways over slow links still need to finish. Node's 5s default header
  // timeout is too aggressive for a mobile-network-adjacent caller.
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;

  return { server, stats };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: IngressConfig,
  stats: IngressStats,
  log: NonNullable<IngressConfig['log']>,
): Promise<void> {
  const started = Date.now();
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    // Deliberately does NOT touch Redis or Postgres. A health check that wakes
    // Neon's compute defeats scale-to-zero and costs money; one that fails
    // because a dependency is slow takes the ingress out of the load balancer
    // exactly when callbacks are arriving.
    return send(res, 200, { status: 'ok', uptime: Math.round(process.uptime()) });
  }

  if (req.method === 'GET' && url.pathname === '/stats') {
    return send(res, 200, stats);
  }

  // /provider/{providerKey}/callback/{token}
  const parts = url.pathname.split('/').filter(Boolean);
  if (req.method !== 'POST' || parts.length !== 4 || parts[0] !== 'provider' || parts[2] !== 'callback') {
    return send(res, 404, { error: 'not_found' });
  }

  const providerKey = parts[1];
  const suppliedToken = parts[3];
  stats.received++;

  const expectedToken = cfg.callbackTokens[providerKey];
  if (!expectedToken) {
    stats.rejectedUnknownProvider++;
    log('warn', 'callback for unconfigured provider', { providerKey, ip: clientIp(req) });
    return send(res, 404, { error: 'not_found' });
  }

  if (!secureCompare(suppliedToken, expectedToken)) {
    stats.rejectedToken++;
    // Log the attempt but not the supplied token — it goes into log aggregation
    // and a near-miss is still sensitive.
    log('warn', 'callback token mismatch', { providerKey, ip: clientIp(req) });
    // 404 rather than 403: no confirmation that this path exists.
    return send(res, 404, { error: 'not_found' });
  }

  let body: string;
  try {
    body = await readBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if ((err as Error).message === 'too_large') {
      stats.rejectedTooLarge++;
      log('warn', 'callback body too large', { providerKey });
      return send(res, 413, { error: 'payload_too_large' });
    }
    throw err;
  }

  // Dedupe on the content itself. Gateways redeliver, and the same bytes for
  // the same provider within a day is the same event. The worker is idempotent
  // regardless — this just avoids paying for the work repeatedly.
  const contentHash = createHash('sha256').update(`${providerKey}:${body}`).digest('hex').slice(0, 32);

  let enqueued: boolean;
  try {
    const result = await cfg.queue.enqueue(
      QUEUES.CALLBACKS,
      'provider.callback',
      {
        providerKey,
        body,
        headers: pickHeaders(req),
        sourceIp: clientIp(req),
        receivedAt: new Date().toISOString(),
        pathParams: { token: suppliedToken },
      },
      { dedupeKey: contentHash, dedupeTtlSeconds: 86_400 },
    );
    enqueued = result.enqueued;
  } catch (err) {
    stats.queueFailures++;
    // THE important branch. We could not durably record this callback, so we
    // must NOT tell the gateway we got it. A 500 makes them retry; a 200 here
    // loses the payment silently and it surfaces days later in reconciliation.
    log('error', 'FAILED TO ENQUEUE — returning 500 so the gateway retries', {
      providerKey,
      error: String(err),
    });
    return send(res, 500, { error: 'temporarily_unavailable' });
  }

  if (!enqueued) stats.duplicates++;
  else stats.accepted++;

  log('info', 'callback accepted', {
    providerKey,
    duplicate: !enqueued,
    bytes: body.length,
    ms: Date.now() - started,
  });

  // Acknowledge only after the durable write succeeded.
  return send(res, 200, { received: true });
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        // Drain and discard, then reject at end: destroying the
        // socket mid-upload gives the caller a reset, not a 413
        // (audit 2026-12-25). Hard-abort only on absurd volume.
        tooLarge = true;
        chunks.length = 0;
        if (size > Math.max(limit * 8, 4 * 1024 * 1024)) req.destroy();
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => tooLarge ? reject(new Error('too_large')) : resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Only the headers a signature check might need. Everything else is noise or PII. */
function pickHeaders(req: IncomingMessage): Record<string, string> {
  // Flutterwave v4 signs webhooks with HMAC-SHA256 over the raw body, sent
  // as `flutterwave-signature` (base64) — NOT the plain-text `verif-hash`
  // echo that v3 used. Confirmed from a live production callback
  // (2026-08-24): the header set contained flutterwave-signature and no
  // verif-hash at all. Keep both names forwarded so the API-side verifier
  // can support v3 and v4 gateways without the ingress needing to know
  // which version is active.
  // MojoPay signs webhooks with HMAC-SHA256 over "t.body", sent as
  // `mojopay-signature` (t=<unix>,v1=<hex>) — the adapter's
  // verifyCallback needs the header intact, so it is kept here.
  const keep = ['content-type', 'verif-hash', 'flutterwave-signature', 'x-paystack-signature', 'paystack-signature', 'mojopay-signature', 'user-agent', 'x-request-id'];
  const out: Record<string, string> = {};
  for (const k of keep) {
    const v = req.headers[k];
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function clientIp(req: IncomingMessage): string {
  // Behind a proxy or tunnel, the socket address is the proxy. Trust
  // x-forwarded-for only because ingress is expected to sit behind one — and
  // note that it means IP allowlisting here is advisory, not a security
  // boundary. The path token is the actual control.
  // Edge-set headers first (Render CF-Connecting-IP unforgeable,
  // Railway overwrites X-Real-IP); XFF leftmost is forgeable on
  // append-style edges. See packages/service gateway clientIp.
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real.trim()) return real.trim();
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress ?? 'unknown';
}

function secureCompare(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function defaultLog(level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>): void {
  const line = { level, msg, ts: new Date().toISOString(), ...fields };
  console.log(JSON.stringify(line));
}

/* ------------------------------------------------------------------ *
 * Entry point
 * ------------------------------------------------------------------ */

export function callbackTokensFromEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const tokens: Record<string, string> = {};
  if (env.NALOPAY_CALLBACK_TOKEN) tokens.nalo = env.NALOPAY_CALLBACK_TOKEN;
  if (env.EXPRESSPAY_CALLBACK_TOKEN) tokens.expresspay = env.EXPRESSPAY_CALLBACK_TOKEN;
  if (env.FLUTTERWAVE_CALLBACK_TOKEN) tokens.flutterwave = env.FLUTTERWAVE_CALLBACK_TOKEN;
  if (env.BLUPAY_CALLBACK_TOKEN) tokens.blupay = env.BLUPAY_CALLBACK_TOKEN;
  if (env.MOJOPAY_CALLBACK_TOKEN) tokens.mojopay = env.MOJOPAY_CALLBACK_TOKEN;
  if (env.RUSHPAY_CALLBACK_TOKEN) tokens.rushpay = env.RUSHPAY_CALLBACK_TOKEN;
  if (env.MOOLRE_CALLBACK_TOKEN) tokens.moolre = env.MOOLRE_CALLBACK_TOKEN;
  if (env.YEBECK_CALLBACK_TOKEN) tokens.yebeck = env.YEBECK_CALLBACK_TOKEN;
  if (env.PAYSTACK_CALLBACK_TOKEN) tokens.paystack = env.PAYSTACK_CALLBACK_TOKEN;

  // The mock gateway, for local end-to-end work before real credentials exist.
  //
  // Refused when NODE_ENV is production, because a mock callback endpoint
  // reachable in production would let anyone mark payments as succeeded. The
  // adapter itself also refuses live mode; this is the second lock on the same
  // door, and both are cheap.
  if (env.MOCK_CALLBACK_TOKEN && env.NODE_ENV !== 'production') {
    tokens.mock = env.MOCK_CALLBACK_TOKEN;
  }

  return tokens;
}