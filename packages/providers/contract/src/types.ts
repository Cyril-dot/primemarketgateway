/**
 * Canonical types. These are PrimeMarket Pay's model, NOT any provider's.
 *
 * Architecture §7: "Design it around *your* canonical model, never around Nalo's
 * field names — the moment you leak `payby` or Nalo's status codes into your
 * core, you're welded to one provider."
 *
 * Rule of thumb when reviewing a PR: if the string 'payby', 'trans_hash',
 * 'result-text' or 'verif-hash' appears anywhere outside packages/providers/<key>/,
 * the abstraction has leaked.
 */

import type { Money } from './money.js';

/* ------------------------------------------------------------------ *
 * Networks & methods
 * ------------------------------------------------------------------ */

/** Ghanaian MNOs, canonical spelling. Telecel is the post-rebrand Vodafone Cash. */
export type Network = 'MTN' | 'TELECEL' | 'AIRTELTIGO';

/**
 * 'ussd' and 'bank_transfer' both apply to Nigeria (NGN) as of the 2026
 * Nigeria expansion. 'bank_transfer' uses a dynamic virtual account —
 * PrimeMarket Pay generates a one-time account number and the customer transfers
 * into it directly from their own banking app; this is the dominant
 * Nigerian payment method by volume. 'ussd' dials the customer's own
 * bank's USSD short code (e.g. GTBank's *737#) and requires the bank's
 * numeric code (see CollectionRequest.bankCode below) — NOT a mobile
 * network, despite the similarity to mobile_money's `network` field.
 */
export type PaymentMethod = 'mobile_money' | 'card' | 'bank_transfer' | 'ussd';

/* ------------------------------------------------------------------ *
 * Charge status — mirrors the state machine in architecture §4
 * ------------------------------------------------------------------ */

export type CanonicalStatus =
  | 'created'
  | 'requires_action'
  | 'processing'
  | 'succeeded'
  | 'failed'
  | 'unknown'          // possibly-moved money. NEVER collapse into 'failed'.
  | 'expired'
  | 'manual_review'
  | 'reversed';

/** Architecture §4: transitions are enforced in one place; illegal ones page someone. */
export const ALLOWED_TRANSITIONS: Record<CanonicalStatus, readonly CanonicalStatus[]> = {
  created: ['requires_action', 'processing', 'failed', 'expired'],
  requires_action: ['processing', 'succeeded', 'failed', 'expired', 'unknown'],
  processing: ['succeeded', 'failed', 'unknown'],
  unknown: ['succeeded', 'failed', 'manual_review'],
  manual_review: ['succeeded', 'failed'],
  succeeded: ['reversed'],
  failed: [],
  expired: [],
  reversed: [],
} as const;

export function isLegalTransition(from: CanonicalStatus, to: CanonicalStatus): boolean {
  if (from === to) return true; // idempotent re-delivery of the same callback
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export const TERMINAL_STATUSES: readonly CanonicalStatus[] = ['succeeded', 'failed', 'expired', 'reversed'];

export function isTerminal(s: CanonicalStatus): boolean {
  return TERMINAL_STATUSES.includes(s);
}

/* ------------------------------------------------------------------ *
 * Collections
 * ------------------------------------------------------------------ */

export interface Customer {
  /** E.164 without '+', e.g. '233244123456'. Adapters localise as their provider requires. */
  readonly msisdn?: string;
  readonly email?: string;
  readonly firstName?: string;
  readonly lastName?: string;
}

export interface CollectionRequest {
  /** PrimeMarket Pay's charge id. Unique per attempt-group; what we reconcile on. */
  readonly chargeId: string;
  /** Merchant-visible reference, unique per merchant. */
  readonly reference: string;
  readonly amount: Money;
  readonly method: PaymentMethod;
  /** Required for method='mobile_money' (Ghana networks only). */
  readonly network?: Network;
  /**
   * Required for method='ussd'. Nigerian bank code, digits only, 3+ chars
   * (e.g. '058' for GTBank, '044' for Access Bank) — see
   * list_bank_branches / list_banks on the provider for the current
   * code table. NOT related to Network above; USSD dials the customer's
   * own bank, not a mobile network operator.
   */
  readonly bankCode?: string;
  readonly customer: Customer;
  readonly description: string;
  /**
   * The name the customer sees on the payment prompt as the party
   * collecting from them — the MERCHANT's trade name (owner decision,
   * 2026-10-15: the reference the customer sees is the merchant's
   * trade name, not the platform's). Adapters whose provider takes a
   * per-charge payee name pass it through; the rest ignore it.
   */
  readonly payeeName?: string;
  /** Where the provider posts its async result. Adapters append their own path segments. */
  readonly callbackUrl: string;
  /** Where the customer's browser lands after a hosted-checkout flow. Not proof of payment. */
  readonly returnUrl?: string;
  /** Round-tripped to the callback where the provider supports it. See §7 attribution risk. */
  readonly metadata?: Readonly<Record<string, string>>;
  /** Provider-level idempotency key. Same key + same body must never charge twice. */
  readonly idempotencyKey: string;
}

/**
 * Architecture §19.6: `next_action` exists from day one even though Nalo only
 * ever returns `await_prompt`. Retrofitting it later means changing the checkout
 * UI, the state machine, the API contract and every SDK simultaneously — under
 * deadline pressure to ship the second gateway.
 */
export type NextAction =
  | { readonly type: 'await_prompt'; readonly expiresAt: string; readonly ussdFallback?: string }
  | { readonly type: 'submit_otp'; readonly hint: string }
  | { readonly type: 'submit_pin' }
  | { readonly type: 'redirect'; readonly url: string; readonly expiresAt?: string }
  | {
      /**
       * NGN bank_transfer only. PrimeMarket Pay generated a one-time (dynamic)
       * virtual account and the customer must transfer the exact amount
       * into it from their own banking app or USSD. The account expires
       * — typically 1 hour on Flutterwave's dynamic virtual accounts —
       * after which a fresh charge must be created.
       */
      readonly type: 'virtual_account';
      readonly accountNumber: string;
      readonly bankName: string;
      readonly accountName: string;
      readonly expiresAt: string;
    }
  | { readonly type: 'none' };

export interface CollectionAck {
  /** The provider's own handle. This is what its callback will echo. */
  readonly providerRef: string;
  readonly status: CanonicalStatus;
  readonly nextAction: NextAction;
  /**
   * Amount the provider deducts from the charge amount before settling to
   * us, in minor units — charge amount minus the provider's stated
   * settlement figure. Zero when the customer bears the provider's fee on
   * top of the amount (MojoPay fee_mode 'on_top'). Undefined when the
   * provider does not state its settlement at initiation (BluPay), in which
   * case reporting falls back to that provider's standing formula.
   */
  readonly providerFeeDeductionMinor?: bigint;
  /** Anything worth keeping for support/debug. Redacted before persistence. */
  readonly raw?: unknown;
}

/* ------------------------------------------------------------------ *
 * Payouts
 * ------------------------------------------------------------------ */

export interface PayoutRequest {
  readonly payoutId: string;
  readonly reference: string;
  readonly amount: Money;
  readonly destination:
    | { readonly kind: 'mobile_money'; readonly msisdn: string; readonly network: Network; readonly accountName?: string }
    | { readonly kind: 'bank'; readonly accountNumber: string; readonly bankCode: string; readonly accountName: string };
  readonly narration: string;
  readonly idempotencyKey: string;
  readonly callbackUrl?: string;
}

export interface PayoutAck {
  readonly providerRef: string;
  readonly status: CanonicalStatus;
  /** The fee the provider itself states for this payout, in minor units, when it states one (MojoPay fee_amount). */
  readonly providerFeeMinor?: bigint;
  readonly raw?: unknown;
}

/* ------------------------------------------------------------------ *
 * Status queries
 * ------------------------------------------------------------------ */

export interface StatusResult {
  readonly status: CanonicalStatus;
  /** Absent when the provider's status endpoint doesn't return an amount. */
  readonly amount?: Money;
  readonly providerRef: string;
  /** The provider's own settlement/transaction id, when distinct from providerRef. */
  readonly providerTransactionId?: string;
  /**
   * The fee the provider itself states for this payment, in minor
   * units, when it states one (Yebeck states it on disbursements).
   * Recorded at settlement for reporting; never a hard-coded rate.
   */
  readonly providerFeeMinor?: bigint;
  readonly raw?: unknown;
}

/* ------------------------------------------------------------------ *
 * Callbacks
 * ------------------------------------------------------------------ */

export interface RawCallback {
  /** UNPARSED body. HMACs are computed over bytes, not over re-serialised JSON. */
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Path params captured by the ingress route, e.g. NALOPAY's secret path token. */
  readonly pathParams?: Readonly<Record<string, string>>;
  readonly sourceIp?: string;
  readonly receivedAt: string;
}

export type VerificationResult =
  | { readonly ok: true; readonly method: 'hmac' | 'shared_secret' | 'ip_allowlist' | 'none' }
  | { readonly ok: false; readonly reason: string; readonly alert: boolean };

/**
 * What a callback means, in our language.
 *
 * `requires_status_query` is not a nicety — expressPay's post-url carries only a
 * token, and NALOPAY's callback is unsigned. In both cases the callback is a
 * *doorbell*, not a *statement*. The worker must go and ask the provider what
 * actually happened before touching the ledger.
 */
export interface ParsedCallbackEvent {
  readonly providerRef: string;
  readonly status: CanonicalStatus;
  readonly amount?: Money;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly kind: 'collection' | 'payout' | 'refund' | 'unknown';
  /** True when the payload is not trustworthy on its own. */
  readonly requiresStatusQuery: boolean;
  readonly raw: unknown;
}

/* ------------------------------------------------------------------ *
 * Capabilities & health
 * ------------------------------------------------------------------ */

export interface ProviderCapabilities {
  readonly collections: boolean;
  readonly payouts: boolean;
  readonly nativeRefunds: boolean;
  readonly hostedCheckout: boolean;
  /** If false you cannot resolve `unknown` charges and you should not be live. */
  readonly statusQuery: boolean;
  readonly cards: boolean;
  readonly bankTransfer: boolean;
  readonly directMomoPrompt: boolean;
  readonly networks: readonly Network[];
  readonly currencies: readonly string[];
  /** Inclusive minor-unit bounds; null upper = unbounded. */
  readonly minAmount: bigint;
  readonly maxAmount: bigint | null;
}

export type HealthStatus =
  | { readonly state: 'healthy'; readonly latencyMs: number }
  | { readonly state: 'degraded'; readonly latencyMs: number; readonly detail: string }
  | { readonly state: 'down'; readonly detail: string };
