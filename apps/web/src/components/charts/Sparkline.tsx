"use client";

import { useId } from "react";
import { motion, useReducedMotion } from "motion/react";
import { smoothPath, type DayPoint } from "./series";

/**
 * A small, axis-free trend line for KPI cards and stat strips.
 * It answers one question — "which way is this going?" — and is
 * always paired with the real figure as text next to it.
 */
export function Sparkline({
  points,
  color = "#0A7C42",
  height = 44,
  ariaLabel,
}: {
  points: DayPoint[];
  color?: string;
  height?: number;
  ariaLabel: string;
}) {
  const reduced = useReducedMotion();
  const gid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const W = 240, H = 60, P = 4;
  const max = Math.max(1, ...points.map((p) => p.value));
  const min = Math.min(0, ...points.map((p) => p.value));
  const x = (i: number) => P + (points.length <= 1 ? (W - 2 * P) / 2 : (i / (points.length - 1)) * (W - 2 * P));
  const y = (v: number) => P + (H - 2 * P) * (1 - (v - min) / (max - min || 1));
  const pts = points.map((p, i) => ({ x: x(i), y: y(p.value) }));
  const line = smoothPath(pts);
  const area = pts.length ? `${line} L ${x(pts.length - 1)} ${H} L ${x(0)} ${H} Z` : "";

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      className="w-full block"
      style={{ height }}
      role="img"
      aria-label={ariaLabel}
    >
      <defs>
        <linearGradient id={`${gid}-s`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.25" />
          <stop offset="100%" stopColor={color} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      {pts.length > 1 && <path d={area} fill={`url(#${gid}-s)`} />}
      <motion.path
        d={line}
        fill="none"
        stroke={color}
        strokeWidth="2"
        strokeLinecap="round"
        initial={reduced ? false : { pathLength: 0 }}
        animate={{ pathLength: 1 }}
        transition={{ duration: 1, ease: "easeOut" }}
        vectorEffect="non-scaling-stroke"
      />
      {pts.length > 0 && (
        <circle cx={pts[pts.length - 1].x} cy={pts[pts.length - 1].y} r="3.5" fill={color} stroke="#0A2E1D" strokeWidth="1.5" />
      )}
    </svg>
  );
}
