import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * The checkout API.
 *
 * PUBLIC BY NECESSITY, NARROW BY DESIGN
 *
 * A checkout page runs in a customer's browser and holds no API key, so
 * these routes cannot require one. What they require instead is the pair
 * (public id, client secret). Possession of BOTH opens exactly one
 * payment intent, read-mostly, and nothing else.
 *
 * The pair matters. The public id turns up in merchant logs, webhook
 * bodies and support threads; on its own it must be worthless. The
 * secret is never logged and never sent to a webhook.
 *
 * WHAT IS DELIBERATELY ABSENT
 *
 * No endpoint here can initiate, retry or resend a charge. A page a
 * customer can refresh must never be able to cause a second debit, and
 * the simplest guarantee of that is to give it no way to try.
 */

export interface CheckoutDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql: any;
  readonly log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

export async function handleCheckoutRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: CheckoutDeps,
): Promise<boolean> {
  const match = /^\/v1\/checkout\/([A-Za-z0-9_]+)$/.exec(path);
  if (!match) return false;

  if (req.method !== "GET") {
    return send(res, 405, { error: { code: "method_not_allowed", message: "Only GET is supported here." } });
  }

  const publicId = match[1];
  const url = new URL(req.url ?? "/", "http://x");
  const clientSecret = url.searchParams.get("cs") ?? "";

  if (!clientSecret.startsWith("cs_")) {
    return send(res, 400, {
      error: { code: "missing_secret", message: "This link is incomplete. Ask the merchant for a new one." },
    });
  }

  const [intent] = (await deps.sql`
    SELECT i.public_id, i.amount_minor::text AS amount, i.currency, i.reference,
           i.description, i.method, i.network, i.customer_msisdn, i.status,
           i.next_action, i.return_url, i.expires_at, i.created_at,
           m.legal_name AS merchant_name,
           c.status AS charge_status, c.public_id AS charge_public_id
    FROM payment_intents i
    JOIN merchants m ON m.id = i.merchant_id
    LEFT JOIN LATERAL (
      -- The charge whose state the customer should see: a SUCCEEDED
      -- charge always wins (money moved — never report a failed
      -- sibling attempt over it); otherwise the newest charge. A
      -- plain JOIN here returned an arbitrary attempt's row.
      SELECT status, public_id FROM charges
      WHERE intent_id = i.id
      ORDER BY (status = 'succeeded') DESC, created_at DESC
      LIMIT 1
    ) c ON true
    WHERE i.public_id = ${publicId}
      AND i.client_secret = ${clientSecret}
  `) as Array<Record<string, unknown>>;

  // One message whether the id is wrong, the secret is wrong, or both.
  // Distinguishing them would let someone confirm which payment ids are
  // real by trying secrets against them.
  if (!intent) {
    return send(res, 404, {
      error: { code: "not_found", message: "This payment link is not valid. Ask the merchant for a new one." },
    });
  }

  // The CHARGE is the truth about whether money moved. The intent lags
  // it, so preferring the intent here would show a customer "pending"
  // seconds after their payment had actually settled.
  const status = String(intent.charge_status ?? intent.status);
  const expired = new Date(String(intent.expires_at)) < new Date();

  return send(res, 200, {
    id: intent.public_id,
    status: expired && !TERMINAL.has(status) ? "expired" : status,
    amount_minor: Number(intent.amount),
    currency: intent.currency,
    reference: intent.reference,
    description: intent.description || null,
    merchant_name: intent.merchant_name,
    method: intent.method,
    network: intent.network,
    // Masked. The customer already knows their own number, and the page
    // is only confirming which one was used. Sending the full MSISDN to
    // a browser is personal data leaving the server for no reason.
    customer_hint: intent.customer_msisdn ? maskMsisdn(String(intent.customer_msisdn)) : null,
    next_action: intent.next_action ?? null,
    return_url: intent.return_url ?? null,
    expires_at: intent.expires_at,
  });
}

/** Statuses that will never change again, so expiry is irrelevant to them. */
const TERMINAL = new Set(["succeeded", "failed", "reversed", "expired"]);

function maskMsisdn(v: string): string {
  const d = v.replace(/\D/g, "");
  return d.length < 7 ? "***" : `${d.slice(0, 3)}\u2022\u2022\u2022${d.slice(-3)}`;
}

function send(res: ServerResponse, status: number, body: unknown): true {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    // Never cached. A shared or proxied cache holding one customer's
    // payment status and serving it to another would be a serious leak.
    "cache-control": "no-store, private",
  });
  res.end(payload);
  return true;
}
