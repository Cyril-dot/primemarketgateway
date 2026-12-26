import { NextRequest, NextResponse } from 'next/server';
import { connection } from 'next/server';

/**
 * Proxy for GET /v1/me/stats.
 *
 * ROOT CAUSE FOUND (2026-08-27): Next.js 16's Cache Components model
 * treats reading request.nextUrl.searchParams (and headers/cookies) as
 * a "dynamic" operation. On this version, a route handler that reads
 * those without first signalling it needs dynamic/uncached behaviour
 * can bail out or throw at runtime in a way that produces exactly what
 * we saw: a 500 with an empty body, a "serverless" source, and a
 * cache "MISS" in Vercel's logs (confirming it wasn't a caching issue —
 * the function ran fresh every time and still failed the same way).
 *
 * The documented fix is to call `await connection()` before touching
 * anything on the request — this explicitly opts the route into
 * dynamic rendering and stops Next from bailing out.
 *
 * Reference: github.com/vercel/next.js/discussions/85412
 */
export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const runtime = 'nodejs';

const PRIMEMARKETPAY_API_URL = process.env.PRIMEMARKETPAY_API_URL ?? 'https://primemarketgateway.onrender.com';

export async function GET(req: NextRequest) {
  try {
    // Must come before ANY access to req.nextUrl, req.headers, cookies(),
    // etc. This is the actual fix — everything below was already
    // correct, it just needed this one line ahead of it.
    await connection();

    const days = req.nextUrl.searchParams.get('days') ?? '14';
    const cookie = req.headers.get('cookie') ?? '';

    let res: Response;
    try {
      res = await fetch(`${PRIMEMARKETPAY_API_URL}/v1/me/stats?days=${encodeURIComponent(days)}`, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json', cookie },
        cache: 'no-store',
      });
    } catch (fetchErr) {
      console.error('[me/stats proxy] fetch to Render threw', fetchErr);
      return NextResponse.json(
        { error: { code: 'fetch_failed', message: fetchErr instanceof Error ? fetchErr.message : String(fetchErr) } },
        { status: 502 },
      );
    }

    const text = await res.text();
    let data: unknown = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      console.error('[me/stats proxy] non-JSON response from Render:', text.slice(0, 500));
      return NextResponse.json(
        { error: { code: 'invalid_response', message: `Render returned non-JSON (status ${res.status}): ${text.slice(0, 300)}` } },
        { status: 502 },
      );
    }

    return NextResponse.json(data, { status: res.status });
  } catch (outerErr) {
    console.error('[me/stats proxy] UNHANDLED', outerErr);
    return NextResponse.json(
      {
        error: {
          code: 'unhandled',
          message: outerErr instanceof Error ? outerErr.message : String(outerErr),
        },
      },
      { status: 500 },
    );
  }
}
