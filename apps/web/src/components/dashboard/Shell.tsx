"use client";

import { useEffect, useState, useCallback, createContext, useContext, useRef } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Mark } from "@/components/ui/Mark";
import { LiveMark } from "@/components/dashboard/bits";
import { CediAvatar, useCediAvatar } from "@/components/dashboard/CediAvatar";
import { PageTransition } from "@/components/PageTransition";
import { api, ApiError } from "@/lib/api";
import { DEMO_ME } from "@/lib/demo";

export interface Me {
  merchant: {
    id: string; name: string; status: string;
    tradingName?: string | null; businessRegNumber?: string | null;
    tin?: string | null; country?: string | null;
    reserveBps: number; settlementDays: number;
    rejectReason: string | null; suspendedReason: string | null;
  } | null;
  user?: { email: string; fullName: string | null; phone: string | null; role: string } | null;
  application?: { public_id: string; status: string; review_due_at: string | null; more_info_request?: string | null; decision_note?: string | null } | null;
  balances: { payableMinor: string; reserveMinor: string; payoutMinor?: string };
  balancesByCurrency?: Record<string, { payableMinor: string; reserveMinor: string; payoutMinor?: string }>;
  counts: { succeeded: number; failed: number; unresolved: number; total: number };
}

const MeContext = createContext<Me | null>(null);
export const useMe = () => useContext(MeContext);

/**
 * Demo mode: true while the dashboard is showing sample data
 * because the backend isn't live. The overview (and only the
 * overview, for now) reads this to serve demo numbers instead
 * of calling the dead API — everything else keeps its own
 * empty/error states. The moment /me answers, demo flips off
 * and the real account takes over.
 */
const DemoContext = createContext(false);
export const useDemo = () => useContext(DemoContext);

function TabIcon({ children }: { children: React.ReactNode }) {
  return (
    <svg
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      {children}
    </svg>
  );
}

const NAV = [
  {
    label: "Overview",
    href: "/dashboard",
    keywords: "home dashboard balance summary",
    icon: (
      <>
        <rect x="3.5" y="3.5" width="7" height="7" rx="1.8" />
        <rect x="13.5" y="3.5" width="7" height="7" rx="1.8" />
        <rect x="3.5" y="13.5" width="7" height="7" rx="1.8" />
        <rect x="13.5" y="13.5" width="7" height="7" rx="1.8" />
      </>
    ),
  },
  {
    label: "Payments",
    href: "/dashboard/payments",
    keywords: "charges transactions momo card bank collections",
    icon: (
      <>
        <rect x="3" y="5.5" width="18" height="13" rx="2.2" />
        <path d="M3 10h18" />
        <path d="M6.5 14.8h4" />
      </>
    ),
  },
  {
    label: "Payment Links",
    href: "/dashboard/payment-links",
    keywords: "links checkout share create link",
    icon: (
      <>
        <path d="M10.5 13.5a4.2 4.2 0 0 0 6 0l3-3a4.24 4.24 0 1 0-6-6l-1.5 1.5" />
        <path d="M13.5 10.5a4.2 4.2 0 0 0-6 0l-3 3a4.24 4.24 0 1 0 6 6l1.5-1.5" />
      </>
    ),
  },
  {
    label: "Settlements",
    href: "/dashboard/settlements",
    keywords: "payouts withdraw send money bank momo",
    icon: (
      <>
        <path d="M4 9.2 12 4l8 5.2" />
        <path d="M6 9.2V17M10 9.2V17M14 9.2V17M18 9.2V17" />
        <path d="M4.5 17h15" />
        <path d="M4.5 20.2h15" />
      </>
    ),
  },
  {
    label: "Customers",
    href: "/dashboard/customers",
    keywords: "payers people buyers",
    icon: (
      <>
        <circle cx="9" cy="8" r="3.5" />
        <path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5" />
        <path d="M16 5.2a3.5 3.5 0 0 1 0 6.1M18.5 14.9c1.7.8 2.7 2.5 2.7 5.1" />
      </>
    ),
  },
  {
    label: "Developers",
    href: "/dashboard/developers",
    keywords: "api keys webhooks secret integration docs",
    icon: (
      <>
        <path d="M8 7.5 3.8 12l4.2 4.5" />
        <path d="m16 7.5 4.2 4.5-4.2 4.5" />
        <path d="m13.4 4.5-2.8 15" />
      </>
    ),
  },
];

/**
 * Grouped nav, Stripe-style: home first, then everything about
 * money, then the build tools. Account stays pinned at the
 * bottom with sign-out. Same list in the desktop rail and the
 * mobile drawer — there is no bottom nav.
 */
const NAV_GROUPS = [
  { label: "Home", items: NAV.slice(0, 1) },
  { label: "Money", items: NAV.slice(1, 5) },
  { label: "Build", items: NAV.slice(5) },
];

const SEARCH_ITEMS = [
  ...NAV,
  {
    label: "Account",
    href: "/dashboard/account",
    keywords: "settings profile business verification workspace",
    icon: (
      <>
        <circle cx="12" cy="8" r="3.6" />
        <path d="M5 20c.8-3.4 3.6-5.2 7-5.2s6.2 1.8 7 5.2" />
      </>
    ),
  },
  {
    label: "New payment link",
    href: "/dashboard/payment-links",
    keywords: "create new link share",
    icon: (
      <>
        <path d="M12 5v14M5 12h14" />
      </>
    ),
  },
  {
    label: "Send a payout",
    href: "/dashboard/settlements",
    keywords: "payout withdraw send money",
    icon: (
      <>
        <path d="M4 12h15M14 6l6 6-6 6" />
      </>
    ),
  },
];

/** Command-feel search: filters the dashboard's own pages and
    jumps straight to one. It searches pages only — it never
    pretends to find payments or customers it cannot see. */
function PageSearch() {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const q = query.trim().toLowerCase();
  const results = q
    ? SEARCH_ITEMS.filter(
        (item) =>
          item.label.toLowerCase().includes(q) || item.keywords.includes(q)
      ).slice(0, 6)
    : SEARCH_ITEMS.slice(0, 6);

  const go = (href: string) => {
    setOpen(false);
    setQuery("");
    inputRef.current?.blur();
    router.push(href);
  };

  return (
    <div className="relative hidden md:block flex-1 min-w-0 max-w-[420px]">
      <svg
        width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="2" strokeLinecap="round" aria-hidden="true"
        className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#7A8A80] pointer-events-none"
      >
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.8-3.8" />
      </svg>
      <input
        ref={inputRef}
        value={query}
        onChange={(e) => { setQuery(e.target.value); setOpen(true); setHighlight(0); }}
        onFocus={() => setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 140)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && results[highlight]) go(results[highlight].href);
          else if (e.key === "ArrowDown") { e.preventDefault(); setHighlight((h) => Math.min(h + 1, results.length - 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setHighlight((h) => Math.max(h - 1, 0)); }
          else if (e.key === "Escape") { setOpen(false); inputRef.current?.blur(); }
        }}
        placeholder="Search pages — payments, payouts, API keys…"
        aria-label="Search dashboard pages"
        className="w-full h-10 rounded-full border border-[#DCE5DF] bg-[#F4F7F5] pl-10 pr-4 text-[0.86rem] text-[#0C1210] placeholder:text-[#7A8A80] outline-none transition focus:border-[#0A7C42] focus:bg-white focus:ring-4 focus:ring-[#0A7C42]/10"
      />
      {open && (
        <div className="absolute left-0 right-0 top-[calc(100%+8px)] z-50 overflow-hidden rounded-2xl border border-[#DCE5DF] bg-white shadow-[0_18px_44px_rgba(5,46,34,0.16)] p-1.5">
          <p className="type-mono px-3 pt-2 pb-1.5 text-[0.58rem] tracking-[0.14em] uppercase text-[#7A8A80]">
            Jump to
          </p>
          {results.length === 0 ? (
            <p className="px-3 py-2.5 text-[0.85rem] text-[#5B6B61]">
              No page matches “{query.trim()}”.
            </p>
          ) : (
            results.map((item, i) => (
              <button
                key={`${item.label}-${item.href}`}
                type="button"
                onMouseDown={(e) => { e.preventDefault(); go(item.href); }}
                onMouseEnter={() => setHighlight(i)}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-[0.88rem] transition-colors cursor-pointer ${
                  i === highlight ? "bg-[#EAF4EE] text-[#052E22] font-semibold" : "text-[#33413A]"
                }`}
              >
                <span className={i === highlight ? "text-[#0A7C42]" : "text-[#7A8A80]"}>
                  <TabIcon>{item.icon}</TabIcon>
                </span>
                {item.label}
                <span className="type-mono ml-auto text-[0.62rem] text-[#9AA79E]">{item.href}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function WordmarkLight() {
  return (
    <span className="flex items-center gap-2.5 min-w-0">
      <Mark size={34} />
      <span className="min-w-0 leading-none">
        <span className="block truncate text-[1.02rem] font-extrabold tracking-tight text-white">
          Prime<span className="text-[#6CE9A6]">Market</span> Pay
        </span>
        <span className="type-mono mt-1 block text-[0.56rem] tracking-[0.18em] uppercase text-white/45">
          Merchant dashboard
        </span>
      </span>
    </span>
  );
}

/** The nav list, shared by the desktop rail and the mobile
    drawer: merchant identity, grouped links, then Account and
    sign-out pinned at the bottom. */
function NavList({
  pathname,
  avatarSeed,
  merchantName,
  merchantId,
  modeVariant,
  demo,
  onNavigate,
}: {
  pathname: string;
  avatarSeed: number;
  merchantName: string | null | undefined;
  merchantId: string | null | undefined;
  modeVariant: "live" | "test";
  demo: boolean;
  onNavigate?: () => void;
}) {
  const linkCls = (active: boolean) =>
    `relative flex items-center gap-3 rounded-xl px-3 py-2.5 text-[0.9rem] transition-all ${
      active
        ? "bg-white/[0.12] text-white font-semibold shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
        : "text-white/65 hover:bg-white/[0.06] hover:text-white"
    }`;
  const activeBar = (
    <span aria-hidden="true" className="absolute left-0 top-1/2 -translate-y-1/2 h-5 w-[3px] rounded-full bg-[#D92D20]" />
  );
  return (
    <>
      {/* Merchant identity block */}
      <div className="mb-5 rounded-2xl border border-white/10 bg-white/[0.05] p-3">
        <div className="flex items-center gap-3 min-w-0">
          <span className="rounded-full overflow-hidden ring-2 ring-white/15 shrink-0">
            <CediAvatar seed={avatarSeed} size={38} />
          </span>
          <span className="min-w-0">
            <span className="block truncate text-[0.92rem] font-bold text-white">
              {merchantName ?? "PrimeMarket Pay"}
            </span>
            <span className="type-mono block truncate text-[0.64rem] text-white/45 mt-0.5">
              {merchantId ?? "—"}
            </span>
          </span>
        </div>
        <div className="mt-3 flex items-center gap-2">
          <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 ${
            modeVariant === "live" ? "bg-[#0A7C42]/25" : "bg-[#E8A13A]/20"
          }`}>
            <LiveMark variant={modeVariant} size="sm" />
            <span className="type-mono text-[0.56rem] tracking-[0.12em] uppercase text-white/70">mode</span>
          </span>
          {demo && (
            <span className="type-mono rounded-full bg-white/10 px-2.5 py-1 text-[0.56rem] tracking-[0.12em] uppercase text-white/70">
              Demo data
            </span>
          )}
        </div>
      </div>

      {NAV_GROUPS.map((group) => (
        <div key={group.label} className="mb-5 last:mb-0">
          <p className="type-mono text-[0.58rem] tracking-[0.18em] uppercase text-white/40 px-3 mb-2">{group.label}</p>
          <nav aria-label={group.label} className="grid gap-0.5">
            {group.items.map(({ label, href, icon }) => {
              const active = pathname === href;
              return (
                <Link
                  key={href}
                  href={href}
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  className={linkCls(active)}
                >
                  {active && activeBar}
                  <span className={active ? "text-[#6CE9A6]" : "text-white/45"}>
                    <TabIcon>{icon}</TabIcon>
                  </span>
                  {label}
                  {active && <span aria-hidden="true" className="ml-auto h-1.5 w-1.5 rounded-full bg-[#D92D20]" />}
                </Link>
              );
            })}
          </nav>
        </div>
      ))}

      <div className="mt-auto pt-4 border-t border-white/10">
        <Link
          href="/dashboard/account"
          onClick={onNavigate}
          aria-current={pathname === "/dashboard/account" ? "page" : undefined}
          className={linkCls(pathname === "/dashboard/account")}
        >
          {pathname === "/dashboard/account" && activeBar}
          <span className={pathname === "/dashboard/account" ? "text-[#6CE9A6]" : "text-white/45"}>
            <TabIcon>
              <circle cx="12" cy="8" r="3.6" />
              <path d="M5 20c.8-3.4 3.6-5.2 7-5.2s6.2 1.8 7 5.2" />
            </TabIcon>
          </span>
          Account
        </Link>
        {/* Visible sign-out, same plain form POST as the avatar menu:
            the browser asks for a page, so the API answers 303 to /login. */}
        <form action="/api/v1/auth/logout" method="post" className="mt-0.5">
          <button className="w-full text-left flex items-center gap-3 rounded-xl px-3 py-2.5 text-[0.9rem] text-[#FF9D94] hover:bg-[#D92D20]/15 active:bg-[#D92D20]/25 transition-colors cursor-pointer">
            <TabIcon>
              <path d="M14 4H6.5A1.5 1.5 0 0 0 5 5.5v13A1.5 1.5 0 0 0 6.5 20H14" />
              <path d="M10 12h10" />
              <path d="m16.5 8.5 3.5 3.5-3.5 3.5" />
            </TabIcon>
            Sign out
          </button>
        </form>
      </div>
    </>
  );
}

export function Shell({ children }: { children: React.ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [demo, setDemo] = useState(false);
  const pathname = usePathname();
  const router = useRouter();

  const [menuOpen, setMenuOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  /* The account load, retryable. When the backend is not live,
     /me fails — instead of a dead page, the dashboard falls back
     to labelled demo data (DEMO_ME) so the overview still reads
     as a dashboard. A real /me answer always wins: it clears
     demo mode and the sample numbers disappear. */
  const loadMe = useCallback(() => {
    setError(null);
    api<Me>("/me")
      .then((m) => {
        // Strict registration gate (owner order, 2026-12-13): the
        // dashboard is for live merchants only. Anyone not active
        // — no merchant yet, card under review, more info needed,
        // rejected — waits on /pending. `me` stays null so no
        // dashboard surface flashes before the redirect lands.
        // Demo mode (backend unreachable) never reaches here.
        if (!m.merchant || m.merchant.status !== "active") {
          router.replace("/pending");
          return;
        }
        setMe(m);
        setDemo(false);
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) router.replace("/login");
        else {
          setMe(DEMO_ME);
          setDemo(true);
        }
      });
  }, [router]);

  useEffect(() => {
    loadMe();
  }, [loadMe]);

  useEffect(() => { setMenuOpen(false); setDrawerOpen(false); }, [pathname]);

  const live = me?.merchant?.status === "active";
  const modeVariant: "live" | "test" = live && !demo ? "live" : "test";
  /** The merchant's avatar: id-derived, or their shuffled
      override from the account page (see CediAvatar). */
  const { seed: avatarSeed } = useCediAvatar(me?.merchant?.id ?? null);

  const otherCurrencies = me?.balancesByCurrency
    ? Object.entries(me.balancesByCurrency).filter(
        ([code, bal]) => code !== "GHS" && (BigInt(bal.payableMinor) !== 0n || BigInt(bal.reserveMinor) !== 0n)
      )
    : [];

  const navProps = {
    pathname,
    avatarSeed,
    merchantName: me?.merchant?.name,
    merchantId: me?.merchant?.id,
    modeVariant,
    demo,
  };

  return (
    <MeContext.Provider value={me}>
    <DemoContext.Provider value={demo}>
      <div className="min-h-[100dvh] bg-[#F4F7F5] text-[#0C1210] pt-[64px] lg:pl-[264px]">
        {/* ── Sidebar (lg and up): fixed deep-green rail, full
            height, logo at the top. The topbar and content sit
            in the column beside it (lg:pl-[264px] above). Below
            lg the rail hides and the same nav opens as a drawer
            from the topbar hamburger — no bottom nav. ──────── */}
        <aside className="hidden lg:flex flex-col w-[264px] fixed left-0 inset-y-0 z-40 bg-[#052E22] px-3.5 py-5 overflow-y-auto">
          <Link href="/dashboard" className="px-1.5 pb-5 shrink-0" aria-label="PrimeMarket Pay dashboard">
            <WordmarkLight />
          </Link>
          <NavList {...navProps} />
        </aside>

        {/* Fixed, not sticky: the overflow-x guard on html/body
            breaks position:sticky here, so the header is fixed
            and the page carries 64px of top padding instead. */}
        <header className="fixed top-0 inset-x-0 lg:left-[264px] z-50 bg-white/92 backdrop-blur border-b border-[#DCE5DF]">
          <div className="px-3 sm:px-6 lg:px-8 h-[64px] flex items-center gap-2 sm:gap-3 max-w-[1240px] mx-auto w-full">
            {/* Mobile only: the sidebar lives behind this button —
                a slide-in drawer, not a bottom nav. */}
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-label="Open menu"
              aria-expanded={drawerOpen}
              className="lg:hidden flex items-center justify-center w-9 h-9 sm:w-10 sm:h-10 -ml-1 sm:-ml-2 rounded-xl text-[#052E22] hover:bg-[#EAF4EE] active:scale-95 transition cursor-pointer shrink-0"
            >
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                <path d="M4 7h16M4 12h16M4 17h16" />
              </svg>
            </button>

            {/* Logo in the topbar only below lg — on desktop it
                lives in the green rail. */}
            <Link href="/dashboard" className="lg:hidden flex items-center gap-2 sm:gap-2.5 shrink-0 min-w-0">
              <Mark size={30} />
              <span className="min-w-0 leading-none">
                <span className="block truncate font-extrabold text-[0.88rem] sm:text-[0.98rem] tracking-tight text-[#0C1210]">
                  Prime<span className="text-[#0A7C42]">Market</span> Pay
                </span>
                <span className="flex items-center gap-1.5 mt-[5px] whitespace-nowrap">
                  <LiveMark variant={modeVariant} size="sm" />
                  <span className="type-mono text-[0.56rem] tracking-[0.1em] uppercase text-[#7A8A80]">mode</span>
                  {otherCurrencies.length > 0 && (
                    <span className="type-mono text-[0.56rem] tracking-[0.1em] uppercase text-[#7A8A80]">· +{otherCurrencies.map(([c]) => c).join(", ")}</span>
                  )}
                </span>
              </span>
            </Link>

            <PageSearch />

            <div className="ml-auto flex items-center gap-2 sm:gap-3 shrink-0">
              <span className={`hidden lg:inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 ${
                modeVariant === "live"
                  ? "border-[#0A7C42]/30 bg-[#EAF4EE]"
                  : "border-[#E8A13A]/50 bg-[#FBF3DF]"
              }`}>
                <LiveMark variant={modeVariant} size="sm" />
                <span className="type-mono text-[0.56rem] tracking-[0.12em] uppercase text-[#5B6B61]">mode</span>
                {otherCurrencies.length > 0 && (
                  <span className="type-mono text-[0.56rem] tracking-[0.1em] uppercase text-[#7A8A80]">· +{otherCurrencies.map(([c]) => c).join(", ")}</span>
                )}
              </span>

              <Link
                href="/dashboard/payment-links"
                aria-label="New payment link"
                className="inline-flex items-center justify-center gap-1.5 h-10 w-10 min-[420px]:w-auto rounded-full bg-[#D92D20] px-0 min-[420px]:px-4 text-[0.86rem] font-semibold text-white shadow-[0_8px_20px_rgba(217,45,32,0.28)] transition hover:bg-[#B42318] active:scale-[0.98]"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
                <span className="hidden min-[420px]:inline">New payment link</span>
              </Link>

              {/* ── Account menu ─────────────────────────────────────── */}
              <div className="relative">
                <button
                  onClick={() => setMenuOpen((v) => !v)}
                  aria-label="Account menu"
                  aria-expanded={menuOpen}
                  className="relative flex items-center justify-center w-10 h-10 rounded-full overflow-hidden ring-2 ring-[#DCE5DF] hover:ring-[#0A7C42] active:scale-95 transition cursor-pointer"
                >
                  <CediAvatar seed={avatarSeed} size={40} />
                </button>
                {menuOpen && (
                  <div className="fixed inset-x-4 top-[76px] w-auto sm:absolute sm:inset-x-auto sm:right-0 sm:top-12 sm:w-[264px] bg-white border border-[#DCE5DF] rounded-2xl shadow-[0_18px_44px_rgba(5,46,34,0.16)] z-50 overflow-hidden">
                    <div className="px-4 py-3.5 border-b border-[#E3EBE5] bg-[#F8FAF8]">
                      <div className="flex items-center gap-3">
                        <span className="rounded-full overflow-hidden ring-1 ring-[#DCE5DF] shrink-0">
                          <CediAvatar seed={avatarSeed} size={36} />
                        </span>
                        <span className="min-w-0">
                          <p className="font-extrabold text-[0.95rem] text-[#0C1210] truncate">{me?.merchant?.name ?? "Account"}</p>
                          <p className="type-mono text-[0.68rem] text-[#7A8A80] mt-0.5 truncate">{me?.merchant?.id ?? ""}</p>
                        </span>
                      </div>
                      <p className="flex items-center gap-1.5 mt-2.5">
                        <LiveMark variant={live ? "live" : "test"} size="sm" />
                        <span className="type-mono text-[0.6rem] tracking-[0.1em] uppercase text-[#5B6B61]">mode</span>
                        {otherCurrencies.length > 0 && (
                          <span className="type-mono text-[0.6rem] tracking-[0.1em] uppercase text-[#7A8A80]">· also holding {otherCurrencies.map(([c]) => c).join(", ")}</span>
                        )}
                      </p>
                    </div>
                    <div className="p-1.5">
                      <Link
                        href="/dashboard/account"
                        onClick={() => setMenuOpen(false)}
                        className="block px-3 py-2.5 rounded-xl text-[0.88rem] text-[#0C1210] hover:bg-[#EAF4EE] active:bg-[#EAF4EE] transition-colors"
                      >
                        Account
                      </Link>
                      <Link
                        href="/dashboard/developers"
                        onClick={() => setMenuOpen(false)}
                        className="block px-3 py-2.5 rounded-xl text-[0.88rem] text-[#0C1210] hover:bg-[#EAF4EE] active:bg-[#EAF4EE] transition-colors"
                      >
                        API keys
                      </Link>
                      <form action="/api/v1/auth/logout" method="post">
                        <button className="w-full text-left px-3 py-2.5 rounded-xl text-[0.88rem] text-[#C62F35] hover:bg-[#FDECEC] active:bg-[#FBEED3] transition-colors cursor-pointer">
                          Sign out
                        </button>
                      </form>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </header>

        {/* ── Mobile drawer (below lg) ─────────────────────────── */}
        {drawerOpen && (
          <div className="fixed inset-0 z-[60] lg:hidden" role="dialog" aria-modal="true" aria-label="Dashboard menu">
            <div className="absolute inset-0 bg-[#052E22]/55 backdrop-blur-[2px]" onClick={() => setDrawerOpen(false)} aria-hidden />
            <div className="absolute inset-y-0 left-0 w-[288px] max-w-[86vw] bg-[#052E22] px-3.5 py-5 flex flex-col overflow-y-auto shadow-[24px_0_60px_rgba(5,46,34,0.35)]">
              <div className="flex items-center justify-between gap-2 px-1.5 pb-5 shrink-0">
                <WordmarkLight />
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  aria-label="Close menu"
                  className="flex items-center justify-center w-10 h-10 rounded-xl text-white hover:bg-white/10 active:scale-95 transition cursor-pointer shrink-0"
                >
                  <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              </div>
              <NavList {...navProps} onNavigate={() => setDrawerOpen(false)} />
            </div>
          </div>
        )}

        {/* Demo mode: every number on this dashboard is sample
            data until the backend is live. Said once, up top, in
            plain words — so nobody mistakes it for real money.
            The strip renders (invisible) while /me is still
            resolving, so it appearing in demo mode doesn't shove
            the page down — that was the dashboard's CLS culprit
            on mobile (0.124). */}
        {(demo || me === null) && (
          <div className="bg-[#FBF3DF] border-b border-[#E8D9A8]" aria-hidden={me === null || undefined}>
            <div className="px-4 sm:px-6 lg:px-8 py-3 flex flex-wrap items-center gap-x-3 gap-y-2 max-w-[1240px] mx-auto w-full">
              <span aria-hidden="true" className={`h-2 w-2 rounded-full bg-[#E8A13A] shrink-0 ${me === null ? "invisible" : ""}`} />
              <p className={`text-[0.84rem] sm:text-[0.87rem] text-[#7A5510] leading-relaxed flex-1 min-w-[200px] ${me === null ? "invisible" : ""}`}>
                <span className="font-semibold">Demo data</span> — the backend isn&apos;t live yet, so this
                dashboard is showing sample numbers for Ama&apos;s Mart. No real money here.
              </p>
              <button
                onClick={loadMe}
                tabIndex={me === null ? -1 : undefined}
                className={`font-semibold text-[0.8rem] px-4 py-2 rounded-full bg-[#052E22] text-white hover:bg-[#0A7C42] active:scale-[0.98] transition cursor-pointer shrink-0 ${me === null ? "invisible" : ""}`}
              >
                Try the real backend
              </button>
            </div>
          </div>
        )}

        {me?.merchant && me.merchant.status !== "active" && (
          <div className="bg-[#FBF3DF] border-b border-[#E8D9A8]">
            <div className="px-4 sm:px-6 lg:px-8 py-3 text-[0.84rem] sm:text-[0.87rem] text-[#7A5510] leading-relaxed max-w-[1240px] mx-auto w-full">
              {me.merchant.status === "kyb_rejected" ? (
                <>Verification was not accepted: {me.merchant.rejectReason ?? "no reason recorded"}. Resubmit your documents.</>
              ) : me.merchant.status === "suspended" ? (
                <>This account is suspended: {me.merchant.suspendedReason ?? "contact support"}.</>
              ) : (
                <>Verification in progress. Test keys work now; live keys are issued on approval.</>
              )}
              {(me.merchant.status === "kyb_rejected" || me.merchant.status === "pending_kyb") && (
                <Link href="/register" className="font-semibold underline ml-2">
                  {me.merchant.status === "kyb_rejected" ? "Resubmit" : "View application"}
                </Link>
              )}
            </div>
          </div>
        )}

        {/* Click outside to close the account menu */}
        {menuOpen && (
          <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} aria-hidden />
        )}

        <main className="max-w-[1240px] mx-auto w-full px-4 sm:px-6 lg:px-8 pt-6 sm:pt-8 pb-14">
          <PageTransition>
          {me && !me.merchant && pathname !== "/dashboard" ? (
            <div className="pm-card max-w-[560px] p-6 sm:p-8">
              <h1 className="font-bold text-[1.3rem] sm:text-[1.5rem] text-[#0C1210] mb-2">
                Not available yet
              </h1>
              <p className="text-[0.9rem] sm:text-[0.95rem] text-[#5B6B61] mb-6 leading-relaxed">
                This opens once your business is verified. Applying takes about fifteen minutes and
                we aim to decide within seven days. Your test keys work throughout.
              </p>
              <div className="flex flex-col sm:flex-row gap-3">
                <Link
                  href="/register"
                  className="font-semibold inline-flex items-center justify-center px-5 py-2.5 rounded-full bg-[#052E22] text-white hover:bg-[#0A7C42] transition-colors"
                >
                  Become a merchant
                </Link>
                <Link
                  href="/dashboard"
                  className="font-semibold inline-flex items-center justify-center px-5 py-2.5 rounded-full border border-[#DCE5DF] text-[#0C1210] hover:border-[#0A7C42] transition-colors"
                >
                  Back to overview
                </Link>
              </div>
            </div>
          ) : error ? (
            /* Backend not live: say so plainly and offer a retry,
               instead of a raw error banner above skeleton rows
               that never resolve. Skeletons elsewhere only show
               while a load is genuinely in flight. */
            <div className="pm-card max-w-[560px] p-6 sm:p-8">
              <h1 className="font-bold text-[1.3rem] sm:text-[1.5rem] text-[#0C1210] mb-2">
                PrimeMarket Pay backend isn&apos;t live yet
              </h1>
              <p className="text-[0.9rem] sm:text-[0.95rem] text-[#5B6B61] mb-2 leading-relaxed">
                This page needs the PrimeMarket Pay backend to load your account, and it isn&apos;t live yet.
                Nothing was lost — try again once it is.
              </p>
              <p className="type-mono text-[0.7rem] text-[#7A8A80] mb-6">{error}</p>
              <button
                onClick={loadMe}
                className="font-semibold inline-flex items-center justify-center px-5 py-2.5 rounded-full bg-[#052E22] text-white hover:bg-[#0A7C42] active:scale-[0.98] transition cursor-pointer"
              >
                Try again
              </button>
            </div>
          ) : (
            <>{children}</>
          )}
          </PageTransition>
        </main>
      </div>
    </DemoContext.Provider>
    </MeContext.Provider>
  );
}
