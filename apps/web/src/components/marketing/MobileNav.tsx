"use client";

import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { Button } from "@/components/ui/Button";
import { Wordmark } from "@/components/ui/Mark";
import { ArrowRight, X, List } from "@phosphor-icons/react";

/**
 * Mobile nav menu.
 *
 * The landing page's nav previously hid its links entirely below `lg`
 * with nothing replacing them (`hidden lg:flex`, no fallback) — a phone
 * visitor had no way to reach #product, #reliability, #pricing or #faq
 * except by scrolling past everything in order. That's the actual gap
 * this fixes, not a cosmetic one.
 *
 * A full-screen overlay rather than a dropdown: on a small viewport a
 * dropdown either covers too little to read comfortably or has to be
 * so tall it behaves like a full screen anyway, so it may as well be
 * one on purpose.
 *
 * WHY THIS RENDERS VIA A PORTAL (bug found 2026-08-27)
 *
 * The parent <nav> on the landing page is `position: sticky`, which
 * creates its own CSS stacking context. z-index only resolves WITHIN a
 * stacking context — it never compares across one. With the overlay
 * rendered as a normal child of that sticky nav, its `z-[60]` was only
 * being compared against other elements inside the nav, never against
 * the <header> hero section that follows the nav in the DOM. The result
 * was exactly what was reported: opening the menu showed it rendering
 * UNDER the hero section, because the hero — outside the nav's trapped
 * stacking context — painted on top of it regardless of the z-index
 * number.
 *
 * `createPortal` mounts the overlay directly onto `document.body`,
 * completely outside any ancestor's stacking context, so its z-index is
 * finally compared against the whole page as intended.
 */

const LINKS: [string, string][] = [
  ["Payments", "#methods"],
  ["Features", "#features"],
  ["Pricing", "#pricing"],
  ["Developers", "#developers"],
  ["Docs", "/docs"],
];

export function MobileNav({ tone = "dark" }: { tone?: "dark" | "light" }) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);

  // Portal target (document.body) only exists client-side. Guards
  // against a server/client mismatch on first render.
  useEffect(() => { setMounted(true); }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  // Lock body scroll while the overlay is open — otherwise the page
  // behind it scrolls too, which on iOS Safari also drags the address
  // bar in a way that makes the overlay jump.
  useEffect(() => {
    if (open) {
      const prev = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      return () => { document.body.style.overflow = prev; };
    }
  }, [open]);

  const overlay = open && (
    <div className="fixed inset-0 z-[999] bg-[#F2F8F4] flex flex-col" role="dialog" aria-modal="true" aria-label="Menu">
      <div className="relative shrink-0 border-b border-[#DCE5DF] bg-white">
        <div className="flex items-center justify-between h-[68px] px-5">
          <Wordmark size={28} />
          <button
            onClick={() => setOpen(false)}
            aria-label="Close menu"
            className="grid h-11 w-11 place-items-center rounded-xl text-[#052E22] transition-colors hover:bg-[#EAF6F0] cursor-pointer"
          >
            <X size={22} weight="bold" aria-hidden="true" />
          </button>
        </div>
        <div aria-hidden="true" className="h-[3px] bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
      </div>

      <nav className="flex-1 overflow-y-auto px-5 py-6">
        <p className="eyebrow text-[#55645C] mb-3">Menu</p>
        <ul className="grid gap-2">
          {LINKS.map(([label, href], i) => (
            <li key={href}>
              <a
                href={href}
                onClick={() => setOpen(false)}
                className="flex min-h-[58px] items-center gap-3.5 rounded-[16px] border border-[#DCE5DF] bg-white px-4 py-3 transition-colors active:border-[#0A7C42] active:bg-[#EAF6F0]"
              >
                <span className="type-mono text-[0.72rem] font-bold text-[#D92D20]" aria-hidden="true">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <span className="type-heading text-[1.15rem] text-[#0C1210]">{label}</span>
                <ArrowRight size={17} weight="bold" className="ml-auto shrink-0 text-[#0A7C42]" aria-hidden="true" />
              </a>
            </li>
          ))}
        </ul>
        <p className="type-mono mt-6 text-center text-[0.68rem] uppercase tracking-[0.12em] text-[#8A978F]">
          MoMo · Card · Bank
        </p>
      </nav>

      <div className="shrink-0 border-t border-[#DCE5DF] bg-white p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] grid gap-3">
        <Button href="/register" size="lg" full onClick={() => setOpen(false)}>
          Open an account <ArrowRight size={17} weight="bold" aria-hidden="true" />
        </Button>
        <Link
          href="/login"
          onClick={() => setOpen(false)}
          className="type-label flex min-h-[48px] items-center justify-center rounded-[14px] border border-[#D5E0D9] bg-white text-[0.95rem] text-[#052E22] transition-colors hover:border-[#0A7C42] hover:bg-[#F2F8F4]"
        >
          Sign in
        </Link>
      </div>
    </div>
  );

  return (
    <div className="lg:hidden">
      <button
        onClick={() => setOpen(true)}
        aria-label="Open menu"
        aria-expanded={open}
        className={`grid h-11 w-11 place-items-center rounded-xl -mr-2 transition-colors cursor-pointer ${tone === "light" ? "text-white hover:bg-white/10" : "text-[#052E22] hover:bg-[#EAF6F0]"}`}
      >
        <List size={24} weight="bold" aria-hidden="true" />
      </button>

      {mounted && overlay && createPortal(overlay, document.body)}
    </div>
  );
}
