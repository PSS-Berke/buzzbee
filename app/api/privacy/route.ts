import { NextResponse, type NextRequest } from 'next/server';
import { optedOutFromRequest } from '@/lib/privacy';
import { COOKIES, OPT_OUT_MAX_AGE_SEC } from '@/lib/tracking-config';

export const runtime = 'nodejs';

/**
 * Sets, clears or renews the visitor's opt-out cookie (`bb_optout=1`).
 *
 * The switch on the site (lib/privacy.ts) calls this, because the cookie has to
 * come from the server to last: Safari deletes a cookie written by a page's own
 * script after a week, and the visitor would be quietly opted back in.
 *
 *   { optOut: true }    set it
 *   { optOut: false }   clear it
 *   { refresh: true }   set it again, only for a browser that already has it,
 *                       so it outlives the browser's 400-day limit
 *
 * Only one of our own pages can do any of this. A request from another site, or
 * one that does not say where it came from, gets the same empty answer and no
 * cookie, so nobody else can change a visitor's choice for them.
 *
 * It keeps no record and changes nothing on the server. Always answers 204: the
 * page has nothing to do with the outcome.
 */

function hostOf(value: string | null): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/** True only with proof the request came from one of our own pages. */
function fromOurOwnPage(req: NextRequest): boolean {
  const site = req.headers.get('sec-fetch-site');
  // Browsers that send this header cannot be made to lie in it.
  if (site) return site === 'same-origin';
  // Older browsers do not send it. They do say which site a POST came from.
  const host = (req.headers.get('host') ?? req.nextUrl.host).toLowerCase();
  return hostOf(req.headers.get('origin')) === host;
}

// The whole message is a few bytes. Anything bigger is not ours.
const MAX_BODY_BYTES = 200;

export async function POST(req: NextRequest) {
  const done = new NextResponse(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  try {
    if (!fromOurOwnPage(req)) return done;
    if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return done;

    let body: { optOut?: unknown; refresh?: unknown } | null;
    try {
      body = await req.json();
    } catch {
      return done;
    }
    if (!body || typeof body !== 'object') return done;

    const cookie = {
      name: COOKIES.optOut,
      value: '1',
      path: '/',
      sameSite: 'lax' as const,
      // The page head reads it to decide whether to load the tags.
      httpOnly: false,
      // Browsers refuse a Secure cookie on plain http, which is how a local run is served.
      secure: req.headers.get('x-forwarded-proto')?.split(',')[0].trim() === 'https',
    };

    if (body.optOut === true) {
      done.cookies.set({ ...cookie, maxAge: OPT_OUT_MAX_AGE_SEC });
    } else if (body.optOut === false) {
      done.cookies.set({ ...cookie, maxAge: 0 });
    } else if (body.refresh === true) {
      // Renewing must never create the cookie: only the visitor's own switch does that.
      const has = optedOutFromRequest({ cookie: req.headers.get('cookie') });
      if (has) done.cookies.set({ ...cookie, maxAge: OPT_OUT_MAX_AGE_SEC });
    }
  } catch {
    /* whatever went wrong, the page gets the same answer */
  }
  return done;
}
