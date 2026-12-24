import Link from "next/link";
import type { ReactNode } from "react";

type Variant = "green" | "outline" | "gold" | "white" | "dark";

/**
 * PrimeMarket Pay buttons. Variant names are legacy (other scopes
 * import them); the colours are the brand:
 *   green    deep green #052E22 -> market green on hover (primary)
 *   gold     PrimeMarket red #D92D20 (accent / urgent CTA)
 *   dark     ink #0C1210
 *   outline  white, mint border, green on hover
 *   white    white on dark panels
 * Radius 14px (Stripe/Paystack craft, not a pill), 44px+ targets,
 * visible focus ring, press settles 1px. whitespace-nowrap because
 * a CTA that wraps is a broken button.
 */
const VARIANTS: Record<Variant, string> = {
  green: "bg-[#052E22] text-white hover:bg-[#0A7C42] border-transparent shadow-[0_10px_24px_-12px_rgba(5,46,34,0.55)]",
  outline: "bg-white text-[#0C1210] border-[#D5E0D9] hover:border-[#0A7C42] hover:text-[#052E22] hover:bg-[#F2F8F4]",
  gold: "bg-[#D92D20] text-white hover:bg-[#B42318] border-transparent shadow-[0_10px_24px_-12px_rgba(217,45,32,0.6)]",
  white: "bg-white text-[#052E22] hover:bg-[#EAF6F0] border-transparent",
  dark: "bg-[#0C1210] text-white hover:bg-[#052E22] border-transparent",
};

export function Button({
  children,
  href,
  variant = "green",
  className = "",
  type,
  full,
  size = "md",
  onClick,
  disabled,
}: {
  children: ReactNode;
  href?: string;
  variant?: Variant;
  className?: string;
  type?: "button" | "submit";
  full?: boolean;
  size?: "sm" | "md" | "lg";
  onClick?: () => void;
  disabled?: boolean;
}) {
  const sizes = {
    sm: "px-4 py-2 min-h-[40px] text-[0.86rem]",
    md: "px-5 py-3 min-h-[48px] text-[0.95rem]",
    lg: "px-7 py-3.5 min-h-[54px] text-[1rem]",
  };

  const base = [
    "type-label inline-flex items-center justify-center gap-2 whitespace-nowrap",
    "border rounded-[14px] cursor-pointer transition-all duration-150",
    "hover:-translate-y-px active:translate-y-0 active:scale-[0.99]",
    "focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[#0A7C42]/25",
    sizes[size],
    full ? "w-full" : "",
    VARIANTS[variant],
    className,
  ].join(" ");

  if (href) {
    // Same-page anchors get a plain <a>, not a Next <Link>: a hash
    // link is a scroll, never a router navigation.
    if (href.startsWith("#")) {
      return <a href={href} className={base} onClick={onClick}>{children}</a>;
    }
    return <Link href={href} className={base} onClick={onClick}>{children}</Link>;
  }
  return (
    <button
      type={type ?? "button"}
      onClick={onClick}
      disabled={disabled}
      className={`${base} disabled:opacity-45 disabled:cursor-not-allowed disabled:hover:translate-y-0 disabled:shadow-none`}
    >
      {children}
    </button>
  );
}
