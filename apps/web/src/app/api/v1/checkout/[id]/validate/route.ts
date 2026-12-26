import { NextRequest, NextResponse } from 'next/server';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const cs = req.nextUrl.searchParams.get('cs') ?? '';
  const apiUrl = process.env.PRIMEMARKETPAY_API_URL ?? 'https://primemarketgateway.onrender.com';
  const body = await req.json();

  const res = await fetch(`${apiUrl}/v1/checkout/${id}/validate?cs=${cs}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}