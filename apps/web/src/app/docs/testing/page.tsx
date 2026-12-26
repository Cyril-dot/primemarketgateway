import Link from "next/link";
import { H1, H2, H3, P, Pre, Note, Code, Table, Eyebrow, Lead, Pill } from "@/components/docs/DocsChrome";

export const metadata = {
  title: "Testing scenarios",
  description: "Test PrimeMarket Pay with the mock rail: reference triggers for declines, timeouts and pending payments, a full walkthrough, and the go-live checklist.",
};

export default function Testing() {
  return (
    <article>
      <Eyebrow>Going live</Eyebrow>
      <H1>Testing scenarios</H1>
      <Lead>
        Force every failure you will meet in production — decline, timeout, pending,
        duplicate — deterministically, on a local test-mode server with no real money.
        The live API has no mock mode.
      </Lead>
      <P>
        Test mode reproduces the failures you will actually meet, not just the happy path. You
        should not be finding out what a timeout does in production on a Friday. In test mode
        the mock rail answers instead of a real gateway: no money moves and no prompt ever
        reaches a real handset. One honest caveat, stated plainly: the mock rail only loads
        when an API server boots in test mode — the production API at <Code>https://primemarketgateway.onrender.com</Code> 
        boots live, so this whole walkthrough is <strong>local development only</strong>,
        against your own local stack (the <Code>localhost</Code> URLs below are that local
        stack, not PrimeMarket Pay). Verify production with a real GH₵1 payment instead.
      </P>

      <Note tone="info" title="How test mode decides">
        In test mode, the outcome is driven by the <Code>reference</Code> you send. Include one of
        the keywords below anywhere in it and you get that behaviour deterministically, every time.
        Anything else succeeds.
      </Note>

      <H2 id="test-keys">Test keys and test numbers</H2>
      <P>
        Keys are created at Dashboard → Developers once your merchant application is
        approved and your account is active. While the application is pending or under
        review the dashboard — including Developers — is blocked and you wait on the
        pending screen, so test keys cannot be created meanwhile. Test keys look like{" "}
        <Code>sk_test_...</Code> and cannot read or write live data; that boundary is
        enforced in the database. Live keys (<Code>sk_live_...</Code>) are likewise
        issued from Developers after approval.
      </P>
      <Note tone="info" title="There are no magic test MoMo numbers">
        Unlike card gateways, PrimeMarket Pay does not reserve special phone numbers
        that force an outcome. In test mode the <strong>reference string</strong>{" "}
        decides what happens (see Triggers below), and the phone number only needs to
        be a valid-format MoMo number — the examples in these docs use{" "}
        <Code>0244123456</Code>. No prompt ever reaches a real handset in test mode.
      </Note>

      <H2 id="triggers">Triggers</H2>
      <Table
        head={["Put this in reference", "What happens", "Why you should test it"]}
        rows={[
          ["anything else", <span key="a">Succeeds.</span>, "The happy path."],
          [<Code key="b">fail</Code>, <span key="1">Resolves to <Code>failed</Code>.</span>, "Your decline handling and the message you show."],
          [<Code key="c">timeout</Code>, <span key="2">Resolves to <Code>unknown</Code> and stays there.</span>, <strong key="s">The one most integrations get wrong.</strong>],
          [<Code key="d">pending</Code>, <span key="3">Stays <Code>processing</Code>.</span>, "Your waiting state, and that you do not time out too early."],
          [<Code key="e">reject</Code>, <span key="4">Refused at creation with a 402.</span>, "Errors on the create call itself."],
          [<Code key="f">insufficient</Code>, <span key="5"><Code>insufficient_funds</Code>.</span>, "The most common real decline in Ghana."],
        ]}
      />

      <H2 id="walkthrough">A full walkthrough</H2>
      <P>
        Local development only: run the stack locally for this walkthrough — three
        terminals: the API, the ingress that receives gateway callbacks, and the worker
        that drains the queue. Then drive it from a fourth. The mock callback below
        exists only on that local test-mode run; it is not an endpoint on the live API
        and must never be pointed at production.
      </P>

      <H3>1. A payment that succeeds</H3>
      <Pre label="Create the intent — local test-mode stack only">{`REF="order-$(uuidgen | cut -c1-8)"

curl http://localhost:3000/v1/payment_intents \\
  -H "Authorization: Bearer sk_test_..." \\
  -H "Idempotency-Key: $(uuidgen)" \\
  -H "Content-Type: application/json" \\
  -d "{
    \\"amount\\": 25000,
    \\"currency\\": \\"GHS\\",
    \\"method\\": \\"mobile_money\\",
    \\"network\\": \\"MTN\\",
    \\"customer\\": { \\"phone\\": \\"0244123456\\" },
    \\"reference\\": \\"$REF\\"
  }"`}</Pre>

      <P>
        In test mode no real prompt is sent, so simulate the customer approving by posting the
        callback the gateway would have sent.
      </P>

      <Pre label="Simulate the customer approving — local mock callback only">{`curl http://localhost:3001/provider/mock/callback/YOUR_CALLBACK_TOKEN \\
  -H "Content-Type: application/json" \\
  -d "{\\"order_id\\": \\"MOCK-$REF\\", \\"status\\": \\"COMPLETED\\", \\"amount\\": \\"250.00\\"}"`}</Pre>

      <P>
        Your webhook fires within a few seconds. The balance in your dashboard moves by the net
        amount, after fees: on this GH&#8373; 250.00 payment, at default rates the
        customer pays GH&#8373; 257.50 (the 3% customer fee on top) and you are credited
        GH&#8373; 247.50 — 99% of the requested amount, after the 1% collection fee.
        Rates are admin-set and your rate may differ — <Code>GET /v1/rates</Code> on the
        live API returns the current rates. There is no reserve withholding.
      </P>

      <H3>2. A payment that fails</H3>
      <P>
        Same two calls, but with <Code>fail</Code> in the reference. Note what happens: the callback
        still claims <Code>COMPLETED</Code>, and the merchant is still not credited.
      </P>
      <Pre>{`REF="fail-$(uuidgen | cut -c1-8)"
# ... same create, same callback claiming COMPLETED ...
# Result: status is "failed". No ledger entry. No credit.`}</Pre>

      <Note tone="info" title="This is the forged-callback test">
        The callback lied and it did not matter, because we asked the gateway directly and the
        gateway&rsquo;s answer won. That is why someone who guesses your callback URL cannot move
        money. Worth running once so you can see it.
      </Note>

      <H3>3. A payment that goes unknown</H3>
      <Pre>{`REF="timeout-$(uuidgen | cut -c1-8)"`}</Pre>
      <P>
        The intent sits at <Code>unknown</Code>. The poller re-queries on a widening backoff (10s,
        30s, 1m, 5m, 15m, 1h, 3h, 6h, 12h, then hourly). It never resolves in test mode, which is the point: it
        lets you see your own waiting state hold for as long as you like.
      </P>
      <P>
        After 24 hours a real one escalates to manual review and stops polling. To watch that
        without waiting a day, age the row:
      </P>
      <Pre label="SQL">{`UPDATE charges
SET created_at = now() - interval '25 hours', next_poll_at = now()
WHERE status = 'unknown';`}</Pre>

      <H2 id="idempotency">4. Prove you cannot double-charge</H2>
      <P>Send the identical request twice with the same idempotency key.</P>
      <Pre>{`IDEM=$(uuidgen)
# run the same create twice with -H "Idempotency-Key: $IDEM"
# Second response is byte-identical, with idempotent-replay: true
# One charge exists, not two.`}</Pre>
      <P>Then change the amount but keep the key. You get a 409 rather than a surprise charge.</P>

      <H2 id="webhooks">5. Test your webhook handler</H2>
      <P>Three things worth deliberately breaking:</P>
      <Table
        head={["Try this", "Correct behaviour"]}
        rows={[
          ["Send the same event id twice", "Your handler no-ops the second time."],
          ["Tamper with one byte of the body", "Signature check fails, you return 400."],
          ["Replay an event from an hour ago", "Timestamp is outside the 5 minute window, you reject it."],
        ]}
      />

      <H2 id="checkout-page">6. Test the checkout page</H2>
      <P>
        Open the <Code>checkout_url</Code> from a test intent and watch the page, not just
        the API. Drive each state with the reference keywords above and the mock callback
        from §1:
      </P>
      <Table
        head={["Do this", "The page should"]}
        rows={[
          ["Open the checkout link", "Show the merchant name, the amount and the description, then land straight on the consent screen — the registered account name and the total — with no number to type, because the intent already knows it."],
          ["Confirm", "Send the prompt to the phone. Nothing is prompted before you agree."],
          ["Approve via the mock callback", "Show the payment as processing while the prompt is out, then the receipt on success, with a Start new payment button — it stays there until the payer starts a new payment or refreshes."],
          ["Use a fail reference", "Show the failure, offer a retry — and return the same way."],
          ["Use a pending reference", "Stay processing. No second payment, no new prompt."],
          ["Use a timeout reference", "Stay unknown and keep waiting. Never re-charge."],
        ]}
      />
      <P>
        Open the network tab while it polls: the page must not request the intent faster
        than every 5 seconds. And the return rule is absolute — pending or processing
        never redirects, only a recorded failure does; a recorded success stays on
        the receipt with a Start new payment button.
      </P>

      <H2 id="checklist">Before you go live</H2>
      <Table
        head={["Check", "Why"]}
        rows={[
          ["Webhook signature verified against the raw body", "Re-serialised JSON never matches."],
          ["Handler idempotent on event.id", "Delivery is at-least-once."],
          [<span key="a"><Code>unknown</Code> treated as pending, never as failed</span>, "Or you double-charge real people."],
          ["Fulfilment on the webhook, not the browser redirect", "The redirect is not proof of payment."],
          ["Secret key in a secrets manager", "Not in the repo."],
          ["USSD fallback shown to the customer", "Where the rail provides one — prompts do not always arrive."],
          ["Checkout polls no faster than every 5 seconds", "The checkout re-query is throttled to once per 10 seconds per charge; there is no per-key rate limit."],
          ["Checkout returns after 3 seconds with a Return now link, only on a recorded failure; on success it stays on the receipt with a Start new payment button", "Pending or processing never redirects."],
          ["Tested a decline, a timeout and a duplicate", "All three will happen in your first week."],
        ]}
      />

      <P>
        When those pass, try the calls in the{" "}
        <Link href="/docs/payments" className="font-semibold text-[#0A7C42] hover:text-[#D92D20] hover:underline">Payments reference</Link>{" "}
        against your own account on the live API (<Code>https://primemarketgateway.onrender.com/v1</Code>).
      </P>

      <H2 id="live-test">Verify production with a real GH₵1</H2>
      <P>
        Test mode proves your code; it cannot prove the live gateway. Before you call a deploy
        done, run one real GH₵1 payment with a live key against 
        <Code>https://primemarketgateway.onrender.com/v1</Code>: create the intent, open the{" "}
        <Code>checkout_url</Code>, confirm on the consent screen, approve the prompt on the
        phone with your MoMo PIN, and watch it settle. A payment approved on the handset
        credits the merchant in about 5–7 seconds with the page open, within 15–20 seconds
        with it closed. Confirm the live build first with <Code>GET /version</Code> — it
        answers the commit the API is running.
      </P>
    </article>
  );
}
