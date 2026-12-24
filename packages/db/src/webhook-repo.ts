/**
 * Webhook repository: emit events, fan them out to endpoints, track delivery.
 */

import { randomUUID } from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import type { Mode } from './payments-repo.js';
import type { Vault } from './vault.js';

export interface WebhookEndpointRow {
  id: string;
  url: string;
  secretEncrypted: Buffer | null;
  secretKeyId: string | null;
}

export interface DueDelivery {
  id: string;
  eventId: string;
  endpointId: string;
  merchantId: string;
  mode: Mode;
  url: string;
  attempts: number;
  eventType: string;
  payload: unknown;
  secretEncrypted: Buffer | null;
  secretKeyId: string | null;
}

/**
 * The ONE place the webhook URL policy lives.
 *
 * This was originally duplicated — once in the API route, once in
 * createEndpoint below — and the two drifted the moment test-mode loopback was
 * allowed. The route accepted the URL and the repository then threw, with an
 * error message that contradicted the one the route would have given.
 *
 * Policy:
 *   live  HTTPS only. Payment events over plaintext are readable and
 *         rewritable by anything between us and the merchant.
 *   test  HTTPS, or a loopback http:// address — a developer cannot reasonably
 *         be asked to obtain a certificate before their first test webhook.
 */
export function checkWebhookUrl(url: string, mode: Mode): { ok: true } | { ok: false; reason: string } {
  const trimmed = url.trim();

  if (trimmed.startsWith('https://')) return { ok: true };

  const isLoopback = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(trimmed);
  if (mode === 'test' && isLoopback) return { ok: true };

  return {
    ok: false,
    reason:
      mode === 'test'
        ? 'Webhook URLs must be HTTPS, or http://localhost in test mode.'
        : 'Webhook URLs must be HTTPS. Payment events are not safe over plaintext.',
  };
}

export class WebhookRepo {
  constructor(private readonly sql: NeonQueryFunction<false, false>) {}

  /**
   * Emit an event and queue a delivery for every enabled endpoint.
   *
   * Idempotent on the event's business key. Both the callback worker and the
   * poller can resolve the same charge; whichever arrives second emits nothing,
   * so the merchant is told once.
   *
   * Returns how many deliveries were queued. Zero is normal and not an error —
   * plenty of merchants never register an endpoint.
   */
  async emit(input: {
    merchantId: string;
    mode: Mode;
    eventType: string;
    idempotencyKey: string;
    payload: Record<string, unknown>;
    sequence?: number;
  }): Promise<{ emitted: boolean; deliveries: number }> {
    const eventId = randomUUID();

    const inserted = (await this.sql`
      INSERT INTO webhook_events (id, merchant_id, mode, event_type, idempotency_key, sequence, payload)
      VALUES (${eventId}::uuid, ${input.merchantId}::uuid, ${input.mode}::api_mode,
              ${input.eventType}, ${input.idempotencyKey}, ${input.sequence ?? 1},
              ${JSON.stringify(input.payload)}::jsonb)
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id
    `) as unknown as Array<{ id: string }>;

    if (!inserted.length) return { emitted: false, deliveries: 0 };

    // Fan out. One row per endpoint so a broken endpoint retries on its own
    // schedule without holding up the others.
    const queued = (await this.sql`
      INSERT INTO webhook_deliveries (event_id, endpoint_id, merchant_id, mode, url)
      SELECT ${eventId}::uuid, e.id, ${input.merchantId}::uuid, ${input.mode}::api_mode, e.url
      FROM webhook_endpoints e
      WHERE e.merchant_id = ${input.merchantId}::uuid
        AND e.mode = ${input.mode}::api_mode
        AND e.disabled_at IS NULL
        AND (e.enabled_events @> ARRAY['*'] OR e.enabled_events @> ARRAY[${input.eventType}])
      ON CONFLICT (event_id, endpoint_id) DO NOTHING
      RETURNING id
    `) as unknown as Array<{ id: string }>;

    return { emitted: true, deliveries: queued.length };
  }

  /** Deliveries due now, with everything the sender needs in one query. */
  async findDue(mode: Mode, limit = 25): Promise<DueDelivery[]> {
    const rows = (await this.sql`
      SELECT d.id, d.event_id, d.endpoint_id, d.merchant_id, d.mode, d.url, d.attempts,
             e.event_type, e.payload,
             ep.secret_encrypted, ep.secret_key_id
      FROM webhook_deliveries d
      JOIN webhook_events e ON e.id = d.event_id
      JOIN webhook_endpoints ep ON ep.id = d.endpoint_id
      WHERE d.mode = ${mode}::api_mode
        AND d.delivered_at IS NULL
        AND d.dead_at IS NULL
        AND d.next_attempt_at <= now()
      ORDER BY d.next_attempt_at ASC
      LIMIT ${limit}
    `) as unknown as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: r.id as string,
      eventId: r.event_id as string,
      endpointId: r.endpoint_id as string,
      merchantId: r.merchant_id as string,
      mode: r.mode as Mode,
      url: r.url as string,
      attempts: Number(r.attempts ?? 0),
      eventType: r.event_type as string,
      payload: r.payload,
      secretEncrypted: r.secret_encrypted ? Buffer.from(r.secret_encrypted as Uint8Array) : null,
      secretKeyId: (r.secret_key_id as string | null) ?? null,
    }));
  }

  async markDelivered(deliveryId: string, status: number, latencyMs: number): Promise<void> {
    await this.sql`
      UPDATE webhook_deliveries
      SET delivered_at = now(), last_status = ${status}, attempts = attempts + 1,
          last_attempt_ms = ${latencyMs}, last_error = NULL
      WHERE id = ${deliveryId}::uuid
    `;
  }

  async markFailed(
    deliveryId: string,
    input: { status?: number; error: string; latencyMs: number; retryInSeconds: number | null },
  ): Promise<void> {
    await this.sql`
      UPDATE webhook_deliveries
      SET attempts = attempts + 1,
          last_status = ${input.status ?? null},
          last_error = ${input.error.slice(0, 500)},
          last_attempt_ms = ${input.latencyMs},
          next_attempt_at = CASE
            WHEN ${input.retryInSeconds}::int IS NULL THEN next_attempt_at
            ELSE now() + make_interval(secs => ${input.retryInSeconds}::int)
          END,
          -- Retries exhausted. The row stays; a dead delivery is a merchant who
          -- does not know they were paid.
          dead_at = CASE WHEN ${input.retryInSeconds}::int IS NULL THEN now() ELSE NULL END
      WHERE id = ${deliveryId}::uuid
    `;
  }

  /** Register an endpoint. The secret is ENCRYPTED, not hashed — we must sign with it. */
  async createEndpoint(input: {
    merchantId: string;
    mode: Mode;
    url: string;
    secret: string;
    vault: Vault;
    events?: string[];
  }): Promise<string> {
    const allowed = checkWebhookUrl(input.url, input.mode);
    if (!allowed.ok) throw new Error(allowed.reason);

    const sealed = input.vault.seal(input.secret);
    const id = randomUUID();

    await this.sql`
      INSERT INTO webhook_endpoints
        (id, merchant_id, mode, url, secret_hash, secret_last_four, secret_encrypted, secret_key_id, enabled_events)
      VALUES
        (${id}::uuid, ${input.merchantId}::uuid, ${input.mode}::api_mode, ${input.url},
         'deprecated', ${input.secret.slice(-4)}, ${sealed.ciphertext}, ${sealed.keyId},
         ${input.events ?? ['*']})
    `;

    return id;
  }

  /** Dead-lettered deliveries. Every one is a merchant who was not told. */
  async deadLetters(mode: Mode, limit = 50): Promise<Array<{ id: string; url: string; eventType: string; attempts: number; lastError: string }>> {
    const rows = (await this.sql`
      SELECT d.id, d.url, e.event_type, d.attempts, d.last_error
      FROM webhook_deliveries d
      JOIN webhook_events e ON e.id = d.event_id
      WHERE d.mode = ${mode}::api_mode AND d.dead_at IS NOT NULL
      ORDER BY d.dead_at DESC LIMIT ${limit}
    `) as unknown as Array<Record<string, string | number>>;

    return rows.map((r) => ({
      id: r.id as string,
      url: r.url as string,
      eventType: r.event_type as string,
      attempts: Number(r.attempts),
      lastError: (r.last_error as string) ?? '',
    }));
  }

  /** Next sequence number for an intent, so merchants can discard stale events. */
  async nextSequence(merchantId: string, intentPublicId: string): Promise<number> {
    const rows = (await this.sql`
      SELECT COALESCE(MAX(sequence), 0) + 1 AS next
      FROM webhook_events
      WHERE merchant_id = ${merchantId}::uuid
        AND payload->>'intent_id' = ${intentPublicId}
    `) as unknown as Array<{ next: number }>;
    return Number(rows[0]?.next ?? 1);
  }
}
