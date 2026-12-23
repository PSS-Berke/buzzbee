import 'server-only';
import type { NextRequest } from 'next/server';
import type { Attribution, Touch } from './attribution';
import type { ChannelGroup } from './channels';
import { gaIdsFromCookies } from './ga-server';
import type { ContextKind, TrackingContextInput } from './marketing-db';
import type { MetaVisitor } from './meta-server';
import { getClientIp } from './rate-limit';
import { contextFrom, contextRowFrom } from './request-shapes';

// Everything the server knows about the visitor behind one request, read once
// and in one place: is this the live site, did they opt out, are they staff or a
// robot, and where did they come from. Every route that reports a conversion
// asks here, so no two routes can answer those questions differently.
//
// The rules, each one tested in tests/tracking-server-pure.spec.ts:
// - live: the live deployment, asked for by its real name. A preview is not
//   live, and neither is the live deployment reached by its vercel.app address.
// - optedOut: the browser sends Global Privacy Control, or carries the site's
//   own opt-out cookie, or is in Europe (where a yes is needed first).
// - internal: a staff browser, marked with a cookie by signing in to /admin, or
//   a request sent from a page that is never counted (the showroom's video page).
// - bot: a crawler, a test browser or a program that is no browser at all
//   (curl, a script), or a request that names no browser.
// - sendable: live, a person, not staff, not opted out. Nothing goes to Google
//   or Meta from the server unless this is true.
//
// For an opted-out visitor the Google and Meta browser ids, the ad click ids
// (the ones inside the arrivals too) and the IP address are left out of the
// answer altogether, so no later step can store or send them by mistake. An
// arrival keeps only the kinds of click id it had ("fbclid"), which say that
// it was an ad and nothing about which click.
//
// The reading itself is done by lib/request-shapes.ts, which needs no server
// and so can be tested with plain values. This file only collects the request's
// headers for it.

/** True on the live site only. Previews share its code and sometimes its database, and must never report. */
export function isProduction(): boolean {
  return process.env.VERCEL_ENV === 'production';
}

export interface RequestContext {
  /** The live site, asked for by its real name. */
  live: boolean;
  /** The visitor said no to sharing with Google and Meta (or is somewhere that needs a yes first). */
  optedOut: boolean;
  /** A staff browser. */
  internal: boolean;
  /** A crawler or a test browser, not a person. */
  bot: boolean;
  /** The request was sent by one of our own pages. */
  sameOrigin: boolean;
  /** The one question a sender asks: live, a person, not staff, not opted out. */
  sendable: boolean;
  /** Google Analytics' ids for this browser, from its cookies. Empty when opted out. */
  ga: { clientId?: string; sessionId?: string };
  /** What Meta uses to tie an event to an ad click. Empty when opted out. */
  meta: MetaVisitor;
  device: 'phone' | 'tablet' | 'desktop';
  /** The visitor's country and state, e.g. "US-IL". */
  region?: string;
  /** The page the request came from, path only. */
  page?: string;
  /** The same page as origin + path, with no query string. */
  pageUrl: string;
  /**
   * What the form sent, cleaned. For an opted-out visitor every ad click id has
   * been taken out of these arrivals; the tags, the referring site and the
   * landing page are still there, and so is the kind of each id that was
   * (`click_kinds`), so lib/channels.ts names and sorts such an arrival as it
   * did with the id in place. For the credited arrival use `channel` and
   * `channelGroup` all the same: they are what gets saved. For anything stored
   * or sent, take the ids from `clickIds`.
   */
  attribution?: Attribution;
  /**
   * The arrival this conversion is credited to: the latest that was not direct,
   * not our own link and not a return from a payment page (when every arrival
   * was one of those, the last of them). The rule is the same whether the
   * browser sent its whole list of arrivals or only the first and the latest.
   * For an opted-out visitor it holds no ad click id either, only which kinds
   * it had.
   */
  credited?: Touch;
  /** Plain name of that arrival, e.g. "Instagram ad". Right for an opted-out visitor too. */
  channel?: string;
  /** The broad bucket of that arrival, e.g. "Paid Social". Right for an opted-out visitor too. */
  channelGroup: ChannelGroup;
  /** The latest ad click id per platform. Empty when opted out. */
  clickIds: Record<string, string>;
}

/**
 * Read the visitor behind `req`. `body.attribution` is what the form sent
 * (lib/attribution.ts); it is cleaned here. `body.optedOut` is the page saying
 * it treated the visitor as opted out (lib/privacy.ts `optOutNote`): only the
 * value `true` counts, and it can only switch reporting off.
 */
export function requestContext(req: NextRequest, body?: { attribution?: unknown; optedOut?: unknown }): RequestContext {
  const h = req.headers;
  const cookie = h.get('cookie');
  return contextFrom({
    production: isProduction(),
    host: h.get('host') ?? req.nextUrl.host,
    ownOrigin: req.nextUrl.origin,
    cookie,
    userAgent: h.get('user-agent'),
    secGpc: h.get('sec-gpc'),
    secFetchSite: h.get('sec-fetch-site'),
    origin: h.get('origin'),
    referer: h.get('referer'),
    country: h.get('x-vercel-ip-country'),
    region: h.get('x-vercel-ip-country-region'),
    ip: getClientIp(req),
    ga: gaIdsFromCookies(cookie),
    attribution: body?.attribution,
    browserOptedOut: body?.optedOut === true,
  });
}

/**
 * The row to save next to a booking (`ref` = reservation id), a checkout (order
 * number) or a signup (subscribes id). It holds no IP address, no user agent
 * and nothing the visitor typed, and for an opted-out visitor no ids at all.
 */
export function contextRow(
  kind: ContextKind,
  ref: string,
  ctx: RequestContext,
  extra?: { eventId?: string; valueCents?: number }
): TrackingContextInput {
  return contextRowFrom(kind, ref, ctx, extra);
}
