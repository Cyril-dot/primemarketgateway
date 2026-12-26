"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { motion, useReducedMotion } from "motion/react";
import { api, ApiError } from "@/lib/api";
import { Mark } from "@/components/ui/Mark";
import { Button } from "@/components/ui/Button";
import { CediLoader } from "@/components/ui/CediLoader";
import {
  ArrowRight, ArrowClockwise, CheckCircle, Clock, WarningCircle,
  XCircle, ShieldCheck, BookOpen,
} from "@phosphor-icons/react";

/**
 * The pre-dashboard: where a merchant lands after registration
 * and stays until the owner approves their Ghana Card
 * (owner order, 2026-12-13 — strict registration, no live
 * account before approval).
 *
 * Signed out goes to /login. Approved and active goes to
 * /dashboard. Everyone else sees exactly where they stand:
 * status, a short timeline, what happens next, and the way
 * to supply anything we asked for.
 */

interface Me {
  merchant: { name: string; status: string; suspendedReason?: string | null } | null;
  user?: { email: string } | null;
  application?: {
    status: string;
    review_due_at: string | null;
    more_info_request?: string | null;
    decision_note?: string | null;
  } | null;
}

interface ApplyState {
  status: string | null;
  due: string | null;
  moreInfo: string | null;
  decisionNote: string | null;
  cardUploaded: boolean;
  reviewDays: number;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

export default function PendingPage() {
  const still = useReducedMotion();
  const [me, setMe] = useState<Me | null>(null);
  const [app, setApp] = useState<ApplyState | null>(null);
  const [failed, setFailed] = useState(false);

  const [checking, setChecking] = useState(false);
  const [lastChecked, setLastChecked] = useState<Date | null>(null);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const load = useCallback(async (manual = false) => {
    if (manual) setChecking(true);
    try {
      const m = await api<Me>("/me");
      if (!aliveRef.current) return;
      if (m.merchant?.status === "active") {
        window.location.href = "/dashboard";
        return;
      }
      setMe(m);
      setFailed(false);
      setLastChecked(new Date());
      // /apply carries the fuller picture: documents on file,
      // the review window. If it fails, /me alone still tells
      // the story — the page must never be a dead end.
      try {
        const r = await api<{
          application: Record<string, unknown> | null;
          documents?: Array<Record<string, unknown>>;
          reviewDays?: number;
        }>("/apply");
        if (!aliveRef.current) return;
        const a = r.application;
        const docs = r.documents ?? [];
        setApp({
          status: a ? str(a.status) : (m.application?.status ?? null),
          due: (a && str(a.review_due_at)) || m.application?.review_due_at || null,
          moreInfo: (a && str(a.more_info_request)) || m.application?.more_info_request || null,
          decisionNote: (a && str(a.decision_note)) || m.application?.decision_note || null,
          cardUploaded:
            docs.some((d) => d.doc_type === "ghana_card_front") &&
            docs.some((d) => d.doc_type === "ghana_card_back"),
          reviewDays: r.reviewDays ?? 7,
        });
      } catch {
        if (aliveRef.current) {
          setApp({
            status: m.application?.status ?? null,
            due: m.application?.review_due_at ?? null,
            moreInfo: m.application?.more_info_request ?? null,
            decisionNote: m.application?.decision_note ?? null,
            cardUploaded: false,
            reviewDays: 7,
          });
        }
      }
    } catch (err) {
      if (!aliveRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        window.location.href = "/login";
        return;
      }
      // A failed background re-check keeps the last known status
      // on screen; only a failed first load shows the error card.
      setMe((prev) => {
        if (!prev) setFailed(true);
        return prev;
      });
    } finally {
      if (aliveRef.current) setChecking(false);
    }
  }, []);

  useEffect(() => {
    void load();
    // Poll while waiting: approval (or a more-info request) lands
    // here without the merchant refreshing by hand. 30s is plenty
    // for a human review and gentle on the API.
    const t = setInterval(() => { void load(); }, 30_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  const status = app?.status ?? me?.application?.status ?? null;
  const submitted = status === "submitted" || status === "under_review";
  const moreInfo = status === "more_info_needed";
  const rejected = status === "rejected";
  // Approved with a merchant row that is not active (suspended,
  // closed) is not "go to dashboard" — the gate would bounce back.
  const approved = status === "approved" && !me?.merchant;
  const draft = status === "draft";
  const none = !status && !me?.merchant;
  const merchantWaiting = Boolean(me?.merchant) && !status;

  const title = approved
    ? "You are approved"
    : rejected
      ? "Application not accepted"
      : moreInfo
        ? "We need a little more"
        : submitted
          ? "Under review"
          : draft || none
            ? "Finish your application"
            : "Not live yet";

  const sub = approved
    ? "Your Ghana Card is approved. Your dashboard is ready."
    : rejected
      ? "This application was not accepted. You can apply again."
      : moreInfo
        ? "One more thing from you, then we decide."
        : submitted
          ? "We are checking your Ghana Card. No live payments until it is approved."
          : draft || none
            ? "Your account exists. Your application is not submitted yet."
            : "Your account is not live yet. This page updates as soon as it is.";

  const due = app?.due ? new Date(app.due) : null;

  const timeline: Array<{ label: string; note: string; state: "done" | "now" | "todo" | "bad" }> = [
    { label: "Account created", note: me?.user?.email ?? "You are signed in.", state: "done" },
    {
      label: "Application submitted",
      note: submitted || moreInfo || rejected || approved ? "With our reviewer." : "Business details + agreement.",
      state: submitted || moreInfo || rejected || approved ? "done" : draft || none ? "now" : "todo",
    },
    {
      label: "Ghana Card uploaded",
      note: app?.cardUploaded ? "Front and back on file." : "Number, front and back photos.",
      state: app?.cardUploaded ? "done" : draft || none || moreInfo ? "now" : "todo",
    },
    {
      label: "Under review",
      note: moreInfo
        ? "Waiting on you — see above."
        : due && submitted
          ? `We aim to decide by ${due.toLocaleDateString("en-GB", { day: "numeric", month: "long" })}.`
          : `A person checks your card, within ${app?.reviewDays ?? 7} days.`,
      state: approved ? "done" : rejected ? "bad" : submitted || moreInfo ? "now" : "todo",
    },
    {
      label: "Approved — live",
      note: "Live keys issued. Real payments on.",
      state: approved ? "done" : "todo",
    },
  ];

  return (
    <div className="relative min-h-[100dvh] bg-[#F2F8F4] px-4 py-8 sm:px-10 lg:py-12">
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-56 bg-[radial-gradient(ellipse_75%_100%_at_50%_0%,rgba(10,124,66,0.12),transparent)]" />
      <div className="relative mx-auto w-full max-w-[640px]">
        <div className="flex flex-col items-center text-center mb-7">
          <Mark size={52} />
          <span className="type-display text-[1.05rem] tracking-tight mt-3">
            <span className="text-[#0C1210]">Prime</span>
            <span className="text-[#0A7C42]">Market</span>
            <span className="text-[#0C1210]"> Pay</span>
            <span aria-hidden="true" className="text-[#D92D20]">.</span>
          </span>
          <span className="eyebrow text-[#55645C] mt-1.5">Merchant application</span>
          <span aria-hidden="true" className="mt-4 h-[3px] w-14 rounded-full bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
        </div>

        <motion.div
          initial={still ? false : { opacity: 0.85, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, ease: [0.22, 0.8, 0.24, 1] }}
          className="overflow-hidden bg-white border border-[#DCE5DF] rounded-[24px] shadow-[0_1px_2px_rgba(5,46,34,0.05),0_24px_48px_-24px_rgba(5,46,34,0.28)] px-5 py-7 sm:px-9 sm:py-9"
        >
          {!me && !failed && (
            <div className="flex flex-col items-center text-center py-10" role="status">
              <CediLoader size={56} />
              <p className="text-[0.9rem] font-medium text-[#55645C] mt-4">Loading your application status…</p>
            </div>
          )}

          {failed && (
            <div className="grid gap-4 text-center">
              <span className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-[#FEF3F2] text-[#D92D20]">
                <WarningCircle size={26} weight="regular" aria-hidden="true" />
              </span>
              <h1 className="type-heading text-[1.5rem] text-[#0C1210]">We could not load your status</h1>
              <p className="text-[0.93rem] text-[#55645C] leading-relaxed max-w-[42ch] mx-auto">
                The backend did not answer. Your application is safe — try again in a moment.
              </p>
              <Button type="button" variant="green" full onClick={() => void load(true)} disabled={checking}>
                {checking && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />}
                {checking ? "Checking…" : "Try again"}
                {!checking && <ArrowClockwise size={16} weight="bold" aria-hidden="true" />}
              </Button>
            </div>
          )}

          {me && (
            <div className="grid gap-6">
              <div className="relative -mx-5 -mt-7 overflow-hidden bg-[#052E22] px-5 py-6 text-white sm:-mx-9 sm:-mt-9 sm:px-9">
                <div aria-hidden="true" className="pointer-events-none absolute inset-0">
                  <div className="bg-dotgrid absolute inset-0 opacity-50 [mask-image:radial-gradient(ellipse_85%_90%_at_50%_0%,black,transparent)]" />
                  <div className="absolute -top-20 -right-14 h-44 w-52 rounded-full blur-3xl" style={{ background: "radial-gradient(circle, rgba(217,45,32,0.35) 0%, transparent 65%)" }} />
                  <div className="absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
                </div>
                <div className="relative flex items-start gap-3.5">
                  <span className={`grid h-12 w-12 shrink-0 place-items-center rounded-full ring-1 ${approved ? "bg-[#0A7C42] text-white ring-white/25" : rejected ? "bg-[#D92D20] text-white ring-white/25" : moreInfo ? "bg-[#E8A13A] text-[#052E22] ring-white/25" : "bg-white/10 text-white ring-white/25"}`} aria-hidden="true">
                    {approved ? <CheckCircle size={24} weight="fill" /> : rejected ? <XCircle size={24} weight="fill" /> : moreInfo ? <WarningCircle size={24} weight="fill" /> : <Clock size={24} weight="regular" />}
                  </span>
                  <span className="min-w-0">
                    <span className="eyebrow block truncate text-[#9DB3A8]">
                      {me.merchant?.name ?? "Your application"}
                    </span>
                    <h1 className="type-heading text-[1.65rem] sm:text-[1.85rem] text-white mt-1 mb-1.5">{title}</h1>
                    <p className="text-[0.93rem] text-white/85 leading-relaxed">{sub}</p>
                  </span>
                </div>
                <div className="relative mt-5 flex flex-wrap items-center gap-2.5">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-[0.78rem] font-bold text-[#C8E6D5] ring-1 ring-white/15">
                    <span className="relative flex h-2 w-2" aria-hidden="true">
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#6CE9A6] opacity-70" />
                      <span className="relative inline-flex h-2 w-2 rounded-full bg-[#6CE9A6]" />
                    </span>
                    {submitted ? "Review in progress" : approved ? "Approved" : rejected ? "Decision made" : moreInfo ? "Waiting on you" : "Not submitted yet"}
                  </span>
                  {due && submitted && (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-[0.78rem] font-bold text-white ring-1 ring-white/15">
                      <Clock size={13} weight="bold" aria-hidden="true" />
                      Decision by {due.toLocaleDateString("en-GB", { day: "numeric", month: "long" })}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => void load(true)}
                    disabled={checking}
                    className="ml-auto inline-flex min-h-[36px] items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-[0.82rem] font-bold text-[#052E22] transition-colors hover:bg-[#EAF6F0] disabled:opacity-60 cursor-pointer"
                  >
                    <ArrowClockwise size={14} weight="bold" aria-hidden="true" className={checking ? "animate-spin" : ""} />
                    {checking ? "Checking…" : "Check again"}
                  </button>
                </div>
                {lastChecked && (
                  <p className="type-mono relative mt-3 text-[0.68rem] text-[#9DB3A8]" role="status">
                    Last checked {lastChecked.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })} · updates automatically
                  </p>
                )}
              </div>

              {moreInfo && (
                <div className="bg-[#FDF6E3] border border-[#E8A13A]/60 rounded-[20px] p-5 grid gap-3">
                  <p className="type-label text-[0.85rem] text-[#7A5510]">What we need</p>
                  <p className="text-[0.92rem] text-[#7A5510] leading-relaxed break-words">
                    {app?.moreInfo ?? "A reviewer has asked for more information."}
                  </p>
                  <Button href="/register" variant="green" full>
                    Update application <ArrowRight size={16} weight="bold" aria-hidden="true" />
                  </Button>
                </div>
              )}

              {rejected && (
                <div className="bg-[#FEF3F2] border border-[#F5C6C2] rounded-[20px] p-5 grid gap-3">
                  <p className="type-label text-[0.85rem] text-[#B42318]">Why</p>
                  <p className="text-[0.92rem] text-[#B42318] leading-relaxed break-words">
                    {app?.decisionNote ?? "No reason was recorded."}
                  </p>
                  <Button href="/register" variant="green" full>
                    Apply again <ArrowRight size={16} weight="bold" aria-hidden="true" />
                  </Button>
                </div>
              )}

              {(draft || none) && (
                <Button href="/register" variant="green" full>
                  {draft ? "Continue application" : "Start application"} <ArrowRight size={16} weight="bold" aria-hidden="true" />
                </Button>
              )}

              {approved && (
                <Button href="/dashboard" variant="green" full>
                  Go to dashboard <ArrowRight size={16} weight="bold" aria-hidden="true" />
                </Button>
              )}

              {merchantWaiting && me.merchant?.suspendedReason && (
                <div className="bg-[#FEF3F2] border border-[#F5C6C2] rounded-[20px] p-5">
                  <p className="text-[0.92rem] text-[#B42318] leading-relaxed break-words">
                    {me.merchant.suspendedReason}
                  </p>
                </div>
              )}

              <ol aria-label="Application progress" className="grid">
                {timeline.map((item, i) => (
                  <li key={item.label} className="flex gap-3.5">
                    <span className="flex flex-col items-center shrink-0">
                      <span
                        aria-hidden="true"
                        className={`w-8 h-8 rounded-full grid place-items-center border-2 ${
                          item.state === "done"
                            ? "bg-[#0A7C42] border-[#0A7C42] text-white"
                            : item.state === "now"
                              ? "border-[#D92D20] bg-[#FEF3F2] text-[#D92D20] ring-4 ring-[#D92D20]/15"
                              : item.state === "bad"
                                ? "border-[#D92D20] bg-[#FEF3F2] text-[#B42318]"
                                : "border-[#DCE5DF] bg-white text-[#8A978F]"
                        }`}
                      >
                        {item.state === "done" ? (
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
                            <path d="M4.5 12.5 L10 18 L19.5 6.5" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        ) : item.state === "bad" ? (
                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none">
                            <path d="M6 6 L18 18 M18 6 L6 18" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                          </svg>
                        ) : (
                          <span className="w-2 h-2 rounded-full bg-current" />
                        )}
                      </span>
                      {i < timeline.length - 1 && (
                        <span
                          aria-hidden="true"
                          className={`w-[2px] flex-1 min-h-[22px] rounded-full ${item.state === "done" ? "bg-[#0A7C42]" : "bg-[#DCE5DF]"}`}
                        />
                      )}
                    </span>
                    <span className="pb-5 min-w-0">
                      <span className={`type-label block text-[0.92rem] ${item.state === "todo" ? "text-[#8A978F]" : "text-[#0C1210]"}`}>
                        {item.label}
                        {item.state === "now" && <span className="sr-only"> (current step)</span>}
                      </span>
                      <span className="block text-[0.84rem] text-[#55645C] mt-0.5 leading-snug break-words">
                        {item.note}
                      </span>
                    </span>
                  </li>
                ))}
              </ol>

              <div className="rounded-[20px] border border-[#DCE5DF] bg-[#F2F8F4] p-5 grid gap-3">
                <p className="type-label flex items-center gap-2 text-[0.9rem] text-[#052E22]">
                  <ShieldCheck size={17} weight="bold" className="text-[#0A7C42]" aria-hidden="true" />
                  What happens next
                </p>
                <p className="text-[0.9rem] text-[#3E4F45] leading-relaxed">
                  {submitted
                    ? "This page updates with the decision — check back here. If anything is unclear, we ask — we do not just reject."
                    : moreInfo
                      ? "Send what we asked for above. Then the review continues."
                      : rejected
                        ? "Fix what went wrong and apply again. Your account stays."
                        : approved
                          ? "Sign in any time — your dashboard is live."
                          : "Submit your application with your Ghana Card. Then we review it."}
                </p>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Link href="/docs" className="flex min-h-[48px] items-center gap-2.5 rounded-xl border border-[#DCE5DF] bg-white px-3.5 py-2.5 text-[0.88rem] font-semibold text-[#052E22] transition-colors hover:border-[#0A7C42] hover:bg-[#EAF6F0]">
                    <BookOpen size={17} weight="regular" className="shrink-0 text-[#0A7C42]" aria-hidden="true" />
                    Your dashboard and API keys open on approval — read the docs meanwhile
                  </Link>
                  <Link href="/docs/payments" className="flex min-h-[48px] items-center gap-2.5 rounded-xl border border-[#DCE5DF] bg-white px-3.5 py-2.5 text-[0.88rem] font-semibold text-[#052E22] transition-colors hover:border-[#0A7C42] hover:bg-[#EAF6F0]">
                    <ShieldCheck size={17} weight="bold" className="shrink-0 text-[#0A7C42]" aria-hidden="true" />
                    <span className="min-w-0">Stuck? Payment help</span>
                  </Link>
                </div>
              </div>

              <form action="/api/v1/auth/logout" method="post">
                <button className="type-label inline-flex min-h-[44px] items-center rounded-xl px-3 text-[0.85rem] text-[#B42318] transition-colors hover:bg-[#FEF3F2] hover:underline cursor-pointer py-2">
                  Sign out
                </button>
              </form>
            </div>
          )}
        </motion.div>

        <p className="mt-8 flex items-center justify-center gap-1.5 text-[0.86rem] font-semibold text-[#3E4F45]">
          <ShieldCheck size={15} weight="bold" className="text-[#0A7C42]" aria-hidden="true" />
          Secured by PrimeMarket Pay
        </p>
        <p className="mt-2 type-mono text-[0.7rem] text-[#55645C] text-center">PrimeMarket Pay Ltd, Accra</p>
      </div>
    </div>
  );
}
