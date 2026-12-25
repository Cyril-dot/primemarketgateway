import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";

/**
 * Dashboard payment-link management.
 *
 * Mounted under /v1/me/*, so authentication is the SESSION COOKIE and
 * the merchant comes from the session — never from a parameter. Every
 * query below is scoped by that merchant id, which is what makes
 * cross-merchant access impossible here rather than merely checked.
 *
 * DELETE IS A SOFT DISABLE (the webhook-endpoint pattern): the row
 * stays, is_active goes false, and the public URL starts answering
 * the same 404 as a link that never existed. A slug printed on a
 * poster must fail politely, and the merchant keeps the record of
 * what they shared.
 */

export interface PaymentLinkMeDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql: any;
  readonly log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

const LIST = /^\/v1\/me\/payment_links$/;
const ONE = /^\/v1\/me\/payment_links\/([0-9a-f-]{36})$/;

interface LinkDbRow {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  amount_minor: string | null;
  currency: string;
  is_active: boolean;
  payments_count?: number;
  collected_minor?: string | number | null;
  created_at: string;
  updated_at: string;
}

export async function handlePaymentLinkMeRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  merchantId: string,
  deps: PaymentLinkMeDeps,
): Promise<boolean> {
  if (!path.startsWith("/v1/me/payment_links")) return false;

  // Migration 020 creates payment_links. Until it has run against a
  // database, every query below would 500; degrade the way the rest
  // of the platform does pre-migration — reads answer empty, writes
  // answer a clear migration_required (never a fake success, never
  // a stack trace). A failed probe falls through to the real query.
  const hasLinksTable = async (): Promise<boolean> => {
    try {
      const rows = (await deps.sql`
        SELECT 1 AS ok FROM information_schema.tables
        WHERE table_name = 'payment_links' LIMIT 1
      `) as Array<{ ok: number }>;
      return rows.length > 0;
    } catch { return true; }
  };
  if (!(await hasLinksTable())) {
    if (req.method === "GET" && LIST.test(path)) {
      return send(res, 200, { data: [] }), true;
    }
    return send(res, 409, {
      error: { code: "migration_required", message: "Payment links need database migration 020. Run `npm run migrate` once, then try again." },
    }), true;
  }

  if (req.method === "GET" && LIST.test(path)) {
    const rows = (await deps.sql`
      SELECT l.id, l.slug, l.title, l.description, l.amount_minor::text AS amount_minor,
             l.currency, l.is_active, l.created_at, l.updated_at,
             COALESCE(stats.payments_count, 0)::int AS payments_count,
             COALESCE(stats.collected_minor, 0)::text AS collected_minor
      FROM payment_links l
      LEFT JOIN LATERAL (
        SELECT COUNT(DISTINCT pi.id) AS payments_count,
               COALESCE(SUM(c.amount_minor - COALESCE(c.akwapay_fee_minor, 0)), 0) AS collected_minor
        FROM payment_intents pi
        JOIN charges c ON c.intent_id = pi.id AND c.status = 'succeeded'
        WHERE pi.merchant_id = l.merchant_id
          AND pi.metadata->>'payment_link_id' = l.id::text
      ) stats ON true
      WHERE l.merchant_id = ${merchantId}::uuid
      ORDER BY l.created_at DESC
      LIMIT 200
    `) as Array<LinkDbRow>;
    return send(res, 200, { data: rows.map(view) }), true;
  }

  if (req.method === "POST" && LIST.test(path)) {
    const body = await readJson(req);
    if (!body) return badJson(res);
    const invalid = validateLinkFields(body, true);
    if (invalid) return send(res, 400, { error: { code: "invalid_link", message: invalid } }), true;

    const title = (body.title as string).trim();
    const description = typeof body.description === "string" && body.description.trim() ? body.description.trim() : null;
    const amountMinor = body.amount_minor === undefined ? null : body.amount_minor;

    // Slug: readable base from the title + a random suffix. The suffix
    // is the unguessability (the slug alone is the public capability);
    // the base is so a merchant recognises their own links in a list.
    const base = slugify(title) || "pay";
    for (let attempt = 0; attempt < 6; attempt++) {
      const slug = attempt === 0 ? `${base}-${suffix()}` : `${base}-${suffix()}${suffix()}`;
      try {
        const [row] = (await deps.sql`
          INSERT INTO payment_links (merchant_id, slug, title, description, amount_minor)
          VALUES (${merchantId}::uuid, ${slug}, ${title}, ${description}, ${amountMinor})
          RETURNING id, slug, title, description, amount_minor::text AS amount_minor,
                    currency, is_active, created_at, updated_at
        `) as Array<LinkDbRow>;
        deps.log("info", "payment link created", { merchantId, linkId: row!.id, slug });
        return send(res, 201, view(row!)), true;
      } catch (err) {
        if (/duplicate key|unique/i.test(String((err as Error).message)) && attempt < 5) continue;
        throw err;
      }
    }
    return send(res, 500, { error: { code: "slug_failed", message: "Could not allocate a link address. Try again." } }), true;
  }

  const oneMatch = ONE.exec(path);
  if (oneMatch && req.method === "PATCH") {
    const body = await readJson(req);
    if (!body) return badJson(res);
    const invalid = validateLinkFields(body, false);
    if (invalid) return send(res, 400, { error: { code: "invalid_link", message: invalid } }), true;

    const title = typeof body.title === "string" ? body.title.trim() : undefined;
    const description = body.description === undefined ? undefined : (typeof body.description === "string" && body.description.trim() ? body.description.trim() : null);
    const amountMinor = body.amount_minor === undefined ? undefined : body.amount_minor;
    const isActive = typeof body.is_active === "boolean" ? body.is_active : undefined;
    if (title === undefined && description === undefined && amountMinor === undefined && isActive === undefined) {
      return send(res, 400, { error: { code: "nothing_to_update", message: "Send at least one field to change." } }), true;
    }

    const [row] = (await deps.sql`
      UPDATE payment_links SET
        title = COALESCE(${title ?? null}, title),
        description = CASE WHEN ${description === undefined} THEN description ELSE ${description ?? null} END,
        amount_minor = CASE WHEN ${amountMinor === undefined} THEN amount_minor ELSE ${amountMinor ?? null} END,
        is_active = COALESCE(${isActive ?? null}, is_active),
        updated_at = now()
      WHERE id = ${oneMatch[1]}::uuid AND merchant_id = ${merchantId}::uuid
      RETURNING id, slug, title, description, amount_minor::text AS amount_minor,
                currency, is_active, created_at, updated_at
    `) as Array<LinkDbRow>;
    if (!row) return send(res, 404, { error: { code: "not_found", message: "No such payment link." } }), true;
    return send(res, 200, view(row)), true;
  }

  if (oneMatch && req.method === "DELETE") {
    const [row] = (await deps.sql`
      UPDATE payment_links SET is_active = false, updated_at = now()
      WHERE id = ${oneMatch[1]}::uuid AND merchant_id = ${merchantId}::uuid
      RETURNING id
    `) as Array<{ id: string }>;
    if (!row) return send(res, 404, { error: { code: "not_found", message: "No such payment link." } }), true;
    return send(res, 200, { ok: true }), true;
  }

  return send(res, 404, { error: { code: "not_found", message: "No such endpoint." } }), true;
}

function view(r: LinkDbRow) {
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    description: r.description,
    amount_minor: r.amount_minor === null ? null : Number(r.amount_minor),
    currency: r.currency,
    is_active: r.is_active,
    path: `/pay/${r.slug}`,
    ...(typeof r.payments_count === "number" ? { payments_count: r.payments_count } : {}),
    ...(r.collected_minor !== undefined && r.collected_minor !== null ? { collected_minor: Number(r.collected_minor) } : {}),
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function validateLinkFields(body: Record<string, unknown>, creating: boolean): string | null {
  if (creating || body.title !== undefined) {
    if (typeof body.title !== "string" || !body.title.trim() || body.title.trim().length > 120) {
      return "title is required and must be at most 120 characters.";
    }
  }
  if (body.description !== undefined && body.description !== null) {
    if (typeof body.description !== "string" || body.description.length > 500) {
      return "description must be at most 500 characters.";
    }
  }
  if (body.amount_minor !== undefined && body.amount_minor !== null) {
    if (typeof body.amount_minor !== "number" || !Number.isInteger(body.amount_minor) || body.amount_minor < 100) {
      return "amount_minor must be a whole number of pesewas of at least 100 (GHS 1.00), or null to let the customer enter the amount.";
    }
  }
  return null;
}

function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

function suffix(): string {
  return randomBytes(6).toString("base64url").replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 6).padEnd(6, "0");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > 64 * 1024) return null;
      chunks.push(c);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function badJson(res: ServerResponse): true {
  return send(res, 400, { error: { code: "invalid_json", message: "Request body is not valid JSON." } }), true;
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
