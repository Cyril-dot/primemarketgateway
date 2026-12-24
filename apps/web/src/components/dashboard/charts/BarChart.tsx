"use client";

import { useRef, useState } from "react";
import { motion, useReducedMotion } from "motion/react";

export interface BarPoint { label: string; value: number }

function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / pow;
  const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return nice * pow;
}

/**
 * Vertical bars that grow from the baseline (geometry animation on
 * rect height/y — no layout thrash, compositor-friendly in an SVG).
 * Hover highlights one bar and shows its exact value; every bar also
 * carries the value in the accessible summary on the wrapper.
 */
export function BarChart({
  bars,
  formatValue,
  ariaLabel,
  height = 190,
  color = "#111827",
  colorTo = "#9CA3AF",
}: {
  bars: BarPoint[];
  formatValue: (v: number) => string;
  ariaLabel: string;
  height?: number;
  color?: string;
  colorTo?: string;
}) {
  const reduced = useReducedMotion();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  // Touch has no hover — a tap pins the value until the next tap.
  const touchPinned = useRef(false);

  const W = 720, H = 220, PT = 16, PB = 24;
  const ih = H - PT - PB;
  const baseY = PT + ih;
  const maxV = niceCeil(Math.max(0, ...bars.map((b) => b.value)));
  const n = bars.length;
  const slot = n > 0 ? W / n : W;
  const barW = Math.min(46, slot * 0.58);

  function onMove(e: React.PointerEvent) {
    if (!wrapRef.current || n === 0) return;
    const r = wrapRef.current.getBoundingClientRect();
    const idx = Math.floor(((e.clientX - r.left) / r.width) * n);
    setHover(Math.max(0, Math.min(n - 1, idx)));
  }

  function onDown(e: React.PointerEvent) {
    if (e.pointerType !== "mouse") {
      touchPinned.current = true;
      onMove(e);
    }
  }

  function onLeave() {
    if (!touchPinned.current) setHover(null);
  }

  const activePct = hover !== null ? ((hover + 0.5) / n) * 100 : 0;

  return (
    <div
      ref={wrapRef}
      className="relative w-full select-none"
      style={{ height, touchAction: "pan-y" }}
      role="img"
      aria-label={ariaLabel}
      onPointerMove={onMove}
      onPointerDown={onDown}
      onPointerLeave={onLeave}
    >
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-full block" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="bar-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} />
            <stop offset="100%" stopColor={colorTo} />
          </linearGradient>
        </defs>
        {[1, 0.5, 0].map((f) => (
          <line key={f} x1={0} x2={W} y1={PT + ih * (1 - f)} y2={PT + ih * (1 - f)} stroke={f === 0 ? "rgba(255,255,255,0.14)" : "rgba(255,255,255,0.07)"} strokeWidth="1" strokeDasharray={f === 0 ? undefined : "2 6"} />
        ))}
        {bars.map((b, i) => {
          const h = maxV > 0 ? (b.value / maxV) * ih : 0;
          const x = i * slot + (slot - barW) / 2;
          const isHover = hover === i;
          return (
            <g key={i}>
              <motion.rect
                x={x}
                width={barW}
                rx={Math.min(5, barW / 2)}
                fill="url(#bar-grad)"
                opacity={hover === null || isHover ? 1 : 0.45}
                initial={reduced ? false : { height: 0, y: baseY }}
                animate={{ height: Math.max(h, b.value > 0 ? 3 : 0), y: baseY - Math.max(h, b.value > 0 ? 3 : 0) }}
                transition={{ type: "spring", stiffness: 170, damping: 24, delay: reduced ? 0 : i * 0.04 }}
              />
              {/* Past ~8 bars the labels collide at phone widths —
                  thin them to every other bar (the tooltip still
                  names any bar on tap). */}
              {(n <= 8 || i % 2 === 0 || i === n - 1) && (
                <text
                  x={x + barW / 2}
                  y={H - 7}
                  textAnchor="middle"
                  fontSize="12.5"
                  fill={isHover ? "#F3F4F6" : "#6B7280"}
                  fontFamily="var(--font-mono)"
                >
                  {b.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {hover !== null && bars[hover] && (
        <div
          className="absolute top-0 pointer-events-none z-10 -translate-x-1/2"
          style={{ left: `${Math.min(90, Math.max(10, activePct))}%` }}
        >
          <div className="bg-white/90 backdrop-blur-md border border-gray-200 rounded-xl px-3 py-2 shadow-2xl whitespace-nowrap text-center">
            <span className="font-extrabold text-[0.92rem] text-gray-900 block leading-tight">{formatValue(bars[hover].value)}</span>
            <span className="type-mono text-[0.6rem] text-gray-500 block leading-tight mt-0.5">{bars[hover].label}</span>
          </div>
        </div>
      )}
    </div>
  );
}
