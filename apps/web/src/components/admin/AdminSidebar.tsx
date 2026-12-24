"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Mark } from "@/components/ui/Mark";
import { PageTransition } from "@/components/PageTransition";
import { api, ApiError } from "@/lib/api";
import {
  IconClock, IconDoc, IconGrid, IconRefund, IconSend, IconSettings,
  IconShield, IconStore, IconSweep, IconWallet, IconX,
  type IconProps,
} from "@/components/admin/ui";

/**
 * Admin console shell (v7) — fully separate from the merchant
 * dashboard, same craft: fixed deep-green rail with grouped nav
 * and a red active indicator, white topbar with page search,
 * environment pill and admin identity. On phones the rail
 * becomes a drawer; there is no bottom nav.
 *
 * Queue badges + identity + environment come from one read of
 * GET /admin/overview (the same endpoint the Overview page
 * uses). If it does not answer, badges simply stay absent and
 * the pill says so plainly — the shell never invents a count,
 * a role, or a "live" state it did not observe.
 */

interface NavItem {
  label: string;
  href: string;
  keywords: string;
  icon: (p: IconProps) => React.ReactNode;
  badgeKey?: "applications" | "payouts" | "stuck";
}

const GROUPS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: "Overview",
    items: [
      { label: "Overview", href: "/admin", keywords: "home platform volume commission summary", icon: (p) => <IconGrid {...p} /> },
      { label: "Stuck payments", href: "/admin/stuck", keywords: "stuck unresolved review blocked charges", icon: (p) => <IconClock {...p} />, badgeKey: "stuck" },
    ],
  },
  {
    label: "Money",
    items: [
      { label: "Payouts", href: "/admin/payouts", keywords: "withdrawals payouts send approve failed unknown", icon: (p) => <IconSend {...p} />, badgeKey: "payouts" },
      { label: "Withdraw", href: "/admin/withdraw", keywords: "withdraw float balance momo pull money", icon: (p) => <IconWallet {...p} /> },
      { label: "Refunds", href: "/admin/refunds", keywords: "refunds customer return money back", icon: (p) => <IconRefund {...p} /> },
      { label: "Sweep log", href: "/admin/sweep-log", keywords: "sweep float auto threshold wallet log", icon: (p) => <IconSweep {...p} /> },
    ],
  },
  {
    label: "People",
    items: [
      { label: "Applications", href: "/admin/applications", keywords: "applications kyc kyb review approve documents onboarding", icon: (p) => <IconDoc {...p} />, badgeKey: "applications" },
      { label: "Merchants", href: "/admin/merchants", keywords: "merchants businesses accounts suspend commission fees", icon: (p) => <IconStore {...p} /> },
    ],
  },
  {
    label: "Admin",
    items: [
      { label: "Settings", href: "/admin/settings", keywords: "settings gateway yebeck credentials fees routing toggles webhook", icon: (p) => <IconSettings {...p} /> },
    ],
  },
];

const SEARCH_ITEMS: NavItem[] = GROUPS.flatMap((g) => g.items);

function isActiveTab(pathname: string, href: string): boolean {
  if (href === "/admin") return pathname === "/admin";
  return pathname === href || pathname.startsWith(`${href}/`);
}

type EnvState = "loading" | "live" | "auth" | "forbidden" | "unreachable";

interface ShellData {
  role: string | null;
  badges: Partial<Record<NonNullable<NavItem["badgeKey"]>, number>>;
  env: EnvState;
}

function WordmarkAdmin() {
  return (
    <span className="flex items-center gap-2.5 min-w-0">
      <Mark size={34} />
      <span className="min-w-0 leading-none">
        <span className="block truncate text-[1.02rem] font-extrabold tracking-tight text-white">
          Prime<span className="text-[#6CE9A6]">Market</span> Pay
        </span>
        <span className="type-mono mt-1 flex items-center gap-1.5 text-[0.56rem] tracking-[0.18em] uppercase text-white/50">
          Operations console
          <span className="rounded-full bg-[#D92D20] px-1.5 py-px text-[0.52rem] font-semibold tracking-[0.12em] text-white">
            Admin
          </span>
        </span>
      </span>
    </span>
  );
}

function NavList({
  pathname,
  badges,
  role,
  env,
  onNavigate,
}: {
  pathname: string;
  badges: ShellData["badges"];
  role: string | null;
  env: EnvState;
  onNavigate?: () => void;
}) {
  const linkCls = (active: boolean) =>
    `relative flex items-center gap-3 rounded-xl px-3 py-2.5 text-[0.9rem] transition-all ${
      active
        ? "bg-white/[0.12] text-white font-semibold shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
        : "text-white/65 hover:bg-white/[0.06] hover:text-white"
    }`;

  return (
    <>
      {/* Admin identity block — role only when the backend said so. */}
      <div className="mb-5 rounded-2xl border border-white/10 bg-white/[0.05] p-3">
        <div className="flex items-center gap-3 min-w-0">
          <span className="grid place-items-center h-[38px] w-[38px] rounded-full bg-[#D92D20]/20 ring-2 ring-white/15 text-[#FF9D94] shrink-0">
            <IconShield size={19} />
          </span>
          <span className="min-w-0">
            <span className="block truncate text-[0.92rem] font-bold text-white">
              {env === "auth" ? "Not signed in" : "Admin console"}
            </span>
            <span className="type-mono block truncate text-[0.64rem] text-white/45 mt-0.5 uppercase tracking-[0.08em]">
              {role ? `${role} role` : env === "live" ? "role unavailable" : "—"}
            </span>
          </span>
        </div>
        <div className="mt-3">
          <EnvPill env={env} dark />
        </div>
      </div>

      {GROUPS.map((group) => (
        <div key={group.label} className="mb-5 last:mb-0">
          <p className="type-mono text-[0.58rem] tracking-[0.18em] uppercase text-white/40 px-3 mb-2">
            {group.label}
          </p>
          <nav aria-label={group.label} className="grid gap-0.5">
            {group.items.map((item) => {
              const active = isActiveTab(pathname, item.href);
              const badge = item.badgeKey ? badges[item.badgeKey] : undefined;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  className={linkCls(active)}
                >
                  {active && (
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-1/2 -translate-y-1/2 h-5 w-[3px] rounded-full bg-[#D92D20]"
                    />
                  )}
                  <span className={active ? "text-[#6CE9A6]" : "text-white/45"}>{item.icon({ size: 19 })}</span>
                  <span className="truncate">{item.label}</span>
                  {badge !== undefined && badge > 0 && (
                    <span className="type-mono ml-auto shrink-0 rounded-full bg-[#D92D20] px-2 py-px text-[0.64rem] font-semibold text-white">
                      {badge}
                    </span>
                  )}
                  {active && !(badge !== undefined && badge > 0) && (
                    <span aria-hidden="true" className="ml-auto h-1.5 w-1.5 rounded-full bg-[#D92D20] shrink-0" />
                  )}
                </Link>
              );
            })}
          </nav>
        </div>
      ))}

      <div className="mt-auto pt-4 border-t border-white/10">
        {/* Same plain form POST as before: the browser asks for a
            page, so the API answers with a redirect to sign-in. */}
        <form action="/api/v1/admin/auth/logout" method="post">
          <button className="w-full text-left flex items-center gap-3 rounded-xl px-3 py-2.5 text-[0.9rem] text-[#FF9D94] hover:bg-[#D92D20]/15 active:bg-[#D92D20]/25 transition-colors cursor-pointer">
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
              <path d="M14 4H6.5A1.5 1.5 0 0 0 5 5.5v13A1.5 1.5 0 0 0 6.5 20H14" />
              <path d="M10 12h10" />
              <path d="m16.5 8.5 3.5 3.5-3.5 3.5" />
            </svg>
            Sign out
          </button>
        </form>
      </div>
    </>
  );
}

function EnvPill({ env, dark = false }: { env: EnvState; dark?: boolean }) {
  const map: Record<EnvState, { label: string; dot: string; cls: string }> = {
    loading: { label: "Checking backend", dot: "bg-[#9AA79E]", cls: dark ? "bg-white/10 text-white/60" : "border-[#DCE5DF] bg-[#F4F7F5] text-[#5B6B61]" },
    live: { label: "Live backend", dot: "bg-[#22C55E]", cls: dark ? "bg-[#0A7C42]/30 text-[#A7F3C7]" : "border-[#0A7C42]/30 bg-[#EAF4EE] text-[#14532D]" },
    auth: { label: "Not signed in", dot: "bg-[#D92D20]", cls: dark ? "bg-[#D92D20]/25 text-[#FFC4BC]" : "border-[#D92D20]/40 bg-[#FDECEC] text-[#8F1D14]" },
    forbidden: { label: "Limited access", dot: "bg-[#E8A13A]", cls: dark ? "bg-[#E8A13A]/20 text-[#F5D9A0]" : "border-[#E8A13A]/60 bg-[#FBF3DF] text-[#7A5510]" },
    unreachable: { label: dark ? "Backend unreachable" : "Backend unreachable · demo previews", dot: "bg-[#E8A13A]", cls: dark ? "bg-[#E8A13A]/20 text-[#F5D9A0]" : "border-[#E8A13A]/60 bg-[#FBF3DF] text-[#7A5510]" },
  };
  const m = map[env];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 ${dark ? "" : "border"} ${m.cls}`}
      title={m.label}
    >
      <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full shrink-0 ${m.dot} ${env === "live" ? "animate-pulse" : ""}`} />
      <span className="type-mono text-[0.56rem] tracking-[0.1em] uppercase whitespace-nowrap">{m.label}</span>
    </span>
  );
}

/** Command-feel search over admin pages only — it never pretends
    to find merchants or payments it cannot see. */
function PageSearch() {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const q = query.trim().toLowerCase();
  const results = q
    ? SEARCH_ITEMS.filter((i) => i.label.toLowerCase().includes(q) || i.keywords.includes(q)).slice(0, 7)
    : SEARCH_ITEMS;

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
        placeholder="Search admin pages — payouts, applications, settings…"
        aria-label="Search admin pages"
        className="w-full h-10 rounded-full border border-[#DCE5DF] bg-[#F4F7F5] pl-10 pr-4 text-[0.86rem] text-[#0C1210] placeholder:text-[#7A8A80] outline-none transition focus:border-[#0A7C42] focus:bg-white focus:ring-4 focus:ring-[#0A7C42]/10"
      />
      {open && (
        <div className="absolute left-0 right-0 top-[calc(100%+8px)] z-50 overflow-hidden rounded-2xl border border-[#DCE5DF] bg-white shadow-[0_18px_44px_rgba(5,46,34,0.16)] p-1.5">
          <p className="type-mono px-3 pt-2 pb-1.5 text-[0.58rem] tracking-[0.14em] uppercase text-[#7A8A80]">
            Jump to
          </p>
          {results.length === 0 ? (
            <p className="px-3 py-2.5 text-[0.85rem] text-[#5B6B61]">No admin page matches “{query.trim()}”.</p>
          ) : (
            results.map((item, i) => (
              <button
                key={item.href}
                type="button"
                onMouseDown={(e) => { e.preventDefault(); go(item.href); }}
                onMouseEnter={() => setHighlight(i)}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-[0.88rem] transition-colors cursor-pointer ${
                  i === highlight ? "bg-[#EAF4EE] text-[#052E22] font-semibold" : "text-[#33413A]"
                }`}
              >
                <span className={i === highlight ? "text-[#0A7C42]" : "text-[#7A8A80]"}>{item.icon({ size: 18 })}</span>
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

export function AdminShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [shell, setShell] = useState<ShellData>({ role: null, badges: {}, env: "loading" });

  useEffect(() => { setDrawerOpen(false); }, [pathname]);

  // One read for badges / role / environment. Refetched on route
  // change so acting on a queue updates its badge when you move on.
  useEffect(() => {
    let cancelled = false;
    api<{
      stats: {
        merchantsPending: number; payoutsWaiting: number; payoutsFailed: number;
        payoutsUnknown: number; chargesStuck: number;
      };
      viewer: { role: string };
    }>("/admin/overview")
      .then((r) => {
        if (cancelled) return;
        setShell({
          role: r.viewer?.role ?? null,
          env: "live",
          badges: {
            applications: r.stats.merchantsPending,
            payouts: r.stats.payoutsWaiting + r.stats.payoutsFailed + r.stats.payoutsUnknown,
            stuck: r.stats.chargesStuck,
          },
        });
      })
      .catch((e) => {
        if (cancelled) return;
        const env: EnvState =
          e instanceof ApiError && e.status === 401
            ? "auth"
            : e instanceof ApiError && e.status === 403
              ? "forbidden"
              : "unreachable";
        setShell({ role: null, badges: {}, env });
      });
    return () => { cancelled = true; };
  }, [pathname]);

  const navProps = { pathname, badges: shell.badges, role: shell.role, env: shell.env };

  return (
    <div className="min-h-[100dvh] bg-[#F4F7F5] text-[#0C1210] pt-[64px] lg:pl-[264px]">
      {/* Sidebar (lg and up): fixed deep-green rail, full height.
          Below lg the same nav opens as a drawer. */}
      <aside className="hidden lg:flex flex-col w-[264px] fixed left-0 inset-y-0 z-40 bg-[#052E22] px-3.5 py-5 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-40 bg-[radial-gradient(320px_160px_at_20%_0%,rgba(10,124,66,0.35),transparent_70%)]" />
        <Link href="/admin" className="relative px-1.5 pb-5 shrink-0" aria-label="PrimeMarket Pay admin console">
          <WordmarkAdmin />
        </Link>
        <div className="relative flex flex-col flex-1 min-h-0">
          <NavList {...navProps} />
        </div>
      </aside>

      {/* Fixed topbar: search, environment, identity, sign out. */}
      <header className="fixed top-0 inset-x-0 lg:left-[264px] z-50 bg-white/92 backdrop-blur border-b border-[#DCE5DF]">
        <div className="px-3 sm:px-6 lg:px-8 h-[64px] flex items-center gap-2 sm:gap-3 max-w-[1240px] mx-auto w-full">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open admin menu"
            aria-expanded={drawerOpen}
            className="lg:hidden flex items-center justify-center w-9 h-9 sm:w-10 sm:h-10 -ml-1 sm:-ml-2 rounded-xl text-[#052E22] hover:bg-[#EAF4EE] active:scale-95 transition cursor-pointer shrink-0"
          >
            <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="M4 7h16M4 12h16M4 17h16" />
            </svg>
          </button>

          <Link href="/admin" className="lg:hidden flex items-center gap-2 sm:gap-2.5 shrink-0 min-w-0">
            <Mark size={30} />
            <span className="min-w-0 leading-none">
              <span className="block truncate font-extrabold text-[0.88rem] sm:text-[0.98rem] tracking-tight text-[#0C1210]">
                Prime<span className="text-[#0A7C42]">Market</span> Pay
              </span>
              <span className="type-mono flex items-center gap-1.5 mt-[5px] whitespace-nowrap text-[0.56rem] tracking-[0.12em] uppercase text-[#B42318] font-semibold">
                Admin console
              </span>
            </span>
          </Link>

          <PageSearch />

          <div className="ml-auto flex items-center gap-2 sm:gap-3 shrink-0">
            <span className="hidden xl:inline-flex">
              <EnvPill env={shell.env} />
            </span>
            <span className="hidden md:flex items-center gap-2.5 rounded-full border border-[#DCE5DF] bg-white pl-1.5 pr-3 py-1.5">
              <span className="grid place-items-center h-7 w-7 rounded-full bg-[#052E22] text-[#FF9D94]">
                <IconShield size={15} />
              </span>
              <span className="leading-none">
                <span className="block text-[0.8rem] font-bold text-[#0C1210]">
                  {shell.env === "auth" ? "Not signed in" : "Admin"}
                </span>
                <span className="type-mono block text-[0.58rem] uppercase tracking-[0.1em] text-[#7A8A80] mt-0.5">
                  {shell.role ? `${shell.role} role` : "operations"}
                </span>
              </span>
            </span>
            <form action="/api/v1/admin/auth/logout" method="post">
              <button className="type-label inline-flex items-center gap-1.5 h-10 px-3.5 sm:px-4 rounded-full border border-[#DCE5DF] bg-white text-[0.84rem] text-[#B42318] transition hover:border-[#D92D20]/50 hover:bg-[#FDECEC] active:scale-[0.98] cursor-pointer whitespace-nowrap">
                Sign out
              </button>
            </form>
          </div>
        </div>
      </header>

      {/* Mobile drawer (below lg) */}
      {drawerOpen && (
        <div className="fixed inset-0 z-[60] lg:hidden" role="dialog" aria-modal="true" aria-label="Admin menu">
          <div className="absolute inset-0 bg-[#052E22]/55 backdrop-blur-[2px]" onClick={() => setDrawerOpen(false)} aria-hidden="true" />
          <div className="absolute inset-y-0 left-0 w-[288px] max-w-[86vw] bg-[#052E22] px-3.5 py-5 flex flex-col overflow-y-auto shadow-[24px_0_60px_rgba(5,46,34,0.35)]">
            <div className="flex items-center justify-between gap-2 px-1.5 pb-5 shrink-0">
              <WordmarkAdmin />
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close menu"
                className="flex items-center justify-center w-10 h-10 rounded-xl text-white hover:bg-white/10 active:scale-95 transition cursor-pointer shrink-0"
              >
                <IconX size={19} />
              </button>
            </div>
            <NavList {...navProps} onNavigate={() => setDrawerOpen(false)} />
          </div>
        </div>
      )}

      <main className="max-w-[1240px] mx-auto w-full px-4 sm:px-6 lg:px-8 pt-6 sm:pt-8 pb-14">
        <PageTransition>{children}</PageTransition>
      </main>
    </div>
  );
}
