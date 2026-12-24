/**
 * Identity repository: authenticate a request, and make retries safe.
 *
 * Two jobs, both on the hot path of every API call.
 */

import { randomUUID } from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import type { Mode } from './payments-repo.js';

export interface ApiKeyLookup {
  key: {
    id: string;
    merchantId: string;
    mode: Mode;
    keyType: 'publishable' | 'secret';
    keyHash: string;
    revokedAt: Date | null;
  };
  merchant: {
    id: string;
    publicId: string;
    status: string;
  };
}

export class IdentityRepo {
  constructor(private readonly sql: NeonQueryFunction<false, false>) {}

  /**
   * Find the one candidate key by its lookup prefix.
   *
   * The prefix is stored in the clear and uniquely indexed, so this is a single
   * index hit. The caller then compares the full hash in constant time. Without
   * the prefix you would hash the presented key against every row in the table
   * on every request — slow, and a timing oracle.
   */
  async findApiKeyByPrefix(lookupPrefix: string): Promise<ApiKeyLookup | null> {
    const rows = (await this.sql`
      SELECT k.id, k.merchant_id, k.mode, k.key_type, k.key_hash, k.revoked_at,
             m.public_id, m.status
      FROM api_keys k
      JOIN merchants m ON m.id = k.merchant_id
      WHERE k.lookup_prefix = ${lookupPrefix}
    `) as unknown as Array<Record<string, string | null>>;

    if (!rows.length) return null;
    const r = rows[0];

    return {
      key: {
        id: r.id as string,
        merchantId: r.merchant_id as string,
        mode: r.mode as Mode,
        keyType: r.key_type as 'publishable' | 'secret',
        keyHash: r.key_hash as string,
        revokedAt: r.revoked_at ? new Date(r.revoked_at) : null,
      },
      merchant: {
        id: r.merchant_id as string,
        publicId: r.public_id as string,
        status: r.status as string,
      },
    };
  }

  /** Fire-and-forget. Never let a stats update fail a payment. */
  touchApiKey(apiKeyId: string): void {
    void this.sql`UPDATE api_keys SET last_used_at = now() WHERE id = ${apiKeyId}::uuid`.catch(() => {});
  }

  /**
   * Claim an idempotency key.
   *
   * Three outcomes, and the third is the interesting one:
   *
   *   'proceed'   first time seeing this key — go do the work
   *   'replay'    same key, same body — return the stored response
   *   'conflict'  same key, DIFFERENT body — refuse with 409
   *
   * That last case almost always means a bug in the caller's retry logic. We
   * could guess which body they meant; telling them is better, and the
   * alternative is charging a customer an amount they did not intend.
   *
   * 'in_flight' means a concurrent request holds the lock — the caller should
   * return 409 and let the client retry, rather than racing it.
   */
  async claimIdempotencyKey(
    merchantId: string,
    key: string,
    mode: Mode,
    requestHash: string,
  ): Promise<
    | { outcome: 'proceed' }
    | { outcome: 'replay'; status: number; body: unknown }
    | { outcome: 'conflict'; reason: string }
    | { outcome: 'in_flight' }
  > {
    // ON CONFLICT DO NOTHING + RETURNING: one round trip, and the insert either
    // wins the race or reveals that someone else did.
    const inserted = (await this.sql`
      INSERT INTO idempotency_keys (merchant_id, key, mode, request_hash, locked_at)
      VALUES (${merchantId}::uuid, ${key}, ${mode}::api_mode, ${requestHash}, now())
      ON CONFLICT (merchant_id, key, mode) DO NOTHING
      RETURNING key
    `) as unknown as Array<{ key: string }>;

    if (inserted.length > 0) return { outcome: 'proceed' };

    const existing = (await this.sql`
      SELECT request_hash, response_status, response_body, completed_at, locked_at
      FROM idempotency_keys
      WHERE merchant_id = ${merchantId}::uuid AND key = ${key} AND mode = ${mode}::api_mode
    `) as unknown as Array<{
      request_hash: string;
      response_status: number | null;
      response_body: unknown;
      completed_at: string | null;
      locked_at: string | null;
    }>;

    if (!existing.length) return { outcome: 'proceed' }; // expired between the two queries

    const row = existing[0];

    if (row.request_hash !== requestHash) {
      return {
        outcome: 'conflict',
        reason: 'This Idempotency-Key was already used with a different request body.',
      };
    }

    if (row.completed_at && row.response_status) {
      return { outcome: 'replay', status: row.response_status, body: row.response_body };
    }

    return { outcome: 'in_flight' };
  }

  async completeIdempotencyKey(
    merchantId: string,
    key: string,
    mode: Mode,
    status: number,
    body: unknown,
  ): Promise<void> {
    await this.sql`
      UPDATE idempotency_keys
      SET response_status = ${status}, response_body = ${JSON.stringify(body)}::jsonb,
          completed_at = now(), locked_at = NULL
      WHERE merchant_id = ${merchantId}::uuid AND key = ${key} AND mode = ${mode}::api_mode
    `;
  }

  /**
   * Release a lock after a failure, so the client can retry immediately.
   * Without this a failed request holds its key hostage until expiry.
   */
  async releaseIdempotencyKey(merchantId: string, key: string, mode: Mode): Promise<void> {
    await this.sql`
      DELETE FROM idempotency_keys
      WHERE merchant_id = ${merchantId}::uuid AND key = ${key} AND mode = ${mode}::api_mode
        AND completed_at IS NULL
    `;
  }

  /** Seeding and admin tooling. */
  async createMerchant(input: { publicId: string; legalName: string; status?: string }): Promise<string> {
    const id = randomUUID();
    await this.sql`
      INSERT INTO merchants (id, public_id, legal_name, status)
      VALUES (${id}::uuid, ${input.publicId}, ${input.legalName}, ${input.status ?? 'active'}::merchant_status)
    `;
    return id;
  }

  async insertApiKey(input: {
    merchantId: string;
    mode: Mode;
    keyType: 'publishable' | 'secret';
    lookupPrefix: string;
    keyHash: string;
    lastFour: string;
    label?: string;
  }): Promise<string> {
    const id = randomUUID();
    await this.sql`
      INSERT INTO api_keys (id, merchant_id, mode, key_type, lookup_prefix, key_hash, last_four, label)
      VALUES (${id}::uuid, ${input.merchantId}::uuid, ${input.mode}::api_mode,
              ${input.keyType}::api_key_type, ${input.lookupPrefix}, ${input.keyHash},
              ${input.lastFour}, ${input.label ?? 'Default'})
    `;
    return id;
  }

  async findMerchantByPublicId(publicId: string): Promise<{ id: string; status: string } | null> {
    const rows = (await this.sql`
      SELECT id, status FROM merchants WHERE public_id = ${publicId}
    `) as unknown as Array<{ id: string; status: string }>;
    return rows.length ? rows[0] : null;
  }
}
