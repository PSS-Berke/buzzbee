import 'server-only';
import type Stripe from 'stripe';
import { stripeClient } from './stripe';
import { sendAdminOrderEmail, type OrderPayload } from './email';
import { mq } from './marketing-db';
import { refundLinesOfPayments, refundsOfRefundedPayments } from './order-queries';
import { REFUND_SEND, refundLookCap, reportMissedRefundsWith, type MissedRefundsResult } from './order-shapes';
import { saveOrder, saveRefunds } from './shop-record';
import {
  googleAdsPurchase,
  toTrackedOrder,
  trackPurchase,
  trackRefund,
  tryRefund,
  type GoogleAdsPurchase,
} from './order-tracking';
import type { TrackedOrder } from './event-shapes';
import { isProduction } from './request-context';

// This turns a paid Checkout Session into the internal "New order" email, one
// counted sale in Google Analytics and Meta (lib/order-tracking.ts), and one row
// in our own orders table (lib/shop-record.ts). Each works without the others.
//
// Three callers reach it for the same order:
// - the order-confirmed page (works with no Stripe setup). It answers its
//   customer after a short wait and lets the work finish behind the reply.
// - the Stripe webhook (works even if the customer closes the tab before the
//   redirect, once STRIPE_WEBHOOK_SECRET is set)
// - the nightly order check (app/api/cron/orders), for anything both missed
//
// What is done is noted on the Stripe payment, so a later caller skips it. Two
// callers arriving together are still safe: the email has a Resend idempotency
// key per session, the log of sends lets one of them report the sale to each of
// Google and Meta (lib/send-once.ts), and the orders table takes a session once.
//
// A refund has two callers: the Stripe webhook, when Stripe says a refund was
// made, and the nightly order check, for a refund the webhook never reported
// (`reportMissedRefunds`). The log of sends lets one of them take it off
// Google's revenue.
//
// The server never reports an order, or a refund on it, that
// scripts/erase-person.mjs left marked "do not report", whichever of these
// callers asks (lib/order-shapes.ts `reportPurchase` and `refundOutcome` both
// look for the marker first). Nor is the order handed to the order-confirmed
// page, whose browser would otherwise count it by itself
// (app/api/checkout/confirm/route.ts asks for the marker too).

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

/** A paid order as soon as Stripe has been read, with the slow work (email, count, save) still under way. */
export interface OpenedOrder {
  status: 'paid';
  livemode: boolean;
  order: TrackedOrder;
  ads?: GoogleAdsPurchase;
  /** When the customer paid. */
  paidAt: Date;
  /** What was frozen on the checkout when it opened (lib/order-shapes.ts `checkoutMetadata`). For the server's eyes only. */
  notes: Record<string, string>;
  /** Settles when the email, the count and the save are done, with whether the email went out. Never rejects. */
  finished: Promise<boolean>;
}

/**
 * Read a Checkout Session and, if it is paid, start emailing, counting and
 * saving it. Answers as soon as Stripe has been read, without waiting for that
 * work: the order-confirmed page has a customer looking at it, and a slow
 * Google or Meta must not keep the page's own count waiting. Whoever calls
 * this must see `finished` through (await it, or hand it to `after()`).
 */
export async function openOrder(sessionId: string): Promise<{ status: 'unpaid' } | OpenedOrder> {
  const stripe = stripeClient();
  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ORDER_EXPAND });
  if (session.payment_status === 'unpaid') return { status: 'unpaid' };

  // Null only for an order a promo code made free.
  const payment = typeof session.payment_intent === 'object' ? session.payment_intent : null;
  const paidAt = new Date((payment?.created ?? session.created) * 1000);

  // Started first, so nothing that goes wrong in describing the order below can
  // leave the team without its email.
  const finished = finishOrder(stripe, session, payment, paidAt);
  try {
    return {
      status: 'paid',
      livemode: session.livemode,
      order: toTrackedOrder(session),
      ads: googleAdsPurchase(session, paidAt),
      paidAt,
      notes: session.metadata ?? {},
      finished,
    };
  } catch (err) {
    // The caller never gets `finished` to see through, so it is seen through here.
    await finished;
    throw err;
  }
}

/** The email, the count and the save, then the note on the payment that says what is done. Returns whether the email went out. Never throws. */
async function finishOrder(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  payment: Stripe.PaymentIntent | null,
  paidAt: Date
): Promise<boolean> {
  try {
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
    return emailed;
  } catch (err) {
    // Reads as "email not sent", so the webhook asks Stripe to try again.
    console.error('[order-alert] order not finished', session.id, err);
    return false;
  }
}

/**
 * Email, count and save a Checkout Session if it is paid, and wait until all of
 * it is done. Safe to call any number of times. `emailed` is false when the
 * email failed, so the webhook can ask Stripe to try again.
 */
export async function processOrder(sessionId: string): Promise<OrderResult> {
  const opened = await openOrder(sessionId);
  if (opened.status === 'unpaid') return opened;
  const emailed = await opened.finished;
  const { livemode, order, ads, paidAt } = opened;
  return { status: 'done', livemode, order, ads, emailed, paidAt };
}

/** The paid order a payment belongs to, as Stripe holds it. Null when Stripe has no order for it. */
async function orderOfPayment(paymentIntentId: string): Promise<Stripe.Checkout.Session | null> {
  const stripe = stripeClient();
  const { data } = await stripe.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 });
  if (!data[0]) return null;
  return stripe.checkout.sessions.retrieve(data[0].id, { expand: ORDER_EXPAND });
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
  await saveRefunds({ payment_intent: paymentIntentId });
  const session = await orderOfPayment(paymentIntentId);
  if (!session) return true;
  return trackRefund(session, refund);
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

/** The nightly check reports at most this many refunds a night. A shop this size refunds a handful a month. */
const MISSED_REFUNDS_A_NIGHT = 20;
/**
 * How long the nightly look at refunds may take on an ordinary night. It
 * shares its minute with the order check before it and the housekeeping after
 * it, and each refund means two questions to Stripe and one send to Google.
 * On a night when the order check ran long it gets less (`reportMissedRefunds`).
 */
const MISSED_REFUNDS_MS = 15_000;
/**
 * No refund is started with less than this left of that time: what Google's
 * sender allows itself for one send (lib/ga-server.ts). A send that has begun
 * is always waited for, so this is what keeps the look near its time. With
 * fifteen seconds in all, refunds are started in the first five, which is a
 * handful a night. More than that are picked up over the following nights.
 */
const ROOM_FOR_ONE_MS = 10_000;
/** How long Stripe gets to hand over one order. Past that, the refund is left for tomorrow night. */
const READ_ORDER_MS = 4000;
/**
 * With less time than this the look is not started at all: it could not be
 * sure of reading our own record, and a look that breaks off halfway only
 * writes a failure into the log.
 */
const LOOK_NEEDS_MS = 2000;

/** "This table does not exist": no order has been saved yet, so there is no refund to look at. */
function isMissingTable(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === '42P01');
}

/**
 * Tell Google Analytics about any refund of the last `days` days that the
 * Stripe webhook did not report: it was down, or it was never set up. Without
 * this, such a refund stays in Google's revenue for good.
 *
 * Call it after `saveRefunds` for the same days, and only when that answered
 * that every refund was saved: it reads the refunds from our own tables and
 * adds them up. Each one is reported the way `processRefund` reports the
 * webhook's (the order read from Stripe, then `tryRefund`), so an order from a
 * buyer who opted out, a staff order, a test order and an order marked "do not
 * report" are left out exactly as the webhook leaves them out, and a refund
 * both hear of is sent once (lib/order-shapes.ts `reportMissedRefundsWith` has
 * the rules).
 *
 * Live site only: a preview may share the database and the Stripe account, and
 * reports nothing. Never throws. It stops starting refunds in time to end
 * within its own time. A refund that is already being sent is seen through, so
 * on a night when Stripe, the database and Google are all slow it can run
 * over, by one refund at most.
 *
 * `timeMs` is how much of the nightly run's minute the look may have. With
 * less than its usual time it starts fewer refunds, with less than one send
 * needs it starts none and only counts, and with next to nothing it is left
 * for tomorrow night (`outOfTime`). The housekeeping after it, with the alert
 * email at its end, is not to be squeezed out by a slow night here.
 */
export async function reportMissedRefunds(
  days: number,
  timeMs?: number
): Promise<{ ran: false; outOfTime?: true } | ({ ran: true } & MissedRefundsResult)> {
  if (!isProduction()) return { ran: false };
  const capMs = refundLookCap(MISSED_REFUNDS_MS, timeMs, LOOK_NEEDS_MS);
  if (capMs === null) {
    console.log('[order-alert] nightly look at refunds left for tomorrow night: the run is out of time');
    return { ran: false, outOfTime: true };
  }
  const result = await reportMissedRefundsWith(
    {
      savedRefunds: async (within) => {
        try {
          return await refundsOfRefundedPayments(mq, within);
        } catch (err) {
          if (isMissingTable(err)) return [];
          throw err;
        }
      },
      refundLines: (paymentIds) => refundLinesOfPayments(mq, REFUND_SEND, paymentIds),
      orderOf: orderOfPayment,
      report: tryRefund,
    },
    { days, atMost: MISSED_REFUNDS_A_NIGHT, capMs, roomMs: ROOM_FOR_ONE_MS, readMs: READ_ORDER_MS }
  );
  // A quiet night says nothing. `unsure`, `gaveUp` and `noAnswer` are worth a
  // line too: such a refund is not reported from here, and somebody may want
  // to check it in Google by hand. The first two count only what the log of
  // sends cannot account for. The third counts what the log itself is not
  // sure of: a send that timed out, or was begun and never heard from again.
  if (result.missed || result.unsure || result.gaveUp || result.noAnswer || result.failed) {
    console.log('[order-alert] nightly look at refunds', JSON.stringify(result));
  }
  return { ran: true, ...result };
}
