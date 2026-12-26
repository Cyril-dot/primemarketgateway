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
  getYebeckSettings,
  getYebeckSettingsMasked,
  yebeckWebhookUrl,
  upsertYebeckSettings,
  YEBECK_API_BASE_URL,
  getPaystackSettings,
  getPaystackSettingsMasked,
  getPaystackToggles,
  paystackWebhookUrl,
  upsertPaystackSettings,
} from "@primemarketpay/db";
import { PaystackClient, modeFromSecretKey } from "@primemarketpay/provider-paystack";
import { presentPayoutStatus, SweepRepo, DEFAULT_SWEEP_THRESHOLD_MINOR } from "@primemarketpay/db";
import {
  getActiveGateway,
  getCommissionRates,
  updateCommissionRates,
  validateCommissionRates,
  providerSendFeeMinor,
  type CommissionRates,
  type DispatchablePayout,
} from "@primemarketpay/db";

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
  /** Customer-refund plumbing (2026-10-19): the chain refund sender.
   *  Absent sender = approvals park at 'approved'. (The SMS sender
   *  that used to sit beside it was removed repo-wide 2026-11-23;
   *  the merchant-SMS admin endpoint in this file went with it.) */
  readonly refundSender?: RefundSender | null;
  /** Vault for sealing admin-set gateway secrets (Yebeck). Absent
   *  → Yebeck writes answer 501, exactly like webhook-endpoint
   *  registration without CREDENTIAL_VAULT_KEY. */
  readonly vault?: Vault | null;
  /** Public base of the ingress (callback) host, for the webhook URL
   *  the admin page must display. Defaults to CALLBACK_BASE_URL. */
  readonly callbackBaseUrl?: string;
  /** Rebuild the Yebeck adapter from current credentials without
   *  a deploy (see providers.ts ensureYebeckProvider). Wired in
   *  main.ts; absent → the reload endpoint answers 501. */
  readonly reloadYebeckProvider?: () => Promise<{
    registered: boolean;
    source: string;
    error?: string;
  }>;
  /** Rebuild the Paystack adapter from current credentials without
   *  a deploy (providers.ts ensurePaystackProvider). Absent → the
   *  reload endpoint answers 501. */
  readonly reloadPaystackProvider?: () => Promise<{
    registered: boolean;
    source: string;
    mode: "test" | "live" | null;
    error?: string;
  }>;
  /** Yebeck account-name lookup, for verifying a sweep wallet at
   *  save time — ADVISORY-ONLY (owner order, 2026-11-27): a
   *  missing name never refuses the save; the verified name
   *  replaces the admin-typed one when it comes back, otherwise
   *  the typed name stands. Wired in main.ts from the same
   *  adapter lookup the disbursement endpoint uses; absent → the
   *  wallet is saved with the admin-typed name, unverified. */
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

      if (!Object.prototype.hasOwnProperty.call(body, "fee_bps")) {
        return send(res, 400, {
          error: { code: "invalid_input", message: "fee_bps is required — a number of basis points, or null to use the global default." },
        });
      }
      const feeBps = body.fee_bps === null ? null : Number(body.fee_bps);
      if (feeBps !== null && (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000)) {
        return send(res, 400, {
          error: { code: "invalid_input", message: "fee_bps must be an integer between 0 and 10000 (0%–100%)." },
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

      const result = await deps.admin.updateMerchantFees(found[0].internal_id, adminId, { feeBps, reserveBps });
      if (!result) return send(res, 404, { error: { code: "not_found", message: "No such merchant." } });

      deps.log("info", "merchant fees updated", { merchantId: fees[1], adminId, feeBps, reserveBps });
      return send(res, 200, {
        ok: true,
        fee_akwapay_bps_override: result.feeAkwaPayBpsOverride,
        fee_reserve_bps_override: result.feeReserveBpsOverride,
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
     * Approving executes the wallet send immediately (see refunds.ts). */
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
      const payouts = await deps.admin.listPayouts({ status: wanted === "pending" ? undefined : wanted });
      return send(res, 200, {
        data: payouts
          .filter((p) => wanted !== "pending" || p.status === "requested" || p.status === "pending_approval")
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
      const readyMinor = payoutMinor - reservedMinor > 0n ? payoutMinor - reservedMinor : 0n;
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
                ? "Money is settled in the main balance but not moved to the payout account yet."
                : "Nothing is ready for disbursement yet."
            : null;
      return {
        merchant, mode, payableMinor, payoutMinor, reserveMinor,
        reservedMinor, readyMinor, pendingMinor, toggles,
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
      // unmoved settled balance do not count.
      if (amount > readiness.readyMinor) {
        return send(res, 400, {
          error: {
            code: "funds_not_ready",
            message: `${fmt(readiness.readyMinor)} is ready for disbursement; ${fmt(amount)} was requested. ${fmt(readiness.pendingMinor)} is still pending settlement and ${fmt(readiness.payableMinor)} is settled but not moved to the payout account. Payout opens when the money is ready — nothing was sent.`,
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
      try {
        await deps.sql`
          INSERT INTO payouts (id, public_id, merchant_id, mode, amount_minor, currency, status, source,
                               destination_kind, destination_account, destination_name, destination_network,
                               requested_by_admin, commission_minor, net_minor, provider_key,
                               narration, idempotency_key)
          VALUES (${id}::uuid, ${publicId}, ${readiness.merchant.id}::uuid, ${readiness.mode}::api_mode,
                  ${amount.toString()}::bigint, 'GHS', 'approved'::payout_status, 'payout_account',
                  ${destinationKind}, ${account}, ${accountName},
                  ${destinationKind === "bank" ? bankCode : network},
                  ${adminId}::uuid, 0::bigint, ${amount.toString()}::bigint, 'paystack',
                  ${narration}, ${idempotencyKey})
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

      let status = "approved";
      let providerRef: string | null = null;
      let failureReason: string | null = null;
      if (deps.dispatchPayoutNow) {
        try {
          await deps.dispatchPayoutNow({
            id,
            publicId,
            merchantId: readiness.merchant.id,
            mode: readiness.mode,
            amountMinor: amount,
            netMinor: amount,
            currency: "GHS",
            source: "payout_account",
            status: "approved",
            providerRef: null,
            destination: {
              kind: destinationKind as "mobile_money" | "bank",
              accountNumber: account,
              accountName,
              bankCode: destinationKind === "bank" ? bankCode : null,
              network: destinationKind === "mobile_money" ? network : null,
            },
            providerKey: "paystack",
            providerFeeMinor: null,
            dispatchAttempts: 0,
          });
          const [row] = (await deps.sql`
            SELECT status::text AS status, provider_ref, failure_reason FROM payouts WHERE id = ${id}::uuid
          `) as Array<{ status: string; provider_ref: string | null; failure_reason: string | null }>;
          if (row?.status) {
            status = row.status;
            providerRef = row.provider_ref;
            failureReason = row.failure_reason;
          }
        } catch (err) {
          deps.log("error", "[PM-PAYSTACK] admin payout instant dispatch failed; the sweep will retry", { adminId, publicId, error: String(err) });
        }
      }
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
        message: status === "paid" || status === "succeeded"
          ? `Sent. ${fmt(amount)} has been paid via Paystack.`
          : status === "failed"
            ? `Could not be sent${failureReason ? ` — ${failureReason}` : ""}. No money left the payout account.`
            : `Sending via Paystack. ${fmt(amount)} is on its way — status is tracked until it lands.`,
        ...(after ? { readiness: readinessJson(after) } : {}),
      });
    }

    /* ---- admin direct withdrawal (owner order, 2026-11-28) ----
     * The admin withdraws straight from the gateway float (the
     * Yebeck available balance — the same source the auto-sweep
     * disburses from) to a MoMo number, on demand. No merchant is
     * involved: the payout row carries source 'admin_withdrawal'
     * and a null merchant_id, and the dispatcher debits the
     * platform's own equity in the float (see
     * adminWithdrawalDisbursed in @primemarketpay/ledger).
     *
     * CHARGES — NO commission on this path (owner order,
     * 2026-11-28: "this is an admin account so the 5% wont
     * apply"). The 5% is the MERCHANT withdrawal commission —
     * the rate a merchant pays when moving money into their
     * payout account. An admin withdrawing from the gateway
     * float is the platform owner taking their own money, so
     * commission is always 0 and net == gross, whatever any
     * per-merchant override says — this path never reads one.
     *   - send fee: providerSendFeeMinor(net, provider) — 0 on
     *     the Yebeck rail (Yebeck's own fee is reported at
     *     settlement and stamped on the row, never
     *     pre-deducted).
     *   - NO 2% platform fee: that rides only on the legacy
     *     auto-withdrawal queue (calculatePayoutSplit).
     * The ACTUAL amount withdrawn — what Yebeck is told to
     * send and what lands — is net = gross − commission −
     * send fee, which here is just the gross. The response
     * carries all four figures, so the admin sees the real
     * amount, never the gross dressed up as the send.
     *
     * The row goes through the SAME dispatcher as every merchant
     * payout (atomic claim, re-query-before-resend, amount guard,
     * two-strike rule) — no parallel send path. The account-name
     * lookup is advisory-only (4b00f0a/110bc76/d12ba5c): a missing
     * name never blocks, no 402, no phone-guard strike. A dead
     * destination is refused by Yebeck at dispatch, no money
     * moves. The float check is against the FULL amount — with
     * no commission, net == gross, so the amount that leaves
     * the float is the amount requested; a float holding exactly
     * that can always send it. (This settles the open flag from
     * 2639035: the net-vs-gross question is gone, there is no
     * retained commission anymore.)
     *
     * Idempotency: send Idempotency-Key. A retry with the same key
     * returns the original payout (same public_id, live status)
     * and never creates or dispatches a second one. */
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
      // Canonical 233-form, the form Yebeck takes: 0XXXXXXXXX → 233XXXXXXXXX.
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
          ? " No money left the float — check the destination and try again."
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
              : `Sending. ${fmtMinor(landed)} is on its way to the MoMo number — it usually lands within a minute.`,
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

      // Pricing: NO commission on the admin path (owner order,
      // 2026-11-28) — the admin is the platform owner taking
      // their own money from the float, so commission is always
      // 0 and net == gross, whatever any per-merchant override
      // says. This path never reads a commission rate at all.
      // No 2% platform fee either — that rides only on the
      // legacy auto-withdrawal queue. The send fee is priced
      // off the net, the way the dispatcher prices it; on
      // Yebeck it is 0 (Yebeck's own fee is reported at
      // settlement and stamped on the row, never pre-deducted).
      const commissionMinor = 0n;
      const netMinor = amount;
      const providerKey = (await getActiveGateway(deps.sql).catch(() => null)) ?? "yebeck";
      const sendFeeMinor = providerSendFeeMinor(netMinor, providerKey);
      const landedMinor = netMinor - sendFeeMinor;
      if (landedMinor <= 0n) {
        return send(res, 400, {
          error: { code: "amount_too_small", message: `The provider send fee of ${fmtMinor(sendFeeMinor)} leaves nothing to send from ${fmtMinor(netMinor)}.` },
        });
      }

      // The rail must be able to send payouts. Absent provider map
      // (tests) → fail closed: the dispatcher would refuse it
      // anyway, and refusing here keeps the row from ever existing.
      const provider = deps.providers?.get(providerKey) as
        | { capabilities?: { payouts?: boolean }; getAvailableBalance?: (currency: string) => Promise<number | null> }
        | undefined;
      if (!provider || provider.capabilities?.payouts !== true) {
        return send(res, 503, {
          error: { code: "gateway_unavailable", message: `Withdrawals cannot be sent on the ${providerKey} rail right now. Try again later.` },
        });
      }

      // Float check, against provider truth: the Yebeck available
      // balance must cover the FULL amount — with no commission,
      // net == gross, so the amount that leaves the float is the
      // amount requested. An unreadable balance fails closed:
      // refuse, send nothing.
      let floatMinor: bigint | null = null;
      try {
        const availableMajor = typeof provider.getAvailableBalance === "function"
          ? await provider.getAvailableBalance("GHS")
          : null;
        floatMinor = availableMajor == null ? null : BigInt(Math.floor(availableMajor * 100));
      } catch {
        floatMinor = null;
      }
      if (floatMinor == null) {
        return send(res, 503, {
          error: { code: "float_unavailable", message: "Could not read the Yebeck float balance. Nothing was sent — try again." },
        });
      }
      if (floatMinor < netMinor) {
        return send(res, 400, {
          error: {
            code: "insufficient_float",
            message: `The Yebeck float holds ${fmtMinor(floatMinor)} — not enough for the ${fmtMinor(netMinor)} this withdrawal would send. Nothing was sent.`,
          },
        });
      }

      // Yebeck lookup, ADVISORY-ONLY (owner order, 2026-11-27 —
      // the payout-side twin of the 4b00f0a collection fix): ask
      // Yebeck (POST /account-name) for the destination's name and
      // log the outcome, but NEVER refuse on it. A lookup that
      // finds no account, answers without a name, or cannot run
      // leaves the caller-supplied name on the row and the payout
      // proceeds — the disbursement itself is the final check.
      // The VERIFIED name, when one comes back, still replaces the
      // caller-supplied one on the row. No lookup wired (Yebeck
      // unregistered) → proceed the same way.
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
          deps.log("warn", "admin withdrawal: yebeck account lookup threw — proceeding with the supplied name", { adminId, error: String(err) });
        }
        if (lookup) {
          if (lookup.ok) {
            destinationName = lookup.accountName;
          } else {
            deps.log("warn", "admin withdrawal: yebeck account lookup did not verify the destination — proceeding with the supplied name", {
              adminId, maskedAccount: maskMsisdn(account), reason: lookup.reason ?? "unknown", message: lookup.message,
            });
          }
        }
      } else {
        deps.log("warn", "admin withdrawal: yebeck account lookup unavailable — proceeding with the supplied name", { adminId });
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
                               narration, idempotency_key)
          VALUES (${id}::uuid, ${publicId}, NULL, 'live'::api_mode,
                  ${amount.toString()}::bigint, ${currency}, 'approved'::payout_status, 'admin_withdrawal',
                  'mobile_money', ${account}, ${destinationName}, ${network},
                  ${adminId}::uuid, ${commissionMinor.toString()}::bigint, ${netMinor.toString()}::bigint, ${providerKey},
                  ${narration}, ${idempotencyKey})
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

      let status = "approved";
      let providerRef: string | null = null;
      if (deps.dispatchPayoutNow) {
        try {
          await deps.dispatchPayoutNow({
            id,
            publicId,
            merchantId: null,
            // Yebeck is live-only, and the admin console operates
            // in live mode (see platformStats("live") above) — an
            // admin withdrawal is always a live-mode row.
            mode: 'live',
            amountMinor: amount,
            netMinor,
            currency,
            source: "admin_withdrawal",
            status: "approved",
            providerRef: null,
            destination: {
              kind: "mobile_money",
              accountNumber: account,
              accountName: destinationName,
              bankCode: null,
              network,
            },
            providerKey,
            providerFeeMinor: null,
            dispatchAttempts: 0,
          });
          const [row] = (await deps.sql`
            SELECT status::text AS status, provider_ref FROM payouts WHERE id = ${id}::uuid
          `) as Array<{ status: string; provider_ref: string | null }>;
          if (row?.status) {
            status = row.status;
            providerRef = row.provider_ref;
          }
        } catch (err) {
          // Never fail the request because the instant attempt could
          // not complete — the row stands at 'approved' and the
          // worker sweep retries it.
          deps.log("error", "admin withdrawal instant dispatch failed; the sweep will retry", { adminId, publicId, error: String(err) });
        }
      }

      deps.log("info", "admin withdrawal sent from the gateway float", {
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

    /* ---- admin gateway float balance (owner order, 2026-11-28) ----
     * What the Withdraw tab shows beside the form: the LIVE
     * Yebeck available balance — the same float, read the same
     * way, as the POST /v1/admin/withdraw float check
     * (provider.getAvailableBalance("GHS")). A live read on
     * every call, no caching anywhere on this path: a cached
     * number could go stale and the admin would plan a
     * withdrawal against money that is no longer there.
     * Unreadable → 503 balance_unavailable, never a stale or
     * made-up number. The tab shows "Balance unavailable" and
     * the withdraw button still works — the endpoint does its
     * own float check and refuses with 400 if the float cannot
     * cover it. */
    if (req.method === "GET" && path === "/v1/admin/balance") {
      const denied = guard("payouts.read"); if (denied) return true;
      const providerKey = (await getActiveGateway(deps.sql).catch(() => null)) ?? "yebeck";
      const provider = deps.providers?.get(providerKey) as
        | { getAvailableBalance?: (currency: string) => Promise<number | null> }
        | undefined;
      let availableMinor: number | null = null;
      try {
        const availableMajor = typeof provider?.getAvailableBalance === "function"
          ? await provider.getAvailableBalance("GHS")
          : null;
        availableMinor = availableMajor == null ? null : Math.floor(availableMajor * 100);
      } catch {
        availableMinor = null;
      }
      if (availableMinor == null) {
        return send(res, 503, {
          error: { code: "balance_unavailable", message: "Could not read the Yebeck float balance right now. Try again." },
        });
      }
      return send(res, 200, {
        provider: providerKey,
        currency: "GHS",
        available_minor: availableMinor,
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
        // Pre-migration 027 there is no column; 'blupay' is the
        // standing default, so the console shows today's behaviour.
        active_gateway: row?.active_gateway ?? "blupay",
        // Per-method selectors (migration 043): null = card/bank
        // not enabled, said plainly at checkout.
        card_gateway: row?.card_gateway ?? null,
        bank_gateway: row?.bank_gateway ?? null,
        // Admin-set commission rates (migration 044), bps + percent.
        collection_fee_bps: rates.collectionFeeBps,
        collection_fee_percent: rates.collectionFeeBps / 100,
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
      const activeGateway = body.active_gateway !== undefined ? String(body.active_gateway) : undefined;
      const cardGateway = body.card_gateway !== undefined
        ? (body.card_gateway === null || body.card_gateway === "" ? null : String(body.card_gateway))
        : undefined;
      const bankGateway = body.bank_gateway !== undefined
        ? (body.bank_gateway === null || body.bank_gateway === "" ? null : String(body.bank_gateway))
        : undefined;

      if (activeGateway !== undefined && !["blupay", "mojopay", "yebeck", "paystack"].includes(activeGateway)) {
        return send(res, 400, {
          error: { code: "invalid_input", message: "active_gateway must be blupay, mojopay, yebeck or paystack." },
        });
      }
      for (const [field, value] of [["card_gateway", cardGateway], ["bank_gateway", bankGateway]] as const) {
        if (value !== undefined && value !== null && value !== "paystack") {
          return send(res, 400, {
            error: { code: "invalid_input", message: `${field} must be paystack or null (not enabled).` },
          });
        }
      }

      if (withdrawalsEnabled !== undefined && !(await hasSettingsColumn("withdrawals_enabled"))) {
        return send(res, 409, { error: { code: "migration_required", message: "The withdrawals toggle needs database migration 017. Run `npm run migrate` once, then try again." } });
      }
      if (payoutsEnabled !== undefined && !(await hasSettingsColumn("payouts_enabled"))) {
        return send(res, 409, { error: { code: "migration_required", message: "The payouts toggle needs database migration 028. Run `npm run migrate` once, then try again." } });
      }
      if (activeGateway !== undefined && !(await hasSettingsColumn("active_gateway"))) {
        return send(res, 409, { error: { code: "migration_required", message: "The active-gateway toggle needs database migration 027. Run `npm run migrate` once, then try again." } });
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
      if (activeGateway !== undefined) {
        try {
          await deps.sql`UPDATE platform_settings SET active_gateway = ${activeGateway} WHERE id = TRUE`;
        } catch (err) {
          // Pre-migration 034 the CHECK still rejects 'yebeck'
          // with a check violation; surface that as a migration
          // answer, not a 500, so the console can say what to do.
          deps.log("warn", "active_gateway update failed", { adminId, activeGateway, error: String(err) });
          return send(res, 409, {
            error: { code: "migration_required", message: "Setting that active gateway needs the latest database migrations (they run automatically on deploy). Redeploy the backend, then try again." },
          });
        }
      }
      for (const [field, value] of [["card_gateway", cardGateway], ["bank_gateway", bankGateway]] as const) {
        if (value === undefined) continue;
        try {
          if (field === "card_gateway") {
            await deps.sql`UPDATE platform_settings SET card_gateway = ${value} WHERE id = TRUE`;
          } else {
            await deps.sql`UPDATE platform_settings SET bank_gateway = ${value} WHERE id = TRUE`;
          }
        } catch (err) {
          deps.log("warn", "method gateway update failed", { adminId, field, error: String(err) });
          return send(res, 409, {
            error: { code: "migration_required", message: "Card/bank gateway selection needs database migration 043 (runs automatically on deploy). Redeploy the backend, then try again." },
          });
        }
      }
      await deps.sql`UPDATE platform_settings SET updated_at = NOW(), updated_by = ${adminId}::uuid WHERE id = TRUE`;
      deps.log("info", "platform settings updated", { adminId, enabled, withdrawalsEnabled, payoutsEnabled, message, activeGateway, cardGateway, bankGateway });
      return send(res, 200, { ok: true });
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
      collection_fee_bps: rates.collectionFeeBps,
      collection_fee_percent: rates.collectionFeeBps / 100,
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
        ["collectionFeeBps", "collection_fee_bps", "collection_fee_percent"],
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
          error: { code: "invalid_input", message: "Send at least one rate: collection_fee_bps, withdrawal_commission_bps, customer_fee_bps or payout_platform_fee_bps." },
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

    /* ---- Yebeck gateway settings (migrations 033–034) ----
     *
     * The Ghana gateway: direct MoMo prompt for collections on all
     * three networks, plus automatic disbursements. Credentials are
     * set here by a super admin, encrypted at rest with the Vault,
     * and masked on read — last four only, never full values, never
     * logged. An empty secret field on PUT means "keep existing"; a
     * masked value (••••1234) sent back is rejected, so a form that
     * round-trips the display value can never store the mask as the
     * secret. Yebeck has ONE secret (the API key) — no merchant id,
     * username or webhook secret: Yebeck documents no webhook
     * signature scheme, so callbacks are doorbells and settlement
     * always comes from a status re-query.
     *
     * PAYOUTS: Yebeck supports disbursements, so a disbursement
     * created while it is active is `requested` with provider_key
     * 'yebeck'; once an admin approves it in the Withdrawals queue
     * the dispatcher sends it through Yebeck automatically (see
     * me.ts). There is no manual path any more: the old mark-paid
     * endpoint (admin pays outside PrimeMarket Pay, then marks paid) was
     * removed with Payteller.
     *
     * PAYOUT LIMITS (migration 034) live on platform_settings and
     * ride this section's GET/PUT: max_disbursement_minor caps a
     * single Yebeck disbursement (GH₵10,000 — Yebeck's own cap),
     * max_withdrawal_minor caps a single merchant withdrawal
     * request. Both default to 1,000,000 minor. */
    const yebeckBase = deps.callbackBaseUrl
      ?? process.env.CALLBACK_BASE_URL
      ?? "https://primemarketgateway.onrender.com";
    const yebeckEnv = "live"; // Yebeck is live-only: no sandbox, no test keys.

    /** Payout limits, fail-soft to the migration-034 defaults. */
    const yebeckPayoutLimits = async (): Promise<{ maxDisbursementMinor: number; maxWithdrawalMinor: number }> => {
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

    if (req.method === "GET" && path === "/v1/admin/settings/yebeck") {
      const denied = guard("*"); if (denied) return true;
      const masked = await getYebeckSettingsMasked(deps.sql, yebeckBase);
      // No vault gate: the URL falls back to the environment token
      // when nothing is stored yet, and that needs no decryption.
      const webhookUrl = await yebeckWebhookUrl(deps.sql, deps.vault, yebeckBase).catch(() => null);
      // Ingress accepts the webhook only when the SAME token is set
      // as YEBECK_CALLBACK_TOKEN in its environment. The API
      // process can only report what it sees: whether its own env
      // carries a token and whether it matches the stored one.
      const envToken = process.env.YEBECK_CALLBACK_TOKEN ?? "";
      let ingressTokenMatchesEnv: boolean | null = null;
      if (masked.configured && deps.vault) {
        const stored = await getYebeckSettings(deps.sql, deps.vault).catch(() => null);
        ingressTokenMatchesEnv = stored ? stored.callbackToken === envToken : null;
      }
      const limits = await yebeckPayoutLimits();
      return send(res, 200, {
        configured: masked.configured,
        api_key_masked: masked.apiKeyMasked,
        callback_token_masked: masked.callbackTokenMasked,
        webhook_url: webhookUrl,
        updated_at: masked.updatedAt,
        environment: yebeckEnv,
        ingress_token_env_set: envToken.length > 0,
        ingress_token_matches_env: ingressTokenMatchesEnv,
        max_disbursement_minor: limits.maxDisbursementMinor,
        max_withdrawal_minor: limits.maxWithdrawalMinor,
      });
    }

    if (req.method === "PUT" && path === "/v1/admin/settings/yebeck") {
      const denied = guard("*"); if (denied) return true;
      if (!deps.vault) {
        return send(res, 501, {
          error: {
            code: "not_configured",
            message: "Yebeck settings need a credential vault (CREDENTIAL_VAULT_KEY is unset).",
          },
        });
      }
      const body = await readJson(req);
      const apiKey = body.api_key !== undefined ? String(body.api_key) : undefined;
      const maxDisbursementMinor = body.max_disbursement_minor !== undefined ? Number(body.max_disbursement_minor) : undefined;
      const maxWithdrawalMinor = body.max_withdrawal_minor !== undefined ? Number(body.max_withdrawal_minor) : undefined;

      if (apiKey !== undefined && apiKey.includes("•")) {
        return send(res, 400, {
          error: { code: "invalid_input", message: "api_key looks like a masked value — paste the full secret, or leave it empty to keep the stored one." },
        });
      }
      for (const [field, value] of [["max_disbursement_minor", maxDisbursementMinor], ["max_withdrawal_minor", maxWithdrawalMinor]] as const) {
        if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
          return send(res, 400, {
            error: { code: "invalid_input", message: `${field} must be a non-negative integer in minor units (pesewas).` },
          });
        }
      }

      const existing = await getYebeckSettingsMasked(deps.sql, yebeckBase);
      if (!existing.configured && !apiKey) {
        return send(res, 400, {
          error: {
            code: "invalid_input",
            message: "First save needs api_key. Later saves can omit it to keep the stored one.",
          },
        });
      }

      let saved;
      try {
        saved = await upsertYebeckSettings(
          deps.sql,
          deps.vault,
          { apiKey: apiKey || undefined },
          adminId,
          yebeckBase,
        );
      } catch (err) {
        deps.log("warn", "yebeck settings save failed", { adminId, error: String(err) });
        return send(res, 409, {
          error: { code: "migration_required", message: "Yebeck settings need database migration 033. Run `npm run migrate` once, then try again." },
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
          deps.log("warn", "yebeck payout limits save failed", { adminId, error: String(err) });
          return send(res, 409, {
            error: { code: "migration_required", message: "Yebeck payout limits need database migration 034. Run `npm run migrate` once, then try again." },
          });
        }
      }
      deps.log("info", "yebeck settings updated", { adminId });
      // Saving must actually apply the credentials. The running
      // process keeps its provider map until something rebuilds it,
      // so a save that only writes the row leaves the gateway
      // unregistered: the pay endpoint kept 503ing after a save
      // until a restart or a reload click, while the page said
      // "Saving applies the credentials automatically". Re-register
      // here, best-effort — a registration failure must not fail
      // the save itself, but the caller must see it.
      let registration: { registered: boolean; source: string; error?: string } | null = null;
      if (deps.reloadYebeckProvider) {
        try {
          registration = await deps.reloadYebeckProvider();
        } catch (err) {
          registration = { registered: false, source: "reload", error: String(err) };
        }
        deps.log("info", "yebeck provider reload after save", { adminId, ...registration });
      }
      const limits = await yebeckPayoutLimits();
      return send(res, 200, {
        configured: saved.configured,
        api_key_masked: saved.apiKeyMasked,
        callback_token_masked: saved.callbackTokenMasked,
        webhook_url: saved.webhookUrl,
        updated_at: saved.updatedAt,
        environment: yebeckEnv,
        max_disbursement_minor: limits.maxDisbursementMinor,
        max_withdrawal_minor: limits.maxWithdrawalMinor,
        registration,
      });
    }

    // POST /v1/admin/settings/yebeck/test — GET /account-balance
    // against Yebeck with the STORED credentials (an authenticated
    // call: 200 means the key is valid, 401 means it is not).
    // Yebeck has no /auth probe endpoint. Plain pass/fail +
    // environment; the provider's status is reported, secrets
    // never leave the server and are never logged.
    if (req.method === "POST" && path === "/v1/admin/settings/yebeck/test") {
      const denied = guard("*"); if (denied) return true;
      const stored = deps.vault
        ? await getYebeckSettings(deps.sql, deps.vault).catch(() => null)
        : null;
      if (!stored) {
        return send(res, 409, {
          error: { code: "not_configured", message: "No Yebeck credentials are stored yet. Save them first, then test the connection." },
        });
      }
      const baseUrl = (process.env.YEBECK_BASE_URL ?? YEBECK_API_BASE_URL).replace(/\/$/, "");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const resp = await fetch(`${baseUrl}/account-balance`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${stored.apiKey}`,
          },
          signal: controller.signal,
        });
        const ok = resp.status === 200;
        deps.log("info", "yebeck connection test", { adminId, ok, status: resp.status });
        return send(res, 200, {
          ok,
          environment: yebeckEnv,
          status: resp.status,
          message: ok
            ? "Yebeck accepted the stored credentials."
            : `Yebeck refused the stored credentials (HTTP ${resp.status}). Check the API key, then save again.`,
        });
      } catch (err) {
        deps.log("warn", "yebeck connection test failed", { adminId, error: String(err) });
        return send(res, 200, {
          ok: false,
          environment: yebeckEnv,
          status: null,
          message: "Could not reach Yebeck. Check the network, then try again.",
        });
      } finally {
        clearTimeout(timer);
      }
    }

    // POST /v1/admin/settings/yebeck/reload — rebuild the
    // Yebeck adapter from the current credentials (stored or
    // env) WITHOUT a deploy or restart. Use after saving keys, or
    // after the adapter package lands, to make the new config live.
    if (req.method === "POST" && path === "/v1/admin/settings/yebeck/reload") {
      const denied = guard("*"); if (denied) return true;
      if (!deps.reloadYebeckProvider) {
        return send(res, 501, {
          error: { code: "not_configured", message: "Provider reload is not wired on this server." },
        });
      }
      const result = await deps.reloadYebeckProvider();
      deps.log("info", "yebeck provider reload", { adminId, ...result });
      return send(res, 200, { ok: result.registered, ...result, environment: yebeckEnv });
    }

    /* ---- Paystack gateway settings (migration 043) ----
     *
     * Owner order 2026-12-25: Paystack as a gateway option —
     * direct MoMo push collections, card/bank hosted checkout,
     * transfer payouts. Keys are admin-set here, encrypted at
     * rest, masked on read; blank keeps existing; a masked value
     * sent back is rejected. Mode comes from the secret-key
     * prefix (sk_test_ / sk_live_). Per-method toggles gate each
     * leg plainly — a method switched off is disabled, never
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
      if (!existing.configured && !secretKey) {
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

    /* ---------------- Auto-sweep (owner order, 2026-11-27) ----------------
     * Platform money out of the gateway: when the Yebeck available
     * balance reaches the threshold (default GH₵5,000) the worker
     * sweeps the FULL balance to an admin-set wallet, rotating
     * across the admins who set one. No commission, no fee — it is
     * the platform's own money moving to the admin. The log is
     * append-only; the wallet config itself is a setting and may
     * be changed or removed. */

    const sweepWalletJson = (w: {
      id: string; adminUserId: string; adminName: string;
      destinationKind: string; accountNumber: string;
      network: string | null; bankCode: string | null;
      accountName: string; createdAt: string;
    }) => ({
      id: w.id,
      admin_user_id: w.adminUserId,
      admin_name: w.adminName,
      destination_kind: w.destinationKind,
      account_number: w.accountNumber,
      network: w.network,
      bank_code: w.bankCode,
      account_name: w.accountName,
      created_at: w.createdAt,
    });

    if (req.method === "GET" && path === "/v1/admin/settings/sweep") {
      const denied = guard("*"); if (denied) return true;
      const repo = new SweepRepo(deps.sql);
      const threshold = await repo.getThresholdMinor().catch(() => DEFAULT_SWEEP_THRESHOLD_MINOR);
      const wallets = await repo.listWallets().catch(() => []);
      return send(res, 200, {
        threshold_minor: threshold.toString(),
        wallets: wallets.map(sweepWalletJson),
      });
    }

    if (req.method === "PUT" && path === "/v1/admin/settings/sweep") {
      const denied = guard("*"); if (denied) return true;
      const body = await readJson(req);
      const threshold = (body as Record<string, unknown>).threshold_minor;
      if (typeof threshold !== "number" || !Number.isInteger(threshold) || threshold < 0) {
        return send(res, 400, { error: { code: "invalid_threshold", message: "threshold_minor must be a non-negative integer (minor units)." } });
      }
      const repo = new SweepRepo(deps.sql);
      try {
        await repo.setThresholdMinor(BigInt(threshold));
      } catch {
        return send(res, 409, { error: { code: "migration_required", message: "Run the 035 auto-sweep migration first." } });
      }
      deps.log("info", "sweep threshold set", { adminId, thresholdMinor: threshold });
      return send(res, 200, { threshold_minor: String(threshold) });
    }

    if (req.method === "POST" && path === "/v1/admin/settings/sweep/wallet") {
      const denied = guard("*"); if (denied) return true;
      const body = await readJson(req) as Record<string, unknown>;
      const kind = body.destination_kind;
      const accountNumber = String(body.account_number ?? "").trim();
      const network = typeof body.network === "string" ? body.network.toUpperCase() : "";
      const bankCode = typeof body.bank_code === "string" ? body.bank_code.trim() : "";
      const bad = (code: string, message: string) => send(res, 400, { error: { code, message } });
      if (kind !== "mobile_money" && kind !== "bank") return bad("invalid_destination", "destination_kind must be 'mobile_money' or 'bank'.");
      if (!accountNumber) return bad("invalid_destination", "account_number is required.");
      if (kind === "mobile_money" && network !== "MTN" && network !== "TELECEL" && network !== "AIRTELTIGO") {
        return bad("invalid_destination", "network must be MTN, TELECEL or AIRTELTIGO.");
      }
      if (kind === "bank" && !bankCode) return bad("invalid_destination", "bank_code is required for a bank wallet.");
      const admin = await deps.admin.findAdminById(adminId);
      if (!admin) return send(res, 404, { error: { code: "not_found", message: "Admin not found." } });
      // Verify the wallet against Yebeck where the lookup is wired —
      // ADVISORY-ONLY (owner order, 2026-11-27, the payout-side
      // twin of the 4b00f0a collection fix): a lookup that finds no
      // account, answers without a name, or cannot run NEVER
      // refuses the save. The verified name replaces the
      // admin-typed one when it comes back; otherwise the typed
      // name stands and the sweep's own disbursement is the final
      // check. The admin must still type a name when the lookup
      // gives none — the wallet row needs one.
      let accountName = String(body.account_name ?? "").trim();
      if (deps.lookupAccountName) {
        const result = await deps.lookupAccountName(
          kind === "mobile_money"
            ? { channel: "mobile_money", msisdn: accountNumber, network: network as 'MTN' | 'TELECEL' | 'AIRTELTIGO' }
            : { channel: "bank_transfer", bankCode, accountNumber },
        ).catch(() => null);
        if (result?.ok) {
          accountName = result.accountName;
        } else if (result) {
          deps.log("warn", "sweep wallet lookup did not verify the destination — saving with the typed name", {
            adminId, reason: result.reason ?? "unknown", message: result.message,
          });
        } else {
          deps.log("warn", "sweep wallet lookup threw — saving with the typed name", { adminId });
        }
      }
      if (!accountName) {
        return bad("invalid_destination", "account_name is required when the account cannot be verified.");
      }
      const repo = new SweepRepo(deps.sql);
      try {
        const wallet = await repo.upsertWallet({
          adminUserId: adminId,
          adminName: admin.name,
          destinationKind: kind,
          accountNumber,
          network: kind === "mobile_money" ? network : null,
          bankCode: kind === "bank" ? bankCode : null,
          accountName,
        });
        deps.log("info", "sweep wallet set", { adminId, adminName: admin.name, kind });
        return send(res, 200, { wallet: sweepWalletJson(wallet) });
      } catch {
        return send(res, 409, { error: { code: "migration_required", message: "Run the 035 auto-sweep migration first." } });
      }
    }

    if (req.method === "DELETE" && path === "/v1/admin/settings/sweep/wallet") {
      const denied = guard("*"); if (denied) return true;
      const repo = new SweepRepo(deps.sql);
      const deleted = await repo.deleteWallet(adminId).catch(() => false);
      deps.log("info", "sweep wallet removed", { adminId, deleted });
      return send(res, 200, { deleted });
    }

    if (req.method === "GET" && path === "/v1/admin/sweep-logs") {
      const denied = guard("payouts.read"); if (denied) return true;
      const repo = new SweepRepo(deps.sql);
      const rows = await repo.listSweeps(200).catch(() => []);
      const totals = await repo.sweepTotals().catch(() => ({ perDay: [], grandTotalMinor: 0n }));
      return send(res, 200, {
        data: rows.map((r) => ({
          id: r.id,
          amount_minor: r.amountMinor.toString(),
          admin_user_id: r.adminUserId,
          admin_name: r.adminName,
          destination_kind: r.destinationKind,
          destination_account: r.destinationAccount,
          destination_network: r.destinationNetwork,
          destination_bank_code: r.destinationBankCode,
          yebeck_reference: r.yebeckReference,
          status: r.status,
          failure_reason: r.failureReason,
          created_at: r.createdAt,
          completed_at: r.completedAt,
        })),
        per_day: totals.perDay.map((d) => ({ day: d.day, total_minor: d.totalMinor.toString() })),
        grand_total_minor: totals.grandTotalMinor.toString(),
      });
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
