"use client";

import { useId, useRef, useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import { niceCeil, smoothPath, type DayPoint } from "./series";

export interface AreaSeries {
  name: string;
  color: string;
  points: DayPoint[];
  dashed?: boolean;
}

/**
 * Animated area/line chart for daily money series.
 *
 * One or more series sharing the same day axis. The first series
 * gets the gradient fill; later series draw as lines so two money
 * lines can be compared without the fills muddying each other.
 * The line draws itself in on mount (path-length only — layout
 * never moves), the fill fades up under it, and a pointer crosshair
 * pins a tooltip. On touch the tooltip stays where the finger
 * lifted, because a value you cannot read is not a value.
 *
 * Reduced motion renders the finished chart, no draw-in. The whole
 * graphic is role="img" with a text summary; the tooltip is an
 * enhancement, never the only way to read the data.
 */
export function AreaChart({
  series,
  formatValue,
  ariaLabel,
  height = 240,
}: {
  series: AreaSeries[];
  formatValue: (v: number) => string;
  ariaLabel: string;
  height?: number;
}) {
  const reduced = useReducedMotion();
  const gid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);

  const W = 720, H = 260, PL = 6, PR = 6, PT = 16, PB = 26;
  const iw = W - PL - PR, ih = H - PT - PB;

  const count = Math.max(1, ...series.map((s) => s.points.length));
  const max = niceCeil(Math.max(0, ...series.flatMap((s) => s.points.map((p) => p.value))));
  const x = (i: number) => PL + (count === 1 ? iw / 2 : (i / (count - 1)) * iw);
  const y = (v: number) => PT + ih - (v / max) * ih;

  const labels = series[0]?.points ?? [];

  function onMove(e: React.PointerEvent) {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const i = Math.round(((px - PL) / iw) * (count - 1));
    setHover(Math.max(0, Math.min(count - 1, i)));
  }

  return (
    <div ref={wrapRef} className="relative select-none" style={{ height }}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="w-full h-full block"
        role="img"
        aria-label={ariaLabel}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        <defs>
          {series.map((s, si) => (
            <linearGradient key={si} id={`${gid}-g${si}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={s.color} stopOpacity="0.28" />
              <stop offset="100%" stopColor={s.color} stopOpacity="0.02" />
            </linearGradient>
          ))}
        </defs>

        {/* gridlines + y labels */}
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={PL} x2={W - PR} y1={y(max * f)} y2={y(max * f)} stroke={f === 0 ? "rgba(255,255,255,0.14)" : "rgba(255,255,255,0.07)"} strokeWidth="1" strokeDasharray={f === 0 ? undefined : "2 6"} />
            <text x={PL + 2} y={y(max * f) - 4} fontSize="11" fill="#5F7A6B" fontFamily="var(--font-mono)">
              {f === 0 ? "0" : formatValue(max * f)}
            </text>
          </g>
        ))}

        {series.map((s, si) => {
          const pts = s.points.map((p, i) => ({ x: x(i), y: y(p.value) }));
          const line = smoothPath(pts);
          const area = pts.length
            ? `${line} L ${x(pts.length - 1)} ${PT + ih} L ${x(0)} ${PT + ih} Z`
            : "";
          return (
            <g key={si}>
              {si === 0 && pts.length > 1 && (
                <motion.path
                  d={area}
                  fill={`url(#${gid}-g0)`}
                  initial={reduced ? false : { opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ duration: 0.9, delay: 0.25 }}
                />
              )}
              <motion.path
                d={line}
                fill="none"
                stroke={s.color}
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeDasharray={s.dashed ? "6 5" : undefined}
                initial={reduced ? false : { pathLength: 0 }}
                animate={{ pathLength: 1 }}
                transition={{ duration: 1.1, ease: "easeOut" }}
                vectorEffect="non-scaling-stroke"
              />
              {pts.length === 1 && <circle cx={pts[0].x} cy={pts[0].y} r="4" fill={s.color} />}
            </g>
          );
        })}

        {/* crosshair */}
        {hover !== null && labels[hover] && (
          <g>
            <line x1={x(hover)} x2={x(hover)} y1={PT} y2={PT + ih} stroke="#5F7A6B" strokeWidth="1" strokeDasharray="3 3" />
            {series.map((s, si) => (
              <circle key={si} cx={x(hover)} cy={y(s.points[hover]?.value ?? 0)} r="4.5" fill={s.color} stroke="#0A2E1D" strokeWidth="2" />
            ))}
          </g>
        )}

        {/* x labels: first, middle, last — the tooltip carries the rest */}
        {labels.length > 0 && [0, Math.floor((labels.length - 1) / 2), labels.length - 1].map((i) => (
          <text
            key={i}
            x={x(i)}
            y={H - 6}
            fontSize="11"
            fill="#5F7A6B"
            fontFamily="var(--font-mono)"
            textAnchor={i === 0 ? "start" : i === labels.length - 1 ? "end" : "middle"}
          >
            {labels[i].label}
          </text>
        ))}
      </svg>

      {hover !== null && labels[hover] && (
        <div
          className="absolute pointer-events-none bg-[#0A2E1D]/95 backdrop-blur-md border border-white/10 text-white rounded-xl px-3 py-2 shadow-2xl z-10"
          style={{
            left: `${(x(hover) / W) * 100}%`,
            top: 0,
            transform: hover > count / 2 ? "translateX(-110%)" : "translateX(10%)",
          }}
        >
          <p className="type-mono text-[0.66rem] text-[#9DB8A6] mb-1">{labels[hover].label}</p>
          {series.map((s, si) => (
            <p key={si} className="type-mono text-[0.78rem] whitespace-nowrap flex items-center gap-2">
              <span className="w-2 h-2 rounded-full shrink-0" style={{ background: s.color }} />
              {s.name}: {formatValue(s.points[hover]?.value ?? 0)}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
