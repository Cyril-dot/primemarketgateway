"use client";

import { motion, useReducedMotion } from "motion/react";
import { Mark } from "@/components/ui/Mark";

/**
 * The PrimeMarket Pay loading scene. (File/export name is legacy —
 * other scopes import it; the visual is the brand.) The geometric
 * P draws itself in deep green, the PrimeMarket red market bar
 * sweeps in under the stem, the wordmark settles, and a red-to-
 * green progress line runs underneath. Transform/opacity/path
 * only, ~1.6s loop. Under prefers-reduced-motion: static mark,
 * wordmark, gently pulsing line.
 */

const CYCLE = 1.6;
const REPEAT = { repeat: Infinity, repeatDelay: 0.25 } as const;

function WordmarkLine() {
  return (
    <span className="type-display mt-3 text-[1.15rem] tracking-tight">
      <span className="text-[#0C1210]">Prime</span>
      <span className="text-[#0A7C42]">Market</span>
      <span className="text-[#0C1210]"> Pay</span>
      <span aria-hidden="true" className="text-[#D92D20]">.</span>
    </span>
  );
}

export function CediLoader({
  size = 64,
  withWordmark = true,
}: {
  size?: number;
  withWordmark?: boolean;
}) {
  const still = useReducedMotion();

  if (still) {
    return (
      <div className="flex flex-col items-center" role="status" aria-label="Loading PrimeMarket Pay">
        <Mark size={56} />
        {withWordmark && <WordmarkLine />}
        <motion.div
          className="mt-5 h-[3px] w-40 rounded-full bg-gradient-to-r from-[#D92D20] to-[#0A7C42]"
          animate={{ opacity: [0.3, 1, 0.3] }}
          transition={{ duration: 1.6, repeat: Infinity, ease: "easeInOut" }}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center" role="status" aria-label="Loading PrimeMarket Pay">
      <svg
        width={size}
        height={size}
        viewBox="0 0 48 48"
        role="img"
        aria-label="PrimeMarket Pay mark loading"
        className="max-w-full"
      >
        <rect width="48" height="48" rx="11" fill="#052E22" />
        <motion.path
          d="M17 37V11h8.5a8.5 8.5 0 0 1 0 17H17"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="5.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          initial={false}
          animate={{ pathLength: [0, 1, 1] }}
          transition={{ duration: CYCLE, times: [0, 0.45, 1], ease: "easeOut", ...REPEAT }}
        />
        <motion.path
          d="M17 37h14"
          fill="none"
          stroke="#D92D20"
          strokeWidth="5.5"
          strokeLinecap="round"
          initial={false}
          animate={{ pathLength: [0, 0, 1, 1] }}
          transition={{ duration: CYCLE, times: [0, 0.45, 0.65, 1], ease: "easeOut", ...REPEAT }}
        />
      </svg>

      {withWordmark && (
        <motion.span
          initial={false}
          animate={{ opacity: [0, 0, 1, 1], y: [6, 6, 0, 0] }}
          transition={{ duration: CYCLE, times: [0, 0.5, 0.65, 1], ...REPEAT }}
        >
          <WordmarkLine />
        </motion.span>
      )}

      <div className="mt-4 h-[3px] w-40 overflow-hidden rounded-full bg-[#E3EDE6]">
        <motion.div
          className="h-full w-full origin-left rounded-full bg-gradient-to-r from-[#D92D20] to-[#0A7C42]"
          initial={false}
          animate={{ scaleX: [0, 0, 0.45, 0.8, 1] }}
          transition={{ duration: CYCLE, times: [0, 0.5, 0.65, 0.85, 1], ease: "easeInOut", ...REPEAT }}
        />
      </div>
    </div>
  );
}
