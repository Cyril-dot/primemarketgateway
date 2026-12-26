"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bank,
  BookOpen,
  Check,
  Code as CodeIcon,
  Copy,
  CreditCard,
  DeviceMobile,
  Flask,
  Key,
  LinkSimple,
  List,
  LockKey,
  MagnifyingGlass,
  Receipt,
  ShieldCheck,
  Wallet,
  Warning,
  X,
  type Icon,
} from "@phosphor-icons/react";
import { Mark } from "@/components/ui/Mark";

/**
 * PrimeMarket Pay documentation shell (v7).
 *
 * Docs pattern in PrimeMarket red + green: sticky header with
 * honest client-side search over the pages/sections that actually
 * exist, grouped sidebar, an auto-built "On this page" rail (reads
 * the rendered h2/h3 ids, so it can never drift from the content),
 * dark deep-green code panels with copy buttons and language tabs,
 * and prev/next paging at the foot of every page.
 *
 * All copy lives in the page files; this file owns the look and the
 * prose primitives they compose with. Primitive props are backward
 * compatible with the previous shell.
 */

type NavLink = { label: string; href: string; blurb: string };
type NavSection = { title: string; links: NavLink[] };

const SECTIONS: NavSection[] = [
  {
    title: "Getting started",
    links: [
      { label: "Introduction", href: "/docs", blurb: "Quickstart, payment lifecycle, live build check" },
      { label: "Authentication", href: "/docs/authentication", blurb: "API keys, test and live modes, idempotency" },
      { label: "Integration guide", href: "/docs/integration", blurb: "Ordered flow, first-time OTP, Node sample, live preview" },
    ],
  },
  {
    title: "Core",
    links: [
      { label: "Payments", href: "/docs/payments", blurb: "Payment intents, checkout, payouts, refunds" },
      { label: "Webhooks", href: "/docs/webhooks", blurb: "Events, signature verification, retries" },
      { label: "Errors", href: "/docs/errors", blurb: "Every error code and what to tell the customer" },
    ],
  },
  {
    title: "Going live",
    links: [
      { label: "Testing scenarios", href: "/docs/testing", blurb: "Mock test triggers, walkthrough, go-live checklist" },
    ],
  },
];

const ORDER: NavLink[] = SECTIONS.flatMap((s) => s.links);

/** Search index: only pages and in-page sections that really exist. */
const SEARCH_INDEX: { label: string; href: string; section: string; keywords: string }[] = [
  ...ORDER.map((l) => ({ label: l.label, href: l.href, section: "Docs", keywords: l.blurb })),
  { label: "Take a payment in five minutes", href: "/docs#quickstart", section: "Introduction", keywords: "quickstart curl create payment intent checkout_url" },
  { label: "Check the live build", href: "/docs#version", section: "Introduction", keywords: "version commit deploy degraded health" },
  { label: "How a payment moves", href: "/docs#model", section: "Introduction", keywords: "status created processing succeeded failed unknown lifecycle" },
  { label: "Test and live keys", href: "/docs/authentication#modes", section: "Authentication", keywords: "sk_test sk_live publishable secret key mode" },
  { label: "Idempotency", href: "/docs/authentication#idempotency", section: "Authentication", keywords: "Idempotency-Key replay 409 double charge" },
  { label: "Rotating a key", href: "/docs/authentication#rotation", section: "Authentication", keywords: "rotate revoke leaked secret" },
  { label: "First-time payment OTP", href: "/docs/integration#otp", section: "Integration", keywords: "otp sms code first payment submit_otp validate pin prompt" },
  { label: "Live preview test", href: "/preview", section: "Integration", keywords: "preview test live key GH₵5 prompt otp receipt" },
  { label: "Full Node sample", href: "/docs/integration#sample", section: "Integration", keywords: "node fetch sample deposit webhook handler code" },
  { label: "Create a payment intent", href: "/docs/payments#create", section: "Payments", keywords: "POST payment_intents amount pesewas reference method" },
  { label: "Ghana mobile money", href: "/docs/payments#ghana-example", section: "Payments", keywords: "MTN Telecel AirtelTigo MoMo prompt GHS" },
  { label: "Handling next_action", href: "/docs/payments#next-action", section: "Payments", keywords: "await_prompt redirect submit_otp submit_pin" },
  { label: "Direct checkout — client secret", href: "/docs/payments#checkout", section: "Payments", keywords: "checkout client secret cs momo prompt consent" },
  { label: "Payouts and withdrawals", href: "/docs/payments#payouts", section: "Payments", keywords: "payout account move disburse withdrawal commission" },
  { label: "Refunds", href: "/docs/payments#refunds", section: "Payments", keywords: "refund request status provider_ref" },
  { label: "Verify webhook signatures", href: "/docs/webhooks#verify", section: "Webhooks", keywords: "HMAC signature whsec raw body timestamp replay" },
  { label: "Webhook retries", href: "/docs/webhooks#retries", section: "Webhooks", keywords: "retry schedule dead letter delivery" },
  { label: "Webhook events", href: "/docs/webhooks#events", section: "Webhooks", keywords: "payment_intent.succeeded payment_intent.failed event types" },
  { label: "Payment failure codes", href: "/docs/errors#payment", section: "Errors", keywords: "insufficient_funds customer_declined timeout invalid_number" },
  { label: "Request error codes", href: "/docs/errors#request", section: "Errors", keywords: "400 401 402 403 409 410 429 500 502 503 status codes" },
  { label: "The unknown status", href: "/docs/errors#unknown", section: "Errors", keywords: "unknown timeout never re-charge double debit" },
  { label: "Mock test triggers", href: "/docs/testing#triggers", section: "Testing", keywords: "reference fail timeout pending reject insufficient test mode" },
  { label: "Before you go live", href: "/docs/testing#checklist", section: "Testing", keywords: "checklist go live production test payment" },
];

function DocsSearch() {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [focused, setFocused] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return SEARCH_INDEX.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.section.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q),
    ).slice(0, 8);
  }, [query]);

  useEffect(() => setHighlight(0), [query]);

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setFocused(false);
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  const open = focused && query.trim().length > 0;

  function go(href: string) {
    setQuery("");
    setFocused(false);
    router.push(href);
  }

  return (
    <div ref={boxRef} className="relative w-full">
      <MagnifyingGlass
        size={16}
        weight="bold"
        aria-hidden
        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#7a8a80]"
      />
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onFocus={() => setFocused(true)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setQuery("");
            setFocused(false);
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setHighlight((h) => Math.min(h + 1, results.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setHighlight((h) => Math.max(h - 1, 0));
          } else if (e.key === "Enter" && results[highlight]) {
            go(results[highlight].href);
          }
        }}
        type="search"
        role="combobox"
        aria-expanded={open}
        aria-label="Search the documentation"
        placeholder="Search docs"
        className="h-10 w-full rounded-full border border-[#dce5df] bg-[#f4f8f5] pl-9 pr-9 text-[0.88rem] text-[#0C1210] placeholder:text-[#7a8a80] outline-none transition focus:border-[#0A7C42] focus:bg-white focus:ring-4 focus:ring-[#0A7C42]/10 [&::-webkit-search-cancel-button]:hidden"
      />
      {query && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => setQuery("")}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-1 text-[#7a8a80] transition hover:bg-[#e7f0ea] hover:text-[#052E22]"
        >
          <X size={13} weight="bold" aria-hidden />
        </button>
      )}
      {open && (
        <div className="absolute left-0 right-0 top-[calc(100%+8px)] z-50 overflow-hidden rounded-2xl border border-[#dce5df] bg-white shadow-[0_24px_60px_-16px_rgba(5,46,34,0.35)]">
          {results.length === 0 ? (
            <p className="px-4 py-4 text-[0.88rem] text-[#4b5563]">
              No doc page matches “{query.trim()}”. Try “payments”, “webhooks”, “errors” or “testing”.
            </p>
          ) : (
            <ul role="listbox" aria-label="Search results" className="max-h-[min(60dvh,420px)] overflow-y-auto py-1.5">
              {results.map((r, i) => (
                <li key={r.href + r.label}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={i === highlight}
                    onMouseEnter={() => setHighlight(i)}
                    onClick={() => go(r.href)}
                    className={`flex w-full items-baseline gap-3 px-4 py-2.5 text-left transition ${
                      i === highlight ? "bg-[#eef6f1]" : "bg-white"
                    }`}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[0.9rem] font-semibold text-[#052E22]">{r.label}</span>
                      <span className="block truncate text-[0.78rem] text-[#6b7280]">{r.keywords}</span>
                    </span>
                    <span className="type-mono shrink-0 text-[0.62rem] uppercase tracking-[0.12em] text-[#0A7C42]">
                      {r.section}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="border-t border-[#eef2ef] bg-[#f8fbf9] px-4 py-2 text-[0.72rem] text-[#7a8a80]">
            Searches these documentation pages and their sections.
          </p>
        </div>
      )}
    </div>
  );
}

type Heading = { id: string; text: string; level: 2 | 3 };

function OnThisPage({ pathname }: { pathname: string }) {
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [active, setActive] = useState<string>("");

  useEffect(() => {
    const els = Array.from(
      document.querySelectorAll<HTMLElement>("#docs-main h2[id], #docs-main h3[id]"),
    );
    const found = els.map((el) => ({
      id: el.id,
      text: (el.textContent ?? el.id).replace(/#$/, "").trim(),
      level: (el.tagName === "H3" ? 3 : 2) as 2 | 3,
    }));
    setHeadings(found);
    setActive(found[0]?.id ?? "");

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) setActive(entry.target.id);
        }
      },
      { rootMargin: "-80px 0px -70% 0px" },
    );
    els.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [pathname]);

  if (headings.length < 2) return null;

  return (
    <aside className="hidden xl:block">
      <div className="sticky top-[88px] max-h-[calc(100dvh-112px)] overflow-y-auto pb-10 pr-1">
        <p className="type-mono mb-3 text-[0.64rem] uppercase tracking-[0.16em] text-[#7a8a80]">
          On this page
        </p>
        <ul className="border-l border-[#e2eae4]">
          {headings.map((h) => (
            <li key={h.id}>
              <a
                href={`#${h.id}`}
                aria-current={active === h.id ? "location" : undefined}
                className={`-ml-px block border-l-2 py-1 text-[0.82rem] leading-snug transition ${
                  h.level === 3 ? "pl-6" : "pl-3.5"
                } ${
                  active === h.id
                    ? "border-[#D92D20] font-semibold text-[#052E22]"
                    : "border-transparent text-[#5b6b60] hover:border-[#0A7C42]/40 hover:text-[#052E22]"
                }`}
              >
                {h.text}
              </a>
            </li>
          ))}
        </ul>
        <div className="mt-7 rounded-2xl border border-[#dce5df] bg-[#f4f8f5] p-4">
          <p className="text-[0.84rem] font-semibold text-[#052E22]">Need your keys?</p>
          <p className="mt-1 text-[0.8rem] leading-relaxed text-[#5b6b60]">
            Keys are issued from Developers once your merchant application is approved. While it is pending, the dashboard is blocked.
          </p>
          <Link
            href="/dashboard/developers"
            className="mt-3 inline-flex items-center gap-1.5 text-[0.83rem] font-semibold text-[#D92D20] hover:underline"
          >
            Open Developers <ArrowUpRight size={14} weight="bold" aria-hidden />
          </Link>
        </div>
      </div>
    </aside>
  );
}

export function DocsChrome({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  const idx = ORDER.findIndex((l) => l.href === pathname);
  const prev = idx > 0 ? ORDER[idx - 1] : null;
  const next = idx >= 0 && idx < ORDER.length - 1 ? ORDER[idx + 1] : null;

  return (
    <div className="min-h-[100dvh] bg-white text-[#0C1210]">
      {/* ---- header ---- */}
      <header className="sticky top-0 z-50 border-b border-[#e2eae4] bg-white/95 backdrop-blur-md">
        <div className="mx-auto flex h-[64px] max-w-[1440px] items-center gap-3 px-4 sm:gap-5 sm:px-6">
          <Link href="/" className="flex shrink-0 items-center gap-2.5" aria-label="PrimeMarket Pay home">
            <Mark size={32} />
            <span className="hidden text-[1.02rem] font-extrabold tracking-tight min-[420px]:block">
              Prime<span className="text-[#0A7C42]">Market</span> Pay
            </span>
            <span className="type-mono rounded-full bg-[#052E22] px-2.5 py-1 text-[0.64rem] font-semibold uppercase tracking-[0.14em] text-white">
              Docs
            </span>
          </Link>

          <div className="mx-auto hidden w-full max-w-[440px] md:block">
            <DocsSearch />
          </div>

          <nav className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2" aria-label="Docs header">
            <Link
              href="/dashboard"
              className="hidden rounded-full px-3.5 py-2 text-[0.88rem] font-semibold text-[#374151] transition hover:bg-[#f0f5f1] hover:text-[#052E22] sm:block"
            >
              Dashboard
            </Link>
            <Link
              href="/register"
              className="hidden items-center gap-1.5 rounded-full bg-[#D92D20] px-4 py-2 text-[0.88rem] font-semibold text-white shadow-[0_8px_20px_-8px_rgba(217,45,32,0.7)] transition hover:bg-[#b42318] active:scale-[0.98] sm:inline-flex"
            >
              Get API keys <ArrowRight size={15} weight="bold" aria-hidden />
            </Link>
            <button
              type="button"
              onClick={() => setOpen(!open)}
              aria-expanded={open}
              aria-controls="docs-sidebar"
              className="inline-flex items-center gap-1.5 rounded-full border border-[#dce5df] px-3.5 py-2 text-[0.85rem] font-semibold text-[#052E22] transition hover:bg-[#f0f5f1] lg:hidden"
            >
              {open ? <X size={16} weight="bold" aria-hidden /> : <List size={16} weight="bold" aria-hidden />}
              Contents
            </button>
          </nav>
        </div>
        <div className="border-t border-[#eef2ef] px-4 py-2.5 md:hidden">
          <DocsSearch />
        </div>
        <div aria-hidden className="h-[3px] bg-gradient-to-r from-[#052E22] via-[#0A7C42] to-[#D92D20]" />
      </header>

      <div className="mx-auto grid max-w-[1440px] px-4 sm:px-6 lg:grid-cols-[248px_minmax(0,1fr)] lg:gap-10 xl:grid-cols-[248px_minmax(0,1fr)_216px] xl:gap-12">
        {/* ---- sidebar ---- */}
        <nav
          id="docs-sidebar"
          aria-label="Documentation"
          className={`${open ? "block" : "hidden"} border-b border-[#eef2ef] py-6 lg:sticky lg:top-[67px] lg:block lg:h-[calc(100dvh-67px)] lg:overflow-y-auto lg:border-b-0 lg:py-9 lg:pr-2`}
        >
          {SECTIONS.map((s) => (
            <div key={s.title} className="mb-7">
              <h2 className="type-mono mb-2.5 px-3 text-[0.64rem] uppercase tracking-[0.16em] text-[#7a8a80]">
                {s.title}
              </h2>
              <ul className="grid gap-0.5">
                {s.links.map((l) => {
                  const active = pathname === l.href;
                  return (
                    <li key={l.href}>
                      <Link
                        href={l.href}
                        onClick={() => setOpen(false)}
                        aria-current={active ? "page" : undefined}
                        className={`group relative block rounded-xl px-3 py-2 transition ${
                          active ? "bg-[#eef6f1]" : "hover:bg-[#f6f9f7]"
                        }`}
                      >
                        <span
                          aria-hidden
                          className={`absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-full transition ${
                            active ? "bg-[#D92D20]" : "bg-transparent group-hover:bg-[#0A7C42]/35"
                          }`}
                        />
                        <span
                          className={`block text-[0.9rem] leading-snug ${
                            active ? "font-bold text-[#052E22]" : "font-medium text-[#374151] group-hover:text-[#052E22]"
                          }`}
                        >
                          {l.label}
                        </span>
                        <span className="mt-0.5 hidden text-[0.74rem] leading-snug text-[#7a8a80] lg:block">
                          {l.blurb}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}

          <div className="rounded-2xl bg-[#052E22] p-4 text-white">
            <p className="flex items-center gap-2 text-[0.86rem] font-bold">
              <ShieldCheck size={17} weight="bold" aria-hidden className="text-[#6CE9A6]" />
              Amounts are pesewas
            </p>
            <p className="mt-1.5 text-[0.79rem] leading-relaxed text-white/75">
              GH₵250.00 is <code className="type-mono text-[#6CE9A6]">25000</code>, never{" "}
              <code className="type-mono text-[#6CE9A6]">250.00</code>. Decimals return a 400.
            </p>
          </div>
        </nav>

        {/* ---- content ---- */}
        <main id="docs-main" className="min-w-0 py-8 pb-16 sm:py-11">
          {children}

          {(prev || next) && (
            <nav aria-label="More documentation" className="mt-16 grid gap-3 border-t border-[#e2eae4] pt-8 sm:grid-cols-2">
              {prev ? (
                <Link
                  href={prev.href}
                  className="group rounded-2xl border border-[#dce5df] p-4 transition hover:border-[#0A7C42]/50 hover:bg-[#f6fbf8]"
                >
                  <span className="flex items-center gap-1.5 text-[0.74rem] font-semibold uppercase tracking-[0.1em] text-[#7a8a80]">
                    <ArrowLeft size={13} weight="bold" aria-hidden /> Previous
                  </span>
                  <span className="mt-1.5 block font-bold text-[#052E22]">{prev.label}</span>
                  <span className="mt-0.5 block text-[0.82rem] text-[#5b6b60]">{prev.blurb}</span>
                </Link>
              ) : (
                <span aria-hidden className="hidden sm:block" />
              )}
              {next && (
                <Link
                  href={next.href}
                  className="group rounded-2xl border border-[#dce5df] p-4 text-right transition hover:border-[#D92D20]/40 hover:bg-[#fff8f7]"
                >
                  <span className="flex items-center justify-end gap-1.5 text-[0.74rem] font-semibold uppercase tracking-[0.1em] text-[#7a8a80]">
                    Next <ArrowRight size={13} weight="bold" aria-hidden />
                  </span>
                  <span className="mt-1.5 block font-bold text-[#052E22]">{next.label}</span>
                  <span className="mt-0.5 block text-[0.82rem] text-[#5b6b60]">{next.blurb}</span>
                </Link>
              )}
            </nav>
          )}

          <footer className="mt-10 flex flex-wrap items-center gap-x-5 gap-y-2 text-[0.79rem] text-[#7a8a80]">
            <span>
              PrimeMarket Pay API <code className="type-mono text-[#0A7C42]">/v1</code> · 
              <code className="type-mono">primemarketgateway.onrender.com</code>
            </span>
            <Link href="/" className="font-semibold text-[#374151] hover:text-[#D92D20]">Home</Link>
            <Link href="/dashboard/developers" className="font-semibold text-[#374151] hover:text-[#D92D20]">Developers</Link>
            <Link href="/docs/testing#checklist" className="font-semibold text-[#374151] hover:text-[#D92D20]">Go-live checklist</Link>
          </footer>
        </main>

        <div className="py-11">
          <OnThisPage pathname={pathname} />
        </div>
      </div>
    </div>
  );
}

/* ---------------- prose primitives ---------------- */

export function Eyebrow({ children }: { children: React.ReactNode }) {
  return (
    <p className="type-mono mb-3 flex items-center gap-2 text-[0.68rem] font-semibold uppercase tracking-[0.18em] text-[#D92D20]">
      <span aria-hidden className="h-[2px] w-7 rounded-full bg-[#D92D20]" />
      {children}
    </p>
  );
}

export function H1({ children }: { children: React.ReactNode }) {
  return (
    <h1 className="type-display mb-4 text-[2.15rem] leading-[1.08] text-[#052E22] sm:text-[2.6rem]">
      {children}
    </h1>
  );
}

export function Lead({ children }: { children: React.ReactNode }) {
  return <p className="mb-6 max-w-[66ch] text-[1.08rem] leading-[1.65] text-[#374151]">{children}</p>;
}

export function H2({ children, id }: { children: React.ReactNode; id?: string }) {
  return (
    <h2
      id={id}
      className="type-heading group mt-14 mb-3 scroll-mt-36 text-[1.45rem] leading-[1.25] text-[#052E22] first:mt-0"
    >
      {id ? (
        <a href={`#${id}`} className="inline-flex items-baseline gap-2">
          {children}
          <span aria-hidden className="text-[0.9rem] font-bold text-[#D92D20] opacity-0 transition group-hover:opacity-100">
            #
          </span>
        </a>
      ) : (
        children
      )}
    </h2>
  );
}

export function H3({ children, id }: { children: React.ReactNode; id?: string }) {
  return (
    <h3 id={id} className="type-heading mt-9 mb-2 scroll-mt-36 text-[1.08rem] text-[#052E22]">
      {children}
    </h3>
  );
}

export function P({ children }: { children: React.ReactNode }) {
  return <p className="mb-4 max-w-[68ch] text-[1rem] leading-[1.72] text-[#374151]">{children}</p>;
}

export function Code({ children }: { children: React.ReactNode }) {
  return (
    <code className="type-mono rounded-md border border-[#dce5df] bg-[#f0f6f2] px-1.5 py-0.5 text-[0.84em] font-medium text-[#052E22]">
      {children}
    </code>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={copied ? "Copied" : "Copy code"}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1800);
        } catch {
          setCopied(false);
        }
      }}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[0.72rem] font-semibold text-white/70 transition hover:bg-white/10 hover:text-white active:scale-[0.97]"
    >
      {copied ? (
        <Check size={13} weight="bold" aria-hidden className="text-[#6CE9A6]" />
      ) : (
        <Copy size={13} weight="bold" aria-hidden />
      )}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

/** Dark deep-green code panel with a labelled header and copy button. */
export function Pre({ children, label }: { children: string; label?: string }) {
  return (
    <figure className="my-5 overflow-hidden rounded-2xl bg-[#052E22] shadow-[0_18px_40px_-20px_rgba(5,46,34,0.55)] ring-1 ring-[#052E22]">
      <figcaption className="flex items-center gap-3 border-b border-white/10 bg-white/[0.04] py-1.5 pl-4 pr-2">
        <span aria-hidden className="flex gap-1.5">
          <span className="h-2 w-2 rounded-full bg-[#D92D20]" />
          <span className="h-2 w-2 rounded-full bg-[#0A7C42]" />
          <span className="h-2 w-2 rounded-full bg-white/25" />
        </span>
        <span className="type-mono min-w-0 flex-1 truncate text-[0.7rem] uppercase tracking-[0.12em] text-white/60">
          {label ?? "Code"}
        </span>
        <CopyButton text={children} />
      </figcaption>
      <pre className="type-mono overflow-x-auto p-4 text-[0.79rem] leading-[1.75] text-[#d9f2e2] sm:p-5">
        {children}
      </pre>
    </figure>
  );
}

/** Code panel with language tabs. Tabs only where real examples exist. */
export function CodeTabs({
  tabs,
  label,
}: {
  tabs: { label: string; code: string }[];
  label?: string;
}) {
  const [active, setActive] = useState(0);
  const current = tabs[Math.min(active, tabs.length - 1)];
  return (
    <figure className="my-5 overflow-hidden rounded-2xl bg-[#052E22] shadow-[0_18px_40px_-20px_rgba(5,46,34,0.55)] ring-1 ring-[#052E22]">
      <figcaption className="flex flex-wrap items-center gap-2 border-b border-white/10 bg-white/[0.04] py-1.5 pl-3 pr-2">
        <div role="tablist" aria-label={label ?? "Code examples"} className="flex flex-wrap gap-1">
          {tabs.map((t, i) => (
            <button
              key={t.label}
              type="button"
              role="tab"
              aria-selected={i === active}
              onClick={() => setActive(i)}
              className={`type-mono rounded-full px-3 py-1 text-[0.72rem] font-semibold transition ${
                i === active ? "bg-[#D92D20] text-white" : "text-white/60 hover:bg-white/10 hover:text-white"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        {label && (
          <span className="type-mono hidden min-w-0 flex-1 truncate text-[0.7rem] uppercase tracking-[0.12em] text-white/45 sm:block">
            {label}
          </span>
        )}
        <span className="ml-auto">
          <CopyButton text={current.code} />
        </span>
      </figcaption>
      <pre className="type-mono overflow-x-auto p-4 text-[0.79rem] leading-[1.75] text-[#d9f2e2] sm:p-5">
        {current.code}
      </pre>
    </figure>
  );
}

/**
 * Callouts: mint for information, amber for caution, red tint for the
 * mistakes that cost money. Title carries an icon so tone survives
 * scanning at phone size.
 */
export function Note({
  tone = "info",
  title,
  children,
}: {
  tone?: "info" | "warn" | "danger";
  title?: string;
  children: React.ReactNode;
}) {
  const tones = {
    info: "border-[#bfe3cf] bg-[#f0f8f3] text-[#173d2c]",
    warn: "border-[#f3d9a4] bg-[#fffaf0] text-[#5c4310]",
    danger: "border-[#f6c6c1] bg-[#fff5f4] text-[#6b1a14]",
  };
  const iconTone = { info: "text-[#0A7C42]", warn: "text-[#b7791f]", danger: "text-[#D92D20]" };
  const NoteIcon = tone === "info" ? ShieldCheck : Warning;
  return (
    <div className={`my-5 max-w-[72ch] rounded-2xl border p-4 sm:p-5 ${tones[tone]}`}>
      {title && (
        <p className="mb-1.5 flex items-center gap-2 text-[0.95rem] font-bold">
          <NoteIcon size={17} weight="bold" aria-hidden className={iconTone[tone]} />
          {title}
        </p>
      )}
      <div className="text-[0.93rem] leading-[1.68]">{children}</div>
    </div>
  );
}

export function Table({ head, rows }: { head: string[]; rows: React.ReactNode[][] }) {
  // Fixed layout with weighted columns: the first column usually
  // carries a code/endpoint, the last carries the explanation.
  // Nothing scrolls sideways or clips at 320px.
  const widths: Record<number, number[]> = {
    2: [38, 62],
    3: [36, 22, 42],
    4: [24, 15, 15, 46],
  };
  const cols = widths[head.length] ?? head.map(() => 100 / head.length);
  return (
    <div className="my-5 overflow-x-auto rounded-2xl border border-[#dce5df] shadow-[0_10px_30px_-22px_rgba(5,46,34,0.45)]">
      <table style={{ tableLayout: "fixed" }} className="w-full border-collapse text-left [&_code]:[overflow-wrap:anywhere]">
        <colgroup>
          {cols.map((w, i) => (
            <col key={i} style={{ width: `${w}%` }} />
          ))}
        </colgroup>
        <thead>
          <tr className="border-b border-[#dce5df] bg-[#f0f6f2]">
            {head.map((h) => (
              <th
                key={h}
                scope="col"
                className="type-mono px-3 py-3 text-[0.64rem] sm:px-4 font-semibold uppercase tracking-[0.13em] text-[#41604e]"
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr
              key={i}
              className={`align-top transition hover:bg-[#f6fbf8] ${i % 2 ? "bg-[#fbfdfc]" : "bg-white"} ${
                i < rows.length - 1 ? "border-b border-[#eef2ef]" : ""
              }`}
            >
              {r.map((cell, j) => (
                <td key={j} className="px-3 py-3 text-[0.86rem] leading-relaxed text-[#374151] [overflow-wrap:break-word] sm:px-4 sm:text-[0.89rem]">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Method + path, the way every API reference should open an endpoint. */
export function Endpoint({
  method,
  path,
  auth,
}: {
  method: string;
  path: string;
  auth?: string;
}) {
  const tone: Record<string, string> = {
    GET: "bg-[#0A7C42] text-white",
    POST: "bg-[#D92D20] text-white",
    DELETE: "bg-[#7a1f18] text-white",
    PUT: "bg-[#052E22] text-white",
    PATCH: "bg-[#052E22] text-white",
  };
  return (
    <div className="my-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border border-[#dce5df] bg-[#f8fbf9] px-3.5 py-3">
      <span
        className={`type-mono shrink-0 rounded-lg px-2.5 py-1 text-[0.72rem] font-bold tracking-wide ${
          tone[method] ?? "bg-[#052E22] text-white"
        }`}
      >
        {method}
      </span>
      <code className="type-mono min-w-0 break-all text-[0.88rem] font-medium text-[#052E22]">{path}</code>
      {auth && (
        <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full bg-white px-2.5 py-1 text-[0.72rem] font-semibold text-[#5b6b60] ring-1 ring-[#dce5df]">
          <LockKey size={12} weight="bold" aria-hidden className="text-[#0A7C42]" />
          {auth}
        </span>
      )}
    </div>
  );
}

/** Status pill for lifecycle / HTTP states in tables and prose. */
export function Pill({
  tone = "neutral",
  children,
}: {
  tone?: "green" | "red" | "amber" | "neutral" | "dark";
  children: React.ReactNode;
}) {
  const tones = {
    green: "bg-[#e2f4e9] text-[#065f33] ring-[#bfe3cf]",
    red: "bg-[#fdeceb] text-[#a31d13] ring-[#f6c6c1]",
    amber: "bg-[#fdf3e0] text-[#8a5a10] ring-[#f3d9a4]",
    neutral: "bg-[#f0f4f1] text-[#4b5563] ring-[#dce5df]",
    dark: "bg-[#052E22] text-white ring-[#052E22]",
  };
  return (
    <span
      className={`type-mono inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[0.72rem] font-semibold ring-1 ${tones[tone]}`}
    >
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current opacity-70" />
      {children}
    </span>
  );
}

const CARD_ICONS: Record<string, Icon> = {
  checkout: DeviceMobile,
  links: LinkSimple,
  payouts: Wallet,
  webhooks: Receipt,
  keys: Key,
  card: CreditCard,
  bank: Bank,
  code: CodeIcon,
  book: BookOpen,
  flask: Flask,
  shield: ShieldCheck,
};

/** Product / guide card for the docs home grid. */
export function DocCard({
  icon,
  title,
  body,
  href,
  cta,
  badge,
}: {
  icon: keyof typeof CARD_ICONS;
  title: string;
  body: string;
  href: string;
  cta: string;
  badge?: string;
}) {
  const CardIcon = CARD_ICONS[icon] ?? BookOpen;
  return (
    <Link
      href={href}
      className="group relative flex flex-col overflow-hidden rounded-3xl border border-[#dce5df] bg-white p-5 transition duration-200 hover:-translate-y-0.5 hover:border-[#0A7C42]/45 hover:shadow-[0_22px_44px_-22px_rgba(5,46,34,0.4)]"
    >
      <span
        aria-hidden
        className="absolute inset-x-0 top-0 h-[3px] origin-left scale-x-0 bg-gradient-to-r from-[#0A7C42] to-[#D92D20] transition duration-300 group-hover:scale-x-100"
      />
      <span className="flex items-start justify-between gap-3">
        <span className="grid h-11 w-11 place-items-center rounded-2xl bg-[#052E22] text-[#6CE9A6] transition group-hover:bg-[#0A7C42] group-hover:text-white">
          <CardIcon size={21} weight="bold" aria-hidden />
        </span>
        {badge && (
          <span className="type-mono rounded-full bg-[#fdeceb] px-2.5 py-1 text-[0.62rem] font-bold uppercase tracking-[0.1em] text-[#a31d13]">
            {badge}
          </span>
        )}
      </span>
      <span className="type-heading mt-4 block text-[1.08rem] text-[#052E22]">{title}</span>
      <span className="mt-1.5 block flex-1 text-[0.89rem] leading-relaxed text-[#5b6b60]">{body}</span>
      <span className="mt-4 inline-flex items-center gap-1.5 text-[0.86rem] font-bold text-[#D92D20]">
        {cta}
        <ArrowRight size={15} weight="bold" aria-hidden className="transition group-hover:translate-x-0.5" />
      </span>
    </Link>
  );
}

/** Numbered quickstart steps with a connecting rail. */
export function Steps({ steps }: { steps: { title: string; body: React.ReactNode }[] }) {
  return (
    <ol className="my-6 grid gap-0">
      {steps.map((s, i) => (
        <li key={s.title} className="relative flex gap-4 pb-6 last:pb-0">
          {i < steps.length - 1 && (
            <span aria-hidden className="absolute left-[17px] top-10 h-[calc(100%-40px)] w-[2px] bg-gradient-to-b from-[#0A7C42]/45 to-[#dce5df]" />
          )}
          <span className="type-mono z-10 grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#052E22] text-[0.82rem] font-bold text-white ring-4 ring-[#eef6f1]">
            {i + 1}
          </span>
          <span className="min-w-0 pt-1">
            <span className="block font-bold text-[#052E22]">{s.title}</span>
            <span className="mt-0.5 block max-w-[62ch] text-[0.93rem] leading-relaxed text-[#4b5563]">{s.body}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}
