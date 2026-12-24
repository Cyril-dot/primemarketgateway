/**
 * Phone-number initiation blockade (owner decision, 2026-10-08).
 *
 * A number whose payment initiations fail FAIL_LIMIT times IN A ROW
 * is blocked from starting new payments:
 *
 *   first blockade   → 1 hour
 *   second and later → 24 hours
 *
 * A successful initiation resets the consecutive-failure streak.
 * The offence count (how many blockades the number has earned) never
 * resets, which is what makes the escalation stick.
 *
 * "Initiation failure" means the provider REFUSED the initiation
 * (the initiateCollection ack came back not-ok). Transport errors,
 * validation rejections and post-prompt declines/timeouts do NOT
 * count — a platform outage must never blockade innocent numbers.
 *
 * POST-ACCEPTANCE FAILURES (owner decision, 2026-10-17): a charge
 * that was accepted and later resolves FAILED or EXPIRED now ALSO
 * counts as a strike (recordChargeFailure / recordChargeResolution,
 * fed by the worker's finalisation paths), and the streak resets
 * only when a charge resolves SUCCEEDED — an accepted initiation by
 * itself no longer resets it. Reason: the enumeration sweeps of
 * 2026-10-16/17 were ACCEPTED by the provider and failed downstream
 * (prompts never approved), so the refusal-only guard never engaged
 * while single prefixes ate hundreds of failures; worse, every
 * accepted probe reset the streak. A resolved success is the only
 * honest "this range pays" signal. Ambiguous resolutions (unknown,
 * manual_review) never strike — the money may still have moved.
 *
 * Storage is migration 021 (phone_initiation_guards). Every function
 * here is best-effort and fails OPEN: if the table is not migrated
 * yet or the DB hiccups, the guard silently does nothing and the
 * payment path is unaffected.
 *
 * PREFIX KEYING (owner decision, 2026-10-16; migration 025): rows are
 * keyed by the number's first 6 digits in local 0… form, not by the
 * full number. Fraud numbers rotate their endings — the prefix is
 * what stays the same — so ANY number sharing the first 6 digits
 * shares the streak, the offence count and the blockade.
 */

import { insertMerchantNotification } from '@primemarketpay/db';

export const FAIL_LIMIT = 5; // owner decision, 2026-10-18: 5 failed attempts in a row earn the (first, 1h) blockade (was 3 on 2026-10-17)
export const FIRST_BLOCK_HOURS = 1;
export const REPEAT_BLOCK_HOURS = 24;

export interface PhoneBlockInfo {
  phone: string;
  offences: number;
  hours: number;
  blockedUntil: Date;
}

/**
 * Canonical guard key for a Ghana number: the international 233…
 * form, so 024…, +23324… and 23324… are the same key (mirrors the
 * GH rule in @primemarketpay/providers-shared msisdn.normalise). Returns
 * null when there is no usable number (the guard then doesn't
 * apply — e.g. card initiations without a phone).
 */
export function normaliseGhPhone(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const d = raw.replace(/[^\d+]/g, "").replace(/^\+/, "");
  let local: string | null = null;
  if (d.startsWith("233") && d.length === 12) local = d.slice(3);
  else if (d.startsWith("0") && d.length === 10) local = d.slice(1);
  else if (d.length === 9) local = d;
  if (local) return `233${local}`;
  const digits = d.replace(/\D/g, "");
  return digits.length >= 7 ? digits : null;
}

/**
 * The blockade key for a canonical number: its first 6 digits in the
 * local 0… form (owner decision, 2026-10-16). A canonical Ghana
 * number is 233 + 9 digits and its local form replaces the 233 with
 * 0, so the first 6 local digits are the canonical key's first 8
 * characters: 233536600886 (local 0536600886) keys as 23353660
 * (local 053660). Any number with the same first 6 digits — whatever
 * its ending — maps to the same key and shares the blockade.
 * Non-Ghana numbers key on their first 6 digits.
 */
export function phoneBlockadePrefix(phone: string): string {
  const d = phone.replace(/\D/g, "");
  if (d.startsWith("233") && d.length === 12) return d.slice(0, 8);
  return d.slice(0, 6);
}

const probeCache = new WeakMap<object, Promise<boolean>>();

function tableReady(sql: any): Promise<boolean> {
  let p = probeCache.get(sql as object);
  if (!p) {
    p = (async () => {
      try {
        const rows = (await sql`
          SELECT 1 AS ok FROM information_schema.tables
          WHERE table_name = 'phone_initiation_guards' LIMIT 1
        `) as Array<{ ok: number }>;
        return rows.length > 0;
      } catch {
        return false;
      }
    })();
    probeCache.set(sql as object, p);
  }
  return p;
}

/** The active block for a number, or null when it may initiate. */
export async function getPhoneBlock(sql: any, phone: string): Promise<PhoneBlockInfo | null> {
  if (!sql || !(await tableReady(sql))) return null;
  try {
    const key = phoneBlockadePrefix(phone);
    const rows = (await sql`
      SELECT offences, blocked_until FROM phone_initiation_guards WHERE phone = ${key}
    `) as Array<{ offences: number; blocked_until: string | Date | null }>;
    const row = rows[0];
    if (!row?.blocked_until) return null;
    const until = row.blocked_until instanceof Date ? row.blocked_until : new Date(row.blocked_until);
    if (until.getTime() <= Date.now()) return null;
    return {
      phone,
      offences: Number(row.offences ?? 0),
      hours: Number(row.offences ?? 0) <= 1 ? FIRST_BLOCK_HOURS : REPEAT_BLOCK_HOURS,
      blockedUntil: until,
    };
  } catch {
    return null;
  }
}

/**
 * The one strike mechanic behind every failure source (a refused
 * initiation, a charge that resolved failed/expired): bump the
 * prefix's streak, and on crossing FAIL_LIMIT impose the blockade
 * (1h first offence, 24h after) and restart the streak. Returns the
 * block info when THIS strike triggered the blockade, else null.
 * Never throws.
 */
async function recordFailureStrike(
  sql: any,
  phone: string,
  notify?: (info: PhoneBlockInfo) => Promise<void> | void,
): Promise<PhoneBlockInfo | null> {
  if (!sql || !(await tableReady(sql))) return null;
  try {
    const key = phoneBlockadePrefix(phone);
    const rows = (await sql`
      INSERT INTO phone_initiation_guards (phone, consecutive_failures, offences, updated_at)
      VALUES (${key}, 1, 0, NOW())
      ON CONFLICT (phone) DO UPDATE
        SET consecutive_failures = phone_initiation_guards.consecutive_failures + 1,
            updated_at = NOW()
      RETURNING consecutive_failures, offences, blocked_until
    `) as Array<{ consecutive_failures: number; offences: number; blocked_until: string | Date | null }>;
    const row = rows[0];
    if (!row) return null;

    const alreadyBlocked =
      row.blocked_until != null &&
      (row.blocked_until instanceof Date ? row.blocked_until : new Date(row.blocked_until)).getTime() > Date.now();
    if (Number(row.consecutive_failures) < FAIL_LIMIT || alreadyBlocked) return null;

    // Threshold crossed: impose the blockade and restart the streak.
    // The interval is a bound parameter, never string-built SQL.
    const newOffences = Number(row.offences) + 1;
    const blockHours = newOffences <= 1 ? FIRST_BLOCK_HOURS : REPEAT_BLOCK_HOURS;
    const intervalText = `${blockHours} hour${blockHours === 1 ? '' : 's'}`;
    const updated = (await sql`
      UPDATE phone_initiation_guards
      SET offences = offences + 1,
          consecutive_failures = 0,
          blocked_until = NOW() + (${intervalText}::interval),
          updated_at = NOW()
      WHERE phone = ${key}
      RETURNING offences, blocked_until
    `) as Array<{ offences: number; blocked_until: string | Date }>;
    const u = updated[0];
    if (!u) return null;
    const info: PhoneBlockInfo = {
      phone,
      offences: Number(u.offences),
      hours: Number(u.offences) <= 1 ? FIRST_BLOCK_HOURS : REPEAT_BLOCK_HOURS,
      blockedUntil: u.blocked_until instanceof Date ? u.blocked_until : new Date(u.blocked_until),
    };
    if (notify) {
      try {
        await notify(info);
      } catch {
        // The block stands even if the alert could not be written.
      }
    }
    return info;
  } catch {
    return null;
  }
}

/**
 * Record one failed initiation (the provider refused the
 * initiateCollection call). Same strike mechanics as every other
 * failure source — see recordFailureStrike.
 */
export async function recordInitiationFailure(
  sql: any,
  phone: string,
  notify?: (info: PhoneBlockInfo) => Promise<void> | void,
): Promise<PhoneBlockInfo | null> {
  return recordFailureStrike(sql, phone, notify);
}

/**
 * Record one charge that was accepted and then resolved FAILED or
 * EXPIRED (owner decision, 2026-10-17 — see the module header).
 * Identical strike mechanics to a refused initiation.
 */
export async function recordChargeFailure(
  sql: any,
  phone: string,
  notify?: (info: PhoneBlockInfo) => Promise<void> | void,
): Promise<PhoneBlockInfo | null> {
  return recordFailureStrike(sql, phone, notify);
}

/* ── In-flight wait period (owner decision, 2026-10-09) ──────────────────
 * While a payment for a number is still going (its intent has not reached
 * a terminal state), a NEW initiation for the same number must wait: the
 * customer can try again IN_FLIGHT_WINDOW_MINUTES after the in-flight
 * attempt started — or immediately once it resolves, since a resolved
 * intent no longer matches the lookup. This stops customers stacking
 * prompt on prompt (and risking a double debit) when a network is slow
 * to answer. Reads payment_intents directly (core schema — no migration
 * needed); the partial index in migration 022 keeps the lookup cheap.
 * Fails OPEN like everything else in this module.
 *
 * WINDOW = PROMPT LIFE (owner fix, 2026-10-20): the window was 10
 * minutes while a telco prompt stays approvable for a full hour (the
 * status poller only expires a requires_action charge at 60 minutes).
 * Every retry inside minutes 10–60 therefore minted a SIBLING prompt
 * for the same payment, and a customer who approved the wrong one paid
 * a charge that had already been given up on. The window now matches
 * the prompt's life exactly: while any prompt for the number can still
 * be approved, no new initiation starts — the caller is told WHICH
 * intent is in flight so it can reattach the customer to it instead.
 *
 * REVERTED TO 10 MINUTES (owner order, 2026-11-10): a customer
 * staring at "try again in about 53 minutes" on a betting site
 * cannot wait an hour. The Oct-20 hole is BACK, deliberately: the
 * prompt stays approvable for 60 minutes, so a retry in minutes
 * 10–60 mints a sibling prompt and a customer who approves both
 * pays twice. Do NOT "fix" this back to 60 without the owner's
 * word — the 60-minute value is the safe one, and this 10 is his
 * explicit call.
 */
export const IN_FLIGHT_WINDOW_MINUTES = 10;

export interface InFlightInfo {
  retryAt: Date;
  retryAfterSeconds: number;
  /** Public id (pi_…) of the intent holding the number. */
  intentPublicId: string;
  /** That intent's current (non-terminal) status. */
  intentStatus: string;
  /** Merchant that owns the in-flight intent. */
  intentMerchantId: string;
  /** The in-flight intent's checkout client secret (cs_…). */
  intentClientSecret: string | null;
}

/** The in-flight payment blocking this number, or null when it may initiate. */
export async function getInFlightInitiation(sql: any, phone: string): Promise<InFlightInfo | null> {
  if (!sql) return null;
  try {
    // customer_msisdn is stored exactly as the merchant sent it (024…,
    // +233…, 233…), so numbers are matched on their last 9 digits.
    const suffix9 = phone.replace(/\D/g, '').slice(-9);
    if (suffix9.length < 9) return null;
    const rows = (await sql`
      SELECT public_id, status, merchant_id, client_secret, created_at FROM payment_intents
      WHERE status IN ('created', 'requires_action', 'processing', 'unknown', 'manual_review')
        AND customer_msisdn IS NOT NULL
        AND RIGHT(REGEXP_REPLACE(customer_msisdn, '[^0-9]', '', 'g'), 9) = ${suffix9}
        AND created_at > NOW() - INTERVAL '1 minute' * ${IN_FLIGHT_WINDOW_MINUTES}
      ORDER BY created_at DESC
      LIMIT 1
    `) as Array<{
      public_id: string;
      status: string;
      merchant_id: string;
      client_secret: string | null;
      created_at: string | Date;
    }>;
    const row = rows[0];
    if (!row) return null;
    const started = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
    const retryAt = new Date(started.getTime() + IN_FLIGHT_WINDOW_MINUTES * 60_000);
    const retryAfterSeconds = Math.ceil((retryAt.getTime() - Date.now()) / 1000);
    if (retryAfterSeconds <= 0) return null;
    return {
      retryAt,
      retryAfterSeconds,
      intentPublicId: row.public_id,
      intentStatus: row.status,
      intentMerchantId: row.merchant_id,
      intentClientSecret: row.client_secret ?? null,
    };
  } catch {
    return null;
  }
}

/** A successful initiation clears the failure streak. Never throws. */
export async function recordInitiationSuccess(sql: any, phone: string): Promise<void> {
  if (!sql || !(await tableReady(sql))) return;
  try {
    const key = phoneBlockadePrefix(phone);
    await sql`
      UPDATE phone_initiation_guards
      SET consecutive_failures = 0, updated_at = NOW()
      WHERE phone = ${key}
    `;
  } catch {
    // Best-effort — see the module contract.
  }
}

/**
 * A charge that resolved SUCCEEDED clears the prefix's failure
 * streak (owner decision, 2026-10-17: settled success is now the
 * ONLY reset — an accepted initiation no longer clears the streak,
 * because the enumeration probes were all accepted). Never throws.
 */
export async function recordChargeSuccess(sql: any, phone: string): Promise<void> {
  return recordInitiationSuccess(sql, phone);
}

export type ChargeResolutionStatus = 'succeeded' | 'failed' | 'expired';

/**
 * Feed one terminal charge resolution into the guard (owner
 * decision, 2026-10-17). Called by the worker's finalisation paths
 * (status poller + callback worker) through the onChargeResolved
 * dep wired in the process entry points. Looks the customer number
 * up from the charge's intent, then: SUCCEEDED resets the prefix's
 * streak; FAILED / EXPIRED record a strike, notifying the charge's
 * merchant when the strike lands a blockade. Best-effort
 * throughout — a guard hiccup must never break settlement.
 */
export async function recordChargeResolution(
  sql: any,
  chargeId: string,
  merchantId: string,
  status: ChargeResolutionStatus,
  notifyMerchant?: (merchantId: string, info: PhoneBlockInfo) => Promise<void> | void,
): Promise<void> {
  if (!sql) return;
  try {
    const rows = (await sql`
      SELECT pi.customer_msisdn AS msisdn
      FROM charges c
      JOIN payment_intents pi ON pi.id = c.intent_id
      WHERE c.id = ${chargeId}::uuid
      LIMIT 1
    `) as Array<{ msisdn: string | null }>;
    const phone = normaliseGhPhone(rows[0]?.msisdn);
    if (!phone) return;
    if (status === 'succeeded') {
      await recordChargeSuccess(sql, phone);
      return;
    }
    await recordChargeFailure(sql, phone, async (info) => {
      if (notifyMerchant) await notifyMerchant(merchantId, info);
    });
  } catch {
    // Best-effort — see the module contract.
  }
}

/**
 * The onChargeResolved dep the worker finalisation paths expect,
 * pre-wired with the merchant notification (the charge's merchant
 * learns their customer's number range was blockaded, mirroring the
 * initiation-refusal alert in server.ts). Both process entry points
 * (the API's main and the standalone worker's main) build it from
 * their sql handle and pass it into startEmbeddedWorker.
 */
export function makeChargeResolutionHandler(
  sql: any,
  log?: (level: 'warn' | 'info', msg: string, fields?: Record<string, unknown>) => void,
): (charge: { id: string; merchantId: string }, status: ChargeResolutionStatus) => Promise<void> {
  return async (charge, status) => {
    await recordChargeResolution(sql, charge.id, charge.merchantId, status, async (merchantId, info) => {
      await insertMerchantNotification(sql, {
        merchantId,
        kind: 'number_blocked',
        title: 'Phone number blocked from payment requests',
        body: `The number ${info.phone} was blocked for ${info.hours} hour${info.hours === 1 ? '' : 's'} after ${FAIL_LIMIT} failed payments in a row. Numbers sharing its first digits cannot start new payments until the block lifts.`,
      });
      log?.('warn', 'phone number blockaded after repeated failed payments', {
        phone: info.phone,
        offences: info.offences,
        hours: info.hours,
        merchantId,
      });
    });
  };
}
