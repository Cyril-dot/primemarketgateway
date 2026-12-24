"use client";

import { useEffect, useRef } from "react";

/**
 * Background watch: if a newer deploy lands while this tab is
 * open, reload once so the user never works on a stale build.
 *
 * Checks /build.json (written fresh on every deploy) every 30s
 * and whenever the tab becomes visible again — the phone case:
 * come back hours later to a stale tab and it refreshes itself.
 * A failed fetch (offline) leaves the page alone, and the first
 * fetch only records the id, so it can never reload in a loop.
 */
export function BuildWatcher() {
  const firstRef = useRef<string | null>(null);

  useEffect(() => {
    async function check() {
      try {
        const res = await fetch("/build.json", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { build?: string };
        if (!data.build) return;
        if (firstRef.current === null) {
          firstRef.current = data.build;
          return;
        }
        if (data.build !== firstRef.current) {
          window.location.reload();
        }
      } catch {
        // Offline or unreachable: leave the page alone.
      }
    }

    void check();
    const timer = setInterval(check, 30000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return null;
}
