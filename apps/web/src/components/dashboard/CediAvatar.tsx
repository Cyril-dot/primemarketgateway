"use client";

import { useCallback, useEffect, useId, useState } from "react";

/**
 * Merchant avatar — a generative PrimeMarket "P" disc, drawn
 * entirely in SVG from a numeric seed. No image files, no two
 * merchants alike by accident:
 *
 *   seed 0..99 ─┬─ palette = seed % 10   (10 red/green/mint colourways)
 *               └─ combo   = floor(seed / 10) (10 market-dot placements)
 *
 * (File/export names predate the PrimeMarket rebrand and are kept
 * because the Shell imports them; only the visuals changed.)
 *
 * 10 × 10 = 100 visually distinct discs. A merchant's disc
 * is derived from their merchant id (cediSeedFor) — random
 * across merchants, stable for the same merchant — unless
 * they shuffle, which stores an override in localStorage
 * (primemarketpay-avatar-seed) that every surface honours.
 */

export const PRIMEMARKETPAY_VARIANTS = 100;
export const AVATAR_SEED_KEY = "primemarketpay-avatar-seed";
const AVATAR_SEED_EVENT = "primemarketpay-avatar-seed-changed";

interface Palette {
  bg: [string, string];
  glyph: string;
  ring: string;
}

const PALETTES: Palette[] = [
  { bg: ["#0A7C42", "#052E22"], glyph: "#FFFFFF", ring: "#D92D20" },
  { bg: ["#052E22", "#052E22"], glyph: "#FFFFFF", ring: "#0A7C42" },
  { bg: ["#D92D20", "#B42318"], glyph: "#FFFFFF", ring: "#052E22" },
  { bg: ["#128A4E", "#0A7C42"], glyph: "#FFFFFF", ring: "#FFFFFF" },
  { bg: ["#EAF4EE", "#CDE7D8"], glyph: "#052E22", ring: "#D92D20" },
  { bg: ["#052E22", "#0A7C42"], glyph: "#EAF4EE", ring: "#D92D20" },
  { bg: ["#B42318", "#7A1A12"], glyph: "#FFFFFF", ring: "#FFFFFF" },
  { bg: ["#0A7C42", "#128A4E"], glyph: "#052E22", ring: "#FFFFFF" },
  { bg: ["#FFFFFF", "#EAF4EE"], glyph: "#D92D20", ring: "#0A7C42" },
  { bg: ["#052E22", "#031F17"], glyph: "#0A7C42", ring: "#D92D20" },
];

/** Stable hash of a merchant id → a disc seed in 0..99 (FNV-1a). */
export function cediSeedFor(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return Math.abs(h) % PRIMEMARKETPAY_VARIANTS;
}

function readAvatarOverride(): number | null {
  try {
    const raw = localStorage.getItem(AVATAR_SEED_KEY);
    if (raw === null) return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    return ((Math.trunc(n) % PRIMEMARKETPAY_VARIANTS) + PRIMEMARKETPAY_VARIANTS) % PRIMEMARKETPAY_VARIANTS;
  } catch {
    return null;
  }
}

/**
 * The merchant's effective disc: the shuffled override when
 * one is stored, otherwise the id-derived disc. `shuffle`
 * re-rolls and persists; `reset` clears back to the
 * id-derived disc. A window event keeps the Shell and the
 * account page in step.
 */
export function useCediAvatar(merchantId: string | null | undefined) {
  const base = merchantId ? cediSeedFor(merchantId) : 0;
  const [override, setOverride] = useState<number | null>(null);

  useEffect(() => {
    const sync = () => setOverride(readAvatarOverride());
    sync();
    window.addEventListener(AVATAR_SEED_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(AVATAR_SEED_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const shuffle = useCallback(() => {
    const n = Math.floor(Math.random() * PRIMEMARKETPAY_VARIANTS);
    try {
      localStorage.setItem(AVATAR_SEED_KEY, String(n));
    } catch {
      /* storage unavailable — the state below still applies for the session */
    }
    setOverride(n);
    window.dispatchEvent(new Event(AVATAR_SEED_EVENT));
  }, []);

  const reset = useCallback(() => {
    try {
      localStorage.removeItem(AVATAR_SEED_KEY);
    } catch {
      /* ignore */
    }
    setOverride(null);
    window.dispatchEvent(new Event(AVATAR_SEED_EVENT));
  }, []);

  return { seed: override ?? base, isOverride: override !== null, shuffle, reset };
}

/* Ring placements: the small link-ring sits at one corner of
   the disc, alternating with the seed so discs differ. */
const RING_SPOTS: Array<[number, number]> = [
  [76, 24],
  [76, 76],
  [24, 76],
  [24, 24],
];

export function CediAvatar({
  seed,
  size = 40,
  className = "",
}: {
  seed: number;
  size?: number;
  className?: string;
}) {
  const s = ((Math.trunc(seed) % PRIMEMARKETPAY_VARIANTS) + PRIMEMARKETPAY_VARIANTS) % PRIMEMARKETPAY_VARIANTS;
  const palette = PALETTES[s % PALETTES.length];
  const combo = Math.floor(s / PALETTES.length); // 0..9
  const [rx, ry] = RING_SPOTS[combo % RING_SPOTS.length];
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const bgId = `ca-bg-${uid}`;
  const clipId = `ca-clip-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      className={className}
      role="img"
      aria-label="Merchant avatar"
      style={{ display: "block" }}
    >
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor={palette.bg[0]} />
          <stop offset="100%" stopColor={palette.bg[1]} />
        </linearGradient>
        <clipPath id={clipId}>
          <circle cx="50" cy="50" r="50" />
        </clipPath>
      </defs>

      <circle cx="50" cy="50" r="50" fill={`url(#${bgId})`} />

      <g clipPath={`url(#${clipId})`}>
        {/* the PrimeMarket P: stem, bowl, red market bar */}
        <g transform="translate(50 50) scale(1.18) translate(-24 -24)">
          <rect x="13" y="8" width="7" height="32" rx="2" fill={palette.glyph} />
          <path
            d="M20 8h9.5a8.5 8.5 0 0 1 0 17H20Z"
            fill="none" stroke={palette.glyph} strokeWidth="6.5" strokeLinejoin="round"
          />
          <rect x="9" y="34.5" width="30" height="4" rx="2" fill={palette.ring} />
        </g>

        {/* market dot at a corner, placement varies with the seed */}
        <circle cx={rx} cy={ry} r="6.5" fill={palette.ring} />
        <circle cx={rx} cy={ry} r="6.5" fill="none" stroke="#FFFFFF" strokeOpacity="0.35" strokeWidth="1.5" />

        {/* depth: a soft sheen from top-left */}
        <ellipse cx="33" cy="20" rx="27" ry="14" fill="#FFFFFF" opacity="0.07" transform="rotate(-18 33 20)" />
      </g>

      {/* rim so the disc reads on any surface */}
      <circle cx="50" cy="50" r="49" fill="none" stroke="#FFFFFF" strokeOpacity="0.14" strokeWidth="2" />
    </svg>
  );
}
