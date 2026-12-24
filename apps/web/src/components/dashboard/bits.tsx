"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import { formatMoney } from "@/lib/api";

/**
 * `unknown` gets its own amber treatment rather than being lumped
 * in with failures, and is labelled "unresolved" because that is
 * what it means to a merchant: the gateway never told us, and the
 * customer may or may not have been debited.
 *
 * Tone pills: translucent tinted fills with deep text, so a pill
 * reads as a chip on the light cards instead of a pale sticker
 * pasted onto them.
 */
const TONES: Record<string, string> = {
  succeeded: "border-[#0A7C42]/35 bg-[#0A7C42]/10 text-[#0A7C42]",
  completed: "border-[#0A7C42] bg-[#0A7C42] text-white",
  active: "border-[#0A7C42]/35 bg-[#0A7C42]/10 text-[#0A7C42]",
  live: "border-[#D92D20]/40 bg-[#D92D20]/10 text-[#B42318]",
  test: "border-[#E8A13A]/50 bg-[#E8A13A]/10 text-[#7A5510]",
  expired: "border-[#DCE5DF] bg-[#F4F7F5] text-[#7A8A80]",
  reversed: "border-[#D92D20]/40 bg-[#D92D20]/10 text-[#B42318]",
  refunded: "border-[#D92D20]/40 bg-[#D92D20]/10 text-[#B42318]",
  disabled: "border-[#DCE5DF] bg-[#F4F7F5] text-[#7A8A80]",
  revoked: "border-[#DCE5DF] bg-[#F4F7F5] text-[#7A8A80]",
  invited: "border-[#E8A13A]/50 bg-[#E8A13A]/10 text-[#7A5510]",
  // Paid is unmistakable: solid deep green on white, never the gold
  // tint 'succeeded' uses and never the amber of the in-flight
  // states — a payout that landed reads as landed at a glance
  // (owner order, 2026-11-27).
  paid: "border-[#052E22] bg-[#052E22] text-white",
  failed: "border-[#D92D20]/40 bg-[#D92D20]/10 text-[#B42318]",
  rejected: "border-[#D92D20]/40 bg-[#D92D20]/10 text-[#B42318]",
  unknown: "border-[#E8A13A]/50 bg-[#E8A13A]/10 text-[#7A5510]",
  manual_review: "border-[#E8A13A]/50 bg-[#E8A13A]/10 text-[#7A5510]",
  pending_approval: "border-[#E8A13A]/50 bg-[#E8A13A]/10 text-[#7A5510]",
  awaiting_code: "border-[#E8A13A]/50 bg-[#E8A13A]/10 text-[#7A5510]",
  approved: "border-[#E8A13A]/50 bg-[#E8A13A]/10 text-[#7A5510]",
  processing: "border-[#E8A13A]/50 bg-[#E8A13A]/10 text-[#7A5510]",
  // A payout waiting on approval shows as 'pending' (owner order,
  // 2026-11-27) — the old stored values map to the same label.
  pending: "border-[#E8A13A]/50 bg-[#E8A13A]/10 text-[#7A5510]",
  requested: "border-[#E8A13A]/50 bg-[#E8A13A]/10 text-[#7A5510]",
};
const LABELS: Record<string, string> = {
  unknown: "unresolved",
  paid: "✓ Paid",
  manual_review: "under review",
  requires_action: "awaiting customer",
  pending_approval: "pending",
  awaiting_code: "awaiting confirmation",
  approved: "sending",
  processing: "sending",
  // A payout waiting on approval shows as 'pending' (owner order,
  // 2026-11-27) — the old stored value maps to the same label.
  pending: "pending",
  requested: "pending",
};

export function Pill({ status }: { status: string }) {
  return (
    <span className={`type-mono inline-flex items-center gap-1.5 whitespace-nowrap text-[0.66rem] font-medium px-2.5 py-1 rounded-full border ${TONES[status] ?? "border-[#DCE5DF] bg-[#F4F7F5] text-[#5B6B61]"}`}>
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current opacity-80" />
      {LABELS[status] ?? status.replace(/_/g, " ")}
    </span>
  );
}

/**
 * Segmented tab control — one dark track, and the active option is a
 * filled pill that SLIDES between options on a shared layoutId spring
 * (a static pill under reduced motion). The track scrolls sideways
 * rather than wrapping when the options outnumber the width.
 */
export function SegTabs({
  options,
  value,
  onChange,
  ariaLabel,
  className = "",
}: {
  options: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  className?: string;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const reduced = useReducedMotion();
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={`inline-flex max-w-full overflow-x-auto rounded-full border border-[#DCE5DF] bg-[#F4F7F5] p-1 gap-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${className}`}
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(o.value)}
            className={`relative shrink-0 rounded-full px-3 py-1.5 type-mono text-[0.7rem] whitespace-nowrap transition-colors cursor-pointer ${
              active ? "text-white" : "text-[#5B6B61] hover:text-[#0C1210]"
            }`}
          >
            {active &&
              (reduced ? (
                <span aria-hidden="true" className="absolute inset-0 rounded-full bg-[#052E22]" />
              ) : (
                <motion.span
                  aria-hidden="true"
                  layoutId={`segtab-${uid}`}
                  className="absolute inset-0 rounded-full bg-[#052E22]"
                  transition={{ type: "spring", stiffness: 480, damping: 38 }}
                />
              ))}
            <span className="relative z-10">{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * LiveMark — the product's signature live indicator. A mint core
 * dot breathing out TWO radar rings on a staggered 2.4s loop, so
 * "live" reads as a pulse you can recognise anywhere in the
 * product, not a generic green dot. The `test` variant is a
 * static hollow amber dot: test mode should feel deliberately
 * quiet next to it. Under reduced motion both are stills.
 *
 * `label={false}` renders the mark alone (for spots like the
 * "Live activity" title, where the word is already in the text).
 */
export function LiveMark({
  variant = "live",
  size = "md",
  label = true,
  className = "",
}: {
  variant?: "live" | "test";
  size?: "sm" | "md";
  label?: boolean;
  className?: string;
}) {
  const reduced = useReducedMotion();
  const isLive = variant === "live";
  const dotCls = size === "sm" ? "w-1.5 h-1.5" : "w-2 h-2";
  const textCls = size === "sm" ? "text-[0.6rem]" : "text-[0.68rem]";
  return (
    <span className={`inline-flex items-center gap-1.5 ${className}`}>
      <span className={`relative ${dotCls} shrink-0`} aria-hidden="true">
        {isLive &&
          !reduced &&
          [0, 1.2].map((delay) => (
            <motion.span
              key={delay}
              className="absolute inset-0 rounded-full border border-[#16A34A]"
              initial={{ scale: 1, opacity: 0.55 }}
              animate={{ scale: 2.8, opacity: 0 }}
              transition={{ duration: 2.4, repeat: Infinity, delay, ease: "easeOut" }}
            />
          ))}
        <span
          className={`absolute inset-0 rounded-full ${
            isLive
              ? "bg-[#16A34A] shadow-[0_0_8px_rgba(22,163,74,0.6)]"
              : "border-[1.5px] border-[#E8A13A] bg-transparent"
          }`}
        />
      </span>
      {label && (
        <span
          className={`type-mono ${textCls} tracking-[0.16em] uppercase ${
            isLive ? "text-[#15803d]" : "text-[#7A5510]"
          }`}
        >
          {isLive ? "Live" : "Test"}
        </span>
      )}
    </span>
  );
}

/**
 * Notification timestamps, the way a person says them: relative
 * while the broadcast is from today ("just now", "5m ago",
 * "2h ago"), then a short weekday + clock time once it belongs
 * to an earlier day ("Tue 14:03"). Shared by the bell centre and
 * the overview notifications panel so the two never disagree.
 */
export function notificationTime(iso: string): string {
  const then = new Date(iso);
  const now = new Date();
  if (then.toDateString() === now.toDateString()) {
    const mins = Math.max(0, Math.floor((now.getTime() - then.getTime()) / 60_000));
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    return `${Math.floor(mins / 60)}h ago`;
  }
  const day = then.toLocaleDateString("en-GB", { weekday: "short" });
  const time = then.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
  return `${day} ${time}`;
}

/** Relative timestamp for ledger-style lists (payments, payouts):
    same voice as notificationTime — relative today, weekday +
    clock once the moment belongs to an earlier day. */
export function timeAgo(iso: string): string {
  return notificationTime(iso);
}

/* ── Dismissed broadcasts ───────────────────────────────────────────────
   Broadcasts have no per-merchant dismiss endpoint, so a dismissal
   is a local preference: the ids live in localStorage and every
   surface that renders broadcasts (the Shell bell centre, the
   overview panel) filters by the same set. A tiny event keeps
   mounted surfaces in step without a store. */
export const DISMISSED_NOTIFS_KEY = "sp-dismissed-notifs";
const DISMISSED_NOTIFS_EVENT = "sp-dismissed-notifs-changed";

export function readDismissedNotifs(): Set<string> {
  try {
    const raw = localStorage.getItem(DISMISSED_NOTIFS_KEY);
    const arr: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

export function useDismissedNotifs() {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set<string>());

  useEffect(() => {
    const sync = () => setDismissed(readDismissedNotifs());
    sync();
    window.addEventListener(DISMISSED_NOTIFS_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(DISMISSED_NOTIFS_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const write = useCallback((next: Set<string>) => {
    try {
      localStorage.setItem(DISMISSED_NOTIFS_KEY, JSON.stringify([...next]));
    } catch {
      /* storage unavailable (private mode) — the in-memory set still applies */
    }
    setDismissed(next);
    window.dispatchEvent(new Event(DISMISSED_NOTIFS_EVENT));
  }, []);

  const dismiss = useCallback(
    (id: string) => {
      const next = readDismissedNotifs();
      next.add(id);
      write(next);
    },
    [write]
  );

  const dismissAll = useCallback(
    (ids: string[]) => {
      const next = readDismissedNotifs();
      ids.forEach((id) => next.add(id));
      write(next);
    },
    [write]
  );

  return { dismissed, dismiss, dismissAll };
}

export function Money({
  minor,
  currency = "GHS",
  className = "",
}: {
  minor: string | number | bigint;
  /** 2026 Nigeria expansion: optional so every existing call site (all GHS) keeps working unchanged. */
  currency?: string;
  className?: string;
}) {
  return <span className={`pm-num ${className}`}>{formatMoney(minor, currency)}</span>;
}

/** Skeletons match the shape of what is coming, not a spinner. */
export function Rows({ n = 4 }: { n?: number }) {
  return (
    <div className="grid gap-2 animate-pulse">
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className="h-12 bg-[#EAF0EC] rounded-2xl" />
      ))}
    </div>
  );
}

export function Empty({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-[20px] border border-dashed border-[#C9D8CE] bg-[#F7FAF8] p-8 sm:p-10 text-center">
      <span aria-hidden="true" className="mx-auto mb-4 grid h-11 w-11 place-items-center rounded-2xl bg-[#0A7C42]/10 text-[#0A7C42]">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
      </span>
      <p className="font-bold text-[1.02rem] text-[#0C1210] mb-1.5">{title}</p>
      <p className="text-[0.89rem] leading-relaxed text-[#5B6B61] max-w-[46ch] mx-auto">{body}</p>
    </div>
  );
}

/**
 * The dashboard's ghost button — the shared Button's `outline`
 * variant is drawn for paper (dark text on transparency) and
 * disappears on the dark accent panels, so dashboard surfaces use
 * this twin:
 * same shape and sizing, light hairline and text. Behaviour is
 * the caller's, exactly as with Button.
 */
export function GhostButton({
  children,
  className = "",
  size = "sm",
  onClick,
  disabled,
  type,
}: {
  children: React.ReactNode;
  className?: string;
  size?: "sm" | "md";
  onClick?: () => void;
  disabled?: boolean;
  type?: "button" | "submit";
}) {
  const sizes = {
    sm: "px-4 py-2 text-[0.86rem]",
    md: "px-5 py-3 text-[0.92rem]",
  };
  return (
    <button
      type={type ?? "button"}
      onClick={onClick}
      disabled={disabled}
      className={`font-semibold inline-flex items-center justify-center gap-2 whitespace-nowrap border rounded-full cursor-pointer transition-all duration-150 hover:-translate-y-px active:translate-y-0 bg-white text-[#0C1210] border-[#DCE5DF] hover:border-[#0A7C42] disabled:opacity-45 disabled:cursor-not-allowed disabled:hover:translate-y-0 ${sizes[size]} ${className}`}
    >
      {children}
    </button>
  );
}

/* ── v7 shared subpage primitives ──────────────────────────────────
   One craft language for every merchant subpage, matching the v6
   overview: pm-card surfaces, mono labels, red market bar, deep
   green primary actions, tabular Sora figures. */

export const INPUT_CLS =
  "w-full min-w-0 rounded-xl border border-[#DCE5DF] bg-white px-3.5 py-2.5 text-[0.92rem] text-[#0C1210] placeholder:text-[#9DB0A4] outline-none transition focus:border-[#0A7C42] focus:ring-2 focus:ring-[#0A7C42]/20 disabled:opacity-50";
export const LABEL_CLS = "pm-label mb-1.5 block";
export const BTN_PRIMARY =
  "inline-flex items-center justify-center gap-2 h-11 px-5 rounded-full bg-[#D92D20] text-white text-[0.88rem] font-semibold shadow-[0_10px_24px_rgba(217,45,32,0.25)] transition hover:bg-[#B42318] active:scale-[0.98] disabled:opacity-50 disabled:shadow-none cursor-pointer whitespace-nowrap";
export const BTN_GREEN =
  "inline-flex items-center justify-center gap-2 h-11 px-5 rounded-full bg-[#052E22] text-white text-[0.88rem] font-semibold transition hover:bg-[#0A7C42] active:scale-[0.98] disabled:opacity-50 cursor-pointer whitespace-nowrap";
export const BTN_GHOST =
  "inline-flex items-center justify-center gap-2 h-10 px-4 rounded-full border border-[#DCE5DF] bg-white text-[#0C1210] text-[0.84rem] font-semibold transition hover:border-[#0A7C42] active:scale-[0.98] disabled:opacity-50 cursor-pointer whitespace-nowrap";

/** Page header: mono eyebrow, Sora title, red market bar, actions right. */
export function PageHead({
  eyebrow, title, sub, actions, demo,
}: {
  eyebrow: string; title: string; sub?: string;
  actions?: React.ReactNode; demo?: boolean;
}) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-3 min-w-0">
      <div className="min-w-0">
        <p className="pm-label mb-1.5 flex items-center gap-2">
          {eyebrow}
          {demo && (
            <span className="rounded-full border border-[#E8A13A]/50 bg-[#FBF3DF] px-2 py-0.5 text-[0.56rem] tracking-[0.12em] text-[#7A5510]">
              Demo data
            </span>
          )}
        </p>
        <h1 className="font-extrabold text-[1.45rem] sm:text-[1.85rem] leading-tight tracking-tight text-[#0C1210]">{title}</h1>
        <span aria-hidden="true" className="mt-3 block h-[3px] w-10 rounded-full bg-[#D92D20]" />
        {sub && <p className="mt-3 max-w-[62ch] text-[0.88rem] leading-relaxed text-[#5B6B61]">{sub}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2.5 shrink-0 pt-1">{actions}</div>}
    </header>
  );
}

/** KPI card in the overview's exact pattern. */
export function KpiCard({
  label, value, sub, accent = "#0A7C42", className = "",
}: {
  label: string; value: React.ReactNode; sub?: React.ReactNode;
  accent?: string; className?: string;
}) {
  return (
    <article className={`pm-card min-w-0 p-3.5 sm:p-5 ${className}`}>
      <span aria-hidden="true" className="mb-3 block h-[3px] w-8 rounded-full" style={{ background: accent }} />
      <p className="pm-label leading-snug">{label}</p>
      <div className="mt-2 min-w-0 text-[1.05rem] font-bold leading-tight text-[#0C1210] sm:text-[1.3rem]">{value}</div>
      {sub && <p className="mt-1.5 text-[0.72rem] leading-snug text-[#7A8A80]">{sub}</p>}
    </article>
  );
}

/** Search field with line icon; full width on phones. */
export function SearchBox({
  value, onChange, placeholder, label,
}: {
  value: string; onChange: (v: string) => void; placeholder: string; label: string;
}) {
  return (
    <label className="relative block min-w-0 flex-1 sm:max-w-[320px]">
      <span className="sr-only">{label}</span>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[#7A8A80]">
        <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
      </svg>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={`${INPUT_CLS} pl-10`}
      />
    </label>
  );
}

/** Accessible switch, brand green when on. */
export function Toggle({
  checked, onChange, label, disabled,
}: {
  checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean;
}) {
  return (
    <button
      type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-7 w-12 shrink-0 rounded-full transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${checked ? "bg-[#0A7C42]" : "bg-[#DCE5DF]"}`}
    >
      <span aria-hidden="true" className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-all ${checked ? "left-6" : "left-1"}`} />
    </button>
  );
}

/** Inline notice strip (error / warn / ok), honest-state workhorse. */
export function Banner({
  tone = "warn", children, action,
}: {
  tone?: "warn" | "error" | "ok" | "info"; children: React.ReactNode; action?: React.ReactNode;
}) {
  const tones = {
    warn: "border-[#E8A13A]/50 bg-[#FBF3DF] text-[#7A5510]",
    error: "border-[#D92D20]/35 bg-[#D92D20]/[0.06] text-[#B42318]",
    ok: "border-[#0A7C42]/35 bg-[#EAF4EE] text-[#052E22]",
    info: "border-[#DCE5DF] bg-[#F7FAF8] text-[#33413A]",
  } as const;
  return (
    <div className={`flex flex-wrap items-center gap-3 rounded-2xl border px-4 py-3 text-[0.86rem] leading-relaxed ${tones[tone]}`}>
      <div className="min-w-[200px] flex-1">{children}</div>
      {action}
    </div>
  );
}

/** Method identity: label + brand colour + line glyph. */
export const METHOD_META: Record<string, { label: string; short: string; color: string }> = {
  mobile_money: { label: "Mobile money", short: "MoMo", color: "#0A7C42" },
  card: { label: "Card", short: "Card", color: "#D92D20" },
  bank_transfer: { label: "Bank transfer", short: "Bank", color: "#052E22" },
};
export function methodMeta(method: string) {
  return METHOD_META[method] ?? { label: method.replace(/_/g, " "), short: method.replace(/_/g, " "), color: "#7A8A80" };
}

export function MethodIcon({ method, size = 16 }: { method: string; size?: number }) {
  const common = {
    width: size, height: size, viewBox: "0 0 24 24", fill: "none",
    stroke: "currentColor", strokeWidth: 1.9, strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const, "aria-hidden": true,
  };
  if (method === "card")
    return <svg {...common}><rect x="3" y="5.5" width="18" height="13" rx="2.2" /><path d="M3 10h18M6.5 14.8h4" /></svg>;
  if (method === "bank_transfer")
    return <svg {...common}><path d="M4 9.2 12 4l8 5.2" /><path d="M6 9.2V17M10 9.2V17M14 9.2V17M18 9.2V17" /><path d="M4.5 17h15M4.5 20.2h15" /></svg>;
  return <svg {...common}><rect x="7" y="2.5" width="10" height="19" rx="2.4" /><path d="M10.8 18.6h2.4" /></svg>;
}

/** Coloured method tile used in tables and cards. */
export function MethodTile({ method, size = 38 }: { method: string; size?: number }) {
  const meta = methodMeta(method);
  return (
    <span
      aria-hidden="true"
      className="grid shrink-0 place-items-center rounded-xl"
      style={{ width: size, height: size, background: `${meta.color}14`, color: meta.color }}
    >
      <MethodIcon method={method} size={Math.round(size * 0.46)} />
    </span>
  );
}

/** Initials avatar disc, deterministic brand tint. */
export function Initials({ name, size = 40 }: { name: string; size?: number }) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = ((parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? "")).toUpperCase();
  const tints = ["#0A7C42", "#D92D20", "#052E22", "#128A4E", "#B42318"];
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const color = tints[h % tints.length];
  return (
    <span
      aria-hidden="true"
      className="grid shrink-0 place-items-center rounded-full font-bold"
      style={{ width: size, height: size, background: `${color}16`, color, fontSize: Math.round(size * 0.36) }}
    >
      {letters}
    </span>
  );
}

/** Copy-to-clipboard button with honest failure state. */
export function CopyButton({
  text, label = "Copy", className = "",
}: {
  text: string; label?: string; className?: string;
}) {
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  return (
    <button
      type="button"
      className={`${BTN_GHOST} ${className}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setState("ok");
        } catch {
          setState("fail");
        }
        window.setTimeout(() => setState("idle"), 1800);
      }}
    >
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" />
      </svg>
      {state === "ok" ? "Copied" : state === "fail" ? "Copy blocked" : label}
    </button>
  );
}
