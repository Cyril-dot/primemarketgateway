/**
 * Boot wiring — how the three gateways become one merchant-facing API.
 *
 * This file is the answer to "do merchants register, get verified, get their own
 * API keys, and connect to the main account?" Yes:
 *
 *   MERCHANT'S VIEW          they hold sk_live_xxx, call POST /v1/payment_intents,
 *                            and never learn which gateway carried the charge
 *   PRIMEMARKETPAY'S VIEW           one Charge, up to three ProviderAttempts across
 *                            Nalo / expressPay / Flutterwave
 *   THE GATEWAYS' VIEW       PrimeMarket Pay is a single large merchant on each of them
 *
 * The merchant's API key authenticates them to US. Our gateway credentials
 * authenticate US to the gateways. Those two things never touch, which is what
 * makes swapping a gateway invisible to merchants.
 */

import { ProviderRegistry, CircuitBreaker } from '@primemarketpay/provider-registry';
import { RoutingEngine, executeWithFallback } from '@primemarketpay/provider-registry';
import { naloV1Factory } from '@primemarketpay/provider-nalo';
import { expressPayV1Factory } from '@primemarketpay/provider-expresspay';
import { flutterwaveV4Factory } from '@primemarketpay/provider-flutterwave';
import { moolreV1Factory } from '@primemarketpay/provider-moolre';
import { money, type ProviderConfigRow, type ProviderContext, type CollectionRequest } from '@primemarketpay/providers-contract';

/* ------------------------------------------------------------------ *
 * 1. Adapters self-register at boot
 * ------------------------------------------------------------------ */

export function buildRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register('nalo', 'v1', naloV1Factory);
  registry.register('expresspay', 'v1', expressPayV1Factory);
  registry.register('flutterwave', 'v4', flutterwaveV4Factory);
  // Payouts for the automated-withdrawal feature route through Moolre — see
  // packages/worker/src/payout-dispatcher.ts. Adapter is verified against
  // Moolre's official Postman collection, not yet against a live sandbox
  // call — see packages/providers/moolre/v1/index.ts header.
  registry.register('moolre', 'v1', moolreV1Factory);
  return registry;
}

/* ------------------------------------------------------------------ *
 * 2. Config comes from the DB, credentials from Secrets Manager
 * ------------------------------------------------------------------ */

/**
 * In production these rows come from `provider_configs` and the credential
 * blobs are resolved through KMS at load time. Shown inline here so the shape
 * is legible; NEVER commit real values, and never read process.env inside an
 * adapter — the adapter takes what it's given, which is what makes it testable.
 *
 * Note `priority`: Nalo is primary because that's the commercial relationship.
 * Flutterwave sits second for MoMo specifically because it's the only fallback
 * with a direct push prompt, so failing over to it doesn't change what the
 * customer was told would happen. expressPay is third and redirect-only.
 */
export function exampleConfigs(secrets: Record<string, string>): ProviderConfigRow[] {
  return [
    {
      providerKey:    'nalo',
      adapterVersion: 'v1',
      mode:           'live',
      enabled:        true,
      priority:       10,    // primary — lowest number wins
      weight:         100,
      baseUrl:        process.env.NALOPAY_BASE_URL ?? 'https://api.nalosolutions.com',
      credentials: {
        merchantId:    secrets.NALOPAY_MERCHANT_ID,
        apiKey:        secrets.NALOPAY_API_KEY,       // Bearer token — replaces basicAuth + secretKey
        callbackToken: secrets.NALOPAY_CALLBACK_TOKEN,
        allowedIps:    secrets.NALOPAY_ALLOWED_IPS ?? '',
        msisdnFormat:  (process.env.NALOPAY_MSISDN_FORMAT ?? 'INTERNATIONAL') as 'LOCAL' | 'INTERNATIONAL',
      },
      costStructure: { momoCollectionBps: 150, capMinor: null },
    },
    {
      providerKey: 'flutterwave',
      adapterVersion: 'v4',
      mode: 'live',
      enabled: true,
      priority: 20,
      weight: 100,
      baseUrl: 'https://api.flutterwave.cloud/f4b/production',
      credentials: {
        clientId: secrets.FLW_CLIENT_ID,
        clientSecret: secrets.FLW_CLIENT_SECRET,
        secretHash: secrets.FLW_SECRET_HASH,
      },
      costStructure: { momoCollectionBps: 195, cardCollectionBps: 380, payoutFlatMinor: 100n, capMinor: null },
    },
    {
      providerKey: 'expresspay',
      adapterVersion: 'v1',
      mode: 'live',
      enabled: true,
      priority: 30,
      weight: 100,
      baseUrl: 'https://expresspaygh.com',
      credentials: {
        merchantId: secrets.EXPRESSPAY_MERCHANT_ID,
        apiKey: secrets.EXPRESSPAY_API_KEY,
        callbackToken: secrets.EXPRESSPAY_CALLBACK_TOKEN,
        allowedIps: secrets.EXPRESSPAY_ALLOWED_IPS ?? '',
      },
      costStructure: { momoCollectionBps: 195, cardCollectionBps: 350, capMinor: null },
    },
    {
      providerKey: 'moolre',
      adapterVersion: 'v1',
      mode: 'live',
      enabled: true,
      priority: 40,
      weight: 100,
      baseUrl: 'https://api.moolre.com',
      credentials: {
        apiUser: secrets.MOOLRE_API_USER,
        apiPubKey: secrets.MOOLRE_API_PUBKEY,
        apiKey: secrets.MOOLRE_API_KEY,
        accountNumber: secrets.MOOLRE_ACCOUNT_NUMBER,
        callbackToken: secrets.MOOLRE_CALLBACK_TOKEN,
        webhookSecret: secrets.MOOLRE_WEBHOOK_SECRET ?? '',
        allowedIps: secrets.MOOLRE_ALLOWED_IPS ?? '',
      },
      costStructure: { momoCollectionBps: 150, payoutFlatMinor: 0n, capMinor: null },
    },
  ];
}

/* ------------------------------------------------------------------ *
 * 3. A charge, end to end
 * ------------------------------------------------------------------ */

export interface ChargeDeps {
  readonly registry: ProviderRegistry;
  readonly routing: RoutingEngine;
  readonly breaker: CircuitBreaker;
}

export function buildStack(secrets: Record<string, string>): ChargeDeps {
  const registry = buildRegistry();
  registry.loadConfigs(exampleConfigs(secrets));
  const breaker = new CircuitBreaker();
  const routing = new RoutingEngine(registry, breaker, 3);
  return { registry, routing, breaker };
}

/**
 * What the payments core calls after it has persisted the PaymentIntent and
 * created a Charge row. Everything provider-specific is already behind the
 * adapters; this function is the same shape whether you have one gateway or ten.
 */
export async function chargeWithFallback(deps: ChargeDeps, req: CollectionRequest, ctx: ProviderContext) {
  const decision = deps.routing.selectProvider({
    method: req.method,
    network: req.network,
    amount: req.amount,
    mode: 'live',
    // The customer has been shown "approve the prompt on your phone", so only
    // gateways that can actually deliver a prompt are eligible. Without this,
    // a Nalo outage would silently redirect them to a hosted page they never
    // asked for, and conversion falls off a cliff.
    requiresDirectPrompt: req.method === 'mobile_money',
  });

  if (!decision) {
    ctx.log('error', '[routing] NO ELIGIBLE PROVIDER — all gateways filtered out', {
      chargeId: req.chargeId,
      method: req.method,
      network: req.network,
    });
    return null;
  }

  return executeWithFallback(decision, req, ctx, deps.breaker, req.network);
}

/* ------------------------------------------------------------------ *
 * 4. Example: the same charge, routed three different ways
 * ------------------------------------------------------------------ */

export const EXAMPLE_INTENT: CollectionRequest = {
  chargeId: 'chg_01HXYZ',
  reference: 'merchant-order-4471',
  amount: money(5000n), // GHS 50.00
  method: 'mobile_money',
  network: 'MTN',
  customer: { msisdn: '0244123456', firstName: 'Ama', lastName: 'Mensah' },
  description: 'Order #4471',
  callbackUrl: 'https://ingress.primemarketpay.com/provider/nalo/callback',
  returnUrl: 'https://checkout.primemarketpay.com/return/chg_01HXYZ',
  metadata: { merchantId: 'mch_7QW', intentId: 'pi_01HXYZ' },
  idempotencyKey: 'idem_01HXYZ',
};

/**
 * Expected behaviour of the chain above:
 *
 *   Nalo returns 503            → PROVIDER_UNAVAILABLE → failover-safe →
 *                                 retry on Flutterwave. Customer sees one prompt.
 *
 *   Nalo TIMES OUT              → AMBIGUOUS → chain HALTS. Charge goes to
 *                                 `unknown`, the poller queries collection-status
 *                                 on a backoff schedule, and nobody gets
 *                                 double-debited.
 *
 *   Nalo returns "insufficient  → INSUFFICIENT_FUNDS → terminal. No failover;
 *   funds"                        Flutterwave would decline for the same reason
 *                                 and the second prompt just annoys the customer.
 *
 *   Nalo auth breaks            → AUTH_ERROR → failover-safe AND pages on-call.
 *                                 Traffic keeps flowing while someone fixes the
 *                                 credentials.
 */
