import type { Metadata } from "next";
import { H1, H2, H3, P, Pre, Note, Code, Table, Endpoint, Eyebrow, Lead, Pill } from "@/components/docs/DocsChrome";

export const metadata: Metadata = {
  title: "Payments",
  description: "PrimeMarket Pay payments reference: create and retrieve payment intents, checkout, verify-number, payouts, payment links and refunds.",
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
          [<span key="d"><Pill tone="red">POST</Pill> <Code>/v1/verify-number</Code></span>, "Secret key", "Check a MoMo number and get the registered account name before prompting."],
          [<span key="e"><Pill tone="green">GET</Pill> <Code>{"/v1/checkout/{id}?cs={client_secret}"}</Code></span>, "Client secret", "Read the intent from the browser; re-queries the gateway while open."],
          [<span key="f"><Pill tone="red">POST</Pill> <Code>{"/v1/checkout/{id}/momo?cs={client_secret}"}</Code></span>, "Client secret", "Send the direct MoMo prompt after the customer confirms on the consent screen."],
          [<span key="f2"><Pill tone="red">POST</Pill> <Code>{"/v1/checkout/{id}/paystack?cs={client_secret}"}</Code></span>, "Client secret", "Start secure hosted card or Ghana bank checkout when Paystack is selected for that method."],
          [<span key="g"><Pill tone="green">GET</Pill> <Code>/v1/banks?country=GH</Code></span>, "Public", "List Ghana banks from the selected bank rail (see Ghana — banks)."],
          [<span key="g2"><Pill tone="green">GET</Pill> <Code>/v1/banks?country=NG</Code></span>, "Public", "Nigeria bank list — not available while no Nigeria gateway is live (501 not_supported)."],
          [<span key="g3"><Pill tone="green">GET</Pill> <Code>/v1/rates</Code></span>, "Public", "Current admin-set fee rates (customer, collection, withdrawal, payout platform)."],
          [<span key="g4"><Pill tone="green">GET</Pill> <Code>/v1/account</Code></span>, "Secret / publishable", "Your merchant id and the key's mode — the fastest key check."],
          [<span key="g5"><Pill tone="red">POST</Pill> <Code>{"/v1/checkout/{id}/yebeck?cs={client_secret}"}</Code></span>, "Client secret", "Account-name check on the Yebeck rail; advisory only, never blocks the prompt."],
          [<span key="g6"><Pill tone="red">POST</Pill> <Code>{"/v1/checkout/{id}/validate?cs={client_secret}"}</Code></span>, "Client secret", "Submit an OTP at checkout."],
          [<span key="h"><Pill tone="red">POST</Pill> <Code>/v1/refunds/request</Code></span>, "Public", "Request a refund matched by provider reference and phone."],
          [<span key="i"><Pill tone="green">GET</Pill> <Code>{"/v1/refunds/status/{id}"}</Code></span>, "Public", "Check a refund request's status."],
        ]}
      />
      <P>
        Payouts and payment links are dashboard operations, covered at the end of this
        page — there is no public payouts API, and links are created in the dashboard.
      </P>

      <Note tone="info" title="Ghana and Nigeria, one endpoint">
        The same <Code>/v1/payment_intents</Code> endpoint handles both currencies. Which fields
        are required — and what <Code>next_action</Code> comes back — depends on{" "}
        <Code>currency</Code> and <Code>method</Code> together, not on any separate
        country-specific route. One honest caveat: the NGN methods validate, but no
        Nigeria gateway is registered on the live deployment, so an NGN payment
        cannot complete there today — build for GHS unless told otherwise.
      </Note>

      <H2 id="create">Create a payment intent</H2>
      <Endpoint method="POST" path="/v1/payment_intents" auth="Secret key + Idempotency-Key" />

      <H3>Body</H3>
      <Table
        head={["Field", "Type", "Required", "Notes"]}
        rows={[
          [<Code key="a">amount</Code>, "integer", "yes", <span key="1"><strong>Minor units.</strong> Pesewas for GHS, kobo for NGN — both are 2 decimal places, so GH&#8373; 250.00 and &#8358;250.00 are each written as 25000. Decimals are rejected. No single deposit above 5,000.00 in the charge currency (<Code>amount_above_maximum</Code>), judged on the requested amount; the customer fee (3% at the default rate — rates are admin-set, <Code>GET /v1/rates</Code>) grosses up from there, so at default rates the largest prompt a customer can see is 5,150.00.</span>],
          [<Code key="b">currency</Code>, "string", "yes", <span key="2"><Code>GHS</Code> or <Code>NGN</Code>. Defaults to <Code>GHS</Code> if omitted.</span>],
          [<Code key="c">reference</Code>, "string", "yes", "Your own order id. Unique within your account."],
          [<Code key="d">method</Code>, "string", "yes", <span key="3"><Code>mobile_money</Code> (GHS), <Code>card</Code> (GHS when Paystack is selected for card; NGN not live), <Code>bank_transfer</Code> (GHS when Paystack is selected for bank; NGN not live), or <Code>ussd</Code> (NGN only, not live).</span>],
          [<Code key="e">network</Code>, "string", "for mobile_money", <span key="4"><Code>MTN</Code>, <Code>TELECEL</Code> or <Code>AIRTELTIGO</Code>. Ghana only — there is no Nigerian equivalent field, see <Code>bank_code</Code> below for the NGN USSD case.</span>],
          [<Code key="k">bank_code</Code>, "string", "for ussd", <span key="6">The customer's own bank's numeric code (e.g. <Code>058</Code> for GTBank), not a mobile network. When a Nigeria gateway is live, fetch valid codes from <Code>GET /v1/banks?country=NG</Code> and let the customer pick their bank — do not ask them to type this from memory. Today that list answers <Code>501 not_supported</Code>: no Nigeria gateway is live.</span>],
          [<Code key="f">customer.phone</Code>, "string", "for mobile_money", <span key="5">Local or international. <Code>0244123456</Code> and <Code>233244123456</Code> both work.</span>],
          [<Code key="g">customer.email</Code>, "string", "for GHS card/bank", "Required for hosted card/bank checkout; optional for MoMo. The receipt goes there."],
          [<Code key="h">description</Code>, "string", "no", "Shown to the customer on the prompt where the network supports it."],
          [<Code key="i">return_url</Code>, "string", "no", "Where the browser returns after a recorded failure — after 3 seconds, with a Return now link. After a recorded success the checkout stays on the receipt, with a Start new payment button. Pending or processing payments never redirect. The return is not proof of payment; only a verified succeeded status authorizes fulfilment."],
          [<Code key="j">metadata</Code>, "object", "no", "Round-tripped to your webhook. Strings only."],
        ]}
      />

      <H3>Method × currency</H3>
      <P>
        Ghana supports mobile money plus admin-enabled card and bank transfer. Sending{" "}
        <Code>mobile_money</Code> with <Code>currency: &quot;NGN&quot;</Code> returns a 400 —
        mobile money collection for Nigeria is not wired up. The NGN methods below
        validate but cannot complete on the live deployment: no Nigeria gateway is
        registered there today.
      </P>
      <Table
        head={["Currency", "Available methods"]}
        rows={[
          ["GHS", <span key="1"><Code>mobile_money</Code>, <Code>card</Code> and <Code>bank_transfer</Code> when Paystack is selected for those methods</span>],
          ["NGN — not live", <span key="2"><Code>bank_transfer</Code>, <Code>ussd</Code>, <Code>card</Code> validate in code but cannot complete: no Nigeria gateway is registered on the live deployment</span>],
        ]}
      />

      <Note tone="info" title="Card and bank open only when the admin enables them">
        In Admin Settings, save Paystack test keys first, use Test connection, register
        the webhook URL in the Paystack dashboard, then select Paystack separately for
        Card and Bank in Gateway routing. Until then checkout keeps the honest
        not-enabled state and the API returns a plain <Code>503 gateway_unavailable</Code>.
        Selected is active — another gateway is never silently substituted, and a
        provider refusal is returned verbatim.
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
  "customer": { "phone": "0244123456", "email": "ama@example.com" },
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
        The payment is only <em>created</em> — the gateway has not been called yet, so there
        is no <Code>next_action</Code>. <Code>amount</Code> is the total the customer pays
        (your <Code>25000</Code> plus the customer fee — 3% at the default rate, so
        <Code>25750</Code> here; worked examples are at default rates and your admin-set
        rate may differ — <Code>GET /v1/rates</Code>); <Code>merchant_amount</Code> is
        what you requested, credited less the collection fee (default 1%) at settlement. Send the customer to <Code>checkout_url</Code> — the{" "}
        <Code>?cs=</Code> client secret is part of the URL. On the checkout page the number
        the intent was created with is verified automatically as soon as it loads, and the
        page lands straight on the consent screen — the registered account name, the amount
        and the total. One Confirm tap sends the prompt to their handset (MTN, Telecel
        or AT — all three pay by direct prompt), and the intent is{" "}
        <Code>processing</Code> while the prompt is out. Nothing is prompted before the
        customer confirms, and there is no hosted redirect anywhere on this rail. Do not
        create another payment while one is processing. If the prompt is already on the
        phone, a second submit answers 409 — poll instead, never a second charge. If the
        checkout has expired, the answer is 410 and the customer needs a fresh payment
        link. A payment approved on the handset credits the merchant in about 5–7 seconds
        with the page open, within 15–20 seconds with it closed —{" "}
        <Code>GET /v1/checkout/{"{id}"}</Code> re-queries the gateway itself while the
        charge is open, so the status you poll is provider truth. Poll the intent no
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
        Public — no API key required. Bank codes are rail-specific, so the list comes
        from the selected rail and another gateway is never substituted. When Paystack
        is selected for bank payments, the list is Paystack&rsquo;s Ghana bank list,
        fetched with the admin-set Paystack keys; if Paystack is selected but its keys
        are not saved yet, the answer is a plain <Code>503 gateway_unavailable</Code> —
        no other gateway&rsquo;s list is served instead. When no bank gateway is
        selected, the active Ghana gateway answers (on the Yebeck rail, the Ghana banks
        with codes <Code>3003xx</Code>, as in the example below). If the selected
        gateway cannot list banks, the answer is <Code>501 not_supported</Code>. Use
        the returned codes exactly as given, for the rail they came from.
      </P>

      <Pre label="200 OK">{`{
  "data": [
    { "code": "300302", "name": "Standard Chartered Bank" },
    { "code": "300304", "name": "GCB Bank Limited" },
    { "code": "300312", "name": "Ecobank Ghana Ltd" }
  ]
}`}</Pre>

      <H2 id="nigeria-bank-transfer">Nigeria — bank transfer</H2>
      <Note tone="warn" title="Not live">
        No Nigeria gateway is registered on the live deployment, so an NGN payment
        cannot complete there today. This section documents how the rail behaves
        when it is configured — do not build against it for live traffic.
      </Note>
      <P>
        A dynamic (one-time) virtual account number is generated for this exact charge. The
        customer transfers the exact amount into it from their own banking app or USSD — there is
        no push prompt to wait for, so the checkout experience is fundamentally different from
        mobile money. Show the account number, bank name, and a countdown; do not reuse
        &ldquo;check your phone&rdquo; copy here.
      </P>

      <Pre label="Request">{`POST /v1/payment_intents
Authorization: Bearer sk_test_...
Idempotency-Key: 3a7c9e12-...
Content-Type: application/json

{
  "amount": 500000,
  "currency": "NGN",
  "method": "bank_transfer",
  "customer": { "email": "chidi@example.com" },
  "reference": "order-4472"
}`}</Pre>

      <Pre label="201 Created">{`{
  "id": "pi_01HXAB",
  "object": "payment_intent",
  "status": "requires_action",
  "amount": 515000,
  "merchant_amount": 500000,
  "fee_charged_to_customer": 15000,
  "currency": "NGN",
  "reference": "order-4472",
  "next_action": {
    "type": "virtual_account",
    "accountNumber": "8901234567",
    "bankName": "Wema Bank",
    "accountName": "PrimeMarket Pay",
    "expiresAt": "2026-08-02T13:42:00Z"
  },
  "client_secret": "cs_...",
  "checkout_url": "https://primemarketgateway-murex.vercel.app/checkout/pi_01HXAB?cs=cs_...",
  "created_at": "2026-08-02T12:42:00Z"
}`}</Pre>

      <Note tone="warn" title="Dynamic virtual accounts expire — typically in 1 hour">
        If the customer does not complete the transfer before <Code>next_action.expiresAt</Code>,
        the account stops accepting funds. Your checkout UI should show a live countdown, same as
        the MoMo prompt timer.
      </Note>

      <H2 id="nigeria-ussd">Nigeria — USSD</H2>
      <Note tone="warn" title="Not live">
        No Nigeria gateway is registered on the live deployment, so an NGN payment
        cannot complete there today. This section documents how the rail behaves
        when it is configured — do not build against it for live traffic.
      </Note>
      <P>
        The customer dials their own bank&rsquo;s USSD code and completes the payment from that menu.
        This requires <Code>bank_code</Code> — the customer&rsquo;s bank, identified by its numeric
        code, not a mobile network. Fetch the list of valid codes first so your checkout can show a
        bank picker rather than a free-text field.
      </P>

      <H3>List Nigerian banks</H3>
      <Endpoint method="GET" path="/v1/banks?country=NG" auth="Public — no key" />
      <P>
        Public — no API key required. No Nigeria gateway is live on the production API
        today, so this answers a plain <Code>501 not_supported</Code> — a Ghana rail is
        never asked for Nigeria banks and no list is substituted. The shape below is
        what it returns once a Nigeria gateway is registered and live; do not build
        against it for live traffic until then.
      </P>

      <Pre label="200 OK">{`{
  "data": [
    { "code": "044", "name": "Access Bank" },
    { "code": "058", "name": "Guaranty Trust Bank" },
    { "code": "057", "name": "Zenith Bank" }
  ]
}`}</Pre>

      <Pre label="Request">{`POST /v1/payment_intents
Authorization: Bearer sk_test_...
Idempotency-Key: 5d2f8a01-...
Content-Type: application/json

{
  "amount": 250000,
  "currency": "NGN",
  "method": "ussd",
  "bank_code": "058",
  "customer": { "email": "ngozi@example.com" },
  "reference": "order-4473"
}`}</Pre>

      <Pre label="201 Created">{`{
  "id": "pi_01HXCD",
  "object": "payment_intent",
  "status": "requires_action",
  "amount": 257500,
  "merchant_amount": 250000,
  "fee_charged_to_customer": 7500,
  "currency": "NGN",
  "reference": "order-4473",
  "next_action": {
    "type": "await_prompt",
    "expires_at": "2026-08-02T12:47:00Z",
    "ussd_fallback": "*737*50*2500#"
  },
  "client_secret": "cs_...",
  "checkout_url": "https://primemarketgateway-murex.vercel.app/checkout/pi_01HXCD?cs=cs_...",
  "created_at": "2026-08-02T12:42:00Z"
}`}</Pre>

      <H2 id="next-action">Handling next_action</H2>
      <P>
        Branch on <Code>next_action.type</Code>. When it appears depends on the rail: on
        the direct-prompt Ghana rails (Yebeck, or Paystack MoMo when selected) create
        returns <Code>next_action: null</Code> and the action is set once the prompt is
        sent from the checkout page; on other rails it can be returned at creation. The checkout page handles the branch for
        you — this table is for merchants driving their own UI.
      </P>

      <Table
        head={["Type", "What to do"]}
        rows={[
          [<Code key="a">await_prompt</Code>, <span key="1">Show &ldquo;check your phone and approve&rdquo;. Display <Code>ussd_fallback</Code> if present — it only appears on the Nigeria USSD rail, which is not live.</span>],
          [<Code key="e">virtual_account</Code>, <span key="4"><strong>NGN bank_transfer only — not live.</strong> Show <Code>accountNumber</Code>, <Code>bankName</Code>, and <Code>accountName</Code> for the customer to transfer into. Show a countdown to <Code>expiresAt</Code>. There is nothing to &ldquo;wait for a buzz&rdquo; on — the customer must actively act.</span>],
          [<Code key="b">redirect</Code>, <span key="2">Send the browser to <Code>next_action.url</Code>.</span>],
          [<Code key="c">submit_otp</Code>, <span key="3">Collect the code and POST it to <Code>/v1/payment_intents/{"{id}"}/validate</Code> with <Code>{"{ otp }"}</Code>. A wrong code answers <Code>402 otp_invalid</Code>.</span>],
          [<Code key="f">submit_pin</Code>, <span key="5">Collect the PIN and POST it to the same <Code>/v1/payment_intents/{"{id}"}/validate</Code> endpoint.</span>],
          [<Code key="d">none</Code>, "Nothing to do. Wait for the webhook."],
        ]}
      />

      <Note tone="warn" title="Show the USSD fallback when the rail provides one">
        Push prompts do not always arrive. Networks drop them, handsets are off, people are on the
        underground at Kaneshie. The USSD string lets the customer finish paying anyway, and
        surfacing it is worth several points of conversion. The live Ghana rail has no
        USSD fallback — this only applies on the Nigeria USSD rail.
      </Note>

      <H2 id="retrieve">Retrieve a payment intent</H2>
      <Endpoint method="GET" path="/v1/payment_intents/{id}" auth="Secret or publishable key" />
      <P>
        Safe to poll, but webhooks are the intended mechanism. Poll no faster than every
        5 seconds — the checkout re-query is throttled to once per 10 seconds per charge,
        and there is no per-key rate limit — and rely on
        the webhook for the final answer. Only a verified <Code>succeeded</Code> status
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
  "reference": "order-4471"
}`}</Pre>

      <P>
        <Code>amount</Code> is the grossed total the customer paid (requested plus the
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

      <H2 id="verify-number">Verify a number before prompting</H2>
      <P>
        Prompts go out without any number check unless you verify first. Call this endpoint
        before creating a payment intent: it confirms the number holds a live MoMo account on
        the network and shows you the exact amount the customer will pay, so your checkout can
        display the account holder&apos;s name and the total for the customer to confirm.
        Only a <Code>verified: true</Code> answer approves sending the prompt. That is advice,
        not a gate — nothing on the payment path refuses on a missing name: create and the
        checkout account check always proceed, and the prompt itself is the final check.
      </P>
      <Note tone="warn" title="Checked against the selected rail">
        The lookup runs against the rail that will actually prompt (never a substitute
        rail) and returns the registered account-holder name, so where verification is
        configured for the active gateway this endpoint answers with{" "}
        <Code>verified: true</Code> and the account name. Where it is not configured,
        the answer is <Code>501 number_verification_unavailable</Code>. Only a <Code>verified: true</Code> answer approves sending the prompt —
        and the checkout page runs the same lookup for you, but it never blocks the payment
        either: the prompt itself is the final check.
      </Note>
      <Endpoint method="POST" path="/v1/verify-number" auth="Secret key" />
      <P>
        Secret-key only. This endpoint never sends a prompt itself — after a verified answer,
        create the payment intent with <Code>POST /v1/payment_intents</Code> as usual.
      </P>

      <H3>Body</H3>
      <Table
        head={["Field", "Type", "Required", "Notes"]}
        rows={[
          [<Code key="a">phone</Code>, "string", "yes", <span key="1">Local or international. <Code>0244123456</Code> and <Code>233244123456</Code> both work. The response returns the canonical <Code>233…</Code> form.</span>],
          [<Code key="b">network</Code>, "string", "no", <span key="2"><Code>MTN</Code>, <Code>TELECEL</Code> or <Code>AIRTELTIGO</Code>. Detected from the number&apos;s prefix when omitted.</span>],
          [<Code key="c">amount_minor</Code>, "integer", "no", <span key="3">The amount the merchant is charging, in minor units. When given, the response shows the total the customer will actually pay: requested amount plus the customer fee (3% at the default rate; admin-set — <Code>GET /v1/rates</Code>), exactly as the prompt will ask for it.</span>],
          [<Code key="d">currency</Code>, "string", "no", <span key="4"><Code>GHS</Code> by default.</span>],
        ]}
      />

      <Pre label="Request">{`POST /v1/verify-number
Authorization: Bearer sk_test_...
Content-Type: application/json

{
  "phone": "0244123456",
  "network": "MTN",
  "amount_minor": 5000,
  "currency": "GHS"
}`}</Pre>

      <Pre label="200 OK — verified">{`{
  "verified": true,
  "account_name": "AMA SERWAA",
  "can_prompt": true,
  "phone": "233244123456",
  "network": "MTN",
  "amount": {
    "requested_minor": 5000,
    "customer_fee_minor": 150,
    "total_minor": 5150,
    "total_display": "GH₵51.50",
    "currency": "GHS"
  }
}`}</Pre>

      <Pre label="200 OK — no account">{`{
  "verified": false,
  "reason": "no_account",
  "can_prompt": false,
  "phone": "233244123456",
  "network": "MTN",
  "amount": { "...": "same amount block as above" }
}`}</Pre>

      <Note tone="warn" title="Only verified: true approves the prompt">
        <Code>no_account</Code> means do not send the prompt — the number holds no MoMo account
        on that network. An <Code>unavailable</Code> check answers 502: the check itself could
        not run, so retry later rather than prompting blind. This endpoint advises only — it
        never gates the prompt; the payment path always proceeds and the prompt itself is the
        final check. And verify once per number (for example on first payment) and reuse the
        result: each verification is a provider call.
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
        <Code>methods</Code> availability, <Code>momo_flow</Code> (<Code>yebeck</Code> or{" "}
        <Code>direct</Code>), <Code>next_action</Code> and <Code>expires_at</Code>, plus the receipt in GH₵
        amounts only — <Code>merchant_amount</Code>,{" "}
        <Code>fee_charged_to_customer</Code> and the grossed total (at the current
        admin-set customer-fee rate; default 3%). While the charge is
        still open this read also re-queries the gateway (throttled to once per 10
        seconds per charge), so a payment approved on the handset shows as{" "}
        <Code>succeeded</Code> within seconds.
      </P>

      <H3>Check the account name</H3>
      <Endpoint method="POST" path="/v1/checkout/{id}/yebeck?cs={client_secret}" auth="Client secret" />
      <Pre label="Request">{`{
  "phone": "0244123456",
  "network": "MTN"
}`}</Pre>
      <P>
        <Code>201</Code> with the registered account name, bound to the intent
        server-side. The lookup never refuses: a lookup that finds no account, answers
        without a name, or cannot run returns <Code>201</Code> with{" "}
        <Code>account_name: null</Code> — the prompt itself is the final check. A repeat
        call returns the stored binding, never a second lookup. The body may be empty (<Code>{`{}`}</Code> or no body at all): the
        call then falls back to the phone and network the intent was created with, and
        refuses <Code>400 phone_required</Code> only when the intent has no stored
        phone. <Code>503 yebeck_unavailable</Code> when Yebeck is not the active
        gateway; <Code>410 checkout_expired</Code> when the checkout has expired.
      </P>

      <H3>Send the direct MoMo prompt</H3>
      <Endpoint method="POST" path="/v1/checkout/{id}/momo?cs={client_secret}" auth="Client secret" />
      <Pre label="Request">{`{
  "phone": "0244123456",
  "network": "MTN",
  "email": "customer@example.com"
}`}</Pre>
      <P>
        <Code>201</Code> means the direct prompt is out, normally{" "}
        <Code>processing</Code> / <Code>await_prompt</Code>. Email is optional for MoMo.
        When Paystack is the selected MoMo gateway there is no account-name lookup step:
        consent shows the amount, number and network, then this call sends the prompt
        straight to the phone. If the provider asks for a code,{" "}
        <Code>next_action.type</Code> is <Code>submit_otp</Code>.{" "}
        <Code>409 already_submitted</Code> when a prompt is already waiting — poll
        instead, never a second prompt. <Code>410 checkout_expired</Code> when the
        checkout has expired. Only this call sends the prompt, and only after the
        customer confirmed on the consent screen.
      </P>

      <H3>Start hosted card or bank checkout</H3>
      <Endpoint method="POST" path="/v1/checkout/{id}/paystack?cs={client_secret}" auth="Client secret" />
      <Pre label="Request">{`{
  "method": "card",
  "email": "customer@example.com"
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
        Withdrawals are automatic and run from the dashboard. Move money from your
        balance into your payout account, then send it from there:
      </P>
      <Table
        head={["Step", "Endpoint", "What happens"]}
        rows={[
          ["1. Move", <Code key="a">POST /v1/me/payout-account/move</Code>, "Moves an amount into the payout account. The withdrawal commission is taken here — 5% at the default rate; rates are admin-set (a per-merchant override can also apply), so check GET /v1/rates."],
          ["2. Disburse", <Code key="b">POST /v1/me/payout-account/disburse</Code>, <span key="1">Creates a disbursement with <Code>amount_minor</Code>, <Code>account</Code>, <Code>account_name</Code> and <Code>network</Code>. On the Yebeck rail the account name is looked up for you and <Code>account_name</Code> is optional; on rails that do not verify, the typed name is required. Sent instantly at any amount — no approval lock.</span>],
          ["3. Check", <Code key="c">GET /v1/me/payouts</Code>, "Withdrawal status. A legacy pending withdrawal shows as pending — never “awaiting approval”."],
        ]}
      />
      <P>
        One withdrawal is at most GH&#8373;10,000 (<Code>400 amount_too_large</Code>). A
        successful disburse returns <Code>201</Code> with{" "}
        <Code>{"{ id, status, currency, amount_minor, commission_minor: 0, provider_fee_minor, provider, net_minor, message }"}</Code>{" "}
        — <Code>net_minor</Code> is what lands with the recipient, and no commission is
        taken at the send because it was taken at the move. Automatic withdrawals are
        priced differently: the withdrawal commission (default 5%) plus a payout
        platform fee (default 2%) in one stored total — at default rates GH&#8373;1,000
        automatic pays out GH&#8373;930.00. All rates are admin-set; worked examples
        are at default rates and your admin-set rate may differ —{" "}
        <Code>GET /v1/rates</Code>.
      </P>
      <H3>Admin Paystack payout — ready money only</H3>
      <P>
        The admin console can disburse through Paystack transfer to Ghana MoMo or bank,
        but the payout only opens when money is ready for disbursement. Ready means the
        merchant payout-account balance after amounts already reserved by open payouts.
        Pending or unsettled collections are shown separately and never pay out; settled
        money that has not been moved into the payout account is also not ready. The
        endpoint rejects plainly when funds are not ready, when the Paystack balance
        cannot cover the amount, or when payouts are switched off. A transfer is never
        blind-resent: status is tracked by verify/webhook to completion.
      </P>
      <Note tone="warn" title="Paystack transfer approvals can require an OTP">
        If transfer approvals are enabled in the Paystack business settings, a transfer
        can wait for OTP confirmation and expire if it is not finalized in time. The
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
        before any money moves. When the original payment came through Paystack, the
        approved refund is sent back through Paystack against the original transaction;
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
