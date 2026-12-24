/**
 * Ledger repository, built for Neon's HTTP transport.
 *
 * THE CONSTRAINT THAT SHAPED THIS FILE
 *
 * Neon's HTTP driver supports transactions, but they are non-interactive: you
 * hand `sql.transaction()` an array of statements and they run together, and
 * you cannot read a result partway through to feed the next statement. The
 * obvious ledger write — insert the entry, read back its id, insert postings
 * against that id — needs exactly that mid-transaction read, so it forces you
 * onto WebSockets and a connection handshake per write.
 *
 * The fix is to generate the entry UUID on our side. Then every statement is
 * known up front, the whole entry goes in ONE round trip over HTTP, and it is
 * still a single atomic transaction with the deferred balance check firing at
 * COMMIT.
 *
 * IDEMPOTENCY WITHOUT A BRANCH
 *
 * The entry insert is `ON CONFLICT (idempotency_key) DO NOTHING`. If the key
 * already exists, our client-generated id is never written — so the posting
 * inserts, which are guarded by `WHERE EXISTS (SELECT 1 FROM journal_entries
 * WHERE id = <our id>)`, match zero rows and insert nothing.
 *
 * That is the whole replay protection, and it needs no branching, no read
 * before write, and no application-level lock. A webhook delivered five times
 * writes one entry and four no-ops.
 */

import { randomUUID } from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import {
  validateEntry,
  specFor,
  type JournalEntryInput,
  type PostingInput,
  type AccountRef,
} from '@primemarketpay/ledger';

export interface WriteResult {
  readonly entryId: string;
  /** false when the idempotency key already existed — a replay, not an error. */
  readonly written: boolean;
  readonly postingCount: number;
}

export class LedgerRepo {
  constructor(private readonly sql: NeonQueryFunction<false, false>) {}

  /**
   * Write one journal entry atomically.
   *
   * Validates in application code first so the error names the business event,
   * then relies on the database's deferred constraint trigger as the real
   * guarantee. Both matter: the first gives a good message, the second is what
   * actually holds when someone writes a migration script at 2am.
   */
  async writeEntry(entry: JournalEntryInput): Promise<WriteResult> {
    validateEntry(entry);

    const entryId = randomUUID();
    const sql = this.sql;

    // Accounts must exist before postings can reference them. Upserting them
    // inside the same transaction means a first-ever posting to a new merchant
    // does not need a separate provisioning step — the account is created on
    // first use, which is the only moment we reliably know it is needed.
    const accountStatements = uniqueAccounts(entry.postings).map((ref) => {
      const spec = specFor(ref.code);
      return sql`
        INSERT INTO ledger_accounts (id, merchant_id, code, scope, type, currency, mode, allow_negative)
        VALUES (
          ${randomUUID()}::uuid,
          ${ref.merchantId ?? null}::uuid,
          ${ref.code},
          ${ref.scope ?? ''},
          ${spec.type}::account_type,
          ${ref.currency},
          ${ref.mode}::api_mode,
          ${spec.allowNegative}
        )
        ON CONFLICT DO NOTHING
      `;
    });

    const entryStatement = sql`
      INSERT INTO journal_entries (id, idempotency_key, description, occurred_at, mode, metadata)
      VALUES (
        ${entryId}::uuid,
        ${entry.idempotencyKey},
        ${entry.description},
        ${entry.occurredAt.toISOString()}::timestamptz,
        ${entry.mode}::api_mode,
        ${JSON.stringify(entry.metadata ?? {})}::jsonb
      )
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id
    `;

    // Amounts cross the wire as strings. A bigint of 5_000_000_00 is well
    // inside Number's safe range today, but the moment someone processes a
    // large-value B2B settlement it would not be, and a silently rounded
    // posting is the worst possible bug in this file.
    const postingStatements = entry.postings.map(
      (p) => sql`
        INSERT INTO postings (entry_id, account_id, direction, amount_minor, currency)
        SELECT
          ${entryId}::uuid,
          a.id,
          ${p.direction}::posting_direction,
          ${p.amount.toString()}::bigint,
          ${p.account.currency}
        FROM ledger_accounts a
        WHERE a.code = ${p.account.code}
          AND a.scope = ${p.account.scope ?? ''}
          AND a.currency = ${p.account.currency}
          AND a.mode = ${p.account.mode}::api_mode
          AND a.merchant_id IS NOT DISTINCT FROM ${p.account.merchantId ?? null}::uuid
          AND EXISTS (SELECT 1 FROM journal_entries je WHERE je.id = ${entryId}::uuid)
      `,
    );

    const results = await sql.transaction([...accountStatements, entryStatement, ...postingStatements]);

    // The entry statement's result: one row if we wrote it, zero on a replay.
    const entryResult = results[accountStatements.length] as unknown as Array<{ id: string }>;
    const written = Array.isArray(entryResult) && entryResult.length > 0;

    return {
      entryId: written ? entryId : '',
      written,
      postingCount: written ? entry.postings.length : 0,
    };
  }

  /**
   * Current balance of one account, from the maintained cache.
   * Returns 0n for an account that has never been posted to.
   */
  async balance(ref: AccountRef): Promise<bigint> {
    const rows = (await this.sql`
      SELECT b.balance_minor
      FROM account_balances b
      JOIN ledger_accounts a ON a.id = b.account_id
      WHERE a.code = ${ref.code}
        AND a.scope = ${ref.scope ?? ''}
        AND a.currency = ${ref.currency}
        AND a.mode = ${ref.mode}::api_mode
        AND a.merchant_id IS NOT DISTINCT FROM ${ref.merchantId ?? null}::uuid
    `) as unknown as Array<{ balance_minor: string }>;

    return rows.length ? BigInt(rows[0].balance_minor) : 0n;
  }

  /**
   * Re-derive a balance from the postings themselves, ignoring the cache.
   *
   * The nightly reconciliation compares this against `balance()`. If they ever
   * disagree, the postings are the truth and the cache is wrong — the cache is
   * an optimisation, the postings are the ledger.
   */
  async derivedBalance(ref: AccountRef): Promise<bigint> {
    const spec = specFor(ref.code);
    const normalIsDebit = spec.type === 'asset' || spec.type === 'expense';

    const rows = (await this.sql`
      SELECT COALESCE(SUM(
        CASE WHEN (p.direction = 'debit') = ${normalIsDebit}
             THEN p.amount_minor ELSE -p.amount_minor END
      ), 0)::text AS derived
      FROM postings p
      JOIN ledger_accounts a ON a.id = p.account_id
      WHERE a.code = ${ref.code}
        AND a.scope = ${ref.scope ?? ''}
        AND a.currency = ${ref.currency}
        AND a.mode = ${ref.mode}::api_mode
        AND a.merchant_id IS NOT DISTINCT FROM ${ref.merchantId ?? null}::uuid
    `) as unknown as Array<{ derived: string }>;

    return BigInt(rows[0]?.derived ?? '0');
  }

  /**
   * Trial balance. Must be exactly zero.
   *
   * Run this at the end of every reconciliation. A non-zero result means
   * something wrote to this database outside the posting path, and every
   * downstream number is suspect until you find it.
   */
  async trialBalance(mode: 'test' | 'live'): Promise<Array<{ currency: string; imbalanceMinor: bigint }>> {
    const rows = (await this.sql`
      SELECT currency, imbalance_minor::text AS imbalance
      FROM trial_balance
      WHERE mode = ${mode}::api_mode
    `) as unknown as Array<{ currency: string; imbalance: string }>;

    return rows.map((r) => ({ currency: r.currency, imbalanceMinor: BigInt(r.imbalance) }));
  }

  /** Has this business event already been recorded? For debugging replays. */
  async entryExists(idempotencyKey: string): Promise<boolean> {
    const rows = (await this.sql`
      SELECT 1 FROM journal_entries WHERE idempotency_key = ${idempotencyKey} LIMIT 1
    `) as unknown as unknown[];
    return rows.length > 0;
  }

  /** Statement lines for a merchant, newest first. */
  async statement(merchantId: string, mode: 'test' | 'live', limit = 100): Promise<
    Array<{ entryId: string; description: string; occurredAt: string; direction: string; amountMinor: bigint; accountCode: string }>
  > {
    const rows = (await this.sql`
      SELECT je.id AS entry_id, je.description, je.occurred_at, p.direction,
             p.amount_minor::text AS amount, a.code AS account_code
      FROM postings p
      JOIN journal_entries je ON je.id = p.entry_id
      JOIN ledger_accounts a ON a.id = p.account_id
      WHERE a.merchant_id = ${merchantId}::uuid AND a.mode = ${mode}::api_mode
      ORDER BY je.occurred_at DESC, p.id DESC
      LIMIT ${limit}
    `) as unknown as Array<{ entry_id: string; description: string; occurred_at: string; direction: string; amount: string; account_code: string }>;

    return rows.map((r) => ({
      entryId: r.entry_id,
      description: r.description,
      occurredAt: r.occurred_at,
      direction: r.direction,
      amountMinor: BigInt(r.amount),
      accountCode: r.account_code,
    }));
  }
}

function uniqueAccounts(postings: readonly PostingInput[]): AccountRef[] {
  const byKey = new Map<string, AccountRef>();
  for (const p of postings) {
    const k = `${p.account.code}:${p.account.scope ?? ''}:${p.account.merchantId ?? ''}:${p.account.currency}:${p.account.mode}`;
    if (!byKey.has(k)) byKey.set(k, p.account);
  }
  return [...byKey.values()];
}
