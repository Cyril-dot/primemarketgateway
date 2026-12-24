"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";

/**
 * QR rendering for payment links.
 *
 * The QR encodes the link's public URL and nothing else — the slug is
 * the capability, so the code is safe to print and post publicly.
 * Rendered locally from the `qrcode` package: no third-party QR
 * service ever sees a merchant's link, and the image works offline
 * in the dashboard.
 */

export function useQrPng(value: string | null, size = 480): string | null {
  const [png, setPng] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if (!value) {
      setPng(null);
      return;
    }
    QRCode.toDataURL(value, {
      width: size,
      margin: 2,
      color: { dark: "#052E22", light: "#FFFFFF" },
      errorCorrectionLevel: "M",
    })
      .then((url) => {
        if (live) setPng(url);
      })
      .catch(() => {
        if (live) setPng(null);
      });
    return () => {
      live = false;
    };
  }, [value, size]);
  return png;
}

export function QrImage({ value, size = 220, className }: { value: string; size?: number; className?: string }) {
  const png = useQrPng(value);
  if (!png) {
    return (
      <div
        className={className}
        style={{ width: size, height: size }}
        aria-label="Generating QR code"
      >
        <div className="grid h-full w-full place-items-center rounded-2xl bg-[#F4F7F5] animate-pulse"><span className="type-mono text-[0.62rem] tracking-[0.14em] uppercase text-[#7A8A80]">QR</span></div>
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={png}
      alt="QR code for this payment link"
      width={size}
      height={size}
      className={className}
      style={{ width: size, height: size }}
    />
  );
}
