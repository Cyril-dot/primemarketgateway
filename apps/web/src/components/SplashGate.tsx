"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Mark } from "@/components/ui/Mark";

/**
 * The splash gate: a short static PrimeMarket Pay lockup, shown once
 * per browser session. No video — the old loader film still
 * carried the previous brand in its frames.
 *
 *   - First load of the session: mark + wordmark + red-to-green
 *     bar on deep green, gone after 800ms (fade 250ms).
 *   - Repeat loads in the same session: the flag in
 *     sessionStorage dismisses the gate in a layout effect,
 *     before paint — it never flashes.
 *   - prefers-reduced-motion: dismissed before paint.
 *   - Payment surfaces NEVER show it (owner's direction,
 *     2026-10-08): /pay/* and /checkout/* go straight to
 *     paying. The gate dismisses before paint on those routes
 *     and does not set the session flag.
 */

const FLAG = "sp-splash-v1";
const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function SplashGate() {
  const [phase, setPhase] = useState<"show" | "fading" | "gone">("show");
  const dismissed = useRef(false);
  const timers = useRef<number[]>([]);

  const dismiss = () => {
    if (dismissed.current) return;
    dismissed.current = true;
    try {
      sessionStorage.setItem(FLAG, "1");
    } catch {
      // Storage unavailable (private mode, policy) — the gate
      // still dismisses; it may simply return next full load.
    }
    setPhase("fading");
    window.setTimeout(() => setPhase("gone"), 250);
  };

  useIsoLayoutEffect(() => {
    const p = window.location.pathname;
    if (p.startsWith("/pay/") || p === "/checkout" || p.startsWith("/checkout/")) {
      dismissed.current = true;
      setPhase("gone");
      return;
    }

    let seen = false;
    try {
      seen = sessionStorage.getItem(FLAG) === "1";
    } catch {
      seen = false;
    }
    if (seen) {
      dismissed.current = true;
      setPhase("gone");
      return;
    }

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      dismissed.current = true;
      setPhase("gone");
      return;
    }

    // Static lockup: visible for 800ms, then a 250ms fade.
    timers.current.push(window.setTimeout(dismiss, 800));
    const stash = timers.current;
    return () => {
      stash.forEach((t) => window.clearTimeout(t));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (phase === "gone") return null;

  return (
    <div
      role="status"
      aria-label="Loading PrimeMarket Pay"
      className={`fixed inset-0 z-[200] overflow-hidden bg-[#052E22] transition-opacity duration-250 ${
        phase === "fading" ? "opacity-0 pointer-events-none" : "opacity-100"
      }`}
    >
      <div aria-hidden="true" className="pointer-events-none absolute inset-0">
        <div className="bg-dotgrid absolute inset-0 opacity-50 [mask-image:radial-gradient(ellipse_70%_60%_at_50%_45%,black,transparent)]" />
        <div className="absolute -top-32 right-[-15%] h-72 w-80 rounded-full blur-3xl" style={{ background: "radial-gradient(circle, rgba(217,45,32,0.30) 0%, transparent 65%)" }} />
        <div className="absolute bottom-[-25%] left-[-15%] h-72 w-80 rounded-full blur-3xl" style={{ background: "radial-gradient(circle, rgba(10,124,66,0.45) 0%, transparent 65%)" }} />
      </div>
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-5">
        <Mark size={60} />
        <span className="type-display text-[1.25rem] tracking-tight">
          <span className="text-white">Prime</span>
          <span className="text-[#6CE9A6]">Market</span>
          <span className="text-white"> Pay</span>
          <span aria-hidden="true" className="text-[#D92D20]">.</span>
        </span>
        <span className="eyebrow text-[#9DB3A8]">Payment infrastructure</span>
        <div className="mt-1 h-[3px] w-40 overflow-hidden rounded-full bg-white/15">
          <div className="h-full w-full origin-left animate-pulse rounded-full bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
        </div>
      </div>
    </div>
  );
}
