/**
 * POST /api/v1/checkout/[id]/momo
 * Proxy to PrimeMarket Pay API public momo endpoint.
 * Authenticated by client_secret — no merchant key needed.
 *
 * Direct MoMo submit (step 2 of the direct flow): the checkout
 * page calls this AFTER the payer confirmed the amount and the
 * registered account name on the consent screen, with the
 * normalized 10-digit phone and the network. The backend sends
 * the prompt directly and answers:
 *   201 { status: 'processing', next_action: { type: 'await_prompt' } }
 *       — prompt sent;
 *   409 { error: { code: 'already_submitted' } } — the prompt is
 *       already on the phone: poll instead, never a second charge;
 *   410 { error: { code: 'checkout_expired' } } — the checkout
 *       expired, the payer needs a fresh payment link.
 * The payer never sees the gateway's name anywhere in this flow —
 * this route just forwards to the backend.
 *
 * NOTE (verified live, 2026-11-23): the next.config.mjs rewrite
 * `/api/v1/:path*` forwards these requests to the backend BEFORE
 * this handler runs — the same is true of the yebeck and
 * validate routes next to it. So live traffic reaches the backend
 * through the rewrite (which preserves the ?cs= query string), and
 * this handler is the documented proxy if that rewrite ever goes
 * away. Keep the two in agreement: same path, same body, cs in the
 * query string first.
 */

import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  let body: { phone?: string; network?: string; cs?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: { code: 'invalid_json', message: 'Invalid request body.' } },
      { status: 400 },
    );
  }

  if (!body.phone || !body.network) {
    return NextResponse.json(
      { error: { code: 'missing_fields', message: 'phone and network are required.' } },
      { status: 400 },
    );
  }

  const cs = (req.nextUrl.searchParams.get('cs') ?? body.cs ?? '').trim();
  const apiBase = process.env.PRIMEMARKETPAY_API_URL ?? 'https://primemarketgateway.onrender.com';
  const url = `${apiBase}/v1/checkout/${id}/momo?cs=${encodeURIComponent(cs)}`;

  let apiRes: Response;
  try {
    apiRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: body.phone, network: body.network }),
    });
  } catch {
    // The backend is not reachable at all (not deployed / down).
    // Answer with a JSON error the checkout page can show, not a
    // bare 500 — the page must explain the service isn't live
    // rather than crash.
    return NextResponse.json(
      {
        error: {
          code: 'backend_unavailable',
          message: 'The payment service is not reachable right now. Please try again in a few minutes.',
        },
      },
      { status: 502 },
    );
  }

  let data: unknown;
  try {
    data = await apiRes.json();
  } catch {
    return NextResponse.json(
      {
        error: {
          code: 'backend_unavailable',
          message: 'The payment service returned an unreadable response. Please try again in a few minutes.',
        },
      },
      { status: 502 },
    );
  }
  return NextResponse.json(data, { status: apiRes.status });
}
