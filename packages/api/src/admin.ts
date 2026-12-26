import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import {
  hashPassword,
  verifyPassword,
  mintSession,
  hashToken,
  sessionCookie,
  clearCookie,
  readCookie,
  can,
  MERCHANT_COOKIE,
  ADMIN_COOKIE,
  mintApiKey,
  type AdminRole,
} from "@primemarketpay/identity";
import type { AdminRepo, SessionRepo, IdentityRepo, DocumentStore, LedgerRepo, Vault } from "@primemarketpay/db";
import { listRefunds, decideRefund, type RefundSender } from "./refunds.js";
import {
  getPaystackSettings,
  getPaystackSettingsMasked,
  getPaystackToggles,
  paystackWebhookUrl,
  upsertPaystackSettings,
  presentPayoutStatus,
  payoutBuckets,
  payoutEligibleAt,
  todayCollectedMinor,
  insertMerchantNotification,
  getCommissionRates,
  updateCommissionRates,
  validateCommissionRates,
  type CommissionRates,
  type DispatchablePayout,
} from "@primemarketpay/db";
import { PaystackClient, modeFromSecretKey } from "@primemarketpay/provider-paystack";

/**
 * Auth and admin routes.
 *
 * TWO REALMS, DELIBERATELY SEPARATE
 *
 * Merchants sign in at /v1/auth/*, admins at /v1/admin/auth/*.
 * Different tables, different cookies, and the admin cookie is
 * scoped to /admin so it is never even sent on merchant routes.
 *
 * The alternative, one users table with a role column, means a
 * single forgotten WHERE clause promotes a merchant to
 * administrator. Two realms cannot be confused by a missing
 * predicate.
 */

const SESSION_TTL = 60 * 60 * 12;        // 12h for merchants
const ADMIN_SESSION_TTL = 60 * 60 * 4;   // 4h for admins: higher privilege, shorter window

export interface AuthDeps {
  readonly admin: AdminRepo;
  readonly sessions: SessionRepo;
  readonly identity: IdentityRepo;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql: any;
  readonly secure: boolean;
  readonly documents?: DocumentStore;
  readonly ledger?: LedgerRepo;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly providers?: Map<string, any>;
  readonly defaultProviderKey?: string;
  /** Customer-refund plumbing: the Paystack native refund sender.
   *  Absent sender = approvals park at 'approved'. */
  readonly refundSender?: RefundSender | null;
  /** Vault for sealing admin-set Paystack secrets. Absent
   *  → Paystack writes answer 501, exactly like webhook-endpoint
   *  registration without CREDENTIAL_VAULT_KEY. */
  readonly vault?: Vault | null;
  /** Public base of the ingress (callback) host, for the webhook URL
   *  the admin page must display. Defaults to CALLBACK_BASE_URL. */
  readonly callbackBaseUrl?: string;
  /** Rebuild the Paystack adapter from current credentials without
   *  a deploy (providers.ts ensurePaystackProvider). Absent → the
   *  reload endpoint answers 501. */
  readonly reloadPaystackProvider?: () => Promise<{
    registered: boolean;
    source: string;
    mode: "test" | "live" | null;
    error?: string;
  }>;
  /** Paystack account-name lookup for admin withdrawals —
   *  ADVISORY-ONLY: a missing name never refuses the withdrawal;
   *  the verified name replaces the admin-typed one when it comes
   *  back, otherwise the typed name stands. Wired in main.ts;
   *  absent → the typed name is used, unverified. */
  readonly lookupAccountName?: (input: {
    channel: 'mobile_money' | 'bank_transfer';
    msisdn?: string;
    network?: 'MTN' | 'TELECEL' | 'AIRTELTIGO';
    bankCode?: string;
    accountNumber?: string;
  }) => Promise<{ ok: true; accountName: string } | { ok: false; message: string; reason?: 'no_account' | 'no_name' | 'unavailable' }>;
  /** Instant dispatch for admin direct withdrawals (owner order,
   *  2026-11-28): the same one-shot dispatcher the merchant
   *  disburse endpoint uses (see me.ts). Wired in main.ts;
   *  absent → the row stays `approved` and the worker sweep
   *  sends it within the minute. */
  readonly dispatchPayoutNow?: (payout: DispatchablePayout) => Promise<void>;
  readonly log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

type Json = Record<string, unknown>;

export async function handleAuthRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: AuthDeps,
): Promise<boolean> {
  /* ============ merchant signup ============ */
  if (req.method === "POST" && path === "/v1/auth/register") {
    const body = await readJson(req);
    const email = String(body.email ?? "").trim().toLowerCase();
    const password = String(body.password ?? "");
    const business = String(body.business ?? "").trim();

    if (!email.includes("@") || !business) {
      return send(res, 400, { error: { code: "invalid_input", message: "Business name and a valid email are required." } });
    }
    if (password.length < 12) {
      return send(res, 400, {
        error: { code: "weak_password", message: "Password must be at least 12 characters." },
      });
    }

    const existing = (await deps.sql`SELECT 1 FROM merchant_users WHERE lower(email) = ${email}`) as unknown[];
    if (existing.length) {
      return send(res, 409, { error: { code: "email_in_use", message: "That email is already registered. Try signing in." } });
    }

    const userId = randomUUID();
    const pwHash = await hashPassword(password);

    await deps.sql`
      INSERT INTO merchant_users (id, merchant_id, email, password_hash, role, full_name, email_verified_at)
      VALUES (${userId}::uuid, NULL, ${email}, ${pwHash}, 'owner'::merchant_role, ${business}, now())
    `;

    const secret = mintApiKey("test", "secret");
    const publishable = mintApiKey("test", "publishable");
    for (const k of [secret, publishable]) {
      await deps.sql`
        INSERT INTO api_keys (merchant_id, mode, key_type, lookup_prefix, key_hash, last_four, label, created_by)
        VALUES (NULL, ${k.mode}::api_mode, ${k.keyType}::api_key_type,
                ${k.lookupPrefix}, ${k.keyHash}, ${k.lastFour}, 'Default', ${userId}::uuid)
      `;
    }

    const session = mintSession();
    await deps.sessions.create({ tokenHash: session.tokenHash, merchantUserId: userId, ttlSeconds: SESSION_TTL, ip: clientIp(req), userAgent: req.headers["user-agent"] });

    res.setHeader("set-cookie", sessionCookie(MERCHANT_COOKIE, session.token, { maxAgeSeconds: SESSION_TTL, secure: deps.secure }));
    deps.log("info", "user registered", { userId });

    return send(res, 201, {
      account: business,
      status: "user",
      test_keys: { secret: secret.plaintext, publishable: publishable.plaintext },
      next: "Your test keys work now. Apply to become a merchant when you are ready to take real money.",
    });
  }

  /* ============ merchant sign in ============ */
  if (req.method === "POST" && path === "/v1/auth/login") {
    const body = await readJson(req);
    const email = String(body.email ?? "").trim().toLowerCase();
    const password = String(body.password ?? "");

    const rows = (await deps.sql`
      SELECT mu.id, mu.password_hash, m.status, m.public_id
      FROM merchant_users mu
      LEFT JOIN merchants m ON m.id = mu.merchant_id
      WHERE lower(mu.email) = ${email}
    `) as Array<Record<string, string | null>>;

    const row = rows[0];
    const ok = row
      ? await verifyPassword(password, row.password_hash as string)
      : await verifyPassword(password, DUMMY_HASH);
    if (!row || !ok) {
      deps.log("warn", "failed merchant login", { email: mask(email), ip: clientIp(req) });
      return send(res, 401, { error: { code: "invalid_credentials", message: "Email or password is incorrect." } });
    }
    if (row.status === "suspended" || row.status === "closed") {
      return send(res, 403, { error: { code: "account_suspended", message: "This account cannot be used. Contact support." } });
    }

    const session = mintSession();
    await deps.sessions.create({ tokenHash: session.tokenHash, merchantUserId: row.id as string, ttlSeconds: SESSION_TTL, ip: clientIp(req), userAgent: req.headers["user-agent"] });
    res.setHeader("set-cookie", sessionCookie(MERCHANT_COOKIE, session.token, { maxAgeSeconds: SESSION_TTL, secure: deps.secure }));
    deps.log("info", "merchant user signed in", { userId: row.id, hasMerchant: Boolean(row.public_id) });
    return send(res, 200, {
      merchant_id: row.public_id,
      status: row.status ?? "user",
    });
  }

  if (req.method === "POST" && path === "/v1/auth/logout") {
    const token = readCookie(req.headers.cookie, MERCHANT_COOKIE);
    if (token) await deps.sessions.revoke(hashToken(token));
    res.setHeader("set-cookie", clearCookie(MERCHANT_COOKIE, "/", deps.secure));
    if (redirectBrowserToLogin(req, res, "/login")) return true;
    return send(res, 200, { ok: true });
  }

  /* ============ admin sign in ============ */
  if (req.method === "POST" && path === "/v1/admin/auth/login") {
    const body = await readJson(req);
    const email = String(body.email ?? "").trim().toLowerCase();
    const password = String(body.password ?? "");

    const admin = await deps.admin.findAdminByEmail(email);
    const ok = admin ? await verifyPassword(password, admin.passwordHash) : await verifyPassword(password, DUMMY_HASH);

    if (!admin || !ok || admin.disabledAt) {
      deps.log("error", "FAILED ADMIN LOGIN", { email: mask(email), ip: clientIp(req) });
      return send(res, 401, { error: { code: "invalid_credentials", message: "Email or password is incorrect." } });
    }

    const session = mintSession();
    await deps.sessions.create({ tokenHash: session.tokenHash, adminUserId: admin.id, ttlSeconds: ADMIN_SESSION_TTL, ip: clientIp(req), userAgent: req.headers["user-agent"] });
    await deps.admin.touchAdminLogin(admin.id);

    res.setHeader("set-cookie", sessionCookie(ADMIN_COOKIE, session.token, { maxAgeSeconds: ADMIN_SESSION_TTL, secure: deps.secure, path: "/" }));
    deps.log("info", "admin signed in", { adminId: admin.id, role: admin.role });
    return send(res, 200, { name: admin.name, role: admin.role });
  }

  if (req.method === "POST" && path === "/v1/admin/auth/logout") {
    const token = readCookie(req.headers.cookie, ADMIN_COOKIE);
    if (token) await deps.sessions.revoke(hashToken(token));
    res.setHeader("set-cookie", clearCookie(ADMIN_COOKIE, "/", deps.secure));
    if (redirectBrowserToLogin(req, res, "/admin/login")) return true;
    return send(res, 200, { ok: true });
  }

  /* ============ admin routes (all require a session) ============ */
  if (path.startsWith("/v1/admin/")) {
    const token = readCookie(req.headers.cookie, ADMIN_COOKIE);
    const subject = token ? await deps.sessions.resolve(hashToken(token)) : null;

    if (!subject || subject.kind !== "admin") {
      return send(res, 401, { error: { code: "not_authenticated", message: "Sign in to the admin console." } });
    }
    const role = (subject.role ?? "support") as AdminRole;
    const adminId = subject.userId;
    void deps.sessions.touch(hashToken(token!));

    const guard = (capability: string) => {
      if (can(role, capability)) return null;
      deps.log("warn", "admin denied", { adminId, role, capability });
      return send(res, 403, {
        error: { code: "forbidden", message: `A ${role} account cannot do this.` },
      });
    };

    /* ---- overview ---- */
    if (req.method === "GET" && path === "/v1/admin/overview") {
      const [stats, stuckCharges, audit] = await Promise.all([
        deps.admin.platformStats("live"),
        deps.admin.listStuckCharges("live"),
        deps.admin.recentAudit(25),
      ]);
      return send(res, 200, { stats, stuckCharges, audit, viewer: { role } });
    }

    /* ---- merchants ---- */
    if (req.method === "GET" && path === "/v1/admin/merchants") {
      const url = new URL(req.url ?? "/", "http://x");
      const merchants = await deps.admin.listMerchants({
        status: url.searchParams.get("status") ?? undefined,
        search: url.searchParams.get("q") ?? undefined,
      });
      return send(res, 200, {
        data: merchants.map((m) => ({ ...m, payableMinor: m.payableMinor.toString() })),
      });
    }

    const detail = /^\/v1\/admin\/merchants\/([A-Za-z0-9_]+)$/.exec(path);
    if (req.method === "GET" && detail) {
      const found = await deps.admin.merchantDetail(detail[1]);
      if (!found) return send(res, 404, { error: { code: "not_found", message: "No such merchant." } });
      return send(res, 200, jsonSafe(found));
    }

    const approve = /^\/v1\/admin\/merchants\/([A-Za-z0-9_-]+)\/approve$/.exec(path);
    if (req.method === "POST" && approve) {
      const denied = guard("kyb.decide"); if (denied) return true;
      const body = await readJson(req);
      const result = await deps.admin.approveKyb(approve[1], adminId, {
        dailyCapMinor: BigInt(Number(body.daily_cap_minor ?? 1_000_000)),
        perTxnMaxMinor: BigInt(Number(body.per_txn_max_minor ?? 50_000)),
        reserveBps: Number(body.reserve_bps ?? 500),
        settlementDays: Number(body.settlement_days ?? 1),
      });
      if (!result.ok) return send(res, 409, { error: { code: "documents_incomplete", message: result.reason } });
      return send(res, 200, { ok: true });
    }

    const reject = /^\/v1\/admin\/merchants\/([A-Za-z0-9_-]+)\/reject$/.exec(path);
    if (req.method === "POST" && reject) {
      const denied = guard("kyb.decide"); if (denied) return true;
      const body = await readJson(req);
      const reason = String(body.reason ?? "").trim();
      if (!reason) return send(res, 400, { error: { code: "reason_required", message: "Say why, so the merchant can fix it." } });
      const rejected = await deps.admin.rejectKyb(reject[1], adminId, reason);
      if (!rejected) return send(res, 404, { error: { code: "not_found", message: "No such merchant." } });
      return send(res, 200, { ok: true });
    }

    const suspend = /^\/v1\/admin\/merchants\/([A-Za-z0-9_-]+)\/suspend$/.exec(path);
    if (req.method === "POST" && suspend) {
      const denied = guard("merchants.suspend"); if (denied) return true;
      const body = await readJson(req);
      const reason = String(body.reason ?? "").trim();
      if (!reason) return send(res, 400, { error: { code: "reason_required", message: "A suspension must have a recorded reason." } });
      const suspended = await deps.admin.suspendMerchant(suspend[1], adminId, reason);
      if (!suspended) return send(res, 404, { error: { code: "not_found", message: "No such merchant." } });
      deps.log("warn", "merchant suspended", { merchantId: suspend[1], adminId, reason });
      return send(res, 200, { ok: true });
    }

    const reinstate = /^\/v1\/admin\/merchants\/([A-Za-z0-9_-]+)\/reinstate$/.exec(path);
    if (req.method === "POST" && reinstate) {
      const denied = guard("merchants.suspend"); if (denied) return true;
      const body = await readJson(req);
      const reinstated = await deps.admin.reinstateMerchant(reinstate[1], adminId, String(body.note ?? ""));
      if (!reinstated) return send(res, 404, { error: { code: "not_found", message: "No such merchant." } });
      return send(res, 200, { ok: true });
    }

    /*
     * PATCH /v1/admin/merchants/:id/fees — set a merchant's
     * collection-fee overrides (migration 015 columns).
     *
     * Guarded by income.read, which is exactly the finance + owner
     * set: changing what a merchant is charged is a money decision,
     * and the people who can see platform income are the people who
     * may make it. A null fee_bps clears the override back to the
     * global default; omitting reserve_bps leaves it untouched.
     */
    const fees = /^\/v1\/admin\/merchants\/([A-Za-z0-9_-]+)\/fees$/.exec(path);
    if (req.method === "PATCH" && fees) {
      const denied = guard("income.read"); if (denied) return true;
      const body = await readJson(req);

      const hasFee = Object.prototype.hasOwnProperty.call(body, "fee_bps");
      const hasCustomerFee = Object.prototype.hasOwnProperty.call(body, "customer_fee_bps");
      if (!hasFee && !hasCustomerFee) {
        return send(res, 400, {
          error: { code: "invalid_input", message: "Send fee_bps (withdrawal commission) and/or customer_fee_bps (this merchant's customer fee) — basis points, or null to use the platform default." },
        });
      }
      const feeBps = !hasFee ? undefined : body.fee_bps === null ? null : Number(body.fee_bps);
      if (feeBps !== undefined && feeBps !== null && (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000)) {
        return send(res, 400, {
          error: { code: "invalid_input", message: "fee_bps must be an integer between 0 and 10000 (0%–100%)." },
        });
      }
      const customerFeeBps = !hasCustomerFee ? undefined : body.customer_fee_bps === null ? null : Number(body.customer_fee_bps);
      if (customerFeeBps !== undefined && customerFeeBps !== null && (!Number.isInteger(customerFeeBps) || customerFeeBps < 0 || customerFeeBps > 2_000)) {
        return send(res, 400, {
          error: { code: "invalid_input", message: "customer_fee_bps must be an integer between 0 and 2000 (0%–20%), or null for the platform default." },
        });
      }
      let reserveBps: number | null | undefined;
      if (body.reserve_bps !== undefined) {
        reserveBps = body.reserve_bps === null ? null : Number(body.reserve_bps);
        if (reserveBps !== null && (!Number.isInteger(reserveBps) || reserveBps < 0 || reserveBps > 10_000)) {
          return send(res, 400, {
            error: { code: "invalid_input", message: "reserve_bps must be an integer between 0 and 10000 (0%–100%)." },
          });
        }
      }

      // The repo writes by internal UUID; the console addresses
      // merchants by public id. Resolve either, like payout decisions do.
      const found = (await deps.sql`
        SELECT id::text AS internal_id FROM merchants
        WHERE public_id = ${fees[1]} OR id::text = ${fees[1]}
      `) as Array<{ internal_id: string }>;
      if (!found.length) return send(res, 404, { error: { code: "not_found", message: "No such merchant." } });

      const result = await deps.admin.updateMerchantFees(found[0].internal_id, adminId, { feeBps, reserveBps, customerFeeBps });
      if (!result) return send(res, 404, { error: { code: "not_found", message: "No such merchant." } });

      deps.log("info", "merchant fees updated", { merchantId: fees[1], adminId, feeBps, reserveBps });
      return send(res, 200, {
        ok: true,
        fee_akwapay_bps_override: result.feeAkwaPayBpsOverride,
        fee_reserve_bps_override: result.feeReserveBpsOverride,
        customer_fee_bps_override: result.customerFeeBpsOverride,
        customer_fee_percent_override: result.customerFeeBpsOverride === null ? null : result.customerFeeBpsOverride / 100,
      });
    }

    const methodsRoute = /^\/v1\/admin\/merchants\/([A-Za-z0-9_-]+)\/methods$/.exec(path);
    if (req.method === "PATCH" && methodsRoute) {
      const denied = guard("merchants.suspend"); if (denied) return true;
      const body = await readJson(req);
      const methods: { momo?: boolean; card?: boolean; bank?: boolean } = {};
      for (const key of ["momo", "card", "bank"] as const) {
        if (body[key] !== undefined) {
          if (typeof body[key] !== "boolean") {
            return send(res, 400, { error: { code: "invalid_input", message: `${key} must be true or false.` } });
          }
          methods[key] = body[key];
        }
      }
      if (!Object.keys(methods).length) {
        return send(res, 400, { error: { code: "invalid_input", message: "Send at least one of momo, card or bank." } });
      }
      const result = await deps.admin.updateMerchantMethods(methodsRoute[1], adminId, methods);
      if (!result) return send(res, 404, { error: { code: "not_found", message: "No such merchant." } });
      deps.log("info", "merchant methods updated", { merchantId: methodsRoute[1], adminId, methods: result });
      return send(res, 200, { ok: true, methods: result });
    }

    const doc = /^\/v1\/admin\/documents\/([A-Za-z0-9-]+)\/review$/.exec(path);
    if (req.method === "POST" && doc) {
      const denied = guard("kyb.decide"); if (denied) return true;
      const body = await readJson(req);
      await deps.admin.reviewDocument(doc[1], adminId, Boolean(body.approved), body.reason ? String(body.reason) : undefined);
      return send(res, 200, { ok: true });
    }

    /* ---- applications ---- */
    if (req.method === "GET" && path === "/v1/admin/applications") {
      const url = new URL(req.url ?? "/", "http://x");
      const data = await deps.admin.listApplications({ status: url.searchParams.get("status") ?? undefined });
      return send(res, 200, jsonSafe({ data }));
    }

    const appDetail = /^\/v1\/admin\/applications\/([A-Za-z0-9_]+)$/.exec(path);
    if (req.method === "GET" && appDetail) {
      const found = await deps.admin.applicationDetail(appDetail[1]);
      if (!found) return send(res, 404, { error: { code: "not_found", message: "No such application." } });
      return send(res, 200, jsonSafe(found));
    }

    const appAction = /^\/v1\/admin\/applications\/([A-Za-z0-9_]+)\/(claim|approve|reject|request-info)$/.exec(path);
    if (req.method === "POST" && appAction) {
      const denied = guard("kyb.decide"); if (denied) return true;
      const [, publicId, action] = appAction;
      const body = await readJson(req);

      if (action === "claim") {
        await deps.admin.claimForReview(publicId, adminId);
        return send(res, 200, { status: "under_review" });
      }

      if (action === "approve") {
        const result = await deps.admin.approveApplication(publicId, adminId, {
          dailyCapMinor: BigInt(Number(body.daily_cap_minor ?? 1_000_000)),
          perTxnMaxMinor: BigInt(Number(body.per_txn_max_minor ?? 50_000)),
          reserveBps: Number(body.reserve_bps ?? 500),
          settlementDays: Number(body.settlement_days ?? 1),
        });
        if (!result.ok) return send(res, 409, { error: { code: "cannot_approve", message: result.reason } });
        deps.log("info", "application approved", { publicId, adminId, merchant: result.merchantPublicId });
        return send(res, 200, { status: "approved", merchant_id: result.merchantPublicId });
      }

      const text = String(body.reason ?? body.request ?? "").trim();
      if (!text) {
        return send(res, 400, {
          error: {
            code: "reason_required",
            message: "Say what is wrong, so the applicant can act on it.",
          },
        });
      }

      if (action === "reject") {
        await deps.admin.rejectApplication(publicId, adminId, text);
        return send(res, 200, { status: "rejected" });
      }
      await deps.admin.requestMoreInfo(publicId, adminId, text);
      return send(res, 200, { status: "more_info_needed" });
    }

    /* ---- viewing a document ---- */
    const docView = /^\/v1\/admin\/documents\/([A-Za-z0-9-]+)\/view$/.exec(path);
    if (req.method === "GET" && docView) {
      const denied = guard("kyb.decide"); if (denied) return true;
      if (!deps.documents) {
        return send(res, 503, { error: { code: "storage_unavailable", message: "Document storage is not configured." } });
      }

      const [doc] = (await deps.sql`
        SELECT d.id, d.storage_key, d.storage_backend, d.encryption_key_id, d.content_type,
               d.deleted_at, d.application_id, d.doc_type::text AS doc_type
        FROM kyb_documents d WHERE d.id = ${docView[1]}::uuid
      `) as Array<Record<string, string | null>>;

      if (!doc) return send(res, 404, { error: { code: "not_found", message: "No such document." } });
      if (doc.deleted_at) {
        return send(res, 410, {
          error: {
            code: "deleted",
            message: "This document passed its retention date and the image has been deleted. The decision record remains.",
          },
        });
      }

      await deps.sql`
        INSERT INTO document_access_log (document_id, admin_user_id, application_id, reason, ip, user_agent)
        VALUES (${doc.id}::uuid, ${adminId}::uuid, ${doc.application_id}::uuid,
                'application_review', ${clientIp(req)}::inet, ${req.headers["user-agent"] ?? null})
      `;
      deps.log("info", "identity document viewed", { documentId: doc.id, docType: doc.doc_type, adminId });

      try {
        const bytes = await deps.documents.get(
          doc.storage_key as string, doc.encryption_key_id ?? undefined, doc.storage_backend,
        );
        res.writeHead(200, {
          "content-type": doc.content_type ?? "image/jpeg",
          "content-length": bytes.length,
          "cache-control": "no-store, private",
          "content-disposition": "inline",
        });
        res.end(bytes);
        return true;
      } catch (err) {
        deps.log("error", "could not read document", { documentId: doc.id, error: String(err) });
        return send(res, 500, { error: { code: "unreadable", message: "The stored file could not be read." } });
      }
    }

    /* ---- recording a manual identity decision ---- */
    const idDecision = /^\/v1\/admin\/verifications\/([A-Za-z0-9-]+)\/decide$/.exec(path);
    if (req.method === "POST" && idDecision) {
      const denied = guard("kyb.decide"); if (denied) return true;
      const body = await readJson(req);

      const faceMatches = Boolean(body.face_matches_card);
      const cardGenuine = Boolean(body.card_appears_genuine);
      const detailsMatch = Boolean(body.details_match_application);
      const note = String(body.note ?? "").trim();

      const passed = faceMatches && cardGenuine && detailsMatch;
      if (!passed && !note) {
        return send(res, 400, {
          error: { code: "note_required", message: "Say what did not check out, so the applicant can respond." },
        });
      }

      await deps.sql`
        UPDATE identity_verifications SET
          status = ${passed ? "passed" : "failed"}::verification_status,
          face_matches_card = ${faceMatches},
          card_appears_genuine = ${cardGenuine},
          details_match_application = ${detailsMatch},
          reviewed_by = ${adminId}::uuid,
          reviewed_at = now(),
          reviewer_note = ${note || null},
          result_text = ${passed ? "Confirmed by a reviewer" : note},
          completed_at = now()
        WHERE id = ${idDecision[1]}::uuid
      `;
      deps.log("info", "manual identity decision", { verificationId: idDecision[1], adminId, passed });
      return send(res, 200, { status: passed ? "passed" : "failed" });
    }

    /* ---- who has looked at documents ---- */
    if (req.method === "GET" && path === "/v1/admin/document-access") {
      const denied = guard("*"); if (denied) return true;
      const rows = (await deps.sql`
        SELECT l.viewed_at, l.reason, l.ip::text AS ip,
               a.name AS admin_name, a.email AS admin_email,
               d.doc_type, ap.public_id AS application, ap.legal_name
        FROM document_access_log l
        JOIN admin_users a ON a.id = l.admin_user_id
        JOIN kyb_documents d ON d.id = l.document_id
        LEFT JOIN merchant_applications ap ON ap.id = l.application_id
        ORDER BY l.viewed_at DESC LIMIT 200
      `) as Array<Record<string, unknown>>;
      return send(res, 200, jsonSafe({ data: rows }));
    }

    /* ---- customer refunds (owner order, 2026-10-19) ----
     * Requests arrive verified from the public refund site; deciding
     * one is a payouts decision, so it rides the payouts capabilities.
     * Approving executes the Paystack native refund immediately
     * (see refunds.ts); a historical non-Paystack charge parks
     * for manual handling instead. */
    if (req.method === "GET" && path === "/v1/admin/refunds") {
      const denied = guard("payouts.read"); if (denied) return true;
      const url = new URL(req.url ?? "/", "http://x");
      const rows = await listRefunds(deps.sql, url.searchParams.get("status") ?? undefined);
      return send(res, 200, jsonSafe({ data: rows }));
    }

    const refundDecide = /^\/v1\/admin\/refunds\/([A-Za-z0-9_-]+)\/(approve|reject)$/.exec(path);
    if (req.method === "POST" && refundDecide) {
      const denied = guard("payouts.approve"); if (denied) return true;
      const outcome = await decideRefund(deps.sql, deps.refundSender ?? null, {
        publicId: refundDecide[1],
        adminId,
        action: refundDecide[2] as "approve" | "reject",
      });
      switch (outcome.outcome) {
        case "rejected":
          return send(res, 200, { ok: true, status: "rejected" });
        case "sent":
          return send(res, 200, { ok: true, status: "sent", refund_ref: outcome.refundRef });
        case "failed":
          return send(res, 200, { ok: false, status: "failed", message: outcome.detail });
        case "pending_settlement":
          return send(res, 200, { ok: false, status: "approved", message: outcome.detail });
        case "send_in_progress":
          return send(res, 409, {
            error: {
              code: "refund_send_in_progress",
              message: "A send for this refund started within the last 5 minutes — it may still be in flight. Check the gateway before trying again.",
            },
          });
        case "sender_unavailable":
          return send(res, 503, {
            error: {
              code: "refund_sender_unavailable",
              message: "Refund sending is not configured on this server; the request stays approved.",
            },
          });
        default:
          return send(res, 409, { error: { code: "not_pending", message: "That refund is not awaiting a decision." } });
      }
    }

    /* ---- payouts ---- */
    if (req.method === "GET" && path === "/v1/admin/payouts") {
      const denied = guard("payouts.read"); if (denied) return true;
      const url = new URL(req.url ?? "/", "http://x");
      // The console filters on the PRESENTED status: 'pending'
      // covers the stored 'requested' + 'pending_approval' rows.
      const wanted = url.searchParams.get("status") ?? undefined;
      const awaiting = wanted === "pending" || wanted === "awaiting_authorization";
      const payouts = await deps.admin.listPayouts({ status: awaiting ? undefined : wanted });
      return send(res, 200, {
        data: payouts
          .filter((p) => !awaiting || p.status === "requested" || p.status === "pending_approval")
          .map((p) => ({
          ...p,
          amountMinor: p.amountMinor.toString(),
          commissionMinor: p.commissionMinor.toString(),
          netMinor: p.netMinor.toString(),
          // Waiting on approval shows as 'pending' (owner order,
          // 2026-11-27) — never "awaiting approval".
          status: presentPayoutStatus(p.status),
          // The provider stamped on the row — the admin console
          // shows it beside each payout.
          providerKey: p.providerKey ?? null,
        })),
      });
    }

    /* ---- Paystack admin payout (owner order, 2026-12-25) ----
     * Admin-triggered disbursement to a merchant's MoMo/bank,
     * money moved by Paystack transfer. The payout OPENS only
     * when the money is ready for disbursement:
     *   ready   = payout-account balance − amounts already
     *             committed to approved/pending payouts
     *   pending = collections not yet settled (never payable)
     *   settled = main balance, not yet moved to payout account
     * The endpoint rejects plainly when the amount is not ready,
     * when Paystack payouts are switched off / keys missing, or
     * when the Paystack balance cannot cover it. The row rides
     * the SAME dispatcher as every payout (claim, re-query
     * before resend, deterministic transfer reference) — debit
     * once, never blind-resent, status tracked to completion. */
    const paystackPayoutClient = async (): Promise<PaystackClient | null> => {
      const stored = deps.vault
        ? await getPaystackSettings(deps.sql, deps.vault).catch(() => null)
        : null;
      const secretKey = stored?.secretKey ?? process.env.PAYSTACK_SECRET_KEY;
      if (!secretKey) return null;
      return new PaystackClient({ secretKey, baseUrl: process.env.PAYSTACK_BASE_URL || undefined });
    };

    const payoutReadiness = async (merchantPublicId: string) => {
      const [merchant] = (await deps.sql`
        SELECT id, public_id, legal_name, trading_name, status
        FROM merchants WHERE public_id = ${merchantPublicId}
      `) as Array<{ id: string; public_id: string; legal_name: string; trading_name: string | null; status: string }>;
      if (!merchant) return null;
      const stored = deps.vault
        ? await getPaystackSettings(deps.sql, deps.vault).catch(() => null)
        : null;
      const mode = modeFromSecretKey(stored?.secretKey ?? process.env.PAYSTACK_SECRET_KEY) ?? "live";
      const balanceOf = async (code: string): Promise<bigint> => {
        const [row] = (await deps.sql`
          SELECT COALESCE(SUM(ab.balance_minor), 0)::text AS balance
          FROM account_balances ab
          JOIN ledger_accounts la ON la.id = ab.account_id
          WHERE la.merchant_id = ${merchant.id}::uuid
            AND la.code = ${code} AND la.currency = 'GHS'
            AND la.mode = ${mode}::api_mode
        `) as Array<{ balance: string }>;
        return BigInt(row?.balance ?? "0");
      };
      const [payableMinor, payoutMinor, reserveMinor] = await Promise.all([
        balanceOf("merchant_payable"),
        balanceOf("merchant_payout"),
        balanceOf("merchant_reserve"),
      ]);
      const [resv] = (await deps.sql`
        SELECT COALESCE(SUM(amount_minor), 0)::text AS reserved
        FROM payouts
        WHERE merchant_id = ${merchant.id}::uuid
          AND source = 'payout_account'
          AND status IN ('awaiting_code'::payout_status, 'approved'::payout_status,
                         'requested'::payout_status, 'pending_approval'::payout_status)
          AND mode = ${mode}::api_mode
      `) as Array<{ reserved: string }>;
      const reservedMinor = BigInt(resv?.reserved ?? "0");
      const totalReadyMinor = payoutMinor - reservedMinor > 0n ? payoutMinor - reservedMinor : 0n;
      // Next-day rule: ready = yesterday-and-before money only.
      const now = new Date();
      const [todayCollected, proc] = await Promise.all([
        todayCollectedMinor(deps.sql, merchant.id, mode, "GHS", now),
        deps.sql`
          SELECT COALESCE(SUM(amount_minor), 0)::text AS processing
          FROM payouts
          WHERE merchant_id = ${merchant.id}::uuid
            AND status IN ('approved'::payout_status, 'processing'::payout_status, 'unknown'::payout_status)
            AND mode = ${mode}::api_mode
        ` as Promise<Array<{ processing: string }>>,
      ]);
      const buckets = payoutBuckets({
        payableMinor, payoutMinor, todayCollectedMinor: todayCollected,
        reservedMinor, processingMinor: BigInt(proc[0]?.processing ?? "0"), now,
      });
      const readyMinor = buckets.availableMinor;
      const [pend] = (await deps.sql`
        SELECT COALESCE(SUM(amount_minor - COALESCE(akwapay_fee_minor, 0)), 0)::text AS pending
        FROM charges
        WHERE merchant_id = ${merchant.id}::uuid
          AND mode = ${mode}::api_mode
          AND status::text IN ('created', 'requires_action', 'processing', 'unknown', 'manual_review')
      `) as Array<{ pending: string }>;
      const pendingMinor = BigInt(pend?.pending ?? "0");
      const toggles = await getPaystackToggles(deps.sql);
      const client = await paystackPayoutClient();
      let paystackBalanceMinor: bigint | null = null;
      let paystackMessage: string | null = null;
      if (client) {
        try {
          const balances = await client.getBalances();
          paystackMessage = balances.message;
          const ghs = balances.balances.find((b) => b.currency === "GHS");
          paystackBalanceMinor = balances.ok && ghs ? BigInt(ghs.balanceMinor) : null;
        } catch (err) {
          paystackMessage = String(err);
        }
      }
      const open = Boolean(client) && toggles.payoutsEnabled && readyMinor > 0n;
      const reason = !client
        ? "Paystack keys are not saved yet — add them in Settings → Paystack."
        : !toggles.payoutsEnabled
          ? "Paystack payouts are switched off in Settings → Paystack."
          : readyMinor <= 0n
            ? pendingMinor > 0n
              ? "Nothing is ready yet — collections are still pending settlement."
              : payableMinor > 0n
                ? buckets.pendingOpensTomorrowMinor > 0n
              ? "Today's collections open for payout tomorrow (next-day rule)."
              : "Money is settled in the main balance but not moved to the payout account yet."
                : "Nothing is ready for disbursement yet."
            : null;
      return {
        merchant, mode, payableMinor, payoutMinor, reserveMinor,
        reservedMinor, readyMinor, totalReadyMinor, buckets, pendingMinor, toggles,
        configured: Boolean(client), paystackBalanceMinor, paystackMessage,
        open, reason,
      };
    };

    const readinessJson = (r: NonNullable<Awaited<ReturnType<typeof payoutReadiness>>>) => ({
      merchant: {
        id: r.merchant.public_id,
        name: r.merchant.trading_name ?? r.merchant.legal_name,
        status: r.merchant.status,
      },
      currency: "GHS",
      mode: r.mode,
      ready_minor: Number(r.readyMinor),
      total_ready_minor: Number(r.totalReadyMinor),
      pending_tomorrow_minor: Number(r.buckets.pendingOpensTomorrowMinor),
      processing_minor: Number(r.buckets.processingMinor),
      opens_at: r.buckets.opensAt.toISOString(),
      pending_minor: Number(r.pendingMinor),
      settled_minor: Number(r.payableMinor),
      payout_account_minor: Number(r.payoutMinor),
      reserved_minor: Number(r.reservedMinor),
      reserve_minor: Number(r.reserveMinor),
      paystack_configured: r.configured,
      paystack_payouts_enabled: r.toggles.payoutsEnabled,
      paystack_balance_minor: r.paystackBalanceMinor != null ? Number(r.paystackBalanceMinor) : null,
      paystack_message: r.paystackMessage,
      open: r.open,
      reason: r.reason,
    });

    /* ---- payout authorization (owner order, 2026-12-26) ----
     * Every payout waits here: merchant requests, auto-withdrawal
     * candidates, admin-created payouts and admin direct
     * withdrawals all sit 'requested' (awaiting_authorization)
     * until an admin authorizes. Authorize re-checks the
     * next-day eligibility date AND that ready money still
     * covers the amount, flips the row to 'approved' atomically
     * (double-authorize and authorize-after-reject are
     * impossible — the UPDATE only matches a waiting/failed row),
     * audit-logs who/when, then dispatches via Paystack. Reject
     * releases the reservation. A failed payout (no provider
     * reference — nothing was accepted by Paystack) is retried
     * only by an admin re-authorizing it here. */
    const payoutDecision = /^\/v1\/admin\/payouts\/([A-Za-z0-9_-]+)\/(authorize|reject)$/.exec(path);
    if (req.method === "POST" && payoutDecision) {
      const denied = guard("payouts.approve"); if (denied) return true;
      const publicId = payoutDecision[1];
      const action = payoutDecision[2];
      const body = (await readJson(req).catch(() => ({}))) as { note?: unknown };
      const note = typeof body?.note === "string" ? body.note.slice(0, 500) : null;
      const fmt = (minor: bigint) => `GH₵${minor / 100n}.${String(minor % 100n).padStart(2, "0")}`;

      const [row] = (await deps.sql`
        SELECT id, public_id, merchant_id, mode, amount_minor::text AS amount,
               net_minor::text AS net, currency, status::text AS status, source,
               destination_kind, destination_account, destination_name, destination_network,
               provider_key, provider_ref, eligible_at, narration, dispatch_attempts
        FROM payouts WHERE public_id = ${publicId}
      `) as Array<Record<string, string | number | null>>;
      if (!row) {
        return send(res, 404, { error: { code: "payout_not_found", message: "No payout with that id." } });
      }
      const amount = BigInt(row.amount as string);
      const auditDecision = async (decision: "approve" | "reject") => {
        await deps.sql`
          INSERT INTO payout_approvals (payout_id, admin_user_id, decision, note)
          VALUES (${row.id}::uuid, ${adminId}::uuid, ${decision}, ${note})
          ON CONFLICT (payout_id, admin_user_id) DO NOTHING
        `.catch(() => {});
        await deps.sql`
          INSERT INTO audit_log (merchant_id, actor_user_id, actor_type, action, target, metadata)
          VALUES (${row.merchant_id}::uuid, ${adminId}::uuid, 'internal_admin',
                  ${decision === "approve" ? "payout.authorized" : "payout.rejected"},
                  ${publicId}, ${JSON.stringify({ amountMinor: amount.toString(), source: row.source, note })}::jsonb)
        `.catch(() => {});
      };

      if (action === "reject") {
        const updated = (await deps.sql`
          UPDATE payouts SET status = 'rejected'::payout_status,
                 rejected_by = ${adminId}::uuid, rejected_at = now(), updated_at = now()
          WHERE id = ${row.id}::uuid
            AND status IN ('requested'::payout_status, 'pending_approval'::payout_status)
          RETURNING id
        `) as Array<{ id: string }>;
        if (updated.length === 0) {
          return send(res, 409, { error: { code: "not_awaiting_authorization", message: `This payout is ${presentPayoutStatus(row.status as string)} — it cannot be rejected.` } });
        }
        await auditDecision("reject");
        if (row.merchant_id) {
          await insertMerchantNotification(deps.sql, {
            merchantId: row.merchant_id as string,
            kind: "payout_rejected",
            title: "Payout rejected",
            body: `Your payout of ${fmt(amount)} was rejected by admin. The amount is back in your balance.`,
            payoutPublicId: publicId,
          });
        }
        deps.log("info", "[PM-PAYOUT] payout rejected by admin", { adminId, publicId });
        return send(res, 200, { id: publicId, status: "rejected", message: "Rejected. The reservation is released." });
      }

      // authorize
      const status = row.status as string;
      if (status === "rejected") {
        return send(res, 409, { error: { code: "payout_rejected", message: "This payout was rejected — it cannot be authorized. Create a new request." } });
      }
      if (status === "approved" || status === "processing" || status === "unknown" || status === "paid") {
        return send(res, 409, { error: { code: "already_authorized", message: `This payout is already ${presentPayoutStatus(status)} — it cannot be authorized again.` } });
      }
      if (status === "failed" && row.provider_ref) {
        return send(res, 409, { error: { code: "already_dispatched", message: "Paystack already accepted this payout once — it will not be re-sent blind. Check its status first." } });
      }
      const now = new Date();
      const eligibleAt = row.eligible_at ? new Date(row.eligible_at as string) : null;
      if (eligibleAt && eligibleAt.getTime() > now.getTime()) {
        return send(res, 409, {
          error: {
            code: "not_yet_eligible",
            message: `Next-day rule: this payout opens on ${eligibleAt.toISOString().slice(0, 10)}. Nothing was sent.`,
          },
          eligible_at: eligibleAt.toISOString(),
        });
      }
      // Ready + next-day money must still cover it.
      if (row.merchant_id) {
        const balanceOf = async (code: string): Promise<bigint> => {
          const [r] = (await deps.sql`
            SELECT COALESCE(SUM(ab.balance_minor), 0)::text AS balance
            FROM account_balances ab
            JOIN ledger_accounts la ON la.id = ab.account_id
            WHERE la.merchant_id = ${row.merchant_id}::uuid
              AND la.code = ${code} AND la.currency = ${row.currency}
              AND la.mode = ${row.mode}::api_mode
          `) as Array<{ balance: string }>;
          return BigInt(r?.balance ?? "0");
        };
        const [payableMinor, payoutMinor, todayCollected, resv] = await Promise.all([
          balanceOf("merchant_payable"),
          balanceOf("merchant_payout"),
          todayCollectedMinor(deps.sql, row.merchant_id as string, row.mode as string, row.currency as string, now),
          deps.sql`
            SELECT COALESCE(SUM(amount_minor), 0)::text AS reserved
            FROM payouts
            WHERE merchant_id = ${row.merchant_id}::uuid AND id <> ${row.id}::uuid
              AND status IN ('awaiting_code'::payout_status, 'requested'::payout_status,
                             'pending_approval'::payout_status, 'approved'::payout_status)
              AND mode = ${row.mode}::api_mode
          ` as Promise<Array<{ reserved: string }>>,
        ]);
        const reservedOthers = BigInt(resv[0]?.reserved ?? "0");
        const buckets = payoutBuckets({
          payableMinor, payoutMinor, todayCollectedMinor: todayCollected,
          reservedMinor: reservedOthers, processingMinor: 0n, now,
        });
        // Payout-account payouts pay from the payout account;
        // auto-withdrawal / merchant-requested pay from total
        // merchant funds. Either way today's money never counts.
        const cover = row.source === "payout_account"
          ? buckets.availableMinor
          : (() => {
              const total = payableMinor + payoutMinor - reservedOthers;
              const locked = todayCollected > total ? total : todayCollected;
              return total - locked;
            })();
        if (amount > cover) {
          return send(res, 409, {
            error: {
              code: "funds_not_ready",
              message: `${fmt(cover > 0n ? cover : 0n)} is ready and next-day eligible; this payout is ${fmt(amount)}. Nothing was sent.`,
            },
          });
        }
      } else {
        // Admin direct withdrawal: Paystack balance must still cover.
        const client = await paystackPayoutClient();
        let balanceMinor: bigint | null = null;
        if (client) {
          try {
            const balances = await client.getBalances();
            const ghs = balances.balances.find((b) => b.currency === "GHS");
            balanceMinor = balances.ok && ghs ? BigInt(ghs.balanceMinor) : null;
          } catch { balanceMinor = null; }
        }
        if (balanceMinor == null) {
          return send(res, 503, { error: { code: "float_unavailable", message: "Could not read the Paystack balance. Nothing was sent — try again." } });
        }
        if (balanceMinor < amount) {
          return send(res, 409, { error: { code: "insufficient_paystack_balance", message: `The Paystack balance holds ${fmt(balanceMinor)} — not enough for ${fmt(amount)}. Nothing was sent.` } });
        }
      }

      const updated = (await deps.sql`
        UPDATE payouts SET status = 'approved'::payout_status,
               authorized_by = ${adminId}::uuid, authorized_at = now(),
               failure_reason = NULL, scheduled_for = now(), updated_at = now()
        WHERE id = ${row.id}::uuid
          AND (status IN ('requested'::payout_status, 'pending_approval'::payout_status)
               OR (status = 'failed'::payout_status AND provider_ref IS NULL))
        RETURNING id
      `) as Array<{ id: string }>;
      if (updated.length === 0) {
        return send(res, 409, { error: { code: "already_authorized", message: "This payout was just authorized or decided by someone else — nothing sent twice." } });
      }
      await auditDecision("approve");
      if (row.merchant_id) {
        await insertMerchantNotification(deps.sql, {
          merchantId: row.merchant_id as string,
          kind: "payout_approved",
          title: "Payout authorized",
          body: `Your payout of ${fmt(amount)} was authorized by admin and is being sent via Paystack.`,
          payoutPublicId: publicId,
        });
      }
      deps.log("info", "[PM-PAYOUT] payout authorized by admin", { adminId, publicId, amountMinor: amount.toString() });

      let finalStatus = "approved";
      let failureReason: string | null = null;
      if (deps.dispatchPayoutNow) {
        try {
          await deps.dispatchPayoutNow({
            id: row.id as string,
            publicId,
            merchantId: (row.merchant_id as string) ?? null,
            mode: row.mode as "test" | "live",
            amountMinor: amount,
            netMinor: BigInt(row.net as string),
            currency: row.currency as string,
            source: row.source as "merchant_requested" | "auto_withdrawal" | "payout_account" | "admin_withdrawal",
            status: "approved",
            providerRef: null,
            destination: {
              kind: row.destination_kind as "mobile_money" | "bank",
              accountNumber: row.destination_account as string,
              accountName: row.destination_name as string,
              bankCode: row.destination_kind === "bank" ? (row.destination_network as string) : null,
              network: row.destination_kind === "mobile_money" ? (row.destination_network as string) : null,
            },
            providerKey: (row.provider_key as string) ?? "paystack",
            providerFeeMinor: null,
            narration: (row.narration as string) ?? null,
            dispatchAttempts: Number(row.dispatch_attempts ?? 0),
          });
          const [after] = (await deps.sql`
            SELECT status::text AS status, failure_reason FROM payouts WHERE id = ${row.id}::uuid
          `) as Array<{ status: string; failure_reason: string | null }>;
          if (after?.status) {
            finalStatus = after.status;
            failureReason = after.failure_reason;
          }
        } catch (err) {
          deps.log("error", "[PM-PAYOUT] authorized payout dispatch failed; sweep will retry", { adminId, publicId, error: String(err) });
        }
      }
      return send(res, 200, {
        id: publicId,
        status: presentPayoutStatus(finalStatus),
        amount_minor: Number(amount),
        message: finalStatus === "paid"
          ? `Authorized and sent. ${fmt(amount)} has been paid via Paystack.`
          : finalStatus === "failed"
            ? `Authorized, but Paystack could not send it${failureReason ? ` — ${failureReason}` : ""}. Re-authorize to retry.`
            : `Authorized. ${fmt(amount)} is being sent via Paystack.`,
      });
    }

    if (req.method === "GET" && path === "/v1/admin/payouts/readiness") {
      const denied = guard("payouts.read"); if (denied) return true;
      const url = new URL(req.url ?? "/", "http://x");
      const merchantId = url.searchParams.get("merchant_id") ?? "";
      if (!merchantId) {
        return send(res, 400, { error: { code: "invalid_input", message: "merchant_id is required." } });
      }
      const readiness = await payoutReadiness(merchantId);
      if (!readiness) {
        return send(res, 404, { error: { code: "merchant_not_found", message: "No merchant with that id." } });
      }
      return send(res, 200, readinessJson(readiness));
    }

    if (req.method === "POST" && path === "/v1/admin/payouts/paystack") {
      const denied = guard("payouts.approve"); if (denied) return true;
      const body = await readJson(req);
      const merchantPublicId = String(body.merchant_id ?? "").trim();
      const amount = BigInt(Number(body.amount_minor ?? 0));
      const destinationKind = String(body.destination_kind ?? "mobile_money");
      const accountRaw = String(body.account ?? "").trim();
      const accountName = String(body.account_name ?? "").trim();
      const network = body.network ? String(body.network) : null;
      const bankCode = body.bank_code ? String(body.bank_code).trim() : null;
      const narration = String(body.narration ?? "").trim() || null;
      const idempotencyKey = typeof req.headers["idempotency-key"] === "string" && req.headers["idempotency-key"].trim()
        ? req.headers["idempotency-key"].trim()
        : null;
      const fmt = (minor: bigint) => `GH₵${minor / 100n}.${String(minor % 100n).padStart(2, "0")}`;

      if (!merchantPublicId) {
        return send(res, 400, { error: { code: "invalid_input", message: "merchant_id is required." } });
      }
      if (amount <= 0n) {
        return send(res, 400, { error: { code: "invalid_amount", message: "Amount must be a positive integer in pesewas." } });
      }
      if (destinationKind !== "mobile_money" && destinationKind !== "bank") {
        return send(res, 400, { error: { code: "invalid_input", message: "destination_kind must be mobile_money or bank." } });
      }
      if (!accountRaw || !accountName) {
        return send(res, 400, { error: { code: "destination_required", message: "Destination account and account name are required." } });
      }
      if (destinationKind === "mobile_money" && (!network || !["MTN", "TELECEL", "AIRTELTIGO"].includes(network))) {
        return send(res, 400, { error: { code: "invalid_network", message: "network must be MTN, TELECEL or AIRTELTIGO." } });
      }
      if (destinationKind === "bank" && !bankCode) {
        return send(res, 400, { error: { code: "invalid_input", message: "bank_code is required for a bank payout (Paystack Ghana bank code)." } });
      }
      const digits = accountRaw.replace(/\D/g, "");
      const account = destinationKind === "mobile_money"
        ? (digits.startsWith("233") ? digits : digits.startsWith("0") ? `233${digits.slice(1)}` : digits)
        : accountRaw;
      if (destinationKind === "mobile_money" && !/^233\d{9}$/.test(account)) {
        return send(res, 400, { error: { code: "invalid_phone", message: "account must be a valid Ghana mobile money number." } });
      }

      // Idempotent replay: same key returns the original payout.
      if (idempotencyKey) {
        try {
          const [existing] = (await deps.sql`
            SELECT public_id, status::text AS status, provider_ref,
                   amount_minor::text AS amount, net_minor::text AS net
            FROM payouts
            WHERE source = 'payout_account' AND provider_key = 'paystack'
              AND idempotency_key = ${idempotencyKey}
            LIMIT 1
          `) as Array<{ public_id: string; status: string; provider_ref: string | null; amount: string; net: string }>;
          if (existing) {
            return send(res, 200, {
              id: existing.public_id,
              status: presentPayoutStatus(existing.status),
              provider: "paystack",
              provider_ref: existing.provider_ref,
              amount_minor: Number(BigInt(existing.amount)),
              net_minor: Number(BigInt(existing.net)),
              message: "This payout was already created — returning it, nothing sent twice.",
            });
          }
        } catch { /* pre-041 column: proceed without replay protection */ }
      }

      const readiness = await payoutReadiness(merchantPublicId);
      if (!readiness) {
        return send(res, 404, { error: { code: "merchant_not_found", message: "No merchant with that id." } });
      }
      if (readiness.merchant.status !== "active") {
        return send(res, 403, { error: { code: "not_active", message: "Disbursements open once the merchant's verification is approved." } });
      }
      if (!readiness.configured) {
        return send(res, 503, {
          error: { code: "gateway_not_configured", message: "Paystack keys are not saved yet — add them in Settings → Paystack. Nothing was sent." },
          readiness: readinessJson(readiness),
        });
      }
      if (!readiness.toggles.payoutsEnabled) {
        return send(res, 503, {
          error: { code: "gateway_disabled", message: "Paystack payouts are switched off in Settings → Paystack. Nothing was sent, and no other gateway was substituted." },
          readiness: readinessJson(readiness),
        });
      }
      // THE GATE: only ready money moves. Pending collections and
      // unmoved settled balance do not count. Amounts needing
      // today's collections are created awaiting authorization
      // with tomorrow's eligible date — never sent same day.
      if (amount > readiness.totalReadyMinor) {
        return send(res, 400, {
          error: {
            code: "funds_not_ready",
            message: `${fmt(readiness.totalReadyMinor)} is in the payout account ready to reserve (${fmt(readiness.readyMinor)} next-day eligible now); ${fmt(amount)} was requested. ${fmt(readiness.pendingMinor)} is still pending settlement and ${fmt(readiness.payableMinor)} is settled but not moved to the payout account. Payout opens when the money is ready — nothing was sent.`,
          },
          readiness: readinessJson(readiness),
        });
      }
      if (readiness.paystackBalanceMinor == null) {
        return send(res, 503, {
          error: {
            code: "float_unavailable",
            message: `Could not read the Paystack balance${readiness.paystackMessage ? ` — ${readiness.paystackMessage}` : ""}. Nothing was sent.`,
          },
          readiness: readinessJson(readiness),
        });
      }
      if (readiness.paystackBalanceMinor < amount) {
        return send(res, 400, {
          error: {
            code: "insufficient_paystack_balance",
            message: `The Paystack balance holds ${fmt(readiness.paystackBalanceMinor)} — not enough for ${fmt(amount)}. Top up / wait for settlement into Paystack, then retry. Nothing was sent.`,
          },
          readiness: readinessJson(readiness),
        });
      }
      if (!deps.providers?.has("paystack")) {
        return send(res, 503, {
          error: { code: "gateway_unavailable", message: "Paystack is not registered on this server yet — save the keys in Settings → Paystack (saving reloads it). Nothing was sent." },
          readiness: readinessJson(readiness),
        });
      }

      const id = randomUUID();
      const publicId = `po_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const eligibleAt = amount <= readiness.readyMinor ? new Date() : payoutEligibleAt(new Date());
      try {
        await deps.sql`
          INSERT INTO payouts (id, public_id, merchant_id, mode, amount_minor, currency, status, source,
                               destination_kind, destination_account, destination_name, destination_network,
                               requested_by_admin, commission_minor, net_minor, provider_key,
                               narration, idempotency_key, eligible_at, scheduled_for)
          VALUES (${id}::uuid, ${publicId}, ${readiness.merchant.id}::uuid, ${readiness.mode}::api_mode,
                  ${amount.toString()}::bigint, 'GHS', 'requested'::payout_status, 'payout_account',
                  ${destinationKind}, ${account}, ${accountName},
                  ${destinationKind === "bank" ? bankCode : network},
                  ${adminId}::uuid, 0::bigint, ${amount.toString()}::bigint, 'paystack',
                  ${narration}, ${idempotencyKey},
                  ${eligibleAt.toISOString()}::timestamptz, ${eligibleAt.toISOString()}::timestamptz)
        `;
      } catch (err) {
        const msg = String((err as Error)?.message ?? err);
        if (/does not exist/i.test(msg)) {
          return send(res, 409, {
            error: { code: "migration_required", message: "Admin Paystack payouts need the latest migrations (they run automatically on deploy). Redeploy the backend, then try again." },
          });
        }
        throw err;
      }

      const status = "requested";
      const providerRef: string | null = null;
      const failureReason: string | null = null;
      deps.log("info", "[PM-PAYSTACK] admin payout created", {
        adminId, publicId, merchantId: readiness.merchant.public_id,
        amountMinor: amount.toString(), destinationKind, status,
      });
      const after = await payoutReadiness(merchantPublicId).catch(() => null);
      return send(res, 201, {
        id: publicId,
        status: presentPayoutStatus(status),
        currency: "GHS",
        provider: "paystack",
        provider_ref: providerRef,
        amount_minor: Number(amount),
        net_minor: Number(amount),
        eligible_at: eligibleAt.toISOString(),
        message: eligibleAt.getTime() > Date.now()
          ? `Created awaiting authorization. ${fmt(amount)} opens ${eligibleAt.toISOString().slice(0, 10)} (next-day rule) — authorize it then to send via Paystack.`
          : `Created awaiting authorization. Authorize it in Payouts to send ${fmt(amount)} via Paystack.`,
        ...(after ? { readiness: readinessJson(after) } : {}),
      });
    }

    /* ---- admin direct withdrawal ----
     * The admin withdraws straight from the Paystack balance to a
     * MoMo number, on demand. Paystack is the only gateway. No
     * merchant is involved: the payout row carries source
     * 'admin_withdrawal' and a null merchant_id, and the
     * dispatcher debits the platform's own equity (see
     * adminWithdrawalDisbursed in @primemarketpay/ledger).
     *
     * CHARGES — NO commission on this path: the merchant
     * withdrawal commission never applies to the platform owner
     * taking their own money, so commission is always 0 and
     * net == gross. No send fee is pre-deducted either:
     * Paystack's transfer fee is provider-reported at settlement.
     * The amount requested is the amount sent and received.
     *
     * Gates, all plain refusals with nothing sent: Paystack not
     * configured/registered, payouts toggle off, balance
     * unreadable, or balance below the amount. The row then goes
     * through the SAME dispatcher as every merchant payout
     * (atomic claim, re-query-before-resend, deterministic
     * transfer reference) — no parallel send path. The
     * account-name lookup is advisory-only: a missing name never
     * blocks. Mode follows the registered Paystack key
     * (sk_test_ / sk_live_), never assumed live.
     *
     * Idempotency: send Idempotency-Key. A retry with the same key
     * returns the original payout (same public_id, live status,
     * original provider label) and never creates or dispatches a
     * second one. */
    if (req.method === "POST" && path === "/v1/admin/withdraw") {
      const denied = guard("payouts.approve"); if (denied) return true;
      const body = await readJson(req);
      const amount = BigInt(Number(body.amount_minor ?? 0));
      const currency = body.currency ? String(body.currency).toUpperCase() : "GHS";
      const accountRaw = String(body.account ?? "").trim();
      const name = String(body.account_name ?? "").trim();
      const network = body.network ? String(body.network) : null;
      const narration = String(body.narration ?? "").trim() || null;
      const idempotencyKey = typeof req.headers["idempotency-key"] === "string" && req.headers["idempotency-key"].trim()
        ? req.headers["idempotency-key"].trim()
        : null;

      if (amount <= 0n) {
        return send(res, 400, { error: { code: "invalid_amount", message: "Amount must be a positive integer in minor units (pesewas for GHS)." } });
      }
      if (currency !== "GHS") {
        return send(res, 400, { error: { code: "unsupported_currency", message: "Admin withdrawals are Ghana mobile money (GHS) only." } });
      }
      if (!accountRaw) {
        return send(res, 400, { error: { code: "destination_required", message: "A destination MoMo number is required." } });
      }
      if (!network || !["MTN", "TELECEL", "AIRTELTIGO"].includes(network)) {
        return send(res, 400, { error: { code: "invalid_network", message: "network must be MTN, TELECEL or AIRTELTIGO." } });
      }
      // Canonical 233-form: 0XXXXXXXXX → 233XXXXXXXXX.
      const digits = accountRaw.replace(/\D/g, "");
      const account = digits.startsWith("233") ? digits : digits.startsWith("0") ? `233${digits.slice(1)}` : digits;
      if (!/^233\d{9}$/.test(account)) {
        return send(res, 400, { error: { code: "invalid_phone", message: "account must be a valid Ghana mobile money number." } });
      }

      const fmtMinor = (minor: bigint): string => {
        const abs = minor < 0n ? -minor : minor;
        return `GHS ${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
      };
      const maskMsisdn = (v: string): string => {
        const d = v.replace(/\D/g, "");
        return d.length < 7 ? "***" : `${d.slice(0, 3)}***${d.slice(-3)}`;
      };
      // The response shape, shared by the fresh create and the
      // idempotent replay below: gross, commission, send fee and
      // the ACTUAL amount withdrawn (net − send fee), never the
      // gross dressed up as the send.
      const withdrawResponse = (row: {
        publicId: string; status: string; providerRef: string | null;
        amountMinor: bigint; commissionMinor: bigint; sendFeeMinor: bigint;
        account: string; accountName: string; network: string | null; providerKey: string | null;
      }, httpStatus: number) => {
        const landed = row.amountMinor - row.commissionMinor - row.sendFeeMinor;
        const failureNote = row.status === "failed"
          ? " No money left the Paystack balance — check the destination and try again."
          : "";
        return send(res, httpStatus, {
          id: row.publicId,
          status: presentPayoutStatus(row.status),
          currency,
          amount_minor: Number(row.amountMinor),
          commission_minor: Number(row.commissionMinor),
          commission_percent: Number(row.commissionMinor * 10000n / row.amountMinor) / 100,
          provider_fee_minor: Number(row.sendFeeMinor),
          provider: row.providerKey,
          net_minor: Number(landed),
          destination: { account: maskMsisdn(row.account), name: row.accountName, network: row.network },
          provider_ref: row.providerRef,
          message: row.status === "paid" || row.status === "succeeded"
            ? `Sent. ${fmtMinor(landed)} has been paid to the MoMo number.`
            : row.status === "failed"
              ? `Could not be sent.${failureNote}`
              : row.status === "requested" || row.status === "pending_approval"
                ? `Created awaiting authorization. Payouts are next day — authorize it in Payouts on its eligible day to send ${fmtMinor(landed)}.`
                : `Sending. ${fmtMinor(landed)} is on its way to the MoMo number.`,
        });
      };

      // Idempotent replay: the same key returns the original payout
      // with its LIVE status — never a second row, never a second
      // dispatch. Pre-migration 041 the idempotency_key column does
      // not exist and this read throws: answer migration_required,
      // not a 500.
      if (idempotencyKey) {
        try {
          const [existing] = (await deps.sql`
            SELECT public_id, status::text AS status, provider_ref,
                   amount_minor::text AS amount, commission_minor::text AS commission,
                   provider_fee_minor::text AS provider_fee,
                   destination_account, destination_name, destination_network, provider_key
            FROM payouts
            WHERE source = 'admin_withdrawal' AND idempotency_key = ${idempotencyKey}
            LIMIT 1
          `) as Array<{
            public_id: string; status: string; provider_ref: string | null;
            amount: string; commission: string; provider_fee: string | null;
            destination_account: string; destination_name: string; destination_network: string | null;
            provider_key: string | null;
          }>;
          if (existing) {
            return withdrawResponse({
              publicId: existing.public_id,
              status: existing.status,
              providerRef: existing.provider_ref,
              amountMinor: BigInt(existing.amount),
              commissionMinor: BigInt(existing.commission),
              sendFeeMinor: existing.provider_fee != null ? BigInt(existing.provider_fee) : 0n,
              account: existing.destination_account,
              accountName: existing.destination_name,
              network: existing.destination_network,
              providerKey: existing.provider_key,
            }, 200);
          }
        } catch {
          return send(res, 409, {
            error: { code: "migration_required", message: "Admin withdrawals need database migration 041. Run `npm run migrate` once, then try again." },
          });
        }
      }

      // Max single disbursement (migration 034, GH₵10,000 default):
      // a request above it is refused before any row is created.
      // Fail-soft to the default when the column is unreadable.
      let maxDisbursementMinor = 1000000n;
      try {
        const [limitRow] = (await deps.sql`
          SELECT max_disbursement_minor::text AS max_disbursement FROM platform_settings LIMIT 1
        `) as Array<{ max_disbursement: string | null }>;
        if (limitRow?.max_disbursement != null) maxDisbursementMinor = BigInt(limitRow.max_disbursement);
      } catch { /* pre-migration 034: default stands */ }
      if (amount > maxDisbursementMinor) {
        return send(res, 400, {
          error: {
            code: "amount_too_large",
            message: `A single admin withdrawal is at most ${fmtMinor(maxDisbursementMinor)}. Split the amount and try again.`,
          },
        });
      }

      // Pricing: NO commission and NO pre-deducted send fee on
      // the admin path — net == gross == amount sent.
      const commissionMinor = 0n;
      const netMinor = amount;
      const providerKey = "paystack";
      const sendFeeMinor = 0n;
      const landedMinor = netMinor;

      // Paystack must be registered and able to send payouts.
      // Absent provider map → fail closed: the dispatcher would
      // refuse it anyway, and refusing here keeps the row from
      // ever existing. No other gateway is substituted.
      const provider = deps.providers?.get(providerKey) as
        | { capabilities?: { payouts?: boolean }; mode?: "test" | "live" }
        | undefined;
      if (!provider || provider.capabilities?.payouts !== true) {
        return send(res, 503, {
          error: { code: "gateway_unavailable", message: "Withdrawals cannot be sent right now — Paystack is not configured. Save the keys in Settings → Paystack first. Nothing was sent." },
        });
      }
      const mode: "test" | "live" = provider.mode ?? "live";
      const toggles = await getPaystackToggles(deps.sql).catch(() => null);
      if (toggles && !toggles.payoutsEnabled) {
        return send(res, 503, {
          error: { code: "gateway_disabled", message: "Paystack payouts are switched off in Settings → Paystack. Nothing was sent." },
        });
      }

      // Balance check against provider truth: the Paystack GHS
      // balance must cover the FULL amount. An unreadable balance
      // fails closed: refuse, send nothing.
      let floatMinor: bigint | null = null;
      let floatMessage: string | null = null;
      const balanceClient = await paystackPayoutClient();
      if (balanceClient) {
        try {
          const balances = await balanceClient.getBalances();
          floatMessage = balances.message;
          const ghs = balances.balances.find((b) => b.currency === "GHS");
          floatMinor = balances.ok && ghs ? BigInt(ghs.balanceMinor) : null;
        } catch (err) {
          floatMessage = String(err);
        }
      }
      if (floatMinor == null) {
        return send(res, 503, {
          error: { code: "float_unavailable", message: `Could not read the Paystack balance${floatMessage ? ` — ${floatMessage}` : ""}. Nothing was sent — try again.` },
        });
      }
      if (floatMinor < netMinor) {
        return send(res, 400, {
          error: {
            code: "insufficient_float",
            message: `The Paystack balance holds ${fmtMinor(floatMinor)} — not enough for the ${fmtMinor(netMinor)} this withdrawal would send. Nothing was sent.`,
          },
        });
      }

      // Account-name lookup, ADVISORY-ONLY: ask Paystack to
      // resolve the destination's name and log the outcome, but
      // NEVER refuse on it. The VERIFIED name, when one comes
      // back, replaces the caller-supplied one on the row.
      let destinationName = name || "Customer";
      if (deps.lookupAccountName) {
        let lookup;
        try {
          lookup = await deps.lookupAccountName({
            channel: "mobile_money",
            msisdn: account,
            network: network as "MTN" | "TELECEL" | "AIRTELTIGO",
          });
        } catch (err) {
          deps.log("warn", "admin withdrawal: account lookup threw — proceeding with the supplied name", { adminId, error: String(err) });
        }
        if (lookup) {
          if (lookup.ok) {
            destinationName = lookup.accountName;
          } else {
            deps.log("warn", "admin withdrawal: account lookup did not verify the destination — proceeding with the supplied name", {
              adminId, maskedAccount: maskMsisdn(account), reason: lookup.reason ?? "unknown", message: lookup.message,
            });
          }
        }
      } else {
        deps.log("warn", "admin withdrawal: account lookup unavailable — proceeding with the supplied name", { adminId });
      }

      const id = randomUUID();
      const publicId = `po_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

      // Created `approved` at ANY amount, like a merchant
      // disbursement since the ≥ GH₵1,000 approval lock was
      // removed (owner order, 2026-11-27): the in-request instant
      // dispatch below sends it at once, and the worker sweep is
      // the safety net for rows the hook does not reach.
      try {
        await deps.sql`
          INSERT INTO payouts (id, public_id, merchant_id, mode, amount_minor, currency, status, source,
                               destination_kind, destination_account, destination_name, destination_network,
                               requested_by_admin, commission_minor, net_minor, provider_key,
                               narration, idempotency_key, eligible_at, scheduled_for)
          VALUES (${id}::uuid, ${publicId}, NULL, ${mode}::api_mode,
                  ${amount.toString()}::bigint, ${currency}, 'requested'::payout_status, 'admin_withdrawal',
                  'mobile_money', ${account}, ${destinationName}, ${network},
                  ${adminId}::uuid, ${commissionMinor.toString()}::bigint, ${netMinor.toString()}::bigint, ${providerKey},
                  ${narration}, ${idempotencyKey},
                  ${payoutEligibleAt(new Date()).toISOString()}::timestamptz,
                  ${payoutEligibleAt(new Date()).toISOString()}::timestamptz)
        `;
      } catch (err) {
        const msg = String((err as Error)?.message ?? err);
        // A concurrent retry with the same key won the insert
        // first: return the original instead of failing.
        if (idempotencyKey && /duplicate key|unique/i.test(msg)) {
          try {
            const [existing] = (await deps.sql`
              SELECT public_id, status::text AS status, provider_ref,
                     amount_minor::text AS amount, commission_minor::text AS commission,
                     provider_fee_minor::text AS provider_fee,
                     destination_account, destination_name, destination_network, provider_key
              FROM payouts
              WHERE source = 'admin_withdrawal' AND idempotency_key = ${idempotencyKey}
              LIMIT 1
            `) as Array<{
              public_id: string; status: string; provider_ref: string | null;
              amount: string; commission: string; provider_fee: string | null;
              destination_account: string; destination_name: string; destination_network: string | null;
              provider_key: string | null;
            }>;
            if (existing) {
              return withdrawResponse({
                publicId: existing.public_id,
                status: existing.status,
                providerRef: existing.provider_ref,
                amountMinor: BigInt(existing.amount),
                commissionMinor: BigInt(existing.commission),
                sendFeeMinor: existing.provider_fee != null ? BigInt(existing.provider_fee) : 0n,
                account: existing.destination_account,
                accountName: existing.destination_name,
                network: existing.destination_network,
                providerKey: existing.provider_key,
              }, 200);
            }
          } catch { /* fall through to the migration error below */ }
        }
        // Pre-migration 041 the columns do not exist (42703), the
        // merchant_id NOT NULL rejects the row (23502), or the
        // source CHECK rejects 'admin_withdrawal' (23514): answer
        // migration_required, not a 500.
        if (/does not exist|payouts_source_check|null value in column "merchant_id"/i.test(msg)) {
          return send(res, 409, {
            error: { code: "migration_required", message: "Admin withdrawals need database migration 041. Run `npm run migrate` once, then try again." },
          });
        }
        throw err;
      }

      const status = "requested";
      const providerRef: string | null = null;
      deps.log("info", "admin withdrawal created awaiting authorization (next day)", {
        adminId, publicId, grossMinor: amount.toString(), commissionMinor: commissionMinor.toString(),
        netMinor: netMinor.toString(), sendFeeMinor: sendFeeMinor.toString(),
        maskedAccount: maskMsisdn(account), status,
      });

      return withdrawResponse({
        publicId,
        status,
        providerRef,
        amountMinor: amount,
        commissionMinor,
        sendFeeMinor,
        account,
        accountName: destinationName,
        network,
        providerKey,
      }, 201);
    }

    /* ---- admin Paystack balance ----
     * What the Withdraw tab shows beside the form: the LIVE
     * Paystack GHS balance, read the same way as the withdraw
     * endpoint's balance check. A live read on every call, no
     * caching: a cached number could go stale and the admin
     * would plan a withdrawal against money that is no longer
     * there. Not configured / unreadable → 503
     * balance_unavailable, never a stale or made-up number. */
    if (req.method === "GET" && path === "/v1/admin/balance") {
      const denied = guard("payouts.read"); if (denied) return true;
      const client = await paystackPayoutClient();
      let availableMinor: number | null = null;
      let message: string | null = null;
      if (client) {
        try {
          const balances = await client.getBalances();
          message = balances.message;
          const ghs = balances.balances.find((b) => b.currency === "GHS");
          availableMinor = balances.ok && ghs ? ghs.balanceMinor : null;
        } catch (err) {
          message = String(err);
        }
      }
      if (availableMinor == null) {
        return send(res, 503, {
          error: {
            code: "balance_unavailable",
            message: client
              ? `Could not read the Paystack balance right now${message ? ` — ${message}` : ""}. Try again.`
              : "Paystack is not configured — save the keys in Settings → Paystack first.",
          },
        });
      }
      const provider = deps.providers?.get("paystack") as { mode?: "test" | "live" } | undefined;
      return send(res, 200, {
        provider: "paystack",
        currency: "GHS",
        available_minor: availableMinor,
        mode: provider?.mode ?? modeFromSecretKey(process.env.PAYSTACK_SECRET_KEY) ?? null,
      });
    }

    /* ---- platform settings (payment + withdrawals + payouts toggles, gateway message) ---- */

    // Migrations 017 (withdrawals_enabled) and 028 (payouts_enabled)
    // add toggle columns to platform_settings. Until a migration has
    // been run against a given database its column does not exist
    // and any query naming it fails with SQLSTATE 42703 — which used
    // to 500 this whole settings surface and freeze the OTHER admin
    // toggles too. Degrade honestly instead: the settings that exist
    // stay readable/writable, a missing switch reports as open (the
    // platform-wide rule: an unreadable switch means open, never
    // paused by accident), and a WRITE to a missing switch gets a
    // clear migration_required answer rather than a silent fake
    // success. Reads use SELECT * with JS defaults so a new toggle
    // never needs another branch here; writes update one provided
    // field per statement so a missing column can never 500 a write
    // to an unrelated setting.
    const hasSettingsColumn = async (column: string): Promise<boolean> => {
      try {
        const rows = await deps.sql`
          SELECT 1 AS ok FROM information_schema.columns
          WHERE table_name = 'platform_settings' AND column_name = ${column}
          LIMIT 1
        ` as Array<{ ok: number }>;
        return rows.length > 0;
      } catch { return false; }
    };

    if (req.method === "GET" && path === "/v1/admin/settings") {
      const denied = guard("*"); if (denied) return true;
      const [row] = await deps.sql`
        SELECT * FROM platform_settings LIMIT 1
      ` as Array<{ payments_enabled?: boolean; withdrawals_enabled?: boolean; payouts_enabled?: boolean; gateway_message?: string | null; active_gateway?: string | null; card_gateway?: string | null; bank_gateway?: string | null; updated_at?: string }>;
      const rates = await getCommissionRates(deps.sql);
      return send(res, 200, {
        payments_enabled: row?.payments_enabled ?? true,
        withdrawals_enabled: row?.withdrawals_enabled ?? true,
        payouts_enabled: row?.payouts_enabled ?? true,
        gateway_message: row?.gateway_message ?? null,
        // Paystack is the only gateway: the selectors always read
        // 'paystack', whatever legacy value is stored (healed on
        // read; migration 046 also rewrites the stored values).
        // Method availability is the Paystack toggles + merchant
        // method flags, not these fields.
        active_gateway: "paystack",
        card_gateway: "paystack",
        bank_gateway: "paystack",
        // Admin-set commission rates (migration 044), bps + percent.
        withdrawal_commission_bps: rates.withdrawalCommissionBps,
        withdrawal_commission_percent: rates.withdrawalCommissionBps / 100,
        customer_fee_bps: rates.customerFeeBps,
        customer_fee_percent: rates.customerFeeBps / 100,
        payout_platform_fee_bps: rates.payoutPlatformFeeBps,
        payout_platform_fee_percent: rates.payoutPlatformFeeBps / 100,
        updated_at: row?.updated_at ?? null,
      });
    }

    if (req.method === "PATCH" && path === "/v1/admin/settings") {
      const denied = guard("*"); if (denied) return true;
      const body = await readJson(req);
      const enabled = body.payments_enabled !== undefined ? Boolean(body.payments_enabled) : undefined;
      const withdrawalsEnabled = body.withdrawals_enabled !== undefined ? Boolean(body.withdrawals_enabled) : undefined;
      const payoutsEnabled = body.payouts_enabled !== undefined ? Boolean(body.payouts_enabled) : undefined;
      const message = body.gateway_message !== undefined ? (body.gateway_message ? String(body.gateway_message) : null) : undefined;
      // Gateway selectors: Paystack is the only gateway, so any
      // supplied value — an old gateway name, null, anything —
      // heals to 'paystack' instead of erroring. Old payloads
      // must never crash, and no other gateway can be selected.
      const healGateway = body.active_gateway !== undefined
        || body.card_gateway !== undefined
        || body.bank_gateway !== undefined;

      if (withdrawalsEnabled !== undefined && !(await hasSettingsColumn("withdrawals_enabled"))) {
        return send(res, 409, { error: { code: "migration_required", message: "The withdrawals toggle needs database migration 017. Run `npm run migrate` once, then try again." } });
      }
      if (payoutsEnabled !== undefined && !(await hasSettingsColumn("payouts_enabled"))) {
        return send(res, 409, { error: { code: "migration_required", message: "The payouts toggle needs database migration 028. Run `npm run migrate` once, then try again." } });
      }

      if (enabled !== undefined) {
        await deps.sql`UPDATE platform_settings SET payments_enabled = ${enabled} WHERE id = TRUE`;
      }
      if (withdrawalsEnabled !== undefined) {
        await deps.sql`UPDATE platform_settings SET withdrawals_enabled = ${withdrawalsEnabled} WHERE id = TRUE`;
      }
      if (payoutsEnabled !== undefined) {
        await deps.sql`UPDATE platform_settings SET payouts_enabled = ${payoutsEnabled} WHERE id = TRUE`;
      }
      if (message !== undefined) {
        await deps.sql`UPDATE platform_settings SET gateway_message = ${message} WHERE id = TRUE`;
      }
      if (healGateway) {
        // Best-effort heal of the stored selectors. Reads heal
        // regardless, so a pre-migration database (missing column
        // or an old CHECK) must not fail the whole settings save.
        for (const column of ["active_gateway", "card_gateway", "bank_gateway"] as const) {
          try {
            if (column === "active_gateway") {
              await deps.sql`UPDATE platform_settings SET active_gateway = 'paystack' WHERE id = TRUE`;
            } else if (column === "card_gateway") {
              await deps.sql`UPDATE platform_settings SET card_gateway = 'paystack' WHERE id = TRUE`;
            } else {
              await deps.sql`UPDATE platform_settings SET bank_gateway = 'paystack' WHERE id = TRUE`;
            }
          } catch (err) {
            deps.log("warn", "gateway selector heal skipped (pre-migration database)", { adminId, column, error: String(err) });
          }
        }
      }
      await deps.sql`UPDATE platform_settings SET updated_at = NOW(), updated_by = ${adminId}::uuid WHERE id = TRUE`;
      deps.log("info", "platform settings updated", { adminId, enabled, withdrawalsEnabled, payoutsEnabled, message, healGateway });
      return send(res, 200, {
        ok: true,
        active_gateway: "paystack",
        card_gateway: "paystack",
        bank_gateway: "paystack",
      });
    }

    /* ---- commission rates (migration 044) ----
     *
     * The percentage/commission rates are set by the admin (owner
     * order, 2026-12-26): collection, withdrawal commission,
     * customer fee and payout platform fee, stored on
     * platform_settings and read fresh at transaction creation /
     * payout move time — a change applies to new transactions
     * immediately; settled money keeps its stamped fees. Same
     * guard("*") as every other platform setting. Rates are whole
     * basis points, 0–2000 (0–20%); *_percent fields are accepted
     * as a convenience and converted (bps wins when both are sent).
     */
    const commissionRatesView = (rates: CommissionRates) => ({
      withdrawal_commission_bps: rates.withdrawalCommissionBps,
      withdrawal_commission_percent: rates.withdrawalCommissionBps / 100,
      customer_fee_bps: rates.customerFeeBps,
      customer_fee_percent: rates.customerFeeBps / 100,
      payout_platform_fee_bps: rates.payoutPlatformFeeBps,
      payout_platform_fee_percent: rates.payoutPlatformFeeBps / 100,
    });

    if (req.method === "GET" && path === "/v1/admin/settings/commission") {
      const denied = guard("*"); if (denied) return true;
      return send(res, 200, commissionRatesView(await getCommissionRates(deps.sql)));
    }

    if ((req.method === "PUT" || req.method === "PATCH") && path === "/v1/admin/settings/commission") {
      const denied = guard("*"); if (denied) return true;
      const body = await readJson(req);
      const patch: Partial<CommissionRates> = {};
      const fields: Array<[keyof CommissionRates, string, string]> = [
        ["withdrawalCommissionBps", "withdrawal_commission_bps", "withdrawal_commission_percent"],
        ["customerFeeBps", "customer_fee_bps", "customer_fee_percent"],
        ["payoutPlatformFeeBps", "payout_platform_fee_bps", "payout_platform_fee_percent"],
      ];
      for (const [field, bpsName, percentName] of fields) {
        if (body[bpsName] !== undefined) {
          patch[field] = body[bpsName] as number;
        } else if (body[percentName] !== undefined) {
          const percent = body[percentName];
          patch[field] = typeof percent === "number" ? Math.round(percent * 100) : (percent as number);
          // A percent that does not land on a whole basis point
          // (e.g. 1.234%) must not silently round to a rate the
          // admin did not type.
          if (typeof percent === "number" && Math.abs(percent * 100 - patch[field]!) > 1e-9) {
            return send(res, 400, {
              error: { code: "invalid_input", message: `${percentName} must be a percentage with at most two decimals (0%–20%).` },
            });
          }
        }
      }
      if (Object.keys(patch).length === 0) {
        return send(res, 400, {
          error: { code: "invalid_input", message: "Send at least one rate: withdrawal_commission_bps, customer_fee_bps (platform default customer fee) or payout_platform_fee_bps." },
        });
      }
      const invalid = validateCommissionRates(patch);
      if (invalid) {
        return send(res, 400, { error: { code: "invalid_input", message: invalid } });
      }
      let saved: CommissionRates;
      try {
        saved = await updateCommissionRates(deps.sql, patch, adminId);
      } catch (err) {
        deps.log("warn", "commission rates save failed", { adminId, error: String(err) });
        return send(res, 409, {
          error: { code: "migration_required", message: "Commission rates need database migration 044 (runs automatically on deploy). Redeploy the backend, then try again." },
        });
      }
      deps.log("info", "commission rates updated", { adminId, ...saved });
      return send(res, 200, { ok: true, ...commissionRatesView(saved) });
    }

    /* ---- payout limits (platform_settings, migration 034) ----
     * max_disbursement_minor caps a single admin disbursement /
     * withdrawal; max_withdrawal_minor caps a single merchant
     * withdrawal request. Both default to 1,000,000 minor
     * (GH₵10,000). They are platform limits, shown and saved on
     * the Paystack settings panel below — the only gateway panel. */
    const payoutLimits = async (): Promise<{ maxDisbursementMinor: number; maxWithdrawalMinor: number }> => {
      try {
        const [row] = (await deps.sql`
          SELECT max_disbursement_minor::text AS max_disbursement,
                 max_withdrawal_minor::text AS max_withdrawal
          FROM platform_settings LIMIT 1
        `) as Array<{ max_disbursement: string | null; max_withdrawal: string | null }>;
        return {
          maxDisbursementMinor: Number(row?.max_disbursement ?? 1000000),
          maxWithdrawalMinor: Number(row?.max_withdrawal ?? 1000000),
        };
      } catch {
        return { maxDisbursementMinor: 1000000, maxWithdrawalMinor: 1000000 };
      }
    };

    /* ---- Paystack gateway settings (migration 043) ----
     *
     * Paystack is the ONLY gateway (owner order, 2026-12-26):
     * direct MoMo push collections, card/bank hosted checkout,
     * transfer payouts. This is the complete gateway panel —
     * masked keys, webhook URL, per-method toggles, test
     * connection, reload, and the platform payout limits. Keys
     * are admin-set here, encrypted at rest, masked on read;
     * blank keeps existing; a masked value sent back is
     * rejected. Mode comes from the secret-key prefix
     * (sk_test_ / sk_live_). Per-method toggles gate each leg
     * plainly — a method switched off is disabled, never
     * rerouted to another gateway. */
    const paystackBase = deps.callbackBaseUrl
      ?? process.env.CALLBACK_BASE_URL
      ?? "https://primemarketgateway.onrender.com";

    const paystackClient = async (): Promise<PaystackClient | null> => {
      const stored = deps.vault
        ? await getPaystackSettings(deps.sql, deps.vault).catch(() => null)
        : null;
      const secretKey = stored?.secretKey ?? process.env.PAYSTACK_SECRET_KEY;
      if (!secretKey) return null;
      return new PaystackClient({
        secretKey,
        baseUrl: process.env.PAYSTACK_BASE_URL || undefined,
      });
    };

    const paystackSettingsView = async () => {
      const masked = await getPaystackSettingsMasked(deps.sql);
      const webhookUrl = await paystackWebhookUrl(deps.sql, deps.vault, paystackBase).catch(() => null);
      const stored = deps.vault
        ? await getPaystackSettings(deps.sql, deps.vault).catch(() => null)
        : null;
      const envToken = process.env.PAYSTACK_CALLBACK_TOKEN ?? "";
      const limits = await payoutLimits();
      return {
        configured: masked.configured,
        secret_key_masked: masked.secretKeyMasked,
        public_key_masked: masked.publicKeyMasked,
        webhook_secret_masked: masked.webhookSecretMasked,
        callback_token_masked: masked.callbackTokenMasked,
        mode: stored ? modeFromSecretKey(stored.secretKey) : modeFromSecretKey(process.env.PAYSTACK_SECRET_KEY),
        momo_enabled: masked.momoEnabled,
        card_enabled: masked.cardEnabled,
        bank_enabled: masked.bankEnabled,
        payouts_enabled: masked.payoutsEnabled,
        webhook_url: webhookUrl,
        updated_at: masked.updatedAt,
        max_disbursement_minor: limits.maxDisbursementMinor,
        max_withdrawal_minor: limits.maxWithdrawalMinor,
        registered: Boolean(deps.providers?.has("paystack")),
        ingress_token_env_set: envToken.length > 0,
        ingress_token_matches_env: stored ? stored.callbackToken === envToken : null,
      };
    };

    if (req.method === "GET" && path === "/v1/admin/settings/paystack") {
      const denied = guard("*"); if (denied) return true;
      return send(res, 200, await paystackSettingsView());
    }

    if (req.method === "PUT" && path === "/v1/admin/settings/paystack") {
      const denied = guard("*"); if (denied) return true;
      if (!deps.vault) {
        return send(res, 501, {
          error: {
            code: "not_configured",
            message: "Paystack settings need a credential vault (CREDENTIAL_VAULT_KEY is unset).",
          },
        });
      }
      const body = await readJson(req);
      const maxDisbursementMinor = body.max_disbursement_minor !== undefined ? Number(body.max_disbursement_minor) : undefined;
      const maxWithdrawalMinor = body.max_withdrawal_minor !== undefined ? Number(body.max_withdrawal_minor) : undefined;
      for (const [field, value] of [["max_disbursement_minor", maxDisbursementMinor], ["max_withdrawal_minor", maxWithdrawalMinor]] as const) {
        if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
          return send(res, 400, {
            error: { code: "invalid_input", message: `${field} must be a non-negative integer in minor units (pesewas).` },
          });
        }
      }
      const secretKey = body.secret_key !== undefined ? String(body.secret_key).trim() : undefined;
      const publicKey = body.public_key !== undefined ? String(body.public_key).trim() : undefined;
      const webhookSecret = body.webhook_secret !== undefined ? String(body.webhook_secret).trim() : undefined;
      for (const [field, value] of [["secret_key", secretKey], ["public_key", publicKey], ["webhook_secret", webhookSecret]] as const) {
        if (value !== undefined && value.includes("•")) {
          return send(res, 400, {
            error: { code: "invalid_input", message: `${field} looks like a masked value — paste the full key, or leave it empty to keep the stored one.` },
          });
        }
      }
      if (secretKey && !/^sk_(test|live)_/.test(secretKey)) {
        return send(res, 400, {
          error: { code: "invalid_input", message: "secret_key must start with sk_test_ or sk_live_ (Paystack dashboard → Settings → API Keys & Webhooks)." },
        });
      }
      if (publicKey && !/^pk_(test|live)_/.test(publicKey)) {
        return send(res, 400, {
          error: { code: "invalid_input", message: "public_key must start with pk_test_ or pk_live_." },
        });
      }
      const existing = await getPaystackSettingsMasked(deps.sql);
      const togglesOnly = body.momo_enabled !== undefined || body.card_enabled !== undefined
        || body.bank_enabled !== undefined || body.payouts_enabled !== undefined
        || maxDisbursementMinor !== undefined || maxWithdrawalMinor !== undefined;
      if (!existing.configured && !secretKey && !togglesOnly) {
        return send(res, 400, {
          error: {
            code: "invalid_input",
            message: "First save needs secret_key. Later saves can omit it to keep the stored one.",
          },
        });
      }
      try {
        await upsertPaystackSettings(deps.sql, deps.vault, {
          secretKey: secretKey || undefined,
          publicKey: publicKey || undefined,
          webhookSecret: webhookSecret || undefined,
          momoEnabled: body.momo_enabled !== undefined ? Boolean(body.momo_enabled) : undefined,
          cardEnabled: body.card_enabled !== undefined ? Boolean(body.card_enabled) : undefined,
          bankEnabled: body.bank_enabled !== undefined ? Boolean(body.bank_enabled) : undefined,
          payoutsEnabled: body.payouts_enabled !== undefined ? Boolean(body.payouts_enabled) : undefined,
        }, adminId, paystackBase);
      } catch (err) {
        deps.log("warn", "[PM-PAYSTACK] settings save failed", { adminId, error: String(err) });
        return send(res, 409, {
          error: { code: "migration_required", message: "Paystack settings need database migration 043 (runs automatically on deploy). Redeploy the backend, then try again." },
        });
      }
      // Payout limits ride on platform_settings (migration 034).
      if (maxDisbursementMinor !== undefined || maxWithdrawalMinor !== undefined) {
        try {
          if (maxDisbursementMinor !== undefined) {
            await deps.sql`UPDATE platform_settings SET max_disbursement_minor = ${maxDisbursementMinor}::bigint WHERE id = TRUE`;
          }
          if (maxWithdrawalMinor !== undefined) {
            await deps.sql`UPDATE platform_settings SET max_withdrawal_minor = ${maxWithdrawalMinor}::bigint WHERE id = TRUE`;
          }
        } catch (err) {
          deps.log("warn", "[PM-PAYSTACK] payout limits save failed", { adminId, error: String(err) });
          return send(res, 409, {
            error: { code: "migration_required", message: "Payout limits need database migration 034 (runs automatically on deploy). Redeploy the backend, then try again." },
          });
        }
      }
      deps.log("info", "[PM-PAYSTACK] settings updated", { adminId });
      // Saving applies the credentials: re-register in place.
      let registration: { registered: boolean; source: string; mode: "test" | "live" | null; error?: string } | null = null;
      if (deps.reloadPaystackProvider) {
        try {
          registration = await deps.reloadPaystackProvider();
        } catch (err) {
          registration = { registered: false, source: "reload", mode: null, error: String(err) };
        }
        deps.log("info", "[PM-PAYSTACK] provider reload after save", { adminId, ...registration });
      }
      return send(res, 200, { ...(await paystackSettingsView()), registration });
    }

    // POST /v1/admin/settings/paystack/test — GET /balance with
    // the stored secret key. Paystack's own message comes back
    // verbatim; balances are pesewas.
    if (req.method === "POST" && path === "/v1/admin/settings/paystack/test") {
      const denied = guard("*"); if (denied) return true;
      const client = await paystackClient();
      if (!client) {
        return send(res, 409, {
          error: { code: "not_configured", message: "No Paystack secret key is stored yet. Save the keys first, then test the connection." },
        });
      }
      try {
        const result = await client.getBalances();
        deps.log("info", "[PM-PAYSTACK] connection test", { adminId, ok: result.ok, status: result.status, message: result.message });
        return send(res, 200, {
          ok: result.ok,
          status: result.status,
          message: result.message,
          balances: result.balances.map((b) => ({ currency: b.currency, balance_minor: b.balanceMinor })),
        });
      } catch (err) {
        deps.log("warn", "[PM-PAYSTACK] connection test failed", { adminId, error: String(err) });
        return send(res, 200, {
          ok: false,
          status: null,
          message: `Could not reach Paystack: ${String(err)}`,
          balances: [],
        });
      }
    }

    if (req.method === "POST" && path === "/v1/admin/settings/paystack/reload") {
      const denied = guard("*"); if (denied) return true;
      if (!deps.reloadPaystackProvider) {
        return send(res, 501, {
          error: { code: "not_configured", message: "Provider reload is not wired on this server." },
        });
      }
      const result = await deps.reloadPaystackProvider();
      deps.log("info", "[PM-PAYSTACK] provider reload", { adminId, ...result });
      return send(res, 200, { ok: result.registered, ...result });
    }

    // POST /v1/admin/settings/paystack/finalize-transfer —
    // { transfer_code, otp }: confirm a transfer Paystack parked
    // at status `otp` (transfer-approval OTP enabled on the
    // business). The payout row itself resolves through the
    // dispatcher's verify poll; this only releases the hold.
    if (req.method === "POST" && path === "/v1/admin/settings/paystack/finalize-transfer") {
      const denied = guard("payouts.approve"); if (denied) return true;
      const body = await readJson(req);
      const transferCode = String(body.transfer_code ?? "").trim();
      const otp = String(body.otp ?? "").trim();
      if (!transferCode || !otp) {
        return send(res, 400, {
          error: { code: "invalid_input", message: "transfer_code and otp are required." },
        });
      }
      const client = await paystackClient();
      if (!client) {
        return send(res, 409, {
          error: { code: "not_configured", message: "No Paystack secret key is stored yet." },
        });
      }
      try {
        const result = await client.finalizeTransfer(transferCode, otp);
        deps.log("info", "[PM-PAYSTACK] transfer finalize answered", { adminId, transferCode, ok: result.ok, message: result.message });
        return send(res, 200, { ok: result.ok, status: result.status, message: result.message });
      } catch (err) {
        return send(res, 200, { ok: false, status: null, message: `Could not reach Paystack: ${String(err)}` });
      }
    }

    return send(res, 404, { error: { code: "not_found", message: `No such admin endpoint: ${path}` } });
  }

  return false;
}

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

const DUMMY_HASH =
  "scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$" +
  "Y2Fubm90bWF0Y2hhbnl0aGluZ2V2ZXJiZWNhdXNldGhpcyBpcyBub3QgYSByZWFsIGRlcml2ZWQga2V5YXRhbGw=";

async function readJson(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json;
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

/* Browser sign-out is a plain form POST, so the browser asks for a page
   (Accept includes text/html) and must land back on the login page, not
   on a JSON body. An API client asks for JSON and keeps the
   200 {ok:true} below. */
function redirectBrowserToLogin(req: IncomingMessage, res: ServerResponse, loginPath: string): boolean {
  const accept = req.headers["accept"];
  const value = Array.isArray(accept) ? accept.join(", ") : (accept ?? "");
  if (!value.includes("text/html")) return false;
  const base = process.env.CHECKOUT_BASE_URL ?? "https://primemarketgateway-murex.vercel.app";
  res.writeHead(303, { location: `${base}${loginPath}` });
  res.end();
  return true;
}

function clientIp(req: IncomingMessage): string {
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && cf.trim()) return cf.trim();
  const real = req.headers["x-real-ip"];
  if (typeof real === "string" && real.trim()) return real.trim();
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd) return fwd.split(",")[0].trim();
  return req.socket.remoteAddress ?? "unknown";
}

/** Emails are PII. Logs get a masked form, never the address. */
function mask(email: string): string {
  const at = email.indexOf("@");
  return at <= 0 ? "***" : `${email[0]}***${email.slice(at)}`;
}

/** bigint and Date do not survive JSON.stringify. Normalise before sending. */
function jsonSafe(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  );
}
