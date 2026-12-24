"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import {
  Rows, Banner, Pill, Empty, INPUT_CLS, LABEL_CLS,
  BTN_GREEN, BTN_GHOST, CopyButton, timeAgo,
} from "@/components/dashboard/bits";
import { useMe, useDemo } from "@/components/dashboard/Shell";
import { demoWebhooks, demoDeliveries } from "@/lib/demo";
import { api, ApiError } from "@/lib/api";

/**
 * Webhook endpoint management for the Developers page.
 *
 * RESPONSIVE STRATEGY
 *
 * No table. The API keys table above uses `min-w-[640px]` inside a horizontal
 * scroller, which works there because every cell is short. A webhook row holds
 * a full URL, and a URL inside a horizontally scrolling table on a phone is
 * unreadable — you scroll sideways to find the state column, lose the URL, and
 * scroll back.
 *
 * So this renders as plain rows with hairline dividers at every width,
 * and simply widens its internal grid at sm/lg. Rows degrade to phones
 * for free and lose nothing on desktop, because there are rarely more
 * than a handful of endpoints.
 *
 * Touch targets are >= 44px (`py-2.5` on a 0.86rem button clears it). The
 * secret panel wraps with `break-all` — a whsec_ is 38 characters and will
 * otherwise blow out the viewport on a 360px screen.
 */

interface Endpoint {
  id: string;
  mode: string;
  url: string;
  masked: string;
  events: string[];
  active: boolean;
  createdAt: string;
  lastDeliveredAt: string | null;
  deadCount: number;
}

export function WebhookEndpoints({ merchantActive }: { merchantActive: boolean }) {
  const me = useMe();
  const demo = useDemo();
  const loadGen = useRef(0);
  const [items, setItems] = useState<Endpoint[] | null>(null);
  const [fresh, setFresh] = useState<{ secret: string; note: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [mode, setMode] = useState<"test" | "live">("test");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    if (demo) {
      setItems(demoWebhooks());
      setError(null);
      return;
    }
    const gen = ++loadGen.current;
    api<{ data: Endpoint[] }>("/me/webhooks")
      .then((r) => { if (gen === loadGen.current) setItems(r.data); })
      .catch((e) => {
        if (gen !== loadGen.current) return;
        setItems([]);
        // 501 means the deployment has no vault key. That is an operator
        // problem, not a merchant one, so say so plainly instead of showing
        // an empty list that looks like their data vanished.
        setError(e instanceof ApiError ? e.message : "Could not load your endpoints.");
      });
  }, [demo]);

  /* Don't fire until /me has answered — a call fired while the
     Shell is still deciding demo vs live can resolve after the
     demo data lands and wipe it out. */
  useEffect(() => { if (me) load(); }, [load, me]);

  async function create() {
    setError(null);
    setFresh(null);
    setBusy(true);
    if (demo) {
      const secret = `whsec_demo_${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 8)}`;
      setFresh({ secret, note: "Demo endpoint — this secret is a sample. Register it for real once the backend is live." });
      setItems((prev) => [
        {
          id: `wh_demo_${Date.now()}`, mode, url: url.trim(),
          masked: `${secret.slice(0, 6)}••••••••${secret.slice(-4)}`,
          events: ["payment.succeeded"], active: true,
          createdAt: new Date().toISOString(), lastDeliveredAt: null, deadCount: 0,
        },
        ...(prev ?? []),
      ]);
      setUrl("");
      setBusy(false);
      return;
    }
    try {
      const r = await api<{ secret: string; message: string }>("/me/webhooks", {
        method: "POST",
        body: JSON.stringify({ url: url.trim(), mode }),
      });
      setFresh({ secret: r.secret, note: r.message });
      setUrl("");
      load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not register that endpoint.");
    } finally {
      setBusy(false);
    }
  }

  async function rotate(id: string) {
    setError(null);
    setFresh(null);
    if (demo) {
      const secret = `whsec_demo_${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 8)}`;
      setFresh({ secret, note: "Demo rotation — this secret is a sample. Rotate it for real once the backend is live." });
      setItems((prev) => prev?.map((e) => (e.id === id ? { ...e, masked: `${secret.slice(0, 6)}••••••••${secret.slice(-4)}` } : e)) ?? prev);
      return;
    }
    try {
      const r = await api<{ secret: string; message: string }>(`/me/webhooks/${id}/rotate`, { method: "POST" });
      setFresh({ secret: r.secret, note: r.message });
      load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not rotate that secret.");
    }
  }

  async function disable(id: string) {
    setError(null);
    if (demo) {
      setItems((prev) => prev?.map((e) => (e.id === id ? { ...e, active: false } : e)) ?? prev);
      return;
    }
    try {
      await api(`/me/webhooks/${id}`, { method: "DELETE" });
      load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not disable that endpoint.");
    }
  }

  const deliveries = demo ? demoDeliveries() : [];

  return (
    <section className="pm-card min-w-0 overflow-hidden">
      <div className="px-5 pb-4 pt-5 sm:px-6">
        <p className="pm-label">Webhooks</p>
        <h2 className="mt-1 text-[1.05rem] font-bold text-[#0C1210]">Webhook endpoints</h2>
        <p className="mt-1 max-w-[62ch] text-[0.86rem] leading-relaxed text-[#5B6B61]">
          Where we POST when a payment resolves. A customer returning to your site is not
          proof of payment — ship goods on the webhook.
        </p>
      </div>

      <div className="grid gap-4 px-5 sm:px-6">
        {fresh && (
          <div className="rounded-2xl border-2 border-[#D92D20]/50 bg-[#D92D20]/[0.05] p-4 sm:p-5">
            <p className="mb-2 font-bold text-[0.95rem] text-[#B42318]">Copy this now. It will not be shown again.</p>
            <code className="type-mono block break-all rounded-xl border border-[#DCE5DF] bg-white px-3.5 py-3 text-[0.76rem] text-[#0C1210] sm:text-[0.82rem]">
              {fresh.secret}
            </code>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <CopyButton text={fresh.secret} label="Copy secret" />
              <p className="min-w-[16ch] flex-1 text-[0.82rem] leading-relaxed text-[#7A5510]">{fresh.note}</p>
            </div>
          </div>
        )}
        {error && <Banner tone="warn">{error}</Banner>}

        <div className="rounded-2xl bg-[#F7FAF8] p-4 sm:p-5">
          <div className="grid gap-3 sm:grid-cols-[1fr_auto_auto] sm:items-end">
            <label className="grid min-w-0 gap-1.5">
              <span className={LABEL_CLS}>Endpoint URL</span>
              <input
                type="url" inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                value={url} onChange={(e) => setUrl(e.target.value)}
                placeholder="https://yourshop.com/hooks/primemarketpay"
                className={`${INPUT_CLS} type-mono text-[0.82rem]`}
              />
            </label>
            <label className="grid gap-1.5">
              <span className={LABEL_CLS}>Mode</span>
              <select
                value={mode} onChange={(e) => setMode(e.target.value as "test" | "live")}
                className={`${INPUT_CLS} type-mono text-[0.82rem] sm:w-auto`}
              >
                <option value="test">test</option>
                <option value="live" disabled={!merchantActive}>
                  live{merchantActive ? "" : " — after verification"}
                </option>
              </select>
            </label>
            <button type="button" onClick={create} disabled={busy || !url.trim()} className={BTN_GREEN}>
              {busy ? "Adding…" : "Add endpoint"}
            </button>
          </div>
          <p className="mt-3 text-[0.8rem] leading-relaxed text-[#5B6B61]">
            HTTPS only. In test mode <code className="type-mono">http://localhost</code> is accepted,
            but our servers cannot reach your laptop — use a tunnel to receive real deliveries.
          </p>
        </div>
      </div>

      <div className="px-5 pb-5 pt-4 sm:px-6 sm:pb-6">
        {items === null && <Rows n={2} />}
        {items?.length === 0 && !error && (
          <Empty
            title="No endpoints yet"
            body="Until you add one, payments will succeed and your server will never be told."
          />
        )}
        <ul className="grid gap-3.5">
          {items?.map((e) => {
            const logs = deliveries.filter((d) => d.endpointId === e.id);
            return (
              <li key={e.id} className={`rounded-2xl border border-[#DCE5DF] p-4 sm:p-5 ${e.active ? "bg-white" : "bg-[#F7FAF8] opacity-75"}`}>
                <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                  <div className="min-w-0 flex-1">
                    <p className="type-mono break-all text-[0.8rem] font-medium text-[#0C1210] sm:text-[0.84rem]">{e.url}</p>
                    <p className="type-mono mt-1 text-[0.72rem] text-[#7A8A80]">signing secret {e.masked}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Pill status={e.mode} />
                    <Pill status={e.active ? "active" : "disabled"} />
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap gap-1.5">
                  {e.events.map((ev) => (
                    <span key={ev} className="type-mono rounded-full border border-[#0A7C42]/30 bg-[#EAF4EE] px-2.5 py-1 text-[0.68rem] text-[#052E22]">{ev}</span>
                  ))}
                </div>

                {e.deadCount > 0 && (
                  <div className="mt-3">
                    <Banner tone="error">
                      {e.deadCount} event{e.deadCount === 1 ? "" : "s"} gave up after all retries. Those
                      payments were never delivered to you — reconcile them from the Payments page.
                    </Banner>
                  </div>
                )}

                <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                  <p className="type-mono text-[0.72rem] text-[#7A8A80]">
                    {e.lastDeliveredAt ? `last delivery ${timeAgo(e.lastDeliveredAt)} · ${new Date(e.lastDeliveredAt).toLocaleString("en-GB")}` : "no deliveries yet"}
                  </p>
                  {e.active && (
                    <div className="flex flex-wrap gap-2">
                      <button type="button" onClick={() => rotate(e.id)} className={BTN_GHOST}>Rotate secret</button>
                      <button type="button" onClick={() => disable(e.id)} className={`${BTN_GHOST} !border-[#D92D20]/30 text-[#B42318]`}>Disable</button>
                    </div>
                  )}
                </div>

                {logs.length > 0 && (
                  <div className="mt-4 border-t border-[#EEF3F0] pt-3.5">
                    <p className="pm-label mb-2">Recent deliveries{demo ? " · demo data" : ""}</p>
                    <ul className="grid gap-1.5">
                      {logs.map((d) => (
                        <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.8rem]">
                          <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${d.ok ? "bg-[#0A7C42]" : "bg-[#D92D20]"}`} />
                          <span className="type-mono min-w-0 flex-1 truncate text-[0.76rem] text-[#33413A]">{d.event}</span>
                          <span className={`type-mono text-[0.72rem] font-semibold ${d.ok ? "text-[#0A7C42]" : "text-[#B42318]"}`}>
                            {d.status === 0 ? "no response" : `HTTP ${d.status}`}
                          </span>
                          <span className="type-mono text-[0.7rem] text-[#7A8A80]">
                            {d.attempts} attempt{d.attempts === 1 ? "" : "s"} · {timeAgo(d.at)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {!demo && items && items.length > 0 && (
          <p className="mt-4 text-[0.8rem] leading-relaxed text-[#7A8A80]">
            A per-delivery log isn&apos;t returned by the API yet — last-delivery times and dead-letter
            counts above are the live signal. Reconcile anything missing from the Payments page.
          </p>
        )}
      </div>
    </section>
  );
}
