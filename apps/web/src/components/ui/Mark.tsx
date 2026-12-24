/** PrimeMarket Pay mark: geometric P in a deep-green tile,
 *  PrimeMarket red market bar under the stem. Pure SVG. */
export function Mark({ size = 30 }: { size?: number; blade?: string; core?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" className="shrink-0">
      <rect width="48" height="48" rx="11" fill="#052E22" />
      <rect x="1" y="1" width="46" height="46" rx="10" fill="none" stroke="rgba(255,255,255,0.14)" />
      <path d="M17 37V11h8.5a8.5 8.5 0 0 1 0 17H17" fill="none" stroke="#FFFFFF" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M17 37h14" stroke="#D92D20" strokeWidth="5.5" strokeLinecap="round" />
    </svg>
  );
}

export function MarkGlyph({ size = 12, className = "" }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" className={`shrink-0 ${className}`}>
      <path d="M17 37V11h8.5a8.5 8.5 0 0 1 0 17H17" fill="none" stroke="currentColor" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M17 37h14" stroke="currentColor" strokeWidth="5.5" strokeLinecap="round" />
    </svg>
  );
}

export function Wordmark({ size = 30, tone = "dark" }: { size?: number; tone?: "light" | "dark" }) {
  const onDark = tone === "light";
  return (
    <span className="flex items-center gap-2 whitespace-nowrap">
      <Mark size={size} />
      <span className="type-display text-[1rem] sm:text-[1.08rem] tracking-tight whitespace-nowrap">
        <span style={{ color: onDark ? "#FFFFFF" : "#0C1210" }}>Prime</span>
        <span style={{ color: onDark ? "#6CE9A6" : "#0A7C42" }}>Market</span>
        <span style={{ color: onDark ? "#FFFFFF" : "#0C1210" }}> Pay</span>
        <span aria-hidden="true" style={{ color: "#D92D20" }}>.</span>
      </span>
    </span>
  );
}
