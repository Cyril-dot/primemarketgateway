import { NetworkLogo } from "@/components/dashboard/NetworkLogo";

/**
 * A payment network's name with its real logo beside it, in a
 * quiet mint chip. The marks belong to the networks and are shown
 * untouched on purpose — that recognition is the entire point of
 * displaying the network at all.
 */
export function NetworkTag({ network, className = "" }: { network: string | null; className?: string }) {
  if (!network) return <span className={`type-mono text-[#9DB0A4] ${className}`}>—</span>;
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[#DCE5DF] bg-[#F7FAF8] py-1 pl-1.5 pr-2.5 type-mono text-[#33413A] ${className}`}>
      <NetworkLogo network={network} className="h-[1.05em] w-auto shrink-0" />
      {network}
    </span>
  );
}
