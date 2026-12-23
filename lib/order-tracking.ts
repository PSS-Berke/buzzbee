import 'server-only';
import { randomBytes } from 'node:crypto';
import type Stripe from 'stripe';
import { adsSendTo } from './booking-shapes';
import { sendGa } from './ga-server';
import { mq } from './marketing-db';
import { sendMeta } from './meta-server';
import { googleContact, newOrderNumber } from './order-events';
import { ordersMarkedDoNotReport, sendStateOf } from './order-queries';
import {
  adsContactAllowed,
  checkoutMetadata,
  contactOf,
  refundNoticeDone,
  refundOutcome,
  reportPurchase,
  type CheckoutVisitor,
  type OrderSenders,
  type RefundOutcome,
} from './order-shapes';
import { recordSkip, sendOnce } from './send-once';

// Counts each online order in Google Analytics and Meta from the server.
//
// Payment happens on Stripe's own page, where no Google or Meta tag runs, and a
// customer who closes the tab there never loads our order-confirmed page. So
// the visitor's ad and analytics ids are written onto the Checkout Session when
// it is created (checkoutTracking) and read back once it is paid (trackPurchase),
// whichever way the site hears about the payment.
//
// The order-confirmed page also reports the sale from the browser. Both copies
// carry the same order number, and Google and Meta each keep one. Each does so
// within limits, and the server keeps inside them: Meta merges two copies for
// two days only, so a late try is not sent there again, and Google only for
// one visitor, so where the server has to stand in for the visitor's id the
// page leaves its own copy out (lib/order-shapes.ts `reportPurchase`,
// `serverOwnsPurchase`).
//
// Three callers can hear about one payment in the same second. Each platform is
// sent the order through lib/send-once.ts, which lets exactly one of them send
// and writes down how it went.
//
// Never sent: a Stripe test order, an order opened on a preview, an order from
// a staff browser, and an order from a buyer who opted out of sharing with
// Google and Meta. All four are decided from what was frozen on the checkout
// when it opened. Nor is an order paid more than two weeks ago: by then it has
// been counted or it never will be, and an old link must not count it again.
// Nor an order, or a refund on it, whose buyer has since asked to be forgotten
// (scripts/erase-person.mjs leaves the order marked "do not report"). The
// order-confirmed page is not handed such an order either (`markedDoNotReport`).
//
// The decisions themselves live in lib/order-shapes.ts, where tests run them
// with made-up senders. This file gives them the live ones.

export { toTrackedOrder } from './order-shapes';

export interface CheckoutTracking {
  orderNumber: string;
  metadata: Record<string, string>;
}

/** A new order number, and the notes that let the paid order find its way back to the ad that brought it. */
export function checkoutTracking(ctx: CheckoutVisitor, fulfillment?: 'pickup' | 'delivery'): CheckoutTracking {
  const orderNumber = newOrderNumber(new Date(), () => randomBytes(1)[0]);
  return { orderNumber, metadata: checkoutMetadata(orderNumber, ctx, fulfillment) };
}

/**
 * For a checkout whose visitor could not be read at all. It still gets its
 * order number, and is marked as not to be reported: without knowing whether
 * the buyer opted out, telling Google and Meta would be a guess.
 */
export function untrackedCheckout(fulfillment?: 'pickup' | 'delivery'): CheckoutTracking {
  const orderNumber = newOrderNumber(new Date(), () => randomBytes(1)[0]);
  return { orderNumber, metadata: { order_number: orderNumber, ads_opt_out: '1', ...(fulfillment ? { fulfillment } : {}) } };
}

/** The database gets this long to answer. A slow one must not hold an order up. */
const LEDGER_MS = 4000;

/** What a read of the database answers, or null when it fails or takes too long. Never throws. */
async function readOrNull<T>(what: string, read: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), LEDGER_MS);
      }),
    ]);
  } catch (err) {
    console.error(`[order-tracking] could not read ${what}`, err instanceof Error ? err.name : 'error');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The live senders and the live log of sends. */
const live: OrderSenders = {
  sendOnce,
  recordSkip,
  sendGa,
  sendMeta,
  // Not knowing reads as "still being sent": the order is looked at again later.
  sendState: (key) => readOrNull('the log of sends', () => sendStateOf(mq, key)),
  async doNotReport(orderNumber) {
    // Only the live site sends anything, so only there is there something to
    // hold back. A preview is not made to wait on a database it may not have.
    if (process.env.VERCEL_ENV !== 'production') return false;
    const marked = await readOrNull('the do-not-report markers', () => ordersMarkedDoNotReport(mq, [orderNumber]));
    return marked ? marked.length > 0 : null;
  },
};

/**
 * Is this order marked "do not report"? For the order-confirmed route, which
 * must not hand such an order to a browser to count
 * (lib/order-shapes.ts `orderForBrowser`). Null when the database does not say
 * in time. Always false off the live site. Never throws.
 */
export function markedDoNotReport(orderNumber: string): Promise<boolean | null> {
  return live.doNotReport(orderNumber);
}

/**
 * Report a paid order to GA4 and Meta, each once. Returns true when the order
 * is dealt with: every platform took it, already had it, or was deliberately
 * not told. False when a send failed or is still on its way, so the caller
 * leaves the order to be tried again. Never throws.
 */
export async function trackPurchase(session: Stripe.Checkout.Session, paidAt: Date): Promise<boolean> {
  try {
    return await reportPurchase(live, session, paidAt);
  } catch (err) {
    console.error('[order-tracking] purchase not reported', session.id, err);
    return false;
  }
}

/**
 * Take a refund off GA4's revenue, once, and say how the try ended. Meta has
 * no refund event to send. `newCents` is what this refund gave back;
 * `totalCents` is everything refunded on the payment so far, which is what
 * tells one refund from a repeat of the same notice. Never throws: a try that
 * broke reads as "not_yet".
 */
export async function tryRefund(
  session: Stripe.Checkout.Session,
  refund: { newCents: number; totalCents: number }
): Promise<RefundOutcome> {
  try {
    return await refundOutcome(live, session, refund);
  } catch (err) {
    console.error('[order-tracking] refund not reported', session.id, err);
    return 'not_yet';
  }
}

/**
 * `tryRefund` as the webhook needs it: false when the refund was not sent and
 * another try may work, so Stripe is asked to send its notice again
 * (lib/order-shapes.ts `refundNoticeDone` has the rule). Never throws.
 */
export async function trackRefund(
  session: Stripe.Checkout.Session,
  refund: { newCents: number; totalCents: number }
): Promise<boolean> {
  return refundNoticeDone(await tryRefund(session, refund));
}

export interface GoogleAdsPurchase {
  /** "AW-<account>/<conversion label>" */
  sendTo: string;
  userData?: Record<string, unknown>;
}

/**
 * What the order-confirmed page needs to report the sale to Google Ads itself,
 * with hashed contact details so Google can match a buyer whose click id was
 * lost. Undefined until GOOGLE_ADS_PURCHASE_SEND_TO is set, and when what it
 * holds is not a conversion in our own Google Ads account (the same check the
 * booking setting gets, lib/booking-shapes.ts `adsSendTo`): the tag on the page
 * only knows our account, so anything else would be sent nowhere while the
 * setting looked switched on.
 *
 * The page asks for this with the session id from its URL. URLs end up in
 * browser history and analytics, so the contact details (hashed or not) are only
 * handed out in the first hour, and never for a buyer who opted out or an order
 * from a staff browser.
 */
export function googleAdsPurchase(session: Stripe.Checkout.Session, paidAt: Date): GoogleAdsPurchase | undefined {
  const sendTo = adsSendTo(process.env.GOOGLE_ADS_PURCHASE_SEND_TO);
  if (!sendTo) return undefined;
  const userData = adsContactAllowed(session, paidAt) ? googleContact(contactOf(session)) : undefined;
  return { sendTo, ...(userData ? { userData } : {}) };
}
