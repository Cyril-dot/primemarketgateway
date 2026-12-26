import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";

/**
 * Public payment-link routes.
 *
 *   GET  /v1/payment_links/:slug       — what the pay page renders
 *   POST /v1/payment_links/:slug/pay   — start a payment on the link
 *
 * PUBLIC BY NECESSITY, NARROW BY DESIGN — the same model as the
 * checkout API. The slug is the capability: it is printed on posters
 * and encoded in QR codes, so possessing it must open exactly one
 * link and nothing else. It cannot list anything, cannot touch the
 * merchant's account, and the only write it can cause is a payment
 * TO the merchant who owns the link.
 *
 * A payment on a link is not a parallel payments system. It builds
 * the same body POST /v1/payment_intents accepts and runs it through
 * executeCreateIntent — one implementation of intent creation, with
 * its idempotency, fee and provider rules — under a synthetic
 * context scoped to the link's merchant. Settlement, webhooks and
 * the callback worker cannot tell a link payment from an API one
 * except by its reference prefix (plink_<slug>_) and the provider
 * metadata (source = 'payment_link').
 */

export interface IntentExecutionLike {
  status: number;
  payload: unknown;
  replay?: boolean;
}

export interface PaymentLinkDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql: any;
  readonly log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
  readonly readBody: (req: IncomingMessage) => Promise<string>;
  readonly executeCreateIntent: (
    ctx: { merchantId: string; merchantPublicId: string; mode: "live"; apiKeyId: string },
    raw: string,
    idempotencyKey: string | undefined,
  ) => Promise<IntentExecutionLike>;
  /** Live method availability for the pay page tabs. Absent/failing
      means MoMo only — card/bank keep their honest not-enabled state. */
  readonly methods?: (merchantId: string) => Promise<{ mobile_money: boolean; card: boolean; bank: boolean; method_reasons?: Record<string, string | null> }>;
}

const INFO = /^\/v1\/payment_links\/([a-z0-9][a-z0-9-]{2,62})$/;
const PAY = /^\/v1\/payment_links\/([a-z0-9][a-z0-9-]{2,62})\/pay$/;

interface LinkRow {
  id: string;
  merchant_id: string;
  merchant_public_id: string;
  merchant_status: string;
  merchant_name: string;
  slug: string;
  title: string;
  description: string | null;
  amount_minor: string | null;
  currency: string;
  is_active: boolean;
}

/* Simple per-IP token buckets. This surface moves money in the open,
 * so it gets a stricter budget than the authenticated API: enough for
 * a shop full of customers behind one NAT to pay, not enough to script
 * prompt-spam against strangers' phone numbers. In-memory is fine —
 * the API is a single process per deployment, and a restart resetting
 * the buckets harms no one. */
const buckets = new Map<string, { count: number; resetAt: number }>();
function allow(ip: string, limit: number): boolean {
  const now = Date.now();
  const b = buckets.get(ip);
  if (!b || b.resetAt < now) {
    buckets.set(ip, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (b.count >= limit) return false;
  b.count += 1;
  return true;
}

export async function handlePaymentLinkRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: PaymentLinkDeps,
): Promise<boolean> {
  const infoMatch = INFO.exec(path);
  const payMatch = PAY.exec(path);
  if (!infoMatch && !payMatch) return false;
  if (!deps.sql) {
    send(res, 501, { error: { code: "not_configured", message: "Payment links are not configured on this deployment." } });
    return true;
  }

  const ip = req.socket.remoteAddress ?? "unknown";
  const slug = (payMatch ?? infoMatch)![1]!;

  if (req.method === "GET" && infoMatch) {
    if (!allow(ip, 120)) return tooMany(res);
    const link = await findLinkSafe(deps, slug);
    if (!link) return notFound(res);
    const methods = deps.methods
      ? await deps.methods(link.merchant_id).catch(() => ({ mobile_money: true, card: false, bank: false }))
      : { mobile_money: true, card: false, bank: false };
    return send(res, 200, { ...publicView(link), methods }), true;
  }

  if (req.method === "POST" && payMatch) {
    if (!allow(ip, 12)) return tooMany(res);
    const link = await findLinkSafe(deps, slug);
    if (!link) return notFound(res);
    if (link.merchant_status !== "active") {
      return send(res, 503, {
        error: { code: "merchant_unavailable", message: "This merchant cannot accept payments right now. Please contact them directly." },
      }), true;
    }

    let raw: string;
    try {
      raw = await deps.readBody(req);
    } catch {
      return send(res, 413, { error: { code: "payload_too_large", message: "Request body too large." } }), true;
    }
    let body: { phone?: string; network?: string; name?: string; email?: string; amount_minor?: number; method?: string };
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      return send(res, 400, { error: { code: "invalid_json", message: "Request body is not valid JSON." } }), true;
    }

    // Method (v10): MoMo is the default for old clients; card/bank
    // create the intent here too, so the pay page's tabs are fully
    // working pre-intent — the hosted page is initialized by intent
    // creation and its redirect rides back in next_action.
    const methodRaw = String(body.method ?? "mobile_money").toLowerCase();
    const method = methodRaw === "momo" ? "mobile_money" : methodRaw === "bank" ? "bank_transfer" : methodRaw;
    if (!["mobile_money", "card", "bank_transfer"].includes(method)) {
      return send(res, 400, { error: { code: "invalid_method", message: "method must be mobile_money, card or bank." } }), true;
    }
    const email = typeof body.email === "string" ? body.email.trim().slice(0, 200) : "";
    if (method !== "mobile_money" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return send(res, 400, { error: { code: "email_required", message: "Enter your email for the receipt." } }), true;
    }
    const phone = typeof body.phone === "string" ? body.phone.replace(/[\s-]/g, "") : "";
    if (method === "mobile_money" && !/^\d{9,15}$/.test(phone)) {
      return send(res, 400, { error: { code: "invalid_phone", message: "Enter the mobile money number to charge, digits only." } }), true;
    }
    if (phone && !/^\d{9,15}$/.test(phone)) {
      return send(res, 400, { error: { code: "invalid_phone", message: "Enter a valid phone number, digits only." } }), true;
    }
    const networkRaw = String(body.network ?? "").toUpperCase();
    const network = networkRaw === "AT" ? "AIRTELTIGO" : networkRaw;
    if (method === "mobile_money" && !["MTN", "TELECEL", "AIRTELTIGO"].includes(network)) {
      return send(res, 400, { error: { code: "invalid_network", message: "network must be MTN, TELECEL or AT." } }), true;
    }

    let amountMinor: number;
    if (link.amount_minor !== null) {
      amountMinor = Number(link.amount_minor);
      if (body.amount_minor !== undefined && body.amount_minor !== amountMinor) {
        return send(res, 400, {
          error: { code: "amount_mismatch", message: "This link collects a fixed amount. Refresh the page and try again." },
        }), true;
      }
    } else {
      if (typeof body.amount_minor !== "number" || !Number.isInteger(body.amount_minor) || body.amount_minor < 100) {
        return send(res, 400, {
          error: { code: "invalid_amount", message: "Enter an amount of at least GHS 1.00." },
        }), true;
      }
      amountMinor = body.amount_minor;
    }

    const reference = `plink_${slug}_${randomBytes(9).toString("base64url").replace(/[^a-zA-Z0-9]/g, "").slice(0, 12)}`;
    const checkoutBase = (process.env.CHECKOUT_BASE_URL ?? "https://primemarketgateway-murex.vercel.app").replace(/\/$/, "");
    const intentBody = {
      amount: amountMinor,
      currency: "GHS",
      reference,
      description: link.description || link.title,
      method,
      ...(method === "mobile_money" ? { network } : {}),
      // Hosted card/bank returns to the pay page, which reattaches
      // to this intent (sessionStorage) and shows only the VERIFIED
      // outcome — the return itself is never proof of payment.
      ...(method !== "mobile_money" ? { return_url: `${checkoutBase}/pay/${slug}` } : {}),
      customer: {
        ...(phone ? { phone } : {}),
        ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim().slice(0, 120) } : {}),
        ...(email ? { email } : {}),
      },
      metadata: { source: "payment_link", payment_link_id: link.id, payment_link_slug: slug },
    };
    deps.log("info", "[PM-CHECKOUT] payment-link intent requested", {
      slug, method, amountMinor, merchantId: link.merchant_id,
    });

    const idemHeader = req.headers["idempotency-key"];
    const out = await deps.executeCreateIntent(
      {
        merchantId: link.merchant_id,
        merchantPublicId: link.merchant_public_id,
        mode: "live",
        apiKeyId: "payment_link",
      },
      JSON.stringify(intentBody),
      typeof idemHeader === "string" ? idemHeader : undefined,
    );
    if (out.replay) res.setHeader("idempotent-replay", "true");
    return send(res, out.status, out.payload), true;
  }

  return send(res, 405, { error: { code: "method_not_allowed", message: "Method not allowed." } }), true;
}

/**
 * findLink, tolerant of a database where migration 020 has not run
 * yet: the payment_links table simply does not exist, which means no
 * link can exist either — so "no such link" (the callers' 404) is
 * the exactly correct answer, not an error worth a 500. Any other
 * failure rethrows.
 */
async function findLinkSafe(deps: PaymentLinkDeps, slug: string): Promise<LinkRow | null> {
  try {
    return await findLink(deps, slug);
  } catch (err) {
    const e = err as { code?: string; message?: string };
    if (e.code === "42P01" || /relation .* does not exist/i.test(e.message ?? "")) return null;
    throw err;
  }
}

async function findLink(deps: PaymentLinkDeps, slug: string): Promise<LinkRow | null> {
  const [row] = (await deps.sql`
    SELECT l.id, l.merchant_id, l.slug, l.title, l.description,
           l.amount_minor::text AS amount_minor, l.currency, l.is_active,
           m.public_id AS merchant_public_id, m.status AS merchant_status,
           m.legal_name AS merchant_name
    FROM payment_links l
    JOIN merchants m ON m.id = l.merchant_id
    WHERE l.slug = ${slug}
  `) as Array<LinkRow>;
  // One answer for missing and deactivated alike: distinguishing them
  // would let anyone enumerate which slugs ever existed.
  if (!row || !row.is_active) return null;
  return row;
}

function publicView(link: LinkRow) {
  return {
    slug: link.slug,
    merchant_name: link.merchant_name,
    title: link.title,
    description: link.description,
    amount_minor: link.amount_minor === null ? null : Number(link.amount_minor),
    currency: link.currency,
  };
}

function notFound(res: ServerResponse): true {
  return send(res, 404, {
    error: { code: "not_found", message: "This payment link is not valid. Ask the merchant for a new one." },
  }), true;
}

function tooMany(res: ServerResponse): true {
  return send(res, 429, {
    error: { code: "rate_limited", message: "Too many attempts from this connection. Wait a minute and try again." },
  }), true;
}

function send(res: ServerResponse, status: number, body: unknown): true {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store, private",
  });
  res.end(payload);
  return true;
}
