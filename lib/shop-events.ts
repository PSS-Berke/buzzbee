import 'server-only';
import type { ResolvedLineItem } from '@/data/products';
import { metaItemsData } from './event-shapes';
import { postMetaEvent, type MetaVisitor } from './meta-server';
import { metaContact } from './order-events';

// Server copies of the shopping steps before a purchase, for Meta only. The
// browser pixel sends the same step under the same event id and Meta keeps one.
// Google gets these steps from the browser alone: Analytics can only match up
// two copies of a purchase, so a server copy here would count twice.

export type ShopEventName = 'ViewContent' | 'AddToCart' | 'InitiateCheckout';

/** Made by lib/track.ts in the browser. */
export function isEventId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z]+-[0-9a-z-]{8,60}$/i.test(value);
}

export async function sendShopEvent(opts: {
  name: ShopEventName;
  eventId: string;
  items: ResolvedLineItem[];
  visitor: MetaVisitor;
  email?: string;
  sourceUrl: string;
}): Promise<void> {
  // Previews and local runs must not reach the live ad data.
  if (process.env.VERCEL_ENV !== 'production') return;
  const items = opts.items.map((i) => ({
    id: i.productId,
    name: i.productName,
    variant: i.size,
    price: i.price,
    quantity: i.quantity,
  }));
  await postMetaEvent({
    name: opts.name,
    eventId: opts.eventId,
    sourceUrl: opts.sourceUrl,
    visitor: opts.visitor,
    contact: opts.email ? metaContact({ email: opts.email }) : undefined,
    customData: metaItemsData(items),
  });
}
