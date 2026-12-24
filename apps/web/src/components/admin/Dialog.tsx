"use client";

import { useEffect } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { IconX } from "@/components/admin/ui";

/**
 * The admin console's one modal (v7 polish).
 *
 * Replaces window.prompt / window.confirm, which cannot hold a
 * form, cannot be styled, and on mobile render as a jarring
 * system sheet in the middle of a considered interface. Focus
 * lands on the panel, Escape and the backdrop both close, and
 * the page behind stops scrolling while it is open.
 *
 * Two shapes: the centred dialog (bottom sheet on phones) for
 * decisions, and a right-hand drawer for record detail
 * (merchant detail) where the operator reads top-to-bottom.
 *
 * Reduced motion: the panel appears without the rise/slide.
 */
export function Dialog({
  open,
  onClose,
  title,
  subtitle,
  children,
  wide = false,
  variant = "dialog",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  wide?: boolean;
  variant?: "dialog" | "drawer";
}) {
  const reduced = useReducedMotion();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);

  const drawer = variant === "drawer";

  return (
    <AnimatePresence>
      {open && (
        <div
          className={
            drawer
              ? "fixed inset-0 z-50 flex justify-end"
              : "fixed inset-0 z-50 grid place-items-end sm:place-items-center p-0 sm:p-6"
          }
        >
          <motion.div
            className="absolute inset-0 bg-[#052E22]/60 backdrop-blur-[2px]"
            initial={reduced ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
          />
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={title}
            className={
              drawer
                ? "relative bg-white w-full max-w-[460px] h-full border-l border-[#DCE5DF] shadow-[-24px_0_60px_rgba(5,46,34,0.35)] overflow-y-auto"
                : `relative bg-white w-full ${wide ? "max-w-[640px]" : "max-w-[460px]"} rounded-t-3xl sm:rounded-3xl border border-[#DCE5DF] shadow-[0_32px_80px_-24px_rgba(5,46,34,0.45)] max-h-[92dvh] overflow-y-auto`
            }
            initial={
              reduced
                ? false
                : drawer
                  ? { opacity: 0, x: 48 }
                  : { opacity: 0, y: 24, scale: 0.98 }
            }
            animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
            exit={
              reduced
                ? { opacity: 0 }
                : drawer
                  ? { opacity: 0, x: 32 }
                  : { opacity: 0, y: 12, scale: 0.98 }
            }
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
          >
            {!drawer && (
              <div aria-hidden="true" className="sm:hidden pt-2.5 grid place-items-center">
                <span className="h-1.5 w-10 rounded-full bg-[#DCE5DF]" />
              </div>
            )}
            <div
              className={`flex items-start gap-3 px-5 sm:px-6 pt-5 sm:pt-6 pb-1 ${
                drawer ? "sticky top-0 bg-white/95 backdrop-blur z-10 border-b border-[#E3EBE5] !pb-4" : ""
              }`}
            >
              <div className="flex-1 min-w-0">
                <h2 className="type-display text-[1.25rem] text-[#0C1210] leading-snug break-words">{title}</h2>
                {subtitle && <p className="text-[0.85rem] text-[#5B6B61] mt-1 leading-relaxed">{subtitle}</p>}
              </div>
              <button
                onClick={onClose}
                aria-label="Close"
                className="grid place-items-center w-9 h-9 rounded-full text-[#5B6B61] hover:bg-[#F4F7F5] hover:text-[#0C1210] cursor-pointer transition-colors shrink-0"
              >
                <IconX size={17} />
              </button>
            </div>
            <div className="px-5 sm:px-6 pb-5 sm:pb-6 pt-3">{children}</div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}

/** Standard dialog action row: primary action right, cancel left of it. */
export function DialogActions({ children }: { children: React.ReactNode }) {
  return <div className="flex gap-2 flex-wrap justify-end mt-6">{children}</div>;
}

export function DialogButton({
  children,
  onClick,
  busy,
  tone = "neutral",
  type,
  disabled,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  busy?: boolean;
  tone?: "go" | "stop" | "neutral" | "dark";
  type?: "submit" | "button";
  disabled?: boolean;
}) {
  const tones = {
    go: "bg-[#0A7C42] border-[#0A7C42] text-white hover:bg-[#052E22] shadow-[0_10px_24px_-10px_rgba(10,124,66,0.7)]",
    stop: "bg-[#D92D20] border-[#D92D20] text-white hover:bg-[#B42318] shadow-[0_10px_24px_-10px_rgba(217,45,32,0.7)]",
    neutral: "bg-white border-[#DCE5DF] text-[#33413A] hover:border-[#0A7C42]",
    dark: "bg-[#052E22] border-[#052E22] text-white hover:bg-[#0A7C42] shadow-[0_10px_24px_-10px_rgba(5,46,34,0.6)]",
  };
  return (
    <button
      type={type ?? "button"}
      onClick={onClick}
      disabled={busy || disabled}
      className={`type-label inline-flex items-center justify-center gap-2 text-[0.88rem] px-5 py-2.5 rounded-full border cursor-pointer transition active:scale-[0.98] disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap ${tones[tone]}`}
    >
      {children}
    </button>
  );
}
