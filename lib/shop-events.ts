import 'server-only';
import type { ResolvedLineItem } from '@/data/products';
import { metaItemsData, orderItemFromLine } from './event-shapes';
import { sendMeta } from './meta-server';
import { metaContact } from './order-events';
import type { RequestContext } from './request-context';
import { EVENT_ID_RE } from './tracking-config';

// Server copies of the shopping steps before a purchase, for Meta only. The
// browser pixel sends the same step under the same event id and Meta keeps one.
// Google gets these steps from the browser alone: Analytics can only match up
// two copies of a purchase, so a server copy here would count twice.
//
// These go straight to Meta, without the log of sends that guards a booking or
// an order (lib/send-once.ts): there are many of them, a lost one costs
// little, and Meta drops a repeat of the same event id by itself.

export type ShopEventName = 'ViewContent' | 'AddToCart' | 'InitiateCheckout';

/** Made by lib/track.ts in the browser. */
export function isEventId(value: unknown): value is string {
  return typeof value === 'string' && EVENT_ID_RE.test(value);
}

/**
 * Send one shopping step to Meta, for the visitor behind `ctx`
 * (lib/request-context.ts). Nothing is sent unless that visitor may be reported:
 * the live site, a person, not staff, not opted out. Never throws.
 */
export async function sendShopEvent(opts: {
  name: ShopEventName;
  eventId: string;
  items: ResolvedLineItem[];
  ctx: RequestContext;
  email?: string;
}): Promise<void> {
  const { ctx } = opts;
  if (!ctx.sendable) return;
  await sendMeta({
    name: opts.name,
    eventId: opts.eventId,
    // The page the shopper was on: where the site is and the path, never the
    // query string. With an email, the senior page is never named: that is
    // seen to for every event at once (lib/server-event-shapes.ts `metaEventBody`).
    sourceUrl: ctx.pageUrl,
    visitor: ctx.meta,
    contact: opts.email ? metaContact({ email: opts.email }) : undefined,
    // The same function the pixel's copy is built with, from the same product data.
    customData: metaItemsData(opts.items.map(orderItemFromLine)),
  });
}
