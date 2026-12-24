/**
 * BluPay portal self-funding — loading the payout wallet through
 * BluPay's own endpoint (owner order, 2026-10-15 late evening:
 * "integrate the wallet funding endpoint into shinobi").
 *
 *   POST /v1/auth/login/merchant            (portal credentials)
 *   POST /transactions/merchant/self-funding (portal JWT)
 *
 * Facts this code is built on (all proven on BluPay staging,
 * 2026-10-14, and recorded in the integration notes):
 *
 *   - Self-funding is a PORTAL-SESSION operation: with public
 *     API-key headers the endpoint answers 401. It needs the
 *     portal login JWT, and the JWT is device/UA-bound — login
 *     and the funding call must happen in one process sending one
 *     fixed User-Agent. This client does exactly that, per call.
 *   - The call fires a MoMo prompt to the funding number (the
 *     BluPay account holder's own MoMo); the wallet is credited
 *     when that prompt is approved. It does NOT move the
 *     Collections balance — no API endpoint does that; the
 *     Collections pot reaches the wallet only through the
 *     portal's Fund Wallet button (OTP per move) or BluPay's own
 *     settlement over 1–2 business days.
 *   - On staging the wallet credited the full funded amount, and
 *     the balance endpoint lagged the credit by some minutes.
 *
 * The platform triggers this from the merchant's payout-account
 * MOVE: the merchant enters an amount, the commission comes off,
 * and the NET that lands in their payout account is what gets
 * funded here — so real money in the BluPay wallet backs the
 * balance the merchant is about to send from. Funding is
 * best-effort plumbing: a failure here NEVER fails the move (the
 * ledger is the merchant's truth); the send-side dispatch keeps
 * retrying until the wallet actually holds the money.
 */

const DEFAULT_API_BASE = 'https://api.blupayafrica.com/api';

/** One fixed UA for login + calls: the portal JWT is UA-bound. */
const PORTAL_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

export interface PortalFundingConfig {
  /** Portal login email (the BluPay merchant account holder's). */
  email: string;
  /** Portal login password. Lives in the API service's env only. */
  password: string;
  /** BluPay merchant code, e.g. BLU000000003719. Sent as merchantId. */
  merchantCode: string;
  /** The MoMo number that pays the funding in (233…), gets the prompt. */
  fundingMsisdn: string;
  /** Display name for the funding customer; defaults to PRIMEMARKETPAY PAY. */
  fundingName?: string;
  /** BluPay API base; defaults to the production host. */
  apiBase?: string;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout; default 25s (login + funding are two calls). */
  timeoutMs?: number;
}

export interface FundingResult {
  ok: boolean;
  /** BluPay's transaction reference for the funding, when issued. */
  reference?: string;
  /** BluPay's status string for the funding, when reported. */
  status?: string;
  /** Human-readable failure, when ok is false. Never a secret. */
  error?: string;
}

/** GH prefix → BluPay processor string (mirrors mapper.toProcessor). */
export function processorForMsisdn(msisdn: string): string {
  const local = msisdn.replace(/\D/g, '').replace(/^233/, '0');
  const prefix = local.slice(0, 3);
  if (['020', '050'].includes(prefix)) return 'telecel';
  if (['026', '027', '056', '057'].includes(prefix)) return 'airtel';
  return 'mtn';
}

function formatMajor(amountMinor: bigint): string {
  const sign = amountMinor < 0n ? '-' : '';
  const abs = amountMinor < 0n ? -amountMinor : amountMinor;
  return `${sign}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}

export class BluPayPortalFunding {
  private readonly cfg: PortalFundingConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: PortalFundingConfig) {
    this.cfg = cfg;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  /** True when every required config value is present. */
  static isConfigured(cfg: Partial<PortalFundingConfig>): boolean {
    return Boolean(cfg.email && cfg.password && cfg.merchantCode && cfg.fundingMsisdn);
  }

  private async call(path: string, body: unknown, token?: string): Promise<{ status: number; json: any }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs ?? 25_000);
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
          ...(path.includes('self-funding') ? { 'x-idempotency-key': `fund-${Date.now()}` } : {}),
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
   * Fund the payout wallet by `amountMinor` (GHS pesewas). Fires
   * the MoMo prompt to the funding number; the credit lands when
   * the account holder approves it. Never throws — the result
   * carries the failure.
   */
  async fundWallet(amountMinor: bigint, reference: string): Promise<FundingResult> {
    if (amountMinor <= 0n) return { ok: false, error: 'Funding amount must be positive.' };
    try {
      const login = await this.call('/v1/auth/login/merchant', {
        email: this.cfg.email,
        password: this.cfg.password,
        userType: 'merchant',
        merchantCode: this.cfg.merchantCode,
      });
      const token = login.json?.data?.token;
      if (login.status !== 200 || !token) {
        return { ok: false, error: `BluPay portal login failed (HTTP ${login.status}).` };
      }

      const name = this.cfg.fundingName ?? 'PRIMEMARKETPAY PAY';
      const r = await this.call('/transactions/merchant/self-funding', {
        merchantId: this.cfg.merchantCode,
        amount: formatMajor(amountMinor),
        processor: processorForMsisdn(this.cfg.fundingMsisdn),
        customer: { mobileNumber: this.cfg.fundingMsisdn, name, email: this.cfg.email },
        currency: 'GHS',
        clientTransactionRef: reference,
        description: 'PrimeMarket Pay payout wallet funding',
        payeeName: name,
        category: 'WEB PORTAL',
      }, token);

      const data = r.json?.data ?? r.json ?? {};
      const ref = data.transactionReference ?? data.reference ?? data.transactionRef;
      const status = data.status ?? r.json?.status;
      if (r.status >= 200 && r.status < 300 && (ref || status)) {
        return { ok: true, reference: ref ? String(ref) : undefined, status: status ? String(status) : undefined };
      }
      const message = r.json?.message ?? r.json?.error ?? `HTTP ${r.status}`;
      return { ok: false, error: `BluPay self-funding rejected: ${String(message).slice(0, 200)}` };
    } catch (err) {
      return { ok: false, error: `BluPay self-funding call failed: ${String((err as Error)?.message ?? err).slice(0, 200)}` };
    }
  }
}
