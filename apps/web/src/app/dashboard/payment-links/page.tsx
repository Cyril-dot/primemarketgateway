"use client";

import { useCallback, useEffect, useMemo, useState, useRef } from "react";
import { api, ApiError, formatMoney } from "@/lib/api";
import {
  Empty, Rows, PageHead, KpiCard, SearchBox, Banner, Pill, Toggle,
  MethodIcon, methodMeta, INPUT_CLS, LABEL_CLS, BTN_PRIMARY, BTN_GHOST, Money,
} from "@/components/dashboard/bits";
import { QrImage, useQrPng } from "@/components/dashboard/QrCode";
import { useMe, useDemo } from "@/components/dashboard/Shell";
import { demoPaymentLinks } from "@/lib/demo";

/**
 * Payment Links — create a link, share it anywhere, get paid.
 * Fixed amount or open (customer enters). Every link has a QR.
 * Deleting deactivates; the URL then answers "not valid".
 *
 * Honesty: the create endpoint takes title / description /
 * amount_minor only. Method selection and expiry are designed
 * here and kept on demo links, but are NOT sent live until the
 * backend supports per-link methods/expiry — the form says so.
 * Per-link stats are real (v10): succeeded payments + collected
 * (merchant amount after the pinned fee) from the API.
 */

interface PaymentLink {
  id: string; slug: string; title: string; description: string | null;
  amount_minor: number | null; currency: string; is_active: boolean;
  path: string; created_at: string;
  payments_count?: number; collected_minor?: number;
  methods?: string[]; expires_at?: string | null;
}

const ALL_METHODS = ["mobile_money", "card", "bank_transfer"];
const EXPIRY_OPTIONS = [
  { value: "never", label: "Never expires", days: null },
  { value: "7", label: "7 days", days: 7 },
  { value: "30", label: "30 days", days: 30 },
  { value: "90", label: "90 days", days: 90 },
] as const;

function linkUrl(path: string): string {
  if (typeof window === "undefined") return path;
  return `${window.location.origin}${path}`;
}

export default function PaymentLinks() {
  const me = useMe();
  const demo = useDemo();
  const loadGen = useRef(0);
  const [links, setLinks] = useState<PaymentLink[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [qrFor, setQrFor] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [showInactive, setShowInactive] = useState(true);

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [mode, setMode] = useState<"open" | "fixed">("open");
  const [amount, setAmount] = useState("");
  const [methods, setMethods] = useState<string[]>(ALL_METHODS);
  const [expiry, setExpiry] = useState<string>("never");
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [createdNote, setCreatedNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (demo) {
      setLinks(demoPaymentLinks());
      setError(null);
      return;
    }
    const gen = ++loadGen.current;
    try {
      const res = await api<{ data: PaymentLink[] }>("/me/payment_links");
      if (gen !== loadGen.current) return;
      setLinks(res.data);
      setError(null);
    } catch (e) {
      if (gen !== loadGen.current) return;
      setLinks([]);
      setError(e instanceof ApiError ? e.message : "Could not load your payment links.");
    }
  }, [demo]);

  useEffect(() => { if (me) void load(); }, [load, me]);

  const toggleMethod = (m: string) =>
    setMethods((prev) => (prev.includes(m) ? prev.filter((x) => x !== m) : [...prev, m]));

  const create = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setFormError(null);
    setCreatedNote(null);
    if (methods.length === 0) {
      setFormError("Keep at least one payment method on.");
      return;
    }
    let amountMinor: number | null = null;
    if (mode === "fixed") {
      const ghs = Number(amount);
      if (!Number.isFinite(ghs) || ghs < 1) {
        setFormError("Enter a fixed amount of at least GH₵ 1.00.");
        return;
      }
      amountMinor = Math.round(ghs * 100);
    }
    const expiryDays = EXPIRY_OPTIONS.find((o) => o.value === expiry)?.days ?? null;
    const expiresAt = expiryDays ? new Date(Date.now() + expiryDays * 86_400_000).toISOString() : null;
    setCreating(true);
    if (demo) {
      const slug = title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "link";
      const created: PaymentLink = {
        id: `paylink_demo_${Date.now()}`, slug, title: title.trim(),
        description: description.trim() || null, amount_minor: amountMinor,
        currency: "GHS", is_active: true, path: `/pay/${slug}`,
        created_at: new Date().toISOString(),
        payments_count: 0, collected_minor: 0, methods, expires_at: expiresAt,
      };
      setLinks((prev) => [created, ...(prev ?? [])]);
      setQrFor(created.id);
      setCreatedNote("Demo link created — copy it or show the QR below.");
      setTitle(""); setDescription(""); setAmount(""); setMode("open");
      setMethods(ALL_METHODS); setExpiry("never");
      setCreating(false);
      return;
    }
    try {
      const created = await api<PaymentLink>("/me/payment_links", {
        method: "POST",
        body: JSON.stringify({
          title: title.trim(),
          description: description.trim() || undefined,
          amount_minor: amountMinor,
        }),
      });
      setLinks((prev) => [created, ...(prev ?? [])]);
      setQrFor(created.id);
      setCreatedNote(
        methods.length < 3 || expiryDays
          ? "Link created. Note: per-link methods and expiry aren't enforced by the backend yet, so this link accepts MoMo, card and bank with no expiry."
          : "Link created — copy it or show the QR below.",
      );
      setTitle(""); setDescription(""); setAmount(""); setMode("open");
      setMethods(ALL_METHODS); setExpiry("never");
    } catch (e) {
      setFormError(e instanceof ApiError ? e.message : "Could not create the link.");
    } finally {
      setCreating(false);
    }
  };

  const toggleActive = async (link: PaymentLink) => {
    setBusy(link.id);
    if (demo) {
      setLinks((prev) => prev?.map((l) => (l.id === link.id ? { ...l, is_active: !l.is_active } : l)) ?? prev);
      setBusy(null);
      return;
    }
    try {
      if (link.is_active) {
        await api(`/me/payment_links/${link.id}`, { method: "DELETE" });
        setLinks((prev) => prev?.map((l) => (l.id === link.id ? { ...l, is_active: false } : l)) ?? prev);
      } else {
        const updated = await api<PaymentLink>(`/me/payment_links/${link.id}`, {
          method: "PATCH", body: JSON.stringify({ is_active: true }),
        });
        setLinks((prev) => prev?.map((l) => (l.id === link.id ? updated : l)) ?? prev);
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not update the link.");
    } finally {
      setBusy(null);
    }
  };

  const copy = async (link: PaymentLink) => {
    try {
      await navigator.clipboard.writeText(linkUrl(link.path));
      setCopied(link.id);
      window.setTimeout(() => setCopied((c) => (c === link.id ? null : c)), 1800);
    } catch {
      setError("Copy failed — your browser blocked clipboard access.");
    }
  };

  const share = async (link: PaymentLink) => {
    const url = linkUrl(link.path);
    try {
      if (navigator.share) await navigator.share({ title: link.title, url });
      else await copy(link);
    } catch { /* dismissed */ }
  };

  const visible = useMemo(() => {
    if (!links) return null;
    const q = query.trim().toLowerCase();
    return links.filter((l) =>
      (showInactive || l.is_active) &&
      (!q || l.title.toLowerCase().includes(q) || l.slug.toLowerCase().includes(q)),
    );
  }, [links, query, showInactive]);

  const activeCount = links?.filter((l) => l.is_active).length ?? 0;
  const demoCollected = links?.reduce((s, l) => s + (l.collected_minor ?? 0), 0) ?? 0;
  const demoPaymentsCount = links?.reduce((s, l) => s + (l.payments_count ?? 0), 0) ?? 0;
  const hasStats = !!links?.some((l) => typeof l.collected_minor === "number");
  const previewAmount = mode === "fixed" && Number(amount) >= 1 ? Math.round(Number(amount) * 100) : null;

  return (
    <div className="grid grid-cols-1 gap-5 sm:gap-6 min-w-0">
      <PageHead
        eyebrow="Collections" title="Payment Links" demo={demo}
        sub="Create a link, share it anywhere — WhatsApp, Instagram, a printed poster — and get paid by MoMo, card or bank. No website or code needed."
      />

      <section aria-label="Payment link summary" className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <KpiCard label="Links" accent="#052E22" value={<span className="pm-num">{links === null ? "—" : links.length}</span>} sub={`${activeCount} active right now`} />
        <KpiCard label="Active" accent="#0A7C42" value={<span className="pm-num">{links === null ? "—" : activeCount}</span>} sub="Accepting payments" />
        <KpiCard
          label="Collected via links" accent="#D92D20"
          value={hasStats ? <Money minor={demoCollected} currency="GHS" className="whitespace-nowrap text-[1rem] sm:text-[1.3rem]" /> : "—"}
          sub={hasStats ? `${demoPaymentsCount} successful payments${demo ? " · demo data" : ""}` : "No successful link payments yet"}
        />
        <KpiCard label="Methods" accent="#0A7C42" value={<span className="text-[0.95rem] sm:text-[1.05rem]">MoMo · Card · Bank</span>} sub="Every link, one page" />
      </section>

      <div className="grid items-start gap-5 sm:gap-6 lg:grid-cols-[minmax(0,400px)_minmax(0,1fr)] min-w-0">
        <section className="pm-card min-w-0 p-5 sm:p-6">
          <h2 className="text-[1.05rem] font-bold text-[#0C1210]">Create a link</h2>
          <p className="mt-1 text-[0.84rem] leading-relaxed text-[#5B6B61]">Ten seconds, then share it anywhere.</p>
          <form onSubmit={create} className="mt-5 grid gap-4">
            <div>
              <label className={LABEL_CLS} htmlFor="pl-title">What is this payment for?</label>
              <input id="pl-title" className={INPUT_CLS} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. School fees — Term 1" maxLength={120} required />
            </div>
            <div>
              <label className={LABEL_CLS} htmlFor="pl-desc">Description (optional)</label>
              <textarea id="pl-desc" className={`${INPUT_CLS} resize-none`} rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Shown to the customer on the payment page" maxLength={500} />
            </div>
            <div>
              <span className={LABEL_CLS}>Amount</span>
              <div className="grid grid-cols-2 gap-2">
                {([
                  ["open", "Customer enters", "Donations, bills, scan & pay"],
                  ["fixed", "Fixed amount", "Fees, products, set prices"],
                ] as const).map(([value, label, sub]) => (
                  <button
                    key={value} type="button" onClick={() => setMode(value)} aria-pressed={mode === value}
                    className={`rounded-2xl border px-3.5 py-3 text-left text-[0.88rem] font-semibold transition cursor-pointer ${
                      mode === value
                        ? "border-[#052E22] bg-[#052E22] text-white shadow-[0_10px_24px_-12px_rgba(5,46,34,0.6)]"
                        : "border-[#DCE5DF] bg-white text-[#33413A] hover:border-[#0A7C42]"
                    }`}
                  >
                    {label}
                    <span className={`mt-0.5 block text-[0.72rem] font-normal leading-snug ${mode === value ? "text-white/70" : "text-[#7A8A80]"}`}>{sub}</span>
                  </button>
                ))}
              </div>
            </div>
            {mode === "fixed" && (
              <div>
                <label className={LABEL_CLS} htmlFor="pl-amount">Amount (GH₵)</label>
                <div className="relative">
                  <span aria-hidden="true" className="pm-num pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[0.9rem] font-bold text-[#7A8A80]">GH₵</span>
                  <input id="pl-amount" className={`${INPUT_CLS} pl-14 pm-num text-[1.05rem] font-bold`} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="250.00" inputMode="decimal" />
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {[20, 50, 100, 250].map((v) => (
                    <button key={v} type="button" onClick={() => setAmount(String(v))}
                      className="rounded-full border border-[#DCE5DF] bg-[#F7FAF8] px-3 py-1 type-mono text-[0.7rem] text-[#33413A] transition hover:border-[#0A7C42] cursor-pointer">
                      GH₵ {v}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div>
              <span className={LABEL_CLS}>Accepted methods</span>
              <div className="grid gap-2">
                {ALL_METHODS.map((m) => {
                  const meta = methodMeta(m);
                  const on = methods.includes(m);
                  return (
                    <div key={m} className={`flex items-center gap-3 rounded-2xl border px-3.5 py-2.5 transition ${on ? "border-[#DCE5DF] bg-white" : "border-[#EEF3F0] bg-[#F7FAF8] opacity-70"}`}>
                      <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-xl" style={{ background: `${meta.color}14`, color: meta.color }}>
                        <MethodIcon method={m} size={17} />
                      </span>
                      <span className="min-w-0 flex-1 text-[0.88rem] font-semibold text-[#0C1210]">{meta.label}</span>
                      <Toggle checked={on} onChange={() => toggleMethod(m)} label={`Accept ${meta.label}`} />
                    </div>
                  );
                })}
              </div>
            </div>
            <div>
              <label className={LABEL_CLS} htmlFor="pl-expiry">Expiry</label>
              <select id="pl-expiry" className={INPUT_CLS} value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                {EXPIRY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              {!demo && (
                <p className="mt-2 text-[0.76rem] leading-relaxed text-[#7A8A80]">
                  Heads up: per-link methods and expiry aren&apos;t enforced by the backend yet — live
                  links accept MoMo, card and bank with no expiry. Your choices are kept in demo mode.
                </p>
              )}
            </div>
            {formError && <Banner tone="error">{formError}</Banner>}
            {createdNote && <Banner tone="ok">{createdNote}</Banner>}
            <button type="submit" disabled={creating || !title.trim()} className={`${BTN_PRIMARY} w-full`}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
              {creating ? "Creating…" : "Create payment link"}
            </button>
          </form>

          <div className="mt-6">
            <p className="pm-label mb-2.5">Customer preview</p>
            <div className="relative overflow-hidden rounded-[20px] bg-[#052E22] p-5 text-white">
              <div aria-hidden="true" className="absolute inset-0 bg-[radial-gradient(300px_160px_at_90%_-20%,rgba(10,124,66,0.6),transparent_65%),radial-gradient(220px_140px_at_-10%_120%,rgba(217,45,32,0.35),transparent_60%)]" />
              <div className="relative">
                <p className="type-mono text-[0.58rem] uppercase tracking-[0.16em] text-white/55 flex items-center gap-2">
                  <span aria-hidden="true" className="h-[3px] w-6 rounded-full bg-[#D92D20]" />
                  {me?.merchant?.name ?? "Your business"}
                </p>
                <p className="mt-2.5 break-words text-[1.05rem] font-bold leading-snug">{title.trim() || "Your payment title"}</p>
                {description.trim() && <p className="mt-1 break-words text-[0.82rem] leading-relaxed text-white/65">{description.trim()}</p>}
                <p className="pm-num mt-4 text-[1.7rem] font-extrabold leading-none">
                  {previewAmount ? formatMoney(previewAmount, "GHS") : mode === "fixed" ? "GH₵ —" : "Any amount"}
                </p>
                <div className="mt-4 flex flex-wrap gap-1.5">
                  {methods.map((m) => (
                    <span key={m} className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-2.5 py-1 text-[0.72rem] font-medium">
                      <MethodIcon method={m} size={13} /> {methodMeta(m).short}
                    </span>
                  ))}
                  {methods.length === 0 && <span className="text-[0.78rem] text-white/60">No methods selected</span>}
                </div>
                <span className="mt-5 flex h-11 items-center justify-center rounded-full bg-white text-[0.88rem] font-bold text-[#052E22]">
                  Pay {previewAmount ? formatMoney(previewAmount, "GHS") : "now"}
                </span>
                <p className="mt-3 text-center type-mono text-[0.6rem] uppercase tracking-[0.14em] text-white/45">Secured by PrimeMarket Pay</p>
              </div>
            </div>
          </div>
        </section>

        <section className="min-w-0">
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <h2 className="text-[1.05rem] font-bold text-[#0C1210]">Your links</h2>
            <span className="ml-auto">
              <label className="flex items-center gap-2 text-[0.82rem] font-medium text-[#33413A]">
                Show off links
                <Toggle checked={showInactive} onChange={setShowInactive} label="Show deactivated links" />
              </label>
            </span>
          </div>
          <div className="mb-4 flex">
            <SearchBox value={query} onChange={setQuery} placeholder="Search links…" label="Search payment links" />
          </div>
          {error && (
            <div className="mb-4">
              <Banner tone="error" action={<button type="button" onClick={() => void load()} className={BTN_GHOST}>Retry</button>}>{error}</Banner>
            </div>
          )}
          {links === null ? (
            <div className="pm-card p-5"><Rows n={3} /></div>
          ) : visible?.length === 0 ? (
            <Empty
              title={query ? "No links match" : "No payment links yet"}
              body={query ? "Try a different search." : "Create your first link — it takes ten seconds, and you can share it immediately."}
            />
          ) : (
            <ul className="grid gap-3.5">
              {visible?.map((link) => {
                const expired = link.expires_at ? new Date(link.expires_at).getTime() < Date.now() : false;
                return (
                  <li key={link.id} className={`pm-card min-w-0 p-4 sm:p-5 ${link.is_active ? "" : "opacity-75"}`}>
                    <div className="flex flex-wrap items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="min-w-0 break-words font-bold text-[#0C1210]">{link.title}</p>
                          <Pill status={expired ? "expired" : link.is_active ? "active" : "disabled"} />
                        </div>
                        {link.description && <p className="mt-1 break-words text-[0.84rem] leading-relaxed text-[#5B6B61]">{link.description}</p>}
                        <p className="type-mono mt-1.5 break-all text-[0.72rem] text-[#7A8A80]">{linkUrl(link.path)}</p>
                      </div>
                      <div className="shrink-0 text-right">
                        <p className="pm-num text-[1.15rem] font-extrabold leading-tight text-[#052E22]">
                          {link.amount_minor === null ? "Open" : formatMoney(link.amount_minor, link.currency)}
                        </p>
                        <p className="mt-0.5 text-[0.72rem] text-[#7A8A80]">
                          {link.amount_minor === null ? "Customer enters amount" : "Fixed amount"}
                        </p>
                      </div>
                    </div>

                    <dl className="mt-4 grid grid-cols-3 gap-3 rounded-2xl bg-[#F7FAF8] px-4 py-3">
                      <div className="min-w-0">
                        <dt className="pm-label">Payments</dt>
                        <dd className="pm-num mt-1 text-[0.95rem] font-bold text-[#0C1210]">
                          {typeof link.payments_count === "number" ? link.payments_count : "—"}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="pm-label">Collected</dt>
                        <dd className="mt-1">
                          {typeof link.collected_minor === "number"
                            ? <Money minor={link.collected_minor} currency={link.currency} className="text-[0.9rem] font-bold text-[#0C1210]" />
                            : <span className="pm-num text-[0.95rem] font-bold text-[#0C1210]">—</span>}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="pm-label">Created</dt>
                        <dd className="type-mono mt-1 text-[0.74rem] text-[#33413A]">
                          {new Date(link.created_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}
                        </dd>
                      </div>
                    </dl>
                    <div className="mt-3 flex flex-wrap items-center gap-1.5">
                      {(link.methods ?? ALL_METHODS).map((m) => (
                        <span key={m} className="inline-flex items-center gap-1 rounded-full border border-[#DCE5DF] bg-white px-2 py-0.5 text-[0.7rem] font-medium" style={{ color: methodMeta(m).color }}>
                          <MethodIcon method={m} size={12} /> {methodMeta(m).short}
                        </span>
                      ))}
                      <span className="type-mono ml-1 text-[0.68rem] text-[#7A8A80]">
                        {link.expires_at
                          ? `expires ${new Date(link.expires_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`
                          : "no expiry"}
                      </span>
                    </div>

                    <div className="mt-4 flex flex-wrap gap-2">
                      <button type="button" onClick={() => void copy(link)} className={BTN_GHOST}>
                        {copied === link.id ? "Copied" : "Copy link"}
                      </button>
                      <button type="button" onClick={() => void share(link)} className={BTN_GHOST}>
                        Share
                      </button>
                      <button type="button" onClick={() => setQrFor((q) => (q === link.id ? null : link.id))} aria-expanded={qrFor === link.id} className={BTN_GHOST}>
                        QR code
                      </button>
                      <a href={link.path} target="_blank" rel="noreferrer" className={BTN_GHOST}>Open page</a>
                      <button
                        type="button" onClick={() => void toggleActive(link)} disabled={busy === link.id}
                        className={`${BTN_GHOST} ml-auto ${link.is_active ? "!border-[#D92D20]/30 text-[#B42318] hover:!border-[#D92D20]" : "!border-[#0A7C42]/40 text-[#0A7C42]"}`}
                      >
                        {busy === link.id ? "Working…" : link.is_active ? "Deactivate" : "Reactivate"}
                      </button>
                    </div>
                    {qrFor === link.id && <QrPanel link={link} />}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function QrPanel({ link }: { link: PaymentLink }) {
  const url = linkUrl(link.path);
  const png = useQrPng(url);
  return (
    <div className="mt-4 flex flex-col items-center gap-4 rounded-2xl border border-[#DCE5DF] bg-[#F7FAF8] p-4 sm:flex-row sm:p-5">
      <div className="shrink-0 rounded-2xl bg-white p-2.5 shadow-[0_10px_30px_-18px_rgba(5,46,34,0.4)]">
        <QrImage value={url} size={168} />
      </div>
      <div className="min-w-0 text-center sm:text-left">
        <p className="font-bold text-[#0C1210]">Print it. Post it. Get paid.</p>
        <p className="mt-1 text-[0.84rem] leading-relaxed text-[#5B6B61]">
          Anyone who scans this code lands on your payment page for “{link.title}”.
          The code never expires while the link is active.
        </p>
        <p className="type-mono mt-2 break-all text-[0.7rem] text-[#7A8A80]">{url}</p>
        <div className="mt-3.5 flex flex-wrap justify-center gap-2 sm:justify-start">
          {png && (
            <a href={png} download={`primemarketpay-qr-${link.slug}.png`} className={BTN_PRIMARY}>Download PNG</a>
          )}
          <a href={url} target="_blank" rel="noreferrer" className={BTN_GHOST}>Preview the page</a>
        </div>
      </div>
    </div>
  );
}
