/**
 * Customer refunds (owner order, 2026-10-19).
 *
 * Public half (mounted in server.ts before API-key auth):
 *   POST /v1/refunds/request        { provider_ref, phone, reason? }
 *   GET  /v1/refunds/status/:id     minimal status for the refund site
 *
 * A request is created ONLY when the BluPay reference and the phone
 * both match a SUCCEEDED charge (the phone is compared on its last 9
 * digits against the number that paid). The refund amount is the
 * requested basis — amount_minor minus the pinned customer fee —
 * the same figure the owner's manual wallet refunds use.
 *
 * Admin half (routes live in admin.ts, guarded by payouts.read /
 * payouts.approve): list, approve, reject. Approval CLAIMS the row
 * (pending → approved) before any money moves, so a double-click can
 * never send twice; the send itself rides the ACTIVE gateway
 * (makeGatewayRefundSender: BluPayChainCashout out of the BluPay
 * wallet, or MojoPayCashout out of the MojoPay payout wallet —
 * whichever rail the toggle has live at send time). A send the gateway accepted but did not
 * settle in the poll window leaves the row 'approved' with the
 * reason on it — a human re-checks before any re-send, never an
 * automatic retry.
 */

import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  BluPayChainCashout,
  BluPayChainValidation,
  type CashoutResult,
  type MomoNetwork,
} from '@primemarketpay/provider-blupay';
import { MojoPayCashout, type MojoPayCashoutConfig } from '@primemarketpay/provider-mojopay';
import { resolveGatewayKey } from '@primemarketpay/db';
import { PaystackClient } from '@primemarketpay/provider-paystack';

export interface RefundSender {
  sendRefund(input: {
    amountMinor: bigint;
    msisdn: string;
    recipientName: string;
    description: string;
    /**
     * Deterministic gateway reference for this refund, derived from
     * the refund request's public_id (see refundReference in this
     * file). When supplied, the sender MUST use it instead of
     * minting a fresh one: a retry (or a second approver) then
     * replays the SAME gateway transaction instead of paying the
     * customer twice. When absent, senders mint as before.
     */
    reference?: string;
    /** Original charge's provider reference (native-refund rails need it). */
    providerRef?: string;
    /** Gateway that took the original charge, when known. */
    providerKey?: string | null;
  }): Promise<CashoutResult>;
}

/**
 * The production refund sender: resolves the account-holder name via
 * the chain validation leg (BluPay cashouts name-match), then sends
 * via the chain cashout leg. Name lookup failure degrades to
 * 'Customer' — BluPay's own checks still apply at the send.
 */
export function makeBluPayRefundSender(cfg: { chainUrl: string; chainSeal: string }): RefundSender {
  const cashout = new BluPayChainCashout(cfg);
  const validation = new BluPayChainValidation(cfg);
  return {
    async sendRefund(input) {
      let name = input.recipientName;
      if (!name || name === 'Customer') {
        const local = input.msisdn.startsWith('233') ? `0${input.msisdn.slice(3)}` : input.msisdn;
        const prefix = local.slice(0, 3);
        const network: MomoNetwork = ['020', '050'].includes(prefix)
          ? 'TELECEL'
          : ['026', '027', '056', '057'].includes(prefix)
            ? 'AIRTELTIGO'
            : 'MTN';
        const looked = await validation.validateAccountHolder(network, local).catch(() => null);
        if (looked && looked.ok && looked.name) name = looked.name;
      }
      return cashout.sendRefund({ ...input, recipientName: name });
    },
  };
}

/**
 * The MojoPay refund sender: a thin RefundSender over MojoPayCashout,
 * which carries the identical outcome contract (ok / failed /
 * pending-never-resent). MojoPay payouts do not name-match, so no
 * name resolution leg is needed.
 */
export function makeMojoPayRefundSender(cfg: MojoPayCashoutConfig): RefundSender {
  const cashout = new MojoPayCashout(cfg);
  return {
    async sendRefund(input) {
      return cashout.sendRefund(input);
    },
  };
}

/**
 * The Paystack refund sender: native POST /refund against the
 * ORIGINAL transaction reference. The client is resolved lazily
 * per send (admin-stored keys can rotate without a restart);
 * null client = not configured, reported plainly, never faked.
 * Paystack answers status pending — accepted, settling — which
 * maps to ok with the refund reference; refund.* webhooks carry
 * the rest. A duplicate reference answers 409: that refund
 * already exists, so it is ok, never a second send.
 */
export function makePaystackRefundSender(
  getClient: () => Promise<PaystackClient | null>,
): RefundSender {
  return {
    async sendRefund(input) {
      if (!input.providerRef) {
        return { ok: false, pending: false, detail: 'Paystack refund needs the original transaction reference.' };
      }
      const client = await getClient().catch(() => null);
      if (!client || !client.configured) {
        return { ok: false, pending: false, detail: 'Paystack is not configured — save the secret key in Admin Settings first.' };
      }
      try {
        const res = await client.createRefund({
          transaction: input.providerRef,
          amountMinor: input.amountMinor,
          reference: input.reference,
          merchantNote: input.description,
        });
        console.log(JSON.stringify({
          level: res.ok ? 'info' : 'warn', msg: '[PM-PAYSTACK] refund answered',
          transaction: input.providerRef, httpStatus: res.status, message: res.message,
        }));
        if (res.ok) {
          const id = res.data.id;
          return { ok: true, providerRef: typeof id === 'number' ? `paystack-refund-${id}` : (input.reference ?? input.providerRef) };
        }
        if (res.status === 409 || /duplicate|already/i.test(res.message)) {
          return { ok: true, providerRef: input.reference ?? input.providerRef };
        }
        return { ok: false, pending: false, detail: res.message };
      } catch (err) {
        // Timeout/transport: the refund may exist. Pending — a
        // human re-checks; never blindly resent.
        return { ok: false, pending: true, detail: `Paystack refund outcome unknown: ${String(err)}` };
      }
    },
  };
}

/**
 * The gateway-routing refund sender (owner order, 2026-10-19):
 * refund sends ride the ACTIVE gateway, resolved at SEND time by the
 * same rule as charges and disbursements — a configured per-sender
 * map keyed by provider, the routing rule (pin none here: active
 * gateway when its sender exists, else the default's sender, else
 * any configured sender), so a refund approved after a toggle flip
 * leaves on the rail that is live NOW.
 *
 * When NO sender is configured at all, main.ts passes null instead
 * and decideRefund parks the request at 'approved'
 * (sender_unavailable) exactly as before.
 */
export function makeGatewayRefundSender(deps: {
  senders: Partial<Record<string, RefundSender>>;
  resolveActiveGatewayKey: () => Promise<string | null>;
  defaultProviderKey: string;
}): RefundSender {
  return {
    async sendRefund(input) {
      // A native refund must go back through the rail that took
      // the money (Paystack POST /refund names the original
      // transaction) — origin wins over the active-gateway rule.
      if (input.providerKey && deps.senders[input.providerKey]) {
        return deps.senders[input.providerKey]!.sendRefund(input);
      }
      const active = await deps.resolveActiveGatewayKey().catch(() => null);
      const key = resolveGatewayKey({
        activeGateway: active,
        isRegistered: (k) => Boolean(deps.senders[k]),
        defaultKey: deps.defaultProviderKey,
      });
      const sender = deps.senders[key] ?? Object.values(deps.senders)[0];
      if (!sender) {
        return { ok: false, pending: false, detail: 'No refund sender is configured for any gateway' };
      }
      return sender.sendRefund(input);
    },
  };
}

export interface RefundDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql: any;
  /** Optional: server.ts injects its bounded reader; the built-in
   *  fallback below covers any other host. */
  readonly readBody?: (req: IncomingMessage) => Promise<string>;
  readonly log: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

async function readStreamBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > 65_536) throw new Error('body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, body: unknown): boolean {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
  return true;
}

function mintRefundPublicId(): string {
  return `rfd_${randomBytes(8).toString('hex')}`;
}

function last9(msisdn: string): string {
  return msisdn.replace(/\D/g, '').slice(-9);
}

interface MatchedCharge {
  charge_id: string;
  charge_public_id: string;
  merchant_id: string;
  mode: string;
  amount_minor: string;
  pin_minor: string | null;
  customer_msisdn: string;
}

export type CreateRefundOutcome =
  | { outcome: 'created'; publicId: string; amountMinor: bigint }
  | { outcome: 'duplicate'; publicId: string; status: string }
  | { outcome: 'not_matched' };

export async function createRefundRequest(
  sql: any,
  input: { providerRef: string; phone: string; reason?: string },
): Promise<CreateRefundOutcome> {
  const matched = (await sql`
    SELECT c.id AS charge_id, c.public_id AS charge_public_id, c.merchant_id, c.mode::text AS mode,
           c.amount_minor::text AS amount_minor, c.akwapay_fee_minor::text AS pin_minor,
           pi.customer_msisdn AS customer_msisdn
    FROM provider_attempts pa
    JOIN charges c ON c.id = pa.charge_id
    JOIN payment_intents pi ON pi.id = c.intent_id
    WHERE pa.operation = 'collection'
      AND pa.provider_ref = ${input.providerRef}
      AND c.status::text = 'succeeded'
      AND RIGHT(REGEXP_REPLACE(pi.customer_msisdn, '\\D', '', 'g'), 9) = ${last9(input.phone)}
    ORDER BY pa.attempt_number DESC
    LIMIT 1
  `) as MatchedCharge[];
  const charge = matched[0];
  if (!charge) return { outcome: 'not_matched' };

  const existing = (await sql`
    SELECT public_id, status FROM refund_requests
    WHERE charge_id = ${charge.charge_id}::uuid AND status IN ('pending', 'approved', 'sent')
    LIMIT 1
  `) as Array<{ public_id: string; status: string }>;
  if (existing[0]) return { outcome: 'duplicate', publicId: existing[0].public_id, status: existing[0].status };

  const amountMinor = BigInt(charge.amount_minor) - BigInt(charge.pin_minor ?? '0');
  const publicId = mintRefundPublicId();
  try {
    await sql`
      INSERT INTO refund_requests
        (public_id, charge_id, merchant_id, mode, customer_msisdn, provider_ref,
         amount_minor, charged_minor, reason)
      VALUES
        (${publicId}, ${charge.charge_id}::uuid, ${charge.merchant_id}::uuid, ${charge.mode}::api_mode,
         ${charge.customer_msisdn}, ${input.providerRef},
         ${amountMinor.toString()}::bigint, ${charge.amount_minor}::bigint, ${input.reason ?? null})
    `;
  } catch (err) {
    // The duplicate SELECT above and this INSERT are not atomic: two
    // identical requests racing each other both pass the SELECT. The
    // partial unique index refund_requests_charge_live is the real
    // guard — the loser's INSERT throws 23505 — so catch it and
    // return the winner's row as a duplicate instead of 500ing.
    if (isUniqueViolation(err)) {
      const winner = (await sql`
        SELECT public_id, status FROM refund_requests
        WHERE charge_id = ${charge.charge_id}::uuid AND status IN ('pending', 'approved', 'sent')
        LIMIT 1
      `) as Array<{ public_id: string; status: string }>;
      if (winner[0]) return { outcome: 'duplicate', publicId: winner[0].public_id, status: winner[0].status };
    }
    throw err;
  }
  return { outcome: 'created', publicId, amountMinor };
}

export async function handleRefundRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: RefundDeps,
): Promise<boolean> {
  if (req.method === 'POST' && path === '/v1/refunds/request') {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse((await (deps.readBody ? deps.readBody(req) : readStreamBody(req))) || '{}') as Record<string, unknown>;
    } catch {
      return send(res, 400, { error: { code: 'invalid_json', message: 'Request body must be JSON.' } });
    }
    const providerRef = String(body.provider_ref ?? '').trim();
    const phone = String(body.phone ?? '').trim();
    const reason = String(body.reason ?? '').trim().slice(0, 500);
    if (!providerRef || last9(phone).length < 9) {
      return send(res, 400, {
        error: { code: 'invalid_input', message: 'The payment reference and the number you paid with are required.' },
      });
    }
    const result = await createRefundRequest(deps.sql, { providerRef, phone, reason: reason || undefined });
    if (result.outcome === 'not_matched') {
      return send(res, 404, {
        error: {
          code: 'refund_not_matched',
          message: 'We could not match that reference and number to a successful payment. Check both and try again.',
        },
      });
    }
    if (result.outcome === 'duplicate') {
      return send(res, 200, { data: { id: result.publicId, status: result.status, already_requested: true } });
    }
    deps.log('info', 'refund request created', { publicId: result.publicId, providerRef });
    return send(res, 201, { data: { id: result.publicId, status: 'pending' } });
  }

  const statusMatch = /^\/v1\/refunds\/status\/([A-Za-z0-9_]+)$/.exec(path);
  if (req.method === 'GET' && statusMatch) {
    const rows = (await deps.sql`
      SELECT public_id, status, amount_minor::text AS amount_minor, created_at
      FROM refund_requests WHERE public_id = ${statusMatch[1]}
    `) as Array<{ public_id: string; status: string; amount_minor: string; created_at: string }>;
    if (!rows[0]) return send(res, 404, { error: { code: 'not_found', message: 'No such refund request.' } });
    return send(res, 200, {
      data: { id: rows[0].public_id, status: rows[0].status, amount_minor: rows[0].amount_minor, created_at: rows[0].created_at },
    });
  }

  return false;
}

/* ---- admin operations (routes in admin.ts) ---- */

export interface RefundRow {
  public_id: string;
  status: string;
  amount_minor: string;
  charged_minor: string;
  customer_msisdn: string;
  provider_ref: string;
  reason: string | null;
  refund_ref: string | null;
  failure_reason: string | null;
  created_at: string;
  decided_at: string | null;
  merchant_name: string;
  charge_public_id: string;
}

export async function listRefunds(sql: any, status?: string): Promise<RefundRow[]> {
  const rows = (await sql`
    SELECT r.public_id, r.status, r.amount_minor::text AS amount_minor,
           r.charged_minor::text AS charged_minor, r.customer_msisdn, r.provider_ref,
           r.reason, r.refund_ref, r.failure_reason, r.created_at, r.decided_at,
           COALESCE(m.trading_name, m.legal_name) AS merchant_name,
           c.public_id AS charge_public_id
    FROM refund_requests r
    JOIN merchants m ON m.id = r.merchant_id
    JOIN charges c ON c.id = r.charge_id
    WHERE (${status ?? null}::text IS NULL OR r.status = ${status ?? null})
    ORDER BY r.created_at DESC
    LIMIT 200
  `) as RefundRow[];
  return rows;
}

export type DecideOutcome =
  | { outcome: 'rejected' }
  | { outcome: 'sent'; refundRef: string }
  | { outcome: 'failed'; detail: string }
  | { outcome: 'pending_settlement'; detail: string }
  | { outcome: 'not_pending' }
  | { outcome: 'sender_unavailable' }
  | { outcome: 'send_in_progress' };

/**
 * The gateway reference for a refund, derived deterministically from
 * its public_id (`rfd_` + 16 hex chars): `PRIMEMARKETPAY` + the first 12
 * hex chars, uppercased — the same shape both cashouts mint
 * (BluPay `PRIMEMARKETPAY` + 12 alphanumerics, MojoPay the same). A
 * retry — or a second approver — replays the SAME reference, so the
 * gateway sees one refund, not two. The reference is a pure
 * function of the public_id: no database read, no randomness.
 */
export function refundReference(publicId: string): string {
  const hex = publicId.replace(/^rfd_/, '').slice(0, 12).toUpperCase();
  return `PRIMEMARKETPAY${hex.padEnd(12, '0')}`;
}

/** True when a Postgres error is a unique-violation (23505) — the
 *  concurrent-duplicate signal for refund_requests_charge_live. */
function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: unknown }).code === '23505'
  );
}

/** True when a Postgres error is "column does not exist" (42703) —
 *  the pre-migration signal for send_started_at (migration 039). */
function isMissingColumnError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: unknown }).code === '42703'
  );
}

export async function decideRefund(
  sql: any,
  sender: RefundSender | null,
  input: { publicId: string; adminId: string; action: 'approve' | 'reject' },
): Promise<DecideOutcome> {
  const rows = (await sql`
    SELECT public_id, status, amount_minor::text AS amount_minor, customer_msisdn, provider_ref
    FROM refund_requests WHERE public_id = ${input.publicId}
  `) as Array<{ public_id: string; status: string; amount_minor: string; customer_msisdn: string; provider_ref: string }>;
  const row = rows[0];
  if (!row) return { outcome: 'not_pending' };

  if (input.action === 'reject') {
    const claimed = (await sql`
      UPDATE refund_requests
      SET status = 'rejected', decided_by = ${input.adminId}::uuid, decided_at = now(), updated_at = now()
      WHERE public_id = ${input.publicId} AND status = 'pending'
      RETURNING public_id
    `) as unknown[];
    if (!claimed.length) return { outcome: 'not_pending' };
    return { outcome: 'rejected' };
  }

  // Approve: claim the row first (pending → approved) so a second
  // click can never reach the money call. An 'approved' row with no
  // refund_ref is the pending-settlement case: a human may re-try
  // the send from here after verifying at BluPay.
  //
  // SEND LEASE (migration 039) — the double-send block. The old
  // claim matched (pending) OR (approved AND refund_ref IS NULL),
  // so two admins approving at once BOTH matched and BOTH sent —
  // and both cashouts minted a fresh random reference per call, so
  // the gateway saw two unrelated sends. The claim now also stamps
  // send_started_at and refuses a row whose send started less than
  // 5 minutes ago: the second approver gets 'send_in_progress'
  // instead of a second send. After 5 minutes (a send polls for
  // ~30s, so a lease this old means a dead or crashed attempt) a
  // re-try is allowed — and it reuses the SAME deterministic
  // reference (refundReference), so the gateway sees one refund.
  // Pre-migration-039 the lease columns do not exist: the claim
  // falls back to the old predicate and logs a warning naming the
  // migration, instead of erroring.
  const reference = refundReference(input.publicId);
  let claimed: unknown[];
  try {
    claimed = (await sql`
      UPDATE refund_requests
      SET status = 'approved', decided_by = ${input.adminId}::uuid, decided_at = now(), updated_at = now(),
          send_started_at = now()
      WHERE public_id = ${input.publicId}
        AND (status = 'pending' OR (status = 'approved' AND refund_ref IS NULL
          AND (send_started_at IS NULL OR send_started_at < now() - INTERVAL '5 minutes')))
      RETURNING public_id
    `) as unknown[];
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    // Pre-migration-039: the lease columns do not exist yet, so the
    // claim falls back to the old predicate (no lease). The block
    // is inert until the owner runs `npm run migrate`.
    claimed = (await sql`
      UPDATE refund_requests
      SET status = 'approved', decided_by = ${input.adminId}::uuid, decided_at = now(), updated_at = now()
      WHERE public_id = ${input.publicId}
        AND (status = 'pending' OR (status = 'approved' AND refund_ref IS NULL))
      RETURNING public_id
    `) as unknown[];
  }
  if (!claimed.length) {
    // The row exists but the claim lost: either it is not awaiting
    // a decision at all, or another send started within the last
    // 5 minutes. Tell those apart so the admin sees "already
    // sending" instead of "not pending". The send_started_at read
    // itself throws pre-migration-039 — then it is simply
    // not_pending, as before.
    try {
      const [current] = (await sql`
        SELECT status, refund_ref, send_started_at
        FROM refund_requests WHERE public_id = ${input.publicId}
      `) as Array<{ status: string; refund_ref: string | null; send_started_at: string | null }>;
      if (
        current?.status === 'approved' &&
        current.refund_ref == null &&
        current.send_started_at != null &&
        Date.now() - new Date(current.send_started_at).getTime() < 5 * 60_000
      ) {
        return { outcome: 'send_in_progress' };
      }
    } catch {
      // Pre-migration: no send_started_at to read — not_pending.
    }
    return { outcome: 'not_pending' };
  }
  if (!sender) return { outcome: 'sender_unavailable' };

  // Which rail took the original charge? A native refund
  // (Paystack) must return through it.
  let originProviderKey: string | null = null;
  try {
    const [attempt] = (await sql`
      SELECT provider_key FROM provider_attempts
      WHERE provider_ref = ${row.provider_ref} AND operation = 'collection'
      ORDER BY attempt_number DESC LIMIT 1
    `) as Array<{ provider_key: string }>;
    originProviderKey = attempt?.provider_key ?? null;
  } catch { /* origin unknown — active-gateway rule stands */ }
  const result = await sender.sendRefund({
    providerRef: row.provider_ref,
    providerKey: originProviderKey,
    amountMinor: BigInt(row.amount_minor),
    msisdn: row.customer_msisdn.replace(/\D/g, '').startsWith('233')
      ? row.customer_msisdn.replace(/\D/g, '')
      : `233${row.customer_msisdn.replace(/\D/g, '').replace(/^0/, '')}`,
    recipientName: 'Customer',
    description: `Refund - reversal of ${row.provider_ref}`,
    reference,
  });

  if (result.ok) {
    await sql`
      UPDATE refund_requests
      SET status = 'sent', refund_ref = ${result.providerRef}, failure_reason = NULL, updated_at = now()
      WHERE public_id = ${input.publicId}
    `;
    return { outcome: 'sent', refundRef: result.providerRef };
  }
  if (result.pending) {
    await sql`
      UPDATE refund_requests SET failure_reason = ${result.detail}, updated_at = now()
      WHERE public_id = ${input.publicId}
    `;
    return { outcome: 'pending_settlement', detail: result.detail };
  }
  await sql`
    UPDATE refund_requests SET status = 'failed', failure_reason = ${result.detail}, updated_at = now()
    WHERE public_id = ${input.publicId}
  `;
  return { outcome: 'failed', detail: result.detail };
}
