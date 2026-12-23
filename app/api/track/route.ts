import { after, NextRequest, NextResponse } from 'next/server';
import { resolveLineItem } from '@/data/products';
import { getClientIp, rateLimit } from '@/lib/rate-limit';
import { requestContext } from '@/lib/request-context';
import { isEventId, sendShopEvent } from '@/lib/shop-events';
import { saveShopStep } from '@/lib/shop-record';

export const runtime = 'nodejs';

/**
 * Server copy of a product view or a cart add, for Meta (lib/shop-events.ts) and
 * for our own record (lib/shop-record.ts).
 * Called by lib/track.ts next to the pixel event. The product, price and name
 * come from data/products.ts, never from the request. Always answers 204: the
 * page has nothing to do with the outcome.
 */
export async function POST(req: NextRequest) {
  const done = new NextResponse(null, { status: 204 });

  let body: { event?: unknown; eventId?: unknown; productId?: unknown; size?: unknown; attribution?: unknown };
  try {
    body = await req.json();
  } catch {
    return done;
  }
  if (!body || typeof body !== 'object') return done;

  // Who is behind the request: one reading, shared with every other route.
  const ctx = requestContext(req, body);
  // Only our own pages, and only people.
  if (!ctx.sameOrigin || ctx.bot) return done;
  // A preview has nothing it may send and nothing real to record.
  if (!ctx.live) return done;

  const { event, eventId } = body;
  if ((event !== 'ViewContent' && event !== 'AddToCart') || !isEventId(eventId)) return done;
  const item = resolveLineItem({ productId: String(body.productId), size: String(body.size), quantity: 1 });
  if (!item) return done;

  const ip = getClientIp(req);
  after(async () => {
    const { allowed } = await rateLimit('track', ip);
    if (!allowed) return;
    await Promise.all([
      // Meta hears of it only for a visitor who may be reported (not opted out, not staff).
      sendShopEvent({ name: event, eventId, items: [item], ctx }),
      saveShopStep({ eventId, event: event === 'ViewContent' ? 'view' : 'add_to_cart', items: [item], ctx }),
    ]);
  });
  return done;
}
