import type { Metadata } from "next";
import { H1, H2, H3, P, Pre, Note, Code, Table, Endpoint, Eyebrow, Lead, CodeTabs, Pill } from "@/components/docs/DocsChrome";

export const metadata: Metadata = {
  title: "Webhooks",
  description: "PrimeMarket Pay webhook events, HMAC signature verification, idempotent handling, and the retry schedule.",
};

export default function Webhooks() {
  return (
    <article>
      <Eyebrow>Core</Eyebrow>
      <H1>Webhooks</H1>
      <Lead>
        We tell your server the moment a payment succeeds or fails — signed, retried,
        and safe to receive twice. Fulfil orders here, never on the browser redirect.
      </Lead>
      <P>
        Register an HTTPS endpoint in the dashboard. You get a signing secret (<Code>whsec_...</Code>)
        shown once. Every event we send is signed with it. You can also register by API key:
        <Code>POST /v1/webhook_endpoints</Code> with <Code>{"{ url, events }"}</Code> returns the
        same <Code>whsec_...</Code> secret, shown once. In the dashboard (Developers → Webhooks)
        you can also rotate a secret (<Code>POST /v1/me/webhooks/{"{id}"}/rotate</Code> — the new
        secret is active immediately, so deploy it before the next event) or disable an
        endpoint (<Code>DELETE /v1/me/webhooks/{"{id}"}</Code>).
      </P>

      <H2 id="endpoints">Manage endpoints</H2>
      <Table
        head={["Endpoint", "What it does"]}
        rows={[
          [<span key="a"><Pill tone="red">POST</Pill> <Code>/v1/webhook_endpoints</Code></span>, <span key="1">Register an endpoint by API key with <Code>{"{ url, events }"}</Code>. Returns the <Code>whsec_...</Code> signing secret, shown once.</span>],
          [<span key="b"><Pill tone="red">POST</Pill> <Code>{"/v1/me/webhooks/{id}/rotate"}</Code></span>, "Rotate a secret from the dashboard (Developers → Webhooks). The new secret is active immediately — deploy it before the next event."],
          [<span key="c"><Pill tone="dark">DELETE</Pill> <Code>{"/v1/me/webhooks/{id}"}</Code></span>, "Disable an endpoint."],
        ]}
      />

      <H2 id="payload">What arrives</H2>
      <Pre label="What arrives">{`POST https://yourshop.com/hooks/primemarketpay
x-primemarketpay-signature: t=1754049600,v1=5f3c9a...
x-primemarketpay-event-type: payment_intent.succeeded
x-primemarketpay-delivery-id: 9f2c1a77-...
Content-Type: application/json

{
  "id": "evt_01HXYZ",
  "type": "payment_intent.succeeded",
  "sequence": 1,
  "created_at": "2026-08-02T12:44:12Z",
  "data": {
    "intent_id": "pi_01HXYZ",
    "amount": 25000,
    "currency": "GHS",
    "reference": "order-4471",
    "status": "succeeded"
  }
}`}</Pre>

      <Table
        head={["Header", "Meaning"]}
        rows={[
          [<Code key="a">x-primemarketpay-signature</Code>, <span key="1"><Code>t=&lt;unix seconds&gt;,v1=&lt;hex HMAC-SHA256&gt;</Code> over <Code>{"{t}.{raw body}"}</Code>, keyed with your <Code>whsec_...</Code> secret.</span>],
          [<Code key="b">x-primemarketpay-event-type</Code>, "The event type, e.g. payment_intent.succeeded. The same value is in the body's type field."],
          [<Code key="c">x-primemarketpay-delivery-id</Code>, "One delivery attempt's id. The event's own id in the body is what you deduplicate on."],
          [<Code key="d">Content-Type</Code>, <Code key="2">application/json</Code>],
        ]}
      />
      <P>
        <Code>data.amount</Code> is the amount you asked for — the figure to settle against.
        When the customer was charged more than that (the customer fee on top — 3% at the
        default rate; rates are admin-set, see <Code>GET /v1/rates</Code>), the event also
        carries <Code>amount_charged</Code> and <Code>customer_fee</Code> with the grossed
        total and the fee.
      </P>

      <H2 id="verify">Verify before you trust</H2>
      <P>
        Anyone can POST to your endpoint. The signature is what separates our event from someone
        else&rsquo;s.
      </P>

      <CodeTabs
        label="Verify the signature"
        tabs={[
          {
            label: "Node",
            code: `import crypto from 'node:crypto';

function verify(rawBody, header, secret) {
  const parts = Object.fromEntries(
    header.split(',').map(p => p.split('='))
  );

  // 1. Reject anything old. Without this, a captured event
  //    can be replayed forever, and the signature stays valid
  //    because it always was.
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(parts.t));
  if (age > 300) return false;

  // 2. Sign the RAW bytes. If you JSON.parse first and
  //    re-stringify, key order and whitespace change and this
  //    will never match.
  const expected = crypto
    .createHmac('sha256', secret)
    .update(\`\${parts.t}.\${rawBody}\`)
    .digest('hex');

  // 3. Constant time. \`===\` on a signature leaks it a byte
  //    at a time through response timing.
  return crypto.timingSafeEqual(
    Buffer.from(expected),
    Buffer.from(parts.v1)
  );
}`,
          },
          {
            label: "Python",
            code: `import hashlib, hmac, time

def verify(raw_body: bytes, header: str, secret: str) -> bool:
    parts = dict(p.split("=", 1) for p in header.split(","))

    # 1. Reject anything old — a captured event must not
    #    replay forever.
    if abs(int(time.time()) - int(parts["t"])) > 300:
        return False

    # 2. Sign the RAW bytes, exactly as received.
    expected = hmac.new(
        secret.encode(),
        f"{parts['t']}.".encode() + raw_body,
        hashlib.sha256,
    ).hexdigest()

    # 3. Constant-time comparison.
    return hmac.compare_digest(expected, parts["v1"])`,
          },
        ]}
      />

      <Note tone="danger" title="Use the raw body">
        This is the single most common webhook bug. Express with <Code>express.json()</Code> gives
        you a parsed object, and re-serialising it produces different bytes. Capture the raw body
        first: <Code>{`express.raw({ type: 'application/json' })`}</Code>.
      </Note>

      <H2 id="idempotent">Be idempotent</H2>
      <P>
        Delivery is at-least-once. You <em>will</em> receive the same event twice: on our retry, on a
        network blip, on your own 500 that actually succeeded. Key on <Code>event.id</Code> + <Code>event.type</Code> together (the id is deterministic per charge, so id alone can suppress a later different terminal event) and no-op if you have seen that pair.
      </P>

      <Pre>{`if (await seen(event.id)) return res.sendStatus(200);
await markSeen(event.id);
await fulfilOrder(event.data.reference);`}</Pre>

      <H3>Ordering is not guaranteed</H3>
      <P>
        Do not order by <Code>sequence</Code> — it is currently always 1. Dedupe on
        id + type, and treat a terminal status you already recorded as final.
      </P>

      <H2 id="retries">Retries</H2>
      <P>
        Any non-2xx, or anything slower than 10 seconds, counts as a failure. We retry on this
        schedule, then dead-letter.
      </P>
      <Pre>{`10s -> 1m -> 5m -> 30m -> 2h -> 6h -> 12h -> 24h -> dead letter`}</Pre>
      <P>
        Roughly two days of attempts. Long enough that a handler broken on Friday evening still
        receives the weekend&rsquo;s payments on Monday.
      </P>

      <Note tone="warn" title="Return 200 fast, then do the work">
        A handler that writes to three tables and calls two APIs before responding will time out
        under load and land in the retry queue for work it already completed. Acknowledge first,
        process after.
      </Note>

      <H2 id="events">Events</H2>
      <Table
        head={["Event", "When"]}
        rows={[
          [<Code key="a">payment_intent.succeeded</Code>, "Money moved and the ledger is written. Safe to ship goods."],
          [<Code key="b">payment_intent.failed</Code>, "Terminal. The customer declined, had no funds, or the number was wrong."],
        ]}
      />
      <P>
        These are the only two events emitted today — there is no{" "}
        <Code>payment_intent.processing</Code> and no payout event. Check a withdrawal&apos;s
        status with <Code>GET /v1/me/payouts</Code> instead.
      </P>

      <Note tone="info" title="Local testing (local development only)">
        The live API cannot deliver webhooks to your machine. For local development only,
        expose your handler with <Code>ngrok http 4000</Code> or{" "}
        <Code>cloudflared tunnel</Code> and register the public HTTPS URL. A local
        test-mode server also accepts an <Code>http://localhost</Code> webhook URL
        directly; live endpoints must be HTTPS.
      </Note>
    </article>
  );
}
