import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { mintWebhookSecret } from "@primemarketpay/identity";
import { checkWebhookUrl } from "@primemarketpay/db";
import type { Vault } from "@primemarketpay/db";

/**
 * Dashboard webhook-endpoint management.
 *
 * Mounted under /v1/me/*, so authentication is the SESSION COOKIE and the
 * merchant is taken from the session — never from a request parameter. That
 * is what makes cross-merchant access impossible here: there is nothing to
 * tamper with.
 *
 * WHY THIS EXISTS SEPARATELY FROM POST /v1/webhook_endpoints
 *
 * That route is the merchant's server-to-server surface, authenticated by an
 * sk_ key. This one is the browser's. Both mint the same kind of secret and
 * write the same table; they differ only in who is allowed to call them.
 *
 * WHAT THE SECRET IS
 *
 * whsec_... — the key we sign every delivery to this endpoint with. Unlike an
 * API key it is ENCRYPTED at rest rather than hashed, because we must be able
 * to produce HMACs with it. We still show it once and never again: a secret
 * that can be re-read from a dashboard is a secret that leaks through a stolen
 * session.
 *
 * DELETE IS A SOFT DISABLE
 *
 * Setting disabled_at stops new deliveries being queued (WebhookRepo.emit
 * filters on it) while letting in-flight retries finish. Hard-deleting the row
 * would orphan webhook_deliveries and throw away the delivery history a
 * merchant needs when reconciling a disputed payment.
 */

export interface WebhookRouteDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql: any;
  readonly vault?: Vault;
  readonly log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

const LIST = /^\/v1\/me\/webhooks$/;
const ONE = /^\/v1\/me\/webhooks\/([0-9a-f-]{36})$/;
const ROTATE = /^\/v1\/me\/webhooks\/([0-9a-f-]{36})\/rotate$/;

export async function handleWebhookEndpointRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  merchantId: string,
  deps: WebhookRouteDeps,
): Promise<boolean> {
  if (!path.startsWith("/v1/me/webhooks")) return false;

  // Without a vault we cannot seal a secret, and an endpoint with no secret
  // can never be delivered to. Fail loudly here rather than writing a row the
  // sender will later refuse.
  if (!deps.vault) {
    return send(res, 501, {
      error: {
        code: "not_configured",
        message: "Webhook delivery is not configured on this deployment (CREDENTIAL_VAULT_KEY is unset).",
      },
    });
  }

  /* ---------------- list ---------------- */
  if (req.method === "GET" && LIST.test(path)) {
    const rows = (await deps.sql`
      SELECT e.id, e.mode, e.url, e.secret_last_four, e.enabled_events,
             e.disabled_at, e.created_at,
             (SELECT count(*) FROM webhook_deliveries d
                WHERE d.endpoint_id = e.id AND d.dead_at IS NOT NULL) AS dead_count,
             (SELECT max(d.delivered_at) FROM webhook_deliveries d
                WHERE d.endpoint_id = e.id) AS last_delivered_at
      FROM webhook_endpoints e
      WHERE e.merchant_id = ${merchantId}::uuid
      ORDER BY e.created_at DESC
    `) as Array<Record<string, unknown>>;

    return send(res, 200, {
      data: rows.map((r) => ({
        id: r.id,
        mode: r.mode,
        url: r.url,
        // Same rule as API keys: last four only, never the whole thing and
        // never the prefix.
        masked: `whsec_${"\u2022".repeat(16)}${r.secret_last_four}`,
        events: r.enabled_events,
        active: !r.disabled_at,
        createdAt: r.created_at,
        lastDeliveredAt: r.last_delivered_at,
        // Every dead letter is a payment the merchant was never told about.
        // Surfacing the count is what turns a silent failure into a visible one.
        deadCount: Number(r.dead_count ?? 0),
      })),
    });
  }

  /* ---------------- create ---------------- */
  if (req.method === "POST" && LIST.test(path)) {
    const body = await readJson(req);
    const url = String(body.url ?? "").trim();
    const mode = body.mode === "live" ? "live" : "test";

    if (!url) {
      return send(res, 400, { error: { code: "url_required", message: "Enter the URL your server listens on." } });
    }

    // Single source of truth, shared with the repository and the sk_ route.
    // Duplicating this rule is what let one path accept a URL another rejected.
    const allowed = checkWebhookUrl(url, mode);
    if (!allowed.ok) {
      return send(res, 400, { error: { code: "https_required", message: allowed.reason } });
    }

    // Live endpoints only once verification clears — the same gate as live keys.
    if (mode === "live") {
      const [m] = (await deps.sql`
        SELECT status FROM merchants WHERE id = ${merchantId}::uuid
      `) as Array<{ status: string }>;
      if (m?.status !== "active") {
        return send(res, 403, {
          error: {
            code: "live_not_available",
            message: "Live webhooks start once your business verification is approved. Test webhooks work now.",
          },
        });
      }
    }

    const events = Array.isArray(body.events) && body.events.length
      ? (body.events as string[]).map(String)
      : ["*"];

    const secret = mintWebhookSecret();
    const sealed = deps.vault.seal(secret.plaintext);
    const id = randomUUID();

    await deps.sql`
      INSERT INTO webhook_endpoints
        (id, merchant_id, mode, url, secret_hash, secret_last_four,
         secret_encrypted, secret_key_id, enabled_events)
      VALUES
        (${id}::uuid, ${merchantId}::uuid, ${mode}::api_mode, ${url},
         'deprecated', ${secret.plaintext.slice(-4)}, ${sealed.ciphertext},
         ${sealed.keyId}, ${events})
    `;

    deps.log("info", "webhook endpoint created", { merchantId, mode, endpointId: id });

    // Shown once. We hold it encrypted so we can sign with it, but we will not
    // hand it back to a browser a second time.
    return send(res, 201, {
      id,
      url,
      mode,
      events,
      secret: secret.plaintext,
      message: "Store this secret now — it is shown only once.",
    });
  }

  /* ---------------- rotate ---------------- */
  const rotate = ROTATE.exec(path);
  if (req.method === "POST" && rotate) {
    const id = rotate[1];

    // Scoped by merchant in the WHERE clause, so a guessed UUID from another
    // account updates zero rows and returns 404.
    const [existing] = (await deps.sql`
      SELECT id, url, mode FROM webhook_endpoints
      WHERE id = ${id}::uuid AND merchant_id = ${merchantId}::uuid
    `) as Array<{ id: string; url: string; mode: string }>;

    if (!existing) {
      return send(res, 404, { error: { code: "not_found", message: "No such endpoint." } });
    }

    const secret = mintWebhookSecret();
    const sealed = deps.vault.seal(secret.plaintext);

    await deps.sql`
      UPDATE webhook_endpoints
      SET secret_encrypted = ${sealed.ciphertext},
          secret_key_id = ${sealed.keyId},
          secret_last_four = ${secret.plaintext.slice(-4)}
      WHERE id = ${id}::uuid AND merchant_id = ${merchantId}::uuid
    `;

    deps.log("warn", "webhook secret rotated", { merchantId, endpointId: id });

    // NOTE FOR THE UI: rotation takes effect on the very next delivery. The
    // merchant's server must have the new secret in place before then, or
    // signature verification fails and those events land in the retry queue.
    // There is no overlap window. Say so on the screen.
    return send(res, 200, {
      id,
      url: existing.url,
      secret: secret.plaintext,
      message: "New secret active immediately. Deploy it before the next event, or deliveries will fail verification.",
    });
  }

  /* ---------------- disable ---------------- */
  const one = ONE.exec(path);
  if (req.method === "DELETE" && one) {
    const id = one[1];

    const rows = (await deps.sql`
      UPDATE webhook_endpoints
      SET disabled_at = now()
      WHERE id = ${id}::uuid AND merchant_id = ${merchantId}::uuid AND disabled_at IS NULL
      RETURNING id
    `) as Array<{ id: string }>;

    if (!rows.length) {
      return send(res, 404, { error: { code: "not_found", message: "No such active endpoint." } });
    }

    deps.log("info", "webhook endpoint disabled", { merchantId, endpointId: id });

    return send(res, 200, { id, active: false });
  }

  return send(res, 404, { error: { code: "not_found", message: `No such endpoint: ${req.method} ${path}` } });
}

/* ------------------------------------------------------------------ */

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function send(res: ServerResponse, status: number, body: unknown): true {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
  return true;
}
