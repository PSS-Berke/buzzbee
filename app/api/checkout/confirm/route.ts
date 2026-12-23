import { NextRequest, NextResponse } from 'next/server';
import { processOrder } from '@/lib/order-alert';
import { browserMayCount } from '@/lib/order-shapes';

export const runtime = 'nodejs';

// Called by /checkout/success with the Checkout Session id Stripe put in the
// redirect. Emails the team, counts the sale from the server, and hands the page
// the order so it can count the browser's copy. Only a real, paid session in our
// Stripe account does anything, and repeat calls for the same session are
// deduplicated, so this is safe to leave public.
//
// The order is handed back only in the first 24 hours after payment. The page's
// address stays in browser history; opened days later or on another device it
// would otherwise count the sale again as a new visitor. After that the answer
// is a bare "done".
//
// The reply never holds the customer's name, email, phone or street in readable
// form. In the first hour it can carry them hashed for Google Ads, with city,
// state and ZIP as Google asks for them (lib/order-tracking.ts
// `googleAdsPurchase`), and never for a buyer who opted out or a staff order.
export async function POST(req: NextRequest) {
  let sessionId: unknown;
  try {
    ({ sessionId } = (await req.json()) ?? {});
  } catch {
    return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  }
  if (typeof sessionId !== 'string' || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
    return NextResponse.json({ error: 'Invalid session' }, { status: 400 });
  }
  try {
    const result = await processOrder(sessionId);
    if (result.status === 'unpaid') return NextResponse.json({ ok: true, result: 'unpaid' });
    // An older order is still emailed, counted by the server and saved above. It
    // is only the browser's copy that is no longer wanted.
    if (!browserMayCount(result.paidAt)) return NextResponse.json({ ok: true, result: 'done' });
    const { livemode, order, ads } = result;
    return NextResponse.json({ ok: true, result: 'done', livemode, order, ads });
  } catch (err) {
    console.error('[order-alert] confirm failed', sessionId, err);
    return NextResponse.json({ error: 'Could not confirm order' }, { status: 500 });
  }
}
