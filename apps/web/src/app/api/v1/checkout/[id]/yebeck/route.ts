/**
 * POST /api/v1/checkout/[id]/yebeck
 * Proxy to PrimeMarket Pay API public Yebeck verify endpoint.
 * Authenticated by client_secret — no merchant key needed.
 * Modelled on the momo proxy route next to it.
 *
 * NOTE (verified live, 2026-11-23): the next.config.mjs rewrite
 * `/api/v1/:path*` forwards these requests to the backend BEFORE
 * this handler runs — the same is true of the momo and validate
 * routes next to it. So live traffic reaches the backend through
 * the rewrite (which preserves the ?cs= query string), and this
 * handler is the documented proxy if that rewrite ever goes away.
 * Keep the two in agreement: same path, same body, cs in the
 * query string first, body as fallback.
 *
 * Step 1 of the direct MoMo flow: the backend looks the number
 * up and answers with the registered account name (201) — or 201
 * with account_name null when the lookup finds no account, names
 * nobody, or cannot run. FAIL OPEN, always (owner order
 * 2026-11-27, PERMANENT): the lookup is advisory-only and never
 * refuses a payment, so there is no 422 account_not_found on this
 * step. Nothing is charged here — the prompt only goes out
 * after the payer confirms on the consent screen (step 2, /momo).
 * The payer never sees the gateway's name anywhere in this flow —
 * this route just forwards to the backend.
 *
 * No backend host is hardcoded here: PRIMEMARKETPAY_API_URL is the
 * source of truth, falling back to the local dev API (the same
 * default as next.config.mjs and the validate proxy).
 */

import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NETWORKS = ['MTN', 'TELECEL', 'AIRTELTIGO'] as const;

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

  if (!(NETWORKS as readonly string[]).includes(body.network)) {
    return NextResponse.json(
      { error: { code: 'invalid_network', message: 'network must be MTN, TELECEL or AIRTELTIGO.' } },
      { status: 400 },
    );
  }

  const cs = (req.nextUrl.searchParams.get('cs') ?? body.cs ?? '').trim();
  const apiBase = process.env.PRIMEMARKETPAY_API_URL ?? 'http://localhost:3000';
  const url = `${apiBase}/v1/checkout/${id}/yebeck?cs=${encodeURIComponent(cs)}`;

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
