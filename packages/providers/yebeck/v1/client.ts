/**
 * Minimal Yebeck API client for the adapter's standalone helpers
 * (account-name lookup, gateway balance).
 *
 * The PaymentProvider implementation in index.ts goes through the
 * shared HttpClient instead, because provider calls must record
 * attempts and obey the timeout-is-AMBIGUOUS rule. The account
 * checker and the balance reader are separate operational paths with
 * their own never-throw contracts (they mirror MojoPayClient, which
 * likewise uses raw fetch for its cashout/validation helpers), so
 * they use this small client: bearer auth, abort timeout.
 * Transport failures THROW — each caller translates them into its
 * own outcome vocabulary.
 *
 * Live only. Yebeck has no test mode, no sandbox, no test keys.
 */

import { num, str, unwrapData } from './mapper.js';

export interface YebeckClientConfig {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export const YEBECK_DEFAULT_BASE_URL = 'https://api.yebeck.com/api/v1';
const DEFAULT_TIMEOUT_MS = 15_000;

export class YebeckClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(cfg: YebeckClientConfig) {
    this.apiKey = cfg.apiKey ?? '';
    this.baseUrl = (cfg.baseUrl || YEBECK_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  static isConfigured(cfg: YebeckClientConfig): boolean {
    return Boolean(cfg.apiKey);
  }

  get configured(): boolean {
    return Boolean(this.apiKey);
  }

  /**
   * One authenticated call. GET /banks is public — pass
   * { auth: false } for it. Returns status + parsed JSON (null when
   * the body is not JSON). Throws on timeout / transport failure.
   */
  async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    opts: { auth?: boolean } = {},
  ): Promise<{ status: number; json: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(opts.auth === false ? {} : { authorization: `Bearer ${this.apiKey}` }),
        },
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

  /**
   * GET /account-balance → { available, pending, ledger, currency }.
   * Returns null on any non-2xx; throws on timeout / transport.
   */
  async getAccountBalance(): Promise<{
    available: number;
    pending: number;
    ledger: number;
    currency: string;
  } | null> {
    const res = await this.request('GET', '/account-balance');
    if (res.status < 200 || res.status >= 300) return null;
    const body = unwrapData(res.json);
    const available = num(body.available);
    if (available === undefined) return null;
    return {
      available,
      pending: num(body.pending) ?? 0,
      ledger: num(body.ledger) ?? 0,
      currency: str(body.currency) ?? 'GHS',
    };
  }

  /**
   * POST /account-name { type: "momo"|"bank", network/bank_code,
   * account_number } → the account holder's name, or null ONLY
   * when Yebeck answers 422 (no account on that network). A 2xx
   * that names nobody returns '' (empty string) — a DISTINCT
   * signal from the 422: Yebeck answered but gave no name, which
   * must never read as a definitive refusal. Any OTHER non-2xx
   * (401 bad key, 429, 5xx) THROWS: a failed call must never read
   * as "no account" — callers translate a throw into 'unavailable'
   * (fail open at the payer check, fail closed at money-out), while
   * a null is a definitive refusal. Throws on timeout / transport.
   *
   * (Owner order 2026-11-27, PERMANENT: the lookup must never
   * block a payment — the create path is advisory-only and the
   * /yebeck step fails open on a missing name, so the '' case
   * exists so callers can tell "answered, no name" from "no
   * account" in the log instead of conflating them.)
   */
  async lookupAccountName(input: {
    type: 'momo' | 'bank';
    network?: 'mtn' | 'telecel' | 'at';
    bankCode?: string;
    accountNumber: string;
  }): Promise<string | null> {
    const body: Record<string, string> = {
      type: input.type,
      account_number: input.accountNumber,
    };
    if (input.type === 'momo' && input.network) body.network = input.network;
    if (input.type === 'bank' && input.bankCode) body.bank_code = input.bankCode;
    const res = await this.request('POST', '/account-name', body);
    if (res.status === 422) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Yebeck account-name lookup failed (HTTP ${res.status})`);
    }
    const data = unwrapData(res.json);
    const name = str(data.account_name);
    // 2xx with no name: '' — NOT null. Only the 422 above is
    // "no account"; an answered-but-nameless lookup is a distinct
    // outcome callers fail open on.
    return name ?? '';
  }

  /** GET /banks — public, no auth. Returns the raw entries. */
  async listBanks(): Promise<{ status: number; json: unknown }> {
    return this.request('GET', '/banks', undefined, { auth: false });
  }
}
