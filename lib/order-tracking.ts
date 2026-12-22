import 'server-only';
import { randomBytes } from 'node:crypto';
import type { NextRequest } from 'next/server';
import type Stripe from 'stripe';
import { channelLabel, creditedTouch, describeAttribution, type Attribution } from './attribution';
import { gaIdsFromCookies, postGaEvents } from './ga-server';
import { metaVisitor, postMetaEvent, type MetaVisitor } from './meta-server';
import { gaPurchaseParams, gaRefundParams, metaItemsData, purchaseEventId, type TrackedOrder } from './event-shapes';
import { googleContact, metaContact, newOrderNumber, type OrderContact } from './order-events';
import { getClientIp } from './rate-limit';
import { SITE_URL } from './site';

// Counts each online order in Google Analytics and Meta from the server.
//
// Payment happens on Stripe's own page, where no Google or Meta tag runs, and a
// customer who closes the tab there never loads our order-confirmed page. So
// the visitor's ad and analytics ids are written onto the Checkout Session when
// it is created (checkoutTracking) and read back once it is paid (trackPurchase),
// whichever way the site hears about the payment.
//
// The order-confirmed page also reports the sale from the browser. Both copies
// carry the same order number, and Google and Meta each keep one.
//
// Only live orders are sent. A Stripe test-mode order is logged and goes nowhere.

const METADATA_MAX = 500; // Stripe's limit on a metadata value.

export interface CheckoutTracking {
  orderNumber: string;
  metadata: Record<string, string>;
  visitor: MetaVisitor;
}

/** Everything a paid order needs to find its way back to the ad that brought it. */
export function checkoutTracking(req: NextRequest, attribution: Attribution | undefined): CheckoutTracking {
  const cookieHeader = req.headers.get('cookie');
  const optedOut = req.headers.get('sec-gpc') === '1';
  const { clientId, sessionId } = gaIdsFromCookies(cookieHeader);
  // The latest arrival that came from a Meta ad; the first one if the latest did not.
  const metaTouch = attribution?.last?.fbclid ? attribution.last : attribution?.first;
  const visitor = metaVisitor({
    cookieHeader,
    ip: getClientIp(req),
    userAgent: req.headers.get('user-agent'),
    fbclid: metaTouch?.fbclid,
    fbclidAt: metaTouch?.at,
    optedOut,
  });
  const orderNumber = newOrderNumber(new Date(), () => randomBytes(1)[0]);
  const credited = creditedTouch(attribution);

  const candidates: Record<string, string | undefined> = {
    order_number: orderNumber,
    came_from: describeAttribution(attribution)?.oneLine.slice(0, METADATA_MAX),
    channel: credited && channelLabel(credited),
    utm_source: credited?.utm_source,
    utm_medium: credited?.utm_medium,
    utm_campaign: credited?.utm_campaign,
    utm_content: credited?.utm_content,
    ga_client_id: clientId,
    ga_session_id: sessionId,
    meta_fbp: visitor.fbp,
    meta_fbc: visitor.fbc,
    gclid: attribution?.last?.gclid ?? attribution?.first?.gclid,
    visitor_ip: visitor.ip,
    visitor_browser: visitor.userAgent?.slice(0, METADATA_MAX),
    ads_opt_out: optedOut ? '1' : undefined,
  };
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidates)) {
    // A cut-off id is worse than none: it would point at nobody.
    if (value && value.length <= METADATA_MAX) metadata[key] = value;
  }
  return { orderNumber, metadata, visitor };
}

const dollars = (cents: number | null | undefined) => (cents ?? 0) / 100;

/** Needs the session retrieved with `line_items.data.price.product` expanded. */
export function toTrackedOrder(session: Stripe.Checkout.Session): TrackedOrder {
  const paymentIntentId =
    typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  const discount = session.total_details?.amount_discount ?? 0;
  return {
    // Orders opened before order numbers existed fall back to Stripe's payment id.
    id: session.metadata?.order_number ?? paymentIntentId ?? session.id.slice(-24),
    value: dollars((session.amount_subtotal ?? 0) - discount),
    tax: dollars(session.total_details?.amount_tax),
    shipping: dollars(session.total_details?.amount_shipping),
    currency: (session.currency ?? 'usd').toUpperCase(),
    fulfillment: session.metadata?.fulfillment,
    items: (session.line_items?.data ?? []).map((li) => {
      const product = li.price?.product;
      const tags = product && typeof product === 'object' && !product.deleted ? product.metadata : undefined;
      const quantity = li.quantity ?? 1;
      return {
        id: tags?.product_id ?? li.description ?? 'unknown',
        name: tags?.product_name ?? li.description ?? 'Item',
        variant: tags?.size,
        price: Math.round((li.amount_subtotal - li.amount_discount) / quantity) / 100,
        quantity,
      };
    }),
  };
}

function contactOf(session: Stripe.Checkout.Session): OrderContact {
  const customer = session.customer_details;
  const ship = session.collected_information?.shipping_details;
  return {
    email: customer?.email,
    phone: customer?.phone,
    name: customer?.name ?? ship?.name,
    address: ship?.address ?? customer?.address,
  };
}

/**
 * Report a paid order to GA4 and Meta. Returns false only when a send that
 * should have worked failed, so the caller can leave the order to be retried.
 */
export async function trackPurchase(session: Stripe.Checkout.Session, paidAt: Date): Promise<boolean> {
  const order = toTrackedOrder(session);
  if (!session.livemode) {
    console.log('[order-tracking] test order, not sent', JSON.stringify(order));
    return true;
  }
  const m = session.metadata ?? {};
  const optedOut = m.ads_opt_out === '1';

  const [ga, meta] = await Promise.all([
    postGaEvents({
      clientId: m.ga_client_id,
      sessionId: m.ga_session_id,
      at: paidAt,
      adsOptOut: optedOut,
      events: [{ name: 'purchase', params: gaPurchaseParams(order) }],
    }),
    postMetaEvent({
      name: 'Purchase',
      eventId: purchaseEventId(order.id),
      at: paidAt,
      sourceUrl: `${SITE_URL}/checkout/success`,
      visitor: {
        fbp: m.meta_fbp,
        fbc: m.meta_fbc,
        ip: m.visitor_ip,
        userAgent: m.visitor_browser,
        optedOut,
      },
      contact: metaContact(contactOf(session)),
      customData: { ...metaItemsData(order.items, order.currency, order.value), order_id: order.id },
    }),
  ]);
  // Without its secret a platform is switched off, which is not a failure.
  const gaOk = ga || !process.env.GA_MP_API_SECRET?.trim();
  const metaOk = meta || !process.env.META_CAPI_TOKEN?.trim();
  return gaOk && metaOk;
}

/** Take a refund off GA4's revenue. Meta has no refund event to send. */
export async function trackRefund(session: Stripe.Checkout.Session, refundedCents: number): Promise<void> {
  const order = toTrackedOrder(session);
  if (!session.livemode) {
    console.log('[order-tracking] test refund, not sent', order.id, refundedCents);
    return;
  }
  const m = session.metadata ?? {};
  // An order from before this tracking existed was never counted, so there is nothing to take off.
  if (!m.order_number) return;
  await postGaEvents({
    clientId: m.ga_client_id,
    adsOptOut: m.ads_opt_out === '1',
    events: [{ name: 'refund', params: gaRefundParams(order, refundedCents, session.amount_total ?? 0) }],
  });
}

export interface GoogleAdsPurchase {
  /** "AW-<account>/<conversion label>" */
  sendTo: string;
  userData?: Record<string, unknown>;
}

/**
 * What the order-confirmed page needs to report the sale to Google Ads itself,
 * with hashed contact details so Google can match a buyer whose click id was
 * lost. Undefined until GOOGLE_ADS_PURCHASE_SEND_TO is set.
 *
 * The page asks for this with the session id from its URL. URLs end up in
 * browser history and analytics, so the contact details (hashed or not) are only
 * handed out in the first hour, and never to someone who opted out.
 */
export function googleAdsPurchase(session: Stripe.Checkout.Session, paidAt: Date): GoogleAdsPurchase | undefined {
  const sendTo = process.env.GOOGLE_ADS_PURCHASE_SEND_TO?.trim();
  if (!sendTo) return undefined;
  const fresh = Date.now() - paidAt.getTime() < 60 * 60 * 1000;
  const userData =
    fresh && session.metadata?.ads_opt_out !== '1' ? googleContact(contactOf(session)) : undefined;
  return { sendTo, ...(userData ? { userData } : {}) };
}
