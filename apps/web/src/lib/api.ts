/**
 * Browser-side API helper.
 *
 * Always `credentials: "include"` so the session cookie rides
 * along. The cookie is HttpOnly, so no token is ever handled in
 * JavaScript: nothing to leak through an XSS.
 *
 * Session calls go SAME-ORIGIN, through the Next.js rewrite
 * (/api/v1/* -> the live API, see next.config.mjs) — never
 * straight at the API host. The session cookie is
 * SameSite=None; Secure, which Chrome and Firefox accept
 * cross-origin — but iOS Safari blocks third-party cookies, so
 * a cookie set by a direct cross-origin call is discarded and
 * the very next authenticated request 401s. That is exactly
 * what happened to iPhone signups on 2026-11-23: register
 * returned 201, the cookie never stuck, GET /apply 401'd and
 * the submit flow bounced the user to /login. Through the
 * rewrite the cookie is first-party (host primemarketgateway-murex.vercel.app)
 * and Safari stores it like any other.
 *
 * Default is `credentials: "include"` — but a caller may pass
 * `credentials: "omit"` in `init` to override it. That is for
 * PUBLIC routes only (payment links, checkout): they are
 * capability-authenticated by slug / client_secret, need no
 * session, and the server answers them with a bare `*` — a
 * credentialed fetch to one is blocked by the browser at the
 * preflight. Public calls stay DIRECT at the API host (no
 * cookie involved, so Safari's third-party block cannot touch
 * them). Never pass "omit" on a route that reads the
 * session (/v1/me, /v1/admin, /v1/auth, /v1/apply).
 *
 * NEXT_PUBLIC_PRIMEMARKETPAY_API_URL overrides the host when set;
 * the default is the live API, following the codebase's
 * existing fallback pattern — no new env var is required.
 */
export const API_BASE =
  process.env.NEXT_PUBLIC_PRIMEMARKETPAY_API_URL ?? "https://primemarketgateway.onrender.com";

/** Same-origin session base: the Next.js rewrite to the API. */
export const SESSION_BASE = "/api/v1";

export class ApiError extends Error {
  /**
   * Anything else the error carried, such as the list of outstanding
   * requirements on an incomplete application. Without this the UI
   * can only show a message, and "incomplete" on its own leaves the
   * user hunting for what is missing.
   */
  readonly details: Record<string, unknown>;

  constructor(readonly status: number, readonly code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
    this.details = details;
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  // Session calls go same-origin (rewrite) so the session
  // cookie is first-party — see the header comment. Public
  // calls (credentials "omit") go direct to the API host.
  const base = init.credentials === "omit" ? `${API_BASE}/v1` : SESSION_BASE;
  const res = await fetch(`${base}${path}`, {
    // Default credentials: "include", overridable per call —
    // public routes pass "omit" (see the header comment).
    credentials: "include",
    ...init,
    // FIX: this had no cache directive at all, which on Vercel/Next.js
    // can mean a GET request gets served from cache rather than hitting
    // the route handler fresh — this was masking whether a fix to a
    // route had actually taken effect or was still serving a stale
    // cached response from before the fix. Every dashboard call is
    // either a mutation or reflects live account state; nothing here
    // should ever be cached.
    cache: "no-store",
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });

  const text = await res.text();
  let body: unknown = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      // A non-JSON body — a proxy or platform error page (a plain-text
      // 500, say) — must not reach the UI as a raw parser exception
      // ("Unexpected token ... is not valid JSON"). Fail with a clean,
      // human ApiError keyed to the HTTP status instead.
      if (!res.ok) {
        throw new ApiError(res.status, "unknown", `Request failed (${res.status})`);
      }
      throw new ApiError(res.status, "invalid_response", "The server returned an unreadable response.");
    }
  }

  if (!res.ok) {
    const err = (body as { error?: Record<string, unknown> } | null)?.error ?? {};
    throw new ApiError(
      res.status,
      (err.code as string) ?? "unknown",
      (err.message as string) ?? `Request failed (${res.status})`,
      err,
    );
  }
  return body as T;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  GHS: "GH\u20B5",
  NGN: "\u20A6",
};

/**
 * Minor units to a display string.
 *
 * 2026 Nigeria expansion: this used to hardcode "GH₵" regardless of what
 * was actually being displayed — harmless while every balance was GHS,
 * but now that merchants can hold NGN too it would have shown a Nigerian
 * merchant's naira balance with a cedi sign, which is the kind of thing
 * that gets a support ticket titled "why does it say GHS, I sell in
 * Lagos". Kept the name `ghs` for now since every existing call site
 * passes only an amount — changing the signature to require a currency
 * argument everywhere would be a much bigger diff than this fix needs to make.
 * New code should prefer `formatMoney(minor, currency)` below.
 */
export function ghs(minor: string | number | bigint): string {
  return formatMoney(minor, "GHS");
}

export function formatMoney(minor: string | number | bigint, currency: string): string {
  const n = BigInt(minor);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const major = (abs / 100n).toLocaleString("en-GH");
  const decimals = String(abs % 100n).padStart(2, "0");
  const symbol = CURRENCY_SYMBOLS[currency] ?? currency + " ";
  return `${neg ? "-" : ""}${symbol} ${major}.${decimals}`;
}
