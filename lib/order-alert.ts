import 'server-only';
import type Stripe from 'stripe';
import { stripeClient } from './stripe';
import { sendAdminOrderEmail, type OrderPayload } from './email';

// Stripe Checkout is the only record of a web order: the site keeps no copy.
// This turns a paid Checkout Session into the internal "New order" email.
//
// Two callers reach it for the same order: the order-confirmed page (works with
// no Stripe setup) and the Stripe webhook (works even if the customer closes the
// tab before the redirect). The email is sent with a Resend idempotency key per
// session, so whichever arrives second is a no-op instead of a duplicate.

function toOrderPayload(session: Stripe.Checkout.Session): OrderPayload {
  const customer = session.customer_details;
  const ship = session.collected_information?.shipping_details ?? null;
  const fulfillment = session.metadata?.fulfillment;
  const paymentIntentId =
    typeof session.payment_intent === 'string'
      ? session.payment_intent
      : (session.payment_intent?.id ?? null);

  return {
    sessionId: session.id,
    paymentIntentId,
    livemode: session.livemode,
    createdAt: new Date(session.created * 1000).toISOString(),
    name: customer?.name ?? ship?.name ?? 'Unknown customer',
    email: customer?.email ?? null,
    phone: customer?.phone ?? null,
    fulfillment: fulfillment === 'pickup' || fulfillment === 'delivery' ? fulfillment : 'ship',
    shippingName: ship?.name ?? null,
    shippingAddress: ship?.address
      ? [
          ship.address.line1,
          ship.address.line2,
          [ship.address.city, ship.address.state, ship.address.postal_code].filter(Boolean).join(', '),
        ]
          .filter((l): l is string => Boolean(l))
      : null,
    items: (session.line_items?.data ?? []).map((li) => ({
      name: li.description ?? 'Item',
      quantity: li.quantity ?? 1,
      unitAmount: li.price?.unit_amount ?? (li.quantity ? li.amount_subtotal / li.quantity : li.amount_subtotal),
      lineTotal: li.amount_subtotal,
    })),
    subtotal: session.amount_subtotal ?? 0,
    discount: session.total_details?.amount_discount ?? 0,
    shipping: session.total_details?.amount_shipping ?? 0,
    tax: session.total_details?.amount_tax ?? 0,
    total: session.amount_total ?? 0,
    currency: session.currency ?? 'usd',
  };
}

/**
 * Send the internal order email for a Checkout Session if it is paid.
 * Returns what happened, for the caller's logs and response.
 */
export async function notifyOrder(sessionId: string): Promise<'sent' | 'unpaid'> {
  const session = await stripeClient().checkout.sessions.retrieve(sessionId, {
    expand: ['line_items'],
  });
  if (session.payment_status === 'unpaid') return 'unpaid';
  await sendAdminOrderEmail(toOrderPayload(session), `order-alert/${session.id}`);
  return 'sent';
}
