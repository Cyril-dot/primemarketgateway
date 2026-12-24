/**
 * Passwords and session tokens.
 *
 * WHY SCRYPT AND NOT BCRYPT OR ARGON2
 *
 * Both of those need a native module, which means a compiler on
 * every machine and a rebuild on every Node upgrade. `scrypt` is
 * in `node:crypto`, is memory-hard, and is what OWASP lists as
 * acceptable. A dependency you do not have cannot break your
 * deploy at 2am.
 *
 * The stored format carries its own parameters:
 *
 *   scrypt$N$r$p$salt$hash
 *
 * so the cost can be raised later and old hashes still verify.
 * A bare hash with the parameters living in code is a hash you
 * can never upgrade.
 */

import { randomBytes, scrypt, timingSafeEqual, createHash } from "node:crypto";

/**
 * `promisify` picks the 3-argument scrypt overload, which drops
 * the options object where N, r and p live. Wrapping it by hand
 * keeps the cost parameters, which are the entire point of using
 * scrypt rather than a plain hash.
 */
function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derived) =>
      err ? reject(err) : resolve(derived as Buffer),
    );
  });
}

// N=2^15 costs roughly 100ms per hash on modest hardware. That is
// slow enough to make offline cracking expensive and fast enough
// that a login does not feel broken.
const N = 32768;
const r = 8;
const p = 1;
const KEY_LEN = 64;

export async function hashPassword(plain: string): Promise<string> {
  if (plain.length < 12) {
    throw new Error("Password must be at least 12 characters.");
  }
  const salt = randomBytes(16);
  const key = await scryptAsync(plain, salt, KEY_LEN, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

/**
 * Verify. Reads the parameters out of the stored value rather
 * than assuming the current constants, so raising the cost does
 * not lock out every existing user.
 */
export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  try {
    const [scheme, sN, sR, sP, salt64, hash64] = stored.split("$");
    if (scheme !== "scrypt") return false;

    const key = await scryptAsync(plain, Buffer.from(salt64, "base64"), KEY_LEN, {
      N: Number(sN),
      r: Number(sR),
      p: Number(sP),
      maxmem: 128 * 1024 * 1024,
    });

    const expected = Buffer.from(hash64, "base64");
    if (expected.length !== key.length) return false;
    return timingSafeEqual(key, expected);
  } catch {
    return false;
  }
}

/** True when the stored hash used weaker parameters and should be re-hashed on next login. */
export function needsRehash(stored: string): boolean {
  const [scheme, sN] = stored.split("$");
  return scheme !== "scrypt" || Number(sN) < N;
}

/* ------------------------------------------------------------------ *
 * Session tokens
 * ------------------------------------------------------------------ */

export interface MintedSession {
  /** Goes in the cookie. Shown once, never stored. */
  readonly token: string;
  /** Goes in the database. */
  readonly tokenHash: string;
}

/**
 * 32 bytes of CSPRNG output. Only the hash is stored, so a
 * database dump does not hand over live sessions.
 *
 * SHA-256 rather than scrypt here on purpose: the token is
 * already high-entropy random, so there is no dictionary to
 * attack and a slow hash would only slow every request.
 */
export function mintSession(): MintedSession {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/* ------------------------------------------------------------------ *
 * Cookies
 * ------------------------------------------------------------------ */

export const MERCHANT_COOKIE = "primemarketpay_session";
export const ADMIN_COOKIE = "primemarketpay_admin";

/**
 * Separate cookie names for separate realms.
 *
 * HttpOnly so JavaScript cannot read it. SameSite is None when
 * the cookie is Secure (production): the web UI calls the API
 * cross-origin, straight at the Railway host, so a Lax cookie
 * would never be sent on those fetches and the session would not
 * persist. SameSite=None without Secure is rejected by browsers,
 * so local dev (secure off) keeps Lax. The admin cookie is
 * additionally scoped to /admin, so it is never sent to
 * merchant-facing routes at all.
 */
export function sessionCookie(
  name: string,
  token: string,
  opts: { maxAgeSeconds: number; secure: boolean; path?: string },
): string {
  const parts = [
    `${name}=${token}`,
    "HttpOnly",
    opts.secure ? "SameSite=None" : "SameSite=Lax",
    `Path=${opts.path ?? "/"}`,
    `Max-Age=${opts.maxAgeSeconds}`,
  ];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * Clearing must carry the same attributes as the cookie it
 * deletes: a Secure cookie cannot be overwritten by a
 * non-Secure Set-Cookie, so in production the clear carries
 * SameSite=None; Secure too, or the session survives sign-out.
 */
export function clearCookie(name: string, path = "/", secure = false): string {
  const parts = [
    `${name}=`,
    "HttpOnly",
    secure ? "SameSite=None" : "SameSite=Lax",
    `Path=${path}`,
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Admin roles
 * ------------------------------------------------------------------ */

export type AdminRole = "support" | "reviewer" | "finance" | "owner";

/**
 * What each role may do.
 *
 * Support is deliberately read-only plus complaints. The person
 * answering the phone at 4pm on a Friday should not be able to
 * release a payout, however convenient it would be.
 */
const CAPABILITIES: Record<AdminRole, readonly string[]> = {
  support: ["merchants.read", "payments.read", "complaints.read", "complaints.write"],
  reviewer: ["merchants.read", "payments.read", "complaints.read", "kyb.decide", "merchants.suspend"],
  finance: ["merchants.read", "payments.read", "complaints.read", "payouts.read", "payouts.approve", "income.read"],
  owner: ["*"],
};

export function can(role: AdminRole, capability: string): boolean {
  const caps = CAPABILITIES[role];
  return caps.includes("*") || caps.includes(capability);
}

/**
 * Above this, a payout needs a second admin.
 *
 * GHS 5,000 in pesewas. Low enough that routine releases still
 * get a second pair of eyes, high enough that small merchant
 * withdrawals are not blocked waiting for a colleague.
 */
export const DUAL_APPROVAL_THRESHOLD_MINOR = 500_000n;
