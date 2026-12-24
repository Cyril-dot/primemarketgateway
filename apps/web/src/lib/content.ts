/**
 * Marketing copy in one place — PrimeMarket Pay (red #D92D20 +
 * deep green #052E22 / green #0A7C42, Sora + Inter + JetBrains Mono).
 *
 * Truth rules for anything rendered from this file:
 * - No invented metrics. Publishing made-up numbers on a payments
 *   site is the kind of thing a regulator reads back to you.
 * - Mobile money is the live collection method in Ghana. Card and
 *   bank checkout are designed but NOT enabled yet — copy must say
 *   so wherever it mentions them.
 * - NGN methods exist in code but no Nigeria gateway is registered
 *   on the live deployment; do not present Nigeria as live.
 * - Fees below are inherited and unconfirmed for PrimeMarket Pay
 *   go-live (1% collection deduction / 5% withdrawal commission in
 *   the inherited model, plus the customer fee) — confirm before
 *   publishing rates as final.
 *
 * NETWORKS covers both markets as one list because the landing
 * page's point is "one integration, multiple payment rails"; the
 * network strip groups them with a country tag. Entries that are
 * not live carry that in their detail line.
 */

export const CAPABILITIES = [
  {
    n: "01",
    title: "A real double-entry ledger",
    body: "Every naira and every cedi is two postings that must balance, enforced by the database rather than by hope. Append-only, so mistakes are corrected with reversing entries and never edits.",
  },
  {
    n: "02",
    title: "A timeout is never a failure",
    body: "If a gateway goes quiet mid-charge, the customer may already have been debited. We mark it unresolved and go and ask. We do not re-issue and hope.",
  },
  {
    n: "03",
    title: "Signed webhooks that keep trying",
    body: "Every event carries an HMAC and a timestamp. Delivery retries across two days, and nothing is ever silently dropped.",
  },
  {
    n: "04",
    title: "Idempotent by default",
    body: "Send the same key twice and you get the same response, not a second charge. Send it with a different body and we refuse rather than guess which one you meant.",
  },
  {
    n: "05",
    title: "Checkout that confirms before it prompts",
    body: "The checkout page verifies the customer's number and shows the registered account name and total on a consent screen. One Confirm tap sends the MoMo prompt — nothing is prompted before the customer agrees.",
  },
];

export const NETWORKS = [
  { name: "MTN MoMo", detail: "Direct prompt", country: "GH" },
  { name: "Telecel Cash", detail: "Direct prompt", country: "GH" },
  { name: "AirtelTigo Money", detail: "Direct prompt", country: "GH" },
  { name: "Bank transfer", detail: "Designed — not enabled yet", country: "GH" },
  { name: "Visa, Mastercard", detail: "Designed — not enabled yet", country: "GH" },
  { name: "Bank transfer", detail: "In code — not live", country: "NG" },
  { name: "USSD", detail: "In code — not live", country: "NG" },
];

/**
 * Facts, not metrics: every value here is a property of the system
 * as built, not a measured performance claim. Do not add uptime,
 * speed or volume figures until they are measured on the live
 * deployment.
 */
export const LEDGER_FACTS = [
  { label: "Networks", value: "3", note: " MoMo networks, one integration" },
  { label: "Amounts", value: "Pesewas", note: ", integers only" },
  { label: "Webhooks", value: "Signed", note: ", retried for ~2 days" },
  { label: "Ledger", value: "Double-entry", note: "" },
];

export const ONBOARDING = [
  {
    when: "In minutes",
    title: "Apply",
    body: "One short form: the business, a person we can talk to, and the withdrawal commission you would like. No document uploads, no face scans.",
  },
  {
    when: "In person",
    title: "We review it with you",
    body: "Every application is reviewed personally. We confirm your details and your final rate with you directly — the rate agreed is the rate on your account.",
  },
  {
    when: "On approval",
    title: "Go live",
    body: "Live keys and hosted MoMo checkout once approved. Test keys work from the moment you sign up, so integration never waits on us.",
  },
];

/**
 * THE FEE MODEL (inherited; rates unconfirmed for PrimeMarket Pay
 * go-live — the 1% collection deduction and 5% withdrawal
 * commission must be confirmed before they are published as final).
 *
 * Three charges, each taken at its own moment. Deposits carry a
 * 3% fee paid by the CUSTOMER on top of the payment — a GH₵ 100
 * payment prompts for GH₵ 103.00 — and a 1% deduction taken when
 * the payment settles, so the merchant is credited GH₵ 99.00.
 * The PrimeMarket Pay commission (5% standard) is charged on PAYOUTS.
 * The commission is per-merchant at the admin's discretion — a
 * merchant may REQUEST a rate in their application, and the rate
 * the admin sets is the rate that applies.
 */
export const FEES = {
  depositRate: "3%",
  commissionRate: "5%",
  lines: [
    {
      label: "Customer fee on deposits",
      rate: "3%",
      note: "Paid by your customer on top of the payment — a GH₵ 100 payment prompts for GH₵ 103.00. A separate 1% is deducted when the payment settles, so GH₵ 99.00 is credited to you.",
    },
    {
      label: "PrimeMarket Pay commission",
      rate: "5%",
      note: "Charged on withdrawals only: the ledger, the routing, the reconciliation — and a person when you need one. Standard rate; yours is confirmed with you when you apply.",
    },
  ],
  example: {
    // A GH₵ 1,000 deposit under the full stack: the customer pays
    // GH₵ 1,030.00 (3% theirs), 1% (GH₵ 10.00) is deducted when it
    // settles leaving GH₵ 990.00, and a payout of that GH₵ 990.00
    // carries the 5% commission (GH₵ 49.50) — GH₵ 940.50 received.
    collected: "GH\u20B5 1,030.00",
    collectionFee: "GH\u20B5 30.00",
    withdrawn: "GH\u20B5 990.00",
    withdrawalFee: "GH\u20B5 49.50",
    received: "GH\u20B5 940.50",
  },
};

/**
 * Homepage FAQ (v3). The fees live in the pricing section and
 * nowhere else on the page, so no answer here repeats a rate —
 * the questions cover starting, settling, methods, and applying.
 */
export const FAQ = [
  {
    q: "How do I start taking payments?",
    a: "Open an account and send the short application. Test keys work from the moment you sign up, so you can build and test your integration while we review the application with you.",
  },
  {
    q: "When do I get my money?",
    a: "Payments land in your PrimeMarket Pay balance the moment they succeed. From there, move money to your payout account and send it to mobile money instantly — whenever you like.",
  },
  {
    q: "Which payment methods can my customers use?",
    a: "MTN MoMo, Telecel Cash and AT Money, through hosted checkout and payment links on the same account and the same integration. Card and bank checkout are designed but not enabled yet.",
  },
  {
    q: "What do I need to apply?",
    a: "A registered business and a person we can talk to. The application is one short form, and every application is reviewed personally — we confirm your details with you directly.",
  },
];

/**
 * Planned writing, not published articles — do not render these as
 * live posts with read times until the pieces exist.
 */
export const JOURNAL = [
  { tag: "Engineering", title: "Why a timeout is not a failure", read: "Planned" },
  { tag: "Product", title: "A ledger you can defend", read: "Planned" },
  { tag: "Guide", title: "Verifying webhooks against the raw body", read: "Planned" },
];
