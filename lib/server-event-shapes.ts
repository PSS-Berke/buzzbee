// The exact message the server sends to Google Analytics and to Meta for one
// event. Kept apart from the code that does the sending (lib/ga-server.ts,
// lib/meta-server.ts) so tests can check every field without a network or a
// password. Pure functions: the same input always gives the same output.

import { createHash } from 'node:crypto';
import { metaPageAddress } from './booking-shapes';
// A type only, so nothing from the server-only sender is loaded here.
import type { MetaVisitor } from './meta-server';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// ── Google Analytics (Measurement Protocol) ─────────────────────────────────

/**
 * Google takes an event up to 72 hours after it happened and silently moves an
 * older one to "72 hours ago". Stopping an hour short keeps a slow send on the
 * right side of that line.
 */
export const GA_MAX_AGE_MS = 71 * HOUR_MS;

/**
 * A visit can only be joined to its Google Analytics session for 24 hours after
 * the session began. Later than that the session id is left out: the event still
 * counts, and Google does not have to guess.
 */
export const GA_SESSION_MAX_AGE_MS = DAY_MS;

export interface GaEventInput {
  clientId: string;
  /** The visitor's session id from the `_ga_<stream>` cookie: the second the session began. */
  sessionId?: string;
  /** When it happened, if not now. */
  at?: Date;
  /** The visitor asked not to have their data used for ads. */
  adsOptOut?: boolean;
  events: Array<{ name: string; params: Record<string, unknown> }>;
}

/**
 * A stand-in Google Analytics client id for a conversion whose browser had no
 * `_ga` cookie (blocked, or the order was finished by the webhook). Built from
 * the booking or order itself, so a second send of the same conversion carries
 * the same id and Google sees one visitor, not a new one each time.
 * Same shape as a real id: a number below 2^31, a dot, a time in seconds.
 */
export function syntheticClientId(seed: string, atSec: number): string {
  const hash = createHash('sha256').update(seed).digest();
  // Clear the top bit: 31 bits, as in Google's own ids. Zero is not a valid id.
  const n = (hash.readUInt32BE(0) & 0x7fffffff) || 1;
  return `${n}.${Math.floor(atSec)}`;
}

/** True when the session began less than 24 hours before `nowMs`. */
function sessionStillOpen(sessionId: string | undefined, nowMs: number): boolean {
  if (!sessionId || !/^\d{9,12}$/.test(sessionId)) return false;
  const startedMs = Number(sessionId) * 1000;
  // A start time in the future is a made-up id, not a session.
  return startedMs <= nowMs + HOUR_MS && nowMs - startedMs < GA_SESSION_MAX_AGE_MS;
}

/** The body of one Measurement Protocol request. `nowMs` is passed in so tests can fix the clock. */
export function gaEventBody(opts: GaEventInput, nowMs: number = Date.now()): Record<string, unknown> {
  const withSession = sessionStillOpen(opts.sessionId, nowMs);
  // No earlier than 71 hours ago, and never in the future.
  const atMs = opts.at ? Math.min(nowMs, Math.max(opts.at.getTime(), nowMs - GA_MAX_AGE_MS)) : undefined;
  return {
    client_id: opts.clientId,
    ...(atMs !== undefined && !Number.isNaN(atMs) ? { timestamp_micros: Math.round(atMs) * 1000 } : {}),
    ...(opts.adsOptOut ? { consent: { ad_user_data: 'DENIED', ad_personalization: 'DENIED' } } : {}),
    events: opts.events.map((e) => ({
      name: e.name,
      params: {
        ...e.params,
        // Marks the event as ours in reports, and lets Google count it as a real visit.
        sent_from: 'server',
        engagement_time_msec: 1,
        ...(withSession ? { session_id: opts.sessionId } : {}),
      },
    })),
  };
}

// ── Meta (Conversions API) ──────────────────────────────────────────────────

/**
 * Meta refuses a website event more than 7 days old, and refuses the whole
 * request with it. Half a day of margin covers a slow send and clock drift.
 */
export const META_WEBSITE_MAX_AGE_MS = 6.5 * DAY_MS;
/** A sale in the showroom can be reported up to 62 days later. */
export const META_STORE_MAX_AGE_MS = 62 * DAY_MS;

export type MetaActionSource = 'website' | 'physical_store';

export interface MetaEventInput {
  name: string;
  /** The same id the browser pixel sends, so Meta keeps one copy. */
  eventId: string;
  /** When it happened, if not now. */
  at?: Date;
  /** Where it happened. A showroom sale is `physical_store`. Default `website`. */
  actionSource?: MetaActionSource;
  /**
   * The page it happened on, origin and path only. Website events need it.
   * With `contact`, the senior page goes out as the front page (`metaEventBody`).
   */
  sourceUrl?: string;
  /** What the visitor's browser told us (lib/request-context.ts `requestContext`). */
  visitor?: MetaVisitor;
  /** Already hashed contact details (em, ph, fn...). */
  contact?: Record<string, string[]>;
  customData: Record<string, unknown>;
  /** The earlier event this one follows, e.g. the booking behind a showroom sale. */
  originalEvent?: { event_name: string; event_id?: string; event_time?: number };
}

/**
 * When the event happened, in milliseconds: the time given, never later than
 * now. A missing time means now, and so does one that cannot be read (a Date
 * made from a bad string). Sent as it is, a broken time would make Meta refuse
 * the event, and no second try could ever fix it.
 */
function metaEventMs(at: Date | undefined, nowMs: number): number {
  const atMs = at ? at.getTime() : nowMs;
  return Number.isNaN(atMs) ? nowMs : Math.min(atMs, nowMs);
}

/** True when Meta would refuse the event for its age. */
export function metaEventTooOld(opts: Pick<MetaEventInput, 'at' | 'actionSource'>, nowMs: number = Date.now()): boolean {
  const limit = opts.actionSource === 'physical_store' ? META_STORE_MAX_AGE_MS : META_WEBSITE_MAX_AGE_MS;
  return nowMs - metaEventMs(opts.at, nowMs) > limit;
}

/**
 * The page address Meta is given with an event.
 *
 * An event that carries the customer's hashed contact details never names the
 * senior page: that page is for guests 65 and older, and the two together
 * would give a customer's age away (the rule is written out in
 * lib/booking-shapes.ts, above `metaPageAddress`). Such an event gives the
 * site's front page instead. An event with no contact details keeps its page.
 *
 * It is applied here, where every event to Meta is put together, and not by
 * each sender: a signup made in the footer of the senior page once went out
 * with its real address because its sender had no such rule of its own. A new
 * sender cannot forget a rule it never has to know.
 */
function metaSourceUrl(opts: Pick<MetaEventInput, 'sourceUrl' | 'contact'>): string | undefined {
  if (!opts.sourceUrl) return undefined;
  const withContact = Object.keys(opts.contact ?? {}).length > 0;
  return withContact ? metaPageAddress(opts.sourceUrl) : opts.sourceUrl;
}

/**
 * The body of one Conversions API request: always exactly one event, so one bad
 * event can never take others down with it.
 */
export function metaEventBody(opts: MetaEventInput, nowMs: number = Date.now()): Record<string, unknown> {
  const website = (opts.actionSource ?? 'website') === 'website';
  const { fbp, fbc, ip, userAgent } = opts.visitor ?? {};
  const atMs = metaEventMs(opts.at, nowMs);
  const sourceUrl = website ? metaSourceUrl(opts) : undefined;
  return {
    data: [
      {
        event_name: opts.name,
        event_time: Math.floor(atMs / 1000),
        event_id: opts.eventId,
        action_source: website ? 'website' : 'physical_store',
        ...(sourceUrl ? { event_source_url: sourceUrl } : {}),
        user_data: {
          ...opts.contact,
          ...(fbp ? { fbp } : {}),
          ...(fbc ? { fbc } : {}),
          // A browser's address and name belong to a website visit. A sale at the
          // counter has neither, and Meta says not to dress one up as the other.
          ...(website && ip ? { client_ip_address: ip } : {}),
          ...(website && userAgent ? { client_user_agent: userAgent } : {}),
        },
        custom_data: opts.customData,
        ...(opts.originalEvent ? { original_event_data: opts.originalEvent } : {}),
      },
    ],
  };
}

/**
 * The short reason Meta gave for refusing an event, e.g. "OAuthException_190".
 * Only the error's type and code: the message can repeat what was sent, so it is
 * never kept.
 */
export function metaErrorCode(responseText: string): string | undefined {
  try {
    const error = (JSON.parse(responseText) as { error?: Record<string, unknown> } | null)?.error;
    if (!error || typeof error !== 'object') return undefined;
    const parts = [error.type, error.code, error.error_subcode]
      .filter((p) => typeof p === 'string' || typeof p === 'number')
      .map((p) => String(p).replace(/[^A-Za-z0-9]/g, ''))
      .filter(Boolean);
    return parts.length ? parts.join('_').slice(0, 60) : undefined;
  } catch {
    return undefined;
  }
}
