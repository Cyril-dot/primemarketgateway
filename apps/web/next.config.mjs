/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ["@primemarketpay/providers-contract"],
  async headers() {
    // Never serve a stale page: the HTML is never cached, so a
    // new deploy reaches every browser on the next load instead
    // of lingering behind a cached copy. The versioned JS/CSS
    // chunks under /_next/static keep their own immutable cache
    // and are deliberately not listed here.
    const noStore = {
      key: "Cache-Control",
      value: "no-store, must-revalidate",
    };
    return [
      "/",
      "/register",
      "/login",
      "/reset",
      "/dashboard/:path*",
      "/admin/:path*",
      "/checkout/:path*",
      "/pay/:path*",
      "/docs/:path*",
    ].map((source) => ({ source, headers: [noStore] }));
  },
  async redirects() {
    return [
      {
        // /apply is gone as a page: registration and the merchant
        // application are one flow at /register. A config-level
        // redirect answers with a real 307 for every request
        // (the page-level redirect() alone was swallowed by the
        // static prerender and only arrived in the flight data).
        source: "/apply",
        destination: "/register",
        permanent: false,
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: "/api/v1/:path*",
        destination: `${process.env.PRIMEMARKETPAY_API_URL ?? "https://primemarketgateway.onrender.com"}/v1/:path*`,
      },
    ];
  },
};
export default nextConfig;