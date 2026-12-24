"use client";

import { motion, useReducedMotion } from "motion/react";
import type { DayPoint } from "./series";

/**
 * Vertical bars for rolled-up periods (weeks, months) — the shape
 * where a line would imply a continuity that is not there. Bars
 * grow from the baseline on mount; reduced motion renders them at
 * full height. Every bar carries its value as real text above it,
 * so the chart reads fully without a pointer.
 */
export function BarChart({
  bars,
  color = "#0A7C42",
  formatValue,
  ariaLabel,
  height = 190,
}: {
  bars: DayPoint[];
  color?: string;
  formatValue: (v: number) => string;
  ariaLabel: string;
  height?: number;
}) {
  const reduced = useReducedMotion();
  const max = Math.max(1, ...bars.map((b) => b.value));

  return (
    <div role="img" aria-label={ariaLabel}>
      <div className="flex gap-1.5 sm:gap-2.5" style={{ height }}>
        {bars.map((b, i) => (
          <div key={b.key} className="flex-1 min-w-0 flex flex-col items-center h-full">
            <span className="type-mono text-[0.62rem] sm:text-[0.68rem] text-[#9DB8A6] whitespace-nowrap h-4">
              {b.value > 0 ? formatValue(b.value) : "—"}
            </span>
            <div className="flex-1 w-full flex items-end justify-center">
              <motion.div
                className="w-full max-w-[52px] rounded-t-lg origin-bottom"
                style={{ background: `linear-gradient(180deg, ${color}, ${color}CC)`, height: `${Math.max(b.value > 0 ? 4 : 1.5, (b.value / max) * 100)}%` }}
                initial={reduced ? false : { scaleY: 0 }}
                animate={{ scaleY: 1 }}
                transition={{ duration: 0.7, delay: i * 0.05, ease: "easeOut" }}
              />
            </div>
            <span className="type-mono text-[0.6rem] sm:text-[0.66rem] text-[#5F7A6B] whitespace-nowrap overflow-hidden text-ellipsis max-w-full h-4 mt-1">
              {b.label}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
