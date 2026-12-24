/**
 * MojoPay account validation — the MojoPay twin of
 * BluPayChainValidation, feeding the same pre-prompt verification
 * gate in createPaymentIntent:
 *
 *   POST /v1/verifications/msisdn { mobile, provider }
 *     → 200 { status: "verified", profile: { first_name, last_name } }
 *
 * Outcomes mirror the BluPay checker's exactly:
 *   { ok: true, name }                        the number is a real MoMo account
 *   { ok: false, reason: 'no_account' }       MojoPay DEFINITIVELY says no such account
 *   { ok: false, reason: 'unavailable' }      anything else — the gate FAILS OPEN on this
 *
 * Nothing throws. Only an explicit not-found answer counts as
 * no_account; a timeout, a 5xx or an unreadable body is 'unavailable',
 * because striking a customer's number prefix on a gateway hiccup
 * would be worse than the fraud it prevents.
 */

import { MojoPayClient, type MojoPayClientConfig } from './client.js';
import { resolveProviderCode } from './mapper.js';

export type MomoNetwork = 'MTN' | 'TELECEL' | 'AIRTELTIGO';

export type AccountHolderResult =
  | { ok: true; name: string }
  | { ok: false; reason: 'no_account' | 'unavailable'; error?: string };

const NO_ACCOUNT_TEXT = /not.?found|no account|does not exist|unregistered|invalid (phone|number|msisdn|mobile)/i;

export class MojoPayValidation {
  private readonly client: MojoPayClient;

  constructor(cfg: MojoPayClientConfig) {
    this.client = new MojoPayClient(cfg);
  }

  static isConfigured(cfg: MojoPayClientConfig): boolean {
    return MojoPayClient.isConfigured(cfg);
  }

  /**
   * @param network  the network the customer claims
   * @param phone    the number, 233… or local 0… — normalised here
   */
  async validateAccountHolder(network: MomoNetwork, phone: string): Promise<AccountHolderResult> {
    if (!this.client.configured) {
      return { ok: false, reason: 'unavailable', error: 'MojoPay validation is not configured (client credentials missing)' };
    }
    const provider = resolveProviderCode(network, null);
    if (!provider) return { ok: false, reason: 'unavailable', error: `Unsupported network ${network}` };

    let res: { status: number; json: unknown };
    try {
      res = await this.client.request('POST', '/verifications/msisdn', {
        mobile: toInternationalMsisdn(phone),
        provider,
      });
    } catch (err) {
      return { ok: false, reason: 'unavailable', error: err instanceof Error ? err.message : String(err) };
    }

    const body = (res.json ?? {}) as Record<string, unknown>;

    if (res.status >= 200 && res.status < 300) {
      const status = typeof body.status === 'string' ? body.status.toLowerCase() : '';
      if (status === 'verified') {
        const profile = (body.profile ?? {}) as Record<string, unknown>;
        const name = [profile.first_name, profile.last_name]
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .join(' ')
          .trim();
        return { ok: true, name };
      }
      if (status === 'not_found' || status === 'unregistered' || status === 'invalid') {
        return { ok: false, reason: 'no_account' };
      }
      // A 2xx we cannot read as verified is not proof of anything.
      return { ok: false, reason: 'unavailable', error: `MojoPay verification answered status '${status || 'unknown'}'` };
    }

    const errText = bodyText(body);
    if (res.status === 404 || NO_ACCOUNT_TEXT.test(errText)) {
      return { ok: false, reason: 'no_account' };
    }
    return { ok: false, reason: 'unavailable', error: `MojoPay verification HTTP ${res.status}: ${errText.slice(0, 160)}` };
  }
}

function toInternationalMsisdn(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.startsWith('233')) return digits;
  if (digits.startsWith('0')) return `233${digits.slice(1)}`;
  return digits;
}

function bodyText(body: Record<string, unknown>): string {
  const err = (body.error ?? null) as Record<string, unknown> | null;
  const parts: string[] = [];
  if (err && typeof err.message === 'string') parts.push(err.message);
  if (err && typeof err.code === 'string') parts.push(err.code);
  if (typeof body.message === 'string') parts.push(body.message);
  if (typeof body.status === 'string') parts.push(body.status);
  return parts.join(' ');
}
