/**
 * BluPay account-holder validation THROUGH THE SEALED CHAIN
 * (owner order, 2026-10-17).
 *
 * Why this exists alongside validation.ts (the direct portal
 * client): BluPay refuses portal logins from unrecognised IPs —
 * the platform's Render egress is not whitelisted, so the direct
 * client's login gets a 403 "Unauthorized address" in production
 * and every check degrades to 'unavailable'. The chain's Proxy 2
 * host IS whitelisted and holds the portal session (chain.js
 * ADAPTERS.blupayPortal), so the check rides the same sealed chain
 * as collections: POST {chainUrl}/portal/validate, HMAC-sealed
 * exactly like the adapter's chain calls.
 *
 * Chain contract (chain.js /portal/validate): body { telco, phone }
 * with the phone in LOCAL 0… form; a 2xx BluPay answer is normalised
 * to 200 { name } ("" when BluPay names nobody); a BluPay non-2xx
 * passes through verbatim; chain-side failures answer 404
 * { error: "not found" } (old build), 401 (seal rejected) or 502
 * { error: "portal leg failure" }.
 *
 * Result contract — identical to BluPayPortalValidation, so the
 * deposit gate cannot tell the two routes apart:
 *   { ok: true, name }                  the account exists
 *   { ok: false, reason: 'no_account' } BluPay definitively said no
 *   { ok: false, reason: 'unavailable' } anything else; the gate
 *                                       fails open on this
 * Nothing here ever throws: a transport failure IS 'unavailable',
 * so a chain or portal outage can never wedge deposit creation.
 */

import { hmacSha256Hex } from '@primemarketpay/providers-shared';
import { isCloudflareBlock, resolveFallbackChainUrl } from './chain-failover.js';

import {
  NO_ACCOUNT_MESSAGE,
  telcoForNetwork,
  toLocalMsisdn,
  type AccountHolderResult,
  type MomoNetwork,
} from './validation.js';

export interface BluPayChainValidationConfig {
  /** Proxy 1 base URL (BLUPAY_CHAIN_URL; no trailing slash needed). */
  chainUrl: string;
  /** The gate→proxy1 chain seal (BLUPAY_CHAIN_SEAL). Never logged. */
  chainSeal: string;
  /** Optional explicit overflow worker (BLUPAY_CHAIN_URL_FALLBACK). */
  fallbackChainUrl?: string;
  /** Optional seal for the fallback worker (BLUPAY_CHAIN_SEAL_FALLBACK). Defaults to chainSeal. */
  fallbackChainSeal?: string;
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-call timeout in ms. Default 8s — deposit creation waits on this. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 8_000;

export class BluPayChainValidation {
  private readonly chainUrl: string;
  private readonly chainSeal: string;
  private readonly fallbackUrl: string | null;
  private readonly fallbackSeal: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(cfg: BluPayChainValidationConfig) {
    this.chainUrl = cfg.chainUrl.replace(/\/+$/, '');
    this.chainSeal = cfg.chainSeal;
    const explicit = (cfg.fallbackChainUrl ?? '').replace(/\/+$/, '');
    const resolved = explicit || resolveFallbackChainUrl(this.chainUrl);
    this.fallbackUrl = resolved && resolved !== this.chainUrl ? resolved : null;
    this.fallbackSeal = cfg.fallbackChainSeal || cfg.chainSeal;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  static isConfigured(cfg: Partial<BluPayChainValidationConfig>): boolean {
    return Boolean(cfg.chainUrl && cfg.chainSeal);
  }

  async validateAccountHolder(network: MomoNetwork, phone: string): Promise<AccountHolderResult> {
    const payload = { telco: telcoForNetwork(network), phone: toLocalMsisdn(phone) };
    const rawBody = JSON.stringify(payload);

    // One sealed attempt against one worker. Validation is a
    // read — no money moves — so a transport failure is also
    // safe to fail over, unlike a money call.
    const attempt = async (url: string, seal: string): Promise<Response> => {
      const ts = String(Date.now());
      const sig = hmacSha256Hex(seal, `${ts}.${rawBody}`);
      return this.fetchImpl(`${url}/portal/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-chain-ts': ts, 'x-chain-sig': sig },
        body: rawBody,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    };

    let res: Response;
    let resText: string;
    try {
      res = await attempt(this.chainUrl, this.chainSeal);
      resText = await res.text();
      // AUTOMATIC OVERFLOW (owner order 2026-10-31): same rule
      // as the adapter — a proven Cloudflare platform block
      // (1015/1027) gets one attempt on the other account's
      // worker; a plain BluPay 429 does not.
      if (isCloudflareBlock(res.status, resText) && this.fallbackUrl) {
        res = await attempt(this.fallbackUrl, this.fallbackSeal);
        resText = await res.text();
      }
    } catch (err) {
      // Transport failure on the primary: try the other worker
      // once, since this read moves no money.
      if (this.fallbackUrl) {
        try {
          res = await attempt(this.fallbackUrl, this.fallbackSeal);
          resText = await res.text();
        } catch (err2) {
          return { ok: false, reason: 'unavailable', error: `chain validation request failed: ${String((err2 as Error)?.message ?? err2)}` };
        }
      } else {
        return { ok: false, reason: 'unavailable', error: `chain validation request failed: ${String((err as Error)?.message ?? err)}` };
      }
    }

    let body: any = null;
    try {
      body = JSON.parse(resText);
    } catch {
      body = null;
    }

    if (res.status >= 200 && res.status < 300) {
      const name = typeof body?.name === 'string' ? body.name.trim() : '';
      // The chain normalises a BluPay 2xx to { name }; an empty name
      // is BluPay saying the number holds no account on that network.
      return name ? { ok: true, name } : { ok: false, reason: 'no_account' };
    }

    // A BluPay refusal passed through the chain verbatim: only a
    // not-found style MESSAGE is a definitive no-account. BluPay
    // refusals carry `message`; chain-side failures carry `error`
    // instead — and the chain's own 404 body is literally
    // { error: "not found" } (an old build that lacks the portal
    // ops), which must never be read as BluPay saying no-account.
    const message = [body?.message, body?.data?.message]
      .find((v): v is string => typeof v === 'string' && v.length > 0);
    if (res.status >= 400 && res.status < 500 && message && NO_ACCOUNT_MESSAGE.test(message)) {
      return { ok: false, reason: 'no_account', error: message };
    }
    const detail = message ?? (typeof body?.error === 'string' ? body.error : undefined);
    return { ok: false, reason: 'unavailable', error: `chain validation answered HTTP ${res.status}${detail ? `: ${detail}` : ''}` };
  }
}
