/**
 * NALOPAY JWT lifecycle.
 *
 * Confirmed from live API test (2026-09-08):
 *   POST https://api.nalopay.com/clientapi/generate-payment-token/
 *   Header:  Authorization: Basic <128-hex>
 *   Body:    { "merchant_id": "<merchantId>" }
 *   Returns: { "success": true, "code": "TOKEN-CRTD-0050", "data": { "token": "<JWT>" } }
 *
 * JWT lives ~15 min. Cached and single-flighted so concurrent charges
 * mint exactly one token, not twenty.
 */

import { HttpClient, type ProviderContext } from '@primemarketpay/providers-shared';
import { ProviderError } from '@primemarketpay/providers-contract';

const REFRESH_MARGIN_MS = 60_000;
const FALLBACK_TTL_MS   = 600_000;

interface CachedToken {
  readonly token:       string;
  readonly expiresAtMs: number;
}

export interface NaloCredentials {
  merchantId:    string;
  basicAuth:     string;   // 128-hex, NO "Basic " prefix
  secretKey:     string;   // HMAC-SHA256 signing key
  callbackToken: string;   // path secret appended to callback URL
  allowedIps?:   string;
  msisdnFormat?: 'LOCAL' | 'INTERNATIONAL';
}

export class NaloTokenProvider {
  private cached:   CachedToken | null     = null;
  private inFlight: Promise<string> | null = null;

  constructor(
    private readonly http:       HttpClient,
    private readonly baseUrl:    string,
    private readonly basicAuth:  string,
    private readonly merchantId: string,
  ) {}

  async currentToken(ctx: ProviderContext): Promise<string> {
    const now = Date.now();
    if (this.cached && this.cached.expiresAtMs - REFRESH_MARGIN_MS > now) {
      return this.cached.token;
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.mint(ctx).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  invalidate(): void { this.cached = null; }

  private async mint(ctx: ProviderContext): Promise<string> {
    const res = await this.http.send(
      {
        method:    'POST',
        url:       `${this.baseUrl}/clientapi/generate-payment-token/`,
        headers:   { authorization: `Basic ${this.basicAuth}` },
        // Confirmed: body must include merchant_id
        json:      { merchant_id: this.merchantId },
        operation: 'nalo.generateToken',
        retryable:  true,
        maxRetries: 2,
        timeoutMs:  10_000,
      },
      ctx,
    );

    const body = res.json as {
      success?: boolean;
      code?:    string;
      data?:    { token?: string };
      token?:   string;
      error?:   { description?: string };
    } | null;

    if (res.status === 401 || body?.code === 'TOKEN-INVAL-0052') {
      throw new ProviderError({
        code:           'AUTH_ERROR',
        message:        'NALOPAY rejected Basic auth. Check NALOPAY_BASIC_AUTH is the 128-hex token with no "Basic " prefix.',
        providerKey:    'nalo',
        adapterVersion: 'v1',
        providerCode:   body?.code,
        httpStatus:     res.status,
      });
    }

    const token = body?.data?.token ?? body?.token;
    if (!res.status.toString().startsWith('2') || !token) {
      throw new ProviderError({
        code:           'PROVIDER_ERROR',
        message:        `NALOPAY token mint failed: ${body?.error?.description ?? `HTTP ${res.status}`}`,
        providerKey:    'nalo',
        adapterVersion: 'v1',
        providerCode:   body?.code,
        httpStatus:     res.status,
      });
    }

    const expiresAtMs = readExp(token, ctx);
    this.cached = { token, expiresAtMs };
    ctx.log('info', '[auth] NALOPAY JWT minted', {
      expiresInSec: Math.round((expiresAtMs - Date.now()) / 1000),
    });
    return token;
  }
}

function readExp(jwt: string, ctx: ProviderContext): number {
  try {
    const payload = jwt.split('.')[1];
    if (!payload) throw new Error('no payload segment');
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: number };
    if (typeof decoded.exp !== 'number') throw new Error('no exp claim');
    return decoded.exp * 1000;
  } catch (err) {
    ctx.log('warn', '[auth] Could not read exp from JWT; falling back to 600s TTL', { reason: String(err) });
    return Date.now() + FALLBACK_TTL_MS;
  }
}
