"use client";

import { motion, useReducedMotion } from "motion/react";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

/**
 * Route-change entrance for the signed-in shells (merchant
 * dashboard + admin console). Keyed on the pathname: each new
 * page slides up through a shallow 3D arc — translateY plus a
 * few degrees of rotateX under a perspective parent — on a
 * ~450ms spring. Enter-only by design: the old page leaves
 * immediately, so navigation is never blocked waiting on an
 * exit animation. Transform + opacity only. Reduced motion
 * renders the page plainly, no wrapper theatrics.
 */
export function PageTransition({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const reduced = useReducedMotion();

  if (reduced) return <>{children}</>;

  return (
    <div style={{ perspective: 1200 }}>
      <motion.div
        key={pathname}
        initial={{ opacity: 0, y: 14, rotateX: 2 }}
        animate={{ opacity: 1, y: 0, rotateX: 0 }}
        transition={{ type: "spring", stiffness: 260, damping: 30, mass: 0.85 }}
        style={{ transformOrigin: "50% 0%" }}
      >
        {children}
      </motion.div>
    </div>
  );
}
