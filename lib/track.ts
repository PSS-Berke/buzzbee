import { readAttribution } from './attribution';
import {
  gaItems,
  gaPurchaseParams,
  itemsValue,
  metaItemsData,
  purchaseEventId,
  type OrderItem,
  type TrackedOrder,
} from './event-shapes';

// Every shopping step the site reports from the browser, in one place, so
// Google and Meta always see the same step with the same products and value:
//
//   step               Google Analytics     Meta
//   product page       view_item            ViewContent
//   add to cart        add_to_cart          AddToCart
//   remove from cart   remove_from_cart
//   cart page          view_cart
//   off to payment     begin_checkout       InitiateCheckout
//   paid               purchase             Purchase
//
// Nothing here runs between "off to payment" and "paid": that is Stripe's page.
//
// Only mybusby.com reports. On a preview or a local run each step is written to
// the browser console instead, so it can be checked without adding fake sales
// to the live ad data.

declare global {
  interface Window {
    gtag?: (...args: unknown[]) => void;
    fbq?: (...args: unknown[]) => void;
  }
}

export type TrackItem = OrderItem;

type Params = Record<string, unknown>;

function isLiveSite(): boolean {
  return /^(www\.)?mybusby\.com$/.test(window.location.hostname);
}

function google(name: string, params: Params) {
  if (isLiveSite()) window.gtag?.('event', name, params);
  else console.info('[tracking preview] google', name, JSON.stringify(params));
}

function meta(name: string, params: Params, eventId: string) {
  if (isLiveSite()) window.fbq?.('track', name, params, { eventID: eventId });
  else console.info('[tracking preview] meta', name, JSON.stringify({ ...params, eventID: eventId }));
}

function newEventId(prefix: string): string {
  // randomUUID is missing on older phones.
  const id =
    globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}-${id}`;
}

function googleCart(items: TrackItem[]): Params {
  return { currency: 'USD', value: itemsValue(items), items: gaItems(items) };
}

/** The server's copy of a step: for Meta, in case the pixel is blocked, and for our own tables. */
function serverCopy(event: 'ViewContent' | 'AddToCart', item: TrackItem, eventId: string) {
  if (!isLiveSite()) return;
  fetch('/api/track', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, eventId, productId: item.id, size: item.variant, attribution: readAttribution() }),
    keepalive: true,
  }).catch(() => {});
}

export function trackViewItem(item: TrackItem) {
  const eventId = newEventId('view');
  google('view_item', googleCart([item]));
  meta('ViewContent', { ...metaItemsData([item]), content_name: item.name }, eventId);
  serverCopy('ViewContent', item, eventId);
}

export function trackAddToCart(item: TrackItem) {
  const eventId = newEventId('cart');
  google('add_to_cart', googleCart([item]));
  meta('AddToCart', { ...metaItemsData([item]), content_name: item.name }, eventId);
  serverCopy('AddToCart', item, eventId);
}

export function trackRemoveFromCart(items: TrackItem[]) {
  if (items.length) google('remove_from_cart', googleCart(items));
}

export function trackViewCart(items: TrackItem[]) {
  google('view_cart', googleCart(items));
}

/**
 * The customer pressed the button that opens Stripe. Returns what to add to the
 * /api/checkout request: the event id, so the server's copy matches this one,
 * and where the visitor came from, so the paid order can be tied to its ad.
 */
export function trackBeginCheckout(items: TrackItem[], extra: Params = {}) {
  const eventId = newEventId('checkout');
  google('begin_checkout', { ...googleCart(items), ...extra });
  meta('InitiateCheckout', metaItemsData(items), eventId);
  return { eventId, attribution: readAttribution() };
}

/** What /api/checkout/confirm answers for a paid order. */
export interface ConfirmedOrder {
  livemode: boolean;
  order: TrackedOrder;
  ads?: { sendTo: string; userData?: Params };
}

/** Count a paid order once per browser, however often its page is reopened. */
export function trackPurchase({ livemode, order, ads }: ConfirmedOrder) {
  const key = `bb_order_${order.id}`;
  try {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, '1');
  } catch {
    // Storage blocked: Google and Meta still drop a repeat of the same order number.
  }
  // A Stripe test order is not a sale, even on the live site.
  if (!livemode && isLiveSite()) return;

  google('purchase', gaPurchaseParams(order));
  meta(
    'Purchase',
    { ...metaItemsData(order.items, order.currency, order.value), order_id: order.id },
    purchaseEventId(order.id)
  );

  if (ads) {
    if (ads.userData && isLiveSite()) window.gtag?.('set', 'user_data', ads.userData);
    google('conversion', {
      send_to: ads.sendTo,
      value: order.value,
      currency: order.currency,
      transaction_id: order.id,
    });
  }
}
