/**
 * Flutterwave v4 authentication.
 *
 * v4 dropped static secret keys for OAuth 2.0 client-credentials against a
 * Keycloak IDP. Tokens are short-lived (~10 minutes), so this is structurally
 * the same problem as NALOPAY's 15-minute JWT and gets the same shape of answer:
 * cache, refresh early, single-flight the mint.
 *
 * The token endpoint is realm-wide and identical for sandbox and production —
 * only the credentials differ. That is a footgun: a sandbox client_id will
 * happily mint a valid-looking token that then 403s against the production API.
 * If you see auth errors only on live traffic, check WHICH credentials the
 * config row loaded before you check anything else.
 */

import { HttpClient, type ProviderContext } from '@primemarketpay/providers-shared';
import { ProviderError } from '@primemarketpay/providers-contract';

const TOKEN_URL = 'https://idp.flutterwave.com/realms/flutterwave/protocol/openid-connect/token';
const REFRESH_MARGIN_MS = 60_000; // Flutterwave's own docs recommend ≥1 min early

export class FlutterwaveTokenProvider {
  private token: string | null = null;
  private expiresAtMs = 0;
  private inFlight: Promise<string> | null = null;

  constructor(
    private readonly http: HttpClient,
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly tokenUrl: string = TOKEN_URL,
  ) {}

  async currentToken(ctx: ProviderContext): Promise<string> {
    if (this.token && this.expiresAtMs - REFRESH_MARGIN_MS > Date.now()) return this.token;
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.mint(ctx).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  invalidate(): void {
    this.token = null;
    this.expiresAtMs = 0;
  }

  private async mint(ctx: ProviderContext): Promise<string> {
    const res = await this.http.send(
      {
        method: 'POST',
        url: this.tokenUrl,
        form: {
          client_id: this.clientId,
          client_secret: this.clientSecret,
          grant_type: 'client_credentials',
        },
        operation: 'flutterwave.token',
        retryable: true,
        maxRetries: 2,
        timeoutMs: 10_000,
      },
      ctx,
    );

    const body = res.json as { access_token?: string; expires_in?: number; error?: string; error_description?: string } | null;

    if (res.status === 401 || res.status === 400 || !body?.access_token) {
      throw new ProviderError({
        code: 'AUTH_ERROR',
        message: `Flutterwave token mint failed: ${body?.error_description ?? body?.error ?? `HTTP ${res.status}`}. Verify the client_id/client_secret pair matches this environment.`,
        providerKey: 'flutterwave',
        adapterVersion: 'v4',
        httpStatus: res.status,
      });
    }

    // Trust expires_in, but floor it — a provider bug that returns 0 or a
    // negative would otherwise put us in a mint-per-request hot loop.
    const ttlSec = Math.max(body.expires_in ?? 600, 120);
    this.token = body.access_token;
    this.expiresAtMs = Date.now() + ttlSec * 1000;

    ctx.log('info', '[flutterwave][auth] access token minted', { expiresInSec: ttlSec });
    return this.token;
  }
}
