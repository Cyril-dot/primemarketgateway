import { toDecimalString, type CanonicalStatus, type Money as ContractMoney } from "@primemarketpay/providers-contract";

const CURRENCY_SYMBOLS: Record<string, string> = {
  GHS: "GH\u20B5",
  NGN: "\u20A6",
};

/**
 * Renders an amount.
 *
 * THE POINT OF THE MONOREPO
 *
 * `toDecimalString` is the exact function the backend uses to
 * format an amount before it is hashed into a NALOPAY signature
 * and before it is written to the ledger. The frontend imports
 * that same function rather than reimplementing it.
 *
 * If the two ever diverged, a merchant could see GHS 250.00 on
 * screen while the ledger held 249.99, and nobody would notice
 * until reconciliation. Sharing the function makes that class of
 * bug impossible rather than merely unlikely.
 *
 * The API sends integers in minor units — pesewas for GHS, kobo for
 * NGN. No float is created here.
 *
 * 2026 Nigeria expansion: `currency` is optional and defaults to GHS so
 * every existing call site keeps rendering exactly as before. Pages that
 * display a merchant's NGN balance must now pass currency="NGN"
 * explicitly — there's no way to infer it from the amount alone.
 */
export function Money({
  minor,
  currency = "GHS",
  className = "",
}: {
  minor: number | bigint;
  currency?: "GHS" | "NGN";
  className?: string;
}) {
  // Display is not provider validation. The contract's money()
  // constructor deliberately rejects negative amounts before money
  // reaches a gateway, but signed ledger aggregates — income after a
  // refund/reversal, for example — can legitimately be below zero.
  // Passing one through money() crashed the whole admin income page
  // with "Money cannot be negative". Build the Money shape directly
  // here solely to reuse toDecimalString's exact signed formatting.
  const amount: ContractMoney = {
    amount: typeof minor === "bigint" ? minor : BigInt(Math.round(minor)),
    currency,
  };
  const [major, decimals] = toDecimalString(amount).split(".");
  const negative = amount.amount < 0n;
  const grouped = Math.abs(Number(major)).toLocaleString("en-GH");
  const symbol = CURRENCY_SYMBOLS[currency] ?? currency;

  return (
    <span className={`pm-num tracking-tight ${className}`}>
      {negative ? "-" : ""}{symbol}&nbsp;{grouped}.{decimals}
    </span>
  );
}

/**
 * Status pill.
 *
 * Keyed on `CanonicalStatus` from the shared contract, so adding
 * a status to the backend state machine becomes a TypeScript
 * error here rather than an unstyled pill found in production.
 *
 * `unknown` gets its own amber treatment rather than being
 * lumped in with failures. "The gateway never told us and the
 * customer may have been debited" is a genuinely different thing
 * for a merchant to look at than a decline.
 */
const TONES: Record<CanonicalStatus, string> = {
  succeeded: "border-[#0A7C42]/35 text-[#0A7C42] bg-[#0A7C42]/10",
  failed: "border-[#D92D20]/40 text-[#B42318] bg-[#D92D20]/10",
  unknown: "border-[#E8A13A]/50 text-[#7A5510] bg-[#E8A13A]/10",
  manual_review: "border-[#E8A13A]/50 text-[#7A5510] bg-[#E8A13A]/10",
  reversed: "border-[#D92D20]/40 text-[#B42318] bg-[#D92D20]/10",
  expired: "border-[#DCE5DF] text-[#5B6B61] bg-[#F4F7F5]",
  processing: "border-[#DCE5DF] text-[#5B6B61] bg-[#F4F7F5]",
  requires_action: "border-[#DCE5DF] text-[#5B6B61] bg-[#F4F7F5]",
  created: "border-[#DCE5DF] text-[#5B6B61] bg-[#F4F7F5]",
};

const LABELS: Partial<Record<CanonicalStatus, string>> = {
  requires_action: "awaiting customer",
  manual_review: "under review",
  unknown: "unresolved",
};

export function StatusPill({ status }: { status: CanonicalStatus }) {
  return (
    <span className={`type-mono inline-flex items-center gap-1.5 whitespace-nowrap text-[0.66rem] px-2.5 py-1 rounded-full border ${TONES[status]}`}>
      {LABELS[status] ?? status}
    </span>
  );
}
