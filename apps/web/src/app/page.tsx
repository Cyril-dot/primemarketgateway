import { Fragment, type ReactNode } from "react";
import Link from "next/link";
import { Wordmark } from "@/components/ui/Mark";
import { MobileNav } from "@/components/marketing/MobileNav";

/** PrimeMarket Pay landing.
 *  Palette: deep green #052E22, green #0A7C42, red #D92D20,
 *  mint #F2F8F4, ink #0C1210. Sora headings / Inter body /
 *  JetBrains Mono (loaded in layout.tsx).
 *  Design patterns inspired by modern payment platforms;
 *  all copy, marks and figures here are our own.
 *  No invented volumes, customers, awards or uptime claims —
 *  every preview is labelled DEMO and uses generic names.
 *  Fees are admin-set platform rates, fetched live from the
 *  backend (GET /v1/rates) at render; the 3% / 5% figures are
 *  only the labelled starting-rate fallback when it is
 *  unreachable. */

const wrap = "w-full max-w-[1180px] mx-auto px-5 sm:px-8";
const DEEP = "#052E22";
const GREEN = "#0A7C42";
const RED = "#D92D20";
const INK = "#0C1210";
const MINT = "#F2F8F4";

function Icon({ d, size = 22, color = GREEN, sw = 1.8 }: { d: string; size?: number; color?: string; sw?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <path d={d} />
    </svg>
  );
}
const I = {
  phone: "M7 2h10v20H7z M11 18h2",
  card: "M2 6h20v12H2z M2 10h20 M6 15h4",
  bank: "M3 21h18 M4 10h16 M6 10v8 M10 10v8 M14 10v8 M18 10v8 M12 3l9 5H3z",
  link: "M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.5 1.5 M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7L12.5 18.5",
  code: "M8 6l-6 6 6 6 M16 6l6 6-6 6",
  key: "M14 10a4 4 0 1 0-4 4c.5 0 1-.1 1.4-.3L21 20v-4h-4v-4h-3.6A4 4 0 0 0 14 10z M7 11h.01",
  chart: "M4 20V10 M10 20V4 M16 20v-8 M2 20h20",
  bolt: "M13 2L4 14h6l-1 8 9-12h-6z",
  shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z M9 12l2 2 4-4",
  refund: "M21 12a9 9 0 1 1-3-6.7 M21 3v6h-6",
  check: "M4 12.5l5 5L20 6.5",
  arrow: "M4 12h15 M13 6l6 6-6 6",
  wallet: "M3 7a2 2 0 0 1 2-2h13a1 1 0 0 1 1 1v2 M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2H5a2 2 0 0 1-2-2z M16.5 14.5h.01",
  lock: "M6 11V8a6 6 0 0 1 12 0v3 M5 11h14v10H5z M12 15v3",
  eye: "M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  copy: "M9 9h11v11H9z M5 15H4V4h11v1",
  qr: "M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h3v3h-3z M20 14v.01 M17 20h3 M20 17v.01",
};

function Eyebrow({ children, light = false }: { children: ReactNode; light?: boolean }) {
  return (
    <p className="inline-flex items-center gap-2.5 text-[0.78rem] font-bold tracking-[0.14em] uppercase" style={{ color: light ? "#6CE9A6" : GREEN }}>
      <span className="w-7 h-[3px] rounded-full" style={{ background: RED }} />
      {children}
    </p>
  );
}

function Check({ children, light = false }: { children: ReactNode; light?: boolean }) {
  return (
    <li className={`flex items-start gap-2.5 text-[0.95rem] leading-relaxed ${light ? "text-emerald-50/85" : "text-slate-600"}`}>
      <span className="mt-0.5 inline-flex w-5 h-5 rounded-full items-center justify-center shrink-0" style={{ background: light ? "rgba(108,233,166,0.18)" : "#E3F3E9" }}>
        <Icon d={I.check} size={12} color={light ? "#6CE9A6" : GREEN} sw={2.6} />
      </span>
      <span>{children}</span>
    </li>
  );
}

const METHOD_CHIPS: [string, string][] = [
  ["MTN MoMo", "#E8A13A"],
  ["Telecel Cash", RED],
  ["AT Money", "#2563EB"],
  ["Visa", "#1A3FA0"],
  ["Mastercard", "#C2410C"],
  ["Bank transfer", GREEN],
];

/* ── Platform rates (admin-set) ──────────────────────────────
   Fetched server-side from the live backend so an admin rate
   change reaches the homepage without a redeploy. Tolerant of
   field naming (bps or percent, flat or nested) while the
   endpoint settles; anything unreadable falls back to the
   starting rates, labelled as such in the pricing section. */
interface Rates { customerPct: number; withdrawalPct: number; live: boolean }
const STARTING_RATES: Rates = { customerPct: 3, withdrawalPct: 5, live: false };

function pickPct(obj: Record<string, unknown>, bpsNames: string[], pctNames: string[]): number | null {
  for (const name of bpsNames) {
    const v = obj[name];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 10_000) return v / 100;
  }
  for (const name of pctNames) {
    const v = obj[name];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100) return v;
  }
  // Bare *_rate fields are fractions (0.01 = 1%) when below 1.
  for (const name of pctNames) {
    if (!name.endsWith("_percent")) continue;
    const v = obj[name.replace(/_percent$/, "_rate")];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1) return v * 100;
  }
  return null;
}

async function getRates(): Promise<Rates> {
  try {
    const apiBase = process.env.PRIMEMARKETPAY_API_URL ?? "https://primemarketgateway.onrender.com";
    const res = await fetch(`${apiBase}/v1/rates`, {
      next: { revalidate: 60 },
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) return STARTING_RATES;
    const body = (await res.json()) as Record<string, unknown>;
    const root = (body.rates ?? body.data ?? body) as Record<string, unknown>;
    const nested = (key: string) =>
      (typeof root[key] === "object" && root[key] !== null ? (root[key] as Record<string, unknown>) : {});
    const customerPct =
      pickPct(root, ["customer_bps", "customer_fee_bps", "customerBps", "customerFeeBps"],
              ["customer_percent", "customer_fee_percent", "customer_rate_percent", "customerPercent", "customerFeePercent"]) ??
      pickPct(nested("customer"), ["bps", "fee_bps"], ["percent", "fee_percent", "rate_percent"]);
    const withdrawalPct =
      pickPct(root, ["withdrawal_bps", "withdrawals_bps", "withdrawal_fee_bps", "payout_bps", "payout_fee_bps", "withdrawalBps", "withdrawalsBps", "payoutBps"],
              ["withdrawal_percent", "withdrawals_percent", "withdrawal_fee_percent", "withdrawal_rate_percent", "payout_percent", "payout_fee_percent", "withdrawalPercent", "withdrawalsPercent", "payoutPercent"]) ??
      pickPct(nested("withdrawals"), ["bps", "fee_bps"], ["percent", "fee_percent", "rate_percent"]) ??
      pickPct(nested("withdrawal"), ["bps", "fee_bps"], ["percent", "fee_percent", "rate_percent"]) ??
      pickPct(nested("payouts"), ["bps", "fee_bps"], ["percent", "fee_percent", "rate_percent"]);
    if (customerPct === null || withdrawalPct === null) return STARTING_RATES;
    return { customerPct, withdrawalPct, live: true };
  } catch {
    return STARTING_RATES;
  }
}

const fmtPct = (pct: number) => `${Number(pct.toFixed(2))}%`;
const fmtCedi = (amount: number) =>
  `GH₵ ${amount.toLocaleString("en-GH", {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;

const FAQS: [string, string][] = [
  ["How do I start collecting?", "Create an account and complete the short merchant application. Once it is approved, your dashboard and API keys open — share a payment link or integrate the API, and live collections switch on."],
  ["Which payment methods can my customers use?", "Mobile Money (MTN, Telecel, AT), cards and bank transfer from one hosted checkout. Every method runs through Paystack — MoMo direct push, card and bank hosted checkout — and is enabled per merchant, so your checkout only ever shows methods that can actually take money."],
  ["When do I get my money?", "Successful collections land in your PrimeMarket Pay balance. Payouts are next day and need admin authorization: today's collections open tomorrow, then you request a payout to mobile money or bank from the dashboard."],
  ["What does it cost?", "__COST_ANSWER__"],
  ["Do I need a website?", "No. Payment links and QR codes work on their own — in chat, on social media, or printed at your counter. If you do have a site or app, the API and hosted checkout plug straight in."],
  ["How do I know a payment really succeeded?", "Every payment carries a status in your dashboard, and signed webhooks tell your system the moment money lands. You never have to trust a customer's screenshot again."],
];

/* Deterministic QR-style pattern for the payment-link fragment.
   Decorative only — it does not encode anything. */
const QR_CELLS = Array.from({ length: 121 }, (_, i) => {
  const x = i % 11, y = Math.floor(i / 11);
  const corner = (x < 3 && y < 3) || (x > 7 && y < 3) || (x < 3 && y > 7);
  if (corner) {
    const cx = x > 7 ? x - 8 : x, cy = y > 7 ? y - 8 : y;
    return cx === 1 && cy === 1 ? true : cx === 0 || cx === 2 || cy === 0 || cy === 2;
  }
  return (x * 7 + y * 13 + x * y * 3) % 5 < 2;
});

export default async function Home() {
  const rates = await getRates();
  const prompted = 1000 * (1 + rates.customerPct / 100);
  const credited = 1000;
  const paidOut = credited * (1 - rates.withdrawalPct / 100);
  const faqs = FAQS.map(([q, a]): [string, string] =>
    a === "__COST_ANSWER__"
      ? [q, `Your customer pays a ${fmtPct(rates.customerPct)} customer fee on top — the ${rates.live ? "current" : "starting"} platform default; an admin can set a custom % for your merchant account (at 5%, a GH₵100 payment prompts GH₵105) — and you are credited the full amount you asked for, with no deduction at settlement. Withdrawals carry ${fmtPct(rates.withdrawalPct)}, and there is no monthly fee to start. Collect GH₵1,000 and your customer is prompted ${fmtCedi(prompted)} while ${fmtCedi(credited)} is credited to you in full; withdraw that and ${fmtCedi(paidOut)} is paid out. Every fee is shown before you confirm.`]
      : [q, a],
  );
  return (
    <div className="bg-white overflow-x-clip" style={{ color: INK }}>
      {/* ---------- Announcement ---------- */}
      <div className="text-white text-center text-[0.85rem] font-medium px-5 py-2.5" style={{ background: DEEP }}>
        MoMo, card and bank — one checkout, one balance.{" "}
        <Link href="/register" className="font-bold underline underline-offset-4 decoration-[#6CE9A6] hover:text-[#6CE9A6]">Open an account</Link>
      </div>

      {/* ---------- Nav ---------- */}
      <header className="sticky top-0 z-40 bg-white/92 backdrop-blur-md border-b border-slate-200/70">
        <div className="w-full max-w-[1180px] mx-auto px-4 sm:px-8 h-[68px] flex items-center justify-between gap-2">
          <Link href="/" aria-label="PrimeMarket Pay home" className="shrink-0"><Wordmark size={28} /></Link>
          <nav className="hidden lg:flex items-center gap-8 text-[0.96rem] font-medium text-slate-600" aria-label="Primary">
            <a href="#methods" className="hover:text-[#0A7C42] transition-colors">Payments</a>
            <a href="#features" className="hover:text-[#0A7C42] transition-colors">Features</a>
            <a href="#developers" className="hover:text-[#0A7C42] transition-colors">Developers</a>
            <a href="#pricing" className="hover:text-[#0A7C42] transition-colors">Pricing</a>
            <a href="#faq" className="hover:text-[#0A7C42] transition-colors">FAQ</a>
            <Link href="/docs" className="hover:text-[#0A7C42] transition-colors">Docs</Link>
          </nav>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <Link href="/login" className="hidden sm:inline-block px-4 py-2.5 font-semibold text-[0.95rem] rounded-full hover:bg-slate-100 transition-colors">Sign in</Link>
            <Link href="/register" className="px-3.5 sm:px-5 py-2.5 rounded-full text-white font-bold text-[0.92rem] whitespace-nowrap shadow-[0_10px_24px_-10px_rgba(217,45,32,0.7)] hover:brightness-110 transition" style={{ background: RED }}>
              <span className="sm:hidden">Sign up</span>
              <span className="hidden sm:inline">Create account</span>
            </Link>
            <MobileNav />
          </div>
        </div>
      </header>

      {/* ---------- Hero ---------- */}
      <section className="relative" style={{ background: `linear-gradient(180deg, ${MINT} 0%, #FFFFFF 78%)` }}>
        <div aria-hidden="true" className="absolute inset-0 pointer-events-none" style={{ backgroundImage: "radial-gradient(560px 320px at 88% -60px, rgba(10,124,66,0.14), transparent 65%), radial-gradient(420px 260px at -80px 120px, rgba(217,45,32,0.08), transparent 65%)" }} />
        <div className={`${wrap} relative pt-12 pb-16 sm:pt-16 lg:pt-20 lg:pb-28 grid lg:grid-cols-[1.02fr_0.98fr] gap-14 lg:gap-10 items-center`}>
          <div className="min-w-0">
            <span className="inline-flex items-center gap-2 rounded-full bg-white border border-emerald-900/10 shadow-sm pl-2 pr-3.5 py-1.5 text-[0.82rem] font-semibold text-slate-700">
              <span className="rounded-full text-white text-[0.7rem] font-bold px-2 py-0.5 tracking-wide" style={{ background: GREEN }}>GHANA</span>
              Payments for shops, stalls and online stores
            </span>
            <h1 className="mt-6 text-[2.45rem] leading-[1.04] sm:text-[3.6rem] lg:text-[3.9rem] font-extrabold tracking-tight">
              Get paid by <span style={{ color: GREEN }}>MoMo</span>, <span style={{ color: RED }}>card</span> and bank — from one checkout.
            </h1>
            <p className="mt-6 text-[1.1rem] leading-relaxed text-slate-600 max-w-[35rem]">
              PrimeMarket Pay puts every way your customers pay behind a single link, a single balance and a single dashboard. No juggling networks. No chasing screenshots. Just money in, clearly accounted for.
            </p>
            <div className="mt-9 flex flex-col min-[420px]:flex-row flex-wrap gap-3">
              <Link href="/register" className="inline-flex items-center justify-center gap-2 px-7 py-4 rounded-full text-white font-bold text-[1rem] shadow-[0_16px_32px_-12px_rgba(217,45,32,0.65)] hover:brightness-110 transition" style={{ background: RED }}>
                Start collecting <Icon d={I.arrow} size={18} color="#fff" sw={2.2} />
              </Link>
              <Link href="/docs" className="inline-flex items-center justify-center gap-2 px-7 py-4 rounded-full font-bold text-[1rem] bg-white border border-slate-300/80 hover:border-[#0A7C42] hover:text-[#0A7C42] transition-colors">
                <Icon d={I.code} size={18} /> Read the API docs
              </Link>
            </div>
            <ul className="mt-7 flex flex-wrap gap-x-6 gap-y-2 text-[0.92rem] font-medium text-slate-600">
              {["Dashboard and keys on approval", "Payment links, no code", "Payouts to MoMo or bank"].map((t) => (
                <li key={t} className="inline-flex items-center gap-1.5">
                  <Icon d={I.check} size={15} sw={2.6} /> {t}
                </li>
              ))}
            </ul>
            <div className="mt-10">
              <p className="text-[0.78rem] font-bold tracking-[0.14em] uppercase text-slate-400">Your customers pay with</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {METHOD_CHIPS.map(([name, dot]) => (
                  <span key={name} className="inline-flex items-center gap-2 rounded-full bg-white border border-slate-200 px-3.5 py-2 text-[0.88rem] font-bold text-slate-700 shadow-[0_2px_8px_-4px_rgba(12,18,16,0.18)]">
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ background: dot }} />
                    {name}
                  </span>
                ))}
              </div>
            </div>
          </div>

          {/* Product preview */}
          <div className="relative min-w-0">
            <div aria-hidden="true" className="absolute -inset-6 rounded-[2.5rem] pointer-events-none" style={{ background: "radial-gradient(closest-side, rgba(10,124,66,0.16), transparent)" }} />
            <div className="relative rounded-[1.6rem] bg-white border border-slate-200/90 shadow-[0_40px_80px_-32px_rgba(5,46,34,0.45)] overflow-hidden pb-12">
              <div className="flex items-center gap-2 px-5 py-3.5 border-b border-slate-100 bg-slate-50/70">
                <span className="w-2.5 h-2.5 rounded-full bg-[#F1B8B2]" />
                <span className="w-2.5 h-2.5 rounded-full bg-[#F5D9A8]" />
                <span className="w-2.5 h-2.5 rounded-full bg-[#A9DFC0]" />
                <span className="ml-3 hidden min-[400px]:inline-flex items-center gap-1.5 rounded-md bg-white border border-slate-200 px-2.5 py-1 text-[0.75rem] font-medium text-slate-500 type-mono">
                  <Icon d={I.lock} size={11} color="#94A3B8" /> dashboard.primemarketpay
                </span>
                <span className="ml-auto text-[0.68rem] font-extrabold tracking-[0.14em] px-2 py-1 rounded-md text-white" style={{ background: RED }}>DEMO</span>
              </div>
              <div className="grid sm:grid-cols-[132px_1fr]">
                <div className="hidden sm:flex flex-col gap-1 border-r border-slate-100 p-4 text-[0.85rem] font-medium text-slate-500">
                  {["Overview", "Payments", "Links", "Payouts", "Customers", "Settings"].map((n, i) => (
                    <span key={n} className={`rounded-lg px-3 py-2 ${i === 0 ? "font-bold text-white" : ""}`} style={i === 0 ? { background: DEEP } : undefined}>{n}</span>
                  ))}
                  <span className="mt-auto rounded-xl p-3 text-[0.78rem] leading-snug" style={{ background: MINT }}>
                    <span className="block font-bold" style={{ color: GREEN }}>One balance</span>
                    MoMo, card and bank together.
                  </span>
                </div>
                <div className="p-5 sm:p-6 min-w-0">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="text-[0.83rem] font-medium text-slate-500">Available balance</p>
                      <p className="mt-1 text-[1.55rem] sm:text-[1.95rem] leading-none font-extrabold tracking-tight tabular-nums whitespace-nowrap">GH₵ 12,480.50</p>
                    </div>
                    <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[0.78rem] font-bold shrink-0" style={{ background: "#E3F3E9", color: GREEN }}>
                      <Icon d={I.chart} size={13} sw={2.4} /> This week
                    </span>
                  </div>
                  {/* Mini chart */}
                  <svg viewBox="0 0 320 92" className="mt-4 w-full h-[84px]" role="img" aria-label="Demo collections chart trending upward">
                    <defs>
                      <linearGradient id="pm-area" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#0A7C42" stopOpacity="0.32" />
                        <stop offset="100%" stopColor="#0A7C42" stopOpacity="0.02" />
                      </linearGradient>
                    </defs>
                    {[18, 42, 66].map((y) => (
                      <line key={y} x1="0" x2="320" y1={y} y2={y} stroke="#E7EFEA" strokeWidth="1" />
                    ))}
                    <path d="M0 78 C36 72 52 58 84 60 C116 62 128 44 160 42 C192 40 204 52 236 34 C268 16 292 20 320 10 L320 92 L0 92 Z" fill="url(#pm-area)" />
                    <path d="M0 78 C36 72 52 58 84 60 C116 62 128 44 160 42 C192 40 204 52 236 34 C268 16 292 20 320 10" fill="none" stroke="#0A7C42" strokeWidth="2.6" strokeLinecap="round" />
                    <circle cx="236" cy="34" r="4" fill="#fff" stroke="#D92D20" strokeWidth="2.6" />
                    <circle cx="316" cy="11" r="4" fill="#0A7C42" />
                  </svg>
                  <div className="flex justify-between text-[0.72rem] font-medium text-slate-400 type-mono">
                    <span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span><span>Sat</span><span>Sun</span>
                  </div>
                  {/* Method split */}
                  <div className="mt-5 space-y-2.5">
                    {([["Mobile Money", "GH₵ 8,210", 66, GREEN], ["Card", "GH₵ 2,940", 24, RED], ["Bank", "GH₵ 1,330", 10, "#E8A13A"]] as const).map(([k, v, pct, c]) => (
                      <div key={k} className="flex items-center gap-3 text-[0.86rem]">
                        <span className="w-[104px] shrink-0 font-medium text-slate-600">{k}</span>
                        <span className="flex-1 h-2 rounded-full bg-slate-100 overflow-hidden">
                          <span className="block h-full rounded-full" style={{ width: `${pct}%`, background: c }} />
                        </span>
                        <span className="w-[84px] shrink-0 text-right font-bold tabular-nums">{v}</span>
                      </div>
                    ))}
                  </div>
                  {/* Recent payments */}
                  <div className="mt-6 border-t border-slate-100 pt-4 space-y-3.5">
                    {([
                      ["Ama's Fabrics", "Payment link · MoMo", "+ GH₵ 450.00", "Paid"],
                      ["Kofi Electronics", "Card checkout", "+ GH₵ 1,200.00", "Paid"],
                      ["Payout to MTN MoMo", "Withdrawal", "− GH₵ 3,000.00", "Sent"],
                    ] as const).map(([name, sub, amt, status]) => (
                      <div key={name} className="flex items-center gap-3">
                        <span className="w-9 h-9 rounded-xl inline-flex items-center justify-center font-extrabold text-[0.85rem] shrink-0" style={{ background: MINT, color: GREEN }}>{name[0]}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block font-semibold text-[0.92rem] leading-tight">{name}</span>
                          <span className="block text-[0.8rem] text-slate-500">{sub}</span>
                        </span>
                        <span className="text-right shrink-0">
                          <span className="block font-bold tabular-nums text-[0.92rem] leading-tight">{amt}</span>
                          <span className="inline-block mt-0.5 rounded-full px-2 py-px text-[0.7rem] font-bold" style={status === "Paid" ? { background: "#E3F3E9", color: GREEN } : { background: "#FEF3E2", color: "#B45309" }}>{status}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {/* Floating checkout fragment */}
            <div className="relative z-10 -mt-8 ml-auto mr-4 sm:mr-8 w-[318px] max-w-[calc(100%-2rem)] rounded-[1.4rem] bg-white border border-slate-200 shadow-[0_32px_64px_-24px_rgba(5,46,34,0.5)] p-5">
              <div className="flex items-center justify-between gap-3">
                <p className="font-extrabold text-[0.98rem]">Checkout</p>
                <span className="text-[0.68rem] font-extrabold tracking-[0.14em] px-2 py-1 rounded-md text-white" style={{ background: RED }}>DEMO</span>
              </div>
              <p className="mt-1 text-[0.85rem] text-slate-500">Pay <span className="font-bold text-slate-800">GH₵ 450.00</span> to Ama&apos;s Fabrics</p>
              <div className="mt-4 grid grid-cols-3 rounded-full bg-slate-100 p-1 text-[0.85rem] font-bold text-center">
                <span className="rounded-full py-2 text-white shadow-sm" style={{ background: DEEP }}>MoMo</span>
                <span className="py-2 text-slate-500">Card</span>
                <span className="py-2 text-slate-500">Bank</span>
              </div>
              <div className="mt-4 rounded-2xl border border-slate-200 px-4 py-3 flex items-center justify-between gap-3">
                <span>
                  <span className="block text-[0.72rem] font-bold tracking-wide uppercase text-slate-400">MTN MoMo number</span>
                  <span className="block font-bold tabular-nums type-mono text-[0.95rem]">024 ••• 4567</span>
                </span>
                <Icon d={I.phone} size={20} />
              </div>
              <span className="mt-3.5 flex items-center justify-center gap-2 rounded-full py-3.5 text-white font-bold text-[0.95rem]" style={{ background: GREEN }}>
                <Icon d={I.lock} size={16} color="#fff" sw={2.2} /> Pay GH₵ 450.00
              </span>
              <p className="mt-3 text-center text-[0.8rem] text-slate-500">A prompt goes to the phone — approve with PIN.</p>
            </div>

            <div className="hidden xl:flex absolute -top-5 -right-4 items-center gap-2.5 rounded-2xl bg-white border border-slate-200 shadow-[0_20px_40px_-18px_rgba(5,46,34,0.45)] px-4 py-3">
              <span className="w-8 h-8 rounded-full inline-flex items-center justify-center" style={{ background: "#E3F3E9" }}>
                <Icon d={I.check} size={16} sw={2.6} />
              </span>
              <span className="text-[0.85rem] leading-tight">
                <span className="block font-bold">Payment received</span>
                <span className="text-slate-500 tabular-nums">GH₵ 450.00 · just now</span>
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* ---------- Product facts band ---------- */}
      <section className="text-white" style={{ background: DEEP }}>
        <div className={`${wrap} grid grid-cols-2 lg:grid-cols-4`}>
          {([
            ["3", "payment methods", "MoMo, card and bank in one checkout"],
            ["1", "balance", "Every collection lands in the same place"],
            [fmtPct(rates.customerPct), "customer fee", "Paid by your customer on top — you keep the full amount"],
            [fmtPct(rates.withdrawalPct), "withdrawal fee", "Shown in full before you confirm"],
          ] as const).map(([big, label, sub], i) => (
            <div key={label} className={`py-8 sm:py-10 pr-4 ${i % 2 === 1 ? "pl-5 border-l border-white/10" : ""} ${i > 1 ? "border-t border-white/10 lg:border-t-0" : ""} ${i === 2 ? "lg:pl-8 lg:border-l lg:border-white/10" : ""} ${i === 3 ? "lg:pl-8" : ""}`}>
              <p className="text-[2.1rem] sm:text-[2.6rem] leading-none font-extrabold tracking-tight">
                {big} <span className="text-[0.95rem] sm:text-[1.05rem] font-bold" style={{ color: "#6CE9A6" }}>{label}</span>
              </p>
              <p className="mt-2.5 text-[0.9rem] leading-relaxed text-emerald-50/70">{sub}</p>
            </div>
          ))}
        </div>
      </section>

      {/* ---------- How it works ---------- */}
      <section className={`${wrap} py-14 sm:py-20`}>
        <div className="grid md:grid-cols-3 gap-8 md:gap-6">
          {([
            ["01", "Create your account", "Sign up and complete the short merchant application. Your dashboard opens once it is approved."],
            ["02", "Share a link or add checkout", "Send a payment link in chat, print a QR code, or drop hosted checkout into your site."],
            ["03", "Withdraw when you choose", "Collections build in one balance. Pay out to MoMo or bank from the dashboard."],
          ] as const).map(([n, t, s]) => (
            <div key={n} className="relative pt-6 border-t-2 border-slate-100">
              <span className="absolute -top-[13px] left-0 bg-white pr-3 type-mono font-bold text-[0.95rem]" style={{ color: RED }}>{n}</span>
              <h3 className="font-extrabold text-[1.15rem] tracking-tight">{t}</h3>
              <p className="mt-2 text-slate-600 leading-relaxed text-[0.97rem]">{s}</p>
            </div>
          ))}
        </div>
      </section>

      {/* ---------- Methods ---------- */}
      <section id="methods" className="py-16 sm:py-24 scroll-mt-20" style={{ background: MINT }}>
        <div className={wrap}>
          <div className="max-w-[44rem]">
            <Eyebrow>Payments</Eyebrow>
            <h2 className="mt-4 text-[2rem] leading-[1.08] sm:text-[2.8rem] font-extrabold tracking-tight">Every way your customers already pay</h2>
            <p className="mt-4 text-[1.05rem] text-slate-600 leading-relaxed">
              One hosted checkout with three tabs. The customer picks how to pay; you see one record, one status and one balance — whichever tab they used.
            </p>
          </div>

          <div className="mt-12 grid md:grid-cols-3 gap-5">
            {/* MoMo */}
            <article className="bg-white rounded-[1.6rem] border border-emerald-900/5 shadow-[0_24px_48px_-28px_rgba(5,46,34,0.35)] p-6 sm:p-7 flex flex-col">
              <span className="inline-flex w-12 h-12 rounded-2xl items-center justify-center" style={{ background: "#E3F3E9" }}><Icon d={I.phone} size={24} /></span>
              <h3 className="mt-5 font-extrabold text-[1.3rem] tracking-tight">Mobile Money</h3>
              <p className="mt-2 text-slate-600 leading-relaxed text-[0.97rem]">MTN MoMo, Telecel Cash and AT Money. The prompt goes straight to the customer&apos;s phone — they approve with their PIN, and you see it land.</p>
              <div className="mt-6 rounded-3xl border border-slate-200 bg-slate-50/60 p-4">
                <div className="rounded-2xl bg-white border border-slate-200 shadow-sm p-4">
                  <p className="text-[0.72rem] font-bold tracking-[0.12em] uppercase text-slate-400">MoMo prompt · Demo</p>
                  <p className="mt-2 text-[0.92rem] leading-relaxed">Approve <strong>GH₵ 450.00</strong> to <strong>Ama&apos;s Fabrics</strong>?</p>
                  <div className="mt-3 flex gap-2">
                    {[1, 2, 3, 4].map((n) => (
                      <span key={n} className="flex-1 h-10 rounded-xl border border-slate-200 inline-flex items-center justify-center text-slate-400 font-bold">•</span>
                    ))}
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2 text-center text-[0.88rem] font-bold">
                    <span className="rounded-full py-2.5 border border-slate-200 text-slate-500">Decline</span>
                    <span className="rounded-full py-2.5 text-white" style={{ background: GREEN }}>Approve</span>
                  </div>
                </div>
              </div>
              <ul className="mt-6 space-y-2.5">
                <Check>All three networks, one tab</Check>
                <Check>No card or bank account needed</Check>
              </ul>
            </article>

            {/* Card */}
            <article className="bg-white rounded-[1.6rem] border border-emerald-900/5 shadow-[0_24px_48px_-28px_rgba(5,46,34,0.35)] p-6 sm:p-7 flex flex-col">
              <span className="inline-flex w-12 h-12 rounded-2xl items-center justify-center" style={{ background: "#FDECEA" }}><Icon d={I.card} size={24} color={RED} /></span>
              <h3 className="mt-5 font-extrabold text-[1.3rem] tracking-tight">Cards</h3>
              <p className="mt-2 text-slate-600 leading-relaxed text-[0.97rem]">Visa and Mastercard through Paystack hosted checkout, with 3-D Secure handled there. Card details never touch your systems.</p>
              <div className="mt-6 rounded-3xl border border-slate-200 bg-slate-50/60 p-4">
                <div className="rounded-2xl bg-white border border-slate-200 shadow-sm p-4">
                  <p className="text-[0.72rem] font-bold tracking-[0.12em] uppercase text-slate-400">Card · Demo</p>
                  <div className="mt-3 rounded-xl border border-slate-200 px-3.5 py-3 flex items-center justify-between gap-2">
                    <span className="type-mono font-bold text-[0.92rem] tabular-nums">4242 •••• •••• 4242</span>
                    <Icon d={I.card} size={19} color="#94A3B8" />
                  </div>
                  <div className="mt-2.5 grid grid-cols-2 gap-2.5">
                    <span className="rounded-xl border border-slate-200 px-3.5 py-3 type-mono text-[0.9rem] text-slate-500">12 / 28</span>
                    <span className="rounded-xl border border-slate-200 px-3.5 py-3 type-mono text-[0.9rem] text-slate-500">CVC •••</span>
                  </div>
                  <span className="mt-3 flex items-center justify-center gap-2 rounded-full py-3 text-white font-bold text-[0.92rem]" style={{ background: DEEP }}>
                    <Icon d={I.lock} size={15} color="#fff" sw={2.2} /> Pay securely
                  </span>
                </div>
              </div>
              <ul className="mt-6 space-y-2.5">
                <Check>Hosted fields, provider-run 3-D Secure</Check>
                <Check>Enabled per merchant once keys are set</Check>
              </ul>
            </article>

            {/* Bank */}
            <article className="bg-white rounded-[1.6rem] border border-emerald-900/5 shadow-[0_24px_48px_-28px_rgba(5,46,34,0.35)] p-6 sm:p-7 flex flex-col">
              <span className="inline-flex w-12 h-12 rounded-2xl items-center justify-center" style={{ background: "#FEF3E2" }}><Icon d={I.bank} size={24} color="#B45309" /></span>
              <h3 className="mt-5 font-extrabold text-[1.3rem] tracking-tight">Bank transfer</h3>
              <p className="mt-2 text-slate-600 leading-relaxed text-[0.97rem]">Pay by bank from the same checkout, through Paystack hosted checkout. The payment is matched to your order automatically.</p>
              <div className="mt-6 rounded-3xl border border-slate-200 bg-slate-50/60 p-4">
                <div className="rounded-2xl bg-white border border-slate-200 shadow-sm p-4">
                  <p className="text-[0.72rem] font-bold tracking-[0.12em] uppercase text-slate-400">Transfer to · Demo</p>
                  {([["Bank", "Demo Bank Ghana"], ["Account", "•••• 4821"], ["Reference", "PM-8K2Q4"]] as const).map(([k, v]) => (
                    <div key={k} className="mt-3 flex items-center justify-between gap-3 text-[0.92rem]">
                      <span className="text-slate-500 font-medium">{k}</span>
                      <span className="inline-flex items-center gap-2 font-bold type-mono text-[0.88rem]">{v} <Icon d={I.copy} size={14} color="#94A3B8" /></span>
                    </div>
                  ))}
                  <p className="mt-3.5 rounded-xl px-3.5 py-2.5 text-[0.85rem] font-semibold" style={{ background: MINT, color: GREEN }}>
                    Use the reference so we can match your payment.
                  </p>
                </div>
              </div>
              <ul className="mt-6 space-y-2.5">
                <Check>Same checkout, same records</Check>
                <Check>Reference-matched, no screenshot hunting</Check>
              </ul>
            </article>
          </div>
        </div>
      </section>

      {/* ---------- Features bento ---------- */}
      <section id="features" className={`${wrap} py-16 sm:py-24 scroll-mt-20`}>
        <div className="max-w-[44rem]">
          <Eyebrow>Features</Eyebrow>
          <h2 className="mt-4 text-[2rem] leading-[1.08] sm:text-[2.8rem] font-extrabold tracking-tight">Built for the whole money flow</h2>
          <p className="mt-4 text-[1.05rem] text-slate-600 leading-relaxed">Collect, track, pay out and reconcile — without stitching together five different tools.</p>
        </div>

        <div className="mt-12 grid md:grid-cols-2 lg:grid-cols-6 gap-5">
          {/* Payment links — wide */}
          <article className="lg:col-span-4 rounded-[1.6rem] border border-slate-200 p-6 sm:p-8 overflow-hidden relative" style={{ background: `linear-gradient(135deg, ${MINT}, #FFFFFF 70%)` }}>
            <div className="grid sm:grid-cols-[1fr_auto] gap-8 items-center">
              <div className="min-w-0">
                <span className="inline-flex w-11 h-11 rounded-2xl bg-white shadow-sm items-center justify-center"><Icon d={I.link} /></span>
                <h3 className="mt-4 font-extrabold text-[1.35rem] tracking-tight">Payment links &amp; QR codes</h3>
                <p className="mt-2 text-slate-600 leading-relaxed max-w-[26rem]">Create a link in the dashboard and share it anywhere — chat, social media, or printed at your counter. No website needed to start collecting today.</p>
                <div className="mt-5 flex items-center gap-2 rounded-full bg-white border border-slate-200 pl-4 pr-1.5 py-1.5 shadow-sm max-w-[24rem]">
                  <span className="type-mono text-[0.85rem] font-semibold text-slate-600 truncate">primemarketgateway-murex.vercel.app/pay/amas-fabrics</span>
                  <span className="ml-auto shrink-0 rounded-full text-white text-[0.82rem] font-bold px-3.5 py-2" style={{ background: GREEN }}>Copy</span>
                </div>
                <p className="mt-3 text-[0.85rem] text-slate-500">Demo link — yours is created in your dashboard.</p>
              </div>
              <div className="justify-self-start sm:justify-self-end">
                <div className="rounded-3xl bg-white border border-slate-200 shadow-[0_20px_40px_-20px_rgba(5,46,34,0.4)] p-4 w-[168px]">
                  <svg viewBox="0 0 11 11" className="w-full h-auto" role="img" aria-label="Decorative QR-style pattern">
                    {QR_CELLS.map((on, i) => on ? <rect key={i} x={i % 11} y={Math.floor(i / 11)} width="1" height="1" rx="0.18" fill={DEEP} /> : null)}
                  </svg>
                  <p className="mt-3 text-center text-[0.8rem] font-bold">Scan to pay</p>
                  <p className="text-center text-[0.75rem] text-slate-500">MoMo · Card · Bank</p>
                </div>
              </div>
            </div>
          </article>

          {/* Payouts */}
          <article className="lg:col-span-2 rounded-[1.6rem] text-white p-6 sm:p-8 flex flex-col" style={{ background: DEEP }}>
            <span className="inline-flex w-11 h-11 rounded-2xl items-center justify-center bg-white/10"><Icon d={I.wallet} color="#6CE9A6" /></span>
            <h3 className="mt-4 font-extrabold text-[1.35rem] tracking-tight">Payouts on your schedule</h3>
            <p className="mt-2 text-emerald-50/75 leading-relaxed text-[0.97rem]">Collections build in your balance. Withdraw to MoMo or bank when it suits your cash flow.</p>
            <div className="mt-auto pt-7">
              <div className="flex flex-wrap items-center gap-2.5 text-[0.88rem] font-semibold">
                <span className="rounded-xl bg-white/10 px-3 py-2.5 tabular-nums flex-1 min-w-[100px]">Balance<br /><span className="text-[1rem] font-extrabold">{fmtCedi(credited)}</span></span>
                <Icon d={I.arrow} size={18} color="#6CE9A6" sw={2.2} />
                <span className="rounded-xl bg-white px-3 py-2.5 tabular-nums flex-1 min-w-[100px]" style={{ color: INK }}>MoMo payout<br /><span className="text-[1rem] font-extrabold">{fmtCedi(paidOut)}</span></span>
              </div>
              <p className="mt-3 text-[0.82rem] text-emerald-50/60">After the {fmtPct(rates.withdrawalPct)} withdrawal fee — shown before you confirm.</p>
            </div>
          </article>

          {/* API keys */}
          <article className="lg:col-span-2 rounded-[1.6rem] border border-slate-200 p-6 sm:p-7">
            <span className="inline-flex w-11 h-11 rounded-2xl items-center justify-center" style={{ background: "#E3F3E9" }}><Icon d={I.key} /></span>
            <h3 className="mt-4 font-extrabold text-[1.2rem] tracking-tight">API keys, test and live</h3>
            <p className="mt-2 text-slate-600 leading-relaxed text-[0.96rem]">Test and live keys open in your dashboard once your merchant application is approved. Roll a key any time.</p>
            <div className="mt-5 space-y-2 type-mono text-[0.8rem]">
              <p className="rounded-xl bg-slate-50 border border-slate-100 px-3.5 py-2.5 flex justify-between gap-2"><span className="truncate">pk_test_••••••••4f2a</span><span className="font-bold shrink-0" style={{ color: GREEN }}>TEST</span></p>
              <p className="rounded-xl bg-slate-50 border border-slate-100 px-3.5 py-2.5 flex justify-between gap-2"><span className="truncate">pk_live_••••••••9c1e</span><span className="font-bold shrink-0" style={{ color: RED }}>LIVE</span></p>
            </div>
          </article>

          {/* Reporting */}
          <article className="lg:col-span-2 rounded-[1.6rem] border border-slate-200 p-6 sm:p-7">
            <span className="inline-flex w-11 h-11 rounded-2xl items-center justify-center" style={{ background: "#E3F3E9" }}><Icon d={I.chart} /></span>
            <h3 className="mt-4 font-extrabold text-[1.2rem] tracking-tight">Reporting you can trust</h3>
            <p className="mt-2 text-slate-600 leading-relaxed text-[0.96rem]">Transactions, customers, settlements and balances — every cedi accounted for, by method.</p>
            <div className="mt-5 flex items-end gap-2 h-[72px]" aria-hidden="true">
              {[34, 48, 40, 62, 54, 78, 92].map((h, i) => (
                <span key={i} className="flex-1 rounded-t-lg" style={{ height: `${h}%`, background: i === 6 ? RED : i % 2 ? "#9FD8B4" : GREEN, opacity: i === 6 ? 1 : 0.85 }} />
              ))}
            </div>
            <p className="mt-2 text-[0.8rem] text-slate-500">Collections by day · Demo</p>
          </article>

          {/* Webhooks */}
          <article className="lg:col-span-2 rounded-[1.6rem] border border-slate-200 p-6 sm:p-7">
            <span className="inline-flex w-11 h-11 rounded-2xl items-center justify-center" style={{ background: "#E3F3E9" }}><Icon d={I.bolt} /></span>
            <h3 className="mt-4 font-extrabold text-[1.2rem] tracking-tight">Signed webhooks</h3>
            <p className="mt-2 text-slate-600 leading-relaxed text-[0.96rem]">Your system hears the moment money lands — signed, so you know it really came from us.</p>
            <div className="mt-5 space-y-2 text-[0.85rem]">
              {([["payment.succeeded", "200"], ["payout.sent", "200"], ["payment.failed", "200"]] as const).map(([ev, code]) => (
                <p key={ev} className="rounded-xl bg-slate-50 border border-slate-100 px-3.5 py-2.5 flex items-center justify-between gap-2">
                  <span className="type-mono font-semibold truncate">{ev}</span>
                  <span className="inline-flex items-center gap-1.5 font-bold shrink-0" style={{ color: GREEN }}>
                    <span className="w-1.5 h-1.5 rounded-full" style={{ background: GREEN }} />{code}
                  </span>
                </p>
              ))}
            </div>
          </article>

          {/* Refunds — wide strip */}
          <article className="md:col-span-2 lg:col-span-6 rounded-[1.6rem] border border-slate-200 p-6 sm:p-8 grid lg:grid-cols-[1fr_1.2fr] gap-8 items-center">
            <div>
              <span className="inline-flex w-11 h-11 rounded-2xl items-center justify-center" style={{ background: "#FDECEA" }}><Icon d={I.refund} color={RED} /></span>
              <h3 className="mt-4 font-extrabold text-[1.35rem] tracking-tight">Refunds &amp; retries, handled cleanly</h3>
              <p className="mt-2 text-slate-600 leading-relaxed max-w-[28rem]">Refund from the dashboard in a couple of taps. Failed payments can retry without ever double-charging your customer.</p>
            </div>
            <ol className="grid sm:grid-cols-3 gap-3 text-[0.92rem]">
              {([
                ["Payment", "GH₵ 450.00 · Paid", GREEN],
                ["Refund requested", "From your dashboard", "#B45309"],
                ["Money returned", "Back to the customer", RED],
              ] as const).map(([t, s, c], i) => (
                <li key={t} className="relative rounded-2xl bg-slate-50 border border-slate-100 p-4">
                  <span className="type-mono text-[0.78rem] font-bold" style={{ color: c }}>STEP {i + 1}</span>
                  <span className="block mt-1.5 font-bold">{t}</span>
                  <span className="block mt-0.5 text-slate-500 text-[0.87rem]">{s}</span>
                </li>
              ))}
            </ol>
          </article>
        </div>
      </section>

      {/* ---------- Developers ---------- */}
      <section id="developers" className="relative overflow-hidden text-white py-16 sm:py-24 scroll-mt-20" style={{ background: DEEP }}>
        <div aria-hidden="true" className="absolute inset-0 bg-dotgrid opacity-60 pointer-events-none" />
        <div aria-hidden="true" className="absolute inset-0 pointer-events-none" style={{ background: "radial-gradient(640px 360px at 92% 0%, rgba(217,45,32,0.22), transparent 65%), radial-gradient(560px 380px at 0% 100%, rgba(10,124,66,0.35), transparent 65%)" }} />
        <div className={`${wrap} relative grid lg:grid-cols-[0.92fr_1.08fr] gap-12 lg:gap-16 items-center`}>
          <div className="min-w-0">
            <Eyebrow light>Developers</Eyebrow>
            <h2 className="mt-4 text-[2rem] leading-[1.08] sm:text-[2.8rem] font-extrabold tracking-tight">One API call to a hosted checkout</h2>
            <p className="mt-4 text-[1.05rem] text-emerald-50/75 leading-relaxed max-w-[32rem]">
              Create a payment intent, send the customer to PrimeMarket Pay checkout, and listen for the signed webhook. MoMo, card and bank ride the same integration — no separate SDK per network.
            </p>
            <ul className="mt-7 space-y-3">
              <Check light>Test mode that mirrors live, once approved</Check>
              <Check light>Signed webhooks for every payment state</Check>
              <Check light>Idempotent requests — safe retries, no double charges</Check>
            </ul>
            <div className="mt-9 flex flex-col min-[420px]:flex-row flex-wrap gap-3">
              <Link href="/docs" className="inline-flex items-center justify-center gap-2 px-7 py-3.5 rounded-full bg-white font-bold hover:bg-emerald-50 transition-colors" style={{ color: DEEP }}>
                Open developer docs <Icon d={I.arrow} size={17} color={DEEP} sw={2.2} />
              </Link>
              <Link href="/register" className="inline-flex items-center justify-center px-7 py-3.5 rounded-full font-bold border border-white/30 hover:bg-white/10 transition-colors">
                Open an account
              </Link>
            </div>
          </div>

          <div className="min-w-0">
            <div className="rounded-[1.4rem] overflow-hidden border border-white/12 shadow-[0_40px_80px_-32px_rgba(0,0,0,0.7)]" style={{ background: "#07110D" }}>
              <div className="flex items-center gap-2 px-5 py-3.5 border-b border-white/10">
                <span className="w-2.5 h-2.5 rounded-full bg-white/20" />
                <span className="w-2.5 h-2.5 rounded-full bg-white/20" />
                <span className="w-2.5 h-2.5 rounded-full bg-white/20" />
                <span className="ml-3 type-mono text-[0.8rem] text-emerald-50/60">create-payment</span>
                <span className="ml-auto rounded-md px-2 py-1 text-[0.7rem] font-extrabold tracking-wider text-white" style={{ background: GREEN }}>TEST MODE</span>
              </div>
              <pre className="overflow-x-auto p-5 sm:p-6 type-mono text-[0.82rem] sm:text-[0.88rem] leading-[1.75] text-emerald-50/90"><code>
                <span className="font-bold" style={{ color: "#FF8A7A" }}>POST</span>{" "}<span className="text-white">/v1/payment_intents</span>{"\n"}
                <span style={{ color: "#6CE9A6" }}>Authorization:</span>{" Bearer pk_test_••••••••"}{"\n"}
                <span style={{ color: "#6CE9A6" }}>Content-Type:</span>{" application/json"}{"\n\n"}
                {"{\n"}
                {"  "}<span style={{ color: "#9FD8B4" }}>&quot;amount_minor&quot;</span>{": "}<span style={{ color: "#F5C97B" }}>45000</span>{",   "}<span className="text-emerald-50/40">{"// GH₵ 450.00"}</span>{"\n"}
                {"  "}<span style={{ color: "#9FD8B4" }}>&quot;currency&quot;</span>{": "}<span style={{ color: "#F5C97B" }}>&quot;GHS&quot;</span>{",\n"}
                {"  "}<span style={{ color: "#9FD8B4" }}>&quot;methods&quot;</span>{": ["}<span style={{ color: "#F5C97B" }}>&quot;momo&quot;</span>{", "}<span style={{ color: "#F5C97B" }}>&quot;card&quot;</span>{", "}<span style={{ color: "#F5C97B" }}>&quot;bank&quot;</span>{"],\n"}
                {"  "}<span style={{ color: "#9FD8B4" }}>&quot;return_url&quot;</span>{": "}<span style={{ color: "#F5C97B" }}>&quot;https://yourshop.example/thanks&quot;</span>{"\n"}
                {"}\n\n"}
                <span className="text-emerald-50/40">{"// → 201 Created"}</span>{"\n"}
                {"{ "}<span style={{ color: "#9FD8B4" }}>&quot;checkout_url&quot;</span>{": "}<span style={{ color: "#F5C97B" }}>&quot;https://primemarketgateway-murex.vercel.app/checkout/…&quot;</span>{" }"}
              </code></pre>
            </div>
            <div className="mt-4 rounded-[1.4rem] bg-white text-slate-800 border border-white/20 shadow-[0_28px_56px_-24px_rgba(0,0,0,0.55)] p-5 flex items-start gap-4">
              <span className="w-10 h-10 rounded-2xl inline-flex items-center justify-center shrink-0" style={{ background: "#E3F3E9" }}><Icon d={I.bolt} size={20} /></span>
              <div className="min-w-0">
                <p className="font-bold text-[0.95rem]">Webhook received <span className="ml-1 rounded-full px-2 py-0.5 text-[0.7rem] font-extrabold align-middle" style={{ background: "#E3F3E9", color: GREEN }}>SIGNED</span></p>
                <p className="mt-1 type-mono text-[0.82rem] text-slate-500 break-all">payment.succeeded · GH₵ 450.00 · momo</p>
              </div>
              <span className="ml-auto shrink-0 text-[0.8rem] font-semibold text-slate-400">just now</span>
            </div>
          </div>
        </div>
      </section>

      {/* ---------- Pricing ---------- */}
      <section id="pricing" className={`${wrap} py-16 sm:py-24 scroll-mt-20`}>
        <div className="grid lg:grid-cols-[0.95fr_1.05fr] gap-12 lg:gap-16 items-center">
          <div className="min-w-0">
            <Eyebrow>Pricing</Eyebrow>
            <h2 className="mt-4 text-[2rem] leading-[1.08] sm:text-[2.8rem] font-extrabold tracking-tight">Simple pricing, worked in the open</h2>
            <p className="mt-4 text-[1.05rem] text-slate-600 leading-relaxed max-w-[32rem]">
              No monthly fee to start, no setup charge, no surprise line items. Your customer pays the deposit fee on top and you are credited in full; you pay only when you withdraw — and the dashboard shows every fee before you confirm.
            </p>
            <ul className="mt-7 space-y-3">
              <Check>Payment links and QR codes included</Check>
              <Check>Dashboard, API and webhooks included</Check>
              <Check>Test mode included once approved</Check>
              <Check>Every fee shown before you confirm — always</Check>
            </ul>
          </div>

          <div className="rounded-[1.8rem] border border-slate-200 shadow-[0_36px_72px_-36px_rgba(5,46,34,0.45)] overflow-hidden">
            <div className="grid sm:grid-cols-2">
              <div className="p-7 sm:p-8 text-white" style={{ background: DEEP }}>
                <p className="text-[0.8rem] font-bold tracking-[0.14em] uppercase" style={{ color: "#6CE9A6" }}>Customer fee</p>
                <p className="mt-3 text-[3.2rem] leading-none font-extrabold tracking-tight">{fmtPct(rates.customerPct)}</p>
                <p className="mt-3 text-emerald-50/75 leading-relaxed text-[0.95rem]">Paid by your customer on top of each successful payment — the platform default; a custom % can be set for your merchant account. You are credited the full amount you asked for. Failed payments cost you nothing.</p>
              </div>
              <div className="p-7 sm:p-8 bg-white">
                <p className="text-[0.8rem] font-bold tracking-[0.14em] uppercase" style={{ color: RED }}>Withdrawals</p>
                <p className="mt-3 text-[3.2rem] leading-none font-extrabold tracking-tight">{fmtPct(rates.withdrawalPct)}</p>
                <p className="mt-3 text-slate-600 leading-relaxed text-[0.95rem]">When you pay out to MoMo or bank. Leave money in your balance as long as you like.</p>
              </div>
            </div>
            <div className="border-t border-slate-100 p-7 sm:p-8" style={{ background: MINT }}>
              <p className="text-[0.8rem] font-bold tracking-[0.14em] uppercase text-slate-500">Worked example</p>
              <div className="mt-4 grid grid-cols-[1fr_auto_1fr_auto_1fr] items-center gap-1.5 sm:gap-3 text-center">
                {([["Customer pays", fmtCedi(prompted)], ["You are credited", fmtCedi(credited)], ["Paid out", fmtCedi(paidOut)]] as const).map(([k, v], i) => (
                  <Fragment key={k}>
                    {i > 0 && <Icon d={I.arrow} size={16} color="#94A3B8" sw={2.2} />}
                    <div className="rounded-2xl bg-white border border-emerald-900/5 px-1 py-4 min-w-0">
                      <p className="text-[0.72rem] font-bold tracking-wide uppercase text-slate-400">{k}</p>
                      <p className="mt-1 font-extrabold tabular-nums tracking-tight text-[0.84rem] min-[400px]:text-[0.98rem] sm:text-[1.15rem] whitespace-nowrap">{v}</p>
                    </div>
                  </Fragment>
                ))}
              </div>
              <p className="mt-4 text-[0.9rem] text-slate-500 leading-relaxed">Collect GH₵1,000 at the {fmtPct(rates.customerPct)} default customer fee and your customer is prompted {fmtCedi(prompted)}; the full {fmtCedi(credited)} lands in your balance. At a custom 5% customer fee the prompt would be GH₵1,050 — you still receive GH₵1,000. Withdraw it all and the {fmtPct(rates.withdrawalPct)} fee leaves {fmtCedi(paidOut)} paid out.</p>
              <p className="mt-2 text-[0.82rem] text-slate-500">
                {rates.live
                  ? "Current platform rates."
                  : "Starting rates shown — your confirmed rates appear before you transact."}
              </p>
              <Link href="/register" className="mt-6 flex items-center justify-center gap-2 rounded-full py-4 text-white font-bold shadow-[0_16px_32px_-12px_rgba(217,45,32,0.65)] hover:brightness-110 transition" style={{ background: RED }}>
                Create your account <Icon d={I.arrow} size={17} color="#fff" sw={2.2} />
              </Link>
            </div>
          </div>
        </div>
      </section>

      {/* ---------- Security ---------- */}
      <section className="py-16 sm:py-24" style={{ background: MINT }}>
        <div className={wrap}>
          <div className="max-w-[44rem]">
            <Eyebrow>Security &amp; trust</Eyebrow>
            <h2 className="mt-4 text-[2rem] leading-[1.08] sm:text-[2.8rem] font-extrabold tracking-tight">Money movement, with the controls on</h2>
            <p className="mt-4 text-[1.05rem] text-slate-600 leading-relaxed">Verification, signed events and hosted checkout — the boring parts done properly, so your customers can pay with confidence.</p>
          </div>
          <div className="mt-12 grid sm:grid-cols-2 lg:grid-cols-4 gap-5">
            {([
              [I.shield, "Merchant verification", "Every merchant completes KYC before live collections switch on, so the platform stays clean for everyone."],
              [I.lock, "Hosted checkout", "Card details are entered on the Paystack hosted page — never stored on your systems."],
              [I.bolt, "Signed webhooks", "Each event is signed with your webhook secret, so your system can verify it really came from PrimeMarket Pay."],
              [I.eye, "Full audit trail", "Every payment, fee, refund and payout is recorded in your dashboard with its status and reference."],
            ] as const).map(([d, t, s]) => (
              <article key={t} className="bg-white rounded-[1.6rem] border border-emerald-900/5 p-6 sm:p-7">
                <span className="inline-flex w-11 h-11 rounded-2xl items-center justify-center" style={{ background: "#E3F3E9" }}><Icon d={d} /></span>
                <h3 className="mt-4 font-extrabold text-[1.12rem] tracking-tight">{t}</h3>
                <p className="mt-2 text-slate-600 leading-relaxed text-[0.95rem]">{s}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* ---------- FAQ ---------- */}
      <section id="faq" className={`${wrap} py-16 sm:py-24 scroll-mt-20`}>
        <div className="grid lg:grid-cols-[0.8fr_1.2fr] gap-10 lg:gap-16">
          <div className="min-w-0">
            <Eyebrow>FAQ</Eyebrow>
            <h2 className="mt-4 text-[2rem] leading-[1.08] sm:text-[2.8rem] font-extrabold tracking-tight">Questions, answered straight</h2>
            <p className="mt-4 text-[1.05rem] text-slate-600 leading-relaxed max-w-[26rem]">The things merchants ask us first. Anything else, the docs cover it in detail.</p>
            <Link href="/docs" className="mt-6 inline-flex items-center gap-2 font-bold hover:gap-3 transition-all" style={{ color: GREEN }}>
              Browse the documentation <Icon d={I.arrow} size={17} sw={2.2} />
            </Link>
          </div>
          <div className="space-y-3 min-w-0">
            {faqs.map(([q, a]) => (
              <details key={q} className="group rounded-3xl border border-slate-200 bg-white open:shadow-[0_20px_40px_-28px_rgba(5,46,34,0.4)] open:border-emerald-900/15 transition-shadow">
                <summary className="flex items-center justify-between gap-4 cursor-pointer list-none px-6 py-5 font-extrabold text-[1.02rem] tracking-tight [&::-webkit-details-marker]:hidden">
                  {q}
                  <span className="shrink-0 w-8 h-8 rounded-full inline-flex items-center justify-center text-[1.15rem] font-bold transition-transform group-open:rotate-45" style={{ background: MINT, color: GREEN }} aria-hidden="true">+</span>
                </summary>
                <p className="px-6 pb-6 text-slate-600 leading-relaxed text-[0.98rem]">{a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      {/* ---------- CTA ---------- */}
      <section className={`${wrap} pb-16 sm:pb-24`}>
        <div className="relative overflow-hidden rounded-[2rem] text-white text-center px-6 py-14 sm:p-16" style={{ background: DEEP }}>
          <div aria-hidden="true" className="absolute inset-0 bg-dotgrid opacity-50 pointer-events-none" />
          <div aria-hidden="true" className="absolute inset-0 pointer-events-none" style={{ background: "radial-gradient(520px 300px at 50% -80px, rgba(10,124,66,0.55), transparent 65%), radial-gradient(420px 260px at 100% 110%, rgba(217,45,32,0.35), transparent 65%)" }} />
          <div className="relative max-w-[42rem] mx-auto">
            <h2 className="text-[2rem] leading-[1.08] sm:text-[2.9rem] font-extrabold tracking-tight">Open your PrimeMarket Pay account</h2>
            <p className="mt-4 text-[1.05rem] text-emerald-50/75 leading-relaxed">Payment links in minutes once approved. Live MoMo, card and bank collections from one dashboard.</p>
            <div className="mt-9 flex flex-col min-[420px]:flex-row justify-center gap-3">
              <Link href="/register" className="inline-flex items-center justify-center gap-2 px-8 py-4 rounded-full text-white font-bold shadow-[0_18px_36px_-12px_rgba(217,45,32,0.8)] hover:brightness-110 transition" style={{ background: RED }}>
                Create account <Icon d={I.arrow} size={17} color="#fff" sw={2.2} />
              </Link>
              <Link href="/login" className="inline-flex items-center justify-center px-8 py-4 rounded-full font-bold border border-white/30 hover:bg-white/10 transition-colors">
                Sign in
              </Link>
            </div>
            <p className="mt-6 text-[0.9rem] text-emerald-50/60">No monthly fee to start · {fmtPct(rates.customerPct)} customer fee on top · {fmtPct(rates.withdrawalPct)} withdrawals</p>
          </div>
        </div>
      </section>

      {/* ---------- Footer ---------- */}
      <footer className="text-white" style={{ background: INK }}>
        <div className={`${wrap} py-14 sm:py-16 grid gap-12 lg:grid-cols-[1.3fr_2fr]`}>
          <div className="min-w-0">
            <Wordmark size={32} tone="light" />
            <p className="mt-5 text-[0.97rem] leading-relaxed text-white/60 max-w-[22rem]">
              One checkout for MoMo, card and bank. One balance, one dashboard, every cedi accounted for.
            </p>
            <div className="mt-6 flex flex-wrap gap-2">
              {METHOD_CHIPS.map(([name]) => (
                <span key={name} className="rounded-full border border-white/15 px-3 py-1.5 text-[0.8rem] font-semibold text-white/70">{name}</span>
              ))}
            </div>
          </div>
          <nav className="grid grid-cols-2 sm:grid-cols-4 gap-8 text-[0.95rem]" aria-label="Footer">
            {([
              ["Product", [["Payments", "#methods"], ["Features", "#features"], ["Pricing", "#pricing"], ["FAQ", "#faq"]]],
              ["Developers", [["Documentation", "/docs"], ["API reference", "/docs"], ["Webhooks", "#developers"], ["Test mode", "#developers"]]],
              ["Account", [["Create account", "/register"], ["Sign in", "/login"], ["Merchant application", "/apply"], ["Reset password", "/reset"]]],
              ["Methods", [["Mobile Money", "#methods"], ["Cards", "#methods"], ["Bank transfer", "#methods"], ["Payment links", "#features"]]],
            ] as const).map(([head, links]) => (
              <div key={head}>
                <h3 className="text-[0.8rem] font-bold tracking-[0.14em] uppercase text-white/40">{head}</h3>
                <ul className="mt-4 space-y-3">
                  {links.map(([label, href]) => (
                    <li key={label}>
                      {href.startsWith("#") ? (
                        <a href={href} className="text-white/70 hover:text-white transition-colors">{label}</a>
                      ) : (
                        <Link href={href} className="text-white/70 hover:text-white transition-colors">{label}</Link>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
        </div>
        <div className="border-t border-white/10">
          <div className={`${wrap} py-6 flex flex-col sm:flex-row gap-3 sm:items-center justify-between text-[0.88rem] text-white/45`}>
            <p>© PrimeMarket Pay. All rights reserved.</p>
            <p>Preview figures on this page are demo data.</p>
          </div>
        </div>
      </footer>
    </div>
  );
}
