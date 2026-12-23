import { itemFacts } from '../data/products';
import { readAttribution, type Attribution } from './attribution';
import {
  gaItems,
  gaPurchaseParams,
  itemsValue,
  metaItemsData,
  purchaseEventId,
  type OrderItem,
  type TrackedOrder,
} from './event-shapes';
import { optOutNote } from './privacy';
import { firstTime, google, googleUserData, isLiveSite, meta, newEventId, tagsAllowed } from './tracker';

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
// Studio Go, which sells from its own buy box, adds three Google Analytics
// events of its own. They keep the name the offer launched under ("Grab and
// Go"), so its reports run on across the rename:
//
//   pickup or delivery picked      grab_and_go_fulfillment_select
//   came back from Stripe unpaid   grab_and_go_checkout_abandon
//   paid                           grab_and_go_purchase (next to purchase)
//
// Every step goes through lib/tracker.ts, which sends it only on mybusby.com,
// and only for a visitor who is not staff and has not opted out. Anywhere else
// each step is written to the browser console instead, so it can be checked
// without adding fake sales to the live ad data.

export type TrackItem = OrderItem;

type Params = Record<string, unknown>;

/**
 * Add what the product data says about an item: who makes it, which line it is
 * in, and how far below its regular price it is selling. Pages hand over only
 * the id, name, size and price; the server describes its copy of the step from
 * the same data, so the two match. What a page did say is kept.
 */
function described(item: TrackItem): TrackItem {
  const facts = itemFacts(item.id, item.variant);
  if (!facts) return item;
  const discount = item.discount ?? facts.discount;
  return {
    ...item,
    brand: item.brand ?? facts.brand,
    category: item.category ?? facts.category,
    ...(discount ? { discount } : {}),
  };
}

function googleCart(items: TrackItem[]): Params {
  return { currency: 'USD', value: itemsValue(items), items: gaItems(items) };
}

/** The server's copy of a step: for Meta, in case the pixel is blocked, and for our own tables. */
function serverCopy(event: 'ViewContent' | 'AddToCart', item: TrackItem, eventId: string) {
  // Not for a preview or a staff browser: there is nothing real to record.
  // And not for a visitor who opted out. The server may send Meta nothing
  // about them, and our own count of shopping steps leaves them out of every
  // step by choice (lib/shop-record.ts), so there is no reason to tell the
  // server what they looked at.
  if (!tagsAllowed()) return;
  fetch('/api/track', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, eventId, productId: item.id, size: item.variant, attribution: readAttribution() }),
    keepalive: true,
  }).catch(() => {});
}

export function trackViewItem(given: TrackItem) {
  const item = described(given);
  const eventId = newEventId('view');
  google('view_item', googleCart([item]));
  meta('ViewContent', metaItemsData([item]), { eventId });
  serverCopy('ViewContent', item, eventId);
}

export function trackAddToCart(given: TrackItem) {
  const item = described(given);
  const eventId = newEventId('cart');
  google('add_to_cart', googleCart([item]));
  meta('AddToCart', metaItemsData([item]), { eventId });
  serverCopy('AddToCart', item, eventId);
}

export function trackRemoveFromCart(items: TrackItem[]) {
  if (items.length) google('remove_from_cart', googleCart(items.map(described)));
}

export function trackViewCart(items: TrackItem[]) {
  google('view_cart', googleCart(items.map(described)));
}

/** What a checkout page adds to its /api/checkout request. */
export interface CheckoutTrackingFields {
  eventId: string;
  attribution: Attribution;
  /** Only ever `true`, and only for a visitor this page counts as opted out. */
  optedOut?: true;
}

/**
 * The customer pressed the button that opens Stripe. Returns what to add to the
 * /api/checkout request: the event id, so the server's copy matches this one,
 * and where the visitor came from, so the paid order can be tied to its ad.
 *
 * For a visitor this page counts as opted out it also says so, the way every
 * form on the site says it (lib/privacy.ts `optOutNote`). The page can know
 * what the server cannot see: it places a visitor in Europe by the device's
 * clock, the server only by where the request comes from. The page has told
 * that visitor sharing is off, and the server keeps the promise on its word:
 * no id of theirs goes to Stripe, and the paid order is reported to nobody.
 * For everyone else the request is exactly as it was.
 */
export function trackBeginCheckout(given: TrackItem[], extra: Params = {}): CheckoutTrackingFields {
  const items = given.map(described);
  const eventId = newEventId('checkout');
  google('begin_checkout', { ...googleCart(items), ...extra });
  meta('InitiateCheckout', metaItemsData(items), { eventId });
  return { eventId, attribution: readAttribution(), ...optOutNote() };
}

/** What /api/checkout/confirm answers for a paid order. */
export interface ConfirmedOrder {
  livemode: boolean;
  order: TrackedOrder;
  ads?: { sendTo: string; userData?: Params };
  /**
   * Only ever `true`: the server's copy is the one Google Analytics gets
   * (lib/order-shapes.ts `serverOwnsPurchase`). The checkout noted no Google
   * Analytics id, so the server reports the order under a stand-in id, and a
   * copy from this browser under its own id would be a second sale to Google.
   */
  purchaseSent?: boolean;
}

/** True the first time this browser is handed an order, false on every reload after. */
function firstSight(orderId: string): boolean {
  try {
    // Orders counted before this check moved to lib/tracker.ts were marked under this older name.
    if (localStorage.getItem(`bb_order_${orderId}`)) return false;
  } catch {
    // Storage blocked: Google and Meta still drop a repeat of the same order number.
  }
  return firstTime(`order_${orderId}`);
}

/**
 * Count a paid order once per browser, however often its page is reopened.
 *
 * With `purchaseSent` only the Google Analytics purchase is left out, the way
 * a booking's page leaves out its lead when the server sent it. Meta's pixel
 * copy still goes (Meta matches it to the server's by event id), and so do the
 * Google Ads conversion, which only ever comes from the browser, and Studio
 * Go's own count.
 */
export function trackPurchase({ livemode, order, ads, purchaseSent }: ConfirmedOrder) {
  if (!firstSight(order.id)) return;
  // A Stripe test order is not a sale, even on the live site.
  if (!livemode && isLiveSite()) return;

  if (!purchaseSent) google('purchase', gaPurchaseParams(order));
  meta(
    'Purchase',
    { ...metaItemsData(order.items, order.currency, order.value), order_id: order.id },
    { eventId: purchaseEventId(order.id) }
  );

  if (ads) {
    googleUserData(ads.userData);
    google('conversion', {
      send_to: ads.sendTo,
      value: order.value,
      currency: order.currency,
      transaction_id: order.id,
    });
  }

  // Studio Go's own count of its sales. It rides on the order the server
  // confirmed, not on the page address, so a reload, a test order or a typed-in
  // link cannot add one. Only Studio Go orders say how they will be collected.
  if (order.fulfillment === 'pickup' || order.fulfillment === 'delivery') {
    google('grab_and_go_purchase', { fulfillment: order.fulfillment, transaction_id: order.id });
  }
}

/** Studio Go: the shopper picked store pickup or delivery. */
export function trackFulfillmentChoice(fulfillment: 'pickup' | 'delivery') {
  google('grab_and_go_fulfillment_select', { fulfillment });
}

let abandonReported = false;

/**
 * Studio Go: the shopper came back from Stripe without paying. Counted once per
 * page load, however many times the page draws the note that says so.
 */
export function trackCheckoutAbandon() {
  if (abandonReported) return;
  abandonReported = true;
  google('grab_and_go_checkout_abandon');
}
