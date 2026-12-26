import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readCookie, hashToken, MERCHANT_COOKIE } from "@primemarketpay/identity";
import type { SessionRepo, DocumentStore, DocumentType } from "@primemarketpay/db";
import {
  parseDataUrl, DOCUMENT_TYPES,
  isValidGhanaCardNumber, normalizeGhanaCardNumber, GHANA_CARD_NUMBER_MESSAGE,
} from "@primemarketpay/db";

/**
 * Becoming a merchant.
 *
 * A user account and a merchant account are different things. You
 * sign up, look around, read the docs, then apply. The application
 * is a deliberate act with a decision attached, not a checkbox on
 * a signup form.
 *
 * THE REVIEW WINDOW
 * Seven days, stored on the row at submission rather than computed
 * on read. If the policy changes later, nobody who already applied
 * silently gets a different promise than the one they were given.
 */

const REVIEW_DAYS = 7;

/**
 * The current revision of the merchant agreement.
 *
 * Bump this when the documents change. Existing merchants keep their
 * recorded acceptance of the old version, and the dashboard can then
 * ask them to accept the new one, which is what "we updated our terms"
 * actually requires.
 */
const TERMS_VERSION = "2026-08-01";

/**
 * Which form step collects the Ghana Card (number + front + back).
 * Step 2 was identity verification; the card step takes its place,
 * so the terms step stays 4 and nothing after it moves.
 */
export const GHANA_CARD_STEP = 2;

export interface ApplyDeps {
  readonly sessions: SessionRepo;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql: any;
  readonly log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
  /** Verification vendor. Absent means identity goes to manual review. */
  readonly identityVendor?: IdentityVendor;
  /** Encrypted document storage. Absent means uploads are refused. */
  readonly documents?: DocumentStore;
}

/**
 * The verification provider.
 *
 * Deliberately an interface with one implementation swapped in at
 * boot, because this is the piece most likely to change: pricing,
 * coverage and accuracy on African faces all vary, and being able
 * to move vendors without touching the application flow is worth
 * the indirection.
 *
 * Note what does NOT cross this boundary in either direction: no
 * image is returned, and nothing image-shaped is stored.
 */
export interface IdentityVendor {
  readonly name: string;
  submitBiometricKyc(input: {
    jobId: string;
    idType: string;
    idNumber: string;
    firstName: string;
    lastName: string;
    /** base64 selfie frames. Forwarded, never persisted. */
    images: string[];
  }): Promise<{
    providerJobId: string;
    status: "pending" | "passed" | "failed" | "manual_review";
    livenessPassed?: boolean;
    faceMatchPassed?: boolean;
    idAuthorityChecked?: boolean;
    resultCode?: string;
    resultText?: string;
  }>;
}

export async function handleApplyRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: ApplyDeps,
): Promise<boolean> {
  if (!path.startsWith("/v1/apply")) return false;

  const token = readCookie(req.headers.cookie, MERCHANT_COOKIE);
  const subject = token ? await deps.sessions.resolve(hashToken(token)) : null;
  if (!subject || subject.kind !== "merchant") {
    return send(res, 401, { error: { code: "not_authenticated", message: "Sign in to continue." } });
  }
  const userId = subject.userId;

  /* ---------------- read the current application ---------------- */
  if (req.method === "GET" && path === "/v1/apply") {
    const [app] = (await deps.sql`
      SELECT * FROM merchant_applications
      WHERE user_id = ${userId}::uuid
      ORDER BY created_at DESC LIMIT 1
    `) as Array<Record<string, unknown>>;

    if (!app) return send(res, 200, { application: null });

    /**
     * The supplementary lists are fetched tolerantly.
     *
     * The application row is what decides which screen the user
     * sees. Owners, documents and verifications only populate parts
     * of it. Letting one failing sub-query take down the whole
     * response meant a user landed back on "Start application" with
     * no explanation, which is indistinguishable from the button
     * being broken.
     *
     * Failures are logged and reported in `partial` so the problem
     * is visible rather than silent.
     */
    const partial: string[] = [];
    const tolerant = async <T>(name: string, run: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await run();
      } catch (err) {
        deps.log("error", `could not load ${name} for application`, { applicationId: app.id, error: String(err) });
        partial.push(name);
        return fallback;
      }
    };

    const appId = app.id as string;

    const owners = await tolerant("owners", async () => (await deps.sql`
      SELECT id, full_name, role, ownership_percent, ghana_card_number, is_pep, pep_detail, verified_at
      FROM business_owners WHERE application_id = ${appId}::uuid ORDER BY created_at
    `) as Array<Record<string, unknown>>, []);

    const verifications = await tolerant("verifications", async () => (await deps.sql`
      SELECT id, status, liveness_passed, face_match_passed, id_authority_checked,
             result_text, attempted_at, id_type, id_number_last4
      FROM identity_verifications WHERE application_id = ${appId}::uuid
      ORDER BY attempted_at DESC
    `) as Array<Record<string, unknown>>, []);

    // doc_type::text so this still reads on a pre-042 database,
    // where the column is the old enum. deleted_at rides along so
    // the UI never shows a purged document as still uploaded.
    const docs = await tolerant("documents", async () => (await deps.sql`
      SELECT id, doc_type::text AS doc_type, original_filename, uploaded_at,
             approved, reject_reason, deleted_at
      FROM kyb_documents WHERE application_id = ${appId}::uuid ORDER BY uploaded_at
    `) as Array<Record<string, unknown>>, []);

    const accounts = await tolerant("settlement account", async () => (await deps.sql`
      SELECT kind, account_number, account_name, network, enquiry_name, verified
      FROM settlement_accounts WHERE application_id = ${appId}::uuid LIMIT 1
    `) as Array<Record<string, unknown>>, []);

    return send(res, 200, jsonSafe({
      application: app,
      owners,
      verifications,
      documents: docs,
      settlementAccount: accounts[0] ?? null,
      reviewDays: REVIEW_DAYS,
      partial: partial.length ? partial : undefined,
    }));
  }

  /* ---------------- start an application ---------------- */
  if (req.method === "POST" && path === "/v1/apply") {
    const [open] = (await deps.sql`
      SELECT id, public_id, status FROM merchant_applications
      WHERE user_id = ${userId}::uuid AND status NOT IN ('approved','rejected')
    `) as Array<Record<string, string>>;

    // Idempotent: clicking "become a merchant" twice returns the
    // application you already have rather than starting a second one.
    if (open) return send(res, 200, { id: open.public_id, status: open.status, existing: true });

    const id = randomUUID();
    const publicId = `app_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await deps.sql`
      INSERT INTO merchant_applications (id, public_id, user_id, status)
      VALUES (${id}::uuid, ${publicId}, ${userId}::uuid, 'draft'::application_status)
    `;
    deps.log("info", "merchant application started", { userId, publicId });
    return send(res, 201, { id: publicId, status: "draft" });
  }

  // Migration 019 adds requested_commission_bps + the contact columns to
  // merchant_applications. Until it has been run against a given database
  // those columns do not exist and any statement naming them fails with
  // SQLSTATE 42703 — the same trap that froze the admin settings toggles.
  // Probe once per request and degrade: pre-019 the business fields still
  // save, and the commission request (advisory — the admin-set rate is
  // final) simply is not stored yet.
  const hasApplicationFeeColumns = async (): Promise<boolean> => {
    try {
      const rows = await deps.sql`
        SELECT 1 AS ok FROM information_schema.columns
        WHERE table_name = 'merchant_applications' AND column_name = 'requested_commission_bps'
        LIMIT 1
      ` as Array<{ ok: number }>;
      return rows.length > 0;
    } catch { return false; }
  };

  // Same trap, migration 042: merchant_applications.ghana_card_number
  // does not exist until it runs. Probe before naming the column.
  const hasGhanaCardColumn = async (): Promise<boolean> => {
    try {
      const rows = await deps.sql`
        SELECT 1 AS ok FROM information_schema.columns
        WHERE table_name = 'merchant_applications' AND column_name = 'ghana_card_number'
        LIMIT 1
      ` as Array<{ ok: number }>;
      return rows.length > 0;
    } catch { return false; }
  };

  /* ---------------- save a step ---------------- */
  if (req.method === "PATCH" && path === "/v1/apply") {
    const body = await readJson(req);
    const app = await openApplication(deps, userId);
    if (!app) return send(res, 404, { error: { code: "no_application", message: "Start an application first." } });
    if (app.status !== "draft" && app.status !== "more_info_needed") {
      return send(res, 409, {
        error: { code: "locked", message: "This application is under review and cannot be edited." },
      });
    }

    // The withdrawal commission the applicant is ASKING for (migration
    // 019). Validated strictly — a garbage rate must be a 400 here, not
    // a NaN quietly persisted — but a request is all it is: an admin
    // override is final, and the platform default applies underneath.
    const commission = parseRequestedCommissionBps(body);
    if (!commission.ok) {
      return send(res, 400, {
        error: {
          code: "invalid_commission",
          message: "requested_commission_bps must be a whole number of basis points between 0 and 10000 (0%–100%).",
        },
      });
    }

    // The Ghana Card number from the card step (owner order,
    // 2026-12-13). Validated here, at the door, so a malformed
    // number is a 400 the applicant can fix — not a submission
    // blocker discovered three steps later. Explicit null clears
    // it; absent leaves whatever is stored.
    let ghanaCardNumber: string | null | undefined;
    if (body.ghana_card_number !== undefined) {
      if (body.ghana_card_number === null || body.ghana_card_number === "") {
        ghanaCardNumber = null;
      } else if (isValidGhanaCardNumber(body.ghana_card_number)) {
        ghanaCardNumber = normalizeGhanaCardNumber(body.ghana_card_number);
      } else {
        return send(res, 400, {
          error: { code: "invalid_ghana_card_number", message: GHANA_CARD_NUMBER_MESSAGE },
        });
      }
      if (!(await hasGhanaCardColumn())) {
        // Nowhere to store it yet. Refuse loudly rather than
        // accepting a number that then silently is not on file.
        return send(res, 409, {
          error: {
            code: "migration_required",
            message: "Ghana Card numbers cannot be saved yet. Try again shortly.",
          },
        });
      }
    }

    // Whitelisted columns only. Never build SQL from client keys.
    if (await hasApplicationFeeColumns()) {
      await deps.sql`
        UPDATE merchant_applications SET
          legal_name = COALESCE(${str(body.legal_name)}, legal_name),
          trading_name = COALESCE(${str(body.trading_name)}, trading_name),
          business_type = COALESCE(${str(body.business_type)}, business_type),
          registration_number = COALESCE(${str(body.registration_number)}, registration_number),
          tin = COALESCE(${str(body.tin)}, tin),
          sector = COALESCE(${str(body.sector)}, sector),
          website = COALESCE(${str(body.website)}, website),
          description = COALESCE(${str(body.description)}, description),
          address_line = COALESCE(${str(body.address_line)}, address_line),
          city = COALESCE(${str(body.city)}, city),
          region = COALESCE(${str(body.region)}, region),
          digital_address = COALESCE(${str(body.digital_address)}, digital_address),
          expected_monthly_volume_minor = COALESCE(${num(body.expected_monthly_volume_minor)}::bigint, expected_monthly_volume_minor),
          expected_avg_transaction_minor = COALESCE(${num(body.expected_avg_transaction_minor)}::bigint, expected_avg_transaction_minor),
          contact_name = COALESCE(${str(body.contact_name)}, contact_name),
          contact_phone = COALESCE(${str(body.contact_phone)}, contact_phone),
          contact_email = COALESCE(${str(body.contact_email)}, contact_email),
          requested_commission_bps = COALESCE(${commission.value}::int, requested_commission_bps)
        WHERE id = ${app.id}::uuid
      `;
    } else {
      // Pre-migration-019: save everything that has a column today.
      await deps.sql`
        UPDATE merchant_applications SET
          legal_name = COALESCE(${str(body.legal_name)}, legal_name),
          trading_name = COALESCE(${str(body.trading_name)}, trading_name),
          business_type = COALESCE(${str(body.business_type)}, business_type),
          registration_number = COALESCE(${str(body.registration_number)}, registration_number),
          tin = COALESCE(${str(body.tin)}, tin),
          sector = COALESCE(${str(body.sector)}, sector),
          website = COALESCE(${str(body.website)}, website),
          description = COALESCE(${str(body.description)}, description),
          address_line = COALESCE(${str(body.address_line)}, address_line),
          city = COALESCE(${str(body.city)}, city),
          region = COALESCE(${str(body.region)}, region),
          digital_address = COALESCE(${str(body.digital_address)}, digital_address),
          expected_monthly_volume_minor = COALESCE(${num(body.expected_monthly_volume_minor)}::bigint, expected_monthly_volume_minor),
          expected_avg_transaction_minor = COALESCE(${num(body.expected_avg_transaction_minor)}::bigint, expected_avg_transaction_minor)
        WHERE id = ${app.id}::uuid
      `;
    }

    if (ghanaCardNumber !== undefined) {
      await deps.sql`
        UPDATE merchant_applications
        SET ghana_card_number = ${ghanaCardNumber}
        WHERE id = ${app.id}::uuid
      `;
    }
    return send(res, 200, { ok: true });
  }

  /* ---------------- beneficial owners ---------------- */
  if (req.method === "POST" && path === "/v1/apply/owners") {
    const body = await readJson(req);
    const app = await openApplication(deps, userId);
    if (!app) return send(res, 404, { error: { code: "no_application", message: "Start an application first." } });

    const name = str(body.full_name);
    if (!name) return send(res, 400, { error: { code: "name_required", message: "Full name is required." } });

    // A PEP is not barred, but must be declared with detail so the
    // reviewer can apply enhanced due diligence. The database has the
    // same constraint, so an omission cannot slip through.
    if (body.is_pep && !str(body.pep_detail)) {
      return send(res, 400, {
        error: {
          code: "pep_detail_required",
          message: "Describe the position held. Politically exposed persons are allowed, but need extra checks.",
        },
      });
    }

    // A card number, when given, must be in printed format — the
    // same check the Ghana Card step and submission apply.
    const ownerCardNumber = str(body.ghana_card_number);
    if (ownerCardNumber !== null && !isValidGhanaCardNumber(ownerCardNumber)) {
      return send(res, 400, {
        error: { code: "invalid_ghana_card_number", message: GHANA_CARD_NUMBER_MESSAGE },
      });
    }

    const id = randomUUID();
    await deps.sql`
      INSERT INTO business_owners (id, application_id, full_name, role, ownership_percent,
                                   date_of_birth, nationality, ghana_card_number, phone, email,
                                   is_pep, pep_detail)
      VALUES (${id}::uuid, ${app.id}::uuid, ${name}, ${str(body.role) ?? "director"},
              ${num(body.ownership_percent)}, ${str(body.date_of_birth)}::date,
              ${str(body.nationality) ?? "Ghanaian"},
              ${ownerCardNumber ? normalizeGhanaCardNumber(ownerCardNumber) : null},
              ${str(body.phone)}, ${str(body.email)},
              ${Boolean(body.is_pep)}, ${str(body.pep_detail)})
    `;
    return send(res, 201, { id });
  }

  /* ---------------- document upload ---------------- */
  if (req.method === "POST" && path === "/v1/apply/documents") {
    const app = await openApplication(deps, userId);
    if (!app) return send(res, 404, { error: { code: "no_application", message: "Start an application first." } });
    if (!deps.documents) {
      return send(res, 503, {
        error: {
          code: "storage_unavailable",
          // Refusing is correct. Storing ID photographs unencrypted is not
          // a degraded mode worth offering.
          message: "Document storage is not configured. Set CREDENTIAL_VAULT_KEY.",
        },
      });
    }

    const body = await readJson(req);
    const docType = String(body.doc_type ?? "") as DocumentType;
    if (!(docType in DOCUMENT_TYPES)) {
      return send(res, 400, {
        error: { code: "unknown_document", message: `Not a document we accept: ${docType}` },
      });
    }

    let bytes: Buffer;
    let contentType: string;
    try {
      ({ bytes, contentType } = parseDataUrl(String(body.data ?? "")));
    } catch (err) {
      return send(res, 400, { error: { code: "invalid_file", message: String((err as Error).message) } });
    }

    let stored;
    try {
      stored = await deps.documents.put(bytes, contentType);
    } catch (err) {
      return send(res, 400, { error: { code: "rejected_file", message: String((err as Error).message) } });
    }

    // Replace rather than accumulate: re-uploading a Ghana Card front
    // should not leave the old one lying around for a reviewer to
    // compare against by accident. The new row lands first, then
    // the replaced rows AND their bytes go — deleting only the row
    // would leave orphaned ciphertext behind forever.
    const replaced = (await deps.sql`
      SELECT id, storage_key, storage_backend FROM kyb_documents
      WHERE application_id = ${app.id}::uuid AND doc_type::text = ${docType}
        AND reviewed_at IS NULL
    `) as Array<{ id: string; storage_key: string; storage_backend: string | null }>;

    const id = randomUUID();
    try {
      await deps.sql`
        INSERT INTO kyb_documents
          (id, application_id, doc_type, storage_key, storage_backend, encryption_key_id,
           sha256, size_bytes, content_type, original_filename, captured_live)
        VALUES (${id}::uuid, ${app.id}::uuid, ${docType}, ${stored.storageKey}, ${stored.backend},
                ${stored.keyId}, ${stored.sha256}, ${stored.sizeBytes}::bigint, ${contentType},
                ${str(body.filename)}, ${Boolean(body.captured_live)})
      `;
    } catch (err) {
      await deps.documents.remove(stored.storageKey, stored.backend).catch(() => {});
      throw err;
    }

    for (const old of replaced) {
      await deps.sql`DELETE FROM kyb_documents WHERE id = ${old.id}::uuid`;
      await deps.documents.remove(old.storage_key, old.storage_backend).catch((err) => {
        deps.log("error", "could not remove replaced document bytes", {
          applicationId: app.id, docType, error: String(err),
        });
      });
    }

    deps.log("info", "document uploaded", { applicationId: app.id, docType, bytes: stored.sizeBytes });
    return send(res, 201, { id, doc_type: docType, size: stored.sizeBytes });
  }

  /* ---------------- identity verification ---------------- */
  if (req.method === "POST" && path === "/v1/apply/verify-identity") {
    const body = await readJson(req);
    const app = await openApplication(deps, userId);
    if (!app) return send(res, 404, { error: { code: "no_application", message: "Start an application first." } });

    const idNumber = str(body.id_number);
    const idType = str(body.id_type) ?? "GHANA_CARD";
    const firstName = str(body.first_name) ?? "";
    const lastName = str(body.last_name) ?? "";
    const images = Array.isArray(body.images) ? (body.images as string[]) : [];

    if (!idNumber) {
      return send(res, 400, { error: { code: "id_required", message: "Enter the Ghana Card number exactly as printed." } });
    }
    if (idType === "GHANA_CARD" && !isValidGhanaCardNumber(idNumber)) {
      return send(res, 400, {
        error: { code: "invalid_ghana_card_number", message: GHANA_CARD_NUMBER_MESSAGE },
      });
    }
    if (images.length < 2) {
      return send(res, 400, {
        error: {
          code: "insufficient_frames",
          // Several frames across different head positions is what makes
          // a photo-of-a-photo detectable. One still would not.
          message: "Capture did not complete. Hold still, keep your face in frame, and try again.",
        },
      });
    }

    // The card must already be on file, because a reviewer comparing a
    // face to nothing is not a comparison.
    const [card] = (await deps.sql`
      SELECT id FROM kyb_documents
      WHERE application_id = ${app.id}::uuid AND doc_type::text = 'ghana_card_front'
        AND deleted_at IS NULL
    `) as Array<{ id: string }>;
    if (!card) {
      return send(res, 400, {
        error: { code: "card_required", message: "Upload the front of your Ghana Card first." },
      });
    }

    const verificationId = randomUUID();

    // Written BEFORE anything can fail, so an attempt is always recorded.
    // A verification that vanished because a network call failed is
    // indistinguishable from one that never happened, and only one of
    // those is fair to the applicant.
    await deps.sql`
      INSERT INTO identity_verifications
        (id, application_id, provider, job_type, id_type, id_number_last4, status)
      VALUES (${verificationId}::uuid, ${app.id}::uuid,
              ${deps.identityVendor?.name ?? "manual"}, 'biometric_kyc',
              ${idType}, ${idNumber.slice(-4)}, 'pending'::verification_status)
    `;

    /* ---- automated, if a vendor is configured ---- */
    if (deps.identityVendor) {
      try {
        const result = await deps.identityVendor.submitBiometricKyc({
          jobId: verificationId, idType, idNumber, firstName, lastName, images,
        });
        await deps.sql`
          UPDATE identity_verifications SET
            provider_job_id = ${result.providerJobId},
            status = ${result.status}::verification_status,
            liveness_passed = ${result.livenessPassed ?? null},
            face_match_passed = ${result.faceMatchPassed ?? null},
            id_authority_checked = ${result.idAuthorityChecked ?? null},
            result_code = ${result.resultCode ?? null},
            result_text = ${result.resultText ?? null},
            completed_at = now()
          WHERE id = ${verificationId}::uuid
        `;
        const message =
          result.status === "passed"
            ? "Identity confirmed."
            : result.livenessPassed === false
              ? "We could not confirm a live person. Find better lighting, remove glasses, and try again."
              : result.faceMatchPassed === false
                ? "The selfie did not match the photo on that ID. Check the number, or a reviewer can look at it."
                : "Sent for manual review.";
        return send(res, 200, { status: result.status, message });
      } catch (err) {
        deps.log("error", "identity vendor failed, falling back to manual", { error: String(err) });
        // Fall through to manual rather than failing the applicant for
        // an outage that is not theirs.
      }
    }

    /* ---- manual review ---- */
    if (!deps.documents) {
      return send(res, 503, {
        error: { code: "storage_unavailable", message: "Document storage is not configured." },
      });
    }

    // Store the first frame as the selfie of record. The others were only
    // ever there to make liveness assessable, and keeping four photographs
    // of someone's face where one will do is not defensible.
    try {
      const { bytes, contentType } = parseDataUrl(images[0]);
      const stored = await deps.documents.put(bytes, contentType);

      const replaced = (await deps.sql`
        SELECT id, storage_key, storage_backend FROM kyb_documents
        WHERE application_id = ${app.id}::uuid AND doc_type::text = 'selfie'
          AND reviewed_at IS NULL
      `) as Array<{ id: string; storage_key: string; storage_backend: string | null }>;
      await deps.sql`
        INSERT INTO kyb_documents
          (application_id, doc_type, storage_key, storage_backend, encryption_key_id,
           sha256, size_bytes, content_type, captured_live)
        VALUES (${app.id}::uuid, 'selfie', ${stored.storageKey}, ${stored.backend}, ${stored.keyId},
                ${stored.sha256}, ${stored.sizeBytes}::bigint, ${contentType}, true)
      `;
      for (const old of replaced) {
        await deps.sql`DELETE FROM kyb_documents WHERE id = ${old.id}::uuid`;
        await deps.documents.remove(old.storage_key, old.storage_backend).catch(() => {});
      }
    } catch (err) {
      return send(res, 400, { error: { code: "capture_failed", message: String((err as Error).message) } });
    }

    await deps.sql`
      UPDATE identity_verifications
      SET status = 'manual_review'::verification_status,
          result_text = 'Awaiting review by a person'
      WHERE id = ${verificationId}::uuid
    `;

    deps.log("info", "identity queued for manual review", { applicationId: app.id });
    return send(res, 202, {
      status: "manual_review",
      message: "Face scan captured. A reviewer will compare it with your Ghana Card.",
    });
  }

  /* ---------------- settlement account ---------------- */
  if (req.method === "POST" && path === "/v1/apply/settlement-account") {
    const body = await readJson(req);
    const app = await openApplication(deps, userId);
    if (!app) return send(res, 404, { error: { code: "no_application", message: "Start an application first." } });

    const kind = body.network ? "mobile_money" : "bank";
    await deps.sql`
      INSERT INTO settlement_accounts (application_id, kind, account_number, account_name, bank_code, network)
      VALUES (${app.id}::uuid, ${kind}, ${str(body.account_number)}, ${str(body.account_name)},
              ${str(body.bank_code)}, ${str(body.network)})
    `;
    // Name enquiry happens at review time against the bank or MNO.
    // Trusting the typed name would mean a typo sends someone else's
    // money to a stranger, which is not recoverable.
    return send(res, 201, { ok: true, verified: false, note: "We will confirm this name with the bank before any payout." });
  }

  /* ---------------- what is still missing ---------------- */
  if (req.method === "GET" && path === "/v1/apply/missing") {
    const app = await openApplication(deps, userId);
    if (!app) return send(res, 404, { error: { code: "no_application", message: "Start an application first." } });
    return send(res, 200, { missing: await missingRequirements(deps, app.id) });
  }

  /* ---------------- terms ---------------- */
  if (req.method === "POST" && path === "/v1/apply/accept-terms") {
    const body = await readJson(req);
    const app = await openApplication(deps, userId);
    if (!app) return send(res, 404, { error: { code: "no_application", message: "Start an application first." } });

    const documents = Array.isArray(body.documents) ? (body.documents as string[]) : [];
    if (!documents.length) {
      return send(res, 400, { error: { code: "nothing_accepted", message: "Nothing was accepted." } });
    }

    for (const doc of documents) {
      // Version is recorded per document. Re-accepting the same
      // version is a no-op; accepting a NEW version writes a new row,
      // so the history shows exactly what was agreed and when.
      await deps.sql`
        INSERT INTO terms_acceptances (user_id, application_id, document, version, ip, user_agent)
        VALUES (${userId}::uuid, ${app.id}::uuid, ${doc}, ${TERMS_VERSION},
                ${clientIp(req)}::inet, ${req.headers["user-agent"] ?? null})
        ON CONFLICT (user_id, document, version) DO NOTHING
      `;
    }

    deps.log("info", "terms accepted", { userId, documents, version: TERMS_VERSION });
    return send(res, 200, { accepted: documents, version: TERMS_VERSION });
  }

  /* ---------------- submit ---------------- */
  if (req.method === "POST" && path === "/v1/apply/submit") {
    const app = await openApplication(deps, userId);
    if (!app) return send(res, 404, { error: { code: "no_application", message: "Start an application first." } });

    // The commission request may ride along with the submission itself
    // (it is the form's last field). Same validation as the PATCH.
    const body = await readJson(req);
    const commission = parseRequestedCommissionBps(body);
    if (!commission.ok) {
      return send(res, 400, {
        error: {
          code: "invalid_commission",
          message: "requested_commission_bps must be a whole number of basis points between 0 and 10000 (0%–100%).",
        },
      });
    }
    if (commission.value !== null && await hasApplicationFeeColumns()) {
      // Pre-migration-019 the request has nowhere to live yet; submission
      // proceeds regardless — the request is advisory, the admin-set
      // rate is final, and a missing column must not block an applicant.
      await deps.sql`
        UPDATE merchant_applications
        SET requested_commission_bps = ${commission.value}::int
        WHERE id = ${app.id}::uuid
      `;
    }

    // Submission asks for the business basics, the agreement and
    // the Ghana Card — front, back and a valid-format number
    // (owner order, 2026-12-13, superseding 2026-10-07: registration
    // is strict, and nobody goes live until the owner approves the
    // card). Owners/PEP detail, liveness and the settlement account
    // still do not gate submission. The full checklist lives on in
    // missingRequirements() for /v1/apply/missing, with the same
    // card requirements marked blocking.
    const missing = await submissionBlockers(deps, app.id);
    if (missing.length) {
      return send(res, 400, {
        error: {
          code: "incomplete",
          message:
            missing.length === 1
              ? `One thing is still needed: ${missing[0].label.toLowerCase()}.`
              : `${missing.length} things are still needed.`,
          missing,
        },
      });
    }

    const due = new Date(Date.now() + REVIEW_DAYS * 24 * 60 * 60 * 1000);
    await deps.sql`
      UPDATE merchant_applications
      SET status = 'submitted'::application_status,
          submitted_at = now(),
          review_due_at = ${due.toISOString()}::timestamptz
      WHERE id = ${app.id}::uuid
    `;

    deps.log("info", "merchant application submitted", { userId, applicationId: app.id });
    return send(res, 200, {
      status: "submitted",
      reviewDueAt: due.toISOString(),
      message: `Submitted. We aim to decide within ${REVIEW_DAYS} days. Your dashboard and API keys open once approved.`,
    });
  }

  return send(res, 404, { error: { code: "not_found", message: `No such endpoint: ${path}` } });
}

/* ------------------------------------------------------------------ */

/**
 * The full onboarding checklist — what a COMPLETE application looks
 * like, surfaced by /v1/apply/missing so the UI can point at the exact
 * step instead of saying "incomplete" and leaving the applicant to
 * hunt.
 *
 * History: on 2026-10-07 submission was loosened to the business
 * basics plus the agreement, with the rest of this list advisory.
 * SUPERSEDED 2026-12-13 (owner order): registration is strict —
 * the Ghana Card front, back and a valid-format card number are
 * submission blockers again, and nobody goes live until the owner
 * approves the card. The card requirements below are the SAME
 * objects submissionBlockers() returns (one helper builds them),
 * marked blocking: true. The remaining checklist items stay
 * advisory (blocking: false) exactly as they were.
 */
export interface MissingRequirement {
  /** Which step of the form fixes this. Lets the UI send the user there. */
  step: number;
  field: string;
  label: string;
  /** True when this item actually gates submission. */
  blocking: boolean;
}

/**
 * The Ghana Card requirements, shared by missingRequirements() and
 * submissionBlockers() so the two can never disagree about what
 * the card step owes.
 *
 * A document counts when it is on file, not purged, and not
 * rejected by a reviewer. The number counts when a valid-format
 * one is on the application (the card step, migration 042) or on
 * any business owner — either route the applicant took.
 *
 * doc_type is read as ::text and filtered here, never compared
 * against a new literal in SQL, so this still runs on a pre-042
 * database where the column is the old enum (and simply reports
 * the card missing — fail-closed).
 */
export async function ghanaCardRequirements(
  deps: ApplyDeps,
  applicationId: string,
): Promise<MissingRequirement[]> {
  const docs = (await deps.sql`
    SELECT doc_type::text AS doc_type, approved, deleted_at
    FROM kyb_documents WHERE application_id = ${applicationId}::uuid
  `) as Array<{ doc_type: string; approved: boolean | null; deleted_at: unknown }>;
  const onFile = (docType: string) =>
    docs.some((d) => d.doc_type === docType && !d.deleted_at && d.approved !== false);

  const missing: MissingRequirement[] = [];
  if (!onFile("ghana_card_front")) {
    missing.push({
      step: GHANA_CARD_STEP, field: "ghana_card_front",
      label: "Ghana Card front", blocking: true,
    });
  }
  if (!onFile("ghana_card_back")) {
    missing.push({
      step: GHANA_CARD_STEP, field: "ghana_card_back",
      label: "Ghana Card back", blocking: true,
    });
  }

  const ownerNumbers = (await deps.sql`
    SELECT ghana_card_number FROM business_owners
    WHERE application_id = ${applicationId}::uuid
  `) as Array<{ ghana_card_number: string | null }>;
  const candidates: Array<string | null> = ownerNumbers.map((r) => r.ghana_card_number);

  // merchant_applications.ghana_card_number arrives with migration
  // 042; probe before naming it, like the fee columns above.
  try {
    const probe = (await deps.sql`
      SELECT 1 AS ok FROM information_schema.columns
      WHERE table_name = 'merchant_applications' AND column_name = 'ghana_card_number'
      LIMIT 1
    `) as Array<{ ok: number }>;
    if (probe.length > 0) {
      const [app] = (await deps.sql`
        SELECT ghana_card_number FROM merchant_applications
        WHERE id = ${applicationId}::uuid
      `) as Array<{ ghana_card_number: string | null }>;
      candidates.push(app?.ghana_card_number ?? null);
    }
  } catch { /* pre-042: the owner rows above are the only source */ }

  if (!candidates.some((n) => isValidGhanaCardNumber(n))) {
    missing.push({
      step: GHANA_CARD_STEP, field: "ghana_card_number",
      label: "Ghana Card number", blocking: true,
    });
  }

  return missing;
}

export async function missingRequirements(
  deps: ApplyDeps,
  applicationId: string,
): Promise<MissingRequirement[]> {
  const [app] = (await deps.sql`
    SELECT legal_name, business_type, tin, sector, address_line, city, expected_monthly_volume_minor
    FROM merchant_applications WHERE id = ${applicationId}::uuid
  `) as Array<Record<string, unknown>>;

  const missing: MissingRequirement[] = [];
  const need = (step: number, field: string, label: string, blocking = false) =>
    missing.push({ step, field, label, blocking });

  if (!app.legal_name) need(0, "legal_name", "Registered business name", true);
  if (!app.business_type) need(0, "business_type", "Business type");
  if (!app.tin) need(0, "tin", "TIN");
  if (!app.sector) need(0, "sector", "Sector");
  if (!app.address_line) need(0, "address_line", "Street address");
  if (!app.city) need(0, "city", "City");
  if (!app.expected_monthly_volume_minor) need(0, "expected_monthly_volume_minor", "Expected monthly volume");

  const [owners] = (await deps.sql`
    SELECT count(*)::int AS n FROM business_owners WHERE application_id = ${applicationId}::uuid
  `) as Array<{ n: number }>;
  if (owners.n === 0) need(1, "owners", "At least one director or beneficial owner");

  // The Ghana Card step (step 2): same requirements, same objects
  // as the submission gate.
  missing.push(...await ghanaCardRequirements(deps, applicationId));

  const [verified] = (await deps.sql`
    SELECT count(*)::int AS n FROM identity_verifications
    WHERE application_id = ${applicationId}::uuid AND status IN ('passed','manual_review')
  `) as Array<{ n: number }>;
  if (verified.n === 0) need(2, "identity", "Identity verification (face scan)");

  const [acct] = (await deps.sql`
    SELECT count(*)::int AS n FROM settlement_accounts WHERE application_id = ${applicationId}::uuid
  `) as Array<{ n: number }>;
  if (acct.n === 0) need(3, "settlement_account", "Settlement account");

  const [terms] = (await deps.sql`
    SELECT count(*)::int AS n FROM terms_acceptances
    WHERE application_id = ${applicationId}::uuid AND version = ${TERMS_VERSION}
  `) as Array<{ n: number }>;
  // Three documents: merchant terms, privacy notice, acceptable use.
  if (terms.n < 3) {
    need(4, "terms", "Accept the terms, privacy notice and acceptable use policy", true);
  }

  return missing;
}

/**
 * What actually gates SUBMISSION.
 *
 * History: owner decision, 2026-10-07 — two things only, the legal
 * name and the accepted agreement; documents deliberately did not
 * gate submission because the team followed up in person.
 *
 * SUPERSEDED by owner order, 2026-12-13: registration is strict.
 * People upload their Ghana Card — front, back, and the number in
 * printed format — and nobody goes live until the owner approves
 * the card. So the gate is now:
 *   - the business has a legal name;
 *   - the Ghana Card front and back are uploaded and a
 *     valid-format card number is on file
 *     (ghanaCardRequirements, shared with missingRequirements);
 *   - the agreement has been accepted (merchant terms, privacy
 *     notice, acceptable use — all three at the current version).
 *
 * Owners/PEP detail, liveness and the settlement account still do
 * not gate submission; they remain on the advisory checklist.
 * Approval re-checks the card (admin-repo approveApplication), so
 * an application submitted before this order cannot slip live
 * without one either. Existing merchants are unaffected.
 */
export async function submissionBlockers(
  deps: ApplyDeps,
  applicationId: string,
): Promise<MissingRequirement[]> {
  const [app] = (await deps.sql`
    SELECT legal_name FROM merchant_applications WHERE id = ${applicationId}::uuid
  `) as Array<{ legal_name: string | null }>;

  const missing: MissingRequirement[] = [];
  if (!app?.legal_name) {
    missing.push({
      step: 0, field: "legal_name",
      label: "Registered business name", blocking: true,
    });
  }

  missing.push(...await ghanaCardRequirements(deps, applicationId));

  const [terms] = (await deps.sql`
    SELECT count(*)::int AS n FROM terms_acceptances
    WHERE application_id = ${applicationId}::uuid AND version = ${TERMS_VERSION}
  `) as Array<{ n: number }>;
  // Three documents: merchant terms, privacy notice, acceptable use.
  if (terms.n < 3) {
    missing.push({
      step: 4, field: "terms",
      label: "Accept the terms, privacy notice and acceptable use policy",
      blocking: true,
    });
  }

  return missing;
}

/**
 * The applicant's requested withdrawal commission, parsed strictly.
 *
 * Absent (or explicitly null) means "no request" and parses to a null
 * value with ok:true — silence is not an error. Anything present must
 * be a whole number of basis points in [0, 10000]; floats, strings
 * that are not numbers, and out-of-range values are a 400 at the
 * call site, never a coerced guess.
 */
function parseRequestedCommissionBps(
  body: Record<string, unknown>,
): { ok: true; value: number | null } | { ok: false } {
  const raw = body.requested_commission_bps;
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < 0 || value > 10_000) return { ok: false };
  return { ok: true, value };
}

async function openApplication(deps: ApplyDeps, userId: string): Promise<{ id: string; status: string } | null> {
  const [app] = (await deps.sql`
    SELECT id, status FROM merchant_applications
    WHERE user_id = ${userId}::uuid AND status NOT IN ('approved','rejected')
    ORDER BY created_at DESC LIMIT 1
  `) as Array<{ id: string; status: string }>;
  return app ?? null;
}

function clientIp(req: IncomingMessage): string | null {
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && cf.trim()) return cf.trim();
  const real = req.headers["x-real-ip"];
  if (typeof real === "string" && real.trim()) return real.trim();
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd) return fwd.split(",")[0].trim();
  return req.socket.remoteAddress ?? null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number(v));

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    // Selfie frames arrive here, so the ceiling is higher than for
    // ordinary JSON but still bounded.
    if (size > 8 * 1024 * 1024) throw new Error("body too large");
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

function jsonSafe(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}
