/**
 * Webhook sender.
 *
 * Delivers events to merchant endpoints, signed, with retries.
 *
 * THE RETRY SCHEDULE
 *
 *   10s, 1m, 5m, 30m, 2h, 6h, 12h, 24h → dead-letter
 *
 * Eight attempts over roughly two days. Long enough that a merchant who
 * deploys a broken handler on Friday evening still receives their weekend
 * payments on Monday. Short enough that a permanently dead endpoint does not
 * retry forever.
 *
 * WHAT COUNTS AS SUCCESS
 *
 * Any 2xx. Nothing else — a 302 is not success, and neither is a 200 that
 * arrives after our timeout, because we cannot know the handler finished.
 *
 * WHAT WE DO NOT DO
 *
 * We do not follow redirects. A webhook URL that redirects is either
 * misconfigured or an SSRF attempt, and following it would let a merchant point
 * us at an internal address.
 */

import { signOutboundWebhook } from '@primemarketpay/providers-shared';
import type { WebhookRepo, DueDelivery, Vault, Mode } from '@primemarketpay/db';

const RETRY_SECONDS = [10, 60, 300, 1_800, 7_200, 21_600, 43_200, 86_400];
const REQUEST_TIMEOUT_MS = 10_000;

export function nextRetrySeconds(attempt: number): number | null {
  // null means give up.
  return RETRY_SECONDS[attempt] ?? null;
}

export interface SenderDeps {
  readonly webhooks: WebhookRepo;
  readonly vault: Vault;
  readonly mode: Mode;
  readonly log?: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  /** Injectable for tests. */
  readonly fetchImpl?: typeof fetch;
}

export type DeliveryOutcome =
  | { kind: 'delivered'; status: number; latencyMs: number }
  | { kind: 'retrying'; reason: string; nextInSeconds: number }
  | { kind: 'dead'; reason: string }
  | { kind: 'skipped'; reason: string };

export class WebhookSender {
  private readonly log: NonNullable<SenderDeps['log']>;
  private readonly doFetch: typeof fetch;

  constructor(private readonly deps: SenderDeps) {
    this.log = deps.log ?? ((level, msg, fields) => console.log(JSON.stringify({ level, msg, ...fields })));
    this.doFetch = deps.fetchImpl ?? fetch;
  }

  async deliver(d: DueDelivery): Promise<DeliveryOutcome> {
    if (!d.secretEncrypted) {
      // Cannot sign. Delivering unsigned would be worse than not delivering:
      // the merchant would have no way to tell our event from a forged one.
      await this.deps.webhooks.markFailed(d.id, {
        error: 'endpoint has no signing secret',
        latencyMs: 0,
        retryInSeconds: null,
      });
      this.log('error', 'endpoint has no signing secret — cannot deliver', { deliveryId: d.id, url: d.url });
      return { kind: 'skipped', reason: 'no signing secret' };
    }

    let secret: string;
    try {
      secret = this.deps.vault.open(d.secretEncrypted, d.secretKeyId ?? undefined);
    } catch (err) {
      await this.deps.webhooks.markFailed(d.id, { error: String(err), latencyMs: 0, retryInSeconds: null });
      this.log('error', 'could not decrypt signing secret', { deliveryId: d.id, error: String(err) });
      return { kind: 'skipped', reason: 'secret decryption failed' };
    }

    // Serialise ONCE. The signature covers exactly these bytes, and
    // re-stringifying for the request body could produce different key order.
    const body = JSON.stringify(d.payload);
    const signature = signOutboundWebhook(secret, body);

    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const res = await this.doFetch(d.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-primemarketpay-signature': signature,
          'x-primemarketpay-event-type': d.eventType,
          'x-primemarketpay-delivery-id': d.id,
          'user-agent': 'PrimeMarket Pay-Webhooks/1.0',
        },
        body,
        signal: controller.signal,
        redirect: 'manual', // a redirecting webhook URL is misconfigured or SSRF
      });
      clearTimeout(timer);

      const latencyMs = Date.now() - t0;

      if (res.status >= 200 && res.status < 300) {
        await this.deps.webhooks.markDelivered(d.id, res.status, latencyMs);
        this.log('info', 'webhook delivered', { deliveryId: d.id, eventType: d.eventType, status: res.status, latencyMs });
        return { kind: 'delivered', status: res.status, latencyMs };
      }

      return this.fail(d, `HTTP ${res.status}`, latencyMs, res.status);
    } catch (err) {
      clearTimeout(timer);
      const latencyMs = Date.now() - t0;
      const aborted = controller.signal.aborted;
      return this.fail(d, aborted ? `timeout after ${REQUEST_TIMEOUT_MS}ms` : String(err), latencyMs);
    }
  }

  private async fail(d: DueDelivery, reason: string, latencyMs: number, status?: number): Promise<DeliveryOutcome> {
    const nextIn = nextRetrySeconds(d.attempts);

    await this.deps.webhooks.markFailed(d.id, { status, error: reason, latencyMs, retryInSeconds: nextIn });

    if (nextIn === null) {
      // Loud, because this merchant does not know they were paid.
      this.log('error', 'WEBHOOK DEAD-LETTERED — merchant was never notified', {
        deliveryId: d.id,
        url: d.url,
        eventType: d.eventType,
        attempts: d.attempts + 1,
        reason,
      });
      return { kind: 'dead', reason };
    }

    this.log('warn', 'webhook delivery failed; will retry', {
      deliveryId: d.id,
      attempt: d.attempts + 1,
      nextInSeconds: nextIn,
      reason,
    });
    return { kind: 'retrying', reason, nextInSeconds: nextIn };
  }

  /** One sweep of due deliveries. */
  async sweep(limit = 25): Promise<{ attempted: number; delivered: number; dead: number }> {
    const due = await this.deps.webhooks.findDue(this.deps.mode, limit);
    let delivered = 0;
    let dead = 0;

    // Sequential rather than parallel: a merchant with a slow endpoint should
    // not have twenty concurrent requests aimed at it, and ordering per
    // endpoint is nicer for them even though we do not guarantee it.
    for (const d of due) {
      try {
        const outcome = await this.deliver(d);
        if (outcome.kind === 'delivered') delivered++;
        if (outcome.kind === 'dead') dead++;
      } catch (err) {
        // One bad delivery must not stop the sweep.
        this.log('error', 'delivery threw', { deliveryId: d.id, error: String(err) });
      }
    }

    return { attempted: due.length, delivered, dead };
  }
}

/* ------------------------------------------------------------------ *
 * Event payloads
 * ------------------------------------------------------------------ */

/**
 * The amount a merchant should credit from a webhook.
 *
 * Since the 2026-10-14 customer-fee model, charge.amountMinor is the
 * GROSSED figure the customer was prompted for (requested + 3%
 * pinned fee). Sending that as data.amount over-credited every
 * merchant who credits the webhook amount directly — a GHS 150
 * deposit credited GHS 153.00 (bug reported 2026-10-31, across
 * many merchants, not one skin). The webhook amount is therefore
 * the REQUESTED amount: gross minus the pinned fee. Unpinned
 * legacy charges have no fee to strip, so they pass through
 * unchanged.
 */
export function webhookAmountMinor(chargeAmountMinor: bigint, pinnedFeeMinor: bigint | null): bigint {
  return pinnedFeeMinor != null ? chargeAmountMinor - pinnedFeeMinor : chargeAmountMinor;
}

/**
 * The merchant-facing shape of a payment event.
 *
 * Note what is absent: the gateway. A merchant who learns their payment went
 * via a particular provider will build on that, and then you cannot switch.
 *
 * data.amount is the REQUESTED amount (see webhookAmountMinor) — the
 * figure a merchant credits. When the prompt total differed, the
 * grossed total and the customer fee ride along as amount_charged
 * and customer_fee, so no information is lost by the correction.
 */
export function paymentIntentEvent(input: {
  eventType: 'payment_intent.succeeded' | 'payment_intent.failed' | 'payment_intent.processing';
  intentPublicId: string;
  chargePublicId: string;
  amountMinor: bigint;
  chargedMinor?: bigint;
  customerFeeMinor?: bigint;
  currency: string;
  reference: string;
  sequence: number;
}): Record<string, unknown> {
  const data: Record<string, unknown> = {
    intent_id: input.intentPublicId,
    // Amount as a Number is safe here: it is pesewas, and no realistic Ghana
    // transaction approaches 2^53. It stays bigint everywhere internal.
    amount: Number(input.amountMinor),
    currency: input.currency,
    reference: input.reference,
    status: input.eventType.split('.')[1],
  };
  if (input.chargedMinor != null && input.chargedMinor !== input.amountMinor) {
    data.amount_charged = Number(input.chargedMinor);
    data.customer_fee = Number(input.customerFeeMinor ?? 0n);
  }
  return {
    id: `evt_${input.chargePublicId.replace(/^chg_/, '')}`,
    type: input.eventType,
    sequence: input.sequence,
    created_at: new Date().toISOString(),
    data,
  };
}
