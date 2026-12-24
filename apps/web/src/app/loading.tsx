import { Mark } from "@/components/ui/Mark";

/**
 * App Router loading UI: shown while a route segment loads.
 *
 * A branded PrimeMarket Pay lockup on deep green — geometric P
 * mark, wordmark, and a sliding green→red progress bar. It is a
 * pure fallback surface: no timers, no minimum display time,
 * nothing that delays the real page — Next swaps it out the
 * moment the segment is ready. The bar animation collapses to
 * instant under prefers-reduced-motion (globals.css).
 */
export default function Loading() {
  return (
    <main
      role="status"
      aria-label="Loading PrimeMarket Pay"
      className="fixed inset-0 z-[100] overflow-hidden bg-[#052E22]"
    >
      <div aria-hidden className="bg-dotgrid absolute inset-0 opacity-60" />
      <div
        aria-hidden
        className="absolute -top-32 left-1/2 h-72 w-72 -translate-x-1/2 rounded-full bg-[#0A7C42]/30 blur-3xl"
      />
      <div
        aria-hidden
        className="absolute -bottom-40 right-[-4rem] h-72 w-72 rounded-full bg-[#D92D20]/20 blur-3xl"
      />
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-5 px-5">
        <div className="pm-rise">
          <Mark size={64} />
        </div>
        <span className="pm-rise pm-rise-1 type-display text-center text-[1.35rem] tracking-tight text-white">
          Prime<span className="text-[#6CE9A6]">Market</span> Pay
        </span>
        <div className="pm-rise pm-rise-2 pm-loading-track h-[4px] w-44" aria-hidden>
          <div className="pm-loading-bar" />
        </div>
        <span className="pm-rise pm-rise-3 type-mono text-[0.66rem] uppercase tracking-[0.22em] text-white/55">
          Loading
        </span>
      </div>
      <div aria-hidden className="pm-brand-rule absolute inset-x-0 bottom-0" />
    </main>
  );
}
