import { networkKey } from "@/components/dashboard/charts/series";

/**
 * NetworkLogo — the networks' real marks as inline SVG, so they
 * stay crisp at any size and need no image download.
 *
 * - MTN: the real 2022 mark — yellow oval, black MTN. The path
 *   below is the Wikimedia Commons file MTN_2022_logo.svg, copied
 *   unchanged; a yellow ellipse sits behind it.
 * - Telecel: the red roundel with a white lowercase "t" — the mark
 *   Telecel Ghana puts on its MoMo branding.
 * - AT (AirtelTigo): the red "a" + navy "t" from AT Ghana's logo.
 *
 * These are trademarks shown to identify which network a payment
 * came through — the same reason a checkout shows a card brand.
 * Height-driven: pass a height class (h-4, h-5…) and the width
 * follows the mark's own ratio.
 */

const SANS = "Arial, Helvetica, sans-serif";

function MtnMark({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 128 64" className={className} style={{ aspectRatio: "128 / 64" }} role="img" aria-label="MTN">
      <ellipse cx="64" cy="32" rx="64" ry="32" fill="#FFCC00" />
      <g transform="scale(0.1)" fill="#000000">
        <path d="M640,0C286.5,0,0,143.3,0,320s286.5,320,640,320s640-143.3,640-320S993.5,0,640,0z M640,589.5 C314.4,589.5,50.5,468.8,50.5,320S314.4,50.5,640,50.5s589.5,120.7,589.5,269.5S965.6,589.5,640,589.5z M559.3,263.9v-50.5h180.5 v50.5h-65v162.8h-50.5V263.9H559.3z M957.8,213.3v213.3h-50.5l-91.6-127v127h-50.5V213.3h50.5l91.6,127v-127L957.8,213.3z M320.7,426.7V213.3h50.5l56.1,86.3l56.1-86.3H534v213.3h-50.5V306l-38.3,58.9h-35.6L371.2,306v120.7H320.7z" />
      </g>
    </svg>
  );
}

function TelecelMark({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} style={{ aspectRatio: "1 / 1" }} role="img" aria-label="Telecel">
      <circle cx="16" cy="16" r="16" fill="#E4002B" />
      <text x="16" y="24" textAnchor="middle" fontFamily={SANS} fontSize="21" fontWeight="900" fill="#FFFFFF">t</text>
    </svg>
  );
}

function AtMark({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 48 64" className={className} style={{ aspectRatio: "48 / 64" }} role="img" aria-label="AT">
      <text x="4" y="50" fontFamily={SANS} fontSize="52" fontWeight="900" letterSpacing="-2">
        <tspan fill="#ED1C24">a</tspan>
        <tspan fill="#1B3A6B" dx="-4">t</tspan>
      </text>
    </svg>
  );
}

function GenericMark({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} style={{ aspectRatio: "1 / 1" }} role="img" aria-label="Mobile money">
      <rect x="9" y="3" width="14" height="26" rx="3.5" fill="none" stroke="#0A7C42" strokeWidth="2.6" />
      <path d="M13.5 24.5h5" stroke="#D92D20" strokeWidth="2.6" strokeLinecap="round" />
    </svg>
  );
}

/** The network's real mark, or a generic MoMo glyph when unknown. */
export function NetworkLogo({ network, className = "h-4 w-auto" }: { network: string | null; className?: string }) {
  const key = networkKey(network);
  if (key === "MTN") return <MtnMark className={className} />;
  if (key === "TELECEL") return <TelecelMark className={className} />;
  if (key === "AIRTEL" || key === "AT") return <AtMark className={className} />;
  return network ? <GenericMark className={className} /> : null;
}
