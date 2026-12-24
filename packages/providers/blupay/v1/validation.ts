/**
 * BluPay portal account-holder validation — checking a MoMo number
 * BEFORE a prompt is sent to it (owner order, 2026-10-17).
 *
 *   POST /v1/auth/login/merchant                 (portal credentials)
 *   POST /transactions/account-holder-validation  (portal JWT)
 *        { telco, phone } → the registered account holder name
 *
 * Facts this code is built on:
 *
 *   - This is the lookup behind the portal's own External Transfer
 *     form: type a number, pick the network, and the form fills in
 *     the account holder's name automatically (never overridable).
 *     It is a PORTAL-SESSION operation like self-funding — the
 *     public API key gets nothing here; the JWT is device/UA-bound,
 *     so login and the validation call happen in one process under
 *     one fixed User-Agent, per check (the funding.ts pattern).
 *   - The public API's only number check is determine-processor,
 *     which names the NETWORK and says nothing about whether an
 *     account exists. This endpoint answers the other question:
 *     a live account returns its holder's name; a number with no
 *     MoMo account on that network returns no name.
 *
 * The platform calls this from the payment-intent handler as a
 * pre-prompt gate (see server.ts accountHolderCheck): a definitive
 * "no account" refuses the initiation before any prompt is sent
 * (and strikes the number's prefix like any other refusal); every
 * other failure — portal down, login refused, timeout, an error
 * shape we do not recognise — is reported 'unavailable' and the
 * payment proceeds. A verification outage must never block deposits.
 */

const DEFAULT_API_BASE = 'https://api.blupayafrica.com/api';

/** One fixed UA for login + calls: the portal JWT is UA-bound. */
const PORTAL_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

export interface PortalValidationConfig {
  /** Portal login email (the BluPay merchant account holder's). */
  email: string;
  /** Portal login password. Lives in the API service's env only. */
  password: string;
  /** BluPay merchant code, e.g. BLU000000003719. */
  merchantCode: string;
  /** BluPay API base; defaults to the production host. */
  apiBase?: string;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout; default 8s — this sits on the deposit path. */
  timeoutMs?: number;
}

export type AccountHolderResult =
  | { ok: true; name: string }
  | { ok: false; reason: 'no_account' | 'unavailable'; error?: string };

export type MomoNetwork = 'MTN' | 'TELECEL' | 'AIRTELTIGO';

/**
 * Platform network → the validation endpoint's telco vocabulary:
 * the API's lowercase words, NOT the portal UI's labels (BluPay's
 * own error, 2026-10-17: "Invalid telco. Supported values are:
 * mtn, airtel, telecel"). AirtelTigo's API value is "airtel".
 */
export function telcoForNetwork(network: MomoNetwork): string {
  switch (network) {
    case 'MTN':
      return 'mtn';
    case 'TELECEL':
      return 'telecel';
    case 'AIRTELTIGO':
      return 'airtel';
  }
}

/** The portal form works in local 0… numbers; accept 233… too. */
export function toLocalMsisdn(phone: string): string {
  const d = phone.replace(/\D/g, '');
  if (d.startsWith('233') && d.length === 12) return `0${d.slice(3)}`;
  return d;
}

/**
 * Error text that means "there is no such account" (as opposed to a
 * validation/config error, which must fail open). BluPay answers a
 * missing account either with an empty name on a 2xx or with a
 * not-found style message; both are definitive. Anything else —
 * auth failures, telco vocabulary complaints, 5xx — is not.
 */
export const NO_ACCOUNT_MESSAGE = /not found|no account|does not exist|doesn't exist|unregistered|invalid (phone|number|msisdn)/i;

export class BluPayPortalValidation {
  private readonly cfg: PortalValidationConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: PortalValidationConfig) {
    this.cfg = cfg;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  /** True when every required config value is present. */
  static isConfigured(cfg: Partial<PortalValidationConfig>): boolean {
    return Boolean(cfg.email && cfg.password && cfg.merchantCode);
  }

  private async call(path: string, body: unknown, token?: string): Promise<{ status: number; json: any }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs ?? 8_000);
    try {
      const res = await this.fetchImpl(`${(this.cfg.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '')}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': PORTAL_UA,
          // BluPay fences the portal API by web address: no portal
          // Origin/Referer → 403 "Unauthorized address", even from a
          // whitelisted IP (proven 2026-10-17; see chain.js).
          Origin: 'https://merchant.blupayafrica.com',
          Referer: token ? 'https://merchant.blupayafrica.com/' : 'https://merchant.blupayafrica.com/login/merchant',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
      return { status: res.status, json };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Confirm `phone` holds a live MoMo account on `network` and
   * return the registered holder name. Never throws — every failure
   * is classified: 'no_account' only on a definitive answer from
   * BluPay, 'unavailable' for everything else (the caller fails
   * open on it).
   */
  async validateAccountHolder(network: MomoNetwork, phone: string): Promise<AccountHolderResult> {
    try {
      const login = await this.call('/v1/auth/login/merchant', {
        email: this.cfg.email,
        password: this.cfg.password,
        userType: 'merchant',
        merchantCode: this.cfg.merchantCode,
      });
      const token = login.json?.data?.token;
      if (login.status !== 200 || !token) {
        return { ok: false, reason: 'unavailable', error: `BluPay portal login failed (HTTP ${login.status}).` };
      }

      const r = await this.call('/transactions/account-holder-validation', {
        telco: telcoForNetwork(network),
        phone: toLocalMsisdn(phone),
      }, token);

      const data = r.json?.data ?? r.json ?? {};
      const name = typeof data.name === 'string' ? data.name.trim() : '';
      if (r.status >= 200 && r.status < 300) {
        if (name) return { ok: true, name };
        return { ok: false, reason: 'no_account', error: 'BluPay returned no account holder for this number.' };
      }
      const message = String(r.json?.message ?? r.json?.error ?? `HTTP ${r.status}`);
      if (r.status >= 400 && r.status < 500 && NO_ACCOUNT_MESSAGE.test(message)) {
        return { ok: false, reason: 'no_account', error: message.slice(0, 200) };
      }
      return { ok: false, reason: 'unavailable', error: `BluPay validation rejected: ${message.slice(0, 200)}` };
    } catch (err) {
      return { ok: false, reason: 'unavailable', error: `BluPay validation call failed: ${String((err as Error)?.message ?? err).slice(0, 200)}` };
    }
  }
}
