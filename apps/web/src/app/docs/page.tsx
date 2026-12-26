import type { Metadata } from "next";
import Link from "next/link";
import {
  Code,
  CodeTabs,
  DocCard,
  Eyebrow,
  H2,
  Lead,
  Note,
  P,
  Pill,
  Pre,
  Steps,
  Table,
} from "@/components/docs/DocsChrome";

export const metadata: Metadata = {
  title: { absolute: "Introduction — PrimeMarket Pay Docs" },
  description:
    "Take your first PrimeMarket Pay payment: create a payment intent, send the customer to checkout, and confirm with a signed webhook.",
};

const CURL_CREATE = `curl https://primemarketgateway.onrender.com/v1/payment_intents \\
  -H "Authorization: Bearer <redacted>" \\
  -H "Idempotency-Key: $(uuidgen)" \\
  -H "Content-Type: application/json" \\
  -d '{
    "amount": 25000,
    "currency": "GHS",
    "method": "mobile_money",
    "network": "MTN",
    "customer": { "phone": "0244123456" },
    "reference": "order-4471"
  }'`;

const NODE_CREATE = `// Server-side only — the secret key never ships to a browser.
const res = await fetch("https://primemarketgateway.onrender.com/v1/payment_intents", {
  method: "POST",
  headers: {
    Authorization: \`Bearer \${process.env.PRIMEMARKETPAY_SECRET_KEY}\`,
    "Idempotency-Key": crypto.randomUUID(),
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    amount: 25000, // pesewas — GH₵250.00
    currency: "GHS",
    method: "mobile_money",
    network: "MTN",
    customer: { phone: "0244123456" },
    reference: "order-4471",
  }),
});

const intent = await res.json();
// Send the customer to intent.checkout_url (the ?cs= is part of it).
// Fulfil on the webhook, never on the browser coming back.`;

export default function DocsIntro() {
  return (
    <article>
      {/* ---- hero ---- */}
      <section className="relative overflow-hidden rounded-[28px] bg-[#052E22] px-5 py-9 text-white sm:px-9 sm:py-12">
        <div aria-hidden className="bg-dotgrid absolute inset-0 opacity-50" />
        <div
          aria-hidden
          className="absolute -right-24 -top-24 h-64 w-64 rounded-full bg-[#0A7C42]/40 blur-3xl"
        />
        <div
          aria-hidden
          className="absolute -bottom-32 left-1/3 h-56 w-56 rounded-full bg-[#D92D20]/25 blur-3xl"
        />
        <div className="relative">
          <p className="type-mono flex items-center gap-2 text-[0.68rem] font-semibold uppercase tracking-[0.2em] text-[#6CE9A6]">
            <span aria-hidden className="h-[2px] w-8 rounded-full bg-[#D92D20]" />
            Developer documentation · API v1
          </p>
          <h1 className="type-display mt-4 max-w-[16ch] text-[2.3rem] leading-[1.05] sm:text-[3.1rem]">
            PrimeMarket Pay API
          </h1>
          <p className="mt-4 max-w-[58ch] text-[1.02rem] leading-[1.65] text-white/78">
            Accept mobile money, card and bank payments in Ghana through one
            integration — create an intent, send the customer to checkout, and
            confirm on a signed webhook.
            Amounts in pesewas, idempotent by default, and a timeout is never treated
            as a failure.
          </p>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link
              href="#quickstart"
              className="inline-flex items-center gap-2 rounded-full bg-[#D92D20] px-5 py-3 text-[0.92rem] font-bold text-white shadow-[0_14px_32px_-12px_rgba(217,45,32,0.9)] transition hover:bg-[#b42318] active:scale-[0.98]"
            >
              Start the quickstart
            </Link>
            <Link
              href="/dashboard/developers"
              className="inline-flex items-center gap-2 rounded-full border border-white/30 px-5 py-3 text-[0.92rem] font-bold text-white transition hover:border-white/70 hover:bg-white/10 active:scale-[0.98]"
            >
              Get your API keys
            </Link>
            <a
              href="/primemarket-pay-integration-guide.pdf"
              download
              className="inline-flex items-center gap-2 rounded-full border border-white/30 px-5 py-3 text-[0.92rem] font-bold text-white transition hover:border-white/70 hover:bg-white/10 active:scale-[0.98]"
            >
              Download integration guide (PDF)
            </a>
            <a
              href="/primemarket-pay-integration-guide.md"
              download
              className="inline-flex items-center gap-2 rounded-full border border-white/30 px-5 py-3 text-[0.92rem] font-bold text-white transition hover:border-white/70 hover:bg-white/10 active:scale-[0.98]"
            >
              Markdown
            </a>
          </div>
          <dl className="mt-9 grid grid-cols-2 gap-px overflow-hidden rounded-2xl bg-white/12 ring-1 ring-white/12 sm:grid-cols-4">
            {[
              ["Base path", "/v1"],
              ["Gateway", "Paystack"],
              ["Networks", "MTN · Telecel · AT"],
              ["Amounts", "Pesewas, integers"],
            ].map(([k, v]) => (
              <div key={k} className="bg-[#052E22]/85 px-4 py-3.5">
                <dt className="type-mono text-[0.62rem] uppercase tracking-[0.14em] text-white/55">{k}</dt>
                <dd className="mt-1 text-[0.92rem] font-bold">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <div className="mt-9">
        <Lead>
          The live API base URL is <Code>https://primemarketgateway.onrender.com/v1</Code>; hosted checkout lives on 
        <Code>https://primemarketgateway-murex.vercel.app</Code>. Paystack is the only
          gateway: Ghana mobile money runs by direct prompt on MTN, Telecel and AT, and
          card and Ghana bank transfer run through Paystack hosted checkout when the
          admin enables those methods. A method that is not configured stays disabled —
          no other gateway is ever substituted. A customer pays through a PrimeMarket
          Pay checkout page; the money settles into your PrimeMarket Pay
          balance. Payouts are next day and need admin authorization: today&apos;s
          collections open tomorrow, then you request a payout to your own account.
        </Lead>
        <P>
          Every method is <strong>admin-enabled</strong>: until Paystack is
          selected for the method, its keys are saved, and its toggle is on, checkout
          shows the honest not-enabled state and the API refuses plainly. No other
          gateway is substituted. Raw card or bank details are never collected on
          PrimeMarket Pay pages; the customer enters them on the secure hosted page.
        </P>
        <P>
          Fees are <strong>admin-set rates with defaults</strong>: a customer fee paid by
          your customer on top of each payment — set per merchant, platform default 3% —
          a withdrawal commission (default 5%), and a payout platform fee on automatic
          withdrawals (default 2%). There is no deduction at settlement: you are credited
          the full amount you asked for (GH₵100 asked at the default rate prompts GH₵103
          and credits GH₵100; at a custom 5% it prompts GH₵105 and still credits GH₵100).
          Worked examples in these docs are computed at default rates; your merchant&apos;s
          rate may differ — <Code>GET /v1/rates</Code> (public, no key) returns the
          current platform rates.
        </P>
      </div>

      <Note tone="warn" title="Read this before anything else">
        Amounts are <strong>integers in pesewas</strong>. GH&#8373; 250.00 is <Code>25000</Code>,
        never <Code>250.00</Code>. Sending a decimal returns a 400. This is the single most common
        integration mistake, and getting it wrong by a factor of 100 is not a mistake you want to
        make with real money.
      </Note>

      {/* ---- product cards ---- */}
      <H2 id="products">What you can build</H2>
      <div className="my-6 grid gap-4 sm:grid-cols-2">
        <DocCard
          icon="checkout"
          title="Checkout"
          body="Hosted checkout with a consent screen and a direct MoMo prompt, plus secure hosted card/bank when the admin enables those methods. Nothing is prompted before the customer confirms."
          href="/docs/payments#checkout"
          cta="Checkout reference"
        />
        <DocCard
          icon="links"
          title="Payment Links"
          body="Create shareable payment links from the dashboard and send them anywhere. Customers pay by mobile money on the same checkout flow — no code required."
          href="/dashboard/payment-links"
          cta="Open payment links"
        />
        <DocCard
          icon="payouts"
          title="Payouts"
          body="Move settled balance into your payout account, then request a payout to mobile money. Payouts are next day and need admin authorization before any transfer."
          href="/docs/payments#payouts"
          cta="How payouts work"
        />
        <DocCard
          icon="webhooks"
          title="Webhooks"
          body="Signed events for succeeded and failed payments, HMAC verification against the raw body, and retries across roughly two days. Fulfil here, not on redirect."
          href="/docs/webhooks"
          cta="Webhook guide"
        />
        <DocCard
          icon="keys"
          title="API keys"
          body="Publishable keys for the browser, secret keys for your server — issued from Dashboard → Developers once your merchant application is approved. Idempotency-Key on every charge creation."
          href="/docs/authentication"
          cta="Authentication"
        />
        <DocCard
          icon="flask"
          title="Testing"
          body="Mock test mode driven by your reference string — local test-mode server only, never on the live API: force a decline, a timeout, a pending payment before real money is involved."
          href="/docs/testing"
          cta="Testing scenarios"
          badge="Start here"
        />
      </div>

      {/* ---- quickstart ---- */}
      <Eyebrow>Quickstart</Eyebrow>
      <H2 id="quickstart">Take a payment in five minutes</H2>
      <Steps
        steps={[
          {
            title: "Sign up, get approved, copy your secret key",
            body: (
              <>
                While your merchant application is pending or under review the dashboard —
                including Developers — is blocked and you wait on the pending screen; keys
                cannot be created meanwhile. Once your application is approved and your
                account is active, create your key at Dashboard → Developers.
              </>
            ),
          },
          {
            title: "Create a payment intent from your server",
            body: (
              <>
                One POST with an <Code>Idempotency-Key</Code>. The payment is only{" "}
                <em>created</em> — nothing has been asked of the customer yet, and the
                gateway has not been called.
              </>
            ),
          },
          {
            title: "Send the customer to checkout_url",
            body: (
              <>
                The <Code>?cs=</Code> client secret is part of the URL. The checkout
                verifies the number, lands on the consent screen, and one Confirm tap
                sends the prompt to their handset.
              </>
            ),
          },
          {
            title: "Fulfil on the webhook",
            body: (
              <>
                Verify the signature, check the status is <Code>succeeded</Code>, then
                ship. The browser coming back is never proof of payment.
              </>
            ),
          },
        ]}
      />

      <CodeTabs
        label="1 · Create a payment intent"
        tabs={[
          { label: "cURL", code: CURL_CREATE },
          { label: "Node", code: NODE_CREATE },
        ]}
      />

      <Pre label="Response · 201 Created">{`{
  "id": "pi_01HXYZ",
  "status": "created",
  "amount": 25750,
  "merchant_amount": 25000,
  "fee_charged_to_customer": 750,
  "currency": "GHS",
  "reference": "order-4471",
  "next_action": null,
  "client_secret": "cs_...",
  "checkout_url": "https://primemarketgateway-murex.vercel.app/checkout/pi_01HXYZ?cs=cs_..."
}`}</Pre>

      <P>
        <Code>amount</Code> is the total the customer will pay (your <Code>25000</Code> plus
        the customer fee — 3% at the platform default rate, so <Code>25750</Code> here;
        the % is set per merchant and yours may differ — <Code>GET /v1/rates</Code>);
        <Code>merchant_amount</Code> is the amount you requested, credited to your balance
        in full when the payment settles. Send the customer
        to <Code>checkout_url</Code> — the <Code>?cs=</Code> client secret in it is part of
        the URL. On the checkout page the customer checks the number, network, amount and total on the consent screen. One Confirm tap
        sends the prompt to their handset, and the customer approves it with their
        MoMo PIN — the intent is <Code>processing</Code> while the prompt is out. Nothing
        is prompted before the customer confirms. After a recorded failure the checkout
        returns the customer to your{" "}
        <Code>return_url</Code> after 3 seconds, with a Return now link. After a
        recorded success it stays on the receipt, with a Start new payment button —
        the customer leaves by that button, or by refreshing, which starts a fresh
        payment. You find out through a webhook, not through the browser coming back.
      </P>

      {/* ---- lifecycle ---- */}
      <H2 id="model">How a payment moves</H2>
      <Table
        head={["Stage", "What it means", "What you do"]}
        rows={[
          [<Pill key="1">created</Pill>, "We have the intent, nothing has been asked of the customer, and Paystack has not been called yet.", "Nothing — send the customer to checkout_url."],
          [<Pill key="2" tone="amber">requires_action</Pill>, "The customer needs to approve a prompt or complete a hosted checkout. For MoMo, create returns created with no next_action; this is set once the prompt is sent.", <span key="a">Send them to <Code>checkout_url</Code> — the checkout page reads <Code>next_action</Code> and branches.</span>],
          [<Pill key="3" tone="amber">processing</Pill>, "In flight at Paystack.", "Wait."],
          [<Pill key="4" tone="green">succeeded</Pill>, "Money moved. Confirmed by us, not just claimed by a callback.", "Ship the goods."],
          [<Pill key="5" tone="red">failed</Pill>, "Terminal. The customer declined, had no funds, or the number was wrong.", "Show the reason and let them retry."],
          [<Pill key="6" tone="dark">unknown</Pill>, "Paystack went quiet. The customer may or may not have been debited.", <span key="b">Treat as pending. <strong>Never re-charge.</strong></span>],
        ]}
      />

      <Note tone="danger" title="The one that catches people">
        <Code>unknown</Code> is not a failure. It means we asked Paystack to move money and never
        got a clear answer. We poll until we know, which is usually seconds and occasionally hours.
        If you treat it as failed and ask the customer to pay again, you will double-debit real
        people.
      </Note>

      {/* ---- version ---- */}
      <H2 id="version">Check the live build</H2>
      <P>
        <Code>GET /version</Code> is public, no key, and answers the commit the live API
        is running — <Code>{"{ \"status\": \"ok\", \"commit\": \"...\", \"mode\": \"live\", \"checkoutRecheck\": \"enabled\", \"degraded\": false }"}</Code>.
        Use it to confirm a deploy landed before you test against it.{" "}
        <Code>checkoutRecheck: enabled</Code> means the checkout page re-queries the
        Paystack itself when a payment is open (instant credit);{" "}
        <Code>degraded: true</Code> means that check failed to load — treat it as a
        failed deploy check. Note: this is at the API root, not under{" "}
        <Code>/v1</Code>.
      </P>
      <Pre label="Version check">{`curl https://primemarketgateway.onrender.com/version

{ "status": "ok", "commit": "...", "mode": "live",
  "checkoutRecheck": "enabled", "degraded": false }`}</Pre>
      <P>
        The API itself is versioned in the path — everything in this reference lives
        under <Code>/v1</Code>. There is no published changelog yet;{" "}
        <Code>GET /version</Code> is the source of truth for what is actually deployed,
        and this documentation describes the <Code>/v1</Code> surface as documented in
        the repository.
      </P>

      {/* ---- next ---- */}
      <H2 id="next">Where to go next</H2>
      <Table
        head={["Page", "What is there"]}
        rows={[
          [<Link key="a" href="/docs/authentication" className="font-semibold text-[#0A7C42] hover:text-[#D92D20] hover:underline">Authentication</Link>, "Keys, idempotency, and what belongs on a server."],
          [<Link key="b" href="/docs/payments" className="font-semibold text-[#0A7C42] hover:text-[#D92D20] hover:underline">Payments</Link>, "Full endpoint reference with every field."],
          [<Link key="c" href="/docs/webhooks" className="font-semibold text-[#0A7C42] hover:text-[#D92D20] hover:underline">Webhooks</Link>, "Signature verification, retries, and being idempotent."],
          [<Link key="d" href="/docs/errors" className="font-semibold text-[#0A7C42] hover:text-[#D92D20] hover:underline">Errors</Link>, "Every code, what caused it, and what to tell the customer."],
          [<Link key="e" href="/docs/testing" className="font-semibold text-[#0A7C42] hover:text-[#D92D20] hover:underline">Testing scenarios</Link>, "How to trigger a decline, a timeout, an amount mismatch."],
        ]}
      />
    </article>
  );
}
