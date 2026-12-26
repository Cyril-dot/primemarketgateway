"use client";

import { Fragment, useEffect, useState, useCallback, useMemo } from "react";
import { api, ApiError, ghs } from "@/lib/api";
import { Dialog, DialogActions, DialogButton } from "@/components/admin/Dialog";
import { demoRefunds } from "@/components/admin/demo";
import {
  Avatar, BTN_DANGER_GHOST, BTN_GHOST, BTN_SOFT, DemoBanner, DemoTag,
  EmptyState, ErrorState, Fact, FilterChips, IconAlert, IconCheck, IconEye,
  IconRefund, IconRefresh, Notice, PageHeader, Pill, SearchInput, SkeletonRows,
  classifyAdminError, type PillTone,
} from "@/components/admin/ui";

interface Refund {
  public_id: string;
  status: string;
  amount_minor: string;
  charged_minor: string;
  customer_msisdn: string;
  provider_ref: string;
  reason: string | null;
  refund_ref: string | null;
  failure_reason: string | null;
  created_at: string;
  decided_at: string | null;
  merchant_name: string;
  charge_public_id: string;
}

const fmtDT = (iso: string) => new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
const dayKey = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, new Date())) return "Today";
  if (sameDay(d, new Date(Date.now() - 86_400_000))) return "Yesterday";
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
};

const STATUS_TONE: Record<string, PillTone> = {
  sent: "green",
  approved: "indigo",
  pending: "warn",
  rejected: "neutral",
  failed: "red",
};

type DecideTarget = { refund: Refund; action: "approve" | "reject" } | null;

/**
 * Customer refund requests (owner order, 2026-10-19; v7 polish).
 *
 * Every row was verified at creation against a real succeeded
 * payment (Paystack reference + the number that paid), so this page
 * is a decision, not an investigation. Approving sends the refund
 * back through Paystack against the original transaction immediately and texts the customer;
 * the amount shown is the refund amount (the requested basis —
 * what the merchant was credited), with the charged amount beside
 * it because the difference is the customer's 3% and the customer
 * will ask about it.
 */
export default function RefundsPage() {
  const [rows, setRows] = useState<Refund[] | null>(null);
  const [status, setStatus] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [target, setTarget] = useState<DecideTarget>(null);
  const [details, setDetails] = useState<Refund | null>(null);
  const [loadError, setLoadError] = useState<{ kind: "auth" | "forbidden" | "unreachable"; message: string } | null>(null);
  const [demo, setDemo] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api<{ data: Refund[] }>(`/admin/refunds${status ? `?status=${status}` : ""}`);
      setRows(r.data);
      setDemo(false);
      setLoadError(null);
    } catch (err) {
      const c = classifyAdminError(err);
      setLoadError(c);
      if (c.kind === "unreachable") {
        const all = demoRefunds();
        setRows(status ? all.filter((r) => r.status === status) : all);
        setDemo(true);
      } else {
        setRows([]);
        setDemo(false);
      }
    }
  }, [status]);

  useEffect(() => { void load(); }, [load]);

  const decide = async () => {
    if (!target) return;
    const { refund, action } = target;
    setBusy(refund.public_id);
    setNote(null);
    try {
      const r = await api<{ ok: boolean; status: string; refund_ref?: string; message?: string }>(
        `/admin/refunds/${refund.public_id}/${action}`,
        { method: "POST", body: JSON.stringify({}) },
      );
      if (r.status === "sent") {
        setNote({ tone: "ok", text: `Refund of ${ghs(refund.amount_minor)} sent to ${refund.customer_msisdn} (Paystack ref ${r.refund_ref ?? "—"}).` });
      } else if (r.status === "rejected") {
        setNote({ tone: "ok", text: "Refund request rejected." });
      } else if (r.status === "approved") {
        setNote({ tone: "warn", text: r.message ?? "The send was accepted by Paystack but has not settled yet — verify before re-sending." });
      } else {
        setNote({ tone: "error", text: r.message ?? `The refund ${r.status}.` });
      }
      setTarget(null);
      setDetails(null);
      await load();
    } catch (err) {
      setNote({ tone: "error", text: err instanceof ApiError ? err.message : "The decision failed." });
    } finally {
      setBusy(null);
    }
  };

  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return rows ?? [];
    return (rows ?? []).filter((r) =>
      `${r.merchant_name} ${r.customer_msisdn} ${r.provider_ref} ${r.charge_public_id} ${r.public_id}`
        .toLowerCase()
        .includes(needle),
    );
  }, [rows, search]);

  const summary = useMemo(() => {
    const list = rows ?? [];
    return {
      pending: list.filter((r) => r.status === "pending").length,
      pendingMinor: list
        .filter((r) => r.status === "pending")
        .reduce((a, r) => a + BigInt(r.amount_minor), 0n),
      sent: list.filter((r) => r.status === "sent").length,
      failed: list.filter((r) => r.status === "failed").length,
    };
  }, [rows]);

  return (
    <div className="grid gap-5 sm:gap-6">
      <PageHeader
        title="Refunds"
        actions={
          <>
            {demo && <DemoTag />}
            <button type="button" onClick={() => void load()} className={BTN_GHOST}>
              <IconRefresh size={15} /> Refresh
            </button>
          </>
        }
      >
        Refund requests from customers, verified against their payments. Approving sends the refund back through Paystack against the original payment at once.
      </PageHeader>

      {demo && loadError && <DemoBanner detail={loadError.message} onRetry={() => void load()} />}

      {loadError && loadError.kind !== "unreachable" ? (
        <ErrorState
          title={loadError.kind === "auth" ? "Not signed in" : "Your role can't decide refunds"}
          body={
            loadError.kind === "auth"
              ? "The refunds queue needs an admin session."
              : "Refund decisions are limited to the roles that can move money back to customers."
          }
          detail={loadError.message}
          signIn={loadError.kind === "auth"}
          onRetry={() => void load()}
        />
      ) : (
        <>
          {rows !== null && rows.length > 0 && (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
              <MiniStat label="Pending decisions" value={String(summary.pending)} sub="Verified, waiting on you" warn={summary.pending > 0} />
              <MiniStat label="Pending value" value={ghs(summary.pendingMinor.toString())} sub="Refund basis, if all approved" />
              <MiniStat label="Sent in this view" value={String(summary.sent)} sub="Money back with customers" />
              <MiniStat label="Failed" value={String(summary.failed)} sub="Send did not complete" danger={summary.failed > 0} />
            </div>
          )}

          <div className="flex gap-3 flex-wrap items-center">
            <FilterChips
              ariaLabel="Filter refunds by status"
              value={status}
              onChange={setStatus}
              options={[
                { value: "", label: "All" },
                { value: "pending", label: "Pending" },
                { value: "approved", label: "Approved" },
                { value: "sent", label: "Sent" },
                { value: "rejected", label: "Rejected" },
                { value: "failed", label: "Failed" },
              ]}
            />
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder="Search merchant, number or reference"
              label="Search refunds"
              className="w-full sm:w-[320px] sm:ml-auto"
            />
          </div>

          {note && <Notice tone={note.tone}>{note.text}</Notice>}

          <div className="grid gap-3">
            {rows === null && <SkeletonRows n={4} />}
            {rows !== null && visible.length === 0 && (
              <EmptyState
                icon={<IconRefund size={26} />}
                title="No refund requests match"
                body={
                  search
                    ? "Nothing in this queue matches that search."
                    : "Customers raise these from the refund site with their payment reference. Verified requests land here for a decision."
                }
              />
            )}

            {visible.map((r, i) => {
              const showDay = i === 0 || dayKey(visible[i - 1].created_at) !== dayKey(r.created_at);
              const actionable = !demo && (r.status === "pending" || (r.status === "approved" && !r.refund_ref));
              const sent = r.status === "sent";
              const customerFee = BigInt(r.charged_minor) - BigInt(r.amount_minor);
              return (
                <Fragment key={r.public_id}>
                  {showDay && <p className="pm-label mt-3 first:mt-0">{dayLabel(r.created_at)}</p>}
                  <article
                    className={
                      sent
                        ? "relative overflow-hidden rounded-3xl bg-[#052E22] text-white p-4 sm:p-5 shadow-[0_18px_44px_-20px_rgba(5,46,34,0.6)]"
                        : `pm-card p-4 sm:p-5 ${r.status === "rejected" ? "opacity-60" : ""} ${r.status === "failed" ? "!border-[#D92D20]/45" : ""}`
                    }
                  >
                    {sent && (
                      <div aria-hidden="true" className="absolute inset-0 bg-[radial-gradient(360px_180px_at_92%_0%,rgba(10,124,66,0.5),transparent_65%)]" />
                    )}
                    <div className="relative flex items-start gap-3 flex-wrap">
                      <Avatar name={r.merchant_name} size={42} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline gap-2.5 flex-wrap">
                          <span className={`pm-num text-[1.55rem] font-extrabold leading-none ${sent ? "text-white" : "text-[#0C1210]"}`}>
                            {ghs(r.amount_minor)}
                          </span>
                          <Pill tone={STATUS_TONE[r.status] ?? "neutral"} dot>{r.status}</Pill>
                          {demo && <DemoTag />}
                          <span className={`type-mono text-[0.72rem] ${sent ? "text-white/55" : "text-[#7A8A80]"}`}>
                            charged {ghs(r.charged_minor)}
                            {customerFee > 0n ? ` · customer fee ${ghs(customerFee.toString())}` : ""}
                          </span>
                        </div>
                        <p className={`font-semibold text-[0.95rem] mt-2 ${sent ? "text-white" : "text-[#0C1210]"}`}>
                          {r.merchant_name}
                        </p>
                        <p className={`type-mono text-[0.74rem] mt-0.5 break-all ${sent ? "text-white/70" : "text-[#5B6B61]"}`}>
                          {r.customer_msisdn} · payment {r.provider_ref} · charge {r.charge_public_id}
                        </p>
                        {r.reason && (
                          <p className={`text-[0.87rem] mt-2 leading-relaxed border-l-[3px] pl-3 ${sent ? "text-white/85 border-[#6CE9A6]" : "text-[#33413A] border-[#E8A13A]"}`}>
                            “{r.reason}”
                          </p>
                        )}
                        {r.refund_ref && (
                          <p className={`type-mono text-[0.72rem] mt-1.5 ${sent ? "text-white/70" : "text-[#33413A]"}`}>
                            refund ref {r.refund_ref}
                          </p>
                        )}
                        {r.failure_reason && (
                          <p className="flex items-start gap-2 text-[0.85rem] leading-relaxed text-[#8F1D14] bg-[#FDECEC] border border-[#D92D20]/35 rounded-xl px-3.5 py-2.5 mt-3">
                            <IconAlert size={16} className="shrink-0 mt-[1px]" />
                            <span className="break-words">{r.failure_reason}</span>
                          </p>
                        )}
                        <p className={`type-mono text-[0.72rem] mt-1.5 ${sent ? "text-white/50" : "text-[#7A8A80]"}`}>
                          requested {fmtDT(r.created_at)}{r.decided_at ? ` · decided ${fmtDT(r.decided_at)}` : ""}
                        </p>
                      </div>
                    </div>

                    <div className={`relative flex gap-2 flex-wrap mt-4 pt-4 border-t ${sent ? "border-white/15" : "border-[#E3EBE5]"}`}>
                      <button
                        type="button"
                        onClick={() => setDetails(r)}
                        className={
                          sent
                            ? "type-label inline-flex items-center gap-2 text-[0.84rem] px-4 py-2 rounded-full border border-white/25 text-white hover:bg-white/10 transition active:scale-[0.98] cursor-pointer"
                            : BTN_GHOST
                        }
                      >
                        <IconEye size={15} /> Details
                      </button>
                      {demo && (r.status === "pending" || r.status === "approved") && (
                        <span className="text-[0.8rem] text-[#7A5510] self-center">
                          Decisions disabled in demo preview
                        </span>
                      )}
                      {actionable && (
                        <div className="flex gap-2 ml-auto flex-wrap">
                          <button
                            type="button"
                            onClick={() => setTarget({ refund: r, action: "reject" })}
                            disabled={busy === r.public_id}
                            className={BTN_DANGER_GHOST}
                          >
                            Reject
                          </button>
                          <button
                            type="button"
                            onClick={() => setTarget({ refund: r, action: "approve" })}
                            disabled={busy === r.public_id}
                            className={BTN_SOFT}
                          >
                            <IconCheck size={14} />
                            {r.status === "approved" ? "Retry send" : "Approve & send"}
                          </button>
                        </div>
                      )}
                    </div>
                  </article>
                </Fragment>
              );
            })}
          </div>
        </>
      )}

      {details && (
        <section id="refund-detail" aria-label={`Refund ${details.public_id}`} className="border-t border-[#DCE5DF] pt-5">
          <button type="button" onClick={() => setDetails(null)} className="text-[0.88rem] font-semibold text-[#0A7C42] cursor-pointer">← Back to refunds</button>
          <h2 className="type-display text-[1.4rem] text-[#0C1210] mt-4 break-all">Refund {details.public_id}</h2>
          {demo && <p className="text-[0.82rem] text-[#7A5510] mt-1">Demo preview record</p>}
          <>
            <div className="py-4">
              <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                <p className="pm-num text-[1.6rem] font-extrabold text-[#0C1210]">{ghs(details.amount_minor)}</p>
                <Pill tone={STATUS_TONE[details.status] ?? "neutral"} dot>{details.status}</Pill>
                <p className="text-[0.84rem] text-[#5B6B61]">
                  refund basis · customer was charged {ghs(details.charged_minor)}
                </p>
              </div>
              {details.reason && (
                <p className="text-[0.88rem] text-[#33413A] leading-relaxed border-l-[3px] border-[#E8A13A] pl-3 mt-3">
                  “{details.reason}”
                </p>
              )}
            </div>
            <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2 mt-5">
              <Fact label="Merchant">{details.merchant_name}</Fact>
              <Fact label="Customer number" mono>{details.customer_msisdn}</Fact>
              <Fact label="Payment reference" mono>{details.provider_ref}</Fact>
              <Fact label="Charge" mono>{details.charge_public_id}</Fact>
              <Fact label="Requested">{fmtDT(details.created_at)}</Fact>
              <Fact label="Decided">{details.decided_at ? fmtDT(details.decided_at) : "Not yet"}</Fact>
              {details.refund_ref && <Fact label="Refund reference" mono>{details.refund_ref}</Fact>}
              {details.failure_reason && <Fact label="Failure reason">{details.failure_reason}</Fact>}
            </dl>
            <div className="flex gap-2 flex-wrap mt-6">
              <DialogButton onClick={() => setDetails(null)}>Back</DialogButton>
              {!demo && (details.status === "pending" || (details.status === "approved" && !details.refund_ref)) && (
                <>
                  <DialogButton tone="stop" onClick={() => setTarget({ refund: details, action: "reject" })}>
                    Reject
                  </DialogButton>
                  <DialogButton tone="go" onClick={() => setTarget({ refund: details, action: "approve" })}>
                    {details.status === "approved" ? "Retry send" : "Approve & send"}
                  </DialogButton>
                </>
              )}
            </div>
          </>
        </section>
      )}

      <Dialog open={target !== null} onClose={() => setTarget(null)} title={target?.action === "approve" ? "Send this refund?" : "Reject this request?"}>
        {target?.action === "approve" ? (
          <p className="text-[0.9rem] text-[#5B6B61] leading-relaxed">
            {ghs(target.refund.amount_minor)} will be sent back through Paystack to {target.refund.customer_msisdn} immediately.
            This cannot be undone.
          </p>
        ) : (
          <p className="text-[0.9rem] text-[#5B6B61] leading-relaxed">
            No money will move. The request will be marked rejected.
          </p>
        )}
        <DialogActions>
          <DialogButton onClick={() => setTarget(null)}>Cancel</DialogButton>
          <DialogButton
            tone={target?.action === "approve" ? "go" : "stop"}
            busy={busy !== null}
            onClick={() => void decide()}
          >
            {busy ? "Sending…" : target?.action === "approve" ? "Send refund" : "Reject request"}
          </DialogButton>
        </DialogActions>
      </Dialog>
    </div>
  );
}

function MiniStat({
  label, value, sub, danger, warn,
}: {
  label: string; value: string; sub: string; danger?: boolean; warn?: boolean;
}) {
  return (
    <div className={`pm-card p-4 ${danger ? "!border-[#D92D20]/45" : warn ? "!border-[#E8A13A]/60" : ""}`}>
      <p className="pm-label">{label}</p>
      <p className={`pm-num text-[1.4rem] font-extrabold leading-none mt-2 break-words ${danger ? "text-[#B42318]" : "text-[#0C1210]"}`}>
        {value}
      </p>
      <p className="text-[0.76rem] text-[#5B6B61] mt-1.5 leading-relaxed">{sub}</p>
    </div>
  );
}
