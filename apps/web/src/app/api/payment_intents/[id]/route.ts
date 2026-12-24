import { NextRequest, NextResponse } from 'next/server';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const apiUrl = process.env.PRIMEMARKETPAY_API_URL ?? 'http://localhost:3000';
  const publishableKey = process.env.PRIMEMARKETPAY_PUBLISHABLE_KEY; // paste the pk_test_... value into your root .env

  const res = await fetch(`${apiUrl}/v1/payment_intents/${id}`, {
    headers: {
      Authorization: `Bearer ${publishableKey}`,
    },
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}