"use client";

import { useId, useState, type ReactNode } from "react";
import { WarningCircle } from "@phosphor-icons/react";
import { EyeToggle } from "./EyeToggle";

/**
 * Text input with a visible label and inline error.
 *
 * Placeholder-as-label is banned: it vanishes on focus, fails
 * for screen readers, and leaves the user guessing what they
 * typed into. 16px text on phones (no iOS focus zoom), 50px
 * target, mint border that turns market green with a soft ring
 * on focus, PrimeMarket red only when something is wrong.
 */
export function Field({
  label,
  type = "text",
  name,
  hint,
  autoComplete,
  required,
  defaultValue,
  value,
  onChange,
  placeholder,
  min,
  max,
  step,
  icon,
}: {
  label: string;
  type?: string;
  name: string;
  hint?: string;
  autoComplete?: string;
  required?: boolean;
  defaultValue?: string;
  /** Controlled mode: pass value + onChange and every keystroke
      reaches the parent live (used by the signup draft). */
  value?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  min?: string;
  max?: string;
  step?: string;
  /** Optional leading line icon (auth forms). */
  icon?: ReactNode;
}) {
  const id = useId();
  const [error, setError] = useState<string | null>(null);
  const isPassword = type === "password";
  const [showPassword, setShowPassword] = useState(false);

  const input = (
    <input
      id={id}
      name={name}
      type={isPassword ? (showPassword ? "text" : "password") : type}
      required={required}
      autoComplete={autoComplete}
      autoCapitalize={type === "email" ? "none" : undefined}
      spellCheck={type === "email" || isPassword ? false : undefined}
      defaultValue={defaultValue}
      value={value}
      onChange={(e) => {
        if (error) setError(null);
        onChange?.(e.target.value);
      }}
      placeholder={placeholder}
      min={min}
      max={max}
      step={step}
      aria-describedby={error ? `${id}-err` : hint ? `${id}-hint` : undefined}
      aria-invalid={error ? true : undefined}
      onBlur={(e) => {
        if (required && !e.target.value) setError(`${label} is required`);
        else if (type === "email" && e.target.value && !e.target.value.includes("@"))
          setError("Enter a valid email address");
        else setError(null);
      }}
      className={`min-h-[50px] w-full rounded-xl border bg-[#FBFDFC] px-3.5 py-3 text-[1rem] text-[#0C1210] placeholder:text-[#8A978F] outline-none transition-all sm:text-[0.95rem] ${
        error
          ? "border-[#D92D20] bg-[#FEF3F2] focus:border-[#D92D20] focus:ring-4 focus:ring-[#D92D20]/15"
          : "border-[#D5E0D9] hover:border-[#B9CFC2] focus:border-[#0A7C42] focus:bg-white focus:ring-4 focus:ring-[#0A7C42]/15"
      } ${isPassword ? "pr-12" : ""} ${icon ? "pl-11" : ""}`}
    />
  );

  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="type-label text-[0.82rem] text-[#0C1210]">
        {label}
        {required && <span aria-hidden="true" className="text-[#D92D20]"> *</span>}
      </label>
      {isPassword || icon ? (
        <div className="relative">
          {icon && (
            <span aria-hidden="true" className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[#8A978F]">
              {icon}
            </span>
          )}
          {input}
          {isPassword && (
          <EyeToggle
            visible={showPassword}
            onToggle={() => setShowPassword((v) => !v)}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[#55645C] hover:text-[#052E22]"
          />
          )}
        </div>
      ) : (
        input
      )}
      {hint && !error && (
        <p id={`${id}-hint`} className="text-[0.76rem] leading-snug text-[#55645C]">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-err`} className="flex items-center gap-1.5 text-[0.78rem] font-medium text-[#B42318]" role="alert">
          <WarningCircle size={14} weight="fill" aria-hidden="true" className="shrink-0" />
          {error}
        </p>
      )}
    </div>
  );
}
