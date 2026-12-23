import { NextRequest, NextResponse } from 'next/server';
import { stripeClient } from '@/lib/stripe';
import { processOrder, processRefund } from '@/lib/order-alert';

export const runtime = 'nodejs';

// An order is emailed, counted and saved before Stripe is answered, and a slow
// Google, Meta or database can stretch that to about half a minute at the very
// worst. This lets it finish instead of being cut off at the host's short
// default, which Stripe would take for a failure and repeat.
export const maxDuration = 60;

// The dependable path for the order email and the counted sale: Stripe calls this
// even when the customer closes the tab before reaching /checkout/success.
// Inactive until STRIPE_WEBHOOK_SECRET is set (Stripe Dashboard → Developers →
// Webhooks → add endpoint https://www.mybusby.com/api/stripe/webhook with events
// checkout.session.completed, checkout.session.async_payment_succeeded and
// charge.refunded). Use the www address: Stripe does not follow redirects.
export async function POST(req: NextRequest) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 503 });
  }
  const signature = req.headers.get('stripe-signature');
  if (!signature) return NextResponse.json({ error: 'Missing signature' }, { status: 400 });

  let event;
  try {
    event = stripeClient().webhooks.constructEvent(await req.text(), signature, secret);
  } catch (err) {
    console.error('[stripe-webhook] bad signature', err);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  if (
    event.type === 'checkout.session.completed' ||
    event.type === 'checkout.session.async_payment_succeeded'
  ) {
    try {
      const result = await processOrder(event.data.object.id);
      if (result.status === 'done' && !result.emailed) throw new Error('email not sent');
    } catch (err) {
      // 500 makes Stripe retry later, which is what we want if Resend hiccups.
      console.error('[stripe-webhook] order failed', event.data.object.id, err);
      return NextResponse.json({ error: 'Order not processed' }, { status: 500 });
    }
  } else if (event.type === 'charge.refunded') {
    const charge = event.data.object;
    // A second partial refund arrives with the running total; count only the new part.
    const before = event.data.previous_attributes?.amount_refunded ?? 0;
    const paymentIntentId =
      typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
    if (paymentIntentId) {
      try {
        // The running total is also what tells this refund from Stripe sending
        // the same notice twice, so a repeat takes nothing off a second time.
        //
        // The nightly order check reports a refund whose notice never got
        // here, and works out these same two numbers from our own record of
        // refunds (lib/order-shapes.ts `refundsDue`). The two must stay in
        // step: if they named one refund differently, both would send it.
        const counted = await processRefund(paymentIntentId, {
          newCents: charge.amount_refunded - before,
          totalCents: charge.amount_refunded,
        });
        if (!counted) throw new Error('refund not sent yet');
      } catch (err) {
        // 500 makes Stripe send the notice again later, when it can be counted.
        console.error('[stripe-webhook] refund not counted', paymentIntentId, err);
        return NextResponse.json({ error: 'Refund not processed' }, { status: 500 });
      }
    }
  }
  return NextResponse.json({ received: true });
}
