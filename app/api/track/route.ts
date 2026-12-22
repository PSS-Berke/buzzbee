import { after, NextRequest, NextResponse } from 'next/server';
import { resolveLineItem } from '@/data/products';
import { sanitizeAttribution } from '@/lib/attribution';
import { metaVisitor } from '@/lib/meta-server';
import { getClientIp, rateLimit } from '@/lib/rate-limit';
import { isEventId, sendShopEvent } from '@/lib/shop-events';
import { saveShopStep } from '@/lib/shop-record';

export const runtime = 'nodejs';

const BOT = /bot|crawl|spider|slurp|headless|lighthouse|preview/i;

/**
 * Server copy of a product view or a cart add, for Meta (lib/shop-events.ts) and
 * for our own record (lib/shop-record.ts).
 * Called by lib/track.ts next to the pixel event. The product, price and name
 * come from data/products.ts, never from the request. Always answers 204: the
 * page has nothing to do with the outcome.
 */
export async function POST(req: NextRequest) {
  const done = new NextResponse(null, { status: 204 });
  const userAgent = req.headers.get('user-agent') ?? '';
  // Only our own pages, and only people.
  if (req.headers.get('sec-fetch-site') !== 'same-origin' || !userAgent || BOT.test(userAgent)) return done;

  let body: { event?: unknown; eventId?: unknown; productId?: unknown; size?: unknown; attribution?: unknown };
  try {
    body = await req.json();
  } catch {
    return done;
  }
  const { event, eventId } = body;
  if ((event !== 'ViewContent' && event !== 'AddToCart') || !isEventId(eventId)) return done;
  const item = resolveLineItem({ productId: String(body.productId), size: String(body.size), quantity: 1 });
  if (!item) return done;

  const ip = getClientIp(req);
  const attribution = sanitizeAttribution(body.attribution);
  const metaTouch = attribution?.last?.fbclid ? attribution.last : attribution?.first;
  const visitor = metaVisitor({
    cookieHeader: req.headers.get('cookie'),
    ip,
    userAgent,
    fbclid: metaTouch?.fbclid,
    fbclidAt: metaTouch?.at,
    optedOut: req.headers.get('sec-gpc') === '1',
  });
  const sourceUrl = req.headers.get('referer') ?? req.nextUrl.origin;

  after(async () => {
    const { allowed } = await rateLimit('track', ip);
    if (!allowed) return;
    await Promise.all([
      sendShopEvent({ name: event, eventId, items: [item], visitor, sourceUrl }),
      saveShopStep({ eventId, event: event === 'ViewContent' ? 'view' : 'add_to_cart', items: [item], attribution }),
    ]);
  });
  return done;
}
