"use client";

import { Lock } from "@phosphor-icons/react";

/** The lock on the payer pages' header — shared by the hosted
    checkout page and the payment-link page so their chrome stays
    identical. Market green, line icon. */
export function LockGlyph({ className = "" }: { className?: string }) {
  return <Lock size={14} weight="bold" className={`shrink-0 text-[#0A7C42] ${className}`} aria-hidden="true" />;
}
