/**
 * Shared building blocks for the admin console (v7).
 *
 * One visual language across every admin page: white cards on a
 * mint-gray ground, deep-green #052E22 surfaces, green #0A7C42
 * accents, red #D92D20 reserved for the console's signal colour
 * (active nav, danger, needs-attention), Sora headings via
 * .type-display, JetBrains Mono labels/figures via .type-mono.
 *
 * Every page composes from these so loading / empty / error /
 * demo states look designed everywhere, not improvised per page.
 */

import Link from "next/link";

/* ── Class constants ─────────────────────────────────────────────── */

export const inputCls =
  "w-full px-3.5 py-2.5 rounded-xl bg-white border border-[#DCE5DF] text-[0.92rem] text-[#0C1210] placeholder:text-[#9AA79E] outline-none transition focus:border-[#0A7C42] focus:ring-4 focus:ring-[#0A7C42]/10 disabled:opacity-50 disabled:bg-[#F4F7F5]";
export const labelCls = "type-label text-[0.82rem] text-[#33413A]";
export const hintCls = "text-[0.76rem] text-[#7A8A80] leading-relaxed";

export const BTN_PRIMARY =
  "type-label inline-flex items-center justify-center gap-2 text-[0.86rem] px-5 py-2.5 rounded-full bg-[#052E22] text-white shadow-[0_10px_24px_-10px_rgba(5,46,34,0.55)] transition hover:bg-[#0A7C42] active:scale-[0.98] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none whitespace-nowrap";
export const BTN_RED =
  "type-label inline-flex items-center justify-center gap-2 text-[0.86rem] px-5 py-2.5 rounded-full bg-[#D92D20] text-white shadow-[0_10px_24px_-10px_rgba(217,45,32,0.6)] transition hover:bg-[#B42318] active:scale-[0.98] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none whitespace-nowrap";
export const BTN_GHOST =
  "type-label inline-flex items-center justify-center gap-2 text-[0.86rem] px-4 py-2.5 rounded-full border border-[#DCE5DF] bg-white text-[#33413A] transition hover:border-[#0A7C42] hover:text-[#052E22] active:scale-[0.98] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap";
export const BTN_SOFT =
  "type-label inline-flex items-center justify-center gap-2 text-[0.84rem] px-4 py-2 rounded-full bg-[#EAF4EE] text-[#052E22] transition hover:bg-[#D9EBDF] active:scale-[0.98] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap";
export const BTN_DANGER_GHOST =
  "type-label inline-flex items-center justify-center gap-2 text-[0.84rem] px-4 py-2 rounded-full border border-[#D92D20]/40 bg-white text-[#B42318] transition hover:bg-[#FDECEC] active:scale-[0.98] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap";

/* ── Icons (SVG line icons, zero emoji) ──────────────────────────── */

export type IconProps = { size?: number; className?: string };
function base(p: IconProps, children: React.ReactNode) {
  return (
    <svg
      width={p.size ?? 18}
      height={p.size ?? 18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={p.className ?? "shrink-0"}
    >
      {children}
    </svg>
  );
}
export const IconGrid = (p: IconProps) =>
  base(p, (<><rect x="3.5" y="3.5" width="7" height="7" rx="1.8" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.8" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.8" /><rect x="13.5" y="13.5" width="7" height="7" rx="1.8" /></>));
export const IconClock = (p: IconProps) =>
  base(p, (<><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>));
export const IconSend = (p: IconProps) =>
  base(p, (<><path d="M21 3 10.5 13.5" /><path d="M21 3l-6.8 18-3.7-7.5L3 9.8 21 3Z" /></>));
export const IconWallet = (p: IconProps) =>
  base(p, (<><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5h11A2.5 2.5 0 0 1 20 7.5v9A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5v-9Z" /><path d="M15.5 12h.01" strokeWidth="2.6" /></>));
export const IconRefund = (p: IconProps) =>
  base(p, (<><path d="M4 9a8 8 0 0 1 14.5-3.2L21 8" /><path d="M21 3.5V8h-4.5" /><path d="M20 15a8 8 0 0 1-14.5 3.2L3 16" /><path d="M3 20.5V16h4.5" /></>));
export const IconSweep = (p: IconProps) =>
  base(p, (<><path d="M4 17c3-1 5-4 6-8l1.5-4.5" /><path d="M13.5 4.5 20 11" /><path d="M3 21h18" /><path d="M7 21c.5-2 2-3.5 4-4" /></>));
export const IconDoc = (p: IconProps) =>
  base(p, (<><path d="M6 3.5h8L19 8v12.5H6v-17Z" /><path d="M13.5 3.5V8.5H19" /><path d="M9 13h6M9 16.5h4" /></>));
export const IconStore = (p: IconProps) =>
  base(p, (<><path d="M4.5 9.5 6 4h12l1.5 5.5a3.2 3.2 0 0 1-6.4 0 3.2 3.2 0 0 1-6.4 0 3.2 3.2 0 0 1-2.2-1Z" /><path d="M5.5 13v7h13v-7" /><path d="M9.5 20v-4.5h5V20" /></>));
export const IconSettings = (p: IconProps) =>
  base(p, (<><circle cx="12" cy="12" r="3.2" /><path d="M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3M6 6l2.1 2.1M15.9 15.9 18 18M18 6l-2.1 2.1M8.1 15.9 6 18" /></>));
export const IconShield = (p: IconProps) =>
  base(p, (<><path d="M12 3l7 2.8v5.4c0 4.6-3 7.8-7 9.3-4-1.5-7-4.7-7-9.3V5.8L12 3Z" /><path d="m9 11.8 2.2 2.2L15.4 9.6" /></>));
export const IconCheck = (p: IconProps) => base(p, <path d="m4.5 12.5 5 5L19.5 7" />);
export const IconAlert = (p: IconProps) =>
  base(p, (<><path d="M12 4 2.8 20h18.4L12 4Z" /><path d="M12 10v4.5" /><path d="M12 17.2h.01" strokeWidth="2.6" /></>));
export const IconArrowRight = (p: IconProps) =>
  base(p, (<><path d="M4 12h15" /><path d="m14 6 6 6-6 6" /></>));
export const IconChevron = (p: IconProps) => base(p, <path d="m9 5 7 7-7 7" />);
export const IconSearch = (p: IconProps) =>
  base(p, (<><circle cx="11" cy="11" r="7" /><path d="m20 20-3.8-3.8" /></>));
export const IconPhone = (p: IconProps) =>
  base(p, (<><rect x="7" y="2.5" width="10" height="19" rx="2.4" /><path d="M10.8 18.6h2.4" /></>));
export const IconCard = (p: IconProps) =>
  base(p, (<><rect x="3" y="5.5" width="18" height="13" rx="2.2" /><path d="M3 10h18" /><path d="M6.5 14.8h4" /></>));
export const IconBank = (p: IconProps) =>
  base(p, (<><path d="M4 9.2 12 4l8 5.2" /><path d="M6 9.2V17M10 9.2V17M14 9.2V17M18 9.2V17" /><path d="M4.5 17h15" /><path d="M4.5 20.2h15" /></>));
export const IconEye = (p: IconProps) =>
  base(p, (<><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" /><circle cx="12" cy="12" r="3" /></>));
export const IconX = (p: IconProps) => base(p, (<><path d="M6 6l12 12M18 6L6 18" /></>));
export const IconLock = (p: IconProps) =>
  base(p, (<><rect x="5" y="10.5" width="14" height="9.5" rx="2" /><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" /><path d="M12 15.2h.01" strokeWidth="2.6" /></>));
export const IconRefresh = (p: IconProps) =>
  base(p, (<><path d="M20 12a8 8 0 1 1-2.3-5.6L20 8" /><path d="M20 3.5V8h-4.5" /></>));
export const IconBolt = (p: IconProps) =>
  base(p, <path d="M13 2.5 4.5 13.5H11L9.8 21.5 18.5 10H12L13 2.5Z" />);
export const IconScale = (p: IconProps) =>
  base(p, (<><path d="M12 4v16M7 20h10" /><path d="M12 6 6 7m6-1 6 1" /><path d="m6 7-2.5 5a3.4 3.4 0 0 0 5 0L6 7ZM18 7l-2.5 5a3.4 3.4 0 0 0 5 0L18 7Z" /></>));

/* ── Notice ──────────────────────────────────────────────────────── */

export function Notice({
  tone,
  children,
}: {
  tone: "ok" | "warn" | "error";
  children: React.ReactNode;
}) {
  const tones = {
    ok: "bg-[#EAF4EE] border-[#0A7C42]/35 text-[#14532D]",
    warn: "bg-[#FBF3DF] border-[#E8A13A]/55 text-[#7A5510]",
    error: "bg-[#FDECEC] border-[#D92D20]/40 text-[#8F1D14]",
  };
  const Icon = tone === "ok" ? IconCheck : IconAlert;
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={`flex items-start gap-2.5 text-[0.87rem] leading-relaxed rounded-2xl px-4 py-3 border ${tones[tone]}`}
    >
      <Icon size={17} className="shrink-0 mt-[1px]" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/* ── Pill ────────────────────────────────────────────────────────── */

const PILL_TONES: Record<string, string> = {
  mint: "bg-[#EAF4EE] text-[#14532D] border-[#0A7C42]/35",
  // Solid green — reserved for Paid, so a finished payout
  // never reads the same as an approved one waiting to go out
  // (owner order, 2026-11-27).
  green: "bg-[#15803d] text-white border-[#15803d]",
  warn: "bg-[#FBF3DF] text-[#7A5510] border-[#E8A13A]/60",
  red: "bg-[#FDECEC] text-[#B42318] border-[#D92D20]/40",
  solidRed: "bg-[#D92D20] text-white border-[#D92D20]",
  neutral: "bg-[#F4F7F5] text-[#5B6B61] border-[#DCE5DF]",
  indigo: "bg-[#EEF2FF] text-[#3B4BC0] border-[#C7D2FE]",
  dark: "bg-[#052E22] text-white border-[#052E22]",
};

export type PillTone = keyof typeof PILL_TONES;

export function Pill({
  tone = "neutral",
  dot = false,
  children,
}: {
  tone?: PillTone;
  dot?: boolean;
  children: React.ReactNode;
}) {
  return (
    <span
      className={`type-mono inline-flex items-center gap-1.5 text-[0.64rem] font-medium px-2.5 py-[3px] rounded-full border whitespace-nowrap uppercase tracking-[0.06em] ${PILL_TONES[tone]}`}
    >
      {dot && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

export function DemoTag() {
  return (
    <span className="type-mono inline-flex items-center gap-1.5 text-[0.6rem] font-semibold px-2 py-[3px] rounded-full bg-[#E8A13A] text-[#3D2A05] uppercase tracking-[0.12em] whitespace-nowrap">
      Demo
    </span>
  );
}

/* ── Page header ─────────────────────────────────────────────────── */

export function PageHeader({
  title,
  eyebrow = "Admin console",
  actions,
  children,
}: {
  title: string;
  eyebrow?: string;
  actions?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
      <div className="min-w-[min(100%,280px)] flex-1">
        <p className="pm-label !text-[#B42318]">{eyebrow}</p>
        <h1 className="type-display text-[1.7rem] sm:text-[2rem] text-[#0C1210] mt-1.5">{title}</h1>
        {children && (
          <p className="text-[0.9rem] text-[#5B6B61] mt-1.5 max-w-[68ch] leading-relaxed">{children}</p>
        )}
      </div>
      {actions && <div className="flex min-w-0 max-w-full basis-full items-center gap-2 flex-wrap sm:basis-auto">{actions}</div>}
    </div>
  );
}

/* ── Cards ───────────────────────────────────────────────────────── */

export function SectionCard({
  title,
  sub,
  actions,
  children,
  className = "",
  pad = true,
  id,
}: {
  title?: string;
  sub?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  pad?: boolean;
  id?: string;
}) {
  return (
    <section id={id} className={`pm-card overflow-hidden scroll-mt-24 ${className}`}>
      {title && (
        <div className="flex flex-wrap items-start gap-3 px-4 sm:px-5 pt-4 sm:pt-5 pb-3">
          <div className="flex-1 min-w-[min(100%,230px)]">
            <h2 className="type-display text-[1.05rem] text-[#0C1210]">{title}</h2>
            {sub && <p className="text-[0.83rem] text-[#5B6B61] mt-0.5 leading-relaxed max-w-[64ch]">{sub}</p>}
          </div>
          {actions && <div className="flex w-full min-w-0 max-w-full basis-full items-center gap-2 flex-wrap sm:w-auto sm:basis-auto">{actions}</div>}
        </div>
      )}
      <div className={pad ? "px-4 sm:px-5 pb-4 sm:pb-5" : ""}>{children}</div>
    </section>
  );
}

export function StatCard({
  label,
  children,
  sub,
  accent = "#0A7C42",
}: {
  label: string;
  children: React.ReactNode;
  sub?: string;
  accent?: string;
}) {
  return (
    <div className="pm-card p-4 sm:p-5 relative overflow-hidden">
      <span className="absolute left-0 top-0 bottom-0 w-1" style={{ background: accent }} aria-hidden="true" />
      <p className="pm-label">{label}</p>
      <div className="pm-num text-[1.45rem] sm:text-[1.6rem] font-bold leading-none text-[#0C1210] mt-2">{children}</div>
      {sub && <p className="text-[0.78rem] text-[#5B6B61] mt-2 leading-relaxed">{sub}</p>}
    </div>
  );
}

export function KpiCard({
  label,
  value,
  sub,
  icon,
  tone = "green",
  href,
}: {
  label: string;
  value: React.ReactNode;
  sub?: string;
  icon?: React.ReactNode;
  tone?: "green" | "red" | "amber" | "dark" | "neutral";
  href?: string;
}) {
  const tones = {
    green: "bg-[#EAF4EE] text-[#0A7C42]",
    red: "bg-[#FDECEC] text-[#D92D20]",
    amber: "bg-[#FBF3DF] text-[#B47A12]",
    dark: "bg-[#052E22] text-[#6CE9A6]",
    neutral: "bg-[#F4F7F5] text-[#5B6B61]",
  };
  const inner = (
    <>
      <div className="flex items-start justify-between gap-3">
        <p className="pm-label pt-1">{label}</p>
        {icon && (
          <span className={`grid place-items-center h-9 w-9 rounded-xl shrink-0 ${tones[tone]}`}>{icon}</span>
        )}
      </div>
      <div className="pm-num text-[1.55rem] sm:text-[1.75rem] font-bold leading-none text-[#0C1210] mt-2.5 break-words">
        {value}
      </div>
      {sub && <p className="text-[0.79rem] text-[#5B6B61] mt-2 leading-relaxed">{sub}</p>}
    </>
  );
  const cls = "pm-card p-4 sm:p-5 block min-w-0";
  return href ? (
    <Link href={href} className={`${cls} transition hover:border-[#0A7C42]/50 hover:shadow-[0_16px_36px_-18px_rgba(5,46,34,0.35)]`}>
      {inner}
    </Link>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

/* ── Filter chips + search ───────────────────────────────────────── */

export function FilterChips<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: Array<{ value: T; label: string; count?: number }>;
  value: T;
  onChange: (v: T) => void;
  ariaLabel?: string;
}) {
  return (
    <div className="flex gap-1.5 flex-wrap" role="group" aria-label={ariaLabel}>
      {options.map((o) => {
        const active = value === o.value;
        return (
          <button
            key={o.value || "all"}
            onClick={() => onChange(o.value)}
            aria-pressed={active}
            className={`inline-flex items-center gap-1.5 text-[0.82rem] font-medium px-3.5 py-2 rounded-full border cursor-pointer transition active:scale-[0.97] ${
              active
                ? "bg-[#052E22] text-white border-[#052E22] shadow-[0_8px_20px_-8px_rgba(5,46,34,0.6)]"
                : "bg-white border-[#DCE5DF] text-[#5B6B61] hover:border-[#0A7C42] hover:text-[#052E22]"
            }`}
          >
            {o.label}
            {o.count !== undefined && (
              <span
                className={`type-mono text-[0.64rem] px-1.5 py-px rounded-full ${
                  active ? "bg-[#D92D20] text-white" : "bg-[#F4F7F5] text-[#7A8A80]"
                }`}
              >
                {o.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function SearchInput({
  value,
  onChange,
  placeholder,
  label,
  className = "",
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  label: string;
  className?: string;
}) {
  return (
    <div className={`relative ${className}`}>
      <IconSearch
        size={16}
        className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#7A8A80] pointer-events-none"
      />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
        className="w-full h-10 rounded-full border border-[#DCE5DF] bg-white pl-10 pr-9 text-[0.86rem] text-[#0C1210] placeholder:text-[#9AA79E] outline-none transition focus:border-[#0A7C42] focus:ring-4 focus:ring-[#0A7C42]/10"
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label="Clear search"
          className="absolute right-2 top-1/2 -translate-y-1/2 grid place-items-center h-6 w-6 rounded-full text-[#7A8A80] hover:bg-[#F4F7F5] hover:text-[#0C1210] cursor-pointer"
        >
          <IconX size={13} />
        </button>
      )}
    </div>
  );
}

/* ── Toggle switch ───────────────────────────────────────────────── */

export function Toggle({
  on,
  onClick,
  disabled,
  label,
  dangerWhenOff = false,
}: {
  on: boolean;
  onClick: () => void;
  disabled?: boolean;
  label: string;
  dangerWhenOff?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className={`shrink-0 relative w-14 h-8 rounded-full transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
        on ? "bg-[#0A7C42]" : dangerWhenOff ? "bg-[#D92D20]" : "bg-[#C9D4CC]"
      }`}
    >
      <span
        className={`absolute top-1 left-1 w-6 h-6 rounded-full bg-white shadow transition-transform ${
          on ? "translate-x-6" : "translate-x-0"
        }`}
      />
    </button>
  );
}

/* ── Avatar (initials, brand palette) ────────────────────────────── */

const AVATAR_BG = ["#052E22", "#0A7C42", "#14532D", "#7A1F16", "#0B4F3A", "#5B3A0E"];
export function Avatar({ name, size = 40 }: { name: string; size?: number }) {
  const initials =
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]!.toUpperCase())
      .join("") || "?";
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return (
    <span
      aria-hidden="true"
      className="grid place-items-center rounded-full text-white font-bold shrink-0 select-none"
      style={{
        width: size,
        height: size,
        background: AVATAR_BG[hash % AVATAR_BG.length],
        fontSize: Math.round(size * 0.36),
      }}
    >
      {initials}
    </span>
  );
}

/* ── Progress + facts ────────────────────────────────────────────── */

export function ProgressBar({ value, tone = "#0A7C42" }: { value: number; tone?: string }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div
      className="h-1.5 rounded-full bg-[#E3EBE5] overflow-hidden"
      role="progressbar"
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, background: tone }} />
    </div>
  );
}

export function Fact({
  label,
  children,
  mono = false,
}: {
  label: string;
  children: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="pm-label">{label}</dt>
      <dd
        className={`text-[0.92rem] text-[#0C1210] mt-1 break-words leading-snug ${
          mono ? "type-mono text-[0.86rem]" : "font-medium"
        }`}
      >
        {children}
      </dd>
    </div>
  );
}

/* ── Loading / empty / error / demo states ───────────────────────── */

export function SkeletonCards({
  n = 4,
  className = "grid-cols-2 lg:grid-cols-4",
}: {
  n?: number;
  className?: string;
}) {
  return (
    <div className={`grid gap-3 sm:gap-4 ${className} animate-pulse`} aria-label="Loading">
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className="pm-card p-4 sm:p-5">
          <div className="h-3 w-20 rounded bg-[#E3EBE5]" />
          <div className="h-8 w-24 rounded-lg bg-[#E3EBE5] mt-3" />
          <div className="h-3 w-28 rounded bg-[#EDF2EE] mt-3" />
        </div>
      ))}
    </div>
  );
}

export function SkeletonRows({ n = 4 }: { n?: number }) {
  return (
    <div className="grid gap-3 animate-pulse" aria-label="Loading">
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className="pm-card p-4 sm:p-5 flex items-center gap-4">
          <div className="h-10 w-10 rounded-full bg-[#E3EBE5] shrink-0" />
          <div className="flex-1 min-w-0 grid gap-2">
            <div className="h-3.5 w-2/5 max-w-[220px] rounded bg-[#E3EBE5]" />
            <div className="h-3 w-3/5 max-w-[320px] rounded bg-[#EDF2EE]" />
          </div>
          <div className="h-7 w-20 rounded-full bg-[#E3EBE5] shrink-0 hidden sm:block" />
        </div>
      ))}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  body,
  action,
}: {
  icon?: React.ReactNode;
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="pm-card px-5 py-10 sm:py-12 text-center">
      <div className="mx-auto grid place-items-center h-14 w-14 rounded-2xl bg-[#EAF4EE] text-[#0A7C42]">
        {icon ?? <IconCheck size={26} />}
      </div>
      <p className="type-display text-[1.1rem] text-[#0C1210] mt-4">{title}</p>
      <p className="text-[0.88rem] text-[#5B6B61] mt-1.5 max-w-[46ch] mx-auto leading-relaxed">{body}</p>
      {action && <div className="mt-5 flex justify-center gap-2 flex-wrap">{action}</div>}
    </div>
  );
}

export function ErrorState({
  title,
  body,
  detail,
  onRetry,
  signIn = false,
}: {
  title: string;
  body: string;
  detail?: string | null;
  onRetry?: () => void;
  signIn?: boolean;
}) {
  return (
    <div className="pm-card px-5 py-10 sm:py-12 text-center">
      <div className="mx-auto grid place-items-center h-14 w-14 rounded-2xl bg-[#FDECEC] text-[#D92D20]">
        <IconAlert size={26} />
      </div>
      <p className="type-display text-[1.15rem] text-[#0C1210] mt-4">{title}</p>
      <p className="text-[0.9rem] text-[#5B6B61] mt-1.5 max-w-[52ch] mx-auto leading-relaxed">{body}</p>
      {detail && <p className="type-mono text-[0.72rem] text-[#7A8A80] mt-3 break-words">{detail}</p>}
      <div className="mt-6 flex justify-center gap-2 flex-wrap">
        {signIn && (
          <Link href="/admin/login" className={BTN_PRIMARY}>
            <IconLock size={15} /> Sign in to the console
          </Link>
        )}
        {onRetry && (
          <button type="button" onClick={onRetry} className={signIn ? BTN_GHOST : BTN_PRIMARY}>
            <IconRefresh size={15} /> Try again
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The demo-preview banner. Shown only when the backend did not
 * answer (never on 401/403 — those get sign-in / access states).
 * Everything under it is sample data, labelled, with actions
 * disabled: it exists so the console is reviewable offline and
 * must never be mistaken for real money or real merchants.
 */
export function DemoBanner({ detail, onRetry }: { detail?: string | null; onRetry?: () => void }) {
  return (
    <div className="rounded-2xl border border-[#E8A13A]/60 bg-[#FBF3DF] px-4 py-3.5 flex flex-wrap items-start gap-x-3 gap-y-2">
      <DemoTag />
      <p className="text-[0.87rem] text-[#7A5510] leading-relaxed flex-1 min-w-[220px]">
        <span className="font-semibold">Demo preview.</span>{" "}The backend didn&apos;t answer, so this page is
        showing sample data to review the layout. Nothing here is real money, and actions are disabled
        until the backend is reachable.
        {detail && (
          <span className="type-mono block text-[0.7rem] mt-1 opacity-80 break-words">{detail}</span>
        )}
      </p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="type-label shrink-0 inline-flex items-center gap-2 text-[0.82rem] px-4 py-2 rounded-full bg-[#052E22] text-white transition hover:bg-[#0A7C42] active:scale-[0.98] cursor-pointer"
        >
          <IconRefresh size={14} /> Retry backend
        </button>
      )}
    </div>
  );
}

/** Classify a failed admin API call for state rendering. */
export function classifyAdminError(e: unknown): {
  kind: "auth" | "forbidden" | "unreachable";
  message: string;
} {
  const status = (e as { status?: number })?.status;
  const message = e instanceof Error ? e.message : "Something went wrong.";
  if (status === 401) return { kind: "auth", message };
  if (status === 403) return { kind: "forbidden", message };
  return { kind: "unreachable", message };
}
