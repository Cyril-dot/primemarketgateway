import type { Metadata } from "next";
import { H1, H2, P, Pre, Note, Code, Table, Eyebrow, Lead, Pill } from "@/components/docs/DocsChrome";

export const metadata: Metadata = {
  title: "Errors",
  description: "Every PrimeMarket Pay error code: payment failures, request errors, HTTP statuses, and how to retry safely.",
};

export default function Errors() {
  return (
    <article>
      <Eyebrow>Core</Eyebrow>
      <H1>Errors</H1>
      <Lead>Every error carries a machine-readable code and a message written for a human reading it at 2am.</Lead>

      <Table
        head={["Status", "Family", "What it means"]}
        rows={[
          [<Pill key="a" tone="amber">400</Pill>, "Your request", "A field is missing, malformed, or out of range — fix the request, do not retry it unchanged."],
          [<Pill key="b" tone="amber">401 / 403</Pill>, "Your key or account", "Missing, malformed, unknown, revoked, or wrong-type key — or the merchant cannot act yet."],
          [<Pill key="c" tone="amber">402</Pill>, "Customer action", "A charge was refused at creation, or an OTP was wrong."],
          [<Pill key="d" tone="amber">404 / 405 / 410 / 413</Pill>, "The resource", "Not found (or not yours), wrong method, expired checkout, or body too large."],
          [<Pill key="e" tone="amber">409</Pill>, "Conflict", "Idempotency-key reuse, a request still in flight, a duplicate reference, or a prompt already waiting."],
          [<Pill key="f" tone="red">429</Pill>, "Phone / link guard", "A number blockaded after repeated failures, a payment already in flight, or a payment-link per-IP limit. There is no per-key rate limit."],
          [<Pill key="g" tone="red">500 / 501 / 502 / 503</Pill>, "Our side / gateway", "Retry 5xx with backoff and jitter. Quote the request_id from a 500 to support."],
        ]}
      />

      <Pre>{`{
  "error": {
    "code": "insufficient_funds",
    "message": "The customer's mobile money wallet does not have enough balance.",
    "retryable_by_customer": true
  }
}`}</Pre>

      <H2 id="payment">Payment failures</H2>
      <P>These reach you in the webhook when a charge resolves. (On rails that initiate at create, they can also arrive as a 402 on create — the direct-prompt Ghana rails defer initiation, so there they only ever arrive through the webhook.)</P>
      <Table
        head={["Code", "Cause", "What to tell the customer"]}
        rows={[
          [<Code key="a">insufficient_funds</Code>, "Wallet empty.", "Top up and try again."],
          [<Code key="b">customer_declined</Code>, "They rejected the prompt.", "Retry if it was a mistake."],
          [<Code key="c">customer_timeout</Code>, "No response to the prompt.", "Resend."],
          [<Code key="d">invalid_number</Code>, "Not a valid or registered MSISDN.", "Check the number."],
          [<Code key="e">wrong_network</Code>, "The number is not on that network.", "Pick the right network."],
          [<Code key="f">limit_exceeded</Code>, "MNO wallet or transaction cap.", "Try a smaller amount."],
          [<Code key="g">provider_unavailable</Code>, "Gateway or MNO down.", "Try again shortly."],
          [<Code key="h">validation_rejected</Code>, "The gateway rejected the request as invalid.", "Check the number and amount, then retry."],
          [<Code key="i">payment_failed</Code>, "The gateway failed without a more specific reason.", "Try again shortly."],
        ]}
      />

      <Note tone="warn" title="Mobile number portability">
        A number starting 024 is usually MTN, but Ghana has had number portability since 2011,
        so it might be on Telecel. We detect the network from the number&apos;s prefix when you
        omit it — and if the number is not on the network you named, the charge fails with{" "}
        <Code>wrong_network</Code>. Ask the customer which network their MoMo is on rather than
        guessing from the prefix.
      </Note>

      <H2 id="request">Request errors</H2>
      <Table
        head={["Status", "Code", "Meaning"]}
        rows={[
          ["400", <Code key="a">invalid_amount</Code>, <span key="1">Not a positive integer. Remember: pesewas. GH&#8373; 50.00 is 5000.</span>],
          ["400", <Code key="j">amount_above_maximum</Code>, "A single deposit cannot exceed 5,000.00 in the charge currency."],
          ["400", <Code key="b">idempotency_key_required</Code>, "Every mutating request needs one."],
          ["400", <Code key="b2">invalid_json</Code>, "The request body is not valid JSON."],
          ["400", <Code key="b3">phone_required</Code>, "The account check or the prompt needs a phone number — send one, or create the intent with one."],
          ["400", <Code key="b4">invalid_network</Code>, "Network must be MTN, TELECEL or AIRTELTIGO."],
          ["401", <Code key="c">missing</Code>, "No Authorization header."],
          ["401", <Code key="c2">malformed</Code>, "The key is not in the sk_/pk_ + test/live + 40-character form."],
          ["401", <Code key="c3">unknown_key</Code>, "No such key."],
          ["401", <Code key="c4">revoked</Code>, "The key was revoked."],
          ["401", <Code key="d">wrong_key_type</Code>, "You sent a publishable key to an endpoint that moves money."],
          ["401", <Code key="e">mode_not_available</Code>, "Live keys are issued once verification is approved. (The dashboard keys endpoint answers the same situation with 403 live_not_available.)"],
          ["401", <Code key="e2">client_secret_required</Code>, "Pass ?cs=cs_... in the URL."],
          ["402", <Code key="e4">otp_invalid</Code>, "Wrong OTP code."],
          ["403", <Code key="f">merchant_suspended</Code>, "Contact support."],
          ["409", <Code key="g">idempotency_key_reuse</Code>, "Same key, different body. We refuse rather than guess."],
          ["409", <Code key="k">request_in_flight</Code>, "A request with this Idempotency-Key is still being processed. Retry shortly."],
          ["409", <Code key="h">duplicate_reference</Code>, "You already created an intent with this reference."],
          ["409", <Code key="h2">already_submitted</Code>, "A prompt is already waiting on the customer's phone. Poll instead — never a second prompt."],
          ["410", <Code key="h3">checkout_expired</Code>, "The checkout has expired. Create a new payment and try again."],
          ["429", <Code key="i">number_blocked</Code>, <span key="2">This number is blockaded after 5 failed payment initiations in a row — 1 hour the first time, 24 hours after that. Wait it out.</span>],
          ["429", <Code key="i2">payment_in_progress</Code>, "A payment for this number is already in flight. Wait for it to resolve."],
          ["500", <Code key="i3">internal_error</Code>, <span key="3">Something went wrong on our side. The response carries a <Code>request_id</Code> — quote it to support; it matches the same id on the server log line.</span>],
          ["502", <Code key="i4">verification_unavailable</Code>, "Number verification could not run. Try again later — do not send the prompt until verification approves it."],
          ["503", <Code key="i5">yebeck_unavailable</Code>, "Yebeck is not configured, or is not the active gateway."],
          ["503", <Code key="i6">gateway_unavailable</Code>, "The selected gateway is not available — not enabled, keys not saved, or switched off. The message names which; no other gateway is substituted."],
        ]}
      />

      <H2 id="request-more">More request errors</H2>
      <Table
        head={["Status", "Code", "Meaning"]}
        rows={[
          ["400", <Code key="a">unsupported_currency</Code>, "Only GHS and NGN are supported."],
          ["400", <Code key="b">reference_required</Code>, "reference is missing."],
          ["400", <Code key="c">invalid_method</Code>, "method is not one of mobile_money, card, bank_transfer, ussd."],
          ["400", <Code key="d">invalid_method_for_currency</Code>, "e.g. mobile_money with NGN, or ussd with GHS. (GHS bank_transfer is valid when Paystack is selected for bank.)"],
          ["400", <Code key="e">customer_phone_required</Code>, "mobile_money needs customer.phone."],
          ["400", <Code key="f">bank_code_required</Code>, "ussd needs bank_code."],
          ["400", <Code key="g">invalid_phone</Code>, "Not a valid MoMo number."],
          ["400", <Code key="h">invalid_country</Code>, "GET /v1/banks needs country=GH or NG."],
          ["400", <Code key="i">invalid_input</Code>, "Refund request missing provider reference or phone."],
          ["404", <Code key="j">not_found</Code>, "No such intent, link, refund or endpoint — or it belongs to another merchant."],
          ["404", <Code key="k">refund_not_matched</Code>, "No succeeded payment matches that reference and number."],
          ["405", <Code key="l">method_not_allowed</Code>, "That method is not supported on this route."],
          ["409", <Code key="m">migration_required</Code>, "A dashboard feature needs a database migration. Contact support."],
          ["413", <Code key="n">payload_too_large</Code>, "Body over the limit."],
          ["429", <Code key="o">rate_limited</Code>, "A payment-link public route over its per-IP limit (120/min read, 12/min pay)."],
          ["501", <Code key="p">not_configured</Code>, "The feature is not configured on this deployment."],
          ["501", <Code key="q">not_supported</Code>, "The selected gateway does not support that call — e.g. GET /v1/banks?country=NG while no Nigeria gateway is live. No other gateway is substituted."],
          ["501", <Code key="q2">number_verification_unavailable</Code>, "Number verification is not configured for the active gateway."],
          ["400", <Code key="q3">invalid_body</Code>, "Verify-number body is not valid JSON."],
          ["400", <Code key="q4">otp_required</Code>, "Validate called without an otp."],
          ["400", <span key="q5"><Code>url_required</Code> / <Code>https_required</Code></span>, "Webhook endpoint registration without a URL, or with a non-HTTPS URL (http://localhost is accepted in test mode only)."],
          ["400", <Code key="q7">endpoint_rejected</Code>, "The webhook endpoint could not be registered; the message says why."],
          ["502", <Code key="s">gateway_error</Code>, "The gateway answered with an error."],
          ["400", <Code key="u">amount_too_small</Code>, "Payout move too small to cover the fee."],
          ["400", <Code key="v">insufficient_balance</Code>, "More than the main balance."],
          ["400", <Code key="w">insufficient_payout_balance</Code>, "More than the payout account holds."],
          ["400", <Code key="w2">insufficient_float</Code>, "The gateway float cannot cover the net this admin withdrawal would send. Nothing was sent."],
          ["503", <Code key="w3">float_unavailable</Code>, "The Yebeck float balance could not be read. Nothing was sent."],
          ["503", <Code key="w4">balance_unavailable</Code>, "The active gateway float balance could not be read. Try again — no figure is shown."],
          ["400", <Code key="x">amount_too_large</Code>, "One withdrawal above GH₵10,000."],
          ["400", <Code key="y">destination_required</Code>, "A destination number (and name, on rails that do not verify) is required."],
          ["400", <Code key="z">no_previous_destination</Code>, "use_last_destination with no previous disbursement."],
          ["400", <Code key="z2">move_failed</Code>, "The payout move could not be completed. No money moved."],
          ["403", <Code key="z3">withdrawals_disabled</Code>, "Movements are paused platform-wide."],
          ["403", <Code key="z4">not_active</Code>, "Verification not approved yet."],
          ["410", <Code key="z5">withdrawals_replaced</Code>, "POST /v1/me/payouts is retired — use the payout-account flow."],
        ]}
      />
      <P>
        There is no per-key rate limit. A 429 from this API is the phone guard above
        or a payment-link per-IP limit — never a request-count limit on your key.
      </P>

      <H2 id="unknown">The unknown status</H2>
      <Note tone="danger" title="Not an error. Do not treat it as one.">
        <Code>unknown</Code> means a gateway went quiet mid-charge. The customer may or may not have
        been debited. We poll until we know, and if it is still unclear after a day a person
        investigates it.
        <br />
        <br />
        Show the customer &ldquo;we are confirming your payment&rdquo; and wait for the webhook. If
        you re-charge on <Code>unknown</Code>, you will debit real people twice.
      </Note>

      <H2 id="retry">Retrying safely</H2>
      <P>
        Retry on <Code>5xx</Code> with exponential backoff and jitter. Do not retry on{" "}
        <Code>4xx</Code> other than the two 429s above: the request is wrong and sending it
        again will not fix it. A <Code>429 number_blocked</Code> means wait out the blockade
        (1 hour first time, 24 hours after); a <Code>429 payment_in_progress</Code> means wait
        for the in-flight payment to resolve.
      </P>
      <Pre>{`const wait = Math.min(1000 * 2 ** attempt, 30000);
await sleep(Math.random() * wait);   // jitter, or every
                                     // client retries in unison`}</Pre>
    </article>
  );
}
