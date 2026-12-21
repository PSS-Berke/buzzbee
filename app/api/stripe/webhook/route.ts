import { NextRequest, NextResponse } from 'next/server';
import { stripeClient } from '@/lib/stripe';
import { notifyOrder } from '@/lib/order-alert';

export const runtime = 'nodejs';

// Backup path for the order email: Stripe calls this even when the customer
// closes the tab before reaching /checkout/success. Inactive until
// STRIPE_WEBHOOK_SECRET is set (Stripe Dashboard → Developers → Webhooks →
// add endpoint https://mybusby.com/api/stripe/webhook with events
// checkout.session.completed and checkout.session.async_payment_succeeded).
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
      await notifyOrder(event.data.object.id);
    } catch (err) {
      // 500 makes Stripe retry later, which is what we want if Resend hiccups.
      console.error('[stripe-webhook] order alert failed', event.data.object.id, err);
      return NextResponse.json({ error: 'Order alert failed' }, { status: 500 });
    }
  }
  return NextResponse.json({ received: true });
}
