"use client";

import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";
import { formatMoney } from "@/lib/api";

/**
 * Number tween shared by the KPI cards. Counts up from zero on
 * first mount; when a live refresh changes the value it tweens
 * from the previous figure to the new one, so a balance that moves
 * while the merchant watches visibly *travels* instead of jumping.
 * Reduced motion always renders the exact value immediately.
 */
function useTween(target: number, duration = 700): number {
  const reduced = useReducedMotion();
  const [val, setVal] = useState(reduced ? target : 0);
  const fromRef = useRef(reduced ? target : 0);
  const mountedRef = useRef(false);

  useEffect(() => {
    if (reduced) {
      setVal(target);
      fromRef.current = target;
      mountedRef.current = true;
      return;
    }
    const from = mountedRef.current ? fromRef.current : 0;
    mountedRef.current = true;
    let raf: number;
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min((now - start) / duration, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      setVal(from + (target - from) * eased);
      if (t < 1) raf = requestAnimationFrame(tick);
      else fromRef.current = target;
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      fromRef.current = target;
    };
  }, [target, reduced, duration]);

  return val;
}

export function AnimatedCount({ value, className }: { value: number; className?: string }) {
  const v = useTween(value, 600);
  return <span className={className}>{Math.round(v).toLocaleString("en-GH")}</span>;
}

/**
 * Tweened number with a caller-supplied formatter — for figures
 * whose display format isn't a plain count or a full money string
 * (the donut centre's compact GH₵ 12.4k, percentages, and friends).
 */
export function AnimatedText({
  value,
  format,
  className,
}: {
  value: number;
  format: (v: number) => string;
  className?: string;
}) {
  const v = useTween(value, 800);
  return <span className={className}>{format(v)}</span>;
}

/**
 * Money that animates. The tween runs on the minor-unit number and
 * every frame is formatted with the same formatMoney the rest of
 * the dashboard uses — the digits the merchant sees mid-animation
 * are always a real, correctly formatted amount.
 */
export function AnimatedMoney({
  minor,
  currency = "GHS",
  className,
  style,
}: {
  minor: string;
  currency?: string;
  className?: string;
  /** Inline style passthrough — the overview hero uses it to set the display (Archivo) face on the big balance figure. */
  style?: React.CSSProperties;
}) {
  const target = Number(minor);
  const v = useTween(Number.isFinite(target) ? target : 0, 800);
  return (
    <span className={`type-mono ${className ?? ""}`} style={style}>
      {formatMoney(String(Math.round(v)), currency)}
    </span>
  );
}
