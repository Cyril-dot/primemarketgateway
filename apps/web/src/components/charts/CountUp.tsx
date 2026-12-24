"use client";

import { useEffect, useRef } from "react";
import { animate, useReducedMotion } from "motion/react";
import { formatMoney } from "@/lib/api";

/**
 * Numbers that count up to their value on mount.
 *
 * Money in this system is integer minor units and floats are how
 * rounding bugs are born, so the animation interpolates the minor
 * amount and rounds at every frame — the displayed figure is
 * always a real, formattable amount, never a float artefact.
 * Under reduced motion the final value is written immediately.
 */
export function CountUpMoney({
  minor,
  currency = "GHS",
  className = "",
  duration = 0.9,
}: {
  minor: bigint;
  currency?: string;
  className?: string;
  duration?: number;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const reduced = useReducedMotion();
  const target = minor.toString();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const end = BigInt(target);
    if (reduced) {
      el.textContent = formatMoney(end, currency);
      return;
    }
    const controls = animate(0, 1, {
      duration,
      ease: [0.16, 1, 0.3, 1],
      onUpdate: (t) => {
        const cur = (end * BigInt(Math.round(t * 1000))) / 1000n;
        el.textContent = formatMoney(cur, currency);
      },
      onComplete: () => { el.textContent = formatMoney(end, currency); },
    });
    return () => controls.stop();
  }, [target, currency, reduced, duration]);

  return (
    <span ref={ref} className={`type-mono ${className}`}>
      {formatMoney(minor, currency)}
    </span>
  );
}

/** Plain integer count-up (charge counts, merchant counts). */
export function CountUpNumber({
  value,
  className = "",
  duration = 0.9,
}: {
  value: number;
  className?: string;
  duration?: number;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const reduced = useReducedMotion();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (reduced) {
      el.textContent = value.toLocaleString("en-GH");
      return;
    }
    const controls = animate(0, value, {
      duration,
      ease: [0.16, 1, 0.3, 1],
      onUpdate: (v) => { el.textContent = Math.round(v).toLocaleString("en-GH"); },
      onComplete: () => { el.textContent = value.toLocaleString("en-GH"); },
    });
    return () => controls.stop();
  }, [value, reduced, duration]);

  return (
    <span ref={ref} className={`type-mono ${className}`}>
      {value.toLocaleString("en-GH")}
    </span>
  );
}
