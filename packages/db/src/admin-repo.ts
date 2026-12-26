/**
 * Admin repository.
 *
 * Every method that changes something takes the acting admin's id
 * and writes an audit row. Not as a nicety: when a merchant asks
 * in nine months why their account was suspended, this is the
 * only answer you have.
 */

import { randomUUID } from "node:crypto";
import type { NeonQueryFunction } from "@neondatabase/serverless";
import type { Mode } from "./payments-repo.js";
import { STUCK_CHARGE_MINUTES } from "./payments-repo.js";
import { isValidGhanaCardNumber } from "./ghana-card.js";

export type AdminRole = "support" | "reviewer" | "finance" | "owner";
export type PayoutStatus =
  | "requested" | "pending_approval" | "approved" | "processing"
  | "paid" | "failed" | "rejected" | "unknown";

/** One row of the admin Overview's per-charge stuck list. */
export interface StuckChargeRow {
  publicId: string;
  merchantName: string;
  status: string;
  /** Requested amount (amount − pinned customer fee), minor units. */
  requestedMinor: number;
  amountMinor: number;
  currency: string;
  createdAt: string;
  ageMinutes: number;
  /** Created since Ghana midnight — a today payment, not a leftover. */
  isToday: boolean;
  providerKey: string | null;
  hasRef: boolean;
  reviewReason: string | null;
  reviewDetail: string | null;
  /** Plain-language blocker: the one line the admin acts on. */
  reason: string;
}

export interface AdminUserRow {
  id: string;
  email: string;
  name: string;
  role: AdminRole;
  passwordHash: string;
  disabledAt: Date | null;
  totpEnabledAt: Date | null;
}

export interface MerchantSummary {
  id: string;
  publicId: string;
  legalName: string;
  /** Trading name shown to customers; NULL when the merchant never set one (direct-messages picker prefers it over the legal name). */
  tradingName: string | null;
  status: string;
  createdAt: string;
  documentsUploaded: number;
  documentsApproved: number;
  payableMinor: bigint;
  liveCharges: number;
  /** Per-merchant collection-fee overrides (migration 015). NULL = global config. */
  feeAkwaPayBpsOverride: number | null;
  feeReserveBpsOverride: number | null;
  /** Per-merchant customer-fee percentage (migration 048). NULL = platform default. */
  customerFeeBpsOverride: number | null;
  methods: { momo: boolean; card: boolean; bank: boolean };
}

export class AdminRepo {
  constructor(private readonly sql: NeonQueryFunction<false, false>) {}

  /* ---------------- admin accounts ---------------- */

  async findAdminByEmail(email: string): Promise<AdminUserRow | null> {
    const rows = (await this.sql`
      SELECT id, email, name, role, password_hash, disabled_at, totp_enabled_at
      FROM admin_users WHERE lower(email) = lower(${email})
    `) as unknown as Array<Record<string, string | null>>;
    return rows.length ? mapAdmin(rows[0]) : null;
  }

  async findAdminById(id: string): Promise<AdminUserRow | null> {
    const rows = (await this.sql`
      SELECT id, email, name, role, password_hash, disabled_at, totp_enabled_at
      FROM admin_users WHERE id = ${id}::uuid
    `) as unknown as Array<Record<string, string | null>>;
    return rows.length ? mapAdmin(rows[0]) : null;
  }

  async createAdmin(input: {
    email: string; name: string; passwordHash: string; role: AdminRole; createdBy?: string;
  }): Promise<string> {
    const id = randomUUID();
    await this.sql`
      INSERT INTO admin_users (id, email, name, password_hash, role, created_by)
      VALUES (${id}::uuid, lower(${input.email}), ${input.name}, ${input.passwordHash},
              ${input.role}::admin_role, ${input.createdBy ?? null}::uuid)
    `;
    return id;
  }

  async touchAdminLogin(id: string): Promise<void> {
    await this.sql`UPDATE admin_users SET last_login_at = now() WHERE id = ${id}::uuid`;
  }

  /* ---------------- merchants ---------------- */

  /**
   * The review queue and the merchant list are the same query with
   * a different filter, so they share one method. Balances are
   * joined in because "how much do we owe them" is the first thing
   * anyone asks before suspending an account.
   */
  async listMerchants(filter: { status?: string; search?: string; limit?: number } = {}): Promise<MerchantSummary[]> {
    const limit = filter.limit ?? 50;
    // Phone search: a number typed as 053… must find one stored as
    // 233… and vice versa, so compare the last 9 digits. Only when
    // the term actually holds a phone-length run of digits.
    const searchDigits = (filter.search ?? "").replace(/\D/g, "");
    const searchDigits9 = searchDigits.length >= 9 ? searchDigits.slice(-9) : null;
    const rows = (await this.sql`
      SELECT m.id, m.public_id, m.legal_name, m.trading_name, m.status, m.created_at,
             m.fee_akwapay_bps_override, m.fee_reserve_bps_override, m.customer_fee_bps,
             m.momo_enabled, m.card_enabled, m.bank_enabled,
             COALESCE(d.uploaded, 0) AS uploaded,
             COALESCE(d.approved, 0) AS approved,
             COALESCE(b.payable, 0)::text AS payable,
             COALESCE(c.live_charges, 0) AS live_charges
      FROM merchants m
      LEFT JOIN LATERAL (
        SELECT count(*) AS uploaded, count(*) FILTER (WHERE approved) AS approved
        FROM kyb_documents WHERE merchant_id = m.id
      ) d ON true
      LEFT JOIN LATERAL (
        SELECT SUM(ab.balance_minor) AS payable
        FROM account_balances ab
        JOIN ledger_accounts la ON la.id = ab.account_id
        WHERE la.merchant_id = m.id AND la.code = 'merchant_payable'
      ) b ON true
      LEFT JOIN LATERAL (
        SELECT count(*) AS live_charges FROM charges WHERE merchant_id = m.id AND mode = 'live'
      ) c ON true
      WHERE (${filter.status ?? null}::text IS NULL OR m.status::text = ${filter.status ?? null})
        AND (${filter.search ?? null}::text IS NULL
             OR m.legal_name ILIKE '%' || ${filter.search ?? null} || '%'
             OR m.trading_name ILIKE '%' || ${filter.search ?? null} || '%'
             OR m.public_id ILIKE '%' || ${filter.search ?? null} || '%'
             OR EXISTS (SELECT 1 FROM merchant_users mu
                        WHERE mu.merchant_id = m.id
                          AND mu.email ILIKE '%' || ${filter.search ?? null} || '%')
             OR EXISTS (SELECT 1 FROM business_owners bo
                        JOIN merchant_applications ma ON ma.id = bo.application_id
                        WHERE ma.merchant_id = m.id
                          AND (bo.phone ILIKE '%' || ${filter.search ?? null} || '%'
                               OR bo.email ILIKE '%' || ${filter.search ?? null} || '%'
                               OR right(regexp_replace(bo.phone, '\D', '', 'g'), 9) = ${searchDigits9}))
             OR EXISTS (SELECT 1 FROM payouts p
                        WHERE p.merchant_id = m.id
                          AND (p.destination_account ILIKE '%' || ${filter.search ?? null} || '%'
                               OR right(regexp_replace(p.destination_account, '\D', '', 'g'), 9) = ${searchDigits9})))
      ORDER BY m.created_at DESC
      LIMIT ${limit}
    `) as unknown as Array<Record<string, string | number | boolean | null>>;

    return rows.map((r) => ({
      id: r.id as string,
      publicId: r.public_id as string,
      legalName: r.legal_name as string,
      tradingName: (r.trading_name as string | null) ?? null,
      status: r.status as string,
      createdAt: r.created_at as string,
      documentsUploaded: Number(r.uploaded),
      documentsApproved: Number(r.approved),
      payableMinor: BigInt(r.payable as string),
      liveCharges: Number(r.live_charges),
      feeAkwaPayBpsOverride: r.fee_akwapay_bps_override === null || r.fee_akwapay_bps_override === undefined
        ? null : Number(r.fee_akwapay_bps_override),
      feeReserveBpsOverride: r.fee_reserve_bps_override === null || r.fee_reserve_bps_override === undefined
        ? null : Number(r.fee_reserve_bps_override),
      customerFeeBpsOverride: r.customer_fee_bps === null || r.customer_fee_bps === undefined
        ? null : Number(r.customer_fee_bps),
      methods: {
        momo: r.momo_enabled !== false,
        card: r.card_enabled !== false,
        bank: r.bank_enabled !== false,
      },
    }));
  }

  async merchantDetail(publicId: string) {
    const rows = (await this.sql`
      SELECT m.*, COALESCE(b.payable, 0)::text AS payable
      FROM merchants m
      LEFT JOIN LATERAL (
        SELECT SUM(ab.balance_minor) AS payable FROM account_balances ab
        JOIN ledger_accounts la ON la.id = ab.account_id
        WHERE la.merchant_id = m.id AND la.code = 'merchant_payable'
      ) b ON true
      WHERE m.public_id = ${publicId}
    `) as unknown as Array<Record<string, unknown>>;
    if (!rows.length) return null;

    const docs = (await this.sql`
      SELECT id, doc_type, uploaded_at, reviewed_at, approved, reject_reason
      FROM kyb_documents WHERE merchant_id = ${rows[0].id as string}::uuid
      ORDER BY uploaded_at
    `) as unknown as Array<Record<string, unknown>>;

    return { merchant: rows[0], documents: docs };
  }

  /**
   * Approve a merchant.
   *
   * Refuses unless every uploaded document has been individually
   * reviewed. Bulk-approving an account without looking at the
   * documents is the exact failure a regulator asks about.
   */
  async approveKyb(idOrPublicId: string, adminId: string, riskTier: {
    dailyCapMinor: bigint; perTxnMaxMinor: bigint; reserveBps: number; settlementDays: number;
  }): Promise<{ ok: boolean; reason?: string }> {
    const merchantId = await this.resolveMerchantId(idOrPublicId);
    if (!merchantId) return { ok: false, reason: "No such merchant." };
    const counts = (await this.sql`
      SELECT count(*) AS uploaded, count(*) FILTER (WHERE approved IS NOT NULL) AS reviewed
      FROM kyb_documents WHERE merchant_id = ${merchantId}::uuid
    `) as unknown as Array<{ uploaded: string; reviewed: string }>;

    const uploaded = Number(counts[0].uploaded);
    const reviewed = Number(counts[0].reviewed);
    if (uploaded === 0) return { ok: false, reason: "No documents have been uploaded." };
    if (reviewed < uploaded) {
      return { ok: false, reason: `${uploaded - reviewed} document(s) still unreviewed.` };
    }

    await this.sql`
      UPDATE merchants
      SET status = 'active'::merchant_status,
          kyb_reviewed_at = now(), kyb_reviewed_by = ${adminId}::uuid,
          activated_at = COALESCE(activated_at, now()),
          daily_volume_cap_minor = ${riskTier.dailyCapMinor.toString()}::bigint,
          per_txn_max_minor = ${riskTier.perTxnMaxMinor.toString()}::bigint,
          rolling_reserve_bps = ${riskTier.reserveBps},
          settlement_delay_days = ${riskTier.settlementDays}
      WHERE id = ${merchantId}::uuid
    `;
    await this.audit(adminId, merchantId, "merchant.kyb_approved", { riskTier: { ...riskTier, dailyCapMinor: riskTier.dailyCapMinor.toString(), perTxnMaxMinor: riskTier.perTxnMaxMinor.toString() } });
    return { ok: true };
  }

  async rejectKyb(idOrPublicId: string, adminId: string, reason: string): Promise<boolean> {
    const merchantId = await this.resolveMerchantId(idOrPublicId);
    if (!merchantId) return false;
    await this.sql`
      UPDATE merchants
      SET status = 'kyb_rejected'::merchant_status,
          kyb_reviewed_at = now(), kyb_reviewed_by = ${adminId}::uuid,
          kyb_reject_reason = ${reason}
      WHERE id = ${merchantId}::uuid
    `;
    await this.audit(adminId, merchantId, "merchant.kyb_rejected", { reason });
    return true;
  }

  async reviewDocument(docId: string, adminId: string, approved: boolean, reason?: string): Promise<void> {
    await this.sql`
      UPDATE kyb_documents
      SET reviewed_at = now(), reviewed_by = ${adminId}::uuid,
          approved = ${approved}, reject_reason = ${reason ?? null}
      WHERE id = ${docId}::uuid
    `;
    await this.audit(adminId, null, approved ? "document.approved" : "document.rejected", { docId, reason });
  }

  /**
   * Resolve a merchant identifier to the internal merchants.id.
   *
   * The admin console addresses merchants by public_id (mch_…) —
   * that is what the URLs carry — while the write methods below key
   * on the internal UUID. Passing a public_id straight into a ::uuid
   * cast is a Postgres error and a 500 (this is why Suspend failed
   * from the dashboard while the read endpoints, which look up by
   * public_id, worked). Accept both forms here so every caller is
   * safe. Returns null when no merchant matches either form.
   */
  private async resolveMerchantId(idOrPublicId: string): Promise<string | null> {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrPublicId)) {
      return idOrPublicId;
    }
    const rows = (await this.sql`
      SELECT id FROM merchants WHERE public_id = ${idOrPublicId}
    `) as unknown as Array<{ id: string }>;
    return rows.length ? String(rows[0].id) : null;
  }

  /**
   * Suspend an account.
   *
   * Immediate: live keys stop working on the next request because
   * authentication checks merchant status every time. Sessions are
   * revoked too, so an open dashboard tab cannot keep acting.
   *
   * Deliberately does NOT touch the ledger. Money already owed to
   * the merchant stays owed. Suspension stops new activity; it is
   * not confiscation, and conflating the two would be both wrong
   * and very hard to unwind.
   */
  async suspendMerchant(idOrPublicId: string, adminId: string, reason: string): Promise<boolean> {
    const merchantId = await this.resolveMerchantId(idOrPublicId);
    if (!merchantId) return false;
    await this.sql`
      UPDATE merchants
      SET status = 'suspended'::merchant_status,
          suspended_at = now(), suspended_by = ${adminId}::uuid, suspended_reason = ${reason}
      WHERE id = ${merchantId}::uuid
    `;
    await this.sql`
      UPDATE sessions SET revoked_at = now(), revoked_reason = 'merchant suspended'
      WHERE merchant_user_id IN (SELECT id FROM merchant_users WHERE merchant_id = ${merchantId}::uuid)
        AND revoked_at IS NULL
    `;
    await this.audit(adminId, merchantId, "merchant.suspended", { reason });
    return true;
  }

  async reinstateMerchant(idOrPublicId: string, adminId: string, note: string): Promise<boolean> {
    const merchantId = await this.resolveMerchantId(idOrPublicId);
    if (!merchantId) return false;
    await this.sql`
      UPDATE merchants
      SET status = 'active'::merchant_status, suspended_at = NULL,
          suspended_by = NULL, suspended_reason = NULL
      WHERE id = ${merchantId}::uuid
    `;
    await this.audit(adminId, merchantId, "merchant.reinstated", { note });
    return true;
  }

  /**
   * Set (or clear) a merchant's collection-fee overrides.
   *
   * The override columns (migration 015) have been READ at charge time
   * since they landed — resolveFeeConfig() prefers them over the global
   * env config — but nothing ever wrote them, so a merchant's rate
   * could only be changed by hand in SQL. This is the write path.
   *
   * `feeBps: null` clears the commission override back to the global
   * default; `reserveBps: undefined` leaves the reserve override
   * untouched, `null` clears it. The two stay separate on purpose:
   * the commission is our revenue, the reserve is a rolling
   * withholding that is credited back — different money, different
   * conversation with the merchant.
   *
   * Only FUTURE charges see the new rate: a charge's fee is pinned
   * on the charge row at collection time, so this is never
   * retroactive. Returns null when no such merchant exists.
   */
  async updateMerchantFees(
    idOrPublicId: string, adminId: string,
    fees: { feeBps?: number | null; reserveBps?: number | null; customerFeeBps?: number | null },
  ): Promise<{ feeAkwaPayBpsOverride: number | null; feeReserveBpsOverride: number | null; customerFeeBpsOverride: number | null } | null> {
    const merchantId = await this.resolveMerchantId(idOrPublicId);
    if (!merchantId) return null;
    const rows = (await this.sql`
      SELECT fee_akwapay_bps_override, fee_reserve_bps_override, customer_fee_bps
      FROM merchants WHERE id = ${merchantId}::uuid
    `) as unknown as Array<{
      fee_akwapay_bps_override: number | null;
      fee_reserve_bps_override: number | null;
      customer_fee_bps: number | null;
    }>;
    if (!rows.length) return null;

    const before = rows[0];
    const nextFee = fees.feeBps === undefined ? before.fee_akwapay_bps_override : fees.feeBps;
    const nextReserve = fees.reserveBps === undefined ? before.fee_reserve_bps_override : fees.reserveBps;
    const nextCustomerFee = (fees.customerFeeBps === undefined ? before.customer_fee_bps : fees.customerFeeBps) ?? null;

    await this.sql`
      UPDATE merchants
      SET fee_akwapay_bps_override = ${nextFee}, fee_reserve_bps_override = ${nextReserve},
          customer_fee_bps = ${nextCustomerFee}
      WHERE id = ${merchantId}::uuid
    `;
    await this.audit(adminId, merchantId, "merchant.fees_updated", {
      feePrimeMarketPayBps: { from: before.fee_akwapay_bps_override, to: nextFee },
      feeReserveBps: { from: before.fee_reserve_bps_override, to: nextReserve },
      customerFeeBps: { from: before.customer_fee_bps, to: nextCustomerFee },
    });
    return { feeAkwaPayBpsOverride: nextFee, feeReserveBpsOverride: nextReserve, customerFeeBpsOverride: nextCustomerFee };
  }

  async updateMerchantMethods(
    idOrPublicId: string, adminId: string,
    methods: { momo?: boolean; card?: boolean; bank?: boolean },
  ): Promise<{ momo: boolean; card: boolean; bank: boolean } | null> {
    const merchantId = await this.resolveMerchantId(idOrPublicId);
    if (!merchantId) return null;
    const rows = (await this.sql`
      SELECT momo_enabled, card_enabled, bank_enabled
      FROM merchants WHERE id = ${merchantId}::uuid
    `) as unknown as Array<{ momo_enabled: boolean; card_enabled: boolean; bank_enabled: boolean }>;
    if (!rows.length) return null;
    const before = { momo: rows[0].momo_enabled !== false, card: rows[0].card_enabled !== false, bank: rows[0].bank_enabled !== false };
    const next = {
      momo: methods.momo ?? before.momo,
      card: methods.card ?? before.card,
      bank: methods.bank ?? before.bank,
    };
    await this.sql`
      UPDATE merchants
      SET momo_enabled = ${next.momo}, card_enabled = ${next.card}, bank_enabled = ${next.bank}
      WHERE id = ${merchantId}::uuid
    `;
    await this.audit(adminId, merchantId, "merchant.methods_updated", { from: before, to: next });
    return next;
  }

  /* ---------------- applications ---------------- */

  /**
   * The review queue.
   *
   * Ordered by review_due_at, so whoever we promised a decision to
   * soonest surfaces first. Ordering by newest would mean the person
   * who has waited six days sits below one who applied this morning.
   */
  async listApplications(filter: { status?: string; limit?: number } = {}) {
    // Migration 019 adds requested_commission_bps + the contact columns.
    // Pre-019 they do not exist and naming them would 42703 the whole
    // review queue — probe and read NULLs for them instead (same guard
    // as the admin settings surface).
    let hasFeeCols = false;
    try {
      const probe = (await this.sql`
        SELECT 1 AS ok FROM information_schema.columns
        WHERE table_name = 'merchant_applications' AND column_name = 'requested_commission_bps'
        LIMIT 1
      `) as unknown as Array<{ ok: number }>;
      hasFeeCols = probe.length > 0;
    } catch { hasFeeCols = false; }

    const feeCols = hasFeeCols
      ? this.sql`a.requested_commission_bps, a.contact_name, a.contact_phone, a.contact_email,`
      : this.sql`NULL AS requested_commission_bps, NULL AS contact_name, NULL AS contact_phone, NULL AS contact_email,`;
    const rows = (await this.sql`
      SELECT a.id, a.public_id, a.status, a.legal_name, a.trading_name, a.business_type,
             a.sector, a.tin, a.registration_number, a.website, a.city, a.region,
             ${feeCols}
             a.expected_monthly_volume_minor::text AS volume,
             a.submitted_at, a.review_due_at, a.created_at,
             u.email, u.full_name,
             COALESCE(o.n, 0) AS owners,
             COALESCE(o.peps, 0) AS peps,
             COALESCE(v.passed, 0) AS id_passed,
             COALESCE(v.total, 0) AS id_attempts,
             COALESCE(s.n, 0) AS accounts
      FROM merchant_applications a
      JOIN merchant_users u ON u.id = a.user_id
      LEFT JOIN LATERAL (
        SELECT count(*) AS n, count(*) FILTER (WHERE is_pep) AS peps
        FROM business_owners WHERE application_id = a.id
      ) o ON true
      LEFT JOIN LATERAL (
        SELECT count(*) FILTER (WHERE status = 'passed') AS passed, count(*) AS total
        FROM identity_verifications WHERE application_id = a.id
      ) v ON true
      LEFT JOIN LATERAL (
        SELECT count(*) AS n FROM settlement_accounts WHERE application_id = a.id
      ) s ON true
      WHERE (${filter.status ?? null}::text IS NULL OR a.status::text = ${filter.status ?? null})
      ORDER BY a.review_due_at ASC NULLS LAST, a.created_at ASC
      LIMIT ${filter.limit ?? 50}
    `) as unknown as Array<Record<string, unknown>>;
    return rows;
  }

  /** Everything a reviewer needs on one screen. */
  async applicationDetail(publicId: string) {
    const [app] = (await this.sql`
      SELECT a.*, u.email, u.full_name, u.phone
      FROM merchant_applications a
      JOIN merchant_users u ON u.id = a.user_id
      WHERE a.public_id = ${publicId}
    `) as unknown as Array<Record<string, unknown>>;
    if (!app) return null;

    const id = app.id as string;
    const [owners, verifications, documents, accounts, terms] = await Promise.all([
      this.sql`SELECT * FROM business_owners WHERE application_id = ${id}::uuid ORDER BY created_at`,
      this.sql`SELECT id, provider, provider_job_id, status, liveness_passed, face_match_passed,
                      id_authority_checked, id_type, id_number_last4, result_text, attempted_at
               FROM identity_verifications WHERE application_id = ${id}::uuid ORDER BY attempted_at DESC`,
      this.sql`SELECT id, doc_type, original_filename, uploaded_at, approved, reject_reason
               FROM kyb_documents WHERE application_id = ${id}::uuid ORDER BY uploaded_at`,
      this.sql`SELECT * FROM settlement_accounts WHERE application_id = ${id}::uuid`,
      this.sql`SELECT document, version, accepted_at, ip::text AS ip
               FROM terms_acceptances WHERE application_id = ${id}::uuid ORDER BY accepted_at`,
    ]);

    return { application: app, owners, verifications, documents, accounts, terms };
  }

  /**
   * Approve an application and create the merchant.
   *
   * This is the moment an account can take real money, so it does
   * several things atomically-ish and records every one of them:
   * creates the merchant, links the application, promotes the user,
   * copies the settlement account across, and issues live keys.
   */
  async approveApplication(publicId: string, adminId: string, riskTier: {
    dailyCapMinor: bigint; perTxnMaxMinor: bigint; reserveBps: number; settlementDays: number;
  }): Promise<{ ok: boolean; reason?: string; merchantPublicId?: string }> {
    const [app] = (await this.sql`
      SELECT a.id, a.user_id, a.legal_name, a.trading_name, a.status
      FROM merchant_applications a WHERE a.public_id = ${publicId}
    `) as unknown as Array<Record<string, string>>;
    if (!app) return { ok: false, reason: "No such application." };
    if (app.status === "approved") return { ok: false, reason: "Already approved." };

    // Approval is decided on what the application actually collects:
    // the business identity, acceptance of all three terms documents
    // (owner decision, 2026-10-08), and — SUPERSEDING the 2026-10-07
    // loosening, owner order 2026-12-13 — the Ghana Card: front and
    // back uploaded and a valid-format card number on file. Nobody
    // goes live until the owner approves the card, and this is the
    // moment live starts, so the card is re-checked here even
    // though submission already requires it: an application
    // submitted before the order cannot slip through. Owners,
    // identity verification and the settlement account are still
    // completed AFTER approval — they gate payouts, not approval.
    // The counts are still read and recorded in the audit entry
    // below, so what was on file at decision time stays provable.
    const [checks] = (await this.sql`
      SELECT
        (SELECT count(*) FROM business_owners WHERE application_id = ${app.id}::uuid) AS owners,
        (SELECT count(*) FROM identity_verifications
          WHERE application_id = ${app.id}::uuid AND status IN ('passed','manual_review')) AS ids,
        (SELECT count(*) FROM settlement_accounts WHERE application_id = ${app.id}::uuid) AS accounts,
        (SELECT count(*) FROM terms_acceptances WHERE application_id = ${app.id}::uuid) AS terms
    `) as unknown as Array<Record<string, string>>;

    if (Number(checks.terms) < 3) return { ok: false, reason: "Terms have not been accepted." };

    // doc_type::text + filtering here, so this runs on a pre-042
    // database too (where it simply finds no card — fail-closed).
    const cardDocs = (await this.sql`
      SELECT doc_type::text AS doc_type, approved, deleted_at
      FROM kyb_documents WHERE application_id = ${app.id}::uuid
    `) as unknown as Array<{ doc_type: string; approved: boolean | null; deleted_at: unknown }>;
    const cardOnFile = (docType: string) =>
      cardDocs.some((d) => d.doc_type === docType && !d.deleted_at && d.approved !== false);
    if (!cardOnFile("ghana_card_front")) {
      return { ok: false, reason: "Ghana Card front has not been uploaded." };
    }
    if (!cardOnFile("ghana_card_back")) {
      return { ok: false, reason: "Ghana Card back has not been uploaded." };
    }

    const ownerNumbers = (await this.sql`
      SELECT ghana_card_number FROM business_owners
      WHERE application_id = ${app.id}::uuid
    `) as unknown as Array<{ ghana_card_number: string | null }>;
    const cardCandidates: Array<string | null> =
      ownerNumbers.map((r) => r.ghana_card_number);
    try {
      const probe = (await this.sql`
        SELECT 1 AS ok FROM information_schema.columns
        WHERE table_name = 'merchant_applications' AND column_name = 'ghana_card_number'
        LIMIT 1
      `) as unknown as Array<{ ok: number }>;
      if (probe.length > 0) {
        const [row] = (await this.sql`
          SELECT ghana_card_number FROM merchant_applications
          WHERE id = ${app.id}::uuid
        `) as unknown as Array<{ ghana_card_number: string | null }>;
        cardCandidates.push(row?.ghana_card_number ?? null);
      }
    } catch { /* pre-042: owner rows are the only source */ }
    if (!cardCandidates.some((n) => isValidGhanaCardNumber(n))) {
      return { ok: false, reason: "No valid Ghana Card number is on file." };
    }

    const merchantId = randomUUID();
    const merchantPublicId = `mch_${randomUUID().replace(/-/g, "").slice(0, 10)}`;

    // The application's trading name is the customer-facing name:
    // the checkout page prefers it (COALESCE trading, legal) and
    // the merchant entered it at application time — but approval
    // used to create the merchant with legal_name only, silently
    // dropping it, so every approved merchant's checkout showed the
    // legal name and the dashboard showed no trading name at all.
    // Copy it through (null when the applicant gave none).
    await this.sql`
      INSERT INTO merchants (id, public_id, legal_name, trading_name, status, activated_at,
                             daily_volume_cap_minor, per_txn_max_minor,
                             rolling_reserve_bps, settlement_delay_days,
                             kyb_reviewed_at, kyb_reviewed_by)
      VALUES (${merchantId}::uuid, ${merchantPublicId}, ${app.legal_name}, ${app.trading_name}, 'active'::merchant_status, now(),
              ${riskTier.dailyCapMinor.toString()}::bigint, ${riskTier.perTxnMaxMinor.toString()}::bigint,
              ${riskTier.reserveBps}, ${riskTier.settlementDays}, now(), ${adminId}::uuid)
    `;

    await this.sql`
      UPDATE merchant_applications
      SET status = 'approved'::application_status, merchant_id = ${merchantId}::uuid,
          decided_at = now(), decided_by = ${adminId}::uuid
      WHERE id = ${app.id}::uuid
    `;

    // The user becomes a member of the merchant they applied for.
    await this.sql`
      UPDATE merchant_users SET merchant_id = ${merchantId}::uuid WHERE id = ${app.user_id}::uuid
    `;

    // Test keys minted at signup had no merchant. Attach them now, so
    // the sandbox integration the merchant already built keeps working.
    await this.sql`
      UPDATE api_keys SET merchant_id = ${merchantId}::uuid
      WHERE merchant_id IS NULL AND created_by = ${app.user_id}::uuid
    `;

    await this.sql`
      UPDATE settlement_accounts SET merchant_id = ${merchantId}::uuid
      WHERE application_id = ${app.id}::uuid
    `;

    await this.audit(adminId, merchantId, "application.approved", {
      applicationId: publicId,
      riskTier: { ...riskTier, dailyCapMinor: riskTier.dailyCapMinor.toString(), perTxnMaxMinor: riskTier.perTxnMaxMinor.toString() },
      onFileAtApproval: {
        owners: Number(checks.owners), identityVerifications: Number(checks.ids),
        settlementAccounts: Number(checks.accounts), termsAcceptances: Number(checks.terms),
        ghanaCardFront: true, ghanaCardBack: true, ghanaCardNumber: true,
      },
    });

    return { ok: true, merchantPublicId };
  }

  async rejectApplication(publicId: string, adminId: string, reason: string): Promise<void> {
    await this.sql`
      UPDATE merchant_applications
      SET status = 'rejected'::application_status, decided_at = now(),
          decided_by = ${adminId}::uuid, decision_note = ${reason}
      WHERE public_id = ${publicId}
    `;
    await this.audit(adminId, null, "application.rejected", { applicationId: publicId, reason });
  }

  /** Ask for more, rather than rejecting over a missing document. */
  async requestMoreInfo(publicId: string, adminId: string, request: string): Promise<void> {
    await this.sql`
      UPDATE merchant_applications
      SET status = 'more_info_needed'::application_status, more_info_request = ${request}
      WHERE public_id = ${publicId}
    `;
    await this.audit(adminId, null, "application.more_info_requested", { applicationId: publicId, request });
  }

  async claimForReview(publicId: string, adminId: string): Promise<void> {
    await this.sql`
      UPDATE merchant_applications
      SET status = 'under_review'::application_status
      WHERE public_id = ${publicId} AND status = 'submitted'
    `;
    await this.audit(adminId, null, "application.claimed", { applicationId: publicId });
  }

  /* ---------------- payouts ---------------- */

  async listPayouts(filter: { status?: string; limit?: number } = {}) {
    const rows = (await this.sql`
      SELECT p.id, p.public_id, p.amount_minor::text AS amount, p.currency, p.status,
             p.commission_minor::text AS commission, p.net_minor::text AS net,
             p.provider_key,
             p.destination_kind, p.destination_account, p.destination_name, p.destination_network,
             p.requested_at, p.failure_reason, p.source, p.scheduled_for,
             p.eligible_at, p.authorized_at, p.rejected_at,
             m.public_id AS merchant_public_id, m.legal_name,
             (SELECT mu.email FROM merchant_users mu
               WHERE mu.merchant_id = m.id
               ORDER BY mu.created_at ASC LIMIT 1) AS merchant_email,
             COALESCE(a.approvals, 0) AS approvals,
             COALESCE((
               SELECT json_agg(json_build_object(
                 'adminName', au.name, 'decision', pa.decision,
                 'note', pa.note, 'at', pa.created_at
               ) ORDER BY pa.created_at)
               FROM payout_approvals pa
               JOIN admin_users au ON au.id = pa.admin_user_id
               WHERE pa.payout_id = p.id
             ), '[]'::json) AS decisions
      FROM payouts p
      -- LEFT JOIN: admin direct withdrawals (source
      -- 'admin_withdrawal', owner order 2026-11-28) carry no
      -- merchant, and an inner join would hide them from this
      -- list entirely. Their merchant fields read null below.
      LEFT JOIN merchants m ON m.id = p.merchant_id
      LEFT JOIN LATERAL (
        SELECT count(*) AS approvals FROM payout_approvals
        WHERE payout_id = p.id AND decision = 'approve'
      ) a ON true
      WHERE (${filter.status ?? null}::text IS NULL OR p.status::text = ${filter.status ?? null})
      ORDER BY p.requested_at DESC
      LIMIT ${filter.limit ?? 50}
    `) as unknown as Array<Record<string, string | number>>;

    return rows.map((r) => ({
      id: r.id as string,
      publicId: r.public_id as string,
      amountMinor: BigInt(r.amount as string),
      // Withdrawal commission and the net the merchant actually
      // receives (migration 012). Approving a payout without seeing
      // the split is how the wrong amount gets defended later.
      commissionMinor: BigInt(r.commission as string),
      netMinor: BigInt(r.net as string),
      currency: r.currency as string,
      status: r.status as PayoutStatus,
      // The provider stamped on the row ('paystack', a historical
      // gateway label, 'manual' for a manual payout, null on rows
      // that predate the column) — historical labels render as-is.
      providerKey: (r.provider_key as string) ?? null,
      destination: {
        kind: r.destination_kind as string,
        account: r.destination_account as string,
        name: r.destination_name as string,
        network: (r.destination_network as string) ?? null,
      },
      requestedAt: r.requested_at as string,
      failureReason: (r.failure_reason as string) ?? null,
      // Where the request came from (merchant tap vs the nightly
      // auto-withdrawal) and when an automatic one is due — the
      // admin details view shows the full record, not a summary.
      source: (r.source as string) ?? "merchant_requested",
      scheduledFor: (r.scheduled_for as string) ?? null,
      eligibleAt: (r.eligible_at as string) ?? null,
      authorizedAt: (r.authorized_at as string) ?? null,
      rejectedAt: (r.rejected_at as string) ?? null,
      // Null on admin direct withdrawals: no merchant is involved.
      merchantPublicId: (r.merchant_public_id as string) ?? null,
      merchantName: (r.legal_name as string) ?? null,
      merchantEmail: (r.merchant_email as string) ?? null,
      approvals: Number(r.approvals),
      decisions: (r.decisions as unknown as Array<{
        adminName: string; decision: string; note: string | null; at: string;
      }>) ?? [],
    }));
  }

  /* ---------------- platform overview ---------------- */

  async platformStats(mode: Mode) {
    const rows = (await this.sql`
      SELECT
        (SELECT count(*) FROM merchants)                                             AS merchants_total,
        (SELECT count(*) FROM merchants WHERE status = 'active')                     AS merchants_active,
        -- Applications waiting on us, not merchants. Under the two-stage
        -- flow a merchant row does not exist until approval, so counting
        -- merchants would always report zero.
        (SELECT count(*) FROM merchant_applications
          WHERE status IN ('submitted','under_review','more_info_needed'))            AS merchants_pending,
        (SELECT count(*) FROM merchants WHERE status = 'suspended')                  AS merchants_suspended,
        (SELECT count(*) FROM charges WHERE mode = ${mode}::api_mode
           AND status IN ('unknown','manual_review'))                                AS charges_unresolved,
        -- Stuck payments (2026-11-27 never-again guardrail): live
        -- charges still non-terminal past STUCK_CHARGE_MINUTES. The
        -- 2026-11-27 stall ran 40 minutes with 7 charges resolving 0
        -- and the Overview showed nothing wrong — chargesUnresolved
        -- only counts 'unknown'/'manual_review', so a charge stalled
        -- in 'processing' was invisible here. This count + the oldest
        -- charge's id/age drive the red banner on the Overview page.
        (SELECT count(*) FROM charges WHERE mode = ${mode}::api_mode
           AND status IN ('processing','unknown','requires_action')
           AND created_at < now() - make_interval(mins => ${STUCK_CHARGE_MINUTES})) AS charges_stuck,
        (SELECT public_id FROM charges WHERE mode = ${mode}::api_mode
           AND status IN ('processing','unknown','requires_action')
           AND created_at < now() - make_interval(mins => ${STUCK_CHARGE_MINUTES})
           ORDER BY created_at ASC LIMIT 1)                                          AS oldest_stuck_charge_id,
        (SELECT EXTRACT(EPOCH FROM (now() - created_at)) / 60 FROM charges WHERE mode = ${mode}::api_mode
           AND status IN ('processing','unknown','requires_action')
           AND created_at < now() - make_interval(mins => ${STUCK_CHARGE_MINUTES})
           ORDER BY created_at ASC LIMIT 1)                                          AS oldest_stuck_age_minutes,
        (SELECT count(*) FROM review_items WHERE resolved_at IS NULL)                AS review_open,
        (SELECT count(*) FROM complaints WHERE resolved_at IS NULL)                  AS complaints_open,
        (SELECT count(*) FROM payouts WHERE status IN ('requested','pending_approval')) AS payouts_waiting,
        -- Failed / unknown payouts (owner order, 2026-11-27): a payout
        -- the provider refused is 'failed', a timeout is 'unknown' --
        -- both need a human, so the Overview's Needs attention counts
        -- them. Same unscoped pattern as payouts_waiting above.
        (SELECT count(*) FROM payouts WHERE status = 'failed')                AS payouts_failed,
        (SELECT count(*) FROM payouts WHERE status = 'unknown')               AS payouts_unknown,
        (SELECT count(*) FROM webhook_deliveries WHERE dead_at IS NOT NULL)          AS webhooks_dead,
        -- Money made TODAY: the REQUESTED total of succeeded charges
        -- since midnight — never the grossed total. charges.amount_minor
        -- is what the customer paid (requested + the customer's 3%),
        -- and the 3% is BACKGROUND (owner order, 2026-11-27): it must
        -- never be added to any amount shown or credited on the
        -- admin/merchant side. The pin (akwapay_fee_minor) holds the
        -- booked customer fee, so requested = amount − pin — the same
        -- basis /v1/me/stats already uses. Unpinned legacy charges
        -- carry no pin and read unchanged. Ghana is GMT (UTC+0), so
        -- date_trunc('day', now()) IS Ghana midnight — no timezone
        -- conversion. GHS only: NGN charges exist too and must never
        -- be added to a cedi figure.
        (SELECT COALESCE(SUM(amount_minor - COALESCE(akwapay_fee_minor, 0)), 0) FROM charges
          WHERE mode = ${mode}::api_mode AND currency = 'GHS'
            AND status = 'succeeded'
            AND created_at >= date_trunc('day', now()))                               AS today_volume_minor,
        -- Total 5% commission kept: the commission is taken at the
        -- MOVE into the payout account (never at the send), and the
        -- move row's commission_minor is what the ledger books to
        -- fee revenue — so the sum over payout_moves is the total
        -- kept, all time. GHS only, same reason as above.
        (SELECT COALESCE(SUM(commission_minor), 0) FROM payout_moves
          WHERE mode = ${mode}::api_mode AND currency = 'GHS')                        AS commission_total_minor,
        -- The BASE the commission was taken from: the total moved
        -- into payout accounts, all time. The hero shows the
        -- commission next to "Made today", which reads as 5% of
        -- today's takings — it is not. The withdrawn total is what
        -- the 5% was taken from, so the hero shows it next to the
        -- figure (owner order, 2026-11-27). GHS only, same scope.
        (SELECT COALESCE(SUM(amount_minor), 0) FROM payout_moves
          WHERE mode = ${mode}::api_mode AND currency = 'GHS')                        AS withdrawn_total_minor,
        -- Last credit the sweep wrote: the newest collection_succeeded
        -- journal entry. The owner asked (2026-11-27) for proof the
        -- repaired sweep is actually crediting — this timestamp is it.
        -- If it predates the 65b971e deploy, the sweep has credited
        -- nothing since. journal_entries carries mode, so live-only.
        (SELECT MAX(created_at) FROM journal_entries
          WHERE mode = ${mode}::api_mode
            AND idempotency_key LIKE 'collection_succeeded:%')                         AS last_settlement_at
    `) as unknown as Array<Record<string, string>>;
    const r = rows[0];
    return {
      merchantsTotal: Number(r.merchants_total),
      merchantsActive: Number(r.merchants_active),
      merchantsPending: Number(r.merchants_pending),
      merchantsSuspended: Number(r.merchants_suspended),
      chargesUnresolved: Number(r.charges_unresolved),
      chargesStuck: Number(r.charges_stuck),
      oldestStuckChargeId: (r.oldest_stuck_charge_id as string | null) ?? null,
      oldestStuckAgeMinutes: r.oldest_stuck_age_minutes != null ? Math.floor(Number(r.oldest_stuck_age_minutes)) : null,
      reviewOpen: Number(r.review_open),
      complaintsOpen: Number(r.complaints_open),
      payoutsWaiting: Number(r.payouts_waiting),
      payoutsFailed: Number(r.payouts_failed),
      payoutsUnknown: Number(r.payouts_unknown),
      webhooksDead: Number(r.webhooks_dead),
      todayVolumeMinor: Number(r.today_volume_minor),
      commissionTotalMinor: Number(r.commission_total_minor),
      withdrawnTotalMinor: Number(r.withdrawn_total_minor),
      lastSettlementAt: (r.last_settlement_at as string | null) ?? null,
    };
  }

  /**
   * Per-charge stuck list (2026-11-27, owner order: the banner shows
   * only a count, and "see not credited still" cannot be answered
   * from a count). Every live charge that is still unresolved:
   * processing/unknown/requires_action past STUCK_CHARGE_MINUTES,
   * plus manual_review at any age — manual_review is NOT in the
   * reconciliation sweep's NON_TERMINAL set, so a charge parked
   * there (e.g. by the amount-mismatch escalation) never auto-
   * resolves and must be visible here, or it vanishes from every
   * list the admin can see. Each row carries the one-line blocker
   * (`reason`) the admin acts on, and `isToday` so the owner can
   * tell today's confirmed payments from older leftovers
   * (e.g. a charge with no gateway reference, which can
   * never auto-resolve). Oldest first; capped at 20.
   */
  async listStuckCharges(mode: Mode, limit = 20): Promise<StuckChargeRow[]> {
    const rows = (await this.sql`
      SELECT c.public_id, c.status, c.amount_minor,
             COALESCE(c.akwapay_fee_minor, 0) AS fee_minor, c.currency,
             c.created_at,
             EXTRACT(EPOCH FROM (now() - c.created_at)) / 60 AS age_minutes,
             (c.created_at >= date_trunc('day', now())) AS is_today,
             m.legal_name AS merchant_name,
             la.provider_key,
             EXISTS(SELECT 1 FROM provider_attempts pa2
                      WHERE pa2.charge_id = c.id AND pa2.provider_ref IS NOT NULL) AS has_ref,
             ri.reason AS review_reason, ri.detail AS review_detail
        FROM charges c
        JOIN merchants m ON m.id = c.merchant_id
        LEFT JOIN LATERAL (
          SELECT provider_key FROM provider_attempts pa
           WHERE pa.charge_id = c.id ORDER BY pa.created_at DESC LIMIT 1
        ) la ON true
        LEFT JOIN LATERAL (
          SELECT reason, detail FROM review_items
           WHERE charge_id = c.id AND resolved_at IS NULL
           ORDER BY created_at DESC LIMIT 1
        ) ri ON true
       WHERE c.mode = ${mode}::api_mode
         AND ( (c.status IN ('processing','unknown','requires_action')
                AND c.created_at < now() - make_interval(mins => ${STUCK_CHARGE_MINUTES}))
               OR c.status = 'manual_review' )
       ORDER BY c.created_at ASC
       LIMIT ${limit}
    `) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const reviewReason = (r.review_reason as string | null) ?? null;
      const reviewDetail = (r.review_detail as string | null) ?? null;
      const hasRef = r.has_ref === true;
      const status = r.status as string;
      let reason: string;
      if (reviewReason) {
        reason = `Review: ${reviewReason}${reviewDetail ? ` — ${reviewDetail}` : ""}`;
      } else if (status === "manual_review") {
        reason =
          "In manual review with no open review item — check the worker log for the escalation line, then resolve by provider proof only.";
      } else if (!hasRef) {
        reason =
          "No provider reference — the prompt was never sent or the ref was never stamped, so the gateway cannot be asked about this charge.";
      } else if (status === "created") {
        reason = "Created, never initiated — no prompt sent, no debit possible.";
      } else {
        reason =
          "Awaiting provider answer — the gateway still returns unknown for this reference; the sweep keeps asking.";
      }
      return {
        publicId: r.public_id as string,
        merchantName: r.merchant_name as string,
        status,
        amountMinor: Number(r.amount_minor),
        requestedMinor: Number(r.amount_minor) - Number(r.fee_minor),
        currency: r.currency as string,
        createdAt: new Date(r.created_at as string).toISOString(),
        ageMinutes: Math.floor(Number(r.age_minutes)),
        isToday: r.is_today === true,
        providerKey: (r.provider_key as string | null) ?? null,
        hasRef,
        reviewReason,
        reviewDetail,
        reason,
      };
    });
  }

  async recentAudit(limit = 40) {
    const rows = (await this.sql`
      SELECT a.action, a.target, a.metadata, a.created_at, a.actor_type,
             au.name AS admin_name, m.legal_name AS merchant_name
      FROM audit_log a
      LEFT JOIN admin_users au ON au.id = a.actor_user_id
      LEFT JOIN merchants m ON m.id = a.merchant_id
      ORDER BY a.created_at DESC LIMIT ${limit}
    `) as unknown as Array<Record<string, unknown>>;
    return rows;
  }

  private async audit(adminId: string, merchantId: string | null, action: string, metadata: Record<string, unknown>) {
    await this.sql`
      INSERT INTO audit_log (merchant_id, actor_user_id, actor_type, action, metadata)
      VALUES (${merchantId}::uuid, ${adminId}::uuid, 'internal_admin', ${action}, ${JSON.stringify(metadata)}::jsonb)
    `;
  }
}

function mapAdmin(r: Record<string, string | null>): AdminUserRow {
  return {
    id: r.id as string,
    email: r.email as string,
    name: r.name as string,
    role: r.role as AdminRole,
    passwordHash: r.password_hash as string,
    disabledAt: r.disabled_at ? new Date(r.disabled_at) : null,
    totpEnabledAt: r.totp_enabled_at ? new Date(r.totp_enabled_at) : null,
  };
}
