// How the server reads one request: its cookies, what kind of device sent it,
// where the visitor is, and the ad click ids it carries. Then the two things
// built from those: the full picture of the visitor (`contextFrom`) and the row
// saved next to a booking, a checkout or a signup (`contextRowFrom`).
//
// Kept apart from lib/request-context.ts, which hands these functions a live
// request, so tests can check every rule with plain values: no server, no
// network. Pure functions: the same input always gives the same output.

import { clickIds, sameArrival, sanitizeAttribution, withoutClickIds, type Attribution, type Touch } from './attribution';
import { channelGroup, channelLabel, standsBack } from './channels';
// Types only, so nothing from the server-only modules is loaded here.
import type { ContextKind, TrackingContextInput } from './marketing-db';
import type { MetaVisitor } from './meta-server';
import type { RequestContext } from './request-context';
import { optedOutFromRequest } from './privacy';
import { BOT_UA_RE, COOKIES, INTERNAL_PATH_PREFIXES, LIVE_HOST_RE, MAX_PATH_TOUCHES } from './tracking-config';

// ── Small readers ───────────────────────────────────────────────────────────

/**
 * Every cookie in a `Cookie` header, by name. When a name is sent twice the
 * first one wins, as the browser lists the closest match first.
 */
export function parseCookies(header: string | null | undefined): Record<string, string> {
  // No prototype, so a cookie named "constructor" or "__proto__" is just a cookie.
  const out: Record<string, string> = Object.create(null);
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name || name in out) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      // Not valid percent-encoding: keep it as sent.
      out[name] = raw;
    }
  }
  return out;
}

/**
 * Phone, tablet or desktop, from the browser's name for itself. An Android
 * phone says "Mobile" and an Android tablet does not. A newer iPad calls itself
 * a Mac, so it counts as a desktop: nothing in the request tells them apart.
 *
 * Four questions, in this order. "Mobile" is asked before "Android" with no
 * "Mobile" because the browsers inside the Instagram, Threads, Pinterest and
 * Snapchat apps write "Android" a second time, after the word "Mobile"
 * ("... Mobile Safari/537.36 Instagram 309.1 Android (33/13; ...)"). Asked the
 * other way round, that second "Android" made every Android phone inside
 * those apps a tablet.
 */
export function deviceClass(userAgent: string | null | undefined): 'phone' | 'tablet' | 'desktop' {
  const ua = userAgent ?? '';
  if (/ipad|tablet|playbook|silk/i.test(ua)) return 'tablet';
  if (/mobi|iphone|ipod/i.test(ua)) return 'phone';
  if (/android/i.test(ua)) return 'tablet';
  return 'desktop';
}

/**
 * The visitor's country and state as one short code, e.g. "US-IL", from the two
 * headers Vercel adds. Both must look like real codes, or nothing is returned.
 */
export function regionFrom(country: string | null | undefined, region: string | null | undefined): string | undefined {
  const c = country?.trim().toUpperCase();
  const r = region?.trim().toUpperCase();
  if (!c || !r) return undefined;
  if (!/^[A-Z]{2}$/.test(c) || !/^[A-Z0-9]{1,3}$/.test(r)) return undefined;
  return `${c}-${r}`;
}

/**
 * True for a crawler, an uptime check, a test browser, or a program that is no
 * browser at all (curl, a script's request library).
 *
 * A request that names no browser at all is one too. That is a judgement, and
 * it is the cautious one: every browser sends its name with a form, so a
 * missing or empty name nearly always means a script. The few people whose
 * privacy tool blanks the name are not reported to Google or Meta either. Their
 * booking is still taken and still saved in our own records.
 */
export function isBotUserAgent(userAgent: string | null | undefined): boolean {
  return !userAgent || !userAgent.trim() || BOT_UA_RE.test(userAgent);
}

function webAddress(value: string | null | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The path of the page a request came from, without its query string (which can
 * hold personal details). With `sameHostAs`, only when that page is on this
 * site: another site's path is not one of our pages.
 */
export function pagePath(referer: string | null | undefined, sameHostAs?: string): string | undefined {
  const url = webAddress(referer);
  if (!url) return undefined;
  if (sameHostAs !== undefined && url.host.toLowerCase() !== sameHostAs.trim().toLowerCase()) return undefined;
  return url.pathname.slice(0, 200);
}

/**
 * A page address as Meta wants it for `event_source_url`: where the site is and
 * the path, never the query string (ad click ids and anything typed into a form
 * can sit there).
 */
export function originAndPath(address: string | null | undefined): string | undefined {
  const url = webAddress(address);
  return url ? `${url.origin}${url.pathname.slice(0, 200)}` : undefined;
}

/**
 * The Google click id out of the Google tag's own `_gcl_aw` cookie. Only the
 * plain form "GCL.<time>.<id>" is read. Google has other, packed forms of this
 * cookie; guessing at those could hand back a wrong id, and a wrong id is worse
 * than none.
 */
export function gclidFromGclAw(cookieValue: string | null | undefined): string | undefined {
  if (!cookieValue) return undefined;
  const m = /^GCL\.\d{1,20}\.([A-Za-z0-9_-]{1,500})$/.exec(cookieValue.trim());
  return m ? m[1] : undefined;
}

/** A value the Meta pixel could have written: starts "fb.", no spaces, not absurdly long. */
function looksLikeMetaCookie(value: string | null | undefined): value is string {
  return Boolean(value && value.length <= 600 && /^fb\.[\x21-\x7e]+$/.test(value));
}

/**
 * Meta's click cookie (`_fbc`), or a stand-in built from the click id the site
 * itself saw when the pixel never wrote one (blocked, or the visitor was faster).
 *
 * The cookie is passed on exactly as it is. The stand-in is
 * "fb.1.<when the click was seen, in milliseconds>.<fbclid>", with the click id
 * untouched: Meta matches it letter for letter, so it is never trimmed, cut or
 * lower-cased here.
 */
export function fbcFrom(
  cookieValue: string | null | undefined,
  fbclid: string | null | undefined,
  clickTimeIso: string | null | undefined,
  nowMs: number = Date.now()
): string | undefined {
  if (looksLikeMetaCookie(cookieValue)) return cookieValue;
  if (!fbclid) return undefined;
  const seen = clickTimeIso ? Date.parse(clickTimeIso) : NaN;
  // An unreadable time means "now". So does one in the future: that is a browser
  // with a wrong clock, and Meta refuses a click that has not happened yet.
  const at = Number.isNaN(seen) ? nowMs : Math.min(seen, nowMs);
  return `fb.1.${Math.floor(at)}.${fbclid}`;
}

/** True when the request asked for the real site (mybusby.com, with or without "www."), whatever the port. */
export function hostIsLive(host: string | null | undefined): boolean {
  if (!host) return false;
  return LIVE_HOST_RE.test(host.trim().toLowerCase().replace(/:\d+$/, ''));
}

/**
 * Was the request sent by one of our own pages? Browsers say so themselves in
 * `Sec-Fetch-Site`. An older browser that does not send it is believed, unless
 * its `Origin` header names another site.
 */
export function isSameOrigin(h: {
  secFetchSite?: string | null;
  origin?: string | null;
  host?: string | null;
}): boolean {
  const site = h.secFetchSite?.trim().toLowerCase();
  if (site) return site === 'same-origin';
  if (!h.origin) return true;
  const from = webAddress(h.origin)?.host.toLowerCase();
  return Boolean(from && h.host && from === h.host.trim().toLowerCase());
}

// ── The visitor behind a request ────────────────────────────────────────────

/** What lib/request-context.ts reads off a live request and hands over. */
export interface RequestFacts {
  /** This is the live deployment (VERCEL_ENV is "production"). */
  production: boolean;
  /** The `Host` header. */
  host: string;
  /** The site's own address as this request reached it, e.g. "https://www.mybusby.com". */
  ownOrigin: string;
  cookie: string | null;
  userAgent: string | null;
  secGpc: string | null;
  secFetchSite: string | null;
  origin: string | null;
  referer: string | null;
  /** `x-vercel-ip-country`. */
  country: string | null;
  /** `x-vercel-ip-country-region`. */
  region: string | null;
  ip: string | undefined;
  /** Google Analytics' ids, already read from the cookies (lib/ga-server.ts). */
  ga: { clientId?: string; sessionId?: string };
  /** What the form sent as `attribution`. Untrusted; cleaned here. */
  attribution: unknown;
  /**
   * The page itself treated this visitor as opted out and says so in what it
   * sent (`optedOut: true`). Its rule for Europe reads the device's time zone,
   * the server's reads the country of the connection, and a traveller or a VPN
   * makes the two disagree. It can only switch reporting off, never on.
   */
  browserOptedOut?: boolean;
  /** The time, passed in so tests can fix the clock. */
  nowMs?: number;
}

/**
 * The arrivals a conversion came with, oldest first: the full list when the
 * browser sent one, else the first and the latest it remembers (a page opened
 * before the list was kept sends only those two). The credit and the saved row
 * both read this one list, so a report made from the row finds the credit where
 * it was put. (The saved row can hold one entry more, in front: the first
 * visit, kept for its date and never for credit. See `firstVisitBefore`.)
 */
function arrivals(attr: Attribution | undefined): Touch[] {
  if (attr?.path?.length) return attr.path;
  const { first, last } = attr ?? {};
  if (first && last) return sameArrival(first, last) ? [last] : [first, last];
  return [first, last].filter((t): t is Touch => Boolean(t));
}

/**
 * The arrival a conversion is credited to: the latest one that came from
 * somewhere other than a bookmark, one of our own emails or a payment page
 * (lib/channels.ts `standsBack`). A visitor who found us through an ad and came
 * back by typing the address still belongs to the ad.
 *
 * When every arrival stood back, the last of them is credited. That is the
 * arrival a report by "the last ad or link" picks from the same arrivals
 * (lib/attribution-models.ts `creditPath`), so the saved row and the report
 * agree.
 *
 * The same rule holds when the browser sent no list, only the first and the
 * latest arrival: the latest is credited, unless it stood back and the first
 * did not. A buyer whose latest stored arrival is a return from PayPal still
 * belongs to the ad that came first.
 */
export function creditedArrival(attr: Attribution | undefined): Touch | undefined {
  const sent = arrivals(attr);
  for (let i = sent.length - 1; i >= 0; i--) {
    if (!standsBack(sent[i])) return sent[i];
  }
  return sent.length ? sent[sent.length - 1] : undefined;
}

/** The newest arrival that carries a Meta click id, so the stand-in `_fbc` gets that click's own time. */
function newestMetaClick(attr: Attribution | undefined): Touch | undefined {
  if (!attr) return undefined;
  let best: Touch | undefined;
  let bestAt = -Infinity;
  // Oldest to newest, as lib/attribution.ts `clickIds` reads them, so with no
  // readable times the later arrival wins there and here alike.
  for (const t of [attr.first, ...(attr.path ?? []), attr.last]) {
    if (!t?.fbclid) continue;
    const at = t.at ? Date.parse(t.at) : NaN;
    const when = Number.isNaN(at) ? bestAt : at;
    if (when >= bestAt) {
      best = t;
      bestAt = when;
    }
  }
  return best;
}

/**
 * The first arrival, the latest one and the list between them, each without its
 * ad click ids. Each keeps the names of the kinds of id it had
 * (lib/attribution.ts `withoutClickIds`), so it is still known to have been an ad.
 */
function attributionWithoutClickIds(attr: Attribution | undefined): Attribution | undefined {
  if (!attr) return undefined;
  return {
    ...(attr.first ? { first: withoutClickIds(attr.first) } : {}),
    ...(attr.last ? { last: withoutClickIds(attr.last) } : {}),
    ...(attr.path ? { path: attr.path.map(withoutClickIds) } : {}),
  };
}

/** Everything the server knows about the visitor behind one request. The rules are spelled out in lib/request-context.ts. */
export function contextFrom(f: RequestFacts): RequestContext {
  const cookies = parseCookies(f.cookie);
  const userAgent = f.userAgent ?? '';
  const host = f.host.trim().toLowerCase();

  const live = f.production && hostIsLive(host);
  // A staff browser, or a request sent from a page that is never counted. That
  // page loaded no tags (lib/head-snippet.ts), so the server must not report for
  // it instead: the showroom's video page has the newsletter form.
  const page = pagePath(f.referer, host);
  const internal =
    cookies[COOKIES.internal] === '1' || INTERNAL_PATH_PREFIXES.some((p) => page === p || Boolean(page?.startsWith(`${p}/`)));
  // The page loaded no Google or Meta tag for a visitor it held to be opted
  // out, so the server must not report for them instead.
  const optedOut = f.browserOptedOut === true || optedOutFromRequest({ cookie: f.cookie, secGpc: f.secGpc, country: f.country });
  const bot = isBotUserAgent(userAgent);

  const sent = sanitizeAttribution(f.attribution);
  const creditedAsSent = creditedArrival(sent);
  // The name and the bucket are read here, once, from the arrival as it was
  // sent. They would read the same after its click ids are taken out below
  // (lib/channels.ts reads the kind of an id as it reads the id).
  const channel = creditedAsSent ? channelLabel(creditedAsSent) : undefined;
  const group = channelGroup(creditedAsSent);

  // An opted-out visitor's ids are dropped here, at the door. Whatever a route
  // does with this object later, it has nothing of theirs to store or to send.
  // That goes for the click ids inside the arrivals too: they are handed on
  // with the ids taken out. The tags, the referring site and the landing page
  // stay, and so does the kind of each id that was there ("fbclid"), because
  // those say which ad it was, not which click.
  const attribution = optedOut ? attributionWithoutClickIds(sent) : sent;
  const credited = optedOut && creditedAsSent ? withoutClickIds(creditedAsSent) : creditedAsSent;

  const ga: RequestContext['ga'] = {};
  let meta: MetaVisitor = {};
  const ids: Record<string, string> = {};
  if (!optedOut) {
    if (f.ga.clientId && /^\d{1,20}\.\d{1,20}$/.test(f.ga.clientId)) ga.clientId = f.ga.clientId;
    if (f.ga.sessionId && /^\d{1,20}$/.test(f.ga.sessionId)) ga.sessionId = f.ga.sessionId;

    const metaClick = newestMetaClick(sent);
    const fbp = looksLikeMetaCookie(cookies._fbp) ? cookies._fbp : undefined;
    const fbc = fbcFrom(cookies._fbc, metaClick?.fbclid, metaClick?.at, f.nowMs);
    meta = {
      ...(fbp ? { fbp } : {}),
      ...(fbc ? { fbc } : {}),
      ...(f.ip && f.ip !== 'unknown' ? { ip: f.ip } : {}),
      ...(userAgent ? { userAgent: userAgent.slice(0, 1000) } : {}),
    };

    Object.assign(ids, clickIds(sent));
    // The Google tag keeps its own copy of the click id. It fills in when the
    // site's own record has none (storage blocked, or an older visit).
    const fromTag = ids.gclid ? undefined : gclidFromGclAw(cookies._gcl_aw);
    if (fromTag) ids.gclid = fromTag;
  }

  const region = regionFrom(f.country, f.region);

  return {
    live,
    optedOut,
    internal,
    bot,
    sameOrigin: isSameOrigin({ secFetchSite: f.secFetchSite, origin: f.origin, host }),
    sendable: live && !internal && !optedOut && !bot,
    ga,
    meta,
    device: deviceClass(userAgent),
    ...(region ? { region } : {}),
    ...(page ? { page } : {}),
    // Another site's address is never reported as the page: only our own.
    pageUrl: (page ? originAndPath(f.referer) : undefined) ?? f.ownOrigin,
    ...(attribution ? { attribution } : {}),
    ...(credited && channel ? { credited, channel } : {}),
    channelGroup: group,
    clickIds: ids,
  };
}

// ── The saved row ───────────────────────────────────────────────────────────

/** A row holds at most this much of the arrivals list. Past it, the oldest arrivals drop off. */
const MAX_TOUCHES_CHARS = 16_000;
/** The largest whole number the `value_cents` column takes. */
const MAX_INT = 2_147_483_647;

function cut(value: string | null | undefined, max: number): string | null {
  // A cut can leave half of a two-part character (an emoji). The database
  // refuses a lone half, so it is dropped.
  return value ? value.slice(0, max).replace(/[\uD800-\uDFFF]/gu, '') || null : null;
}

function timeOf(t: Touch): number {
  return t.at ? Date.parse(t.at) : NaN;
}

/**
 * The visitor's first visit, when the list of arrivals does not hold it and it
 * came before all of them. Else nothing.
 *
 * The browser lists only arrivals that came from somewhere: an ad, a link,
 * another site. A first visit made by typing the address is remembered apart
 * (`first`) and is not in the list. Saved without it, a booking by someone who
 * typed the address on the 1st and clicked an ad on the 10th looked like a
 * first visit on the 10th, and "days from first visit to booking" read short.
 *
 * "Before all of them" is asked because the browser starts its first visit
 * afresh after 90 days. That newer "first" is no older than the arrivals
 * already listed and says nothing about when the visitor first came. The same
 * question keeps a first visit that is one of the listed arrivals from being
 * saved twice: it is in the list, so it is not earlier than all of the list.
 * One whose time cannot be read cannot be shown to be the earliest, so it is
 * left out.
 */
function firstVisitBefore(first: Touch | undefined, listed: Touch[]): Touch | undefined {
  if (!first || !listed.length) return undefined;
  const at = timeOf(first);
  const times = listed.map(timeOf).filter((time) => !Number.isNaN(time));
  if (Number.isNaN(at) || !times.length || at >= Math.min(...times)) return undefined;
  return first;
}

/**
 * The row saved next to a booking, a checkout or a signup. It holds no IP
 * address, no browser name and nothing the visitor typed. For an opted-out
 * visitor it holds no ids at all: `ctx` already carries none, in its arrivals
 * or anywhere else. They are taken out of the arrivals once more here all the
 * same, so the saved row does not depend on who built `ctx`.
 *
 * `touches` is the list of arrivals the credit was read from, and in front of
 * it the visitor's first visit when the list does not hold it
 * (`firstVisitBefore`). That entry is marked `date_only`: it is there so the
 * wait from first visit to booking can be counted, and it changes nothing
 * about who gets the credit, under any rule (lib/attribution-models.ts leaves
 * it out). The columns beside the list still describe the credited arrival.
 */
export function contextRowFrom(
  kind: ContextKind,
  ref: string,
  ctx: RequestContext,
  extra?: { eventId?: string; valueCents?: number }
): TrackingContextInput {
  const t = ctx.credited;

  const listed = arrivals(ctx.attribution).slice(-MAX_PATH_TOUCHES);
  const firstVisit = firstVisitBefore(ctx.attribution?.first, listed);
  let touches = [...(firstVisit ? [{ ...firstVisit, date_only: true }] : []), ...listed].map((touch) =>
    ctx.optedOut ? withoutClickIds(touch) : touch
  );
  // The list comes from the visitor's browser, so its size is theirs to choose.
  // The newest arrivals are the ones worth keeping.
  while (touches.length > 1 && JSON.stringify(touches).length > MAX_TOUCHES_CHARS) touches = touches.slice(1);
  if (JSON.stringify(touches).length > MAX_TOUCHES_CHARS) touches = [];

  const cents = extra?.valueCents;
  const value =
    typeof cents === 'number' && Number.isFinite(cents) && Math.abs(cents) <= MAX_INT ? Math.round(cents) : null;

  return {
    kind,
    ref: String(ref).slice(0, 100),
    event_id: cut(extra?.eventId, 100),
    opted_out: ctx.optedOut,
    internal: ctx.internal,
    ga_client_id: ctx.optedOut ? null : cut(ctx.ga.clientId, 64),
    // Never saved. It is an id for this visit in this browser, and nothing reads
    // it back: the booking and order events carry it straight from the request.
    ga_session_id: null,
    fbp: ctx.optedOut ? null : (ctx.meta.fbp ?? null),
    fbc: ctx.optedOut ? null : (ctx.meta.fbc ?? null),
    click_ids: ctx.optedOut ? {} : ctx.clickIds,
    channel_group: ctx.channelGroup,
    channel: cut(ctx.channel, 200),
    utm_source: cut(t?.utm_source, 200),
    utm_medium: cut(t?.utm_medium, 200),
    utm_campaign: cut(t?.utm_campaign, 200),
    utm_content: cut(t?.utm_content, 200),
    utm_term: cut(t?.utm_term, 200),
    utm_id: cut(t?.utm_id, 200),
    campaign_id: cut(t?.campaign_id, 200),
    adset_id: cut(t?.adset_id, 200),
    ad_id: cut(t?.ad_id, 200),
    referrer: cut(t?.referrer, 200),
    landing: cut(t?.landing, 200),
    touches,
    page: cut(ctx.page, 200),
    device: ctx.device,
    region: cut(ctx.region, 6),
    value_cents: value,
  };
}
