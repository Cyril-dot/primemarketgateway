/**
 * The combined-service front door: ingress hardening in front of the
 * API + webhook ingress, on ONE port (owner order, 2026-12-25 —
 * "combine both the ingress and api services into one, one hosting
 * covers all").
 *
 * Routing:
 *   GET  /health        liveness (never touches DB/Redis)
 *   GET  /health/ready  readiness detail (db/redis/worker, no secrets)
 *   GET  /stats         ingress counters (same as standalone ingress)
 *   POST /provider/*    webhook ingress (token-checked, raw body queued)
 *   *                   the API, unchanged (/v1/*, /version, its 404s)
 *
 * Hardening applied here, before either handler sees the request:
 * request IDs, structured [PM-SERVICE] logs (callback tokens masked),
 * security headers, a body-size ceiling, and per-IP rate limiting.
 * Provider webhook paths are EXEMPT from rate limiting — a gateway
 * retry storm must never be throttled into losing a payment — but
 * they still pass the ingress token check and, downstream, signature
 * verification in the worker. CORS itself is answered by the API
 * handler (session routes reflect allowlisted origins with
 * credentials; see frontendOrigins in @primemarketpay/api), so the
 * gateway never weakens it.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';

export type ServiceHandler = (req: IncomingMessage, res: ServerResponse) => void;

export interface ReadinessReport {
  readonly db: 'ok' | 'error' | 'unknown';
  readonly redis: 'ok' | 'error' | 'not_configured';
  /** Actual worker state, not the env flag: 'failed' = enabled but
   *  the embedded worker did not start (deploy must not go healthy). */
  readonly worker: 'on' | 'off' | 'failed';
  /** Boot migration outcome: 'failed' = schema may be behind. */
  readonly migration?: 'ok' | 'skipped' | 'failed' | 'unknown';
  readonly ingressProviders: readonly string[];
}

export interface GatewayConfig {
  readonly apiHandler: ServiceHandler;
  readonly ingressHandler: ServiceHandler;
  readonly ingressStats: () => unknown;
  readonly readiness: () => Promise<ReadinessReport>;
  /** General per-IP requests/minute (default 1200, env RATE_LIMIT_PER_MINUTE). */
  readonly rateLimitPerMinute?: number;
  /** Auth-route per-IP requests/minute (default 60, env AUTH_RATE_LIMIT_PER_MINUTE). */
  readonly authRateLimitPerMinute?: number;
  /** Body ceiling in bytes (default 12MB — identity documents are 8MB). */
  readonly maxBodyBytes?: number;
  /** Credentialed frontend origins (CSRF guard on session routes). */
  readonly allowedOrigins?: ReadonlySet<string>;
  /** Token for GET /stats (env STATS_TOKEN). Unset = /stats 404s. */
  readonly statsToken?: string;
  readonly log?: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

const WEBHOOK_PREFIX = '/provider/';
const AUTH_PREFIXES = ['/v1/auth/', '/v1/admin/auth/'];

export function clientIp(req: IncomingMessage): string {
  // Platform edge headers first: Render appends to a client-supplied
  // X-Forwarded-For (leftmost entry forgeable — rotating it bypassed
  // the auth rate limit in audit), but its Cloudflare edge sets
  // CF-Connecting-IP unforgeably; Railway's edge overwrites both
  // X-Forwarded-For and X-Real-IP. Prefer those, then XFF, then socket.
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real.trim()) return real.trim();
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress ?? 'unknown';
}

/** /provider/paystack/callback/<token> → /provider/paystack/callback/*** */
export function maskPath(path: string): string {
  // Mask ANY callback-token-shaped segment, not just the exact mounted
  // shape: malformed variants (//provider/…, /PROVIDER/…, extra prefix)
  // 404 at ingress but used to log the full token (audit 2026-12-25).
  return path
    .replace(/(\/callback\/)[^/]+/gi, '$1***')
    .replace(/(\/provider\/[^/]+\/)(?!callback(?:\/|$))[^/]+/gi, '$1***');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

interface Bucket { count: number; windowStart: number }

export function createGatewayHandler(cfg: GatewayConfig): ServiceHandler {
  const log = cfg.log ?? ((level, msg, fields) =>
    console.log(JSON.stringify({ level, msg: `[PM-SERVICE] ${msg}`, ts: new Date().toISOString(), ...fields })));
  const generalLimit = cfg.rateLimitPerMinute ?? Number(process.env.RATE_LIMIT_PER_MINUTE ?? 1200);
  const authLimit = cfg.authRateLimitPerMinute ?? Number(process.env.AUTH_RATE_LIMIT_PER_MINUTE ?? 60);
  const maxBody = cfg.maxBodyBytes ?? Number(process.env.SERVICE_MAX_BODY_BYTES ?? 12 * 1024 * 1024);
  const buckets = new Map<string, Bucket>();

  function rateLimited(key: string, limit: number): boolean {
    if (!Number.isFinite(limit) || limit <= 0) return false;
    const now = Date.now();
    const bucket = buckets.get(key);
    if (!bucket || now - bucket.windowStart >= 60_000) {
      buckets.set(key, { count: 1, windowStart: now });
      // Opportunistic cleanup so the map cannot grow unbounded.
      if (buckets.size > 10_000) {
        for (const [k, b] of buckets) if (now - b.windowStart >= 60_000) buckets.delete(k);
      }
      return false;
    }
    bucket.count += 1;
    return bucket.count > limit;
  }

  return (req, res) => {
    const started = Date.now();
    const requestId = (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].slice(0, 64))
      || `req_${randomBytes(8).toString('hex')}`;
    let path = '/';
    try {
      path = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname;
    } catch {
      path = '/';
    }

    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.headers['x-forwarded-proto'] === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    res.on('finish', () => {
      // Health checks are noise; everything else gets one line.
      if (path === '/health') return;
      log(res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info', 'request', {
        requestId,
        method: req.method,
        path: maskPath(path),
        status: res.statusCode,
        ms: Date.now() - started,
        ip: clientIp(req),
      });
    });

    const isWebhook = path.startsWith(WEBHOOK_PREFIX);
    const isHealth = path === '/health' || path === '/health/ready';

    // Body ceiling (declared length; the handlers enforce their own
    // tighter streaming limits — 64KB API, 256KB ingress, 8MB docs).
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > maxBody) {
      log('warn', 'body too large', { requestId, path: maskPath(path), bytes: declared });
      return sendJson(res, 413, { error: { code: 'payload_too_large', message: 'Request body is too large.' } });
    }

    // Rate limiting — webhooks and health are exempt, always.
    if (!isWebhook && !isHealth) {
      const isAuth = AUTH_PREFIXES.some((p) => path.startsWith(p));
      const key = `${isAuth ? 'auth' : 'api'}:${clientIp(req)}`;
      if (rateLimited(key, isAuth ? authLimit : generalLimit)) {
        res.setHeader('Retry-After', '60');
        log('warn', 'rate limited', { requestId, path: maskPath(path), ip: clientIp(req) });
        return sendJson(res, 429, { error: { code: 'rate_limited', message: 'Too many requests. Wait a minute and try again.' } });
      }
    }

    // CSRF guard: session-cookie routes reject cross-site mutations.
    // The cookie is SameSite=None in production (cross-origin web),
    // so a form POST from any site would otherwise ride it. Browsers
    // always send Origin on POST; server-to-server callers send none
    // and pass. Only allowlisted frontend origins may mutate.
    const isSessionRoute = path.startsWith('/v1/auth/') || path.startsWith('/v1/admin/')
      || path.startsWith('/v1/me') || path.startsWith('/v1/apply');
    if (isSessionRoute && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      const origin = req.headers.origin;
      if (origin && cfg.allowedOrigins && !cfg.allowedOrigins.has(origin)) {
        log('warn', 'cross-site session mutation refused', { requestId, path: maskPath(path), origin });
        return sendJson(res, 403, { error: { code: 'forbidden_origin', message: 'Cross-site request refused.' } });
      }
    }

    if (req.method === 'GET' && path === '/health') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'primemarketpay',
        components: { api: 'on', ingress: 'on', worker: 'see /health/ready' },
        uptime: Math.round(process.uptime()),
      });
    }

    if (req.method === 'GET' && path === '/health/ready') {
      cfg.readiness()
        .then((report) => {
          const ready = report.db === 'ok' && report.worker !== 'failed' && report.migration !== 'failed';
          sendJson(res, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready', ...report });
        })
        .catch((err) => {
          log('error', 'readiness check failed', { requestId, error: String(err) });
          sendJson(res, 503, { status: 'not_ready', db: 'error', redis: 'unknown', worker: 'unknown', ingressProviders: [] });
        });
      return;
    }

    if (req.method === 'GET' && path === '/stats') {
      // Ingress counters are ops data, not public. Token-gated; with
      // no STATS_TOKEN configured the route does not exist.
      const token = cfg.statsToken ?? process.env.STATS_TOKEN;
      if (!token || req.headers['x-stats-token'] !== token) {
        return sendJson(res, 404, { error: { code: 'not_found', message: 'No such endpoint.' } });
      }
      return sendJson(res, 200, cfg.ingressStats());
    }

    if (isWebhook) {
      return cfg.ingressHandler(req, res);
    }

    return cfg.apiHandler(req, res);
  };
}

export function createGatewayServer(cfg: GatewayConfig): Server {
  const server = createServer(createGatewayHandler(cfg));
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  return server;
}
