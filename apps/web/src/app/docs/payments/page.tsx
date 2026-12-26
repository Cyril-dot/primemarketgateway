import type { Metadata } from "next";
import { H1, H2, H3, P, Pre, Note, Code, Table, Endpoint, Eyebrow, Lead, Pill } from "@/components/docs/DocsChrome";

export const metadata: Metadata = {
  title: "Payments",
  description: "PrimeMarket Pay payments reference: create and retrieve payment intents, checkout, payouts, payment links and refunds.",
};

export default function Payments() {
  return (
    <article>
      <Eyebrow>Core</Eyebrow>
      <H1>Payments</H1>
      <Lead>A payment intent represents one attempt to collect money from one customer.</Lead>

      <Table
        head={["Endpoint", "Auth", "What it does"]}
        rows={[
          [<span key="a"><Pill tone="red">POST</Pill> <Code>/v1/payment_intents</Code></span>, "Secret key", "Create a payment intent. Returns checkout_url."],
          [<span key="b"><Pill tone="green">GET</Pill> <Code>{"/v1/payment_intents/{id}"}</Code></span>, "Secret / publishable", "Retrieve an intent. Safe to poll; webhooks are the intended mechanism."],
          [<span key="c"><Pill tone="red">POST</Pill> <Code>{"/v1/payment_intents/{id}/validate"}</Code></span>, "Secret key", "Submit an OTP or PIN for a next_action that asks for one."],
          [<span key="e"><Pill tone="green">GET</Pill> <Code>{"/v1/checkout/{id}?cs={client_secret}"}</Code></span>, "Client secret", "Read the intent from the browser; re-queries Paystack while open."],
          [<span key="f"><Pill tone="red">POST</Pill> <Code>{"/v1/checkout/{id}/momo?cs={client_secret}"}</Code></span>, "Client secret", "Send the direct MoMo prompt after the customer confirms on the consent screen."],
          [<span key="f2"><Pill tone="red">POST</Pill> <Code>{"/v1/checkout/{id}/paystack?cs={client_secret}"}</Code></span>, "Client secret", "Start secure Paystack hosted card or Ghana bank checkout when that method is enabled."],
          [<span key="g"><Pill tone="green">GET</Pill> <Code>/v1/banks?country=GH</Code></span>, "Public", "List Ghana banks from Paystack (see Ghana — banks)."],
          [<span key="g3"><Pill tone="green">GET</Pill> <Code>/v1/rates</Code></span>, "Public", "Current admin-set fee rates (customer, collection, withdrawal, payout platform)."],
          [<span key="g4"><Pill tone="green">GET</Pill> <Code>/v1/account</Code></span>, "Secret / publishable", "Your merchant id and the key's mode — the fastest key check."],
          [<span key="g6"><Pill tone="red">POST</Pill> <Code>{"/v1/checkout/{id}/validate?cs={client_secret}"}</Code></span>, "Client secret", "Submit the first-time SMS OTP at checkout."],
          [<span key="g7"><Pill tone="red">POST</Pill> <Code>{"/v1/checkout/{id}/momo-verify?cs={client_secret}"}</Code></span>, "Client secret", "Bind phone + network, advisory account-name lookup for consent. Sends no prompt, fails open."],
          [<span key="g8"><Pill tone="red">POST</Pill> <Code>/v1/verify-number</Code></span>, "Secret key", "Verify a MoMo number before prompting: verified, account_name, can_prompt, fee breakdown."],
          [<span key="h"><Pill tone="red">POST</Pill> <Code>/v1/refunds/request</Code></span>, "Public", "Request a refund matched by provider reference and phone."],
          [<span key="i"><Pill tone="green">GET</Pill> <Code>{"/v1/refunds/status/{id}"}</Code></span>, "Public", "Check a refund request's status."],
        ]}
      />
      <P>
        Payouts and payment links are dashboard operations, covered at the end of this
        page — there is no public payouts API, and links are created in the dashboard.
      </P>

      <Note tone="info" title="Ghana, Paystack only">
        Paystack is the only gateway. MoMo is a direct prompt; card and bank are
        Paystack hosted checkout. Each method is admin-enabled separately — a method
        that is off or unconfigured refuses plainly and nothing is substituted.
      </Note>

      <H2 id="create">Create a payment intent</H2>
      <Endpoint method="POST" path="/v1/payment_intents" auth="Secret key + Idempotency-Key" />

      <H3>Body</H3>
      <Table
        head={["Field", "Type", "Required", "Notes"]}
        rows={[
          [<Code key="a">amount</Code>, "integer", "yes", <span key="1"><strong>Minor units.</strong> Pesewas for GHS, so GH&#8373; 250.00 is written as 25000. Decimals are rejected. No single deposit above 5,000.00 in the charge currency (<Code>amount_above_maximum</Code>), judged on the requested amount; the customer fee (3% at the default rate — rates are admin-set, <Code>GET /v1/rates</Code>) grosses up from there, so at default rates the largest prompt a customer can see is 5,150.00.</span>],
          [<Code key="b">currency</Code>, "string", "no", <span key="2"><Code>GHS</Code>. Defaults to <Code>GHS</Code> if omitted.</span>],
          [<Code key="c">reference</Code>, "string", "yes", "Your own order id. Unique within your account."],
          [<Code key="d">method</Code>, "string", "yes", <span key="3"><Code>mobile_money</Code> (Paystack direct push), <Code>card</Code> or <Code>bank_transfer</Code> (Paystack hosted checkout, when the admin has enabled that method).</span>],
          [<Code key="e">network</Code>, "string", "for mobile_money", <span key="4"><Code>MTN</Code>, <Code>TELECEL</Code> or <Code>AIRTELTIGO</Code>.</span>],
          [<Code key="f">customer.phone</Code>, "string", "for mobile_money", <span key="5">Local or international. <Code>0244123456</Code> and <Code>233244123456</Code> both work.</span>],
          [<Code key="g">customer.email</Code>, "string", "for GHS card/bank", "Optional at create (a fallback receipt address is used); required when starting hosted card/bank checkout from the checkout page. The receipt goes there."],
          [<Code key="h">description</Code>, "string", "no", "Your label for the payment. It is not shown on the MoMo prompt."],
          [<Code key="i">return_url</Code>, "string", "no", "Where the browser returns after a recorded failure — after 3 seconds, with a Return now link. After a recorded success the checkout stays on the receipt, with a Start new payment button. Pending or processing payments never redirect. The return is not proof of payment; only a verified succeeded status authorizes fulfilment."],
          [<Code key="j">metadata</Code>, "object", "no", "Round-tripped to your webhook. Strings only."],
        ]}
      />

      <H3>Methods</H3>
      <P>
        Ghana mobile money by Paystack direct push (deferred: create returns
        <Code>created</Code>, prompt sends at checkout), plus admin-enabled card and bank
        transfer through Paystack hosted checkout (create initializes hosted
        checkout immediately and returns <Code>requires_action</Code> with a
        <Code>redirect</Code> next action; a provider refusal answers <Code>402</Code>).
      </P>
      <Table
        head={["Currency", "Available methods"]}
        rows={[
          ["GHS", <span key="1"><Code>mobile_money</Code>, <Code>card</Code> and <Code>bank_transfer</Code> when enabled in Admin Settings</span>],
        ]}
      />

      <Note tone="info" title="Card and bank open only when the admin enables them">
        In Admin Settings, save Paystack test keys first, use Test connection, register
        the webhook URL in the Paystack dashboard, then select Paystack per method in
        Gateway routing and switch each method on. Until then checkout keeps the honest
        not-enabled state and the API returns a plain <Code>503 gateway_unavailable</Code>.
        No other gateway is ever substituted, and a Paystack refusal is returned verbatim.
      </Note>

      <H2 id="ghana-example">Ghana — mobile money</H2>
      <Pre label="Request">{`POST /v1/payment_intents
Authorization: Bearer sk_test_...
Idempotency-Key: 8f14e45f-ea5b-4c0f-9b3a-2c1d4e5f6a7b
Content-Type: application/json

{
  "amount": 25000,
  "currency": "GHS",
  "method": "mobile_money",
  "network": "MTN",
  "customer": { "phone": "0244123456", "email": "ama@gmail.com" },
  "reference": "order-4471",
  "description": "Order #4471",
  "metadata": { "cart_id": "c_9912" }
}`}</Pre>

      <Pre label="201 Created">{`{
  "id": "pi_01HXYZ",
  "object": "payment_intent",
  "status": "created",
  "amount": 25750,
  "merchant_amount": 25000,
  "fee_charged_to_customer": 750,
  "currency": "GHS",
  "reference": "order-4471",
  "next_action": null,
  "client_secret": "cs_...",
  "checkout_url": "https://primemarketgateway-murex.vercel.app/checkout/pi_01HXYZ?cs=cs_...",
  "created_at": "2026-08-02T12:42:00Z"
}`}</Pre>

      <P>
        The payment is only <em>created</em> — Paystack has not been called yet, so there
        is no <Code>next_action</Code>. <Code>amount</Code> is the total the customer pays
        (your <Code>25000</Code> plus the customer fee — 3% at the default rate, so
        <Code>25750</Code> here; worked examples are at default rates and your admin-set
        rate may differ — <Code>GET /v1/rates</Code>); <Code>merchant_amount</Code> is
        what you requested, credited less the collection fee (default 1%) at settlement. Send the customer to <Code>checkout_url</Code> — the{" "}
        <Code>?cs=</Code> client secret is part of the URL. On the checkout page the customer checks the number, network, amount and total on the consent screen. One Confirm tap sends the prompt to their handset (MTN, Telecel
        or AT — all three pay by direct prompt), and the intent is{" "}
        <Code>processing</Code> while the prompt is out. Nothing is prompted before the
        customer confirms, and there is no hosted redirect on the MoMo flow. Do not
        create another payment while one is processing. If the prompt is already on the
        phone, a second submit answers 409 — poll instead, never a second charge. If the
        checkout has expired, the answer is 410 and the customer needs a fresh payment
        link. A payment approved on the handset credits the merchant in about 5–7 seconds
        with the page open, within 15–20 seconds with it closed —{" "}
        <Code>GET /v1/checkout/{"{id}"}</Code> re-queries Paystack itself while the
        charge is open, so the status you poll is Paystack truth. Poll the intent no
        faster than every 5 seconds; only a
        verified <Code>succeeded</Code> status authorizes fulfilment. After a recorded
        failure the checkout returns the customer to{" "}
        <Code>return_url</Code> after 3 seconds and offers a Return now link; after a
        recorded success it stays on the receipt with a Start new payment button —
        pending or processing payments never redirect, and the return itself is not
        proof of payment.
      </P>

      <H2 id="ghana-banks">Ghana — banks</H2>
      <Endpoint method="GET" path="/v1/banks?country=GH" auth="Public — no key" />
      <P>
        Public — no API key required. The list is Paystack&rsquo;s Ghana bank list,
        fetched with the admin-set Paystack keys. If Paystack is not configured yet,
        the answer is a plain <Code>503 gateway_unavailable</Code> — no other list is
        served instead. Use the returned codes exactly as given.
      </P>

      <Pre label="200 OK">{`{
  "data": [
    { "code": "300302", "name": "Standard Chartered Bank" },
    { "code": "300304", "name": "GCB Bank Limited" },
    { "code": "300312", "name": "Ecobank Ghana Ltd" }
  ]
}`}</Pre>

      <H2 id="next-action">Handling next_action</H2>
      <P>
        Branch on <Code>next_action.type</Code>. For MoMo, create returns
        <Code>next_action: null</Code> and the action is set once the prompt is sent
        from the checkout page. The checkout page handles the branch for you — this
        table is for merchants driving their own UI.
      </P>

      <Table
        head={["Type", "What to do"]}
        rows={[
          [<Code key="a">await_prompt</Code>, <span key="1">Show &ldquo;check your phone and approve with your MoMo PIN&rdquo;.</span>],
          [<Code key="b">redirect</Code>, <span key="2">Send the browser to <Code>next_action.url</Code>.</span>],
          [<Code key="c">submit_otp</Code>, <span key="3">First-time payment: Paystack texts an SMS code instead of the PIN prompt. Collect it (never the MoMo PIN; <Code>next_action.input</Code> can also be <Code>phone</Code> or <Code>birthday</Code>, labelled by <Code>hint</Code>) and POST to <Code>/v1/checkout/{"{id}"}/validate?cs=…</Code> or <Code>/v1/payment_intents/{"{id}"}/validate</Code> with <Code>{"{ otp }"}</Code>. Wrong code: <Code>402 otp_invalid</Code>, provider message verbatim. Accepted: <Code>processing</Code> + <Code>await_prompt</Code> — the PIN prompt lands. Full sequence: Integration guide Step 4.</span>],
          [<Code key="f">momo_ready</Code>, <span key="5">Number verified and bound by <Code>/momo-verify</Code> (advisory account-name lookup, fails open). Show the consent screen; Confirm sends the prompt. No prompt is out yet.</span>],
          [<Code key="d">none</Code>, "Nothing to do. Wait for the webhook."],
        ]}
      />

      <H2 id="retrieve">Retrieve a payment intent</H2>
      <Endpoint method="GET" path="/v1/payment_intents/{id}" auth="Secret or publishable key" />
      <P>
        Safe to poll, but webhooks are the intended mechanism. Poll no faster than every 5 seconds and rely on the webhook for the final answer. This intent read serves stored status; only the checkout read re-queries Paystack while the charge is open. Only a verified <Code>succeeded</Code> status
        authorizes fulfilment.
      </P>

      <Pre label="200 OK">{`{
  "id": "pi_01HXYZ",
  "object": "payment_intent",
  "status": "succeeded",
  "amount": 25750,
  "merchant_amount": 25000,
  "fee_charged_to_customer": 750,
  "currency": "GHS",
  "reference": "order-4471",
  "amount_charged": 25750
}`}</Pre>

      <P>
        This read returns only these fields — no <Code>next_action</Code> — and does not re-query Paystack; the checkout read does. <Code>amount</Code> is the grossed total the customer paid (requested plus the
        customer fee — 3% at the default rate). Settle against{" "}
        <Code>merchant_amount</Code> — the requested figure — or you will over-credit
        wallets by the fee. Your balance is credited the requested amount less the
        collection fee (default 1%). Rates are admin-set: <Code>GET /v1/rates</Code>.
      </P>

      <Note tone="danger" title="The browser returning is not proof of payment">
        A customer landing on your <Code>return_url</Code> means their browser finished a redirect.
        It does not mean money moved, and anyone who reads your JavaScript can hit that URL directly.
        Ship goods on the webhook, never on the redirect.
      </Note>

      <H2 id="checkout">Direct checkout — client secret</H2>
      <P>
        The checkout page&apos;s own calls, for merchants driving their own UI. All are
        authenticated by the intent&apos;s client secret (<Code>?cs=</Code>), not by an API
        key, so they are safe to call from a browser.
      </P>

      <H3>Read the intent</H3>
      <Endpoint method="GET" path="/v1/checkout/{id}?cs={client_secret}" auth="Client secret" />
      <P>
        Amount, merchant name, method, network, the masked customer hint,{" "}
        <Code>methods</Code> availability, <Code>momo_flow</Code> (<Code>direct</Code>),
        <Code>next_action</Code> and <Code>expires_at</Code>, plus the receipt in GH₵
        amounts only — <Code>merchant_amount</Code>,{" "}
        <Code>fee_charged_to_customer</Code> and the grossed total (at the current
        admin-set customer-fee rate; default 3%). While the charge is
        still open this read also re-queries Paystack (throttled to once per 10
        seconds per charge), so a payment approved on the handset shows as{" "}
        <Code>succeeded</Code> within seconds.
      </P>

      <H3>Send the direct MoMo prompt</H3>
      <Endpoint method="POST" path="/v1/checkout/{id}/momo?cs={client_secret}" auth="Client secret" />
      <Pre label="Request">{`{
  "phone": "0244123456",
  "network": "MTN",
  "email": "customer@gmail.com"
}`}</Pre>
      <P>
        <Code>201</Code> means the direct prompt is out, normally{" "}
        <Code>processing</Code> / <Code>await_prompt</Code>. Email is optional for MoMo.
        Before this call, <Code>POST /v1/checkout/{"{id}"}/momo-verify?cs=…</Code> optionally binds phone + network and runs an advisory account-name lookup for the consent screen (fails open with <Code>account_name: null</Code>, sends no prompt). Consent shows amount, number, network and the registered name when found, then this call sends the Paystack prompt straight to the phone. Phone/network may be omitted here when already bound by momo-verify.
        If Paystack asks for a code,{" "}
        <Code>next_action.type</Code> is <Code>submit_otp</Code>.{" "}
        <Code>409 already_submitted</Code> when a PIN prompt is already waiting — poll instead, never a second prompt. A live OTP step or other in-flight state answers <Code>200</Code> with the stored status/next_action; a failed charge may be re-initiated. <Code>410 checkout_expired</Code> when the
        checkout has expired. Only this call sends the prompt, and only after the
        customer confirmed on the consent screen.
      </P>

      <H3>Start hosted card or bank checkout</H3>
      <Endpoint method="POST" path="/v1/checkout/{id}/paystack?cs={client_secret}" auth="Client secret" />
      <Pre label="Request">{`{
  "method": "card",
  "email": "customer@gmail.com"
}`}</Pre>
      <P>
        Use <Code>method: &quot;card&quot;</Code> or <Code>method: &quot;bank&quot;</Code>.
        The response carries a <Code>redirect</Code> next action; send the browser to{" "}
        <Code>next_action.url</Code>. Card and bank details are entered only on that
        secure hosted page. A repeat call while the hosted page is live returns the same
        redirect instead of initializing a second transaction. Returning to PrimeMarket
        Pay is not proof of payment — poll the checkout or wait for the webhook, and
        fulfil only on verified <Code>succeeded</Code>.
      </P>

      <H3>Validate an OTP at checkout</H3>
      <Endpoint method="POST" path="/v1/checkout/{id}/validate?cs={client_secret}" auth="Client secret" />
      <P>
        <Code>{"{ otp }"}</Code>. A wrong code answers <Code>402 otp_invalid</Code>. The
        merchant-API equivalent is <Code>POST /v1/payment_intents/{"{id}"}/validate</Code>{" "}
        with your secret key.
      </P>

      <H2 id="payouts">Payouts and withdrawals</H2>
      <P>
        Payouts are next day and need admin authorization: today&apos;s collections
        open tomorrow (Africa/Accra), and an admin authorizes every payout before
        any Paystack transfer. Move money from your balance into your payout
        account, then request a payout from there:
      </P>
      <Table
        head={["Step", "Endpoint", "What happens"]}
        rows={[
          ["1. Move", <Code key="a">POST /v1/me/payout-account/move</Code>, "Moves an amount into the payout account. The withdrawal commission is taken here — 5% at the default rate; rates are admin-set (a per-merchant override can also apply), so check GET /v1/rates."],
          ["2. Request", <Code key="b">POST /v1/me/payout-account/disburse</Code>, <span key="1">Creates a payout request with <Code>amount_minor</Code>, <Code>account</Code>, <Code>account_name</Code> and <Code>network</Code>. The account name is advisory: a resolved name overrides the typed one, a mismatch never refuses. The request is created <Code>awaiting_authorization</Code> with an <Code>eligible_at</Code> date — nothing is sent until an admin authorizes it.</span>],
          ["3. Check", <Code key="c">GET /v1/me/payouts</Code>, "Payout status, including awaiting_authorization, rejected and failed, with eligibleAt on each row. GET /v1/me also returns payoutEligibility: available, pending-opens-tomorrow and processing amounts."],
        ]}
      />
      <P>
        One withdrawal is capped (default GH₵10,000, admin-configurable; <Code>400 amount_too_large</Code>). A
        successful request returns <Code>201</Code> with status{" "}
        <Code>awaiting_authorization</Code> and <Code>eligible_at</Code>, plus{" "}
        <Code>{"{ id, status, currency, amount_minor, commission_minor: 0, provider_fee_minor, provider, net_minor, message }"}</Code>{" "}
        — <Code>net_minor</Code> is what lands with the recipient, and no commission is
        taken at the send because it was taken at the move. Automatic withdrawals also wait for admin authorization, and are
        priced differently: the withdrawal commission (default 5%) plus a payout
        platform fee (default 2%) in one stored total — at default rates GH&#8373;1,000
        automatic pays out GH&#8373;930.00. All rates are admin-set; worked examples
        are at default rates and your admin-set rate may differ —{" "}
        <Code>GET /v1/rates</Code>.
      </P>
      <H3>Admin authorization — next-day money only</H3>
      <P>
        Admins authorize or reject queued payouts in the console
        (<Code>POST /v1/admin/payouts/{"{publicId}"}/authorize</Code> and{" "}
        <Code>/reject</Code>; authorizing a failed payout with no provider reference retries it; one already dispatched answers <Code>409 already_dispatched</Code> and is never re-sent). A payout request can be created ahead, but it only becomes payable on its <Code>eligible_at</Code> date — today&apos;s collections open tomorrow, are shown separately as pending, and authorizing early answers <Code>409 not_yet_eligible</Code>. Moving money into the payout account is immediate; next-day eligibility gates authorization and sending. Readiness reports{" "}
        <Code>ready_minor</Code> (next-day eligible only),{" "}
        <Code>pending_tomorrow_minor</Code>, <Code>opens_at</Code> and{" "}
        <Code>processing_minor</Code>. Admin-created payouts also start{" "}
        <Code>awaiting_authorization</Code>. A transfer is never blind-resent:
        status is tracked by verify/webhook to completion.
      </P>
      <Note tone="warn" title="Paystack transfer approvals can require an OTP">
        After admin authorization, if transfer approvals are enabled in the Paystack
        business settings, a transfer can wait for OTP confirmation and expire if it
        is not finalized in time. The
        admin settings page explains the dashboard setting and the finalize path; the
        payout stays processing until Paystack verifies a final state.
      </Note>
      <Note tone="warn" title="There is no public payouts API">
        Withdrawals are dashboard operations, authenticated by your signed-in session —
        not by a secret key. There are no <Code>POST /v1/payouts</Code> or{" "}
        <Code>POST /v1/disbursements</Code> endpoints; do not build against them.{" "}
        <Code>POST /v1/me/payouts</Code> is retired and answers{" "}
        <Code>410 withdrawals_replaced</Code> — use the payout-account flow above. There
        is also no payout webhook event; check <Code>GET /v1/me/payouts</Code>.
      </Note>

      <H2 id="payment-links">Payment links</H2>
      <P>
        Payment links are created and managed in the dashboard (Payment Links) and
        shared as a URL — customers pay through the same checkout flow,
        no integration required. The public link routes are{" "}
        <Code>{"GET /v1/payment_links/{slug}"}</Code> (120 requests per minute per IP)
        and <Code>{"POST /v1/payment_links/{slug}/pay"}</Code> (12 per minute per IP);
        over the limit answers <Code>429 rate_limited</Code>. Those routes serve the
        hosted link page — merchants do not need to call them directly.
      </P>

      <H2 id="refunds">Refunds</H2>
      <P>
        Public — no API key. A refund is matched to a succeeded charge by its provider
        reference and the number it was paid with, so only someone who knows both can
        ask for one.
      </P>
      <Endpoint method="POST" path="/v1/refunds/request" auth="Public — no key" />
      <Pre label="Request">{`{
  "provider_ref": "MVN-261126-CF3D0D56",
  "phone": "0244123456",
  "reason": "Customer requested a refund"
}`}</Pre>
      <P>
        <Code>201</Code> returns <Code>{"{ data: { id: \"rfd_...\", status: \"pending\" } }"}</Code>;
        a second request for the same payment returns <Code>200</Code> with{" "}
        <Code>already_requested: true</Code>; no matching succeeded charge returns{" "}
        <Code>404 refund_not_matched</Code>; a bad body returns <Code>400 invalid_input</Code>.
        The refund amount is the requested amount — the gross charge amount minus the pinned customer fee. An admin approves it
        before any money moves. The approved refund is sent back through Paystack against the original transaction;
        duplicate or ambiguous refund attempts are never blind-resent.
      </P>
      <Endpoint method="GET" path="/v1/refunds/status/{id}" auth="Public — no key" />
      <P>
        <Code>200</Code> returns{" "}
        <Code>{"{ data: { id, status, amount_minor, created_at } }"}</Code>; unknown id
        returns <Code>404</Code>.
      </P>
    </article>
  );
}
