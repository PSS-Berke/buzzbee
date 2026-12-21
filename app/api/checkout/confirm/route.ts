import { NextRequest, NextResponse } from 'next/server';
import { notifyOrder } from '@/lib/order-alert';

export const runtime = 'nodejs';

// Called by /checkout/success with the Checkout Session id Stripe put in the
// redirect. Only a real, paid session in our Stripe account produces an email,
// and repeat calls for the same session are deduplicated, so this is safe to
// leave public.
export async function POST(req: NextRequest) {
  let sessionId: unknown;
  try {
    ({ sessionId } = await req.json());
  } catch {
    return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  }
  if (typeof sessionId !== 'string' || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
    return NextResponse.json({ error: 'Invalid session' }, { status: 400 });
  }
  try {
    const result = await notifyOrder(sessionId);
    return NextResponse.json({ ok: true, result });
  } catch (err) {
    console.error('[order-alert] confirm failed', sessionId, err);
    return NextResponse.json({ error: 'Could not confirm order' }, { status: 500 });
  }
}
