"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";

/**
 * The admin-set commission rates (migration 044), read from the
 * public GET /v1/rates so every fee line quotes the rate now in
 * force instead of a hard-coded figure. The starting rates below
 * are only the fallback while the fetch is in flight or the API is
 * unreachable — the same defaults the backend seeds. customerBps
 * is the PLATFORM DEFAULT customer fee; an admin can set a custom
 * % per merchant, so a merchant's own rate may differ.
 */
export interface PlatformRates {
  withdrawalBps: number;
  customerBps: number;
  payoutPlatformBps: number;
}

export const STARTING_RATES: PlatformRates = {
  withdrawalBps: 500,
  customerBps: 300,
  payoutPlatformBps: 200,
};

interface RatesResponse {
  withdrawal_bps?: number;
  customer_bps?: number;
  payout_platform_bps?: number;
}

export function usePlatformRates(): PlatformRates {
  const [rates, setRates] = useState<PlatformRates>(STARTING_RATES);
  useEffect(() => {
    let live = true;
    api<RatesResponse>("/rates")
      .then((r) => {
        if (!live) return;
        setRates({
          withdrawalBps: typeof r.withdrawal_bps === "number" ? r.withdrawal_bps : STARTING_RATES.withdrawalBps,
          customerBps: typeof r.customer_bps === "number" ? r.customer_bps : STARTING_RATES.customerBps,
          payoutPlatformBps: typeof r.payout_platform_bps === "number" ? r.payout_platform_bps : STARTING_RATES.payoutPlatformBps,
        });
      })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  return rates;
}

/** 300 → "3%", 250 → "2.5%", 275 → "2.75%". */
export function fmtBps(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}
