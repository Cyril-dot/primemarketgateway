"use client";

import { Eye, EyeSlash } from "@phosphor-icons/react";

/**
 * Eye / eye-off button for password fields. Visibility state is
 * owned by the caller; this is purely the toggle affordance.
 * 36px hit area, mint hover. Position it inside a relative
 * wrapper (callers pass the positioning classes).
 */
export function EyeToggle({
  visible,
  onToggle,
  className = "",
}: {
  visible: boolean;
  onToggle: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={visible ? "Hide password" : "Show password"}
      aria-pressed={visible}
      className={`inline-flex h-9 w-9 items-center justify-center rounded-lg transition-colors hover:bg-[#EAF6F0] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[#0A7C42]/25 ${className}`}
    >
      {visible ? <EyeSlash size={19} weight="regular" aria-hidden="true" /> : <Eye size={19} weight="regular" aria-hidden="true" />}
    </button>
  );
}
