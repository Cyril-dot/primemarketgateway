import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { LedgerRepo } from "@primemarketpay/db";
import { payoutAccountDisbursed } from "@primemarketpay/ledger";

/**
 * The ops API for the owner-confirmed payout loop (2026-10-15).
 *
 * WHY THIS EXISTS
 *
 * Payout-account disbursements no longer dispatch themselves. A
 * merchant's request waits in `awaiting_code` while the owner
 * confirms the transfer on the gateway portal with a one-time
 * code (relayed over WhatsApp with the operator). These endpoints
 * are the operator's hands for that loop: list what is waiting,
 * begin a transfer, and record how it ended.
 *
 * The ledger is written ONLY at completion (complete), with the
 * same payoutAccountDisbursed rule and the same
 * `payout_initiated:<id>` idempotency key the dispatcher uses —
 * so a payout that is rejected, fails before sending, or is never
 * confirmed has no ledger footprint at all, and completing twice
 * books the money exactly once.
 *
 * AUTHENTICATION
 *
 * A single ops token (env PAYOUT_OPS_TOKEN on the API service),
 * sent as the `x-ops-token` header and compared in constant time.
 * This is deliberately NOT a merchant session and NOT an admin
 * session: the token's only holder is the operator tooling, its
 * only powers are the transitions below, and rotating it is one
 * env change. Unset token → every route answers 503.
 */

export interface OpsDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql: any;
  /** The configured ops token, or null when the loop is not enabled. */
  readonly opsToken: string | null;
  readonly log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

interface PayoutRow {
  id: string;
  public_id: string;
  merchant_id: string;
  merchant_public_id: string;
  merchant_name: string;
  mode: string;
  status: string;
  amount_minor: string;
  commission_minor: string;
  net_minor: string;
  currency: string;
  destination_account: string;
  destination_name: string;
  destination_network: string | null;
  provider_ref: string | null;
  provider_key: string | null;
  failure_reason: string | null;
  requested_at: string;
  completed_at: string | null;
}

/* The payout row as the loop needs it, joined with the merchant's
 * display name. Written out in full in each query — no dynamic SQL
 * fragments — matching how the rest of the codebase queries. */

function present(row: PayoutRow) {
  return {
    id: row.public_id,
    status: row.status,
    merchant: { id: row.merchant_public_id, name: row.merchant_name },
    mode: row.mode,
    currency: row.currency,
    amount_minor: Number(BigInt(row.amount_minor)),
    commission_minor: Number(BigInt(row.commission_minor)),
    net_minor: Number(BigInt(row.net_minor)),
    destination: {
      kind: "mobile_money",
      account: row.destination_account,
      name: row.destination_name,
      network: row.destination_network,
    },
    provider_ref: row.provider_ref,
    // Historical gateway label, kept for rendering old records.
    provider: row.provider_key ?? null,
    failure_reason: row.failure_reason,
    requested_at: row.requested_at,
    completed_at: row.completed_at,
  };
}

function tokenMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  // Hash both sides so the comparison is constant-time AND
  // independent of the tokens' lengths.
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export async function handleOpsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: OpsDeps,
): Promise<boolean> {
  if (!path.startsWith("/v1/ops")) return false;

  if (!deps.opsToken) {
    return send(res, 503, {
      error: { code: "ops_not_configured", message: "The payout ops loop is not enabled on this deployment (PAYOUT_OPS_TOKEN is unset)." },
    });
  }
  if (!tokenMatches(req.headers["x-ops-token"] as string | undefined, deps.opsToken)) {
    return send(res, 401, { error: { code: "not_authenticated", message: "A valid ops token is required." } });
  }

  const loadRow = async (publicId: string): Promise<PayoutRow | null> => {
    const [row] = (await deps.sql`
      SELECT p.id, p.public_id, p.merchant_id,
             m.public_id AS merchant_public_id,
             COALESCE(m.trading_name, m.legal_name) AS merchant_name,
             p.mode, p.status,
             p.amount_minor::text AS amount_minor,
             p.commission_minor::text AS commission_minor,
             p.net_minor::text AS net_minor,
             p.currency,
             p.destination_account, p.destination_name, p.destination_network,
             p.provider_ref, p.provider_key, p.failure_reason, p.requested_at, p.completed_at
      FROM payouts p
      JOIN merchants m ON m.id = p.merchant_id
      WHERE p.public_id = ${publicId}
    `) as Array<PayoutRow>;
    return row ?? null;
  };

  if (req.method === "GET" && path === "/v1/ops/payouts/awaiting") {
    const rows = (await deps.sql`
      SELECT p.id, p.public_id, p.merchant_id,
             m.public_id AS merchant_public_id,
             COALESCE(m.trading_name, m.legal_name) AS merchant_name,
             p.mode, p.status,
             p.amount_minor::text AS amount_minor,
             p.commission_minor::text AS commission_minor,
             p.net_minor::text AS net_minor,
             p.currency,
             p.destination_account, p.destination_name, p.destination_network,
             p.provider_ref, p.provider_key, p.failure_reason, p.requested_at, p.completed_at
      FROM payouts p
      JOIN merchants m ON m.id = p.merchant_id
      WHERE p.status = 'awaiting_code'::payout_status
        AND p.source = 'payout_account'
      ORDER BY p.requested_at ASC
      LIMIT 100
    `) as Array<PayoutRow>;
    return send(res, 200, { payouts: rows.map(present) });
  }

  const actionMatch = /^\/v1\/ops\/payouts\/(po_[A-Za-z0-9]+)(?:\/(begin|complete|fail|unknown|reject))?$/.exec(path);
  if (actionMatch) {
    const [, publicId, action] = actionMatch as unknown as [string, string, string | undefined];
    const row = await loadRow(publicId!);
    if (!row) {
      return send(res, 404, { error: { code: "payout_not_found", message: `No payout with id ${publicId}.` } });
    }
    if (row.status === "paid" || row.status === "failed" || row.status === "rejected") {
      // Terminal rows answer idempotently for reads and refuse
      // further transitions — the loop can always ask safely.
      if (req.method === "GET" || !action) return send(res, 200, present(row));
      return send(res, 409, {
        error: { code: "payout_terminal", message: `Payout ${publicId} is already ${row.status}.` },
        payout: present(row),
      });
    }
    if (req.method === "GET" && !action) return send(res, 200, present(row));
    if (req.method !== "POST" || !action) return false;

    const body = await readJson(req);

    if (action === "begin") {
      if (row.status !== "awaiting_code") {
        return send(res, 409, { error: { code: "illegal_transition", message: `Only an awaiting_code payout can begin (this one is ${row.status}).` }, payout: present(row) });
      }
      await deps.sql`
        UPDATE payouts
        SET status = 'processing'::payout_status, provider_key = COALESCE(provider_key, 'paystack'), updated_at = now()
        WHERE public_id = ${publicId} AND status = 'awaiting_code'::payout_status
      `;
      deps.log("info", "ops: payout transfer begun", { publicId });
      return send(res, 200, present((await loadRow(publicId!))!));
    }

    if (action === "reject") {
      if (row.status !== "awaiting_code") {
        return send(res, 409, { error: { code: "illegal_transition", message: `Only an awaiting_code payout can be rejected (this one is ${row.status}).` }, payout: present(row) });
      }
      await deps.sql`
        UPDATE payouts
        SET status = 'rejected'::payout_status,
            failure_reason = ${typeof body.reason === "string" ? body.reason.slice(0, 500) : "Declined by the owner."},
            updated_at = now()
        WHERE public_id = ${publicId} AND status = 'awaiting_code'::payout_status
      `;
      deps.log("info", "ops: payout rejected before transfer", { publicId });
      return send(res, 200, present((await loadRow(publicId!))!));
    }

    if (action === "unknown") {
      if (row.status !== "processing") {
        return send(res, 409, { error: { code: "illegal_transition", message: `Only a processing payout can be marked unknown (this one is ${row.status}).` }, payout: present(row) });
      }
      await deps.sql`
        UPDATE payouts
        SET status = 'unknown'::payout_status,
            provider_ref = ${typeof body.provider_ref === "string" ? body.provider_ref : row.provider_ref},
            failure_reason = ${typeof body.reason === "string" ? body.reason.slice(0, 500) : row.failure_reason},
            updated_at = now()
        WHERE public_id = ${publicId} AND status = 'processing'::payout_status
      `;
      deps.log("warn", "ops: payout outcome unknown — verify at the provider before resolving", { publicId });
      return send(res, 200, present((await loadRow(publicId!))!));
    }

    if (action === "fail") {
      if (row.status !== "processing" && row.status !== "unknown") {
        return send(res, 409, { error: { code: "illegal_transition", message: `Only a processing or unknown payout can be failed (this one is ${row.status}). Use reject while it is awaiting_code.` }, payout: present(row) });
      }
      // No ledger entry exists for this flow until completion, so
      // failing is a status change only — nothing to reverse.
      await deps.sql`
        UPDATE payouts
        SET status = 'failed'::payout_status,
            failure_reason = ${typeof body.reason === "string" ? body.reason.slice(0, 500) : "The transfer did not complete."},
            updated_at = now()
        WHERE public_id = ${publicId} AND status IN ('processing'::payout_status, 'unknown'::payout_status)
      `;
      deps.log("info", "ops: payout failed before completion — no ledger movement", { publicId });
      return send(res, 200, present((await loadRow(publicId!))!));
    }

    if (action === "complete") {
      if (row.status !== "processing" && row.status !== "unknown") {
        return send(res, 409, { error: { code: "illegal_transition", message: `Only a processing or unknown payout can be completed (this one is ${row.status}). Begin the transfer first.` }, payout: present(row) });
      }
      const providerRef = typeof body.provider_ref === "string" ? body.provider_ref.trim() : "";
      if (!providerRef) {
        return send(res, 400, { error: { code: "provider_ref_required", message: "Completing a payout requires the gateway's transaction reference for the transfer." } });
      }
      // Book the money FIRST (idempotent on payout_initiated:<id>),
      // then flip the status. A crash between the two leaves a
      // processing row whose entry already exists — completing it
      // again is a no-op at the ledger and finishes the flip.
      try {
        const ledger = new LedgerRepo(deps.sql);
        await ledger.writeEntry(payoutAccountDisbursed({
          payoutId: row.public_id,
          merchantId: row.merchant_id,
          currency: row.currency as "GHS",
          mode: row.mode as "live" | "test",
          occurredAt: new Date(),
          amountMinor: BigInt(row.amount_minor),
          commissionMinor: BigInt(row.commission_minor),
          // Preserve the row's historical provider label.
          providerKey: row.provider_key ?? "paystack",
        }));
      } catch (err) {
        deps.log("error", "ops: completion ledger write failed", { publicId, error: String(err) });
        return send(res, 502, { error: { code: "ledger_failed", message: "The payout could not be booked. It has NOT been marked paid — retry completion." } });
      }
      await deps.sql`
        UPDATE payouts
        SET status = 'paid'::payout_status, provider_ref = ${providerRef}, completed_at = now(), updated_at = now()
        WHERE public_id = ${publicId} AND status IN ('processing'::payout_status, 'unknown'::payout_status)
      `;
      deps.log("info", "ops: payout completed and booked", { publicId, providerRef });
      return send(res, 200, present((await loadRow(publicId!))!));
    }
  }

  return false;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Array<Buffer> = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function send(res: ServerResponse, status: number, body: unknown): true {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
  return true;
}
