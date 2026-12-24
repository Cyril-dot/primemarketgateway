/**
 * Automatic Cloudflare overflow failover (owner order 2026-10-31).
 *
 * WHY THIS EXISTS: the chain's Proxy 1 is a Cloudflare Worker, and
 * Workers Free is capped account-wide (100k requests/day). Two
 * Cloudflare accounts were set up for exactly this — account 1
 * (activechuks19-207) and account 2 (shinobipay2) — but the code
 * never actually switched between them: every call went to one
 * BLUPAY_CHAIN_URL and died there when that account overflowed.
 * This module is the switch that was missing.
 *
 * WHAT TRIGGERS IT — AND WHAT DOES NOT:
 * - Triggers ONLY on a proven Cloudflare platform block: HTTP
 *   1015 (burst) or 1027 (daily quota), or a body carrying
 *   "Error 1015" / "Error 1027". Cloudflare platform blocks
 *   surface as 1015/1027 pages, NOT as 429 — so a plain 429 does
 *   NOT trigger failover.
 * - That distinction is what makes failover SAFE for money calls:
 *   a 1015/1027 means Cloudflare stopped the request before it
 *   reached the box or BluPay, so BluPay never saw it and the
 *   same request on the other worker cannot double-debit. A
 *   BluPay 429, by contrast, may mean BluPay saw (and throttled)
 *   the request — retrying it on another worker would still hit
 *   the same BluPay merchant quota and burn quota twice. So
 *   BluPay 429s are deliberately NOT failed over here.
 *
 * WHY NO SEAL CHANGE IS NEEDED: every direct-to-box shinobi
 * worker on both accounts shares the same gate→proxy1 seal
 * (PREV_SECRET) and the same proxy1→box seal (NEXT_SECRET) —
 * verified against the deploy specs in
 * ~/workspace/payment-proxy/cloudflare/.spec-*.json. So the
 * fallback worker accepts the primary seal, and the box accepts
 * the fallback worker's re-seal. No Render env change is needed
 * for the default fallback; BLUPAY_CHAIN_URL_FALLBACK /
 * BLUPAY_CHAIN_SEAL_FALLBACK only override it when set.
 */

/**
 * Account 1 (activechuks19-207) direct-to-box worker.
 *
 * Was shinobi2.activechuks19-207.workers.dev — changed 2026-11-09
 * after live A/B proof: the IDENTICAL sealed GH₵1 collect (same
 * body, same seal, no payeeName) returned 403 "Access denied:
 * Unauthorized Merchant/Service" via shinobi2, but 200 pending
 * (BP0Rwd4b1u17Q, prompt arrived) via shinobi. The deployed shinobi2
 * worker is broken in a way the repo copy cannot explain (same
 * account, same NEXT_URL on paper) — the API's failover must point
 * at the worker that provably works. If shinobi2 is ever redeployed
 * from the current proxy1.js and re-proven, this can go back.
 */
export const ACCOUNT1_WORKER = 'https://shinobi.activechuks19-207.workers.dev';
/** Account 2 (shinobipay2) worker. */
export const ACCOUNT2_WORKER = 'https://shinobi.shinobipay2.workers.dev';

/**
 * The other account's worker for a given primary chain URL, or
 * null when the primary is not one of the two known workers.
 * An explicit BLUPAY_CHAIN_URL_FALLBACK always wins over this
 * default — the caller resolves that first.
 */
export function resolveFallbackChainUrl(primaryUrl: string): string | null {
  const base = primaryUrl.replace(/\/+$/, '');
  if (base.includes('shinobipay2')) return ACCOUNT1_WORKER;
  if (base.includes('activechuks19-207')) return ACCOUNT2_WORKER;
  return null;
}

/**
 * True only for a proven Cloudflare platform block. A plain 429
 * is NOT a Cloudflare block (see module header) and must not
 * trigger a host switch.
 */
export function isCloudflareBlock(status: number, bodyText: string): boolean {
  if (status === 1015 || status === 1027) return true;
  return /error\s*10(15|27)/i.test(bodyText);
}
