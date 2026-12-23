// The shape Google and Meta expect for products, orders and refunds. The browser
// (lib/track.ts) and the server (lib/order-tracking.ts, lib/shop-events.ts) both
// build their events here, so the two copies of one event cannot drift apart.

// A type only, so the product catalog is not loaded here.
import type { ResolvedLineItem } from '../data/products';

export interface OrderItem {
  id: string;
  name: string;
  variant?: string;
  /** Unit price actually paid, after any promo code, before tax. */
  price: number;
  quantity: number;
  /** Who makes it. Reported as "Busby" when not given. */
  brand?: string;
  /** Its line for a mattress ("Artisan", "Studio"), else what it is ("Adjustable Bases"). */
  category?: string;
  /** Dollars off the regular unit price: the sale markdown, plus any promo code on a paid order. */
  discount?: number;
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

/**
 * A cart line the server looked up in the product data (data/products.ts
 * `resolveLineItem`), as Google and Meta know it. The browser's copy of the same
 * step describes the product from the same data (lib/track.ts).
 */
export function orderItemFromLine(line: ResolvedLineItem): OrderItem {
  return {
    id: line.productId,
    name: line.productName,
    variant: line.size,
    price: line.price,
    quantity: line.quantity,
    brand: line.brand,
    category: line.category,
    ...(line.discount ? { discount: line.discount } : {}),
  };
}

export function itemsValue(items: OrderItem[]): number {
  return items.reduce((sum, i) => sum + i.price * i.quantity, 0);
}

/** GA4 `items`. */
export function gaItems(items: OrderItem[]) {
  return items.map((i) => ({
    item_id: i.id,
    item_name: i.name,
    item_brand: i.brand ?? 'Busby',
    ...(i.category ? { item_category: i.category } : {}),
    ...(i.variant ? { item_variant: i.variant } : {}),
    price: i.price,
    quantity: i.quantity,
    ...(i.discount && i.discount > 0 ? { discount: i.discount } : {}),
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

/** The one value every item has, or undefined when they differ or one has none. */
function shared(values: Array<string | undefined>): string | undefined {
  const [first] = values;
  return first && values.every((v) => v === first) ? first : undefined;
}

/**
 * Meta's product parameters. The pixel and the Conversions API copy of a step
 * are both built here and nowhere else, so Meta gets the same fields whichever
 * copy it keeps. The product name and its line are added when the whole event
 * is about one of each: a cart of two different beds has no single name.
 */
export function metaItemsData(items: OrderItem[], currency = 'USD', value = itemsValue(items)) {
  const name = shared(items.map((i) => i.name));
  const category = shared(items.map((i) => i.category));
  return {
    currency,
    value,
    content_type: 'product',
    content_ids: items.map((i) => i.id),
    contents: items.map((i) => ({ id: i.id, quantity: i.quantity, item_price: i.price })),
    num_items: items.reduce((n, i) => n + i.quantity, 0),
    ...(name ? { content_name: name } : {}),
    ...(category ? { content_category: category } : {}),
  };
}
