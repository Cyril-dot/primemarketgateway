import type { Metadata } from "next";
import { DocsChrome } from "@/components/docs/DocsChrome";

export const metadata: Metadata = {
  title: {
    default: "API documentation",
    template: "%s — PrimeMarket Pay Docs",
  },
  description:
    "PrimeMarket Pay developer documentation: authentication, payment intents, checkout, webhooks, error codes and testing scenarios for mobile money collections in Ghana.",
  openGraph: {
    title: "PrimeMarket Pay API documentation",
    description:
      "Authentication, payments, webhooks, errors and testing — the PrimeMarket Pay developer reference.",
    siteName: "PrimeMarket Pay",
    locale: "en_GH",
    type: "website",
    images: [{ url: "/logo.svg", width: 300, height: 48, alt: "PrimeMarket Pay logo" }],
  },
};

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return <DocsChrome>{children}</DocsChrome>;
}
