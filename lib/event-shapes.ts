// The shape Google and Meta expect for products, orders and refunds. The browser
// (lib/track.ts) and the server (lib/order-tracking.ts, lib/shop-events.ts) both
// build their events here, so the two copies of one event cannot drift apart.

export interface OrderItem {
  id: string;
  name: string;
  variant?: string;
  /** Unit price actually paid, after any promo code, before tax. */
  price: number;
  quantity: number;
}

/** What the browser and the server both report for one order. */
export interface TrackedOrder {
  /** Order number. The same on every copy: this is what stops double counting. */
  id: string;
  /** Goods only, after discounts. Google's rule: leave tax and shipping out. */
  value: number;
  tax: number;
  shipping: number;
  currency: string;
  items: OrderItem[];
  fulfillment?: string;
}

/** Meta's copies of one event share this id, so it keeps one of them. */
export function purchaseEventId(orderId: string): string {
  return `purchase-${orderId}`;
}

export function itemsValue(items: OrderItem[]): number {
  return items.reduce((sum, i) => sum + i.price * i.quantity, 0);
}

/** GA4 `items`. */
export function gaItems(items: OrderItem[]) {
  return items.map((i) => ({
    item_id: i.id,
    item_name: i.name,
    ...(i.variant ? { item_variant: i.variant } : {}),
    price: i.price,
    quantity: i.quantity,
  }));
}

/** GA4 `purchase` parameters, the same from the browser and the server. */
export function gaPurchaseParams(order: TrackedOrder) {
  return {
    transaction_id: order.id,
    value: order.value,
    tax: order.tax,
    shipping: order.shipping,
    currency: order.currency,
    ...(order.fulfillment ? { fulfillment: order.fulfillment } : {}),
    items: gaItems(order.items),
  };
}

/**
 * GA4 `refund` parameters. `refunded` and `paid` are what Stripe moved, tax
 * included, so the goods value given back is the same share of the order value.
 * A full refund also lists the items, which is how GA takes them off item reports.
 */
export function gaRefundParams(order: TrackedOrder, refunded: number, paid: number) {
  const share = paid > 0 ? Math.min(1, refunded / paid) : 0;
  return {
    transaction_id: order.id,
    value: Math.round(order.value * share * 100) / 100,
    currency: order.currency,
    ...(share === 1 ? { items: gaItems(order.items) } : {}),
  };
}

/** Meta's product parameters, for the pixel and the Conversions API alike. */
export function metaItemsData(items: OrderItem[], currency = 'USD', value = itemsValue(items)) {
  return {
    currency,
    value,
    content_type: 'product',
    content_ids: items.map((i) => i.id),
    contents: items.map((i) => ({ id: i.id, quantity: i.quantity, item_price: i.price })),
    num_items: items.reduce((n, i) => n + i.quantity, 0),
  };
}
