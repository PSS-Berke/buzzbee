import 'server-only';
import type { NextRequest } from 'next/server';
import { clickIds, creditedTouch, sanitizeAttribution, type Attribution, type Touch } from './attribution';
import { channelGroup, channelLabel, type ChannelGroup } from './channels';
import { gaIdsFromCookies } from './ga-server';
import type { ContextKind, TrackingContextInput } from './marketing-db';
import { metaVisitor, readCookie, type MetaVisitor } from './meta-server';
import { optedOutFromRequest } from './privacy';
import { getClientIp } from './rate-limit';
import { BOT_UA_RE, COOKIES, LIVE_HOST_RE } from './tracking-config';

// Everything the server knows about the visitor behind one request, read once
// and in one place: is this the live site, did they opt out, are they staff or a
// robot, and where did they come from. Every route that reports a conversion
// asks here, so no two routes can answer those questions differently.
//
// What this module will do (Step B2 fills it in): the final rules for each
// switch, the device and state, and the row saved next to a booking, checkout or
// signup (`contextRow`).
//
// Step A (foundation): the shapes and signatures are final. The bodies already
// give a correct, plain answer built from the helpers the routes use today, so
// they are safe to call.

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
  /** Google Analytics' ids for this browser, from its cookies. */
  ga: { clientId?: string; sessionId?: string };
  /** What Meta uses to tie an event to an ad click. */
  meta: MetaVisitor;
  device: 'phone' | 'tablet' | 'desktop';
  /** The visitor's state, e.g. "IL". */
  region?: string;
  /** The page the request came from, path only. */
  page?: string;
  /** The same page as origin + path, with no query string. */
  pageUrl: string;
  attribution?: Attribution;
  /** The arrival this conversion is credited to. */
  credited?: Touch;
  /** Plain name of that arrival, e.g. "Instagram ad". */
  channel?: string;
  channelGroup: ChannelGroup;
  /** The latest ad click id per platform. */
  clickIds: Record<string, string>;
}

function hostOf(value: string | null): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return undefined;
  }
}

function deviceOf(userAgent: string): RequestContext['device'] {
  if (/ipad|tablet|playbook|silk|android(?!.*mobile)/i.test(userAgent)) return 'tablet';
  if (/mobi|iphone|ipod|android/i.test(userAgent)) return 'phone';
  return 'desktop';
}

/** Read the visitor behind `req`. `body.attribution` is what the form sent (lib/attribution.ts); it is cleaned here. */
export function requestContext(req: NextRequest, body?: { attribution?: unknown }): RequestContext {
  const h = req.headers;
  const cookie = h.get('cookie');
  const userAgent = h.get('user-agent') ?? '';
  const host = (h.get('host') ?? req.nextUrl.host).toLowerCase();

  const live = isProduction() && LIVE_HOST_RE.test(host.replace(/:\d+$/, ''));
  const internal = readCookie(cookie, COOKIES.internal) === '1';
  const optedOut = optedOutFromRequest({
    cookie,
    secGpc: h.get('sec-gpc'),
    country: h.get('x-vercel-ip-country'),
  });
  const bot = !userAgent || BOT_UA_RE.test(userAgent);
  const sameOrigin = h.get('sec-fetch-site') === 'same-origin' || hostOf(h.get('origin')) === host;

  const attribution = sanitizeAttribution(body?.attribution);
  const credited = creditedTouch(attribution);
  // The pixel's own click cookie wins; failing that, the Meta click the site saw.
  const metaTouch = attribution?.last?.fbclid ? attribution.last : attribution?.first;

  // The page the visitor was on, without its query string: that can hold personal details.
  let pageUrl = req.nextUrl.origin;
  let page: string | undefined;
  try {
    const referer = h.get('referer');
    if (referer) {
      const url = new URL(referer);
      pageUrl = `${url.origin}${url.pathname}`;
      if (url.host.toLowerCase() === host) page = url.pathname.slice(0, 200);
    }
  } catch {
    /* an unreadable referer: keep the site's own address */
  }

  const region = h.get('x-vercel-ip-country-region')?.trim().toUpperCase();

  return {
    live,
    optedOut,
    internal,
    bot,
    sameOrigin,
    sendable: live && !internal && !optedOut && !bot,
    ga: gaIdsFromCookies(cookie),
    meta: metaVisitor({
      cookieHeader: cookie,
      ip: getClientIp(req),
      userAgent,
      fbclid: metaTouch?.fbclid,
      fbclidAt: metaTouch?.at,
      optedOut,
    }),
    device: deviceOf(userAgent),
    ...(region && /^[A-Z0-9]{1,3}$/.test(region) ? { region } : {}),
    ...(page ? { page } : {}),
    pageUrl,
    ...(attribution ? { attribution } : {}),
    ...(credited ? { credited, channel: channelLabel(credited) } : {}),
    channelGroup: channelGroup(credited),
    clickIds: clickIds(attribution),
  };
}

/**
 * The row to save next to a booking (`ref` = reservation id), a checkout (order
 * number) or a signup (subscribes id). It holds no IP address, no user agent
 * and nothing the visitor typed.
 */
export function contextRow(
  kind: ContextKind,
  ref: string,
  ctx: RequestContext,
  extra?: { eventId?: string; valueCents?: number }
): TrackingContextInput {
  const t = ctx.credited;
  const touches = ctx.attribution?.path ?? [ctx.attribution?.first, ctx.attribution?.last].filter((x): x is Touch => Boolean(x));
  return {
    kind,
    ref,
    event_id: extra?.eventId ?? null,
    opted_out: ctx.optedOut,
    internal: ctx.internal,
    ga_client_id: ctx.ga.clientId ?? null,
    ga_session_id: ctx.ga.sessionId ?? null,
    fbp: ctx.meta.fbp ?? null,
    fbc: ctx.meta.fbc ?? null,
    click_ids: ctx.clickIds,
    channel_group: ctx.channelGroup,
    channel: ctx.channel ?? null,
    utm_source: t?.utm_source ?? null,
    utm_medium: t?.utm_medium ?? null,
    utm_campaign: t?.utm_campaign ?? null,
    utm_content: t?.utm_content ?? null,
    utm_term: t?.utm_term ?? null,
    utm_id: t?.utm_id ?? null,
    campaign_id: t?.campaign_id ?? null,
    adset_id: t?.adset_id ?? null,
    ad_id: t?.ad_id ?? null,
    referrer: t?.referrer ?? null,
    landing: t?.landing ?? null,
    touches,
    page: ctx.page ?? null,
    device: ctx.device,
    region: ctx.region ?? null,
    value_cents: extra?.valueCents ?? null,
  };
}
