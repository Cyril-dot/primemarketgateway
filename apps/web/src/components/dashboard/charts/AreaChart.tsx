"use client";

import { useEffect, useId, useRef, useState } from "react";
import { animate, motion, useReducedMotion } from "motion/react";

export interface AreaPoint { label: string; value: number }

/** Round a max up to a 1/2/5 × 10^n ceiling so grid labels stay human. */
function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / pow;
  const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return nice * pow;
}

/**
 * Catmull-Rom → cubic Bézier smoothing through the points.
 *
 * Control points are CLAMPED to the plot's vertical range: raw
 * Catmull-Rom overshoots wherever a spike sits next to flat zero
 * days, and on a volume chart that overshoot dips the curve below
 * the baseline — the series reads as NEGATIVE volume on exactly
 * the spiky data real merchants have. The curve may approach the
 * baseline; it may never cross it.
 */
function smoothPath(pts: { x: number; y: number }[], minY: number, maxY: number): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
  const clampY = (y: number) => Math.min(maxY, Math.max(minY, y));
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1x = p1.x + (p2.x - p0.x) / 6, c1y = clampY(p1.y + (p2.y - p0.y) / 6);
    const c2x = p2.x - (p3.x - p1.x) / 6, c2y = clampY(p2.y - (p3.y - p1.y) / 6);
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

/** Resample a series to a new length by linear interpolation over index. */
function resample(arr: number[], len: number): number[] {
  if (arr.length === len) return arr.slice();
  if (len <= 0) return [];
  if (arr.length <= 1) return Array.from({ length: len }, () => arr[0] ?? 0);
  return Array.from({ length: len }, (_, i) => {
    if (len <= 1) return arr[0] ?? 0;
    const pos = (i / (len - 1)) * (arr.length - 1);
    const lo = Math.floor(pos), hi = Math.min(arr.length - 1, lo + 1);
    return arr[lo] + (arr[hi] - arr[lo]) * (pos - lo);
  });
}

/**
 * The flagship volume chart — the showpiece of the overview.
 *
 * Rich indigo→mint gradient fill under a glowing smoothed line
 * (a blurred twin path under the crisp one), an end-point halo
 * that breathes at rest, and a marker on the best day. The line
 * draws itself in on mount (path-length); when the dataset
 * changes — range or currency switch — the shape MORPHS: the
 * displayed series is interpolated frame-by-frame from the old
 * values to the new ones instead of snapping. Reduced motion
 * renders the finished chart and swaps datasets instantly.
 *
 * Hover crosshair with a dark-glass tooltip (serif value). The
 * whole graphic is one role="img" with a text summary — the
 * hover tooltip is a pointer enhancement, never the only way to
 * read the data (the card around it prints totals, average and
 * best day as real text).
 */
export function AreaChart({
  points,
  formatValue,
  ariaLabel,
  height = 250,
}: {
  points: AreaPoint[];
  formatValue: (v: number) => string;
  ariaLabel: string;
  height?: number;
}) {
  const reduced = useReducedMotion();
  const gid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  // On touch there is no hover: a tap pins the tooltip until the next
  // tap, instead of it vanishing the instant the finger lifts.
  const touchPinned = useRef(false);

  // ── Dataset morphing ──────────────────────────────────────────────
  // `disp` is what is actually drawn. On mount it starts equal to the
  // data (the draw-in animation supplies the entrance); whenever the
  // values change it tweens from the previous series to the new one.
  const valuesKey = points.map((p) => p.value).join(",");
  const [disp, setDisp] = useState<number[]>(() => points.map((p) => p.value));
  const dispRef = useRef(disp);

  useEffect(() => {
    const target = points.map((p) => p.value);
    const from = dispRef.current;
    if (reduced || from.length === 0 || target.length === 0) {
      dispRef.current = target;
      setDisp(target);
      return;
    }
    const fromS = resample(from, target.length);
    const controls = animate(0, 1, {
      duration: 0.65,
      ease: [0.22, 1, 0.36, 1],
      onUpdate: (t) => {
        const cur = target.map((v, i) => fromS[i] + (v - fromS[i]) * t);
        dispRef.current = cur;
        setDisp(cur);
      },
      onComplete: () => {
        dispRef.current = target;
        setDisp(target);
      },
    });
    return () => controls.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [valuesKey, reduced]);

  // Side padding is deliberately generous: the viewBox is squished
  // ~2.25× horizontally on a phone, so insets that look wide here
  // are what keep the first/last axis labels and the y-axis values
  // off the panel edges down there.
  const W = 720, H = 260, PL = 16, PR = 16, PT = 14, PB = 30;
  const iw = W - PL - PR, ih = H - PT - PB;
  const n = points.length;
  // Ceiling covers both ends of a morph so the line never clips mid-flight.
  const maxV = niceCeil(Math.max(0, ...points.map((p) => p.value), ...disp));

  const xy = points.map((p, i) => ({
    x: PL + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw),
    y: PT + (1 - (disp[i] ?? p.value) / maxV) * ih,
  }));
  const line = smoothPath(xy, PT, PT + ih);
  const area = n > 0 ? `${line} L ${xy[n - 1].x.toFixed(1)} ${PT + ih} L ${xy[0].x.toFixed(1)} ${PT + ih} Z` : "";
  const baseY = PT + ih;

  const active = hover ?? (n > 0 ? n - 1 : null);
  const activePt = active !== null ? xy[active] : null;
  const activePct = activePt ? (activePt.x / W) * 100 : 0;

  // Best day marker — computed from the target data, drawn at the
  // (possibly mid-morph) position of that day.
  const bestIdx = n >= 3 ? points.reduce((bi, p, i) => (p.value > points[bi].value ? i : bi), 0) : -1;
  const bestPt = bestIdx >= 0 && points[bestIdx].value > 0 ? xy[bestIdx] : null;
  // The label is ~170 units wide at this font size; the clamp must
  // keep ALL of it inside the plot, not just its anchor point.
  const bestLabelX = bestPt ? Math.min(W - PR - 88, Math.max(PL + 88, bestPt.x)) : 0;
  const bestLabelY = bestPt ? (bestPt.y - 13 < PT + 10 ? bestPt.y + 20 : bestPt.y - 13) : 0;

  function onMove(e: React.PointerEvent) {
    if (n <= 1 || !wrapRef.current) return;
    const r = wrapRef.current.getBoundingClientRect();
    const ratio = (e.clientX - r.left) / r.width;
    const svgX = ratio * W;
    const idx = Math.round(((svgX - PL) / iw) * (n - 1));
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

  // X labels: first, middle, last — enough to orient without clutter.
  const labelIdx = n > 0 ? [...new Set([0, Math.floor((n - 1) / 2), n - 1])] : [];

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
          <linearGradient id={`area-${gid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#111827" stopOpacity="0.45" />
            <stop offset="45%" stopColor="#4B5563" stopOpacity="0.20" />
            <stop offset="78%" stopColor="#9CA3AF" stopOpacity="0.08" />
            <stop offset="100%" stopColor="#9CA3AF" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={`stroke-${gid}`} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#111827" />
            <stop offset="55%" stopColor="#4B5563" />
            <stop offset="100%" stopColor="#9CA3AF" />
          </linearGradient>
        </defs>

        {/* Gridlines + y labels: dashed whispers on the dark, solid baseline */}
        {[1, 0.5, 0].map((f) => (
          <g key={f}>
            <line
              x1={PL} x2={W - PR}
              y1={PT + ih * (1 - f)} y2={PT + ih * (1 - f)}
              stroke={f === 0 ? "rgba(255,255,255,0.14)" : "rgba(255,255,255,0.07)"}
              strokeWidth="1"
              strokeDasharray={f === 0 ? undefined : "2 6"}
            />
            <text x={W - PR} y={PT + ih * (1 - f) - 5} textAnchor="end" fontSize="13.5" fill="#6B7280" fontFamily="var(--font-mono)">
              {f === 0 ? "" : formatValue(maxV * f)}
            </text>
          </g>
        ))}

        {/* X labels */}
        {labelIdx.map((i) => (
          <text
            key={i}
            x={xy[i].x}
            y={H - 6}
            textAnchor={i === 0 ? "start" : i === n - 1 ? "end" : "middle"}
            fontSize="13.5"
            fill="#6B7280"
            fontFamily="var(--font-mono)"
          >
            {points[i].label}
          </text>
        ))}

        {n > 0 && (
          <>
            <motion.path
              d={area}
              fill={`url(#area-${gid})`}
              stroke="none"
              initial={reduced ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.8, delay: reduced ? 0 : 0.25 }}
            />
            {/* Glow twin: same path, fat and blurred, under the crisp line */}
            <path
              d={line}
              fill="none"
              stroke={`url(#stroke-${gid})`}
              strokeWidth="6.5"
              strokeLinecap="round"
              opacity="0.32"
              style={{ filter: "blur(5px)" }}
            />
            <motion.path
              d={line}
              fill="none"
              stroke={`url(#stroke-${gid})`}
              strokeWidth="2.4"
              strokeLinecap="round"
              initial={reduced ? false : { pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={{ duration: 1.1, ease: "easeInOut" }}
            />
          </>
        )}

        {/* Best day marker */}
        {bestPt && hover === null && (
          <g>
            <circle cx={bestPt.x} cy={bestPt.y} r="3.2" fill="#E8A13A" stroke="#111827" strokeWidth="1.6" />
            <text
              x={bestLabelX}
              y={bestLabelY}
              textAnchor="middle"
              fontSize="12"
              fontWeight="700"
              fill="#111827"
              stroke="#FFFFFF"
              strokeWidth="4"
              paintOrder="stroke"
              fontFamily="var(--font-mono)"
            >
              {`Best · ${formatValue(points[bestIdx].value)}`}
            </text>
          </g>
        )}

        {/* Crosshair */}
        {activePt && hover !== null && (
          <g>
            <line x1={activePt.x} x2={activePt.x} y1={PT} y2={baseY} stroke="#111827" strokeWidth="1" strokeDasharray="3 4" opacity="0.55" />
            <circle cx={activePt.x} cy={activePt.y} r="4.5" fill="#111827" stroke="#FFFFFF" strokeWidth="2" />
          </g>
        )}
        {/* Resting end point with a breathing halo */}
        {activePt && hover === null && (
          <g>
            {reduced ? (
              <circle cx={activePt.x} cy={activePt.y} r="9" fill="#111827" opacity="0.16" />
            ) : (
              <motion.circle
                cx={activePt.x}
                cy={activePt.y}
                r="9"
                fill="#111827"
                initial={{ opacity: 0.32 }}
                animate={{ opacity: [0.32, 0.08, 0.32] }}
                transition={{ duration: 2.6, repeat: Infinity, ease: "easeInOut" }}
              />
            )}
            <circle cx={activePt.x} cy={activePt.y} r="3.5" fill="#111827" stroke="#FFFFFF" strokeWidth="1.6" />
          </g>
        )}
      </svg>

      {/* Tooltip — dark glass card, serif value */}
      {hover !== null && active !== null && (
        <div
          className="absolute top-1 pointer-events-none z-10 -translate-x-1/2"
          style={{ left: `${Math.min(90, Math.max(10, activePct))}%` }}
        >
          <div className="bg-white/90 backdrop-blur-md border border-gray-200 rounded-xl px-3 py-2 shadow-2xl whitespace-nowrap text-center">
            <span className="font-extrabold text-[0.98rem] text-gray-900 block leading-tight">{formatValue(points[active].value)}</span>
            <span className="type-mono text-[0.6rem] text-gray-500 block leading-tight mt-0.5">{points[active].label}</span>
          </div>
        </div>
      )}
    </div>
  );
}
