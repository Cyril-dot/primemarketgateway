/**
 * Sessions.
 *
 * Server-side and revocable. The whole reason for not using
 * stateless JWTs: when an admin account is compromised you need
 * every session dead immediately, and a JWT stays valid until it
 * expires no matter what you do.
 */

import type { NeonQueryFunction } from "@neondatabase/serverless";

export interface SessionSubject {
  kind: "merchant" | "admin";
  userId: string;
  /**
   * Absent until the person has an approved merchant account.
   *
   * A user can hold an account, read the docs and use the sandbox
   * before applying to take money, so every consumer must handle
   * this being undefined rather than assuming a merchant exists.
   */
  merchantId?: string;
  merchantStatus?: string;
  role?: string;
}

export class SessionRepo {
  constructor(private readonly sql: NeonQueryFunction<false, false>) {}

  async create(input: {
    tokenHash: string;
    merchantUserId?: string;
    adminUserId?: string;
    ip?: string;
    userAgent?: string;
    ttlSeconds: number;
  }): Promise<void> {
    await this.sql`
      INSERT INTO sessions (token_hash, merchant_user_id, admin_user_id, ip, user_agent, expires_at)
      VALUES (${input.tokenHash},
              ${input.merchantUserId ?? null}::uuid,
              ${input.adminUserId ?? null}::uuid,
              ${input.ip ?? null}::inet,
              ${input.userAgent ?? null},
              now() + make_interval(secs => ${input.ttlSeconds}))
    `;
  }

  /**
   * Resolve a token to a subject.
   *
   * Checks revocation, expiry, AND the current status of the
   * account behind it. A merchant suspended two minutes ago must
   * not keep working from an open tab, so status is read live
   * rather than trusted from whatever it was at login.
   */
  async resolve(tokenHash: string): Promise<SessionSubject | null> {
    const rows = (await this.sql`
      SELECT s.merchant_user_id, s.admin_user_id,
             mu.merchant_id, mu.role AS merchant_role, m.status AS merchant_status,
             au.role AS admin_role, au.disabled_at
      FROM sessions s
      LEFT JOIN merchant_users mu ON mu.id = s.merchant_user_id
      LEFT JOIN merchants m ON m.id = mu.merchant_id
      LEFT JOIN admin_users au ON au.id = s.admin_user_id
      WHERE s.token_hash = ${tokenHash}
        AND s.revoked_at IS NULL
        AND s.expires_at > now()
    `) as unknown as Array<Record<string, string | null>>;

    if (!rows.length) return null;
    const r = rows[0];

    if (r.admin_user_id) {
      if (r.disabled_at) return null;
      return { kind: "admin", userId: r.admin_user_id, role: r.admin_role ?? "support" };
    }

    // A suspended merchant's session dies immediately, but a user
    // with no merchant at all is perfectly valid.
    if (r.merchant_status === "suspended" || r.merchant_status === "closed") return null;
    return {
      kind: "merchant",
      userId: r.merchant_user_id as string,
      merchantId: r.merchant_id ?? undefined,
      merchantStatus: r.merchant_status ?? undefined,
      role: r.merchant_role ?? undefined,
    };
  }

  async touch(tokenHash: string): Promise<void> {
    void this.sql`UPDATE sessions SET last_seen_at = now() WHERE token_hash = ${tokenHash}`.catch(() => {});
  }

  async revoke(tokenHash: string, reason = "signed out"): Promise<void> {
    await this.sql`
      UPDATE sessions SET revoked_at = now(), revoked_reason = ${reason}
      WHERE token_hash = ${tokenHash} AND revoked_at IS NULL
    `;
  }

  /** Every session for a user. Used on password change and on suspension. */
  async revokeAllForMerchantUser(userId: string, reason: string): Promise<void> {
    await this.sql`
      UPDATE sessions SET revoked_at = now(), revoked_reason = ${reason}
      WHERE merchant_user_id = ${userId}::uuid AND revoked_at IS NULL
    `;
  }

  async listForMerchantUser(userId: string) {
    const rows = (await this.sql`
      SELECT id, ip::text AS ip, user_agent, created_at, last_seen_at, revoked_at
      FROM sessions WHERE merchant_user_id = ${userId}::uuid
      ORDER BY created_at DESC LIMIT 20
    `) as unknown as Array<Record<string, string | null>>;
    return rows;
  }
}
