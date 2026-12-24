"use client";

import { useEffect, useState, useCallback, useMemo } from "react";
import { api, ApiError, SESSION_BASE } from "@/lib/api";
import { Dialog, DialogActions, DialogButton } from "@/components/admin/Dialog";
import { demoApplications } from "@/components/admin/demo";
import {
  Avatar, BTN_DANGER_GHOST, BTN_GHOST, BTN_SOFT, DemoBanner, DemoTag,
  EmptyState, ErrorState, FilterChips, IconAlert, IconCheck, IconChevron,
  IconDoc, IconRefresh, Notice, PageHeader, Pill, SearchInput, SkeletonRows,
  classifyAdminError, inputCls, type PillTone,
} from "@/components/admin/ui";

interface App {
  id: string; public_id: string; status: string; legal_name: string | null;
  trading_name: string | null; business_type: string | null; sector: string | null;
  tin: string | null; registration_number: string | null; website: string | null;
  city: string | null; region: string | null; volume: string | null;
  submitted_at: string | null; review_due_at: string | null; created_at: string;
  email: string; full_name: string | null;
  owners: number; peps: number; id_passed: number; id_attempts: number; accounts: number;
  requested_commission_bps: number | null; contact_name: string | null;
  contact_phone: string | null; contact_email: string | null;
}

interface Detail {
  application: Record<string, unknown>;
  owners: Array<Record<string, unknown>>;
  verifications: Array<Record<string, unknown>>;
  documents: Array<Record<string, unknown>>;
  accounts: Array<Record<string, unknown>>;
  terms: Array<Record<string, unknown>>;
}

const STATUS_TONE: Record<string, PillTone> = {
  submitted: "warn",
  under_review: "indigo",
  more_info_needed: "neutral",
  approved: "mint",
  rejected: "red",
  draft: "neutral",
};

type PendingAction = { app: App; action: "approve" | "reject" | "request-info" };

function dueLabel(a: App): { text: string; overdue: boolean } {
  if (!a.review_due_at) return { text: "not submitted", overdue: false };
  const due = new Date(a.review_due_at);
  const overdue = due < new Date() && !["approved", "rejected"].includes(a.status);
  const days = Math.ceil(Math.abs(due.getTime() - Date.now()) / 86_400_000);
  return {
    text: overdue
      ? `past due by ${days} day${days === 1 ? "" : "s"}`
      : `due ${due.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`,
    overdue,
  };
}

/**
 * Applications / KYC queue (v7).
 *
 * Oldest promise first. The card carries the review signals the
 * payload already holds — owners, PEP flags, ID-check pass rate,
 * payout accounts, review deadline — so triage happens before
 * the detail opens. Decisions keep their exact existing wiring:
 * claim fires immediately; approve / reject / request-info go
 * through the dialog with the same { reason, request } payload.
 */
export default function Applications() {
  const [rows, setRows] = useState<App[] | null>(null);
  const [status, setStatus] = useState("submitted");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [pendingText, setPendingText] = useState("");
  const [loadError, setLoadError] = useState<{ kind: "auth" | "forbidden" | "unreachable"; message: string } | null>(null);
  const [demo, setDemo] = useState(false);

  const load = useCallback(() => {
    const q = status ? `?status=${status}` : "";
    api<{ data: App[] }>(`/admin/applications${q}`)
      .then((r) => { setRows(r.data); setDemo(false); setLoadError(null); })
      .catch((e) => {
        const c = classifyAdminError(e);
        setLoadError(c);
        if (c.kind === "unreachable") {
          const all = demoApplications();
          setRows(status ? all.filter((a) => a.status === status) : all);
          setDemo(true);
        } else {
          setRows([]);
          setDemo(false);
        }
      });
  }, [status]);

  useEffect(() => { load(); }, [load]);

  async function openDetail(publicId: string) {
    if (open === publicId) { setOpen(null); setDetail(null); return; }
    setOpen(publicId);
    setDetail(null);
    if (demo) {
      // Sample detail: no document fetch, no invented ID images.
      setDetail({
        application: {},
        owners: [],
        verifications: [],
        documents: [],
        accounts: [],
        terms: [
          { document: "merchant_terms", version: "1", accepted_at: new Date().toISOString(), ip: "demo" },
          { document: "privacy_policy", version: "1", accepted_at: new Date().toISOString(), ip: "demo" },
          { document: "acceptable_use", version: "1", accepted_at: new Date().toISOString(), ip: "demo" },
        ],
      });
      return;
    }
    try { setDetail(await api<Detail>(`/admin/applications/${publicId}`)); }
    catch (e) { setNote({ tone: "warn", text: (e as Error).message }); }
  }

  /**
   * Every decision runs through here. claim fires immediately;
   * approve / reject / request-info first open a dialog (the
   * confirm and the reason capture that used to be window.confirm
   * and window.prompt), then run with the SAME payload the old
   * prompts produced: { reason, request }.
   */
  async function act(publicId: string, action: "claim" | "approve" | "reject" | "request-info", text: string | null = "") {
    setBusy(true);
    try {
      const r = await api<{ status: string; merchant_id?: string }>(
        `/admin/applications/${publicId}/${action}`,
        { method: "POST", body: JSON.stringify({ reason: text, request: text }) },
      );
      setNote({
        tone: "ok",
        text: r.merchant_id ? `Approved. Merchant ${r.merchant_id} is live.` : `${publicId}: ${r.status.replace(/_/g, " ")}.`,
      });
      setPending(null);
      setPendingText("");
      load();
      if (open === publicId) openDetail(publicId);
    } catch (e) {
      setNote({ tone: "warn", text: e instanceof ApiError ? e.message : "Failed." });
    } finally { setBusy(false); }
  }

  function requestAct(app: App, action: "approve" | "reject" | "request-info") {
    setPendingText("");
    setPending({ app, action });
  }

  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return rows ?? [];
    return (rows ?? []).filter((a) =>
      `${a.legal_name ?? ""} ${a.trading_name ?? ""} ${a.full_name ?? ""} ${a.email} ${a.public_id} ${a.city ?? ""}`
        .toLowerCase()
        .includes(needle),
    );
  }, [rows, search]);

  const overdueCount = (rows ?? []).filter((a) => dueLabel(a).overdue).length;

  return (
    <div className="grid gap-5 sm:gap-6">
      <PageHeader
        title="Applications"
        actions={
          <>
            {demo && <DemoTag />}
            <button type="button" onClick={load} className={BTN_GHOST}>
              <IconRefresh size={15} /> Refresh
            </button>
          </>
        }
      >
        Oldest promise first. Approving lets an account take real money.
      </PageHeader>

      {demo && loadError && <DemoBanner detail={loadError.message} onRetry={load} />}

      {loadError && loadError.kind !== "unreachable" ? (
        <ErrorState
          title={loadError.kind === "auth" ? "Not signed in" : "Your role can't review applications"}
          body={
            loadError.kind === "auth"
              ? "The applications queue needs an admin session."
              : "KYC review is limited to reviewer and owner roles."
          }
          detail={loadError.message}
          signIn={loadError.kind === "auth"}
          onRetry={load}
        />
      ) : (
        <>
          <div className="flex gap-3 flex-wrap items-center">
            <FilterChips
              ariaLabel="Status filter"
              options={["submitted", "under_review", "more_info_needed", "approved", "rejected", ""]
                .map((s) => ({ value: s, label: (s || "all").replace(/_/g, " ") }))}
              value={status}
              onChange={setStatus}
            />
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder="Search this queue by name, email or city"
              label="Search applications"
              className="w-full sm:w-[320px] sm:ml-auto"
            />
          </div>

          {rows !== null && rows.length > 0 && (
            <div className="flex flex-wrap gap-x-6 gap-y-2 rounded-2xl border border-[#DCE5DF] bg-white px-4 py-3 text-[0.84rem] text-[#5B6B61]">
              <span><b className="text-[#0C1210]">{visible.length}</b> in this view</span>
              {overdueCount > 0 && (
                <span className="text-[#B42318] font-medium">{overdueCount} past the review deadline</span>
              )}
              <span className="sm:ml-auto">Oldest promise first — work from the top.</span>
            </div>
          )}

          {note && <Notice tone={note.tone}>{note.text}</Notice>}

          {rows === null && <SkeletonRows n={4} />}
          {rows !== null && visible.length === 0 && (
            <EmptyState
              icon={<IconDoc size={26} />}
              title="Nothing here"
              body={
                search
                  ? "No application in this queue matches that search."
                  : "No applications with this status. New submissions land in Submitted."
              }
              action={
                search ? (
                  <button type="button" className={BTN_GHOST} onClick={() => setSearch("")}>Clear search</button>
                ) : undefined
              }
            />
          )}

          <div className="grid gap-3">
            {visible.map((a) => {
              const due = dueLabel(a);
              const isOpen = open === a.public_id;
              return (
                <div
                  key={a.id}
                  className={`pm-card overflow-hidden ${due.overdue ? "!border-[#D92D20]/50" : ""}`}
                >
                  <button
                    onClick={() => void openDetail(a.public_id)}
                    aria-expanded={isOpen}
                    className="w-full text-left p-4 sm:p-5 cursor-pointer hover:bg-[#F8FAF8] transition-colors"
                  >
                    <div className="flex gap-3 items-start">
                      <Avatar name={a.legal_name ?? a.full_name ?? "Applicant"} size={42} />
                      <div className="min-w-0 flex-1">
                        <div className="flex gap-2 items-center flex-wrap">
                          <span className="font-bold text-[1.02rem] text-[#0C1210] leading-snug break-words">
                            {a.legal_name ?? a.full_name ?? "Unnamed"}
                          </span>
                          <Pill tone={STATUS_TONE[a.status] ?? "neutral"} dot>{a.status.replace(/_/g, " ")}</Pill>
                          {due.overdue && <Pill tone="solidRed">past due</Pill>}
                          {a.peps > 0 && <Pill tone="red">{a.peps} PEP</Pill>}
                        </div>
                        <p className="text-[0.83rem] text-[#5B6B61] mt-1 break-words">
                          {a.email}
                          {a.contact_name ? ` · ${a.contact_name}` : ""}
                          {a.contact_phone ? ` · ${a.contact_phone}` : ""}
                          {a.city ? ` · ${a.city}${a.region ? `, ${a.region}` : ""}` : ""}
                        </p>
                        <div className="flex gap-1.5 flex-wrap mt-3">
                          <Signal label={`${a.owners} owner${a.owners === 1 ? "" : "s"}`} />
                          <Signal
                            label={`ID checks ${a.id_passed}/${a.id_attempts} passed`}
                            tone={a.id_attempts > 0 && a.id_passed === a.id_attempts ? "ok" : a.id_passed === 0 ? "bad" : "warn"}
                          />
                          <Signal label={`${a.accounts} payout account${a.accounts === 1 ? "" : "s"}`} tone={a.accounts > 0 ? "ok" : "warn"} />
                          {a.requested_commission_bps != null && (
                            <Signal label={`requests ${a.requested_commission_bps / 100}% commission`} tone="warn" />
                          )}
                          {a.sector && <Signal label={a.sector.replace(/_/g, " ")} />}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <p className={`type-mono text-[0.72rem] whitespace-nowrap ${due.overdue ? "text-[#B42318] font-semibold" : "text-[#7A8A80]"}`}>
                          {due.text}
                        </p>
                        <IconChevron
                          size={16}
                          className={`ml-auto mt-2 text-[#9AA79E] transition-transform ${isOpen ? "rotate-90" : ""}`}
                        />
                      </div>
                    </div>
                  </button>

                  {isOpen && (
                    <div className="border-t border-[#E3EBE5] p-4 sm:p-5 bg-[#F8FAF8]">
                      {!detail && (
                        <div className="grid gap-3 animate-pulse" aria-label="Loading details">
                          <div className="h-4 w-40 rounded bg-[#E3EBE5]" />
                          <div className="h-24 rounded-2xl bg-[#EDF2EE]" />
                          <div className="h-24 rounded-2xl bg-[#EDF2EE]" />
                        </div>
                      )}
                      {detail && (
                        <div className="grid gap-5">
                          <Section title="Business">
                            <Facts pairs={([
                              ["Registered name", a.legal_name],
                              ["Trading name", a.trading_name],
                              ["Business type", a.business_type?.replace(/_/g, " ")],
                              ["Sector", a.sector?.replace(/_/g, " ")],
                              ["City / region", [a.city, a.region].filter(Boolean).join(", ") || null],
                              ["Applicant", a.email],
                              ["Contact", a.contact_name],
                              ["Contact phone", a.contact_phone],
                              ["Contact email", a.contact_email],
                              ["Requested commission", a.requested_commission_bps != null ? `${a.requested_commission_bps / 100}% on withdrawals` : null],
                              ["Submitted", a.submitted_at ? new Date(a.submitted_at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : null],
                            ] as Array<[string, unknown]>).filter(([, v]) => v != null && v !== "")} />
                          </Section>

                          <Section title="Review signals">
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                              <SignalCard label="Owners" value={String(a.owners)} />
                              <SignalCard label="PEP flags" value={String(a.peps)} danger={a.peps > 0} />
                              <SignalCard label="ID checks passed" value={`${a.id_passed}/${a.id_attempts}`} danger={a.id_attempts > 0 && a.id_passed === 0} />
                              <SignalCard label="Payout accounts" value={String(a.accounts)} danger={a.accounts === 0} />
                            </div>
                            {a.peps > 0 && (
                              <Warn>
                                A politically exposed person is on this application. Enhanced due
                                diligence applies before any approval.
                              </Warn>
                            )}
                          </Section>

                          <Section title="Documents">
                            {demo ? (
                              <p className="text-[0.87rem] text-[#5B6B61] bg-white border border-[#E3EBE5] rounded-2xl px-4 py-3 leading-relaxed">
                                Demo preview — identity documents load through the authenticated,
                                access-logged viewer once the backend answers. No sample ID images
                                are shown here.
                              </p>
                            ) : (
                              <Documents detail={detail} />
                            )}
                          </Section>

                          <Section title="Terms">
                            {detail.terms.length < 3 && <Warn>Terms not fully accepted (all 3 documents required). Cannot approve.</Warn>}
                            <div className="grid gap-1.5">
                              {detail.terms.map((t, i) => (
                                <p key={i} className="flex items-center gap-2 text-[0.85rem] text-[#5B6B61] type-mono break-words">
                                  <IconCheck size={14} className="text-[#0A7C42] shrink-0" />
                                  {String(t.document)} v{String(t.version)} ·{" "}
                                  {new Date(String(t.accepted_at)).toLocaleString("en-GB")} · {String(t.ip ?? "no ip")}
                                </p>
                              ))}
                            </div>
                          </Section>

                          <div className="flex gap-2 flex-wrap pt-1">
                            {demo ? (
                              <p className="text-[0.85rem] text-[#7A5510] bg-[#FBF3DF] border border-[#E8A13A]/50 rounded-xl px-3.5 py-2.5">
                                Demo preview — decisions are disabled until the backend answers.
                              </p>
                            ) : (
                              <>
                                {a.status === "submitted" && (
                                  <button type="button" onClick={() => void act(a.public_id, "claim")} disabled={busy} className={BTN_GHOST}>
                                    Claim for review
                                  </button>
                                )}
                                {["submitted", "under_review", "more_info_needed"].includes(a.status) && (
                                  <>
                                    <button type="button" onClick={() => requestAct(a, "approve")} disabled={busy} className={BTN_SOFT}>
                                      <IconCheck size={14} /> Approve and go live
                                    </button>
                                    <button type="button" onClick={() => requestAct(a, "request-info")} disabled={busy} className={BTN_GHOST}>
                                      Ask for more
                                    </button>
                                    <button type="button" onClick={() => requestAct(a, "reject")} disabled={busy} className={BTN_DANGER_GHOST}>
                                      Reject
                                    </button>
                                  </>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      <Dialog
        open={pending !== null}
        onClose={() => setPending(null)}
        title={pending ? `${pending.action === "approve" ? "Approve" : pending.action === "reject" ? "Reject" : "Ask for more"} — ${pending.app.legal_name ?? pending.app.full_name ?? pending.app.public_id}` : ""}
      >
        {pending?.action === "approve" && (
          <p className="text-[0.9rem] text-[#5B6B61] leading-relaxed">
            Approving creates the merchant and issues live keys. They can take real money immediately. Continue?
          </p>
        )}
        {pending && pending.action !== "approve" && (
          <>
            <p className="text-[0.9rem] text-[#5B6B61] leading-relaxed">
              {pending.action === "reject"
                ? "Why is this being rejected? The applicant will be shown this."
                : "What else do you need? The applicant will be shown this and can resubmit."}
            </p>
            <textarea
              value={pendingText}
              onChange={(e) => setPendingText(e.target.value)}
              rows={3}
              autoFocus
              className={`${inputCls} mt-3 resize-none`}
            />
            {!pendingText.trim() && (
              <p className="text-[0.78rem] text-[#7A8A80] mt-2">A message is required — the applicant sees it.</p>
            )}
          </>
        )}
        <DialogActions>
          <DialogButton onClick={() => setPending(null)}>Cancel</DialogButton>
          <DialogButton
            tone={pending?.action === "approve" ? "go" : pending?.action === "reject" ? "stop" : "dark"}
            busy={busy}
            disabled={pending !== null && pending.action !== "approve" && !pendingText.trim()}
            onClick={() => {
              if (!pending) return;
              if (pending.action !== "approve" && !pendingText.trim()) return;
              void act(pending.app.public_id, pending.action, pendingText.trim());
            }}
          >
            {busy ? "Saving…" : pending?.action === "approve" ? "Approve and go live" : pending?.action === "reject" ? "Reject" : "Send request"}
          </DialogButton>
        </DialogActions>
      </Dialog>
    </div>
  );
}

function Signal({ label, tone = "neutral" }: { label: string; tone?: "neutral" | "ok" | "warn" | "bad" }) {
  const tones = {
    neutral: "bg-[#F4F7F5] border-[#E3EBE5] text-[#5B6B61]",
    ok: "bg-[#EAF4EE] border-[#0A7C42]/30 text-[#14532D]",
    warn: "bg-[#FBF3DF] border-[#E8A13A]/50 text-[#7A5510]",
    bad: "bg-[#FDECEC] border-[#D92D20]/35 text-[#8F1D14]",
  };
  return (
    <span className={`type-mono text-[0.66rem] px-2 py-1 rounded-full border whitespace-nowrap ${tones[tone]}`}>
      {label}
    </span>
  );
}

function SignalCard({ label, value, danger }: { label: string; value: string; danger?: boolean }) {
  return (
    <div className={`rounded-2xl border px-3.5 py-3 ${danger ? "border-[#D92D20]/40 bg-[#FDECEC]/60" : "border-[#E3EBE5] bg-white"}`}>
      <p className={`pm-num text-[1.25rem] font-extrabold leading-none ${danger ? "text-[#B42318]" : "text-[#0C1210]"}`}>{value}</p>
      <p className="pm-label mt-1.5">{label}</p>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="pm-label mb-2.5">{title}</h3>
      <div className="grid gap-2.5">{children}</div>
    </section>
  );
}

function Facts({ pairs }: { pairs: Array<[string, unknown]> }) {
  return (
    <dl className="bg-white border border-[#E3EBE5] rounded-2xl px-4 py-3.5 grid sm:grid-cols-2 gap-x-6 gap-y-2.5">
      {pairs.map(([k, v]) => (
        <div key={k} className="flex flex-col sm:flex-row gap-0.5 sm:gap-2 text-[0.86rem] min-w-0">
          <dt className="text-[#7A8A80] sm:min-w-[140px] shrink-0">{k}</dt>
          <dd className={`break-words font-medium ${v ? "text-[#0C1210]" : "text-[#B42318]"}`}>{v ? String(v) : "missing"}</dd>
        </div>
      ))}
    </dl>
  );
}

function Warn({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-[0.86rem] leading-relaxed bg-[#FDECEC] border border-[#D92D20]/40 text-[#8F1D14] rounded-2xl px-4 py-3">
      <IconAlert size={16} className="shrink-0 mt-[1px]" />
      <span>{children}</span>
    </p>
  );
}

const DOC_LABELS: Record<string, string> = {
  ghana_card_front: "Ghana Card — front",
  ghana_card_back: "Ghana Card — back",
  selfie: "Selfie",
  business_registration: "Business registration",
  proof_of_address: "Proof of address",
};

/**
 * The identity documents on this application, Ghana Card first.
 * Images load through the authenticated, access-logged view
 * endpoint (fetch with the session cookie → blob → object URL).
 * No public URLs ever touch an ID photo.
 */
function Documents({ detail }: { detail: Detail }) {
  const docs = [...detail.documents].sort((a, b) => {
    const rank = (d: Record<string, unknown>) =>
      d.doc_type === "ghana_card_front" ? 0 : d.doc_type === "ghana_card_back" ? 1 : 2;
    return rank(a) - rank(b);
  });
  const owner = detail.owners.find((o) => o.ghana_card_number);
  const cardNumber =
    (detail.application.ghana_card_number as string | null) ??
    (owner?.ghana_card_number as string | null) ??
    null;
  const hasFront = docs.some((d) => d.doc_type === "ghana_card_front");
  const hasBack = docs.some((d) => d.doc_type === "ghana_card_back");

  return (
    <div className="grid gap-3">
      {cardNumber ? (
        <Facts
          pairs={[
            ["Ghana Card number", cardNumber],
            ...(owner?.full_name ? [["Card holder", String(owner.full_name)] as [string, unknown]] : []),
          ]}
        />
      ) : (
        <Warn>No Ghana Card number on file.</Warn>
      )}
      {(!hasFront || !hasBack) && (
        <Warn>
          Ghana Card incomplete: {!hasFront && !hasBack ? "front and back missing" : !hasFront ? "front missing" : "back missing"}.
        </Warn>
      )}
      {docs.length === 0 && (
        <p className="text-[0.86rem] text-[#5B6B61]">No documents uploaded.</p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        {docs.map((d) => (
          <DocImage key={String(d.id)} doc={d} />
        ))}
      </div>
    </div>
  );
}

function DocImage({ doc }: { doc: Record<string, unknown> }) {
  const [url, setUrl] = useState<string | null>(null);
  const [isPdf, setIsPdf] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const label = DOC_LABELS[String(doc.doc_type)] ?? String(doc.doc_type).replace(/_/g, " ");

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setUrl(null);
    setError(null);
    (async () => {
      try {
        const res = await fetch(`${SESSION_BASE}/admin/documents/${String(doc.id)}/view`, {
          credentials: "include",
          cache: "no-store",
        });
        if (!res.ok) {
          let message = `Could not load this document (${res.status}).`;
          try {
            const body = (await res.json()) as { error?: { message?: string } };
            if (body.error?.message) message = body.error.message;
          } catch {
            // Non-JSON error body: keep the plain message.
          }
          throw new Error(message);
        }
        const blob = await res.blob();
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setIsPdf(blob.type === "application/pdf");
        setUrl(objectUrl);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load this document.");
        }
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [doc.id, attempt]);

  return (
    <figure className="bg-white border border-[#E3EBE5] rounded-2xl p-3 grid gap-2 min-w-0">
      <figcaption className="min-w-0">
        <span className="block font-semibold text-[0.86rem] text-[#0C1210]">{label}</span>
        <span className="block text-[0.76rem] text-[#5B6B61] truncate">
          {doc.original_filename ? `${String(doc.original_filename)} · ` : ""}
          {doc.uploaded_at
            ? `uploaded ${new Date(String(doc.uploaded_at)).toLocaleString("en-GB")}`
            : "upload time unknown"}
          {doc.approved === true ? " · approved" : ""}
          {doc.reject_reason ? ` · rejected: ${String(doc.reject_reason)}` : ""}
        </span>
      </figcaption>
      {error ? (
        <div className="grid gap-2">
          <p className="text-[0.84rem] text-[#8F1D14] bg-[#FDECEC] border border-[#D92D20]/40 rounded-xl px-3 py-2.5 break-words">
            {error}
          </p>
          <button
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
            className={`${BTN_GHOST} justify-self-start`}
          >
            Try again
          </button>
        </div>
      ) : !url ? (
        <div className="h-[180px] rounded-xl bg-[#F4F7F5] grid place-items-center animate-pulse">
          <p className="text-[0.84rem] text-[#5B6B61]">Loading image</p>
        </div>
      ) : isPdf ? (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="type-label text-[0.85rem] text-[#0A7C42] hover:underline py-2"
        >
          Open PDF document
        </a>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- authenticated blob, no public URL
        <img
          src={url}
          alt={label}
          className="w-full max-h-[320px] object-contain rounded-xl bg-[#F8FAF8] border border-[#E3EBE5]"
        />
      )}
    </figure>
  );
}
