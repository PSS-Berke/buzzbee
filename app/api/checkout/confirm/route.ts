import { NextRequest, NextResponse } from 'next/server';
import { processOrder } from '@/lib/order-alert';

export const runtime = 'nodejs';

// Called by /checkout/success with the Checkout Session id Stripe put in the
// redirect. Emails the team, counts the sale from the server, and hands the page
// the order so it can count the browser's copy. Only a real, paid session in our
// Stripe account does anything, and repeat calls for the same session are
// deduplicated, so this is safe to leave public. The reply never holds the
// customer's name, email, phone or address in readable form.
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
    const result = await processOrder(sessionId);
    if (result.status === 'unpaid') return NextResponse.json({ ok: true, result: 'unpaid' });
    const { livemode, order, ads } = result;
    return NextResponse.json({ ok: true, result: 'done', livemode, order, ads });
  } catch (err) {
    console.error('[order-alert] confirm failed', sessionId, err);
    return NextResponse.json({ error: 'Could not confirm order' }, { status: 500 });
  }
}
