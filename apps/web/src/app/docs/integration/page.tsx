import type { Metadata } from "next";
import Link from "next/link";
import { H1, H2, H3, P, Pre, Note, Code, Table, Endpoint, Eyebrow, Lead, Steps } from "@/components/docs/DocsChrome";

export const metadata: Metadata = {
  title: "Integration guide",
  description:
    "Integrate PrimeMarket Pay in order: test your key, create a payment intent, send the direct MoMo prompt, handle the first-time SMS OTP, confirm by webhook or polling, payouts next day with admin authorization.",
};

const NODE_SAMPLE = `// PrimeMarket Pay — direct MoMo deposit, end to end (Node 18+).
// Server-side only: the secret key never reaches the browser.
const API = "https://primemarketgateway.onrender.com";
const KEY = process.env.PRIMEMARKETPAY_SECRET_KEY; // sk_live_... or sk_test_...

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message ?? \`HTTP \${res.status}\`);
  return body;
}

// 1. Test the key before you build anything on it.
const account = await api("/v1/account", {
  headers: { authorization: \`Bearer \${KEY}\` },
});
console.log("key ok", account.merchant_id, account.mode);

// 2. Create the intent. Amount is pesewas: GH₵100.00 = 10000.
//    Idempotency-Key is required — replaying it never double-charges.
const reference = "order-" + Date.now();
const intent = await api("/v1/payment_intents", {
  method: "POST",
  headers: {
    authorization: \`Bearer \${KEY}\`,
    "idempotency-key": reference,
  },
  body: JSON.stringify({
    amount: 10000,
    currency: "GHS",
    reference,
    method: "mobile_money",
    network: "MTN", // MTN | TELECEL | AIRTELTIGO
    customer: { phone: "0244123456", email: "ama@gmail.com" },
    description: "Order payment",
  }),
});
// intent.amount          = 10300  (customer total, fee on top)
// intent.merchant_amount = 10000  (what you asked for)
// intent.client_secret   = "cs_..." (browser-safe, one intent)

// 3. Customer confirms amount + number on YOUR page, then you
//    send the direct prompt. No hosted page, no redirect.
const prompt = await api(
  \`/v1/checkout/\${intent.id}/momo?cs=\${intent.client_secret}\`,
  {
    method: "POST",
    body: JSON.stringify({ phone: "0244123456", network: "MTN" }),
  },
);

// 4. FIRST-TIME OTP: on a number's first payment Paystack texts
//    an SMS code instead of showing the PIN prompt. Your UI MUST
//    collect that code and validate it — only then does the PIN
//    prompt land. Never ask for the MoMo PIN itself.
if (prompt.next_action?.type === "submit_otp") {
  const code = await askCustomerForSmsCode(); // your OTP box
  const validated = await api(
    \`/v1/checkout/\${intent.id}/validate?cs=\${intent.client_secret}\`,
    { method: "POST", body: JSON.stringify({ otp: code }) },
  );
  // validated.next_action.type is now "await_prompt" (PIN prompt
  // is out) or "submit_otp" again if Paystack sent a fresh code.
}

// 5. Confirm. Webhook is the real signal (see handler below);
//    polling is the fallback while the customer waits.
for (let i = 0; i < 60; i++) {
  const check = await api(
    \`/v1/checkout/\${intent.id}?cs=\${intent.client_secret}\`,
  );
  if (check.status === "succeeded") {
    // Credit the wallet ONCE, keyed on reference.
    await creditWalletOnce(reference, intent.merchant_amount);
    break;
  }
  if (check.status === "failed") throw new Error("Payment failed");
  await new Promise((r) => setTimeout(r, 5000)); // created /
  // requires_action / processing = still waiting, keep polling
}`;

const WEBHOOK_SAMPLE = `// Webhook handler — Express with the RAW body captured first.
import crypto from "node:crypto";
import express from "express";

const app = express();
app.post(
  "/hooks/primemarketpay",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const header = req.headers["x-primemarketpay-signature"] ?? "";
    const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
    const age = Math.abs(Math.floor(Date.now() / 1000) - Number(parts.t));
    const expected = crypto
      .createHmac("sha256", process.env.PRIMEMARKETPAY_WEBHOOK_SECRET)
      .update(\`\${parts.t}.\${req.body}\`) // raw bytes, never re-stringified JSON
      .digest("hex");
    const valid =
      age <= 300 &&
      parts.v1 &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
    if (!valid) return res.sendStatus(401);

    const event = JSON.parse(req.body.toString());
    res.sendStatus(200); // acknowledge fast, then do the work

    // At-least-once delivery: the same event WILL arrive twice.
    if (await seenEvent(event.id + ":" + event.type)) return;
    await markEventSeen(event.id + ":" + event.type);

    if (event.type === "payment_intent.succeeded") {
      // event.data.amount is merchant_amount (your requested
      // figure), never the grossed customer total.
      await creditWalletOnce(event.data.reference, event.data.amount);
    }
  },
);`;

export default function Integration() {
  return (
    <article>
      <Eyebrow>Getting started</Eyebrow>
      <H1>Integration guide</H1>
      <Lead>
        The whole contract, in order. Follow these steps exactly and the payment
        works — including the SMS OTP on a customer&apos;s first payment, which is
        the step most integrations miss.
      </Lead>

      <div className="my-6 flex flex-wrap gap-3">
        <a
          href="/primemarket-pay-integration-guide.pdf"
          download
          className="inline-flex items-center gap-2 rounded-full bg-[#D92D20] px-5 py-3 text-[0.92rem] font-bold text-white transition hover:bg-[#b42318] active:scale-[0.98]"
        >
          Download integration guide (PDF)
        </a>
        <a
          href="/primemarket-pay-integration-guide.md"
          download
          className="inline-flex items-center gap-2 rounded-full border border-[#052E22]/25 px-5 py-3 text-[0.92rem] font-bold text-[#052E22] transition hover:border-[#052E22] active:scale-[0.98]"
        >
          Download as Markdown
        </a>
        <a
          href="/docs/primemarketpay-postman-collection.json"
          download
          className="inline-flex items-center gap-2 rounded-full border border-[#052E22]/25 px-5 py-3 text-[0.92rem] font-bold text-[#052E22] transition hover:border-[#052E22] active:scale-[0.98]"
        >
          Postman collection
        </a>
      </div>

      <Note tone="info" title="Try it live first">
        The <Link href="/preview" className="font-semibold underline">live preview</Link>{" "}
        runs this exact flow in your browser: paste your merchant key, test the
        connection, pay GH₵5 to your own number, enter the SMS code if asked,
        approve the PIN prompt, watch confirmation. If the preview works, your
        integration will too — it calls the same endpoints in the same order.
      </Note>

      <H2 id="base">Base URL, keys, auth</H2>
      <Table
        head={["Thing", "Value"]}
        rows={[
          ["Live API base", <Code key="a">https://primemarketgateway.onrender.com/v1</Code>],
          ["Hosted checkout", <Code key="b">https://primemarketgateway-murex.vercel.app/checkout/{"{id}"}?cs={"{"}client_secret{"}"}</Code>],
          ["Secret key", <span key="c"><Code>sk_live_…</Code> / <Code>sk_test_…</Code> — server-side only, creates payments</span>],
          ["Publishable key", <span key="d"><Code>pk_live_…</Code> / <Code>pk_test_…</Code> — read-only</span>],
          ["Auth header", <Code key="e">Authorization: Bearer sk_live_…</Code>],
          ["Client secret", <span key="f"><Code>cs_…</Code> per intent, browser-safe, authorizes checkout calls for that one payment</span>],
        ]}
      />
      <P>
        Keys come from Dashboard → Developers once your merchant application is
        approved. The live API boots in live mode — there is no mock behaviour on
        the live URL, and a test key against it is refused by mode. There are no{" "}
        <Code>/v1/transactions</Code>, <Code>/v1/collections</Code>,{" "}
        <Code>/v1/collect</Code>, <Code>/v1/momo</Code> or <Code>/v1/pay</Code>{" "}
        endpoints; collections are <Code>/v1/payment_intents</Code> and nothing else.
      </P>

      <H2 id="step1">Step 1 — Test your key</H2>
      <Endpoint method="GET" path="/v1/account" auth="Secret or publishable key" />
      <Pre label="200 OK">{`{ "merchant_id": "mch_...", "mode": "live" }`}</Pre>
      <P>
        Do this first in every integration and in your health checks. A{" "}
        <Code>401</Code> here means the key is wrong, revoked, or the wrong mode —
        fix that before debugging payments.
      </P>

      <H2 id="step2">Step 2 — Create the payment intent</H2>
      <Endpoint method="POST" path="/v1/payment_intents" auth="Secret key + Idempotency-Key" />
      <Table
        head={["Field", "Required", "Notes"]}
        rows={[
          [<Code key="a">amount</Code>, "yes", "Integer pesewas. GH₵100.00 is 10000. Decimals rejected. Max GH₵5,000 requested per deposit."],
          [<Code key="b">currency</Code>, "no", <span key="1"><Code>GHS</Code> only. Defaults to GHS if omitted.</span>],
          [<Code key="c">reference</Code>, "yes", "Your order id, unique in your account. Credit wallets keyed on this."],
          [<Code key="d">method</Code>, "yes", <span key="2"><Code>mobile_money</Code> (direct prompt), <Code>card</Code> or <Code>bank_transfer</Code> (hosted, when admin-enabled).</span>],
          [<Code key="e">network</Code>, "MoMo", <span key="3"><Code>MTN</Code>, <Code>TELECEL</Code> or <Code>AIRTELTIGO</Code>.</span>],
          [<Code key="f">customer.phone</Code>, "MoMo", "0244123456 and 233244123456 both work."],
          [<Code key="g">customer.email</Code>, "hosted start", "Optional at create; required when starting hosted card/bank from checkout."],
          [<Code key="h">description</Code>, "no", "Shown where the network supports it."],
          [<Code key="i">return_url</Code>, "no", "Browser return after hosted checkout. Never proof of payment."],
          [<Code key="j">metadata</Code>, "no", "String values, round-tripped to your webhook."],
        ]}
      />
      <Pre label="201 Created">{`{
  "id": "pi_...",
  "object": "payment_intent",
  "status": "created",
  "amount": 10300,
  "merchant_amount": 10000,
  "fee_charged_to_customer": 300,
  "currency": "GHS",
  "reference": "order-4471",
  "next_action": null,
  "client_secret": "cs_...",
  "checkout_url": "https://primemarketgateway-murex.vercel.app/checkout/pi_...?cs=cs_...",
  "created_at": "2026-12-26T12:00:00Z"
}`}</Pre>
      <H3>Fee maths — read this before crediting anyone</H3>
      <P>
        At the platform default (check <Code>GET /v1/rates</Code>): you request
        GH₵100.00, the customer is prompted <strong>GH₵103.00</strong> (3% customer
        fee on top), and your balance is credited the full
        <strong>GH₵100.00</strong> — nothing is deducted at settlement. The
        customer-fee % is set per merchant: at a custom 5% the prompt is
        GH₵105.00 and you are still credited GH₵100.00. <Code>amount</Code> is always the customer
        total; <Code>merchant_amount</Code> is your requested figure. Credit your
        customer&apos;s wallet the amount they intended to deposit — keyed on{" "}
        <Code>reference</Code>, exactly once.
      </P>
      <P>
        A MoMo intent is only <Code>created</Code> — no prompt has been sent and{" "}
        <Code>next_action</Code> is null. Replaying the same{" "}
        <Code>Idempotency-Key</Code> with the same body returns the same intent
        (header <Code>idempotent-replay: true</Code>); the same key with a
        different body is a <Code>409</Code>. Generate one key per order and reuse
        it on retries.
      </P>

      <H2 id="step3">Step 3 — Send the direct MoMo prompt</H2>
      <P>
        Two ways, same contract. Either send the customer to{" "}
        <Code>checkout_url</Code> (our page handles consent, OTP and polling), or
        drive your own UI with the client-secret calls below. The prompt is sent
        only after the customer confirms amount and number — never on intent
        creation.
      </P>
      <Endpoint method="POST" path="/v1/checkout/{id}/momo?cs={client_secret}" auth="Client secret" />
      <Pre label="Request">{`{ "phone": "0244123456", "network": "MTN" }`}</Pre>
      <P>
        <Code>201</Code> with <Code>next_action.type</Code> telling you what
        happens next. <Code>409 already_submitted</Code> means a PIN prompt is already out — poll, never send a second prompt (a live OTP step answers <Code>200</Code> with its stored state). <Code>410 checkout_expired</Code> means create a fresh intent. <Code>503 gateway_unavailable</Code> means the method is off/unconfigured and <Code>503 method_disabled</Code> means it is off for this merchant — nothing was substituted, show the message. Note the prompt call itself can answer <Code>status: requires_action</Code> with <Code>await_prompt</Code>; polling then reads the stored <Code>processing</Code>.
      </P>
      <Table
        head={["next_action.type", "What your UI does"]}
        rows={[
          [<Code key="a">await_prompt</Code>, "Show “approve the prompt on your phone with your MoMo PIN”, poll for confirmation."],
          [<Code key="b">submit_otp</Code>, <span key="1"><strong>First-time OTP (Step 4).</strong> Show an SMS code box now — the PIN prompt does not exist yet.</span>],
          [<Code key="c">redirect</Code>, <span key="2">Hosted card/bank: send the browser to <Code>next_action.url</Code>.</span>],
          [<Code key="d">none</Code>, "Nothing to collect. Poll / wait for the webhook."],
        ]}
      />

      <H2 id="otp">Step 4 — First-time payment OTP (do not skip)</H2>
      <Note tone="warn" title="First payment on a number = SMS code first">
        The first time a phone number pays through Paystack, Paystack sends an{" "}
        <strong>SMS OTP code</strong> instead of the PIN prompt. If your UI has no
        code box, the customer receives a code, no prompt ever lands, and the
        payment dies. This is the number one integration failure — build the box
        before you go live, even if your own test number no longer triggers it.
      </Note>
      <Steps
        steps={[
          {
            title: "Prompt call answers submit_otp",
            body: (
              <span>
                <Code>POST /v1/checkout/{"{id}"}/momo</Code> returns{" "}
                <Code>next_action: {"{ type: \"submit_otp\", hint, input }"}</Code>.
                The SMS is already on its way. <Code>input</Code> is normally{" "}
                <Code>otp</Code>; Paystack can also ask for <Code>phone</Code> or{" "}
                <Code>birthday</Code> — label the box from <Code>hint</Code>.
              </span>
            ),
          },
          {
            title: "Collect the code — never the MoMo PIN",
            body: "Label it plainly: “Enter the SMS code we just sent. It is not your MoMo PIN — after this code, approve the PIN prompt.”",
          },
          {
            title: "Validate it",
            body: (
              <span>
                <Code>POST /v1/checkout/{"{id}"}/validate?cs={"{"}client_secret{"}"}</Code>{" "}
                with <Code>{"{ \"otp\": \"123456\" }"}</Code> (or the secret-key form{" "}
                <Code>POST /v1/payment_intents/{"{id}"}/validate</Code> from your
                server). A wrong code answers <Code>402 otp_invalid</Code> with
                Paystack&apos;s message verbatim — show it, keep the box open, let
                them retry.
              </span>
            ),
          },
          {
            title: "PIN prompt lands",
            body: (
              <span>
                Accepted code → <Code>status: processing</Code>,{" "}
                <Code>next_action.type: await_prompt</Code>. Now the customer
                approves with their MoMo PIN on the handset. If the answer is{" "}
                <Code>submit_otp</Code> again, Paystack sent a fresh code — show
                the box again. Then confirm (Step 5).
              </span>
            ),
          },
        ]}
      />

      <H2 id="step5">Step 5 — Confirm: webhook first, polling fallback</H2>
      <P>
        Register an HTTPS webhook (Dashboard → Developers, or{" "}
        <Code>POST /v1/webhook_endpoints</Code> with{" "}
        <Code>{"{ url, events }"}</Code> — returns the <Code>whsec_…</Code> signing
        secret once). Events: <Code>payment_intent.succeeded</Code> and{" "}
        <Code>payment_intent.failed</Code>, signed in the{" "}
        <Code>x-primemarketpay-signature: t=…,v1=…</Code> header (HMAC-SHA256 over{" "}
        <Code>t.rawBody</Code>). Verify on the raw bytes, reject timestamps older
        than 5 minutes, compare in constant time, return 200 fast, and dedupe on{" "}
        <Code>event.id</Code> + <Code>event.type</Code> — delivery is at-least-once and duplicates are
        normal. <Code>event.data.amount</Code> is your{" "}
        <Code>merchant_amount</Code>, never the grossed total. Full scheme on the{" "}
        <Link href="/docs/webhooks" className="font-semibold underline">Webhooks page</Link>.
      </P>
      <Endpoint method="GET" path="/v1/checkout/{id}?cs={client_secret}" auth="Client secret" />
      <P>
        Poll no faster than every 5 seconds while the customer waits; the read
        re-queries Paystack while the charge is open, so it is provider truth, not
        a cached guess. <Code>GET /v1/payment_intents/{"{id}"}</Code> with your key
        is the server-side equivalent.
      </P>
      <Table
        head={["Status", "Meaning", "Do"]}
        rows={[
          [<Code key="a">created</Code>, "Intent exists, prompt not sent yet.", "Send prompt / open checkout."],
          [<Code key="b">requires_action</Code>, "Waiting on the customer — usually the SMS OTP.", "Show the code box (Step 4)."],
          [<Code key="c">processing</Code>, "Prompt out, PIN approval pending. Paystack may internally say “abandoned” while waiting — that is still pending here, never a failure inside the action window.", "Keep polling. Never re-charge."],
          [<Code key="d">succeeded</Code>, "Money moved, ledger written.", "Credit once, keyed on reference."],
          [<Code key="e">failed</Code>, "Terminal refusal/decline.", "Show the provider message; fresh intent to retry."],
          [<Code key="f">unknown</Code>, "Outcome not yet known.", "Keep checking / wait for webhook. Never re-charge."],
        ]}
      />
      <Note tone="danger" title="The browser returning is not proof of payment">
        Anyone can hit your <Code>return_url</Code>. Fulfil on the verified webhook
        or a polled <Code>succeeded</Code> — nothing else.
      </Note>

      <H2 id="card-bank">Card and bank (hosted)</H2>
      <Endpoint method="POST" path="/v1/checkout/{id}/paystack?cs={client_secret}" auth="Client secret" />
      <Pre label="Request">{`{ "method": "card", "email": "ama@gmail.com" }`}</Pre>
      <P>
        <Code>method</Code> is <Code>card</Code> or <Code>bank</Code>; email is
        required. The answer carries a <Code>redirect</Code> next action to
        Paystack&apos;s hosted page — card and bank details never touch your site.
        A repeat call while that page is live returns the same redirect instead of
        a second transaction. Confirm exactly as Step 5. Methods are
        admin-enabled separately; a method that is off refuses plainly with{" "}
        <Code>503 gateway_unavailable</Code>. Ghana bank list:{" "}
        <Code>GET /v1/banks?country=GH</Code> (public).
      </P>

      <H2 id="sample">Full sample — Node</H2>
      <Pre label="deposit.mjs">{NODE_SAMPLE}</Pre>
      <Pre label="webhook handler">{WEBHOOK_SAMPLE}</Pre>

      <H2 id="links-refunds">Payment links, refunds, rates</H2>
      <P>
        Payment links are created in the dashboard and shared as a URL; customers
        pay through the same checkout (OTP included) with no integration. Refunds:{" "}
        <Code>POST /v1/refunds/request</Code> with{" "}
        <Code>{"{ provider_ref, phone, reason }"}</Code> (public, matched to a
        succeeded charge; admin approves before money moves), status at{" "}
        <Code>GET /v1/refunds/status/{"{id}"}</Code>. Current fee rates:{" "}
        <Code>GET /v1/rates</Code> (public) — never hardcode percentages.
      </P>

      <H2 id="payouts">Payouts — next day, admin authorized</H2>
      <P>
        Money collected today opens <strong>tomorrow</strong> (Africa/Accra), and an admin authorizes every payout before any transfer sends. Moving into the payout account is immediate; a request may be created ahead with a future <Code>eligible_at</Code>, but authorizing early answers <Code>409 not_yet_eligible</Code>. Dashboard
        session flow: <Code>POST /v1/me/payout-account/move</Code> (withdrawal
        commission taken here, default 5%), then{" "}
        <Code>POST /v1/me/payout-account/disburse</Code> creates the request as{" "}
        <Code>awaiting_authorization</Code> with an <Code>eligible_at</Code> date —
        nothing moves until an admin authorizes it on/after that date. Track with{" "}
        <Code>GET /v1/me/payouts</Code>; <Code>GET /v1/me</Code> returns{" "}
        <Code>payoutEligibility</Code> (available / opens tomorrow / processing).
        There is no public payouts API and no payout webhook.
      </P>

      <H2 id="errors">Errors and limits</H2>
      <P>
        Errors are <Code>{"{ \"error\": { \"code\", \"message\" } }"}</Code> — branch
        on <Code>code</Code>, show <Code>message</Code> to the customer verbatim
        (provider refusals are passed through, never rewritten). The codes you
        will actually meet: <Code>401</Code> bad/revoked key,{" "}
        <Code>402 otp_invalid</Code>, <Code>409 already_submitted</Code> (prompt
        already out — poll), <Code>410 checkout_expired</Code>,{" "}
        <Code>429 rate_limited</Code>, <Code>503 gateway_unavailable</Code>{" "}
        (method off/unconfigured — nothing substituted). Full table on the{" "}
        <Link href="/docs/errors" className="font-semibold underline">Errors page</Link>.
        Poll at 5-second intervals; public payment-link routes allow 120 reads and
        12 pay starts per minute per IP.
      </P>

      <H2 id="checklist">Go-live checklist</H2>
      <Steps
        steps={[
          { title: "Key test passes", body: <span><Code>GET /v1/account</Code> returns your merchant and <Code>live</Code>.</span> },
          { title: "Preview payment succeeds", body: <span>GH₵5 through the <Link href="/preview" className="font-semibold underline">live preview</Link> to your own number, receipt confirmed.</span> },
          { title: "OTP box built and tested", body: "First payment on a fresh number: SMS code box appears, wrong code shows the provider message, right code lands the PIN prompt." },
          { title: "Webhook verified + deduped", body: "Signature checked on raw body, duplicate event credits once, handler returns 200 fast." },
          { title: "Fees read, not hardcoded", body: <span>Wallet credit keyed on <Code>reference</Code> and <Code>merchant_amount</Code>; rates from <Code>GET /v1/rates</Code>.</span> },
          { title: "Failure paths honest", body: "Declined/insufficient shows provider message; processing never re-charges; expired checkout creates a fresh intent." },
        ]}
      />
    </article>
  );
}
