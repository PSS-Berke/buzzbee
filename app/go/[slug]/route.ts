import { after, type NextRequest } from 'next/server';
import { firstWithin, isSlug, linkLocation, shouldCountClick } from '@/lib/link-shapes';
import { findLink, recordClick } from '@/lib/links';
import { getClientIp, rateLimit } from '@/lib/rate-limit';
import { isProduction } from '@/lib/request-context';

export const runtime = 'nodejs';
// Looks the link up on every visit. A cached answer would keep sending people
// to a page after the link was changed or switched off.
export const dynamic = 'force-dynamic';

/**
 * A short link: mybusby.com/go/<name>, as printed on a flyer or behind a QR
 * code. Sends the visitor to the page the link was made for, with its ad tags
 * added, so the booking that follows can be credited to that flyer.
 *
 * The visitor always gets somewhere. A name nobody made, a link that was
 * switched off, a database that is slow or down: all lead to the home page.
 * The lookup gets a second and a half and no longer.
 *
 * It only ever sends people to our own site. Where a link points is checked
 * when it is saved and again here, and the address is built from the site's
 * own name (lib/site.ts), never from what the request claims the site is.
 *
 * A click is counted after the visitor is already on their way, and only when
 * it is a person on the live site: not a robot, not an app drawing a preview
 * card, not a browser loading ahead, not staff (lib/link-shapes.ts
 * `shouldCountClick`). The count is a number per link per day and holds
 * nothing about who clicked.
 */

const LOOKUP_MS = 1500;

function redirectTo(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      // Never kept by a browser or a cache, and never listed by a search engine.
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}

/** The link's page, or "/" when there is no such link in use. Never throws, and never takes longer than the lookup is given. */
async function destination(slug: string, query: URLSearchParams): Promise<{ location: string; found: boolean }> {
  // A name that could not be a short link is not looked up at all.
  const link = isSlug(slug) ? await firstWithin(findLink(slug), LOOKUP_MS) : null;
  const location = linkLocation(link, query);
  return location ? { location, found: true } : { location: '/', found: false };
}

type Params = { params: Promise<{ slug: string }> };

/** Typed off a flyer, the name may arrive in capitals. */
async function slugOf(ctx: Params): Promise<string> {
  try {
    return (await ctx.params).slug.toLowerCase();
  } catch {
    return '';
  }
}

export async function GET(req: NextRequest, ctx: Params) {
  const slug = await slugOf(ctx);
  const { location, found } = await destination(slug, req.nextUrl.searchParams);

  const h = req.headers;
  const person =
    found &&
    shouldCountClick({
      production: isProduction(),
      host: h.get('host'),
      userAgent: h.get('user-agent'),
      purposes: [h.get('purpose'), h.get('sec-purpose'), h.get('x-purpose'), h.get('x-moz')],
      cookie: h.get('cookie'),
    });
  if (person) {
    const ip = getClientIp(req);
    // After the answer has gone out: the visitor never waits for the count.
    after(async () => {
      // One address opening a link over and over is not that many people.
      const { allowed } = await rateLimit('go', ip);
      if (allowed) await recordClick(slug);
    });
  }
  return redirectTo(location);
}

/**
 * Some apps ask for a link's headers first, to see where it leads, without
 * opening it. Same answer, nothing counted.
 */
export async function HEAD(req: NextRequest, ctx: Params) {
  const { location } = await destination(await slugOf(ctx), req.nextUrl.searchParams);
  return redirectTo(location);
}
