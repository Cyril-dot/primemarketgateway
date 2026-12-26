import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readCookie, hashToken, MERCHANT_COOKIE, mintApiKey } from "@primemarketpay/identity";
import type { SessionRepo, IdentityRepo, Vault, DispatchablePayout } from "@primemarketpay/db";
import { calculatePayoutSplit, resolveWithdrawalCommissionBps, getCommissionRates, getMerchantCustomerFeeBps, LedgerRepo, presentPayoutStatus, getPaystackToggles, payoutBuckets, payoutEligibleAt, todayCollectedMinor } from "@primemarketpay/db";
import { payoutAccountMove } from "@primemarketpay/ledger";
import { handleWebhookEndpointRoutes } from "./me-webhooks.js";
import { handlePaymentLinkMeRoutes } from "./me-payment-links.js";
import { resolveMode } from "./main.js";

/**
 * The dashboard's own API.
 *
 * WHY THIS IS SEPARATE FROM /v1/payment_intents
 *
 * Those endpoints are the MERCHANT'S integration surface,
 * authenticated by a secret key held on their server. These are
 * the DASHBOARD'S, authenticated by a session cookie held in a
 * browser.
 *
 * Keeping them apart matters: a browser must never hold a secret
 * key, and a session cookie must never be able to create charges
 * on someone's behalf without them looking at the screen. Mixing
 * the two auth models on one route is how a CSRF turns into a
 * payment.
 *
 * Everything here is scoped by the merchant on the SESSION. No
 * route takes a merchant id from the caller, so there is no
 * parameter to tamper with.
 */

/** Destination check for a Paystack disbursement (account resolve). */
export interface AccountLookupInput {
  channel: 'mobile_money' | 'bank_transfer';
  msisdn?: string;
  network?: 'MTN' | 'TELECEL' | 'AIRTELTIGO';
  bankCode?: string;
  accountNumber?: string;
}

export type AccountLookupResult =
  | { ok: true; accountName: string }
  | { ok: false; message: string; reason?: 'no_account' | 'no_name' | 'unavailable' };

export interface MeDeps {
  readonly sessions: SessionRepo;
  readonly identity: IdentityRepo;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql: any;
  /**
   * Needed to seal webhook signing secrets. Optional because a deployment
   * without CREDENTIAL_VAULT_KEY still runs — webhook routes return 501
   * rather than the whole dashboard failing to boot.
   */
  readonly vault?: Vault;
  /**
   * One-shot payout dispatch, wired in main.ts to the worker's
   * embedded dispatcher. A disbursement executes through Paystack
   * the moment it is requested; when the hook is absent, the
   * worker's sweep dispatches instead.
   */
  readonly dispatchPayoutNow?: (payout: DispatchablePayout) => Promise<void>;
  /**
   * Per-request payout-capability lookup over the live provider
   * map, wired in main.ts. Paystack is the only gateway, so this
   * answers whether Paystack is registered and can send payouts.
   * Absent → disbursements refuse plainly (never substituted).
   */
  readonly providerCanSendPayouts?: (key: string) => boolean;
  /**
   * Account-name lookup for Paystack disbursements, ADVISORY-ONLY:
   * the disburse endpoint asks Paystack to resolve the
   * destination's name and logs the outcome, but a missing name
   * NEVER refuses the payout — the disbursement itself is the
   * final check. Wired in main.ts from the registered Paystack
   * adapter; undefined while Paystack is unregistered, and the
   * endpoint proceeds with the supplied name then.
   */
  readonly lookupAccountName?: (input: AccountLookupInput) => Promise<AccountLookupResult>;
  readonly log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

export async function handleMeRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: MeDeps,
): Promise<boolean> {
  if (!path.startsWith("/v1/me")) return false;

  const token = readCookie(req.headers.cookie, MERCHANT_COOKIE);
  const subject = token ? await deps.sessions.resolve(hashToken(token)) : null;

  // A valid session is a valid session. Whether a merchant exists yet
  // is a question of AUTHORISATION, handled below, not authentication.
  //
  // This guard used to also require a merchant, which meant a freshly
  // registered user got 401 from every dashboard call and was bounced
  // back to a login page they had just successfully used.
  if (!subject || subject.kind !== "merchant") {
    return send(res, 401, { error: { code: "not_authenticated", message: "Sign in to continue." } });
  }
  void deps.sessions.touch(hashToken(token!));

  // A user without a merchant is valid: they signed up but have not
  // applied yet. Only /v1/me answers for them; everything else needs
  // a merchant to scope to.
  const merchantId = subject.merchantId;
  if (!merchantId && path !== "/v1/me") {
    return send(res, 403, {
      error: {
        code: "no_merchant",
        message: "Apply to become a merchant before using this.",
      },
    });
  }

  /* ---------------- account + balances ---------------- */
  if (req.method === "GET" && path === "/v1/me") {
    if (!merchantId) {
      const [app] = (await deps.sql`
        SELECT public_id, status, review_due_at, more_info_request, decision_note FROM merchant_applications
        WHERE user_id = ${subject.userId}::uuid ORDER BY created_at DESC LIMIT 1
      `) as Array<Record<string, string | null>>;

      return send(res, 200, {
        merchant: null,
        application: app ?? null,
        balances: { payableMinor: "0", reserveMinor: "0", payoutMinor: "0" },
        counts: { succeeded: 0, failed: 0, unresolved: 0, total: 0 },
      });
    }

    const [merchant] = (await deps.sql`
      SELECT public_id, legal_name, trading_name, business_reg_number, tin, country,
             status, rolling_reserve_bps, settlement_delay_days,
             daily_volume_cap_minor::text AS daily_cap, per_txn_max_minor::text AS per_txn,
             kyb_reject_reason, suspended_reason
      FROM merchants WHERE id = ${merchantId}::uuid
    `) as Array<Record<string, string | null>>;

    const [user] = (await deps.sql`
      SELECT email, full_name, phone, role
      FROM merchant_users WHERE id = ${subject.userId}::uuid
    `) as Array<Record<string, string | null>>;

    // Balances come from the ledger, never from a running total on
    // the merchant row. The ledger is the only thing that can be
    // proven correct.
    //
    // 2026 Nigeria expansion: grouped by currency as well as code. Before
    // this fix, a merchant taking both GHS and NGN payments would have
    // had their balances silently summed together into one meaningless
    // number — ledger_accounts rows are looked up by merchant_id + code,
    // with no currency in that lookup, so a GHS 100 balance and an NGN
    // 100 balance would both land under the same 'merchant_payable' key.
    // Grouping by currency here is what actually prevents that.
    const balances = (await deps.sql`
      SELECT la.code, la.currency, COALESCE(ab.balance_minor, 0)::text AS balance
      FROM ledger_accounts la
      LEFT JOIN account_balances ab ON ab.account_id = la.id
      WHERE la.merchant_id = ${merchantId}::uuid
        AND la.mode = ${resolveMode()}::api_mode
    `) as Array<{ code: string; currency: string; balance: string }>;

    const byCurrency: Record<string, { payableMinor: string; reserveMinor: string; payoutMinor: string }> = {};
    for (const b of balances) {
      byCurrency[b.currency] ??= { payableMinor: "0", reserveMinor: "0", payoutMinor: "0" };
      if (b.code === "merchant_payable") byCurrency[b.currency].payableMinor = b.balance;
      if (b.code === "merchant_reserve") byCurrency[b.currency].reserveMinor = b.balance;
      if (b.code === "merchant_payout") byCurrency[b.currency].payoutMinor = b.balance;
    }
    // GHS always present in the response even at zero, since every
    // existing merchant and every dashboard screen assumes it exists.
    byCurrency.GHS ??= { payableMinor: "0", reserveMinor: "0", payoutMinor: "0" };

    // Next-day payout rule (owner order, 2026-12-26): today's
    // collections open tomorrow (Accra), and every payout needs
    // admin authorization. Buckets separate what can be paid now
    // from what opens tomorrow and what is already processing.
    const now = new Date();
    const [todayCollected, payoutSums] = await Promise.all([
      todayCollectedMinor(deps.sql, merchantId!, resolveMode(), "GHS", now),
      deps.sql`
        SELECT
          COALESCE(SUM(amount_minor) FILTER (WHERE status IN ('awaiting_code'::payout_status, 'requested'::payout_status, 'pending_approval'::payout_status, 'approved'::payout_status)), 0)::text AS reserved,
          COALESCE(SUM(amount_minor) FILTER (WHERE status IN ('approved'::payout_status, 'processing'::payout_status, 'unknown'::payout_status)), 0)::text AS processing
        FROM payouts
        WHERE merchant_id = ${merchantId}::uuid AND mode = ${resolveMode()}::api_mode
      ` as Promise<Array<{ reserved: string; processing: string }>>,
    ]);
    const buckets = payoutBuckets({
      payableMinor: BigInt(byCurrency.GHS.payableMinor),
      payoutMinor: BigInt(byCurrency.GHS.payoutMinor),
      todayCollectedMinor: todayCollected,
      reservedMinor: BigInt(payoutSums[0]?.reserved ?? "0"),
      processingMinor: BigInt(payoutSums[0]?.processing ?? "0"),
      now,
    });

    const [counts] = (await deps.sql`
      SELECT
        count(*) FILTER (WHERE status = 'succeeded')                  AS succeeded,
        count(*) FILTER (WHERE status = 'failed')                     AS failed,
        count(*) FILTER (WHERE status IN ('unknown','manual_review')) AS unresolved,
        count(*)                                                      AS total
      FROM charges WHERE merchant_id = ${merchantId}::uuid
    `) as Array<Record<string, string>>;

    return send(res, 200, {
      merchant: {
        id: merchant.public_id,
        name: merchant.legal_name,
        tradingName: merchant.trading_name,
        businessRegNumber: merchant.business_reg_number,
        tin: merchant.tin,
        country: merchant.country,
        status: merchant.status,
        reserveBps: Number(merchant.rolling_reserve_bps ?? 0),
        settlementDays: Number(merchant.settlement_delay_days ?? 1),
        rejectReason: merchant.kyb_reject_reason,
        suspendedReason: merchant.suspended_reason,
      },
      user: user
        ? { email: user.email, fullName: user.full_name, phone: user.phone, role: user.role }
        : null,
      // Kept for backward compatibility with existing dashboard code that
      // reads balances.payableMinor directly — always reflects GHS.
      // New code should read balancesByCurrency instead.
      balances: {
        payableMinor: byCurrency.GHS.payableMinor,
        reserveMinor: byCurrency.GHS.reserveMinor,
        payoutMinor: byCurrency.GHS.payoutMinor,
      },
      balancesByCurrency: byCurrency,
      payoutEligibility: {
        availableMinor: buckets.availableMinor.toString(),
        pendingOpensTomorrowMinor: buckets.pendingOpensTomorrowMinor.toString(),
        processingMinor: buckets.processingMinor.toString(),
        opensAt: buckets.opensAt.toISOString(),
        rule: "Payouts are next day and need admin authorization.",
      },
      counts: {
        succeeded: Number(counts.succeeded),
        failed: Number(counts.failed),
        unresolved: Number(counts.unresolved),
        total: Number(counts.total),
      },
    });
  }

  /* ---------------- profile — merchant-editable details ---------------- */
  //
  // The merchant's own details, editable from the dashboard account
  // page: the person's name and phone (merchant_users) and the
  // business identity fields (merchants). Business identity is
  // owner/admin territory; a person's own name and phone are theirs
  // on any role. The sign-in email is deliberately NOT editable
  // here — it is the login identity (globally unique), and changing
  // it belongs in a separate verified flow, not a settings form.
  if (req.method === "PATCH" && path === "/v1/me/profile") {
    const body = await readJson(req);

    const FIELDS = [
      { key: "full_name", scope: "user", max: 120, nullable: false },
      { key: "phone", scope: "user", max: 32, nullable: true },
      { key: "legal_name", scope: "business", max: 160, nullable: false },
      { key: "trading_name", scope: "business", max: 160, nullable: true },
      { key: "business_reg_number", scope: "business", max: 64, nullable: true },
      { key: "tin", scope: "business", max: 64, nullable: true },
    ] as const;

    const updates: Array<{ scope: string; key: string; value: string | null }> = [];
    for (const f of FIELDS) {
      const raw = body[f.key];
      if (raw === undefined) continue;
      if (typeof raw !== "string") {
        return send(res, 400, { error: { code: "invalid_profile", message: `${f.key} must be text.` } });
      }
      const v = raw.trim();
      if (v.length > f.max) {
        return send(res, 400, { error: { code: "invalid_profile", message: `${f.key} is too long (max ${f.max} characters).` } });
      }
      if (!v && !f.nullable) {
        return send(res, 400, { error: { code: "invalid_profile", message: `${f.key} cannot be empty.` } });
      }
      updates.push({ scope: f.scope, key: f.key, value: v === "" ? null : v });
    }
    if (updates.length === 0) {
      return send(res, 400, {
        error: { code: "empty_update", message: "Nothing to update — send at least one profile field." },
      });
    }
    if (updates.some((u) => u.scope === "business") && subject.role !== "owner" && subject.role !== "admin") {
      return send(res, 403, {
        error: { code: "profile_forbidden", message: "Only the account owner or an admin can change business details." },
      });
    }
    const phoneUpdate = updates.find((u) => u.key === "phone");
    if (phoneUpdate?.value && !/^[+0-9][0-9\s-]{6,31}$/.test(phoneUpdate.value)) {
      return send(res, 400, { error: { code: "invalid_profile", message: "phone does not look like a phone number." } });
    }

    // One explicit statement per field: column names are fixed here in
    // code (never taken from the request) and values are always bound
    // parameters, scoped to the session's own rows.
    const byKey = new Map(updates.map((u) => [u.key, u.value]));
    if (byKey.has("full_name")) {
      await deps.sql`UPDATE merchant_users SET full_name = ${byKey.get("full_name")} WHERE id = ${subject.userId}::uuid`;
    }
    if (byKey.has("phone")) {
      await deps.sql`UPDATE merchant_users SET phone = ${byKey.get("phone")} WHERE id = ${subject.userId}::uuid`;
    }
    if (byKey.has("legal_name")) {
      await deps.sql`UPDATE merchants SET legal_name = ${byKey.get("legal_name")} WHERE id = ${merchantId}::uuid`;
    }
    if (byKey.has("trading_name")) {
      await deps.sql`UPDATE merchants SET trading_name = ${byKey.get("trading_name")} WHERE id = ${merchantId}::uuid`;
    }
    if (byKey.has("business_reg_number")) {
      await deps.sql`UPDATE merchants SET business_reg_number = ${byKey.get("business_reg_number")} WHERE id = ${merchantId}::uuid`;
    }
    if (byKey.has("tin")) {
      await deps.sql`UPDATE merchants SET tin = ${byKey.get("tin")} WHERE id = ${merchantId}::uuid`;
    }

    deps.log("info", "merchant profile updated", { merchantId, fields: updates.map((u) => u.key) });

    const [merchant] = (await deps.sql`
      SELECT public_id, legal_name, trading_name, business_reg_number, tin, country, status
      FROM merchants WHERE id = ${merchantId}::uuid
    `) as Array<Record<string, string | null>>;
    const [user] = (await deps.sql`
      SELECT email, full_name, phone, role
      FROM merchant_users WHERE id = ${subject.userId}::uuid
    `) as Array<Record<string, string | null>>;

    return send(res, 200, {
      merchant: {
        id: merchant.public_id,
        name: merchant.legal_name,
        tradingName: merchant.trading_name,
        businessRegNumber: merchant.business_reg_number,
        tin: merchant.tin,
        country: merchant.country,
        status: merchant.status,
      },
      user: user
        ? { email: user.email, fullName: user.full_name, phone: user.phone, role: user.role }
        : null,
      message: "Your details are saved.",
    });
  }

  /* ---------------- payments ---------------- */
  /* ---------------- dashboard stats (for charts) ---------------- */
  //
  // Real daily aggregates, per currency, straight from the charges table —
  // not derived client-side from the capped 100-row /me/payments list,
  // which would silently under-report volume the moment a merchant has
  // done more than 100 transactions in the requested window. Building the
  // dashboard's chart in JS from a truncated list is the kind of bug that
  // looks fine in testing and quietly lies to a merchant in production.
  if (req.method === "GET" && path === "/v1/me/stats") {
    const url = new URL(req.url ?? "/", "http://x");
    const days = Math.min(Math.max(Number(url.searchParams.get("days") ?? 14), 1), 90);

    // Amounts are on the REQUESTED basis (owner order, 2026-10-16):
    // charges.amount_minor is the GROSSED amount the customer paid
    // (requested + the customer's 3%), and the merchant's volume is
    // the requested amount — the 3% is the customer's money, never
    // the merchant's income. On a settled charge akwapay_fee_minor
    // holds the booked customer fee (the pin), so requested =
    // amount − pin. (Charges from the brief 2026-10-15
    // merchant-bears window booked their 2% merchant-side, so
    // their requested basis reads 2% light — a closed historical
    // window, not worth a second column.)
    const daily = (await deps.sql`
      SELECT
        date_trunc('day', c.created_at)::date::text AS day,
        c.currency,
        COUNT(*) FILTER (WHERE c.status::text = 'succeeded')::int AS succeeded_count,
        COUNT(*) FILTER (WHERE c.status::text = 'failed')::int AS failed_count,
        COALESCE(SUM(c.amount_minor - COALESCE(c.akwapay_fee_minor, 0)) FILTER (WHERE c.status::text = 'succeeded'), 0)::text AS succeeded_minor
      FROM charges c
      WHERE c.merchant_id = ${merchantId}::uuid
        AND c.created_at >= NOW() - (${days}::text || ' days')::interval
      GROUP BY 1, 2
      ORDER BY 1 ASC
    `) as Array<{ day: string; currency: string; succeeded_count: number; failed_count: number; succeeded_minor: string }>;

    const methodBreakdown = (await deps.sql`
      SELECT
        i.method,
        c.currency,
        COUNT(*) FILTER (WHERE c.status::text = 'succeeded')::int AS count,
        COALESCE(SUM(c.amount_minor - COALESCE(c.akwapay_fee_minor, 0)) FILTER (WHERE c.status::text = 'succeeded'), 0)::text AS total_minor
      FROM charges c
      JOIN payment_intents i ON i.id = c.intent_id
      WHERE c.merchant_id = ${merchantId}::uuid
        AND c.created_at >= NOW() - (${days}::text || ' days')::interval
      GROUP BY 1, 2
      HAVING COUNT(*) FILTER (WHERE c.status::text = 'succeeded') > 0
      ORDER BY COALESCE(SUM(c.amount_minor - COALESCE(c.akwapay_fee_minor, 0)) FILTER (WHERE c.status::text = 'succeeded'), 0) DESC
    `) as Array<{ method: string; currency: string; count: number; total_minor: string }>;

    return send(res, 200, {
      days,
      daily,
      methodBreakdown,
    });
  }

  /* ---------------- payments CSV export ----------------
     The accountant's view: the same charges as the list below, but
     up to 5,000 rows and in a file. Amounts are given both as a
     decimal in the charge currency and as raw minor units, so a
     spreadsheet never has to guess at a conversion. Amounts are the
     REQUESTED amounts (the 3% customer fee is background — owner
     order, 2026-11-27 — same basis as the list). Customer
     numbers stay masked — the same rule as everywhere else. */
  if (req.method === "GET" && path === "/v1/me/payments/export") {
    const url = new URL(req.url ?? "/", "http://x");
    const status = url.searchParams.get("status");

    const rows = (await deps.sql`
      SELECT c.public_id, (c.amount_minor - COALESCE(c.akwapay_fee_minor, 0))::text AS amount, c.currency, c.status,
             c.created_at,
             i.reference, i.method, i.network, i.customer_msisdn
      FROM charges c
      JOIN payment_intents i ON i.id = c.intent_id
      WHERE c.merchant_id = ${merchantId}::uuid
        AND (${status}::text IS NULL OR c.status::text = ${status})
      ORDER BY c.created_at DESC
      LIMIT 5000
    `) as Array<Record<string, string | null>>;

    const esc = (v: string | null | undefined): string => {
      const s = v ?? "";
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [
      "created_at,reference,payment_id,status,method,network,customer,currency,amount,amount_minor",
      ...rows.map((r) => {
        const minor = BigInt(r.amount as string);
        const amount = `${(minor / 100n).toString()}.${String(minor % 100n).padStart(2, "0")}`;
        return [
          new Date(r.created_at as string).toISOString(),
          r.reference,
          (r.public_id as string).replace(/^chg_/, "pi_"),
          r.status,
          r.method,
          r.network,
          r.customer_msisdn ? maskMsisdn(r.customer_msisdn) : "",
          r.currency,
          amount,
          r.amount,
        ].map(esc).join(",");
      }),
    ];
    const csv = lines.join("\n") + "\n";
    const stamp = new Date().toISOString().slice(0, 10);
    res.writeHead(200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="primemarketpay-payments-${stamp}.csv"`,
      "content-length": Buffer.byteLength(csv),
    });
    res.end(csv);
    return true;
  }

  if (req.method === "GET" && path.startsWith("/v1/me/payments")) {
    const url = new URL(req.url ?? "/", "http://x");
    const status = url.searchParams.get("status");

    // Amounts are on the REQUESTED basis (owner order, 2026-11-27 —
    // the 3% is BACKGROUND): charges.amount_minor is the grossed
    // amount the customer paid (requested + the customer's 3%), and
    // what the merchant sees here is the requested amount — the 3%
    // never appears added to a merchant-side figure. Same basis as
    // /v1/me/stats and the admin "Made today" hero.
    const rows = (await deps.sql`
      SELECT c.public_id, (c.amount_minor - COALESCE(c.akwapay_fee_minor, 0))::text AS amount, c.currency, c.status,
             c.settled_provider_key, c.created_at,
             i.reference, i.method, i.network, i.customer_msisdn
      FROM charges c
      JOIN payment_intents i ON i.id = c.intent_id
      WHERE c.merchant_id = ${merchantId}::uuid
        AND (${status}::text IS NULL OR c.status::text = ${status})
      ORDER BY c.created_at DESC
      LIMIT 100
    `) as Array<Record<string, string | null>>;

    return send(res, 200, {
      data: rows.map((r) => ({
        id: (r.public_id as string).replace(/^chg_/, "pi_"),
        reference: r.reference,
        amountMinor: r.amount,
        currency: r.currency,
        status: r.status,
        method: r.method,
        network: r.network,
        // Historical gateway label, kept for rendering old records.
        provider: r.settled_provider_key ?? null,
        // The MSISDN is masked here rather than in the browser.
        // Data that never leaves the server cannot leak from it.
        customer: r.customer_msisdn ? maskMsisdn(r.customer_msisdn) : null,
        createdAt: r.created_at,
      })),
    });
  }

  /* ---------------- API keys ---------------- */
  if (req.method === "GET" && path === "/v1/me/keys") {
    const rows = (await deps.sql`
      SELECT id, mode, key_type, last_four, label, created_at, revoked_at, last_used_at
      FROM api_keys WHERE merchant_id = ${merchantId}::uuid ORDER BY created_at
    `) as Array<Record<string, string | null>>;

    return send(res, 200, {
      data: rows.map((k) => ({
        id: k.id,
        mode: k.mode,
        type: k.key_type,
        // Never the prefix. That is the database lookup key, and
        // publishing it narrows an attacker's search.
        masked: `${k.key_type === "secret" ? "sk" : "pk"}_${k.mode}_${"\u2022".repeat(16)}${k.last_four}`,
        label: k.label,
        createdAt: k.created_at,
        lastUsedAt: k.last_used_at,
        active: !k.revoked_at || new Date(k.revoked_at) > new Date(),
      })),
    });
  }

  if (req.method === "POST" && path === "/v1/me/keys") {
    const body = await readJson(req);
    const mode = body.mode === "live" ? "live" : "test";

    const [m] = (await deps.sql`SELECT status FROM merchants WHERE id = ${merchantId}::uuid`) as Array<{ status: string }>;
    if (mode === "live" && m.status !== "active") {
      return send(res, 403, {
        error: {
          code: "live_not_available",
          message: "Keys are issued once your business verification is approved and your account is active.",
        },
      });
    }

    const minted = mintApiKey(mode, body.type === "publishable" ? "publishable" : "secret");
    await deps.identity.insertApiKey({
      // Non-null: every route below /v1/me is guarded by the
      // no_merchant check above, so a merchant exists by here.
      merchantId: merchantId as string,
      mode, keyType: minted.keyType,
      lookupPrefix: minted.lookupPrefix, keyHash: minted.keyHash,
      lastFour: minted.lastFour, label: String(body.label ?? "Created from dashboard"),
    });

    deps.log("info", "api key created", { merchantId, mode, type: minted.keyType });
    // Shown once. Only the hash was stored.
    return send(res, 201, { key: minted.plaintext, lastFour: minted.lastFour });
  }

  /* ---------------- withdrawal fee info ---------------- */
  if (req.method === "GET" && path === "/v1/me/withdrawal-fee") {
    // The merchant's OWN resolved rate (override > requested > default),
    // so the figure the dashboard quotes is the figure a withdrawal
    // will actually be charged — never a global env value.
    const bps = await withdrawalCommissionBpsFor(deps, merchantId!);
    const capMinor = process.env.FEE_WITHDRAWAL_CAP_MINOR ? Number(process.env.FEE_WITHDRAWAL_CAP_MINOR) : null;
    // Paystack is the only gateway and its transfer fee is
    // provider-reported at settlement, never pre-deducted — the
    // send fee quoted here is always 0.
    const sendProviderKey = "paystack";
    const sendFeeBps = 0;
    // The admin-set platform rates (migration 044), read fresh so
    // every dashboard fee line quotes the rate now in force.
    const rates = await getCommissionRates(deps.sql);
    // This merchant's own customer-fee percentage (migration 048),
    // else the platform default. No collection percentage exists.
    const merchantCustomerBps = await getMerchantCustomerFeeBps(deps.sql, merchantId!);
    const effectiveCustomerBps = merchantCustomerBps ?? rates.customerFeeBps;
    return send(res, 200, {
      withdrawal_fee_bps: bps,
      withdrawal_fee_percent: bps / 100,
      platform_fee_bps: rates.payoutPlatformFeeBps,
      platform_fee_percent: rates.payoutPlatformFeeBps / 100,
      customer_fee_bps: effectiveCustomerBps,
      customer_fee_percent: effectiveCustomerBps / 100,
      customer_fee_is_custom: merchantCustomerBps !== null,
      cap_minor: capMinor,
      send_provider: sendProviderKey,
      send_fee_bps: sendFeeBps,
      send_fee_percent: sendFeeBps / 100,
    });
  }

  /* ---------------- payout alerts (dashboard toasts) ---------------- */
  if (req.method === "GET" && path === "/v1/me/alerts") {
    const rows = (await deps.sql`
      SELECT public_id, amount_minor::text AS amount, currency, status,
             requested_at, completed_at, failure_reason
      FROM payouts WHERE merchant_id = ${merchantId}::uuid
        AND status IN ('paid', 'failed')
      ORDER BY COALESCE(completed_at, requested_at) DESC LIMIT 20
    `) as Array<Record<string, string | null>>;
    return send(res, 200, {
      data: rows.map((r) => {
        const failed = r.status === 'failed';
        return {
          id: `payout_${r.public_id}_${r.status}`,
          kind: failed ? 'payout_failed' : 'payout_succeeded',
          title: failed ? 'Payout failed' : 'Payout sent',
          body: failed ? (r.failure_reason ?? 'The payout did not go through.') : `${r.currency} ${(Number(r.amount) / 100).toFixed(2)} payout completed.`,
          created_at: r.completed_at ?? r.requested_at,
          read: false,
        };
      }),
    });
  }

  /* ---------------- withdrawals ---------------- */
  if (req.method === "GET" && path === "/v1/me/payouts") {
    const rows = (await deps.sql`
      SELECT public_id, amount_minor::text AS amount, currency, status,
             COALESCE(commission_minor, 0)::text AS commission,
             COALESCE(net_minor, amount_minor)::text AS net,
             destination_kind, destination_account, destination_name,
             provider_key, requested_at, completed_at, failure_reason, eligible_at, authorized_at, rejected_at
      FROM payouts WHERE merchant_id = ${merchantId}::uuid
      ORDER BY requested_at DESC LIMIT 50
    `) as Array<Record<string, string | null>>;

    return send(res, 200, {
      data: rows.map((r) => ({
        id: r.public_id,
        amountMinor: r.amount,
        commissionMinor: r.commission,
        netMinor: r.net,
        currency: r.currency,
        // Waiting on approval shows as 'pending' (owner order,
        // 2026-11-27) — never "awaiting approval".
        status: presentPayoutStatus(r.status ?? ""),
        destination: `${r.destination_name} (${r.destination_account})`,
        // Historical gateway label, kept for rendering old records.
        provider: r.provider_key ?? null,
        requestedAt: r.requested_at,
        completedAt: r.completed_at,
        failureReason: r.failure_reason,
        eligibleAt: r.eligible_at ?? null,
        authorizedAt: r.authorized_at ?? null,
        rejectedAt: r.rejected_at ?? null,
      })),
    });
  }

  if (req.method === "POST" && path === "/v1/me/payouts") {
    // RETIRED (owner decision, 2026-10-14): withdrawal requests were
    // replaced by the payout-account flow — the merchant moves money
    // to their payout account and requests payouts from there (the
    // commission is taken at the payout; since 2026-10-15 each
    // request waits for the owner's one-time-code confirmation).
    // The old implementation lives in git history; payouts already
    // in the old pipeline still dispatch and resolve exactly as
    // before.
    return send(res, 410, {
      error: {
        code: "withdrawals_replaced",
        message: "Withdrawals now run through your payout account: move money there from Settlements, then send it to your MoMo directly.",
      },
    });
  }

  /* ---------------- the payout account ----------------
   * Withdrawals are a flow the merchant drives end to end: MOVE
   * money from the main balance into the payout account, then SEND
   * from the payout account to a MoMo number via Paystack — the
   * only gateway. The ONE deduction is the commission at the
   * merchant's resolved rate, taken at the MOVE and booked to fee
   * revenue in the move's ledger entry — so what lands in the
   * payout account is the merchant's to send IN FULL: a
   * disbursement deducts nothing further, and Paystack's own
   * transfer fee is provider-reported, never taken out of the
   * amount sent. A disbursement is created `approved` at ANY
   * amount and sent instantly; the destination name is resolved
   * against Paystack first (ADVISORY-ONLY — it never refuses).
   * When Paystack is not configured or its payouts toggle is off,
   * the send refuses plainly — there is no other gateway and no
   * manual path. The ops endpoints (packages/api/src/ops.ts)
   * remain for rows the old owner-code loop created; no new row
   * parks there. */

  const withdrawalsPaused = async (): Promise<boolean> => {
    try {
      const [ps] = (await deps.sql`
        SELECT withdrawals_enabled FROM platform_settings LIMIT 1
      `) as Array<{ withdrawals_enabled: boolean }>;
      return ps ? ps.withdrawals_enabled === false : false;
    } catch { return false; }
  };

  const ledgerBalanceMinor = async (code: string, currency: string): Promise<bigint> => {
    const [bal] = (await deps.sql`
      SELECT COALESCE(SUM(ab.balance_minor), 0)::text AS balance
      FROM account_balances ab
      JOIN ledger_accounts la ON la.id = ab.account_id
      WHERE la.merchant_id = ${merchantId}::uuid
        AND la.code = ${code}
        AND la.currency = ${currency}
        AND la.mode = ${resolveMode()}::api_mode
    `) as Array<{ balance: string }>;
    return BigInt(bal?.balance ?? "0");
  };

  if (req.method === "POST" && path === "/v1/me/payout-account/move") {
    if (await withdrawalsPaused()) {
      return send(res, 403, {
        error: { code: "withdrawals_disabled", message: "Movements are currently paused by PrimeMarket Pay. Your balance is safe — please try again later." },
      });
    }

    const body = await readJson(req);
    const amount = BigInt(Number(body.amount_minor ?? 0));
    const currency = body.currency ? String(body.currency).toUpperCase() : "GHS";
    if (amount <= 0n) {
      return send(res, 400, { error: { code: "invalid_amount", message: "Amount must be a positive integer in minor units (pesewas for GHS, kobo for NGN)." } });
    }
    if (!["GHS", "NGN"].includes(currency)) {
      return send(res, 400, { error: { code: "unsupported_currency", message: "currency must be GHS or NGN." } });
    }

    const [m] = (await deps.sql`SELECT status FROM merchants WHERE id = ${merchantId}::uuid`) as Array<{ status: string }>;
    if (m.status !== "active") {
      return send(res, 403, { error: { code: "not_active", message: "Movements are available once your business verification is approved." } });
    }

    // The ONE deduction at the move is the withdrawal COMMISSION
    // at the merchant's resolved rate (admin override > requested
    // > admin-set platform rate, default 5%) — it comes off the
    // moved amount and is the figure the merchant sees. (Owner's
    // flow restatement, 2026-10-15 late evening: deposits carry
    // the customer fee on the customer side at creation; the move
    // carries the commission; a send
    // carries nothing.) calculatePayoutSplit still prices the
    // legacy auto-withdrawal queue; the move takes only its
    // commission part. The move row's commission_minor stores
    // what the move's ledger entry books to fee revenue.
    const bps = await withdrawalCommissionBpsFor(deps, merchantId!);
    let commissionMinor = 0n;
    let totalFeeMinor = 0n;
    let netMinor = amount;
    try {
      const rates = await getCommissionRates(deps.sql);
      const split = calculatePayoutSplit(amount, {
        bps,
        capMinor: process.env.FEE_WITHDRAWAL_CAP_MINOR ? BigInt(process.env.FEE_WITHDRAWAL_CAP_MINOR) : null,
        platformFeeBps: rates.payoutPlatformFeeBps,
      });
      commissionMinor = split.commissionMinor;
      totalFeeMinor = split.commissionMinor;
      netMinor = amount - split.commissionMinor;
    } catch (err) {
      return send(res, 400, { error: { code: "amount_too_small", message: String((err as Error).message) } });
    }

    // The full main balance is movable — no maturity wait (see the
    // section note). The ledger itself refuses an over-move
    // (merchant_payable may not go negative); this pre-check exists
    // so the merchant gets the real figure, not a raw refusal.
    const payable = await ledgerBalanceMinor("merchant_payable", currency);
    if (amount > payable) {
      return send(res, 400, {
        error: { code: "insufficient_balance", message: `You can move up to ${fmt(payable, currency)} from your main balance.` },
      });
    }

    const publicId = `pm_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const id = randomUUID();

    // Record first: if the payout_moves table is not there yet
    // (migration 023 not run) the request fails here, before any
    // money moves. If the ledger write then fails, the row is
    // removed again — the row is a read model, never the truth.
    await deps.sql`
      INSERT INTO payout_moves (id, public_id, merchant_id, mode, currency, amount_minor, commission_minor, net_minor)
      VALUES (${id}::uuid, ${publicId}, ${merchantId}::uuid, ${resolveMode()}::api_mode,
              ${currency}, ${amount.toString()}::bigint, ${totalFeeMinor.toString()}::bigint, ${netMinor.toString()}::bigint)
    `;
    try {
      const ledger = new LedgerRepo(deps.sql);
      await ledger.writeEntry(payoutAccountMove({
        moveId: publicId,
        merchantId: merchantId!,
        currency: currency as "GHS" | "NGN",
        mode: resolveMode(),
        occurredAt: new Date(),
        amountMinor: amount,
        commissionMinor,
      }));
    } catch (err) {
      await deps.sql`DELETE FROM payout_moves WHERE id = ${id}::uuid`.catch(() => {});
      deps.log("error", "payout-account move failed at the ledger", { merchantId, publicId, error: String(err) });
      return send(res, 400, {
        error: { code: "move_failed", message: "The move could not be completed. No money has moved — please try again." },
      });
    }

    deps.log("info", "moved to payout account", {
      merchantId, publicId, currency,
      grossMinor: amount.toString(), commissionMinor: commissionMinor.toString(),
      netMinor: netMinor.toString(),
    });

    return send(res, 201, {
      id: publicId,
      currency,
      amount_minor: Number(amount),
      commission_minor: Number(commissionMinor),
      commission_percent: bps / 100,
      platform_fee_minor: 0,
      platform_fee_percent: 0,
      net_minor: Number(netMinor),
      payable_minor: Number(await ledgerBalanceMinor("merchant_payable", currency)),
      payout_minor: Number(await ledgerBalanceMinor("merchant_payout", currency)),
    });
  }

  if (req.method === "POST" && path === "/v1/me/payout-account/disburse") {
    if (await withdrawalsPaused()) {
      return send(res, 403, {
        error: { code: "withdrawals_disabled", message: "Disbursements are currently paused by PrimeMarket Pay. Your balance is safe — please try again later." },
      });
    }

    const body = await readJson(req);
    const amount = BigInt(Number(body.amount_minor ?? 0));
    const currency = body.currency ? String(body.currency).toUpperCase() : "GHS";
    let account = String(body.account ?? "").trim();
    let name = String(body.account_name ?? "").trim();
    let network = body.network ? String(body.network) : null;

    if (amount <= 0n) {
      return send(res, 400, { error: { code: "invalid_amount", message: "Amount must be a positive integer in minor units (pesewas for GHS)." } });
    }
    // Disbursement rides Paystack mobile money — GHS MoMo only in
    // this flow. (Moves are ledger-internal and may hold historical
    // NGN balances; sending NGN out is not offered.)
    if (currency !== "GHS") {
      return send(res, 400, { error: { code: "unsupported_currency", message: "Disbursements are Ghana mobile money (GHS) only." } });
    }

    if (body.use_last_destination === true && (!account || !name)) {
      const [last] = (await deps.sql`
        SELECT destination_account, destination_name, destination_network
        FROM payouts
        WHERE merchant_id = ${merchantId}::uuid
          AND status NOT IN ('failed', 'rejected')
        ORDER BY requested_at DESC LIMIT 1
      `) as Array<{ destination_account: string; destination_name: string; destination_network: string | null }>;
      if (!last) {
        return send(res, 400, { error: { code: "no_previous_destination", message: "You have no previous disbursement to copy the destination from. Fill in the form once — after that, one-tap sends can reuse it." } });
      }
      if (!account) account = last.destination_account;
      if (!name) name = last.destination_name;
      if (!network) network = last.destination_network;
    }

    // The number is always required; the name is optional — the
    // Paystack lookup below supplies the verified name, and a
    // typed name is replaced by Paystack's answer when one comes
    // back.
    if (!account) {
      return send(res, 400, { error: { code: "destination_required", message: "A destination MoMo number is required." } });
    }
    if (!network || !["MTN", "TELECEL", "AIRTELTIGO"].includes(network)) {
      return send(res, 400, { error: { code: "invalid_network", message: "network must be MTN, TELECEL or AIRTELTIGO." } });
    }

    const [m] = (await deps.sql`SELECT status FROM merchants WHERE id = ${merchantId}::uuid`) as Array<{ status: string }>;
    if (m.status !== "active") {
      return send(res, 403, { error: { code: "not_active", message: "Disbursements are available once your business verification is approved." } });
    }

    // Availability is reservation-aware: amounts already committed
    // to a send hold against the payout account until the send's
    // ledger debit lands. That is legacy `awaiting_code` rows (the
    // old owner-code loop), `approved` rows the dispatcher has
    // not picked up yet, and legacy `requested` / `pending_approval`
    // rows parked by the removed ≥ GH₵1,000 approval lock (no new
    // ones are created — a parked row has no dispatch and no debit
    // yet, so without reserving it the same balance could be sent
    // twice while it waits) — once a send is dispatched, its debit
    // is written immediately, so later statuses need no reservation.
    // Paystack is the only gateway; the row is stamped with it as
    // its recorded provider, so the dispatcher sends exactly there.
    const providerKey = "paystack";

    // Max single withdrawal (migration 034, GH₵10,000 default):
    // a request above it is refused before any row is created.
    // Fail-soft to the default when the column is unreadable
    // (pre-migration 034).
    let maxWithdrawalMinor = 1000000n;
    try {
      const [limitRow] = (await deps.sql`
        SELECT max_withdrawal_minor::text AS max_withdrawal FROM platform_settings LIMIT 1
      `) as Array<{ max_withdrawal: string | null }>;
      if (limitRow?.max_withdrawal != null) maxWithdrawalMinor = BigInt(limitRow.max_withdrawal);
    } catch { /* pre-migration 034: default stands */ }
    if (amount > maxWithdrawalMinor) {
      return send(res, 400, {
        error: {
          code: "amount_too_large",
          message: `A single withdrawal is at most ${fmt(maxWithdrawalMinor, currency)}. Split the amount and try again.`,
        },
      });
    }

    // Account-name lookup, ADVISORY-ONLY: ask Paystack to resolve
    // the destination's name and log the outcome, but NEVER refuse
    // on it. A lookup that finds no account, answers without a
    // name, or cannot run leaves the caller-supplied name (or
    // 'Customer') on the row and the payout proceeds — the
    // disbursement itself is the final check. The VERIFIED name,
    // when one comes back, replaces the caller-supplied one.
    let destinationName = name || "Customer";
    if (!deps.lookupAccountName) {
      deps.log("warn", "account lookup unavailable — proceeding with the supplied name", { merchantId });
    } else {
      let lookup;
      try {
        lookup = await deps.lookupAccountName({
          channel: "mobile_money",
          msisdn: account,
          network: network as "MTN" | "TELECEL" | "AIRTELTIGO",
        });
      } catch (err) {
        deps.log("warn", "account lookup threw — proceeding with the supplied name", { merchantId, error: String(err) });
      }
      if (lookup) {
        if (lookup.ok) {
          destinationName = lookup.accountName;
        } else {
          deps.log("warn", "account lookup did not verify the destination — proceeding with the supplied name", {
            merchantId, reason: lookup.reason ?? "unknown", message: lookup.message,
          });
        }
      }
    }

    // Paystack not configured, or its payouts toggle off, fails
    // closed (503) — plainly, never rerouted to another gateway
    // and never parked for manual payment.
    let canSend = deps.providerCanSendPayouts
      ? deps.providerCanSendPayouts(providerKey)
      : false;
    if (canSend) {
      const toggles = await getPaystackToggles(deps.sql).catch(() => null);
      if (toggles && !toggles.payoutsEnabled) canSend = false;
    }
    if (!canSend) {
      return send(res, 503, {
        error: { code: "gateway_unavailable", message: "Withdrawals cannot be sent right now — Paystack payouts are not available. Try again later." },
      });
    }
    const effectiveProviderKey = providerKey;

    // No send fee is pre-deducted: Paystack's transfer fee is
    // provider-reported at settlement, so the recipient receives
    // the full amount entered.
    const sendFeeMinor = 0n;

    const payoutBalance = await ledgerBalanceMinor("merchant_payout", currency);
    const [resv] = (await deps.sql`
      SELECT COALESCE(SUM(amount_minor), 0)::text AS reserved
      FROM payouts
      WHERE merchant_id = ${merchantId}::uuid
        AND source = 'payout_account'
        AND status IN ('awaiting_code'::payout_status, 'approved'::payout_status,
                       'requested'::payout_status, 'pending_approval'::payout_status)
        AND mode = ${resolveMode()}::api_mode
    `) as Array<{ reserved: string }>;
    const reserved = BigInt(resv?.reserved ?? "0");
    const available = payoutBalance - reserved;
    // Affordability is the amount alone, so a balance holding
    // exactly the amount can always send it.
    if (amount > available) {
      return send(res, 400, {
        error: {
          code: "insufficient_payout_balance",
          message: reserved > 0n
            ? `Your payout account holds ${fmt(payoutBalance, currency)}, with ${fmt(reserved, currency)} already waiting for confirmation. You can request up to ${fmt(available, currency)} more.`
            : `Your payout account holds ${fmt(payoutBalance, currency)}. Move more from your main balance first.`,
        },
      });
    }

    // NO commission deduction at the send: the withdrawal
    // commission was already taken at the MOVE into this account,
    // and no send fee is pre-deducted — the row records the full
    // amount and the recipient receives it in full.
    const commissionMinor = 0n;
    const netMinor = amount;
    // What the recipient actually receives on this rail.
    const landedMinor = amount - sendFeeMinor;

    const id = randomUUID();
    const publicId = `po_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    // Next-day + admin authorization (owner order, 2026-12-26):
    // the request reserves the money and waits. If the amount is
    // covered by yesterday-and-before money it is eligible now;
    // if it needs today's collections it opens tomorrow (Accra).
    // Nothing sends until an admin authorizes on/after that day.
    const now = new Date();
    const buckets = payoutBuckets({
      payableMinor: await ledgerBalanceMinor("merchant_payable", currency),
      payoutMinor: payoutBalance,
      todayCollectedMinor: await todayCollectedMinor(deps.sql, merchantId!, resolveMode(), currency, now),
      reservedMinor: reserved,
      processingMinor: 0n,
      now,
    });
    const eligibleAt = amount <= buckets.availableMinor ? now : payoutEligibleAt(now);

    await deps.sql`
      INSERT INTO payouts (id, public_id, merchant_id, mode, amount_minor, currency, status, source,
                           destination_kind, destination_account, destination_name, destination_network,
                           requested_by, commission_minor, net_minor, provider_key, eligible_at, scheduled_for)
      VALUES (${id}::uuid, ${publicId}, ${merchantId}::uuid, ${resolveMode()}::api_mode,
              ${amount.toString()}::bigint, ${currency}, 'requested'::payout_status, 'payout_account',
              'mobile_money', ${account}, ${destinationName}, ${network},
              ${subject.userId}::uuid, ${commissionMinor.toString()}::bigint, ${netMinor.toString()}::bigint, ${effectiveProviderKey},
              ${eligibleAt.toISOString()}::timestamptz, ${eligibleAt.toISOString()}::timestamptz)
    `;

    const status = "requested";
    deps.log("info", "payout requested, awaiting admin authorization", {
      merchantId, publicId, grossMinor: amount.toString(), eligibleAt: eligibleAt.toISOString(),
    });

    return send(res, 201, {
      id: publicId,
      status: presentPayoutStatus(status),
      eligible_at: eligibleAt.toISOString(),
      currency,
      amount_minor: Number(amount),
      commission_minor: 0,
      commission_percent: 0,
      platform_fee_minor: 0,
      platform_fee_percent: 0,
      // No send fee is pre-deducted (Paystack's fee is
      // provider-reported at settlement) — always 0.
      provider_fee_minor: Number(sendFeeMinor),
      provider: effectiveProviderKey,
      // What lands with the recipient: the full entered amount.
      net_minor: Number(landedMinor),
      // A payout the provider refused at dispatch is `failed`, never
      // "on its way" (owner order, 2026-11-27): the merchant is told
      // plainly, with the reason, and that no money left the account.
      // An `unknown` payout is still in flight as far as the merchant
      // is told — it is being checked, not failed.
      message: eligibleAt.getTime() > now.getTime()
        ? `Requested. ${fmt(landedMinor, currency)} opens for payout on ${eligibleAt.toISOString().slice(0, 10)} and needs admin authorization before it sends.`
        : `Requested. ${fmt(landedMinor, currency)} is awaiting admin authorization before it sends.`,
    });
  }

  if (req.method === "GET" && path === "/v1/me/payout-account/moves") {
    try {
      const rows = (await deps.sql`
        SELECT public_id, amount_minor::text AS amount, commission_minor::text AS commission,
               net_minor::text AS net, currency, created_at
        FROM payout_moves
        WHERE merchant_id = ${merchantId}::uuid AND mode = ${resolveMode()}::api_mode
        ORDER BY created_at DESC LIMIT 50
      `) as Array<{ public_id: string; amount: string; commission: string; net: string; currency: string; created_at: string }>;
      return send(res, 200, {
        moves: rows.map((r) => ({
          id: r.public_id,
          amount_minor: Number(BigInt(r.amount)),
          commission_minor: Number(BigInt(r.commission)),
          net_minor: Number(BigInt(r.net)),
          currency: r.currency,
          created_at: r.created_at,
        })),
      });
    } catch {
      // Migration 023 not run yet — the account simply has no moves.
      return send(res, 200, { moves: [] });
    }
  }

  /* ---------------- automated withdrawal settings ---------------- */

  if (req.method === "GET" && path === "/v1/me/settings/auto-withdrawal") {
    const [row] = (await deps.sql`
      SELECT auto_withdraw_enabled, auto_withdraw_min_minor::text AS min_minor,
             auto_withdraw_max_minor::text AS max_minor, status
      FROM merchants WHERE id = ${merchantId}::uuid
    `) as Array<{ auto_withdraw_enabled: boolean; min_minor: string; max_minor: string | null; status: string }>;

    // The platform-wide withdrawals switch rides along here: the
    // settlements page is where a merchant manages withdrawals, so
    // it is where the pause has to be visible. Default open when
    // there is no settings row (same rule as POST /v1/me/payouts).
    let withdrawalsEnabled = true;
    try {
      const [ps] = (await deps.sql`
        SELECT withdrawals_enabled FROM platform_settings LIMIT 1
      `) as Array<{ withdrawals_enabled: boolean }>;
      if (ps) withdrawalsEnabled = ps.withdrawals_enabled;
    } catch { /* settings unreadable — default to open */ }

    return send(res, 200, {
      enabled: row.auto_withdraw_enabled,
      withdrawals_enabled: withdrawalsEnabled,
      min_minor: Number(row.min_minor),
      max_minor: row.max_minor == null ? null : Number(row.max_minor),
      cutoff_hour_utc: Number(process.env.AUTO_WITHDRAWAL_CUTOFF_HOUR_UTC ?? 22),
      requires_active_status: row.status !== "active" ? row.status : null,
    });
  }

  if (req.method === "PATCH" && path === "/v1/me/settings/auto-withdrawal") {
    const body = await readJson(req);
    const enabled = Boolean(body.enabled);

    if (enabled) {
      // Turning this on with no primary, VERIFIED settlement account would
      // queue payouts that can never dispatch — refuse now, at the moment
      // the merchant can still fix it, rather than a silent no-op every
      // night. See PayoutRepo.primarySettlementAccount() — this is the same
      // check the queueing path performs, done here up front.
      const [acct] = (await deps.sql`
        SELECT 1 FROM settlement_accounts
        WHERE merchant_id = ${merchantId}::uuid AND is_primary = true AND verified = true
        LIMIT 1
      `) as Array<{ "?column?": number }>;
      if (!acct) {
        return send(res, 400, {
          error: {
            code: "no_settlement_account",
            message: "Add and verify a primary settlement account before turning on automated withdrawal.",
          },
        });
      }
    }

    const maxMinor = body.max_minor === null || body.max_minor === undefined ? null : BigInt(Math.trunc(Number(body.max_minor)));
    const minMinor = body.min_minor === undefined ? undefined : BigInt(Math.trunc(Number(body.min_minor)));

    await deps.sql`
      UPDATE merchants SET
        auto_withdraw_enabled = ${enabled},
        auto_withdraw_min_minor = COALESCE(${minMinor?.toString() ?? null}::bigint, auto_withdraw_min_minor),
        auto_withdraw_max_minor = ${maxMinor === null ? null : maxMinor.toString()}::bigint
      WHERE id = ${merchantId}::uuid
    `;

    deps.log("info", "auto-withdrawal setting changed", { merchantId, enabled });

    return send(res, 200, {
      enabled,
      message: enabled
        ? "Automated withdrawal is on. Every successful payment now queues for withdrawal immediately and pays out in the next nightly batch."
        : "Automated withdrawal is off. Use the withdraw button to request a payout manually.",
    });
  }

  /* ---------------- webhook endpoints ---------------- */
  //
  // Placed AFTER the no_merchant guard above, so merchantId is non-null by
  // here. Above that guard it would be null and every query would scope to
  // nothing — returning an empty list rather than a 403, which reads to the
  // merchant as "my endpoints vanished".
  if (path.startsWith("/v1/me/webhooks")) {
    return handleWebhookEndpointRoutes(req, res, path, merchantId as string, {
      sql: deps.sql,
      vault: deps.vault,
      log: deps.log,
    });
  }

  /* ---------------- payment links ---------------- */
  // Same placement rule as webhooks: after the no_merchant guard, so
  // merchantId is non-null and every query scopes to the session's
  // merchant.
  if (path.startsWith("/v1/me/payment_links")) {
    return handlePaymentLinkMeRoutes(req, res, path, merchantId as string, {
      sql: deps.sql,
      log: deps.log,
    });
  }

  return send(res, 404, { error: { code: "not_found", message: `No such endpoint: ${path}` } });
}

/* ------------------------------------------------------------------ */

/**
 * This merchant's withdrawal commission rate, resolved through the ONE
 * shared order (resolveWithdrawalCommissionBps in @primemarketpay/db):
 * admin override (final) > the rate requested on their application >
 * the admin-set platform rate (migration 044, default 500 bps).
 * FEE_WITHDRAWAL_BPS no longer sets the
 * rate. The requested-rate lookup tolerates a pre-migration-019
 * database by treating "column missing" as "never requested".
 */
async function withdrawalCommissionBpsFor(deps: MeDeps, merchantId: string): Promise<number> {
  let overrideBps: number | null = null;
  let requestedBps: number | null = null;
  try {
    const [m] = (await deps.sql`
      SELECT fee_akwapay_bps_override FROM merchants WHERE id = ${merchantId}::uuid
    `) as Array<{ fee_akwapay_bps_override: number | null }>;
    overrideBps = m?.fee_akwapay_bps_override ?? null;
  } catch { /* merchants row unreadable — fall through with no override */ }
  try {
    const [a] = (await deps.sql`
      SELECT requested_commission_bps FROM merchant_applications
      WHERE merchant_id = ${merchantId}::uuid
      ORDER BY created_at DESC LIMIT 1
    `) as Array<{ requested_commission_bps: number | null }>;
    requestedBps = a?.requested_commission_bps ?? null;
  } catch { /* pre-migration-019 database — no request on file */ }
  // The admin-set platform rate (migration 044) is the floor of
  // the order, read fresh at move/quote time.
  const platformBps = (await getCommissionRates(deps.sql)).withdrawalCommissionBps;
  return resolveWithdrawalCommissionBps({ overrideBps, requestedBps, platformBps });
}

function fmt(minor: bigint, currency: string = "GHS"): string {
  const abs = minor < 0n ? -minor : minor;
  return `${currency} ${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

/** 233244123456 becomes 233***456. Ghana DPA: PII masked wherever shown. */
function maskMsisdn(v: string): string {
  const d = v.replace(/\D/g, "");
  return d.length < 7 ? "***" : `${d.slice(0, 3)}***${d.slice(-3)}`;
}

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
