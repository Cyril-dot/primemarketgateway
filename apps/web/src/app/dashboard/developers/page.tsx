"use client";

import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import { motion, useReducedMotion } from "motion/react";
import { useMe, useDemo } from "@/components/dashboard/Shell";
import {
  Rows, PageHead, KpiCard, Banner, Empty, Pill, SegTabs, CopyButton,
  BTN_PRIMARY, BTN_GREEN, BTN_GHOST, timeAgo,
} from "@/components/dashboard/bits";
import { WebhookEndpoints } from "@/components/dashboard/WebhookEndpoints";
import { demoKeys } from "@/lib/demo";
import { api, ApiError } from "@/lib/api";

interface Key {
  id: string; mode: string; type: string; masked: string;
  label: string | null; createdAt: string; lastUsedAt: string | null; active: boolean;
}

const SNIPPETS: Record<string, { label: string; code: string }> = {
  curl: {
    label: "cURL",
    code: `curl \\
  https://primemarketgateway.onrender.com/v1/payment_intents \\
  -H "Authorization: Bearer <your secret key>" \\
  -H "Idempotency-Key: $(uuidgen)" \\
  -H "Content-Type: application/json" \\
  -d '{
    "amount": 25000,
    "currency": "GHS",
    "method": "mobile_money",
    "network": "MTN",
    "customer": { "phone": "0244123456" },
    "reference": "order-001"
  }'`,
  },
  node: {
    label: "Node.js",
    code: `const res = await fetch("https://primemarketgateway.onrender.com/v1/payment_intents", {
  method: "POST",
  headers: {
    Authorization: \`Bearer \${process.env.PRIMEMARKET_SECRET_KEY}\`,
    "Idempotency-Key": crypto.randomUUID(),
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    amount: 25000, // pesewas — GH₵ 250.00
    currency: "GHS",
    method: "mobile_money",
    network: "MTN",
    customer: { phone: "0244123456" },
    reference: "order-001",
  }),
});
const intent = await res.json();`,
  },
  python: {
    label: "Python",
    code: `import os, uuid, requests

res = requests.post(
    "https://primemarketgateway.onrender.com/v1/payment_intents",
    headers={
        "Authorization": f"Bearer {os.environ['PRIMEMARKET_SECRET_KEY']}",
        "Idempotency-Key": str(uuid.uuid4()),
    },
    json={
        "amount": 25000,  # pesewas — GH₵ 250.00
        "currency": "GHS",
        "method": "mobile_money",
        "network": "MTN",
        "customer": {"phone": "0244123456"},
        "reference": "order-001",
    },
)
intent = res.json()`,
  },
};

export default function Developers() {
  const me = useMe();
  const demo = useDemo();
  const loadGen = useRef(0);
  const prefersReduced = useReducedMotion();
  const sectionAnim = (delay: number) => ({
    initial: prefersReduced ? undefined : { opacity: 0, y: 14 },
    animate: { opacity: 1, y: 0 },
    transition: { delay, duration: 0.4 },
  });
  const [keys, setKeys] = useState<Key[] | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modeFilter, setModeFilter] = useState("all");
  const [snippet, setSnippet] = useState("curl");
  const [creating, setCreating] = useState<string | null>(null);

  const load = useCallback(() => {
    if (demo) {
      setKeys(demoKeys());
      setError(null);
      return;
    }
    const gen = ++loadGen.current;
    api<{ data: Key[] }>("/me/keys")
      .then((r) => { if (gen === loadGen.current) setKeys(r.data); })
      .catch((e) => {
        if (gen !== loadGen.current) return;
        setKeys([]);
        setError(e instanceof ApiError ? e.message : "Could not load your keys.");
      });
  }, [demo]);

  useEffect(() => { if (me) load(); }, [load, me]);

  async function create(mode: "test" | "live") {
    setError(null);
    setFresh(null);
    setCreating(mode);
    if (demo) {
      const full = `ck_${mode}_demo_${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
      setFresh(full);
      setKeys((prev) => [
        {
          id: `key_demo_${Date.now()}`, mode, type: "secret",
          masked: `${full.slice(0, 8)}••••••••${full.slice(-4)}`,
          label: "Created from dashboard", createdAt: new Date().toISOString(),
          lastUsedAt: null, active: true,
        },
        ...(prev ?? []),
      ]);
      setCreating(null);
      return;
    }
    try {
      const r = await api<{ key: string }>("/me/keys", {
        method: "POST",
        body: JSON.stringify({ mode, type: "secret", label: "Created from dashboard" }),
      });
      setFresh(r.key);
      load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not create a key.");
    } finally {
      setCreating(null);
    }
  }

  const visibleKeys = useMemo(
    () => keys?.filter((k) => modeFilter === "all" || k.mode === modeFilter) ?? null,
    [keys, modeFilter],
  );
  const liveKeys = keys?.filter((k) => k.mode === "live" && k.active).length ?? 0;
  const testKeys = keys?.filter((k) => k.mode === "test" && k.active).length ?? 0;
  const lastUsed = keys?.map((k) => k.lastUsedAt).filter(Boolean).sort().at(-1) ?? null;

  return (
    <div className="grid grid-cols-1 gap-5 sm:gap-6 min-w-0">
      <PageHead
        eyebrow="API" title="Developers" demo={demo}
        sub="Secret keys belong on your server — never in a browser, a mobile app, or a repository. Amounts are integers in pesewas: GH₵ 250.00 is 25000."
        actions={
          <>
            <button type="button" onClick={() => create("test")} disabled={creating !== null} className={BTN_GHOST}>
              {creating === "test" ? "Creating…" : "New test key"}
            </button>
            <button type="button" onClick={() => create("live")} disabled={creating !== null} className={BTN_PRIMARY}>
              {creating === "live" ? "Creating…" : "New live key"}
            </button>
          </>
        }
      />

      <section aria-label="Developer summary" className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <KpiCard label="Live keys" accent="#D92D20" value={<span className="pm-num">{keys === null ? "—" : liveKeys}</span>} sub="Active, moving real money" />
        <KpiCard label="Test keys" accent="#E8A13A" value={<span className="pm-num">{keys === null ? "—" : testKeys}</span>} sub="Active test-mode keys" />
        <KpiCard label="Base URL" accent="#052E22" value={<span className="type-mono break-all text-[0.72rem] font-semibold leading-snug sm:text-[0.8rem]">primemarketgateway.onrender.com</span>} sub="Base path /v1 — every call starts here" />
        <KpiCard label="Last key used" accent="#0A7C42" value={<span className="text-[1rem] sm:text-[1.15rem]">{keys === null ? "—" : lastUsed ? timeAgo(lastUsed) : "Never"}</span>} sub={lastUsed ? new Date(lastUsed).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "No API calls yet"} />
      </section>

      {fresh && (
        <div className="rounded-[20px] border-2 border-[#D92D20]/50 bg-[#D92D20]/[0.05] p-4 sm:p-5">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-3">
            <p className="font-bold text-[0.98rem] text-[#B42318]">Copy this now. It will not be shown again.</p>
            <CopyButton text={fresh} label="Copy key" />
          </div>
          <code className="type-mono block break-all rounded-xl border border-[#DCE5DF] bg-white px-3.5 py-3 text-[0.78rem] text-[#0C1210] sm:text-[0.84rem]">
            {fresh}
          </code>
          <p className="mt-2.5 text-[0.82rem] leading-relaxed text-[#7A5510]">
            Only a hash is stored — there is no way to recover this key later.
            {demo ? " (Demo key — sample only.)" : ""}
          </p>
        </div>
      )}
      {error && (
        <Banner tone="warn" action={<button type="button" onClick={load} className={BTN_GHOST}>Retry</button>}>{error}</Banner>
      )}

      {/* ── API keys ─────────────────────────────────────────────── */}
      <motion.section {...sectionAnim(0)} className="pm-card min-w-0 overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 px-5 pb-4 pt-5 sm:px-6">
          <div className="min-w-0 flex-1">
            <h2 className="text-[1.05rem] font-bold text-[#0C1210]">API keys</h2>
            <p className="mt-0.5 text-[0.82rem] leading-relaxed text-[#7A8A80]">
              Keys are masked after creation — the full secret is shown once, when you create it.
              There is no reveal for existing keys.
            </p>
          </div>
          <SegTabs
            ariaLabel="Filter keys by mode" value={modeFilter} onChange={setModeFilter}
            options={[
              { value: "all", label: "All" },
              { value: "test", label: "Test" },
              { value: "live", label: "Live" },
            ]}
          />
        </div>

        {keys === null && <div className="px-5 pb-6 sm:px-6"><Rows n={3} /></div>}
        {visibleKeys?.length === 0 && !error && (
          <div className="px-5 pb-6 sm:px-6">
            <Empty
              title={modeFilter === "all" ? "No API keys yet" : `No ${modeFilter} keys`}
              body="Create a key above and make your first charge in minutes."
            />
          </div>
        )}

        {visibleKeys && visibleKeys.length > 0 && (
          <>
            <ul className="divide-y divide-[#EEF3F0] border-t border-[#EEF3F0] md:hidden">
              {visibleKeys.map((k) => (
                <li key={k.id} className="px-5 py-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="type-mono min-w-0 flex-1 break-all text-[0.82rem] font-medium text-[#0C1210]">{k.masked}</span>
                    <Pill status={k.mode} />
                    <Pill status={k.active ? "active" : "revoked"} />
                  </div>
                  <dl className="mt-3 grid grid-cols-3 gap-3 text-[0.8rem]">
                    <div className="min-w-0"><dt className="pm-label">Type</dt><dd className="mt-1 capitalize text-[#33413A]">{k.type}</dd></div>
                    <div className="min-w-0"><dt className="pm-label">Created</dt><dd className="type-mono mt-1 text-[0.74rem] text-[#33413A]">{new Date(k.createdAt).toLocaleDateString("en-GB")}</dd></div>
                    <div className="min-w-0"><dt className="pm-label">Last used</dt><dd className="type-mono mt-1 text-[0.74rem] text-[#33413A]">{k.lastUsedAt ? timeAgo(k.lastUsedAt) : "never"}</dd></div>
                  </dl>
                  {k.label && <p className="mt-2 truncate text-[0.8rem] text-[#7A8A80]">{k.label}</p>}
                </li>
              ))}
            </ul>

            <div className="hidden overflow-x-auto md:block">
              <table className="w-full min-w-[720px] border-collapse text-left">
                <caption className="sr-only">API keys</caption>
                <thead>
                  <tr className="border-y border-[#DCE5DF] bg-[#F7FAF8]">
                    {["Key", "Mode", "Type", "Label", "Created", "Last used", "State"].map((h) => (
                      <th key={h} scope="col" className="pm-label px-4 py-3 font-medium">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EEF3F0]">
                  {visibleKeys.map((k) => (
                    <tr key={k.id} className="pm-row-hover">
                      <td className="type-mono whitespace-nowrap px-4 py-3.5 text-[0.8rem] font-medium text-[#0C1210]">{k.masked}</td>
                      <td className="whitespace-nowrap px-4 py-3.5"><Pill status={k.mode} /></td>
                      <td className="whitespace-nowrap px-4 py-3.5 text-[0.84rem] capitalize text-[#33413A]">{k.type}</td>
                      <td className="max-w-[180px] truncate px-4 py-3.5 text-[0.84rem] text-[#5B6B61]">{k.label ?? "—"}</td>
                      <td className="type-mono whitespace-nowrap px-4 py-3.5 text-[0.74rem] text-[#5B6B61]">{new Date(k.createdAt).toLocaleDateString("en-GB")}</td>
                      <td className="type-mono whitespace-nowrap px-4 py-3.5 text-[0.74rem] text-[#5B6B61]">
                        {k.lastUsedAt ? `${timeAgo(k.lastUsedAt)}` : "never"}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5"><Pill status={k.active ? "active" : "revoked"} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {me?.merchant?.status !== "active" && (
          <p className="border-t border-[#EEF3F0] px-5 py-3.5 text-[0.82rem] leading-relaxed text-[#7A5510] sm:px-6">
            Keys are issued once your merchant application is approved and your account is
            active. While the application is pending, the dashboard — including this page —
            is blocked.
          </p>
        )}
      </motion.section>

      {/* ── Quickstart + docs ────────────────────────────────────── */}
      <div className="grid grid-cols-1 items-start gap-5 sm:gap-6 lg:grid-cols-5">
        <motion.section {...sectionAnim(0.04)} className="min-w-0 overflow-hidden rounded-[20px] bg-[#052E22] text-white shadow-[0_24px_50px_-20px_rgba(5,46,34,0.55)] lg:col-span-3">
          <div className="flex flex-wrap items-center gap-3 px-5 pb-3 pt-5 sm:px-6">
            <div className="min-w-0 flex-1">
              <p className="type-mono flex items-center gap-2 text-[0.58rem] uppercase tracking-[0.16em] text-white/50">
                <span aria-hidden="true" className="h-[3px] w-6 rounded-full bg-[#D92D20]" /> Quickstart
              </p>
              <h2 className="mt-1.5 text-[1.05rem] font-bold">Your first charge</h2>
            </div>
            <div className="flex rounded-full border border-white/15 bg-white/[0.07] p-1" role="group" aria-label="Code language">
              {Object.entries(SNIPPETS).map(([value, s]) => (
                <button
                  key={value} type="button" aria-pressed={snippet === value}
                  onClick={() => setSnippet(value)}
                  className={`rounded-full px-3 py-1.5 type-mono text-[0.7rem] transition cursor-pointer ${snippet === value ? "bg-white font-semibold text-[#052E22]" : "text-white/65 hover:text-white"}`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
          <div className="px-5 sm:px-6">
            <pre className="type-mono overflow-x-auto whitespace-pre rounded-2xl border border-white/10 bg-black/25 p-4 text-[0.72rem] leading-[1.75] text-[#D7EBDF] sm:p-5 sm:text-[0.78rem]">
              {SNIPPETS[snippet].code}
            </pre>
          </div>
          <div className="flex flex-wrap items-center gap-3 px-5 py-4 sm:px-6">
            <CopyButton text={SNIPPETS[snippet].code} label="Copy snippet" className="!border-white/25 !bg-transparent text-white hover:!border-white" />
            <p className="min-w-[200px] flex-1 text-[0.8rem] leading-relaxed text-white/60">
              Swap in your secret key and run it: create returns checkout_url — open it (or call the checkout prompt endpoint), handle the SMS OTP on first payment, approve the PIN prompt, then watch it land on Payments. Or use the live preview above.
            </p>
          </div>
        </motion.section>

        <motion.section {...sectionAnim(0.08)} className="pm-card min-w-0 p-5 sm:p-6 lg:col-span-2">
          <p className="pm-label">Documentation</p>
          <h2 className="mt-1 text-[1.05rem] font-bold text-[#0C1210]">Take the docs with you</h2>
          <p className="mt-1.5 text-[0.86rem] leading-relaxed text-[#5B6B61]">
            The API reference as a download, the ordered integration guide with the first-time OTP flow, a live preview to test your key, and a Postman collection.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <code className="type-mono break-all rounded-full border border-[#DCE5DF] bg-[#F7FAF8] px-3.5 py-2 text-[0.78rem] text-[#0C1210]">
              https://primemarketgateway.onrender.com/v1
            </code>
            <CopyButton text="https://primemarketgateway.onrender.com/v1" label="Copy base URL" />
          </div>
          <div className="mt-5 grid gap-2">
            <a href="/preview" className={`${BTN_GREEN} w-full`}>
              Live preview — test with your key
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2 8h11M9 4l4 4-4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </a>
            <a href="/docs/integration" className={`${BTN_GHOST} !h-11 w-full`}>
              Integration guide (OTP first-time flow)
            </a>
            <a href="/docs" className={`${BTN_GHOST} !h-11 w-full`}>
              Read the documentation
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2 8h11M9 4l4 4-4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </a>
            <a href="/primemarket-pay-integration-guide.pdf" download className={`${BTN_GHOST} !h-11 w-full`}>
              Download integration guide (PDF)
            </a>
            <a href="/primemarket-pay-integration-guide.md" download className={`${BTN_GHOST} !h-11 w-full`}>
              Integration guide (.md)
            </a>
            <a href="/docs/primemarketpay-api-reference.md" download className={`${BTN_GHOST} !h-11 w-full`}>
              API reference (.md)
            </a>
            <a href="/docs/primemarketpay-postman-collection.json" download className={`${BTN_GHOST} !h-11 w-full`}>
              Postman collection (.json)
            </a>
          </div>
          <ul className="mt-5 grid gap-2.5 border-t border-[#EEF3F0] pt-4 text-[0.84rem] leading-relaxed text-[#5B6B61]">
            <li className="flex gap-2.5"><span aria-hidden="true" className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[#0A7C42]" />Idempotency-Key on every charge — safe retries, no double debits.</li>
            <li className="flex gap-2.5"><span aria-hidden="true" className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[#D92D20]" />Verify webhook signatures before shipping goods.</li>
            <li className="flex gap-2.5"><span aria-hidden="true" className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[#052E22]" />Live API: https://primemarketgateway.onrender.com/v1 — checkout on https://primemarketgateway-murex.vercel.app.</li>
          </ul>
        </motion.section>
      </div>

      <motion.div {...sectionAnim(0.12)}>
        <WebhookEndpoints merchantActive={me?.merchant?.status === "active"} />
      </motion.div>
    </div>
  );
}
