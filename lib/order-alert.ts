import 'server-only';
import type Stripe from 'stripe';
import { stripeClient } from './stripe';
import { sendAdminOrderEmail, type OrderPayload } from './email';
import { saveOrder, saveRefunds } from './shop-record';
import {
  googleAdsPurchase,
  toTrackedOrder,
  trackPurchase,
  trackRefund,
  type GoogleAdsPurchase,
} from './order-tracking';
import type { TrackedOrder } from './event-shapes';
import { isProduction } from './request-context';

// This turns a paid Checkout Session into the internal "New order" email, one
// counted sale in Google Analytics and Meta (lib/order-tracking.ts), and one row
// in our own orders table (lib/shop-record.ts). Each works without the others.
//
// Three callers reach it for the same order:
// - the order-confirmed page (works with no Stripe setup)
// - the Stripe webhook (works even if the customer closes the tab before the
//   redirect, once STRIPE_WEBHOOK_SECRET is set)
// - the nightly order check (app/api/cron/orders), for anything both missed
//
// What is done is noted on the Stripe payment, so a later caller skips it. Two
// callers arriving together are still safe: the email has a Resend idempotency
// key per session, the log of sends lets one of them report the sale to each of
// Google and Meta (lib/send-once.ts), and the orders table takes a session once.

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
    orderNumber: session.metadata?.order_number ?? null,
    cameFrom: session.metadata?.came_from ?? null,
  };
}

// Products carry the ids Google and Meta know them by; the payment carries what is done.
const ORDER_EXPAND = ['line_items.data.price.product', 'payment_intent'];

export type OrderResult =
  | { status: 'unpaid' }
  | {
      status: 'done';
      livemode: boolean;
      order: TrackedOrder;
      ads?: GoogleAdsPurchase;
      emailed: boolean;
      /** When the customer paid. The order-confirmed page only counts a fresh order. */
      paidAt: Date;
    };

/**
 * Email, count and save a Checkout Session if it is paid. Safe to call any number of
 * times. `emailed` is false when the email failed, so the webhook can ask
 * Stripe to try again.
 */
export async function processOrder(sessionId: string): Promise<OrderResult> {
  const stripe = stripeClient();
  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ORDER_EXPAND });
  if (session.payment_status === 'unpaid') return { status: 'unpaid' };

  // Null only for an order a promo code made free.
  const payment = typeof session.payment_intent === 'object' ? session.payment_intent : null;
  const paidAt = new Date((payment?.created ?? session.created) * 1000);
  const done = payment?.metadata ?? {};

  const [emailed, tracked, saved] = await Promise.all([
    done.order_emailed
      ? true
      : sendAdminOrderEmail(toOrderPayload(session), `order-alert/${session.id}`).then(
          () => true,
          (err) => {
            console.error('[order-alert] email failed', session.id, err);
            return false;
          }
        ),
    done.order_tracked ? true : trackPurchase(session, paidAt),
    done.order_saved ? true : saveOrder(session, paidAt),
  ]);

  const note: Record<string, string> = {};
  if (emailed && !done.order_emailed) note.order_emailed = new Date().toISOString();
  // Only the live site may say an order was counted. A preview can share this
  // Stripe account, and it reports nothing: its word must not stop the live
  // site from counting the order.
  if (tracked && !done.order_tracked && isProduction()) note.order_tracked = new Date().toISOString();
  if (saved && !done.order_saved) note.order_saved = new Date().toISOString();
  if (payment && Object.keys(note).length) {
    await stripe.paymentIntents
      .update(payment.id, { metadata: note })
      .catch((err) => console.error('[order-alert] could not note progress', session.id, err));
  }

  return {
    status: 'done',
    livemode: session.livemode,
    order: toTrackedOrder(session),
    ads: googleAdsPurchase(session, paidAt),
    emailed,
    paidAt,
  };
}

/**
 * Take a refund (full or partial) made in Stripe off the reported revenue, and
 * save it. `newCents` is what this refund gave back, `totalCents` everything
 * refunded on the payment so far. Safe to call again for the same refund: it is
 * taken off once. False when it could not be taken off yet and another try may
 * work, so the webhook can ask Stripe to send the notice again.
 */
export async function processRefund(
  paymentIntentId: string,
  refund: { newCents: number; totalCents: number }
): Promise<boolean> {
  const stripe = stripeClient();
  await saveRefunds({ payment_intent: paymentIntentId });
  const { data } = await stripe.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 });
  if (!data[0]) return true;
  return trackRefund(await stripe.checkout.sessions.retrieve(data[0].id, { expand: ORDER_EXPAND }), refund);
}

/**
 * Finish any paid order from the last few days that nobody has emailed, counted
 * or saved yet: the customer closed the tab and the webhook is off or failed.
 */
export async function finishMissedOrders(days: number): Promise<{ checked: number; finished: number }> {
  const since = Math.floor(Date.now() / 1000) - days * 86_400;
  let checked = 0;
  let finished = 0;
  for await (const session of stripeClient().checkout.sessions.list({
    created: { gte: since },
    status: 'complete',
    limit: 100,
    expand: ['data.payment_intent'],
  })) {
    // No order number: placed before this existed, and already emailed then.
    if (!session.metadata?.order_number || session.payment_status === 'unpaid') continue;
    checked++;
    const payment = typeof session.payment_intent === 'object' ? session.payment_intent : null;
    if (!payment) continue;
    const { order_emailed, order_tracked, order_saved } = payment.metadata;
    if (order_emailed && order_tracked && order_saved) continue;
    try {
      await processOrder(session.id);
      finished++;
    } catch (err) {
      console.error('[order-alert] could not finish order', session.id, err);
    }
  }
  return { checked, finished };
}
