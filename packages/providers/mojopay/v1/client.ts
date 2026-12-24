/**
 * Minimal MojoPay API client for the adapter's standalone helpers
 * (MojoPayCashout, MojoPayValidation).
 *
 * The PaymentProvider implementation in index.ts goes through the
 * shared HttpClient instead, because provider calls must record
 * attempts and obey the timeout-is-AMBIGUOUS rule. The refund sender
 * and the account checker are separate operational paths with their
 * own never-throw contracts (they mirror BluPayChainCashout /
 * BluPayChainValidation, which likewise use raw fetch against the
 * sealed chain), so they use this small client: OAuth token fetch +
 * cache, bearer calls, abort timeout. Transport failures THROW —
 * each caller translates them into its own outcome vocabulary.
 */

export interface MojoPayClientConfig {
  clientId?: string;
  clientSecret?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = 'https://omni.mojo-pay.com/v1';
const TOKEN_REFRESH_MARGIN_MS = 60_000;

export class MojoPayClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private tokenState: { accessToken: string; expiresAtMs: number } | null = null;

  constructor(cfg: MojoPayClientConfig) {
    this.clientId = cfg.clientId ?? '';
    this.clientSecret = cfg.clientSecret ?? '';
    this.baseUrl = (cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.timeoutMs = cfg.timeoutMs ?? 20_000;
  }

  static isConfigured(cfg: MojoPayClientConfig): boolean {
    return Boolean(cfg.clientId && cfg.clientSecret);
  }

  get configured(): boolean {
    return Boolean(this.clientId && this.clientSecret);
  }

  async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: unknown }> {
    const token = await this.accessToken();
    const res = await this.raw(method, `${this.baseUrl}${path}`, body, {
      authorization: `Bearer ${token}`,
      ...headers,
    });
    if (res.status === 401) this.tokenState = null;
    return res;
  }

  private async accessToken(): Promise<string> {
    if (this.tokenState && Date.now() < this.tokenState.expiresAtMs - TOKEN_REFRESH_MARGIN_MS) {
      return this.tokenState.accessToken;
    }
    const res = await this.raw('POST', `${this.baseUrl}/oauth/token`, {
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });
    const body = (res.json ?? {}) as Record<string, unknown>;
    const token = typeof body.access_token === 'string' ? body.access_token : '';
    if (res.status < 200 || res.status >= 300 || !token) {
      throw new Error(`MojoPay OAuth failed (HTTP ${res.status})`);
    }
    const expiresInSec = typeof body.expires_in === 'number' ? body.expires_in : 1200;
    this.tokenState = { accessToken: token, expiresAtMs: Date.now() + expiresInSec * 1000 };
    return token;
  }

  private async raw(
    method: 'GET' | 'POST',
    url: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, json };
    } finally {
      clearTimeout(timer);
    }
  }
}
