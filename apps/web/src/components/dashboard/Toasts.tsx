"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { api } from "@/lib/api";

/**
 * Toasts for the signed-in dashboard.
 *
 * Two sources feed the same viewport:
 *
 *  1. Imperative calls through useToast() — a withdrawal requested,
 *     a setting saved. The moment already happened; the toast is
 *     the receipt.
 *
 *  2. The merchant's payout alerts (GET /me/alerts), polled from
 *     inside this provider. The notifications centre in the shell
 *     is untouched and keeps its own copy; this is a second,
 *     transient surface over the same data.
 *
 * POLLING RULES (deliberate, do not loosen):
 *  - The first successful fetch is a BASELINE. It fills the seen
 *    set and toasts nothing: a merchant signing in must not be
 *    greeted by a stack of everything that happened this week.
 *  - After that, an alert toasts exactly once — dedupe is by
 *    alert id, kept for the session, and an id enters the seen
 *    set whether or not its toast was still on screen.
 *  - A failed fetch changes nothing and retries on the next tick.
 *
 * Motion is plain CSS (keyframes in globals.css): slide + fade
 * in, fade out. The global reduced-motion rule collapses both.
 */

export type ToastTone = "ok" | "warn" | "error";

interface ToastItem {
  key: number;
  title: string;
  body?: string;
  tone: ToastTone;
  leaving: boolean;
}

interface ToastApi {
  toast: (title: string, body?: string, tone?: ToastTone) => void;
}

const ToastContext = createContext<ToastApi>({ toast: () => {} });
export const useToast = () => useContext(ToastContext);

interface PayoutAlert {
  id: string;
  kind: string;
  title: string;
  body: string;
  created_at: string;
  read: boolean;
}

const POLL_MS = 45_000;
const DISMISS_MS = 5_000;
const EXIT_MS = 260;
const MAX_VISIBLE = 4;

const ACCENT: Record<ToastTone, string> = {
  ok: "#0A7C42",
  warn: "#E8A13A",
  error: "#D92D20",
};

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const seenAlerts = useRef<Set<string> | null>(null);

  const dismiss = useCallback((key: number) => {
    setToasts((list) =>
      list.map((t) => (t.key === key ? { ...t, leaving: true } : t)),
    );
    window.setTimeout(() => {
      setToasts((list) => list.filter((t) => t.key !== key));
    }, EXIT_MS);
  }, []);

  const toast = useCallback(
    (title: string, body?: string, tone: ToastTone = "ok") => {
      const key = ++seq.current;
      setToasts((list) => [
        ...list.slice(-(MAX_VISIBLE - 1)),
        { key, title, body, tone, leaving: false },
      ]);
    },
    [],
  );

  /* ---- payout alerts → toasts (see polling rules above) ---- */
  useEffect(() => {
    let alive = true;

    const poll = async () => {
      try {
        const r = await api<{ data: PayoutAlert[] }>("/me/alerts");
        if (!alive) return;
        const rows = r.data ?? [];
        if (seenAlerts.current === null) {
          // Baseline: remember everything, toast nothing.
          seenAlerts.current = new Set(rows.map((a) => a.id));
          return;
        }
        for (const a of rows) {
          if (seenAlerts.current.has(a.id)) continue;
          seenAlerts.current.add(a.id);
          toast(
            a.title,
            a.body,
            /fail|reject|error/i.test(a.kind) ? "error" : "ok",
          );
        }
      } catch {
        // Transient failure: keep the baseline (or lack of one)
        // exactly as it was and try again next tick.
      }
    };

    poll();
    const t = window.setInterval(poll, POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [toast]);

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed right-4 bottom-24 sm:right-6 sm:bottom-6 z-[120] flex w-[min(92vw,360px)] flex-col gap-2"
      >
        {toasts.map((t) => (
          <ToastCard key={t.key} item={t} onDismiss={() => dismiss(t.key)} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/**
 * One toast. It owns its auto-dismiss timer so hovering can pause
 * it: hover freezes the countdown where it stands, leaving
 * resumes with whatever time was left — not a fresh five seconds.
 */
function ToastCard({
  item,
  onDismiss,
}: {
  item: ToastItem;
  onDismiss: () => void;
}) {
  const timer = useRef<number | null>(null);
  const deadline = useRef(0);
  const remaining = useRef(DISMISS_MS);

  const clear = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  };

  const arm = useCallback(
    (ms: number) => {
      clear();
      remaining.current = ms;
      deadline.current = Date.now() + ms;
      timer.current = window.setTimeout(onDismiss, ms);
    },
    // onDismiss identity is stable enough for this leaf's purposes;
    // the timer is (re)armed on mount and on hover-leave only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    arm(DISMISS_MS);
    return clear;
  }, [arm]);

  return (
    <div
      role="status"
      onClick={onDismiss}
      onMouseEnter={() => {
        if (timer.current !== null) {
          remaining.current = Math.max(0, deadline.current - Date.now());
          clear();
        }
      }}
      onMouseLeave={() => arm(Math.max(600, remaining.current))}
      className={`toast-card pointer-events-auto flex cursor-pointer gap-3 rounded-[18px] border border-[#DCE5DF] bg-white py-3 pr-4 pl-3.5 shadow-[0_18px_44px_-12px_rgba(5,46,34,0.4)] transition-[opacity,transform] duration-300 ${
        item.leaving
          ? "translate-y-1 opacity-0"
          : "toast-enter opacity-100"
      }`}
    >
      <span
        aria-hidden="true"
        className="mt-0.5 w-[3px] shrink-0 self-stretch rounded-full"
        style={{ background: ACCENT[item.tone] }}
      />
      <span aria-hidden="true" className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full" style={{ background: `${ACCENT[item.tone]}18`, color: ACCENT[item.tone] }}>
        {item.tone === "ok" ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="m4.5 12.5 5 5 10-11" /></svg>
        ) : (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M12 5v9M12 18.5v.5" /></svg>
        )}
      </span>
      <span className="min-w-0">
        <span className="font-semibold block text-[0.86rem] leading-snug text-[#0C1210]">
          {item.title}
        </span>
        {item.body && (
          <span className="mt-0.5 block text-[0.8rem] leading-relaxed break-words text-[#5B6B61]">
            {item.body}
          </span>
        )}
      </span>
    </div>
  );
}
