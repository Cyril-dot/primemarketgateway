/**
 * Journal entry construction and validation.
 *
 * The database enforces the balance invariant as a last line of defence. This
 * file enforces it first, so that a bad entry fails with a message naming the
 * business event rather than a Postgres exception naming a UUID.
 */

import { accountKey, balanceDelta, specFor, type AccountRef, type Currency, type Direction, type Mode } from './accounts.js';

export interface PostingInput {
  readonly account: AccountRef;
  readonly direction: Direction;
  /** Pesewas, strictly positive. Direction carries the sign. */
  readonly amount: bigint;
}

export interface JournalEntryInput {
  /**
   * Derived from the business event: 'collection_succeeded:chg_01HXYZ'.
   *
   * This is the whole idempotency story. A replayed webhook, a retried job and
   * a double-clicked admin button all produce the same key, and the unique
   * index rejects the second insert. Never put a timestamp or a random value in
   * here — that turns the guarantee off without any error to tell you.
   */
  readonly idempotencyKey: string;
  readonly description: string;
  readonly occurredAt: Date;
  readonly mode: Mode;
  readonly postings: readonly PostingInput[];
  readonly metadata?: Readonly<Record<string, string>>;
}

export class LedgerError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

/**
 * Validate an entry before it touches the database.
 *
 * Checks, in the order that produces the most useful error:
 *   1. at least two postings
 *   2. every amount strictly positive
 *   3. one currency per entry
 *   4. debits equal credits
 *   5. no account appears twice in the same direction
 */
export function validateEntry(entry: JournalEntryInput): void {
  if (entry.postings.length < 2) {
    throw new LedgerError('too_few_postings', `Entry "${entry.idempotencyKey}" has ${entry.postings.length} posting(s); double-entry needs at least 2.`);
  }

  if (!entry.idempotencyKey.trim()) {
    throw new LedgerError('missing_idempotency_key', 'Every journal entry needs an idempotency key derived from its business event.');
  }

  const currencies = new Set<Currency>();
  let debits = 0n;
  let credits = 0n;
  const seen = new Set<string>();

  for (const p of entry.postings) {
    if (p.amount <= 0n) {
      throw new LedgerError(
        'non_positive_amount',
        `Posting to ${p.account.code} has amount ${p.amount}. Amounts are always positive — use direction to express sign.`,
      );
    }

    // Throws if a per-merchant account is missing its merchantId, or vice versa.
    const key = accountKey(p.account);
    const dedupe = `${key}:${p.direction}`;
    if (seen.has(dedupe)) {
      throw new LedgerError(
        'duplicate_posting',
        `Entry "${entry.idempotencyKey}" posts to ${p.account.code} as ${p.direction} twice. Combine them into one posting so the amount is legible.`,
      );
    }
    seen.add(dedupe);

    currencies.add(p.account.currency);
    if (p.direction === 'debit') debits += p.amount;
    else credits += p.amount;
  }

  if (currencies.size > 1) {
    throw new LedgerError('mixed_currency', `Entry "${entry.idempotencyKey}" mixes currencies: ${[...currencies].join(', ')}. Cross-currency needs an explicit FX account.`);
  }

  if (debits !== credits) {
    throw new LedgerError(
      'unbalanced',
      `Entry "${entry.idempotencyKey}" does not balance: debits ${debits} ≠ credits ${credits} (difference ${debits - credits} pesewas).`,
    );
  }
}

/** Total value of a validated entry — the debit side, which equals the credit side. */
export function entryTotal(entry: JournalEntryInput): bigint {
  return entry.postings.filter((p) => p.direction === 'debit').reduce((sum, p) => sum + p.amount, 0n);
}

/** Signed effect on each account, for tests and for previewing an entry in an admin UI. */
export function balanceEffects(entry: JournalEntryInput): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const p of entry.postings) {
    const key = accountKey(p.account);
    const spec = specFor(p.account.code);
    out.set(key, (out.get(key) ?? 0n) + balanceDelta(spec.type, p.direction, p.amount));
  }
  return out;
}

/**
 * Reverse an entry.
 *
 * Corrections are never edits. Every posting flips direction, the original
 * amounts are preserved exactly, and both entries stay in the history — so the
 * audit trail shows the mistake AND the fix, which is what a regulator or a
 * disputing merchant actually needs to see.
 */
export function reverseEntry(original: JournalEntryInput, reason: string, occurredAt = new Date()): JournalEntryInput {
  return {
    idempotencyKey: `reversal:${original.idempotencyKey}`,
    description: `Reversal of "${original.description}" — ${reason}`,
    occurredAt,
    mode: original.mode,
    postings: original.postings.map((p) => ({
      account: p.account,
      direction: p.direction === 'debit' ? ('credit' as const) : ('debit' as const),
      amount: p.amount,
    })),
    metadata: { ...original.metadata, reversalReason: reason, reversalOf: original.idempotencyKey },
  };
}
