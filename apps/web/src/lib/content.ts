/**
 * Marketing copy in one place — PrimeMarket Pay (red #D92D20 +
 * deep green #052E22 / green #0A7C42, Sora + Inter + JetBrains Mono).
 *
 * Truth rules for anything rendered from this file:
 * - No invented metrics. Publishing made-up numbers on a payments
 *   site is the kind of thing a regulator reads back to you.
 * - Paystack is the only gateway. Ghana mobile money is a direct
 *   push; card and bank run through Paystack hosted checkout when
 *   the admin has enabled them — copy must say so wherever it
 *   mentions them. A method that is not configured stays disabled;
 *   no other gateway is ever substituted.
 * - Fees: a per-merchant customer fee paid on top (platform
 *   default 3%; the merchant is credited the full amount asked
 *   for, no deduction at settlement) and a 5% withdrawal
 *   commission.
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
    body: "Every cedi is two postings that must balance, enforced by the database rather than by hope. Append-only, so mistakes are corrected with reversing entries and never edits.",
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
    body: "The checkout page shows the number, network and total on a consent screen. One Confirm tap sends the MoMo prompt straight to the customer's phone — nothing is prompted before the customer agrees.",
  },
];

export const NETWORKS = [
  { name: "MTN MoMo", detail: "Direct prompt", country: "GH" },
  { name: "Telecel Cash", detail: "Direct prompt", country: "GH" },
  { name: "AirtelTigo Money", detail: "Direct prompt", country: "GH" },
  { name: "Bank transfer", detail: "Paystack hosted checkout", country: "GH" },
  { name: "Visa, Mastercard", detail: "Paystack hosted checkout", country: "GH" },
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
    body: "Live keys and hosted MoMo checkout once approved. API keys are issued once your application is approved.",
  },
];

/**
 * THE FEE MODEL (admin-set rates, defaults 3% customer /
 * 5% withdrawal / 2% payout platform; displays read
 * GET /v1/rates, this file only carries default examples).
 *
 * Deposits carry a customer fee paid by the CUSTOMER on top of
 * the payment — at the 3% platform default a GH₵ 100 payment
 * prompts for GH₵ 103.00 and the merchant is credited the full
 * GH₵ 100.00, with no deduction at settlement. The % is set per
 * merchant: a custom 5% prompts GH₵ 105.00, still GH₵ 100.00
 * credited. The PrimeMarket Pay commission (5% standard) is
 * charged on PAYOUTS.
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
      note: "Paid by your customer on top of the payment, at your merchant's % (platform default 3%) — a GH₵ 100 payment prompts for GH₵ 103.00 and the full GH₵ 100.00 is credited to you. At a custom 5% the prompt is GH₵ 105.00; you still receive GH₵ 100.00.",
    },
    {
      label: "PrimeMarket Pay commission",
      rate: "5%",
      note: "Charged on withdrawals only: the ledger, the routing, the reconciliation — and a person when you need one. Standard rate; yours is confirmed with you when you apply.",
    },
  ],
  example: {
    // A GH₵ 1,000 deposit at the default rates: the customer pays
    // GH₵ 1,030.00 (the 3% customer fee is theirs, on top), the
    // full GH₵ 1,000.00 is credited, and a payout of that
    // GH₵ 1,000.00 carries the 5% commission (GH₵ 50.00) —
    // GH₵ 950.00 received.
    collected: "GH\u20B5 1,030.00",
    customerFee: "GH\u20B5 30.00",
    withdrawn: "GH\u20B5 1,000.00",
    withdrawalFee: "GH\u20B5 50.00",
    received: "GH\u20B5 950.00",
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
    a: "Payments land in your PrimeMarket Pay balance the moment they succeed. Payouts are next day and need admin authorization: today's collections open tomorrow, then you request a payout to mobile money from your payout account.",
  },
  {
    q: "Which payment methods can my customers use?",
    a: "MTN MoMo, Telecel Cash and AT Money by direct prompt, plus card and bank through Paystack hosted checkout when enabled — all on the same account and the same integration.",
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
