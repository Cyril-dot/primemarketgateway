"use client";

import { motion, useReducedMotion } from "motion/react";
import { useId } from "react";

/**
 * Miniature trend line for KPI cards. Draws itself in with a
 * path-length animation; under reduced motion (or with fewer than
 * two points) it renders the final shape statically.
 */
export function Sparkline({
  values,
  color = "#111827",
  gradient,
  fill = true,
  height = 30,
  ariaLabel,
}: {
  values: number[];
  color?: string;
  /** Optional [from, to] pair: the line is stroked with a horizontal
      gradient instead of the flat `color` (the fill keeps `color`). */
  gradient?: [string, string];
  fill?: boolean;
  height?: number;
  ariaLabel: string;
}) {
  const reduced = useReducedMotion();
  const gid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const W = 120, H = 36, PAD = 3;

  if (values.length < 2) {
    return <div style={{ height }} role="img" aria-label={ariaLabel} />;
  }

  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const stepX = (W - PAD * 2) / (values.length - 1);
  const pts = values.map((v, i) => ({
    x: PAD + i * stepX,
    y: PAD + (1 - (v - min) / span) * (H - PAD * 2),
  }));
  const line = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const area = `${line} L ${pts[pts.length - 1].x.toFixed(1)} ${H} L ${pts[0].x.toFixed(1)} ${H} Z`;

  return (
    <div role="img" aria-label={ariaLabel} style={{ height }} className="w-full">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full h-full block" aria-hidden="true">
        <defs>
          <linearGradient id={`spark-${gid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.28" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
          {gradient && (
            <linearGradient id={`sparkline-${gid}`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor={gradient[0]} />
              <stop offset="100%" stopColor={gradient[1]} />
            </linearGradient>
          )}
        </defs>
        {fill && <path d={area} fill={`url(#spark-${gid})`} stroke="none" />}
        <motion.path
          d={line}
          fill="none"
          stroke={gradient ? `url(#sparkline-${gid})` : color}
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
          initial={reduced ? false : { pathLength: 0 }}
          animate={{ pathLength: 1 }}
          transition={{ type: "spring", stiffness: 70, damping: 19 }}
        />
        <circle cx={pts[pts.length - 1].x} cy={pts[pts.length - 1].y} r="2.6" fill={gradient ? gradient[1] : color} stroke="#FFFFFF" strokeWidth="1.2" />
      </svg>
    </div>
  );
}
