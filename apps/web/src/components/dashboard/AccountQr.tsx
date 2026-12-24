"use client";

import { useCallback, useEffect, useState, useRef } from "react";
import Link from "next/link";
import { api, ApiError, formatMoney } from "@/lib/api";
import { QrImage, useQrPng } from "@/components/dashboard/QrCode";
import { useMe, useDemo } from "@/components/dashboard/Shell";
import { demoPaymentLinks } from "@/lib/demo";

/**
 * "Your QR code" — the merchant's counter card, on the Account page.
 *
 * The code points at one of the merchant's payment links (their
 * first active link by default; any active link can be chosen).
 * A merchant with no links yet gets one created in place — an
 * open-amount link named after the business, which is exactly the
 * scan-and-pay case. Everything here rides the payment-links API;
 * this card holds no state of its own beyond the selection.
 */

interface PaymentLink {
  id: string;
  slug: string;
  title: string;
  amount_minor: number | null;
  currency: string;
  is_active: boolean;
  path: string;
}

/* Ledger v2: the QR panel is the page's only boxed element — a
   tinted borderless panel, no card border, no shadow. */
const PANEL = "pm-card p-5 sm:p-6 min-w-0";

export function AccountQr({ businessName }: { businessName: string }) {
  const me = useMe();
  const demo = useDemo();
  const loadGen = useRef(0);
  const [links, setLinks] = useState<PaymentLink[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    if (demo) {
      const active = demoPaymentLinks().filter((l) => l.is_active);
      setLinks(active);
      setSelectedId((cur) => cur ?? active[0]?.id ?? null);
      setError(null);
      return;
    }
    const gen = ++loadGen.current;
    try {
      const res = await api<{ data: PaymentLink[] }>("/me/payment_links");
      if (gen !== loadGen.current) return;
      const active = res.data.filter((l) => l.is_active);
      setLinks(active);
      setSelectedId((cur) => cur ?? active[0]?.id ?? null);
      setError(null);
    } catch (e) {
      if (gen !== loadGen.current) return;
      setError(e instanceof ApiError ? e.message : "Could not load your payment links.");
      setLinks([]);
    }
  }, [demo]);

  /* Don't fire until /me has answered — a call fired while the
     Shell is still deciding demo vs live can resolve after the
     demo data lands and wipe it out. */
  useEffect(() => {
    if (me) void load();
  }, [load, me]);

  const selected = links?.find((l) => l.id === selectedId) ?? links?.[0] ?? null;
  const url = selected && typeof window !== "undefined" ? `${window.location.origin}${selected.path}` : "";
  const png = useQrPng(url || null);

  const createDefault = async () => {
    setCreating(true);
    setError(null);
    if (demo) {
      const slug = businessName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "pay";
      const created: PaymentLink = {
        id: `paylink_demo_${Date.now()}`, slug, title: businessName,
        amount_minor: null, currency: "GHS", is_active: true,
        path: `/pay/${slug}`,
      };
      setLinks([created]);
      setSelectedId(created.id);
      setCreating(false);
      return;
    }
    try {
      const created = await api<PaymentLink>("/me/payment_links", {
        method: "POST",
        body: JSON.stringify({ title: businessName, amount_minor: null }),
      });
      setLinks([created]);
      setSelectedId(created.id);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not create your QR payment link.");
    } finally {
      setCreating(false);
    }
  };

  const copy = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("Copy failed — your browser blocked clipboard access.");
    }
  };

  return (
    <section className={PANEL}>
      <p className="pm-label">Counter card</p>
      <h2 className="mt-1 mb-4 text-[1.05rem] font-bold text-[#0C1210]">Your QR code</h2>
      {links === null ? (
        <div className="grid h-[180px] place-items-center rounded-2xl bg-[#F4F7F5] animate-pulse" aria-label="Loading QR code"><span className="type-mono text-[0.62rem] uppercase tracking-[0.14em] text-[#7A8A80]">Loading QR</span></div>
      ) : selected ? (
        <div className="flex flex-col sm:flex-row gap-5">
          <div className="mx-auto shrink-0 self-start rounded-[20px] border border-[#DCE5DF] bg-white p-3 shadow-[0_14px_36px_-20px_rgba(5,46,34,0.45)] sm:mx-0">
            <QrImage value={url} size={188} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[0.9rem] leading-relaxed text-[#5B6B61]">
              Customers scan this code and pay you by MoMo, card or bank — no app, no typing.
              Print it for your counter, table or delivery bike.
            </p>
            {links.length > 1 && (
              <div className="mt-4">
                <label className="pm-label mb-1.5 block" htmlFor="qr-link-select">
                  Code points to
                </label>
                <select
                  id="qr-link-select"
                  value={selected.id}
                  onChange={(e) => setSelectedId(e.target.value)}
                  className="w-full max-w-sm rounded-xl border border-[#DCE5DF] bg-white px-3.5 py-2.5 text-sm text-[#0C1210] outline-none transition focus:border-[#0A7C42] focus:ring-2 focus:ring-[#0A7C42]/20"
                >
                  {links.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.title} — {l.amount_minor === null ? "any amount" : formatMoney(l.amount_minor, l.currency)}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <p className="type-mono mt-3 break-all text-[0.72rem] text-[#7A8A80]">{url}</p>
            <div className="flex flex-wrap gap-2 mt-4">
              {png && (
                <a href={png} download={`primemarketpay-qr-${selected.slug}.png`} className="inline-flex h-10 items-center justify-center gap-2 rounded-full bg-[#D92D20] px-4 text-[0.84rem] font-semibold text-white shadow-[0_10px_24px_rgba(217,45,32,0.25)] transition hover:bg-[#B42318] active:scale-[0.98]">
                  Download PNG
                </a>
              )}
              <button onClick={() => void copy()} className="inline-flex h-10 items-center justify-center gap-2 rounded-full border border-[#DCE5DF] bg-white px-4 text-[0.84rem] font-semibold text-[#0C1210] transition hover:border-[#0A7C42] active:scale-[0.98] cursor-pointer">
                {copied ? "Copied!" : "Copy link"}
              </button>
              <Link href="/dashboard/payment-links" className="inline-flex h-10 items-center justify-center gap-2 rounded-full border border-[#DCE5DF] bg-white px-4 text-[0.84rem] font-semibold text-[#0C1210] transition hover:border-[#0A7C42] active:scale-[0.98] cursor-pointer">
                Manage payment links
              </Link>
            </div>
          </div>
        </div>
      ) : (
        <div>
          <p className="text-[0.9rem] leading-relaxed text-[#5B6B61]">
            You don&apos;t have a payment link yet. Create your QR link now — customers scan it,
            enter any amount, and pay by mobile money.
          </p>
          <button onClick={() => void createDefault()} disabled={creating} className="mt-4 inline-flex h-11 items-center justify-center gap-2 rounded-full bg-[#D92D20] px-5 text-[0.88rem] font-semibold text-white shadow-[0_10px_24px_rgba(217,45,32,0.25)] transition hover:bg-[#B42318] active:scale-[0.98] disabled:opacity-50 cursor-pointer">
            {creating ? "Creating…" : "Create my QR payment link"}
          </button>
        </div>
      )}
      {error && <p className="mt-3 rounded-2xl border border-[#D92D20]/35 bg-[#D92D20]/[0.06] px-4 py-3 text-[0.86rem] text-[#B42318]">{error}</p>}
    </section>
  );
}
