import 'server-only';
import type Stripe from 'stripe';
import type { ResolvedLineItem } from '@/data/products';
import { insertRefund, insertShopEvent, insertWebOrder } from './db';
import { stepIsRecorded } from './order-shapes';
import type { RequestContext } from './request-context';
import { stripeClient } from './stripe';

// Keeps Busby's own copy of orders, refunds and the shopping steps before them
// (tables in lib/shop-tables.mjs, shown at /admin).
//
// None of this may ever get in a customer's way: a database that is slow or down
// is logged and given up on. The nightly order check saves whatever was missed.
//
// Only the live site writes. Previews may share its database.
//
// Who is in the shopping steps (product views, cart adds, checkouts started):
// shoppers on the live site who are not staff and have not opted out of sharing
// with Google and Meta. Staff trying the checkout are not shoppers. Opted-out
// visitors (the site's switch, Global Privacy Control, Europe) are left out of
// all three steps alike. Their browsers never post a product view or a cart
// add, so counting only their checkouts would show checkouts that nothing led
// up to. The rule is lib/order-shapes.ts `stepIsRecorded`.
//
// A paid order is always saved, whoever placed it. So the orders can include
// buyers the steps before them do not: read the steps as how shoppers who can
// be counted move from one step to the next, not as a count of everyone.

const GIVE_UP_MS = 4000;

/** Returns whether it was saved. Never throws. */
async function save(what: string, write: () => Promise<void>): Promise<boolean> {
  if (process.env.VERCEL_ENV !== 'production') return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      write(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`gave up after ${GIVE_UP_MS} ms`)), GIVE_UP_MS);
      }),
    ]);
    return true;
  } catch (err) {
    console.error(`[shop-record] ${what} not saved`, err);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Needs the session retrieved with `line_items.data.price.product` expanded. */
export async function saveOrder(session: Stripe.Checkout.Session, paidAt: Date): Promise<boolean> {
  // A Stripe test order is not a sale.
  if (!session.livemode) return false;
  return save(`order ${session.id}`, async () => {
    const m = session.metadata ?? {};
    const customer = session.customer_details;
    const ship = session.collected_information?.shipping_details;
    const paymentIntentId =
      typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent?.id ?? null);
    await insertWebOrder({
      stripe_session_id: session.id,
      // Orders opened before order numbers existed fall back to Stripe's payment id.
      order_number: m.order_number ?? paymentIntentId ?? session.id,
      stripe_payment_intent_id: paymentIntentId,
      paid_at: paidAt.toISOString(),
      fulfillment: m.fulfillment ?? 'ship',
      name: customer?.name ?? ship?.name ?? null,
      email: customer?.email ?? null,
      phone: customer?.phone ?? null,
      ship_name: ship?.name ?? null,
      ship_line1: ship?.address.line1 ?? null,
      ship_line2: ship?.address.line2 ?? null,
      ship_city: ship?.address.city ?? null,
      ship_state: ship?.address.state ?? null,
      ship_postal_code: ship?.address.postal_code ?? null,
      currency: (session.currency ?? 'usd').toUpperCase(),
      subtotal_cents: session.amount_subtotal ?? 0,
      discount_cents: session.total_details?.amount_discount ?? 0,
      shipping_cents: session.total_details?.amount_shipping ?? 0,
      tax_cents: session.total_details?.amount_tax ?? 0,
      total_cents: session.amount_total ?? 0,
      channel: m.channel ?? null,
      utm_source: m.utm_source ?? null,
      utm_medium: m.utm_medium ?? null,
      utm_campaign: m.utm_campaign ?? null,
      utm_content: m.utm_content ?? null,
      came_from: m.came_from ?? null,
      items: (session.line_items?.data ?? []).map((li, i) => {
        const product = li.price?.product;
        const tags = product && typeof product === 'object' && !product.deleted ? product.metadata : undefined;
        return {
          line_no: i + 1,
          product_id: tags?.product_id ?? null,
          name: tags?.product_name ?? li.description ?? 'Item',
          size: tags?.size ?? null,
          quantity: li.quantity ?? 1,
          subtotal_cents: li.amount_subtotal,
          discount_cents: li.amount_discount,
        };
      }),
    });
  });
}

/**
 * Save the refunds Stripe lists for `which`, or update their status. Refunds of
 * payments that are not in our orders table are left out. Never throws.
 *
 * Returns whether our record is now whole for `which`: Stripe's list was read
 * to its end and every refund on it was saved. False when a part is missing,
 * and off the live site, where nothing is saved. The nightly check that reports
 * missed refunds only works from a whole record: it adds up a payment's refunds
 * (lib/order-shapes.ts `refundsDue`), and a sum with one refund missing is a
 * wrong sum.
 */
export async function saveRefunds(which: Pick<Stripe.RefundListParams, 'payment_intent' | 'created'>): Promise<boolean> {
  if (process.env.VERCEL_ENV !== 'production') return false;
  let whole = true;
  try {
    for await (const refund of stripeClient().refunds.list({ ...which, limit: 100 })) {
      const paymentIntentId =
        typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent?.id;
      if (!paymentIntentId) continue;
      const saved = await save(`refund ${refund.id}`, () =>
        insertRefund({
          stripe_refund_id: refund.id,
          stripe_payment_intent_id: paymentIntentId,
          amount_cents: refund.amount,
          status: refund.status ?? 'pending',
          reason: refund.reason ?? null,
          refunded_at: new Date(refund.created * 1000).toISOString(),
        })
      );
      if (!saved) whole = false;
    }
  } catch (err) {
    console.error('[shop-record] could not list refunds', err);
    return false;
  }
  return whole;
}

/**
 * Save a product view, a cart add or a checkout started, with where the visitor
 * behind `ctx` came from (lib/request-context.ts). The arrival credited and its
 * plain name are the ones the order itself will carry, so the steps and the
 * orders line up source by source. No id of the visitor is kept. Nothing is
 * saved for a staff browser or a visitor who opted out.
 */
export async function saveShopStep(step: {
  eventId: string;
  event: 'view' | 'add_to_cart' | 'checkout';
  items: ResolvedLineItem[];
  orderNumber?: string;
  ctx: RequestContext;
}): Promise<void> {
  const { ctx } = step;
  // The live site under its real name only, never a staff browser, and not a
  // visitor who opted out (see the top of this file).
  if (!stepIsRecorded(ctx)) return;
  const from = ctx.credited;
  await save(step.event, () =>
    insertShopEvent({
      event_id: step.eventId,
      event: step.event,
      items: step.items.map((i) => ({
        product_id: i.productId,
        name: i.productName,
        size: i.size,
        quantity: i.quantity,
        price_cents: Math.round(i.price * 100),
      })),
      value_cents: step.items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.quantity, 0),
      order_number: step.orderNumber ?? null,
      channel: ctx.channel ?? null,
      utm_source: from?.utm_source ?? null,
      utm_medium: from?.utm_medium ?? null,
      utm_campaign: from?.utm_campaign ?? null,
      utm_content: from?.utm_content ?? null,
      utm_term: from?.utm_term ?? null,
      referrer: from?.referrer ?? null,
      landing: from?.landing ?? null,
    })
  );
}
