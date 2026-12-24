"use client";

import { motion, useReducedMotion } from "motion/react";
import { AnimatedCount, AnimatedText } from "@/components/dashboard/charts/AnimatedValue";

export interface DonutSegment { label: string; value: number; color: string; detail?: string }

/**
 * Method-mix donut. Each segment is a full circle using the
 * pathLength=1 dash trick: the dash grows from the segment's start
 * offset to its final fraction, so the ring assembles clockwise on
 * mount. Reduced motion renders the finished ring. The legend is
 * real HTML next to the graphic — labels, shares and values are
 * readable without ever touching the chart.
 */
export function Donut({
  segments,
  centerValue,
  centerCount,
  formatCenter,
  centerLabel,
  formatValue,
  ariaLabel,
}: {
  segments: DonutSegment[];
  centerValue: string;
  /** When given, the centre figure counts up to this number instead of rendering `centerValue` statically. */
  centerCount?: number;
  /** Formatter for the count-up (e.g. compact money). Without it the count renders as a plain grouped integer. */
  formatCenter?: (v: number) => string;
  centerLabel: string;
  formatValue: (v: number) => string;
  ariaLabel: string;
}) {
  const reduced = useReducedMotion();
  const total = segments.reduce((s, x) => s + x.value, 0);
  const R = 52, C = 64, SW = 15;

  let acc = 0;
  const arcs = segments.map((s) => {
    const frac = total > 0 ? s.value / total : 0;
    const start = acc;
    acc += frac;
    return { ...s, frac, start };
  });

  return (
    <div className="flex flex-col items-center gap-5">
      <div className="relative shrink-0" role="img" aria-label={ariaLabel}>
        <svg width="148" height="148" viewBox={`0 0 ${C * 2} ${C * 2}`} aria-hidden="true" className="block">
          <circle cx={C} cy={C} r={R} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth={SW} />
          {arcs.map((a, i) => (
            <motion.circle
              key={a.label}
              cx={C}
              cy={C}
              r={R}
              fill="none"
              stroke={a.color}
              strokeWidth={SW}
              pathLength={1}
              strokeDashoffset={-a.start}
              transform={`rotate(-90 ${C} ${C})`}
              initial={reduced ? false : { strokeDasharray: "0 1" }}
              animate={{ strokeDasharray: `${Math.max(0, a.frac - 0.006)} 1` }}
              transition={{ type: "spring", stiffness: 150, damping: 23, delay: reduced ? 0 : 0.15 + i * 0.1 }}
            />
          ))}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-6">
          {centerCount !== undefined && formatCenter ? (
            <AnimatedText value={centerCount} format={formatCenter} className="font-extrabold text-[1.05rem] leading-none text-gray-900" />
          ) : centerCount !== undefined ? (
            <AnimatedCount value={centerCount} className="font-extrabold text-[1.05rem] leading-none text-gray-900" />
          ) : (
            <span className="font-extrabold text-[1.05rem] leading-none text-gray-900">{centerValue}</span>
          )}
          <span className="type-mono text-[0.58rem] tracking-[0.1em] uppercase text-gray-500 mt-1">{centerLabel}</span>
        </div>
      </div>

      <ul className="grid gap-2 flex-1 min-w-0">
        {arcs.map((a) => (
          <li key={a.label} className="flex items-center gap-2.5 text-[0.83rem]">
            <span className="w-2.5 h-2.5 rounded-[3px] shrink-0" style={{ backgroundColor: a.color }} aria-hidden="true" />
            <span className="text-gray-600 truncate min-w-0">{a.label}</span>
            <span className="type-mono text-[0.74rem] text-gray-500 ml-auto shrink-0">
              {total > 0 ? `${Math.round(a.frac * 100)}%` : "—"}
            </span>
            <span className="type-mono text-[0.78rem] text-gray-900 shrink-0 w-[7.5rem] text-right truncate">
              {formatValue(a.value)}
            </span>
            {a.detail && <span className="sr-only">{a.detail}</span>}
          </li>
        ))}
        {arcs.length === 0 && (
          <li className="text-[0.83rem] text-gray-600">No succeeded payments in this window yet.</li>
        )}
      </ul>
    </div>
  );
}
