import type { Metadata, Viewport } from "next";
import { Sora, Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { SplashGate } from "@/components/SplashGate";
import { BuildWatcher } from "@/components/BuildWatcher";

/**
 * next/font self-hosts the files and removes the render-blocking
 * request to Google. Linking fonts from <head> is banned.
 *
 * Brand type (v7): Sora headings, Inter body, JetBrains Mono for
 * code, API keys and tabular money figures. The CSS variables are
 * consumed by the --font-* tokens in globals.css.
 */
const sora = Sora({ subsets: ["latin"], variable: "--font-sora", display: "swap", weight: ["600", "700", "800"] });
const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], variable: "--font-mono-face", display: "swap" });

const TITLE = "PrimeMarket Pay — Payment infrastructure for modern commerce";
const DESCRIPTION =
  "PrimeMarket Pay is the payment infrastructure platform for mobile money collections, payment links, payouts and settlements in Ghana — one integration, signed webhooks, a real double-entry ledger.";

/**
 * Placeholder domain until the real one is confirmed: every absolute
 * URL (canonical, Open Graph) resolves against
 * primemarketpay.example.com, the same placeholder the docs use.
 */
export const metadata: Metadata = {
  metadataBase: new URL("https://primemarketpay.example.com"),
  title: {
    default: TITLE,
    template: "%s — PrimeMarket Pay",
  },
  description: DESCRIPTION,
  applicationName: "PrimeMarket Pay",
  keywords: [
    "PrimeMarket Pay",
    "mobile money",
    "MoMo payments Ghana",
    "payment links",
    "payouts",
    "payment gateway",
    "MTN MoMo",
    "Telecel Cash",
    "AirtelTigo Money",
  ],
  icons: {
    icon: [{ url: "/icon.svg", type: "image/svg+xml" }],
    shortcut: ["/icon.svg"],
    apple: [{ url: "/icon.svg", type: "image/svg+xml" }],
  },
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: "/",
    siteName: "PrimeMarket Pay",
    locale: "en_GH",
    type: "website",
    images: [
      {
        url: "/logo.svg",
        width: 300,
        height: 48,
        alt: "PrimeMarket Pay logo",
      },
    ],
  },
  twitter: {
    card: "summary",
    title: TITLE,
    description: DESCRIPTION,
    images: ["/logo.svg"],
  },
};

export const viewport: Viewport = {
  themeColor: "#052E22",
  colorScheme: "light",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sora.variable} ${inter.variable} ${mono.variable}`}>
      <body>
        {/* The static splash: shows once per browser session
            over whatever page was asked for, then fades away.
            See components/SplashGate.tsx. */}
        <SplashGate />
        {/* Watches for a newer deploy in the background and
            reloads once so a stale cached build never lingers. */}
        <BuildWatcher />
        {children}
      </body>
    </html>
  );
}
