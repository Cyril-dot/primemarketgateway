"use client";

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { motion, AnimatePresence, useReducedMotion } from "motion/react";
import { api, ApiError } from "@/lib/api";
import { usePlatformRates, fmtBps } from "@/lib/rates";
import { AuthShell } from "@/components/ui/AuthShell";
import { Mark, MarkGlyph } from "@/components/ui/Mark";
import { Field } from "@/components/ui/Field";
import { Button } from "@/components/ui/Button";
import { CediLoader } from "@/components/ui/CediLoader";
import { ArrowRight, CheckCircle, ShieldCheck, WarningCircle, IdentificationCard, UploadSimple, Storefront, EnvelopeSimple, Lock, DeviceMobile, CreditCard, Bank } from "@phosphor-icons/react";

/**
 * ONE signup: account + merchant application, together.
 *
 * The steps advance LOCALLY — no backend call until the final
 * submit. Steps 1 (account), 2 (business) and 3 (Ghana Card)
 * only validate what you typed and move on, so the whole flow
 * is walkable even while the backend isn't live. Step 4 submits
 * everything in order: POST /auth/register (exactly as the old
 * register page did, test keys issued — skipped when already
 * signed in), then the apply draft lifecycle (GET /apply,
 * POST /apply if none, PATCH /apply), the owner record carrying
 * the Ghana Card number (POST /apply/owners), the card photos
 * (POST /apply/documents, front then back), then
 * POST /apply/accept-terms and POST /apply/submit.
 *
 * STRICT (owner order, 2026-12-13): no Ghana Card number +
 * front + back, no submission — and no live account until the
 * owner approves the card. After submit the user lands on
 * /pending and stays there until approved.
 *
 * Returning users: the page probes /me on load. Already live
 * goes to /dashboard; submitted / under review goes to
 * /pending. A draft, a more-info request or a rejection resumes
 * at step 2, prefilled — including the card number and any
 * card photos already uploaded. Signed out — or the backend
 * down — it starts at step 1, and a failed submit says so
 * plainly instead of faking success. Answers are kept in
 * sessionStorage, so a reload never wipes what you typed.
 * Card photos are NOT kept in storage: they live in memory
 * until uploaded, so a reload before submit means re-adding
 * them (the step says so plainly when they are missing).
 */

const AGREEMENT_DOCS = ["merchant_terms", "privacy_notice", "acceptable_use"];

const WAITING = ["submitted", "under_review", "approved"];

interface AccountData {
  business: string;
  email: string;
  password: string;
}

interface BizData {
  contactName: string;
  phone: string;
  tradingName: string;
  sector: string;
  volume: string;
  description: string;
}

interface Keys {
  secret: string;
  publishable: string;
}

/**
 * One side of the Ghana Card. `dataUrl` is a photo chosen on
 * this device, downscaled and waiting to upload; `uploadedId`
 * is a photo the server already holds (from GET /apply, or an
 * upload that just succeeded). Either one satisfies the step.
 * Replacing an uploaded photo sets a fresh dataUrl and clears
 * uploadedId — the server replaces its copy on the next submit.
 */
interface CardSide {
  dataUrl: string | null;
  filename: string | null;
  uploadedId: string | null;
  uploadedAt: string | null;
}

const EMPTY_SIDE: CardSide = { dataUrl: null, filename: null, uploadedId: null, uploadedAt: null };
const sideReady = (side: CardSide) => Boolean(side.dataUrl || side.uploadedId);

/** Ghana Card number: GHA-XXXXXXXXX-X (9 digits, dash, 1 digit). */
const CARD_RE = /^GHA-\d{9}-\d$/;

/** Format as they type: digits in, GHA-XXXXXXXXX-X out. */
function formatCardNumber(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 10);
  if (!digits) return "";
  const main = digits.slice(0, 9);
  const last = digits.slice(9);
  return `GHA-${main}${last ? `-${last}` : ""}`;
}

/**
 * Downscale a phone photo before upload: longest side 1600px,
 * JPEG, quality stepped down until it lands near 1.5MB — well
 * under the server's 8MB cap, still sharp enough to read a card.
 */
async function processCardPhoto(file: File): Promise<{ dataUrl: string; filename: string }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("That photo could not be read. Try another one."));
      el.src = url;
    });
    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("That photo could not be read. Try another one.");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    let dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    for (const q of [0.75, 0.65, 0.55]) {
      if (dataUrl.length * 0.75 <= 1_500_000) break;
      dataUrl = canvas.toDataURL("image/jpeg", q);
    }
    const base = file.name.replace(/\.[^.]+$/, "") || "ghana-card";
    return { dataUrl, filename: `${base}.jpg` };
  } finally {
    URL.revokeObjectURL(url);
  }
}

interface Fatal {
  body: string;
  raw?: string;
  retry: () => void;
}

const EMPTY_BIZ: BizData = {
  contactName: "",
  phone: "",
  tradingName: "",
  sector: "",
  volume: "",
  description: "",
};

const str = (v: unknown) => (typeof v === "string" ? v : "");

/* Draft kept in this tab's sessionStorage: a reload, or a
   "backend isn't live yet" screen, never wipes what you typed.
   Cleared once the application is submitted. */
const DRAFT_KEY = "primemarketpay-signup-draft";

function loadDraft(): {
  account: AccountData;
  biz: BizData;
  cardNumber: string;
  step: number;
  terms: boolean;
  agreed: boolean;
} | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as {
      account?: AccountData;
      biz?: BizData;
      cardNumber?: string;
      step?: number;
      terms?: boolean;
      agreed?: boolean;
    };
    if (!d.account || !d.biz) return null;
    return {
      account: {
        business: str(d.account.business),
        email: str(d.account.email),
        password: str(d.account.password),
      },
      biz: { ...EMPTY_BIZ, ...d.biz },
      cardNumber: formatCardNumber(str(d.cardNumber)),
      step: d.step === 2 || d.step === 3 || d.step === 4 ? d.step : 1,
      terms: d.terms === true,
      agreed: d.agreed === true,
    };
  } catch {
    return null;
  }
}

export default function RegisterPage() {
  const rates = usePlatformRates();
  const still = useReducedMotion();
  const [view, setView] = useState<"probing" | "steps">("probing");
  const [step, setStep] = useState(1);
  const [account, setAccount] = useState<AccountData>({ business: "", email: "", password: "" });
  const [biz, setBiz] = useState<BizData>(EMPTY_BIZ);
  const [keys, setKeys] = useState<Keys | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [cardNumber, setCardNumber] = useState("");
  const [cardFront, setCardFront] = useState<CardSide>(EMPTY_SIDE);
  const [cardBack, setCardBack] = useState<CardSide>(EMPTY_SIDE);
  const [cardError, setCardError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fatal, setFatal] = useState<Fatal | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);

  /* -------- step-change guard (mobile ghost-tap fix) --------
     On a phone, the tap that advances a step can land twice: the
     step swaps and the page re-scrolls in the 0.3s the slide
     animation takes, and the next step's Back button ends up
     exactly where Continue was — so the same tap (or a quick
     second one) hits Back and sends the user back a step.
     Two guards: scroll to the top of the new step, and ignore
     button taps for 400ms while the swap settles. */
  const [cooling, setCooling] = useState(false);
  useEffect(() => {
    window.scrollTo(0, 0);
    setCooling(true);
    const t = setTimeout(() => setCooling(false), 400);
    return () => clearTimeout(t);
  }, [step]);

  /* Restore the saved draft AFTER hydration, on the client only.
     Reading sessionStorage during the first render makes the
     server render step 1 while the client renders the saved
     step — React hydration error #418, a crash on reload. */
  useEffect(() => {
    const d = loadDraft();
    if (d) {
      setAccount(d.account);
      setBiz(d.biz);
      setCardNumber(d.cardNumber);
      setStep(d.step);
      setTermsAccepted(d.terms);
      setAgreed(d.agreed);
    }
  }, []);

  /* Keep the draft across reloads and error screens. Skips the
     first run so the mount pass never overwrites the saved draft
     with the empty defaults before the restore above has applied. */
  const firstPersistRef = useRef(true);
  useEffect(() => {
    if (firstPersistRef.current) {
      firstPersistRef.current = false;
      return;
    }
    try {
      sessionStorage.setItem(
        DRAFT_KEY,
        JSON.stringify({ account, biz, cardNumber, step, terms: termsAccepted, agreed }),
      );
    } catch {
      // Private mode / storage off: the form still works in memory.
    }
  }, [account, biz, cardNumber, step, termsAccepted, agreed]);

  /* -------- returning-user probe -------- */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const me = await api<{
          merchant: { name: string; status?: string } | null;
          user?: { email: string } | null;
          application?: { status: string; review_due_at: string | null } | null;
        }>("/me");
        if (cancelled) return;
        // Already live: nothing to register.
        if (me.merchant?.status === "active") {
          window.location.href = "/dashboard";
          return;
        }
        // A merchant row that is not active yet waits on /pending.
        if (me.merchant) {
          window.location.href = "/pending";
          return;
        }
        const appStatus = me.application?.status;
        // Submitted and waiting: /pending is home until approved.
        if (appStatus && WAITING.includes(appStatus)) {
          window.location.href = "/pending";
          return;
        }
        // Signed in with a draft, a more-info request, a rejection
        // or nothing yet: skip the account step and resume at the
        // business step, prefilled from the application.
        setSignedIn(true);
        setAccount((a) => ({
          ...a,
          business: a.business,
          email: me.user?.email ?? a.email,
        }));
        try {
          const r = await api<{
            application: Record<string, unknown> | null;
            owners?: Array<Record<string, unknown>>;
            documents?: Array<Record<string, unknown>>;
            reviewDays?: number;
          }>("/apply");
          if (cancelled) return;
          if (r.application) {
            const app = r.application;
            setAccount((a) => ({
              ...a,
              business: str(app.legal_name) || a.business,
              email: str(app.contact_email) || a.email,
            }));
            setBiz({
              contactName: str(app.contact_name),
              phone: str(app.contact_phone),
              tradingName: str(app.trading_name),
              sector: str(app.sector),
              volume: app.expected_monthly_volume_minor
                ? String(Number(app.expected_monthly_volume_minor) / 100)
                : "",
              description: str(app.description),
            });
            // Card number + uploaded photos only count while this
            // application is still open (draft / more info). After
            // a rejection a fresh application starts, and the old
            // card must not pose as uploaded on the new one.
            const open = app.status === "draft" || app.status === "more_info_needed";
            if (open) {
              const owner = (r.owners ?? []).find((o) => str(o.ghana_card_number));
              const onFile = str(app.ghana_card_number) || (owner ? str(owner.ghana_card_number) : "");
              if (onFile) setCardNumber(formatCardNumber(onFile));
              for (const doc of r.documents ?? []) {
                const side: CardSide = {
                  dataUrl: null,
                  filename: str(doc.original_filename) || null,
                  uploadedId: str(doc.id) || null,
                  uploadedAt: str(doc.uploaded_at) || null,
                };
                if (doc.doc_type === "ghana_card_front") setCardFront(side);
                if (doc.doc_type === "ghana_card_back") setCardBack(side);
              }
            }
          }
        } catch {
          // Draft prefill is a nicety: if it fails, the business
          // step still loads the draft when it saves.
        }
        if (!cancelled) {
          setStep(2);
          setView("steps");
        }
      } catch {
        // Signed out, or the backend is down: start at step 1.
        // A down backend surfaces plainly on submit, not here.
        if (!cancelled) setView("steps");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /* -------- step 1: validate locally, advance --------
     The account is NOT created here: nothing talks to the
     backend until the final submit, so the flow stays walkable
     while the backend isn't live. */
  function submitStep1(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    /* Fields are controlled: the state already holds every
       keystroke, so validation reads it directly. */
    const data: AccountData = {
      business: account.business.trim(),
      email: account.email.trim(),
      password: account.password,
    };
    if (!data.business) {
      setError("Business name is required.");
      return;
    }
    if (!data.email.includes("@")) {
      setError("Enter a valid email address.");
      return;
    }
    if (data.password.length < 12) {
      setError("Password needs at least 12 characters.");
      return;
    }
    setError(null);
    setAccount(data);
    setStep(2);
  }

  /* -------- step 2: save the business details -------- */
  function applyPayload(data: BizData): Record<string, unknown> {
    return {
      legal_name: account.business,
      trading_name: data.tradingName || null,
      contact_name: data.contactName,
      contact_phone: data.phone,
      contact_email: account.email,
      // The card number also rides on the application itself;
      // the owner record carries it too (see submitApplication).
      ghana_card_number: cardNumber || null,
      sector: data.sector || null,
      description: data.description || null,
      // Cedis on screen, pesewas on the wire — converted once, here.
      expected_monthly_volume_minor: data.volume
        ? Math.round(Number(data.volume) * 100)
        : null,
      // Withdrawal commission is admin-set for every merchant,
      // so no rate is requested — or sent — from registration.
    };
  }

  /* -------- step 2: validate locally, advance --------
     Same as step 1: the draft is only saved on the final
     submit, so this step is walkable with no backend. */
  function submitStep2(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    /* Controlled fields: state already holds every keystroke. */
    const data: BizData = {
      contactName: biz.contactName.trim(),
      phone: biz.phone.trim(),
      tradingName: biz.tradingName.trim(),
      sector: biz.sector.trim(),
      volume: biz.volume.trim(),
      description: biz.description.trim(),
    };
    // Light validation, deliberately: a contact and a way to
    // reach them. Everything else is a conversation, not a gate.
    if (!data.contactName || !data.phone) {
      setError("Contact name and phone are needed — the rest can wait.");
      return;
    }
    setError(null);
    setBiz(data);
    setStep(3);
  }

  /* -------- step 3: Ghana Card, validate locally, advance --------
     Strict: number in GHA-XXXXXXXXX-X form and both photos are
     required before review. Photos chosen here upload on the
     final submit, once the application exists to attach them to. */
  function submitStep3(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!CARD_RE.test(cardNumber)) {
      setCardError("Enter the card number as GHA-123456789-0 — 9 digits, a dash, 1 digit.");
      return;
    }
    if (!sideReady(cardFront) || !sideReady(cardBack)) {
      setCardError("Add a photo of the front and the back of the card.");
      return;
    }
    setCardError(null);
    setError(null);
    setStep(4);
  }

  /* -------- step 4: submit everything, in order --------
     This is the only step that talks to the backend, and it
     runs the calls in order: create the account (POST
     /auth/register, exactly as the old register page did —
     skipped when already signed in, so a resumed draft never
     re-registers into a 409), then the apply draft lifecycle
     (GET /apply, POST /apply if none, PATCH /apply), then the
     owner record carrying the Ghana Card number, then the card
     photos (the application must exist before they can attach),
     then accept-terms and submit.

     A retry is safe at every point: the account step is skipped
     once keys are in hand, the owner is only posted if no owner
     already carries this card number, and a photo that already
     uploaded is not sent again. A failure on the card pieces
     sends the user back to step 3 with a plain error and the
     draft intact. */
  async function submitApplication() {
    if (!agreed) {
      setError("Please accept the agreement below to submit.");
      return;
    }
    if (!CARD_RE.test(cardNumber) || !sideReady(cardFront) || !sideReady(cardBack)) {
      setCardError("Your Ghana Card number and both photos are needed before you can submit.");
      setStep(3);
      return;
    }
    setBusy(true);
    setError(null);
    // Which part is running, so a failure lands on the right step.
    let phase: "account" | "application" | "card" | "submit" = "account";
    try {
      if (!keys && !signedIn) {
        try {
          const r = await api<{ test_keys: Keys }>("/auth/register", {
            method: "POST",
            body: JSON.stringify({
              business: account.business,
              email: account.email,
              password: account.password,
            }),
          });
          setKeys(r.test_keys);
          setSignedIn(true);
        } catch (err) {
          if (err instanceof ApiError && [400, 401, 409, 422].includes(err.status)) {
            setError(
              err.status === 409
                ? "An account with this email already exists. Sign in instead."
                : err.message,
            );
            setStep(1);
            return;
          }
          throw err;
        }
      }
      phase = "application";
      const draft = await api<{
        application: Record<string, unknown> | null;
        owners?: Array<Record<string, unknown>>;
      }>("/apply");
      let owners = draft.owners ?? [];
      if (!draft.application) {
        await api("/apply", { method: "POST" });
        owners = [];
      }
      await api("/apply", { method: "PATCH", body: JSON.stringify(applyPayload(biz)) });

      phase = "card";
      // The card number rides on the owner record. Post it only
      // if no owner already carries this exact number, so a
      // retry after a later failure never duplicates the owner.
      if (!owners.some((o) => str(o.ghana_card_number) === cardNumber)) {
        await api("/apply/owners", {
          method: "POST",
          body: JSON.stringify({
            full_name: biz.contactName,
            role: "director",
            ghana_card_number: cardNumber,
            phone: biz.phone,
            email: account.email,
          }),
        });
      }
      // Card photos, front then back. A side already on the
      // server (uploadedId, no fresh photo) is left alone; a
      // fresh photo replaces the server copy.
      const sides: Array<{
        docType: "ghana_card_front" | "ghana_card_back";
        side: CardSide;
        set: (s: CardSide) => void;
      }> = [
        { docType: "ghana_card_front", side: cardFront, set: setCardFront },
        { docType: "ghana_card_back", side: cardBack, set: setCardBack },
      ];
      for (const { docType, side, set } of sides) {
        if (!side.dataUrl) continue;
        const r = await api<{ id: string }>("/apply/documents", {
          method: "POST",
          body: JSON.stringify({
            doc_type: docType,
            data: side.dataUrl,
            filename: side.filename ?? `${docType}.jpg`,
          }),
        });
        set({
          dataUrl: null,
          filename: side.filename,
          uploadedId: r.id,
          uploadedAt: new Date().toISOString(),
        });
      }

      phase = "submit";
      await api("/apply/accept-terms", {
        method: "POST",
        body: JSON.stringify({ documents: AGREEMENT_DOCS }),
      });
      await api<{ message: string }>("/apply/submit", { method: "POST" });
      try {
        sessionStorage.removeItem(DRAFT_KEY);
      } catch {
        // Storage off: nothing to clear.
      }
      // Strict flow: /pending is home until the card is approved.
      window.location.href = "/pending";
      return;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        window.location.href = "/login";
        return;
      }
      if (err instanceof ApiError && err.code === "storage_unavailable") {
        // Surface the server's own words, plainly, on the card step.
        setCardError(err.message);
        setStep(3);
      } else if (err instanceof ApiError && [400, 409, 422].includes(err.status)) {
        const missing = (err.details?.missing ?? []) as Array<{ field?: string; label: string }>;
        const text = missing.length
          ? `${err.message} Still needed: ${missing.map((m) => m.label).join(", ")}.`
          : err.message;
        const cardMissing = missing.some((m) =>
          /ghana|card|document|owner/i.test(`${m.field ?? ""} ${m.label}`),
        );
        if (phase === "card" || cardMissing || err.code === "invalid_ghana_card_number") {
          setCardError(text);
          setStep(3);
        } else {
          setError(text);
        }
      } else {
        setFatal({
          body: "We couldn't submit your application because the PrimeMarket Pay backend isn't live yet. Your details are saved — try again once it is, or go back and change anything.",
          raw: err instanceof Error ? err.message : undefined,
          retry: () => {
            setFatal(null);
            void submitApplication();
          },
        });
      }
    } finally {
      setBusy(false);
    }
  }

  /* -------- render -------- */
  const aside =
    step === 2
      ? {
          quote:
            "We review every application personally. If we need anything beyond this form, we ask you directly.",
          name: "How this works",
          role: "Reviewed by a person, not a queue",
        }
      : step === 3
        ? {
            quote:
              "Your Ghana Card is how we know who is behind the business. No card, no live account — that protects you too.",
            name: "Why the card",
            role: "Checked by a person before you go live",
          }
        : step === 4
          ? {
              quote:
                "Submitting sends it for review. You wait on your status page until we approve your card — then you are live.",
              name: "What happens next",
              role: "Up to 7 days to decide",
            }
          : {
              quote:
                "One checkout for MoMo, card and bank. One balance, one dashboard, every cedi accounted for.",
              name: "PrimeMarket Pay",
              role: "Merchant payments, Ghana",
            };

  if (view === "probing") {
    return (
      <AuthShell
        title="Open an account"
        sub="One signup for everything — your account and your merchant application, together."
        aside={aside}
      >
        <div className="flex flex-col items-center text-center py-10" role="status">
          <CediLoader size={56} />
          <p className="text-[0.9rem] font-medium text-[#55645C] mt-4">Checking your application…</p>
        </div>
      </AuthShell>
    );
  }

  if (fatal) {
    return (
      <AuthShell
        title="PrimeMarket Pay backend isn't live yet"
        sub="Your details are still here — nothing was lost."
        aside={aside}
      >
        <motion.div
          initial={still ? false : { opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: "easeOut" }}
          className="grid gap-4"
        >
          <p className="text-[0.95rem] text-[#55645C] leading-relaxed">{fatal.body}</p>
          {fatal.raw && <p className="type-mono text-[0.72rem] text-[#8A978F] break-words">{fatal.raw}</p>}
          <div className="flex flex-wrap gap-3">
            <Button onClick={fatal.retry} variant="green">
              Try again
            </Button>
            <Button type="button" variant="outline" onClick={() => setFatal(null)}>
              Back to the form
            </Button>
            <Button href="/" variant="outline">
              Back to home
            </Button>
          </div>
        </motion.div>
      </AuthShell>
    );
  }

  return (
    <SplitShell
      title={
        step === 1
          ? "Open an account"
          : step === 2
            ? "Your business"
            : step === 3
              ? "Your Ghana Card"
              : "Check it over"
      }
      sub={
        step === 1
          ? "One signup for everything — your account and your merchant application, together. API keys are issued after approval."
          : step === 2
            ? "This is the merchant application. Short on purpose — we onboard in person and ask directly if we need more."
            : step === 3
              ? "Required. We check your card before your account goes live — no card, no live payments."
              : "One last look. Submitting sends it for review. You wait on your status page until your card is approved."
      }
      aside={aside}
      step={step}
      onGo={(n) => {
        if (n < step) {
          setError(null);
          setStep(n);
        }
      }}
    >
      <AnimatePresence mode="wait">
        <motion.div
          key={step}
          initial={still ? false : { opacity: 0.85, x: 16 }}
          animate={{ opacity: 1, x: 0 }}
          exit={still ? undefined : { opacity: 0, x: -16 }}
          transition={{ duration: 0.3, ease: [0.22, 0.8, 0.24, 1] }}
        >
          {step === 1 && (
            <form onSubmit={submitStep1} className="grid gap-5">
              <Field
                label="Business name"
                name="business"
                placeholder="e.g. Demo Store Ltd"
                autoComplete="organization"
                value={account.business}
                onChange={(v) => setAccount((a) => ({ ...a, business: v }))}
                required
                icon={<Storefront size={18} weight="regular" aria-hidden="true" />}
              />
              <Field
                label="Work email"
                name="email"
                placeholder="you@business.com"
                type="email"
                autoComplete="email"
                value={account.email}
                onChange={(v) => setAccount((a) => ({ ...a, email: v }))}
                required
                icon={<EnvelopeSimple size={18} weight="regular" aria-hidden="true" />}
              />
              <Field
                label="Password"
                name="password"
                type="password"
                autoComplete="new-password"
                hint="At least 12 characters."
                value={account.password}
                onChange={(v) => setAccount((a) => ({ ...a, password: v }))}
                required
                icon={<Lock size={18} weight="regular" aria-hidden="true" />}
              />
              <PasswordStrength value={account.password} />

              <div className="grid grid-cols-3 gap-2 text-center" aria-label="What you get">
                {[
                  { big: "API keys", small: "after approval" },
                  { big: `${fmtBps(rates.customerBps)} / ${fmtBps(rates.withdrawalBps)}`, small: "customer fee / payout" },
                  { big: "MoMo+Card", small: "and bank, one link" },
                ].map((b) => (
                  <div key={b.big} className="rounded-xl border border-[#DCE5DF] bg-[#F2F8F4] px-2 py-2.5">
                    <p className="type-label text-[0.8rem] text-[#052E22]">{b.big}</p>
                    <p className="text-[0.7rem] text-[#55645C] mt-0.5 leading-tight">{b.small}</p>
                  </div>
                ))}
              </div>

              <label className="flex gap-2.5 items-start text-[0.82rem] text-[#55645C] cursor-pointer">
                <input
                  type="checkbox"
                  required
                  checked={termsAccepted}
                  onChange={(e) => setTermsAccepted(e.target.checked)}
                  className="accent-[#0A7C42] w-4 h-4 mt-0.5 shrink-0"
                />
                <span>
                  I agree to the{" "}
                  <Link href="#" className="font-semibold text-[#0A7C42] hover:text-[#052E22] hover:underline">
                    terms
                  </Link>{" "}
                  and{" "}
                  <Link href="#" className="font-semibold text-[#0A7C42] hover:text-[#052E22] hover:underline">
                    privacy notice
                  </Link>
                  .
                </span>
              </label>

              {error && <ErrorNote text={error} />}
              <Button type="submit" variant="green" full size="lg" disabled={busy || cooling}>
                {busy && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />}
                {busy ? "Creating account…" : "Continue — your business"}
                {!busy && <ArrowRight size={16} weight="bold" aria-hidden="true" />}
              </Button>
            </form>
          )}

          {step === 2 && (
            <form onSubmit={submitStep2} className="grid gap-5" noValidate>
              {account.email && (
                <p className="text-[0.85rem] text-[#55645C]">
                  Signing up as <span className="text-[#0C1210]">{account.email}</span>
                </p>
              )}
              {/* The left panel carries the withdrawal-rate note on desktop;
                  on mobile it shows here, where the old field was. */}
              <p className="lg:hidden flex items-start gap-2 rounded-xl border border-[#BFE3D2] bg-[#EAF6F0] px-3.5 py-2.5 text-[0.85rem] text-[#052E22] leading-relaxed">
                <ShieldCheck size={16} weight="bold" className="mt-0.5 shrink-0 text-[#0A7C42]" aria-hidden="true" />
                Withdrawal commission is {fmtBps(rates.withdrawalBps)} for every merchant — nothing to request.
              </p>
              <div className="grid gap-5 sm:grid-cols-2">
                <Field
                  label="Contact person — full name"
                  name="contact_name"
                  autoComplete="name"
                  value={biz.contactName}
                  onChange={(v) => setBiz((b) => ({ ...b, contactName: v }))}
                  required
                />
                <Field
                  label="Phone / WhatsApp"
                  name="contact_phone"
                  type="tel"
                  autoComplete="tel"
                  placeholder="0244 123 456"
                  value={biz.phone}
                  onChange={(v) => setBiz((b) => ({ ...b, phone: v }))}
                  required
                />
              </div>
              <div className="grid gap-5 sm:grid-cols-2">
                <Field
                  label="Trading name, if different"
                  name="trading_name"
                  value={biz.tradingName}
                  onChange={(v) => setBiz((b) => ({ ...b, tradingName: v }))}
                />
                <Field
                  label="Where do you sell most?"
                  name="sector"
                  placeholder="Online store, market stall, school fees…"
                  value={biz.sector}
                  onChange={(v) => setBiz((b) => ({ ...b, sector: v }))}
                />
              </div>
              <Field
                label="Monthly volume, in cedis"
                name="volume"
                type="number"
                min="0"
                placeholder="5000"
                value={biz.volume}
                onChange={(v) => setBiz((b) => ({ ...b, volume: v }))}
                hint="Rough is fine — it helps us size your account."
              />
              <label className="grid gap-1.5">
                <span className="type-label text-[0.82rem] text-[#0C1210]">
                  How do you take payments today?
                </span>
                <textarea
                  name="description"
                  rows={3}
                  value={biz.description}
                  onChange={(e) => setBiz((b) => ({ ...b, description: e.target.value }))}
                  placeholder="MoMo on a personal number, cash, bank transfer…"
                  className="px-3.5 py-3 rounded-xl bg-[#FBFDFC] border border-[#DCE5DF] focus:border-[#0A7C42] focus:ring-4 focus:ring-[#0A7C42]/15 outline-none text-[0.93rem] placeholder:text-[#55645C] transition-colors resize-y"
                />
              </label>
              {error && <ErrorNote text={error} />}
              <div className="grid gap-3">
                <Button type="submit" variant="green" full size="lg" disabled={busy || cooling}>
                  {busy && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />}
                  {busy ? "Saving…" : "Continue — Ghana Card"}
                  {!busy && <ArrowRight size={16} weight="bold" aria-hidden="true" />}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  full
                  disabled={busy || cooling}
                  onClick={() => {
                    setError(null);
                    setStep(1);
                  }}
                >
                  Back
                </Button>
              </div>
            </form>
          )}

          {step === 3 && (
            <form onSubmit={submitStep3} className="grid gap-5" noValidate>
              <div className="grid gap-1.5">
                <label htmlFor="ghana-card-number" className="type-label text-[0.82rem] text-[#0C1210]">
                  Ghana Card number
                </label>
                <input
                  id="ghana-card-number"
                  name="ghana_card_number"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="GHA-123456789-0"
                  value={cardNumber}
                  onChange={(e) => {
                    setCardNumber(formatCardNumber(e.target.value));
                    setCardError(null);
                  }}
                  aria-invalid={cardError ? true : undefined}
                  className="min-h-[52px] px-3.5 py-3 bg-[#FBFDFC] border border-[#D5E0D9] rounded-xl text-[1rem] text-[#0C1210] placeholder:text-[#8A978F] focus:border-[#0A7C42] focus:bg-white focus:ring-4 focus:ring-[#0A7C42]/15 outline-none transition-all type-mono tracking-wide w-full min-w-0"
                />
                <p className="text-[0.8rem] text-[#55645C]">On the front of the card, under your photo.</p>
              </div>

              <CardUpload
                label="Front of card"
                hint="Photo side. Fill the frame, no glare."
                side={cardFront}
                disabled={busy || cooling}
                onPick={(side) => { setCardFront(side); setCardError(null); }}
                onError={setCardError}
              />
              <CardUpload
                label="Back of card"
                hint="Barcode side. Fill the frame, no glare."
                side={cardBack}
                disabled={busy || cooling}
                onPick={(side) => { setCardBack(side); setCardError(null); }}
                onError={setCardError}
              />

              <p className="flex items-start gap-2 rounded-xl border border-[#DCE5DF] bg-[#F2F8F4] px-3.5 py-2.5 text-[0.82rem] text-[#3E4F45] leading-relaxed">
                <IdentificationCard size={17} weight="regular" className="mt-0.5 shrink-0 text-[#0A7C42]" aria-hidden="true" />
                <span>Photos only (JPG, PNG or WebP). Stored encrypted, seen only by the reviewer.</span>
              </p>
              {cardError && <ErrorNote text={cardError} />}
              {error && <ErrorNote text={error} />}
              <div className="grid gap-3">
                <Button type="submit" variant="green" full size="lg" disabled={busy || cooling}>
                  Continue — review <ArrowRight size={16} weight="bold" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  full
                  disabled={busy || cooling}
                  onClick={() => {
                    setCardError(null);
                    setError(null);
                    setStep(2);
                  }}
                >
                  Back
                </Button>
              </div>
            </form>
          )}

          {step === 4 && (
            <div className="grid gap-5">
              <dl className="grid gap-1 rounded-[20px] border border-[#DCE5DF] bg-[#F2F8F4] px-4 py-2">
                <ReviewRow label="Business name" value={account.business} onEdit={() => { setError(null); setStep(1); }} />
                <ReviewRow label="Work email" value={account.email} />
                <ReviewRow label="Contact person" value={biz.contactName} onEdit={() => { setError(null); setStep(2); }} />
                <ReviewRow label="Phone / WhatsApp" value={biz.phone} />
                <ReviewRow label="Trading name" value={biz.tradingName} />
                <ReviewRow label="Where you sell most" value={biz.sector} />
                <ReviewRow
                  label="Monthly volume"
                  value={biz.volume ? `GH₵ ${Number(biz.volume).toLocaleString("en-GH")}` : ""}
                />
                <ReviewRow label="How you take payments today" value={biz.description} />
                <ReviewRow label="Ghana Card number" value={cardNumber} onEdit={() => { setError(null); setStep(3); }} />
                <ReviewRow
                  label="Card front"
                  value={cardFront.uploadedId ? "Uploaded" : cardFront.dataUrl ? "Added" : ""}
                />
                <ReviewRow
                  label="Card back"
                  value={cardBack.uploadedId ? "Uploaded" : cardBack.dataUrl ? "Added" : ""}
                />
              </dl>

              <label className="flex gap-2.5 items-start text-[0.88rem] text-[#55645C] cursor-pointer leading-relaxed">
                <input
                  type="checkbox"
                  checked={agreed}
                  onChange={(e) => setAgreed(e.target.checked)}
                  className="accent-[#0A7C42] w-4 h-4 mt-0.5 shrink-0"
                />
                <span>
                  I have read and accept the{" "}
                  <span className="text-[#0C1210]">Merchant Agreement</span>,{" "}
                  <span className="text-[#0C1210]">Privacy Notice</span> and{" "}
                  <span className="text-[#0C1210]">Acceptable Use Policy</span>.
                </span>
              </label>

              {error && <ErrorNote text={error} />}
              <div className="grid gap-3">
                <Button
                  type="button"
                  variant="green"
                  full
                  disabled={busy || cooling}
                  onClick={() => void submitApplication()}
                >
                  {busy && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />}
                  {busy ? "Submitting…" : "Submit application"}
                  {!busy && <ArrowRight size={16} weight="bold" aria-hidden="true" />}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  full
                  disabled={busy || cooling}
                  onClick={() => {
                    setError(null);
                    setStep(3);
                  }}
                >
                  Back
                </Button>
              </div>
              <p className="text-[0.82rem] text-[#55645C] text-center leading-relaxed">
                We check your Ghana Card personally. No live payments until it is approved —
                usually within 7 days.
              </p>
            </div>
          )}
        </motion.div>
      </AnimatePresence>

      {step === 1 && (
        <p className="mt-7 text-[0.88rem] text-[#55645C]">
          Already registered?{" "}
          <Link href="/login" className="font-semibold text-[#0A7C42] hover:text-[#052E22] hover:underline">
            Sign in
          </Link>
        </p>
      )}
    </SplitShell>
  );
}

/* ------------------------------------------------------------------ */

/**
 * Split layout for the steps view only: brand, the step list and
 * the withdrawal-rate note on the left; the form on the right. The
 * probing / fatal views keep AuthShell, unchanged.
 */
function SplitShell({
  children,
  title,
  sub,
  aside,
  step,
  onGo,
}: {
  children: ReactNode;
  title: string;
  sub: string;
  aside: { quote: string; name: string; role: string };
  step: number;
  onGo: (n: number) => void;
}) {
  const still = useReducedMotion();
  const rates = usePlatformRates();

  const rise = (delay: number) =>
    still
      ? {}
      : {
          initial: { opacity: 0.85, y: 4 },
          animate: { opacity: 1, y: 0 },
          transition: { duration: 0.3, delay: Math.min(delay, 0.1), ease: [0.22, 0.8, 0.24, 1] as const },
        };

  return (
    <div className="min-h-[100dvh] grid lg:grid-cols-[380px_1fr] bg-[#F2F8F4]">
      {/* ============================ BRAND + STEPS ============================ */}
      <aside className="hidden lg:flex relative overflow-hidden bg-[#052E22] flex-col justify-between gap-7 p-9 xl:p-11">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0">
          <div className="bg-dotgrid absolute inset-0 opacity-60 [mask-image:radial-gradient(ellipse_80%_70%_at_50%_0%,black,transparent)]" />
          <div
            className="absolute -top-40 -right-32 h-[480px] w-[560px] rounded-full blur-3xl"
            style={{ background: "radial-gradient(circle, rgba(217,45,32,0.30) 0%, transparent 65%)" }}
          />
          <div
            className="absolute bottom-[-160px] left-[-80px] h-[420px] w-[520px] rounded-full blur-3xl"
            style={{ background: "radial-gradient(circle, rgba(10,124,66,0.45) 0%, transparent 65%)" }}
          />
          <MarkGlyph
            size={380}
            className="absolute -bottom-24 -right-20 text-white/[0.05] rotate-12"
          />
        </div>

        <motion.div {...rise(0.15)} className="relative">
          <Link href="/" className="inline-flex items-center gap-3" aria-label="PrimeMarket Pay home">
            <Mark size={40} blade="#f9fafb" core="#D92D20" />
            <span className="type-display text-[1.15rem] tracking-tight text-[#f9fafb]">
              PrimeMarket Pay
            </span>
          </Link>
          <p className="eyebrow text-[#9DB3A8] mt-4">MoMo · Card · Bank — one checkout</p>
          <div className="flex flex-wrap gap-2 mt-5" aria-label="Payment methods">
            {[
              { icon: <DeviceMobile size={14} weight="bold" aria-hidden="true" />, label: "MoMo" },
              { icon: <CreditCard size={14} weight="bold" aria-hidden="true" />, label: "Card" },
              { icon: <Bank size={14} weight="bold" aria-hidden="true" />, label: "Bank" },
            ].map((m) => (
              <span key={m.label} className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/[0.07] px-3 py-1.5 text-[0.78rem] font-semibold text-white">
                <span className="text-[#7BD6A4]">{m.icon}</span>{m.label}
              </span>
            ))}
            <span className="inline-flex items-center rounded-full bg-[#D92D20] px-3 py-1.5 text-[0.78rem] font-bold text-white">{fmtBps(rates.customerBps)} customer fee</span>
          </div>
        </motion.div>

        <motion.nav {...rise(0.25)} className="relative" aria-label="Signup steps">
          <p className="eyebrow text-[#9DB3A8] mb-6">Your application</p>
          <StepsIndicator step={step} onGo={onGo} orientation="vertical" />
        </motion.nav>

        <motion.div {...rise(0.35)} className="relative">
          <div className="w-10 h-[3px] rounded-full bg-[#D92D20] mb-6" />
          <blockquote className="type-heading text-[1.25rem] leading-[1.4] text-white mb-5">
            &ldquo;{aside.quote}&rdquo;
          </blockquote>
          <b className="type-label block text-[0.86rem] text-white">{aside.name}</b>
          <span className="type-mono text-[0.75rem] text-[#9DB3A8]">{aside.role}</span>

          <div className="rounded-2xl border border-white/20 bg-white/[0.07] px-4 py-3.5 mt-8">
            <p className="type-label text-[0.8rem] text-white">
              Withdrawal commission — {fmtBps(rates.withdrawalBps)}
            </p>
            <p className="text-[0.85rem] text-[#C8D8CE] leading-relaxed mt-1">
              Every merchant pays the same {fmtBps(rates.withdrawalBps)} on withdrawals. There is no rate to request, so the
              form does not ask for one.
            </p>
          </div>

          <p className="type-mono text-[0.7rem] text-[#9DB3A8] mt-8">API keys issued after approval</p>
        </motion.div>
      </aside>

      {/* ============================ FORM ============================ */}
      <div className="relative flex flex-col px-4 py-6 sm:px-10 sm:py-8 lg:px-12 xl:px-16 lg:py-10 min-w-0">
        <motion.div
          {...rise(0)}
          className="relative lg:hidden overflow-hidden rounded-[20px] bg-[#052E22] px-5 py-5 mb-5"
        >
          <div aria-hidden="true" className="pointer-events-none absolute inset-0">
            <div className="bg-dotgrid absolute inset-0 opacity-50 [mask-image:radial-gradient(ellipse_90%_100%_at_50%_0%,black,transparent)]" />
            <div className="absolute -top-16 -right-10 h-40 w-48 rounded-full blur-3xl" style={{ background: "radial-gradient(circle, rgba(217,45,32,0.35) 0%, transparent 65%)" }} />
            <MarkGlyph size={150} className="absolute -bottom-14 -right-8 text-white/[0.06] rotate-12" />
          </div>
          <div className="relative flex items-center gap-3">
            <Mark size={40} blade="#f9fafb" core="#D92D20" />
            <span className="min-w-0">
              <span className="type-display block whitespace-nowrap text-[0.98rem] tracking-tight text-white">PrimeMarket Pay<span aria-hidden="true" className="text-[#D92D20]">.</span></span>
              <span className="eyebrow block whitespace-nowrap text-[#9DB3A8] mt-0.5">Merchant application</span>
            </span>
            <span className="ml-auto hidden min-[360px]:inline-block shrink-0 rounded-full border border-white/25 bg-white/10 px-2.5 py-1 type-mono text-[0.66rem] text-white">Step {step}/4</span>
          </div>
          <p className="relative type-heading text-[1.12rem] leading-snug text-white mt-4">
            One signup — account and merchant application, together.
          </p>
          <div className="relative mt-4 h-[5px] rounded-full bg-white/15 overflow-hidden" aria-hidden="true">
            <div className="h-full rounded-full bg-gradient-to-r from-[#D92D20] to-[#0A7C42] transition-all duration-500" style={{ width: `${step * 25}%` }} />
          </div>
        </motion.div>

        <div className="flex-1 flex items-center justify-center w-full py-2">
          <motion.div
            {...rise(0.08)}
            className="w-full max-w-[560px] bg-white border border-[#DCE5DF] rounded-[24px] shadow-[0_1px_2px_rgba(5,46,34,0.05),0_24px_48px_-24px_rgba(5,46,34,0.28)] px-5 py-7 sm:px-9 sm:py-10"
          >
            <div className="flex items-center justify-between gap-3 mb-5">
              <span aria-hidden="true" className="block h-[3px] w-12 rounded-full bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
              <span className="type-mono text-[0.7rem] text-[#8A978F]">STEP {step} OF 4</span>
            </div>
            <h1 className="type-heading text-[1.75rem] sm:text-[1.95rem] leading-tight text-[#0C1210] mb-2">{title}</h1>
            <p className="text-[0.93rem] text-[#55645C] mb-8 leading-relaxed">{sub}</p>
            <div className="lg:hidden">
              <StepsIndicator step={step} onGo={onGo} />
            </div>
            {children}
          </motion.div>
        </div>

        <p className="mt-8 type-mono text-[0.7rem] text-[#55645C] text-center lg:text-left">
          PrimeMarket Pay Ltd, Accra
        </p>
      </div>
    </div>
  );
}

function StepsIndicator({
  step,
  onGo,
  orientation = "horizontal",
}: {
  step: number;
  onGo: (n: number) => void;
  orientation?: "horizontal" | "vertical";
}) {
  const labels = ["Account", "Business", "Ghana Card", "Review"];
  const blurbs = [
    "Your login, business name and email",
    "How we reach you and what you sell",
    "Card number and both photos",
    "Check it over, then submit",
  ];

  /* The left panel lists the steps vertically; the same
     back-navigation — done steps are buttons, the rest are not. */
  if (orientation === "vertical") {
    return (
      <ol aria-label={`Step ${step} of 4`}>
        {labels.map((label, i) => {
          const n = i + 1;
          const done = n < step;
          const current = n === step;
          return (
            <li key={label} className={`flex gap-4 ${n < 4 ? "pb-7" : ""}`}>
              <span className="flex flex-col items-center shrink-0">
                <button
                  type="button"
                  onClick={() => onGo(n)}
                  disabled={!done}
                  aria-label={done ? `Go back to step ${n}: ${label}` : `Step ${n}: ${label}`}
                  className={`w-9 h-9 rounded-full grid place-items-center type-label text-[0.85rem] border-2 transition-colors ${
                    done
                      ? "bg-[#0A7C42] border-[#0A7C42] text-white cursor-pointer hover:bg-[#0A7C42]"
                      : current
                        ? "border-[#D92D20] text-white bg-[#D92D20] ring-4 ring-[#D92D20]/25"
                        : "border-white/25 text-[#9DB3A8] bg-transparent"
                  }`}
                >
                  {done ? (
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path
                        d="M4.5 12.5 L10 18 L19.5 6.5"
                        stroke="currentColor"
                        strokeWidth="3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : (
                    n
                  )}
                </button>
                {n < 4 && (
                  <span
                    aria-hidden="true"
                    className={`w-[2px] flex-1 rounded-full ${n < step ? "bg-[#0A7C42]" : "bg-white/15"}`}
                  />
                )}
              </span>
              <span className="pt-1 min-w-0">
                <span
                  className={`type-label block text-[0.9rem] ${
                    current ? "text-white" : done ? "text-[#C8E6D5]" : "text-[#9DB3A8]"
                  }`}
                >
                  {label}
                </span>
                <span className="block text-[0.82rem] text-[#9DB3A8] mt-0.5 leading-snug">
                  {blurbs[i]}
                </span>
              </span>
            </li>
          );
        })}
      </ol>
    );
  }

  return (
    <div className="mb-8" aria-label={`Step ${step} of 4`}>
      <div className="flex items-start">
        {labels.map((label, i) => {
          const n = i + 1;
          const done = n < step;
          const current = n === step;
          return (
            <div key={label} className="flex items-start flex-1 last:flex-none">
              <div className="flex flex-col items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onGo(n)}
                  disabled={!done}
                  aria-label={done ? `Go back to step ${n}: ${label}` : `Step ${n}: ${label}`}
                  className={`w-8 h-8 rounded-full grid place-items-center type-label text-[0.82rem] border-2 transition-colors ${
                    done
                      ? "bg-[#0A7C42] border-[#0A7C42] text-white cursor-pointer hover:bg-[#0A7C42]"
                      : current
                        ? "border-[#D92D20] text-white bg-[#D92D20] ring-4 ring-[#D92D20]/20"
                        : "border-[#DCE5DF] text-[#8A978F] bg-white"
                  }`}
                >
                  {done ? (
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path
                        d="M4.5 12.5 L10 18 L19.5 6.5"
                        stroke="currentColor"
                        strokeWidth="3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : (
                    n
                  )}
                </button>
                <span
                  className={`type-label text-[0.66rem] sm:text-[0.72rem] whitespace-nowrap ${
                    current ? "text-[#052E22]" : done ? "text-[#0A7C42]" : "text-[#8A978F]"
                  }`}
                >
                  {label}
                </span>
              </div>
              {n < 4 && (
                <div
                  className={`flex-1 h-[2px] mx-2 mt-4 rounded-full transition-colors ${
                    n < step ? "bg-[#0A7C42]" : "bg-[#DCE5DF]"
                  }`}
                />
              )}
            </div>
          );
        })}
      </div>
      <p className="type-mono text-[0.7rem] text-[#8A978F] text-center mt-3">
        Step {step} of 4
      </p>
    </div>
  );
}

function ErrorNote({ text }: { text: string }) {
  const still = useReducedMotion();
  return (
    <motion.p
      role="alert"
      initial={still ? false : { opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: "easeOut" }}
      className="flex items-start gap-2 text-[0.86rem] font-medium text-[#B42318] bg-[#FEF3F2] border border-[#F5C6C2] rounded-xl px-3.5 py-2.5"
    >
      <WarningCircle size={16} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />
      {text}
    </motion.p>
  );
}

function ReviewRow({ label, value, onEdit }: { label: string; value: string; onEdit?: () => void }) {
  return (
    <div className="grid grid-cols-[1fr_auto] gap-3 items-baseline border-b border-dashed border-[#DCE5DF] py-2.5 last:border-b-0">
      <dt className="type-label text-[0.8rem] text-[#55645C]">{label}</dt>
      <dd className="flex items-baseline gap-2.5 text-[0.88rem] font-medium text-[#0C1210] text-right break-words max-w-[260px]">
        <span>{value || "—"}</span>
        {onEdit && (
          <button type="button" onClick={onEdit} className="type-label shrink-0 text-[0.76rem] text-[#0A7C42] hover:text-[#052E22] hover:underline cursor-pointer">
            Edit
          </button>
        )}
      </dd>
    </div>
  );
}

/** Visual strength only — the rule itself stays "at least 12
    characters", enforced exactly where it always was. */
function PasswordStrength({ value }: { value: string }) {
  if (!value) return null;
  const score =
    (value.length >= 12 ? 1 : 0) +
    (value.length >= 16 ? 1 : 0) +
    (/[a-z]/.test(value) && /[A-Z]/.test(value) ? 1 : 0) +
    (/\d/.test(value) ? 1 : 0) +
    (/[^A-Za-z0-9]/.test(value) ? 1 : 0);
  const label = value.length < 12 ? `${12 - value.length} more character${12 - value.length === 1 ? "" : "s"} needed` : score >= 4 ? "Strong password" : score >= 3 ? "Good password" : "Meets the minimum — longer is stronger";
  return (
    <div className="-mt-2" aria-live="polite">
      <div className="flex gap-1.5" aria-hidden="true">
        {[0, 1, 2, 3, 4].map((i) => (
          <span key={i} className={`h-[5px] flex-1 rounded-full transition-colors ${i < score ? (score >= 4 ? "bg-[#0A7C42]" : score >= 2 ? "bg-[#E8A13A]" : "bg-[#D92D20]") : "bg-[#DCE5DF]"}`} />
        ))}
      </div>
      <p className={`text-[0.76rem] mt-1.5 font-medium ${value.length < 12 ? "text-[#B42318]" : "text-[#55645C]"}`}>{label}</p>
    </div>
  );
}

/**
 * One side of the Ghana Card: pick a photo, see it, replace or
 * remove it. A photo already on the server shows as uploaded
 * with a Replace option — there is no delete endpoint, so an
 * uploaded photo can be replaced but not un-uploaded.
 */
function CardUpload({
  label,
  hint,
  side,
  disabled,
  onPick,
  onError,
}: {
  label: string;
  hint: string;
  side: CardSide;
  disabled: boolean;
  onPick: (side: CardSide) => void;
  onError: (text: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [working, setWorking] = useState(false);

  async function pick(file: File | undefined) {
    if (!file) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      onError("Photos only — JPG, PNG or WebP. PDFs are not accepted here.");
      return;
    }
    setWorking(true);
    try {
      const { dataUrl, filename } = await processCardPhoto(file);
      onPick({ dataUrl, filename, uploadedId: null, uploadedAt: null });
    } catch (err) {
      onError(err instanceof Error ? err.message : "That photo could not be read. Try another one.");
    } finally {
      setWorking(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  const btn =
    "type-label inline-flex items-center gap-2 text-[0.84rem] px-4 py-2.5 rounded-[12px] border cursor-pointer transition-colors disabled:opacity-40 min-h-[46px]";

  return (
    <div className="grid gap-1.5">
      <span className="type-label text-[0.82rem] text-[#0C1210]">{label}</span>
      <div
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (!disabled && !working) void pick(e.dataTransfer.files?.[0]);
        }}
        className={`rounded-[20px] border-2 border-dashed p-3.5 grid gap-3 transition-colors ${sideReady(side) ? "border-[#0A7C42] bg-[#EAF6F0]" : "border-[#B9CFC2] bg-[#F2F8F4] hover:border-[#0A7C42]"}`}
      >
        {side.dataUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- local data URL preview
          <img
            src={side.dataUrl}
            alt={`${label} preview`}
            className="w-full max-h-[220px] object-contain rounded-xl bg-white border border-[#DCE5DF] shadow-sm"
          />
        ) : side.uploadedId ? (
          <div className="flex items-center gap-3 rounded-xl bg-white border border-[#BFE3D2] px-3.5 py-3 min-w-0">
            <span className="w-9 h-9 shrink-0 rounded-full bg-[#0A7C42] grid place-items-center" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
                <path d="M4.5 12.5 L10 18 L19.5 6.5" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            <span className="min-w-0">
              <span className="type-label block text-[0.88rem] text-[#0C1210]">Uploaded</span>
              <span className="block text-[0.78rem] text-[#55645C] truncate">
                {side.filename ?? "Ghana Card photo"}
                {side.uploadedAt
                  ? ` · ${new Date(side.uploadedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`
                  : ""}
              </span>
            </span>
          </div>
        ) : (
          <div className="flex items-center gap-3 py-1">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-white border border-[#DCE5DF] text-[#0A7C42]" aria-hidden="true">
              <UploadSimple size={20} weight="bold" />
            </span>
            <p className="text-[0.85rem] text-[#55645C] leading-snug">{hint}<span className="block text-[0.76rem] text-[#8A978F] mt-0.5">Tap Add photo, or drop the photo here.</span></p>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={disabled || working}
            onClick={() => inputRef.current?.click()}
            className={`${btn} border-transparent bg-[#052E22] text-white hover:bg-[#0A7C42]`}
          >
            {working
              ? <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />
              : sideReady(side)
                ? <CheckCircle size={16} weight="fill" aria-hidden="true" />
                : <UploadSimple size={16} weight="bold" aria-hidden="true" />}
            {working ? "Preparing photo…" : sideReady(side) ? "Replace photo" : "Add photo"}
          </button>
          {side.dataUrl && (
            <button
              type="button"
              disabled={disabled || working}
              onClick={() => onPick(EMPTY_SIDE)}
              className={`${btn} border-[#DCE5DF] bg-white text-[#55645C] hover:border-[#D92D20] hover:text-[#B42318]`}
            >
              Remove
            </button>
          )}
        </div>
        <input
          ref={inputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          className="sr-only"
          aria-label={`${label} photo`}
          onChange={(e) => void pick(e.target.files?.[0])}
        />
      </div>
    </div>
  );
}
