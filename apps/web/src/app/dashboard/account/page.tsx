"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { motion, useReducedMotion } from "motion/react";
import { useMe, useDemo, type Me } from "@/components/dashboard/Shell";
import {
  Rows, Money, LiveMark, PageHead, Banner, Pill, Toggle, Initials,
  INPUT_CLS, LABEL_CLS, BTN_GREEN, BTN_GHOST,
} from "@/components/dashboard/bits";
import { CediAvatar, useCediAvatar } from "@/components/dashboard/CediAvatar";
import { AccountQr } from "@/components/dashboard/AccountQr";
import { api, ApiError } from "@/lib/api";
import { usePlatformRates, fmtBps } from "@/lib/rates";
import { demoTeam } from "@/lib/demo";

/**
 * Account — profile, verification, payout account, team,
 * security, notifications and the session. Editable details go
 * through PATCH /v1/me/profile (demo mode keeps them local and
 * says so). Anything without a backend endpoint — password
 * change, 2FA, team invites, account closure — is shown as an
 * honest not-yet state, never a fake success.
 */

function ProfileDetailsForm({ me, demo, onSaved }: { me: Me; demo: boolean; onSaved: (name: string) => void }) {
  const merchant = me.merchant!;
  const role = me.user?.role ?? "owner";
  const canEditBusiness = demo || role === "owner" || role === "admin";
  const [fullName, setFullName] = useState(me.user?.fullName ?? "");
  const [phone, setPhone] = useState(me.user?.phone ?? "");
  const [legalName, setLegalName] = useState(merchant.name ?? "");
  const [tradingName, setTradingName] = useState(merchant.tradingName ?? "");
  const [regNumber, setRegNumber] = useState(merchant.businessRegNumber ?? "");
  const [tin, setTin] = useState(merchant.tin ?? "");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    setError(null);
    if (demo) {
      onSaved(legalName);
      setSaved(true);
      setSaving(false);
      return;
    }
    try {
      const r = await api<{
        merchant: { name: string; tradingName: string | null; businessRegNumber: string | null; tin: string | null };
        user: { fullName: string | null; phone: string | null } | null;
      }>("/me/profile", {
        method: "PATCH",
        body: JSON.stringify({
          full_name: fullName,
          phone,
          ...(canEditBusiness
            ? { legal_name: legalName, trading_name: tradingName, business_reg_number: regNumber, tin }
            : {}),
        }),
      });
      setLegalName(r.merchant.name);
      setTradingName(r.merchant.tradingName ?? "");
      setRegNumber(r.merchant.businessRegNumber ?? "");
      setTin(r.merchant.tin ?? "");
      if (r.user) {
        setFullName(r.user.fullName ?? "");
        setPhone(r.user.phone ?? "");
      }
      onSaved(r.merchant.name);
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save your details. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  const fields: {
    label: string; value: string; set: (v: string) => void;
    placeholder: string; disabled?: boolean; autoComplete?: string; inputMode?: "tel";
  }[] = [
    { label: "Your name", value: fullName, set: setFullName, placeholder: "e.g. Ama Serwaa", autoComplete: "name" },
    { label: "Phone", value: phone, set: setPhone, placeholder: "e.g. 024 412 3456", autoComplete: "tel", inputMode: "tel" },
    { label: "Business legal name", value: legalName, set: setLegalName, placeholder: "Registered business name", disabled: !canEditBusiness },
    { label: "Trading name", value: tradingName, set: setTradingName, placeholder: "Name customers see, if different", disabled: !canEditBusiness },
    { label: "Business registration no.", value: regNumber, set: setRegNumber, placeholder: "e.g. CS123456789", disabled: !canEditBusiness },
    { label: "TIN", value: tin, set: setTin, placeholder: "Tax identification number", disabled: !canEditBusiness },
  ];

  return (
    <form onSubmit={save} className="grid gap-5">
      <div className="grid gap-4 sm:grid-cols-2">
        {fields.map((f) => (
          <label key={f.label} className="block min-w-0">
            <span className={LABEL_CLS}>{f.label}</span>
            <input
              className={INPUT_CLS} value={f.value} disabled={f.disabled}
              onChange={(e) => f.set(e.target.value)} placeholder={f.placeholder}
              autoComplete={f.autoComplete} inputMode={f.inputMode}
            />
          </label>
        ))}
      </div>
      {!canEditBusiness && (
        <Banner tone="info">
          Business details can be changed by the account owner or an admin — your own name and phone above are yours to update.
        </Banner>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={saving} className={BTN_GREEN}>
          {saving ? "Saving…" : "Save changes"}
        </button>
        {saved && (
          <span className="text-[0.84rem] font-medium text-[#0A7C42]">
            {demo ? "Saved locally — demo data, nothing was sent." : "Saved — your details are up to date."}
          </span>
        )}
        {error && <span className="text-[0.84rem] text-[#B42318]">{error}</span>}
      </div>
      <p className="type-mono text-[0.68rem] leading-relaxed text-[#7A8A80]">
        Sign-in email{me.user?.email ? <>: <span className="text-[#33413A]">{me.user.email}</span></> : ""} — this is your login and stays fixed here.
        {merchant.country ? <> · Country: <span className="text-[#33413A]">{merchant.country}</span></> : ""}
        {me.user?.role ? <> · Role: <span className="text-[#33413A]">{me.user.role}</span></> : ""}
      </p>
    </form>
  );
}

function IconArrowRight({ size = 13, className }: { size?: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}><path d="M2 8h11M9 4l4 4-4 4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

function SectionCard({
  eyebrow, title, sub, children, className = "",
}: {
  eyebrow: string; title: string; sub?: string; children: React.ReactNode; className?: string;
}) {
  return (
    <section className={`pm-card min-w-0 p-5 sm:p-6 ${className}`}>
      <p className="pm-label">{eyebrow}</p>
      <h2 className="mt-1 text-[1.05rem] font-bold text-[#0C1210]">{title}</h2>
      {sub && <p className="mt-1 text-[0.85rem] leading-relaxed text-[#5B6B61]">{sub}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

const WORKSPACE_LINKS = [
  { href: "/dashboard/payment-links", title: "Payment Links & QR", body: "Shareable pay pages and QR codes — create a link, share it anywhere, get paid." },
  { href: "/dashboard/developers", title: "API keys & webhooks", body: "Secret and publishable keys, webhook endpoints and signing secrets." },
  { href: "/dashboard/settlements", title: "Settlements", body: "Balances, payout requests and payout history." },
  { href: "/dashboard/payments", title: "Payments", body: "Every charge on your account, with its status and reference." },
];

const NOTIF_KEY = "primemarketpay-notif-prefs";
const NOTIF_OPTIONS = [
  { id: "payments", label: "Payment received", body: "When a customer payment settles." },
  { id: "payouts", label: "Payout updates", body: "When a payout lands or fails." },
  { id: "weekly", label: "Weekly summary", body: "Your collections for the week, every Monday." },
  { id: "product", label: "Product news", body: "New features and fee changes." },
] as const;

function Notifications() {
  const [prefs, setPrefs] = useState<Record<string, boolean>>({ payments: true, payouts: true, weekly: false, product: false });
  useEffect(() => {
    try {
      const raw = localStorage.getItem(NOTIF_KEY);
      if (raw) setPrefs((p) => ({ ...p, ...(JSON.parse(raw) as Record<string, boolean>) }));
    } catch { /* defaults stand */ }
  }, []);
  const set = (id: string, v: boolean) => {
    setPrefs((p) => {
      const next = { ...p, [id]: v };
      try { localStorage.setItem(NOTIF_KEY, JSON.stringify(next)); } catch { /* session only */ }
      return next;
    });
  };
  return (
    <div>
      <ul className="divide-y divide-[#EEF3F0]">
        {NOTIF_OPTIONS.map((o) => (
          <li key={o.id} className="flex items-center gap-3 py-3.5 first:pt-0 last:pb-0">
            <span className="min-w-0 flex-1">
              <span className="block text-[0.9rem] font-semibold text-[#0C1210]">{o.label}</span>
              <span className="mt-0.5 block text-[0.8rem] leading-relaxed text-[#7A8A80]">{o.body}</span>
            </span>
            <Toggle checked={!!prefs[o.id]} onChange={(v) => set(o.id, v)} label={o.label} />
          </li>
        ))}
      </ul>
      <p className="mt-4 text-[0.8rem] leading-relaxed text-[#7A8A80]">
        Saved on this device for now — server-side notification preferences aren&apos;t wired yet,
        so these don&apos;t change what we email you today.
      </p>
    </div>
  );
}

export default function Account() {
  const rates = usePlatformRates();
  const me = useMe();
  const demo = useDemo();
  const [savedName, setSavedName] = useState<string | null>(null);
  const { seed: avatarSeed, isOverride, shuffle, reset } = useCediAvatar(me?.merchant?.id ?? null);
  const prefersReduced = useReducedMotion();
  const sectionAnim = (delay: number) => ({
    initial: prefersReduced ? undefined : { opacity: 0, y: 14 },
    animate: { opacity: 1, y: 0 },
    transition: { delay, duration: 0.4 },
  });

  if (!me) return <Rows n={5} />;

  if (!me.merchant) {
    return (
      <div className="grid max-w-[640px] grid-cols-1 gap-5">
        <PageHead eyebrow="Merchant" title="Account" demo={demo} />
        <section className="pm-card p-5 sm:p-6">
          <p className="text-[0.92rem] leading-relaxed text-[#33413A]">
            Your account page opens once your business is verified and approved.
          </p>
          <Link href="/dashboard/developers" className={`${BTN_GREEN} mt-4`}>
            Go to Developers <IconArrowRight size={12} />
          </Link>
        </section>
      </div>
    );
  }

  const merchant = me.merchant;
  const live = merchant.status === "active";
  const currenciesHeld = me.balancesByCurrency ? Object.keys(me.balancesByCurrency) : ["GHS"];
  const displayName = savedName ?? merchant.name;

  const kycDocs = [
    { label: "Business registration", done: !!merchant.businessRegNumber, detail: merchant.businessRegNumber ?? "Not on file" },
    { label: "Tax identification (TIN)", done: !!merchant.tin, detail: merchant.tin ?? "Not on file" },
    { label: "Trading name", done: !!merchant.tradingName, detail: merchant.tradingName ?? "Uses legal name" },
    { label: "Owner phone", done: !!me.user?.phone, detail: me.user?.phone ?? "Not on file" },
  ];

  const team = demo
    ? demoTeam()
    : [{
        id: "me",
        name: me.user?.fullName ?? merchant.name,
        email: me.user?.email ?? "—",
        role: me.user?.role ?? "Owner",
        status: "active",
      }];

  return (
    <div className="grid grid-cols-1 gap-5 sm:gap-6 min-w-0">
      <PageHead
        eyebrow="Merchant" title="Account" demo={demo}
        sub="Your business profile, verification, payout account, team and security."
      />

      {/* ── Profile hero ─────────────────────────────────────────── */}
      <motion.section {...sectionAnim(0)} className="relative overflow-hidden rounded-[24px] bg-[#052E22] text-white shadow-[0_24px_50px_-20px_rgba(5,46,34,0.55)]">
        <div aria-hidden="true" className="absolute inset-0 bg-[radial-gradient(560px_280px_at_88%_-20%,rgba(10,124,66,0.55),transparent_65%),radial-gradient(420px_240px_at_-10%_120%,rgba(217,45,32,0.28),transparent_60%)]" />
        <div aria-hidden="true" className="absolute -right-16 -top-16 h-56 w-56 rounded-full border border-white/10" />
        <div className="relative grid gap-6 p-5 sm:p-7 lg:grid-cols-[1fr_320px] lg:gap-8">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-4">
              <span className="shrink-0 overflow-hidden rounded-full ring-2 ring-white/25">
                <CediAvatar seed={avatarSeed} size={72} />
              </span>
              <div className="min-w-0">
                <h2 className="break-words text-[1.45rem] font-extrabold leading-tight sm:text-[1.8rem]">{displayName}</h2>
                <p className="type-mono mt-1 break-all text-[0.72rem] text-white/55">{merchant.id}</p>
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 ${live ? "border-[#0A7C42]/50 bg-[#0A7C42]/20" : "border-[#E8A13A]/50 bg-[#E8A13A]/15"}`}>
                    <LiveMark variant={live ? "live" : "test"} size="sm" />
                    <span className="type-mono text-[0.56rem] uppercase tracking-[0.12em] text-white/60">mode</span>
                  </span>
                  <Pill status={live ? "active" : merchant.status} />
                  {currenciesHeld.map((c) => (
                    <span key={c} className="type-mono rounded-full border border-white/20 bg-white/10 px-2.5 py-1 text-[0.64rem]">{c}</span>
                  ))}
                </div>
              </div>
            </div>
            <div className="mt-5 flex flex-wrap items-center gap-2.5">
              <button type="button" onClick={shuffle}
                className="inline-flex h-10 items-center rounded-full border border-white/25 px-4 text-[0.84rem] font-semibold text-white transition hover:bg-white/10 active:scale-[0.98] cursor-pointer">
                Shuffle my avatar
              </button>
              {isOverride && (
                <button type="button" onClick={reset}
                  className="type-mono text-[0.66rem] uppercase tracking-[0.08em] text-white/60 transition hover:text-white cursor-pointer">
                  Reset to my merchant face
                </button>
              )}
              <span className="type-mono text-[0.64rem] text-white/45">
                Face {avatarSeed + 1} of 100 · {isOverride ? "your shuffle, saved on this device" : "derived from your merchant id"}
              </span>
            </div>
          </div>
          <dl className="w-full self-start divide-y divide-white/10 rounded-2xl border border-white/10 bg-white/[0.06] px-4 py-1.5 backdrop-blur-sm sm:px-5">
            <div className="flex items-center justify-between gap-4 py-3.5">
              <dt className="type-mono text-[0.58rem] uppercase tracking-[0.14em] text-white/50">Available balance</dt>
              <dd className="shrink-0"><Money minor={me.balances.payableMinor} className="text-[1rem] font-bold" /></dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <dt className="type-mono text-[0.58rem] uppercase tracking-[0.14em] text-white/50">Payout account</dt>
              <dd className="shrink-0"><Money minor={me.balances.payoutMinor ?? "0"} className="text-[1rem] font-bold" /></dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <dt className="type-mono text-[0.58rem] uppercase tracking-[0.14em] text-white/50">Reserve held</dt>
              <dd className="shrink-0"><Money minor={me.balances.reserveMinor} className="text-[1rem] font-bold" /></dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <dt className="type-mono text-[0.58rem] uppercase tracking-[0.14em] text-white/50">Payments taken</dt>
              <dd className="pm-num shrink-0 text-[1rem] font-bold">
                {me.counts.total}
                <span className="ml-1.5 text-[0.72rem] font-medium text-white/55">{me.counts.succeeded} ok · {me.counts.failed} failed</span>
              </dd>
            </div>
          </dl>
        </div>
      </motion.section>

      <div className="grid grid-cols-1 items-start gap-5 sm:gap-6 lg:grid-cols-5">
        <div className="grid min-w-0 grid-cols-1 gap-5 sm:gap-6 lg:col-span-3">
          <motion.div {...sectionAnim(0.03)}>
            <SectionCard eyebrow="Business profile" title="Your details" sub="Keep your name and business details up to date — changes save straight to your account.">
              <ProfileDetailsForm me={me} demo={demo} onSaved={setSavedName} />
            </SectionCard>
          </motion.div>

          <motion.div {...sectionAnim(0.05)}>
            <AccountQr businessName={displayName} />
          </motion.div>

          <motion.div {...sectionAnim(0.07)}>
            <SectionCard eyebrow="Team" title="Who can access this account" sub={demo ? "Sample team — demo data." : "Team invites aren't wired yet, so only your own login is listed."}>
              <ul className="divide-y divide-[#EEF3F0]">
                {team.map((member) => (
                  <li key={member.id} className="flex items-center gap-3.5 py-3.5 first:pt-0 last:pb-0">
                    <Initials name={member.name} size={40} />
                    <span className="min-w-0 flex-1">
                      <span className="block break-words text-[0.92rem] font-semibold text-[#0C1210]">{member.name}</span>
                      <span className="block truncate text-[0.8rem] text-[#7A8A80]">{member.email}</span>
                    </span>
                    <span className="type-mono shrink-0 rounded-full border border-[#DCE5DF] bg-[#F7FAF8] px-2.5 py-1 text-[0.66rem] capitalize text-[#33413A]">{member.role}</span>
                    <Pill status={member.status} />
                  </li>
                ))}
              </ul>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button type="button" disabled title="Team invites are not available yet" className={BTN_GHOST}>
                  Invite teammate
                </button>
                <p className="min-w-[180px] flex-1 text-[0.8rem] leading-relaxed text-[#7A8A80]">
                  Invites and roles aren&apos;t available in the dashboard yet — contact support to add
                  someone and we&apos;ll set them up.
                </p>
              </div>
            </SectionCard>
          </motion.div>

          <motion.div {...sectionAnim(0.09)}>
            <SectionCard eyebrow="Notifications" title="What we tell you about">
              <Notifications />
            </SectionCard>
          </motion.div>
        </div>

        <div className="grid min-w-0 grid-cols-1 gap-5 sm:gap-6 lg:col-span-2">
          {/* Verification / KYC */}
          <motion.div {...sectionAnim(0.04)}>
            <SectionCard eyebrow="Verification" title="Business & KYC">
              {merchant.status === "active" ? (
                <div className="flex items-start gap-3">
                  <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#0A7C42]/12 text-[#0A7C42]">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="m4.5 12.5 5 5 10-11" /></svg>
                  </span>
                  <p className="text-[0.9rem] leading-relaxed text-[#33413A]">
                    <span className="font-bold text-[#0C1210]">Verified.</span> Your business is verified
                    and live keys are issued on this account.
                  </p>
                </div>
              ) : merchant.status === "kyb_rejected" ? (
                <div>
                  <Banner tone="warn">
                    Verification was not accepted: {merchant.rejectReason ?? "no reason recorded"}.
                    Resubmit your documents and we will look again.
                  </Banner>
                  <Link href="/register" className={`${BTN_GREEN} mt-4`}>Resubmit <IconArrowRight size={12} /></Link>
                </div>
              ) : merchant.status === "suspended" ? (
                <Banner tone="error">This account is suspended: {merchant.suspendedReason ?? "contact support"}.</Banner>
              ) : (
                <div>
                  <p className="text-[0.9rem] leading-relaxed text-[#33413A]">
                    Verification in progress. Test keys work now; live keys are issued on approval.
                  </p>
                  <Link href="/register" className={`${BTN_GHOST} mt-4`}>View application <IconArrowRight size={12} /></Link>
                </div>
              )}

              <ul className="mt-5 grid gap-2">
                {kycDocs.map((doc) => (
                  <li key={doc.label} className="flex items-center gap-3 rounded-2xl border border-[#EEF3F0] bg-[#F7FAF8] px-3.5 py-2.5">
                    <span aria-hidden="true" className={`grid h-6 w-6 shrink-0 place-items-center rounded-full ${doc.done ? "bg-[#0A7C42] text-white" : "border border-[#DCE5DF] bg-white text-[#9DB0A4]"}`}>
                      {doc.done ? (
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round"><path d="m4.5 12.5 5 5 10-11" /></svg>
                      ) : (
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M12 6v8M12 17.5v.5" /></svg>
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[0.86rem] font-semibold text-[#0C1210]">{doc.label}</span>
                      <span className="block truncate text-[0.78rem] text-[#7A8A80]">{doc.detail}</span>
                    </span>
                    <span className={`type-mono shrink-0 text-[0.62rem] uppercase tracking-[0.1em] ${doc.done ? "text-[#0A7C42]" : "text-[#7A5510]"}`}>
                      {doc.done ? "On file" : "Missing"}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-3.5 text-[0.8rem] leading-relaxed text-[#7A8A80]">
                Documents themselves are handled during verification — this list reflects the
                details on your account. Update registration and TIN under Your details.
              </p>
              {me.application && (
                <p className="type-mono mt-4 border-t border-[#EEF3F0] pt-3.5 text-[0.68rem] leading-relaxed text-[#7A8A80]">
                  Application {me.application.public_id} · {me.application.status.replace(/_/g, " ")}
                  {me.application.review_due_at
                    ? ` · decision due ${new Date(me.application.review_due_at).toLocaleDateString("en-GB")}`
                    : ""}
                </p>
              )}
            </SectionCard>
          </motion.div>

          {/* Payout account + terms */}
          <motion.div {...sectionAnim(0.06)}>
            <SectionCard eyebrow="Money out" title="Payout account">
              <div className="relative overflow-hidden rounded-2xl bg-[#052E22] p-4 text-white">
                <div aria-hidden="true" className="absolute inset-0 bg-[radial-gradient(240px_120px_at_90%_-20%,rgba(10,124,66,0.6),transparent_65%)]" />
                <div className="relative">
                  <p className="type-mono text-[0.58rem] uppercase tracking-[0.16em] text-white/55">Ready to send</p>
                  <p className="mt-1.5"><Money minor={me.balances.payoutMinor ?? "0"} className="text-[1.6rem] font-extrabold leading-none" /></p>
                  <p className="mt-2 text-[0.82rem] leading-relaxed text-white/65">
                    Send to any MoMo number instantly, in full. Bank payouts aren&apos;t wired yet.
                  </p>
                </div>
              </div>
              <dl className="mt-4 divide-y divide-[#EEF3F0]">
                {[
                  { dt: "Collection fee", dd: `${fmtBps(rates.collectionBps)} deducted when a payment settles` },
                  { dt: "Withdrawal commission", dd: `${fmtBps(rates.withdrawalBps)} on moving to the payout account` },
                  {
                    dt: "Settlement window",
                    dd: merchant.settlementDays
                      ? `T+${merchant.settlementDays} (${merchant.settlementDays === 1 ? "next day" : `${merchant.settlementDays} days`})`
                      : "T+0 (same day)",
                  },
                  { dt: "Reserve held", dd: null },
                ].map((row) => (
                  <div key={row.dt} className="flex items-center justify-between gap-4 py-3 first:pt-1 last:pb-0">
                    <dt className="pm-label">{row.dt}</dt>
                    <dd className="min-w-0 text-right text-[0.86rem] font-medium text-[#0C1210]">
                      {row.dd ?? <Money minor={me.balances.reserveMinor} className="font-bold" />}
                    </dd>
                  </div>
                ))}
              </dl>
              <Link href="/dashboard/settlements" className={`${BTN_GREEN} mt-5 w-full`}>
                Move &amp; send money <IconArrowRight size={12} />
              </Link>
            </SectionCard>
          </motion.div>

          {/* Security */}
          <motion.div {...sectionAnim(0.08)}>
            <SectionCard eyebrow="Security" title="Sign-in & protection">
              <ul className="divide-y divide-[#EEF3F0]">
                <li className="py-3.5 first:pt-0">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="min-w-0 flex-1">
                      <span className="block text-[0.9rem] font-semibold text-[#0C1210]">Password</span>
                      <span className="mt-0.5 block text-[0.8rem] leading-relaxed text-[#7A8A80]">
                        Changing your password here isn&apos;t wired yet — use “Forgot password” on the sign-in page.
                      </span>
                    </span>
                    <button type="button" disabled title="Password change is not available in the dashboard yet" className={BTN_GHOST}>
                      Change
                    </button>
                  </div>
                </li>
                <li className="py-3.5">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="min-w-0 flex-1">
                      <span className="block text-[0.9rem] font-semibold text-[#0C1210]">Two-factor authentication</span>
                      <span className="mt-0.5 block text-[0.8rem] leading-relaxed text-[#7A8A80]">
                        Not available yet — we&apos;ll announce it here when it lands. Keep your
                        secret keys on your server in the meantime.
                      </span>
                    </span>
                    <Toggle checked={false} onChange={() => {}} label="Two-factor authentication (not available yet)" disabled />
                  </div>
                </li>
                <li className="py-3.5 last:pb-0">
                  <p className="text-[0.9rem] leading-relaxed text-[#33413A]">
                    Signed in as <span className="font-semibold text-[#0C1210]">{me.user?.email ?? displayName}</span>.
                    Your session stays signed in on this device until you sign out.
                  </p>
                  <form action="/api/v1/auth/logout" method="post" className="mt-3.5">
                    <button className="inline-flex h-10 items-center justify-center rounded-full border border-[#D92D20]/40 bg-white px-4 text-[0.84rem] font-semibold text-[#B42318] transition hover:bg-[#D92D20]/[0.06] active:scale-[0.98] cursor-pointer">
                      Sign out
                    </button>
                  </form>
                </li>
              </ul>
            </SectionCard>
          </motion.div>

          {/* Workspace */}
          <motion.div {...sectionAnim(0.1)}>
            <SectionCard eyebrow="Shortcuts" title="Workspace">
              <ul className="divide-y divide-[#EEF3F0]">
                {WORKSPACE_LINKS.map((l) => (
                  <li key={l.href}>
                    <Link href={l.href} className="group flex items-center gap-3 rounded-xl py-3 transition hover:bg-[#F4F7F5] first:pt-0">
                      <span className="min-w-0 flex-1">
                        <span className="block text-[0.92rem] font-semibold text-[#0C1210]">{l.title}</span>
                        <span className="mt-0.5 block text-[0.8rem] leading-relaxed text-[#7A8A80]">{l.body}</span>
                      </span>
                      <IconArrowRight size={13} className="shrink-0 text-[#9DB0A4] transition group-hover:translate-x-0.5 group-hover:text-[#0A7C42]" />
                    </Link>
                  </li>
                ))}
              </ul>
            </SectionCard>
          </motion.div>

          {/* Danger zone */}
          <motion.div {...sectionAnim(0.12)}>
            <section className="min-w-0 rounded-[20px] border border-[#D92D20]/35 bg-[#D92D20]/[0.03] p-5 sm:p-6">
              <p className="pm-label !text-[#B42318]">Danger zone</p>
              <h2 className="mt-1 text-[1.05rem] font-bold text-[#0C1210]">Close this account</h2>
              <p className="mt-1.5 text-[0.86rem] leading-relaxed text-[#5B6B61]">
                Account closure isn&apos;t self-serve yet. Contact PrimeMarket Pay support and
                we&apos;ll close it after your balance is paid out — closing stops new payments
                and revokes your keys.
              </p>
              <button type="button" disabled title="Account closure is handled by support" className={`${BTN_GHOST} mt-4 !border-[#D92D20]/40 text-[#B42318]`}>
                Close account
              </button>
            </section>
          </motion.div>
        </div>
      </div>
    </div>
  );
}
