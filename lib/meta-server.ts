import 'server-only';
import { sha256 } from './order-events';
import type { SendResult } from './send-once';
import { metaErrorCode, metaEventBody, metaEventTooOld, type MetaEventInput } from './server-event-shapes';
import { META_PIXEL_ID } from './tracking-config';

// Server-side copies of the Meta events that matter, sent with the Meta
// Conversions API: `Schedule` the moment a booking is saved, the shopping steps
// (app/api/track, app/api/checkout) and `Purchase` (lib/order-tracking.ts).
//
// Why: the browser pixel's Schedule on /appointment/confirmed only reaches Meta
// if the visitor's browser lets fbevents.js load and stays long enough to send
// it. Ad blockers, Safari/iOS tracking protection, Instagram's in-app browser
// and closing the tab right away all drop it, so real bookings were not showing
// in Events Manager and Meta ads could not optimise for them.
//
// Both copies carry the same event id (`booking-<reservation id>`), so Meta
// keeps one when both arrive. The server copy carries the visitor's _fbp/_fbc
// cookies (or a _fbc rebuilt from the ad click id the site captured), IP and
// browser, plus hashed email and phone, which is what lets Meta tie the booking
// back to the ad click.
//
// Needs META_CAPI_TOKEN (Events Manager > Busby Website > Settings >
// Conversions API > Generate access token). Without it nothing is sent and the
// browser pixel works as before.
//
// Two senders live here for now. `postMetaEvent` is the one today's bookings and
// shopping steps use. `sendMeta` is the newer one that the tracking upgrade
// moves them to: it only ever runs on the live site, can report a sale made in
// the showroom, and says why a send did not happen instead of a bare false.

export { META_PIXEL_ID };

/**
 * Which version of Meta's API to call. META_GRAPH_VERSION can move it forward
 * without a code change, but only a value shaped like "v24.0" is used: the
 * version goes straight into the address, so anything else is ignored.
 */
function graphVersion(): string {
  const wanted = process.env.META_GRAPH_VERSION?.trim();
  return wanted && /^v\d+\.\d+$/.test(wanted) ? wanted : 'v24.0';
}

function eventsUrl(token: string): string {
  return `https://graph.facebook.com/${graphVersion()}/${META_PIXEL_ID}/events?access_token=${encodeURIComponent(token)}`;
}

export function readCookie(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return undefined;
}

/** The id both the browser pixel and the server send, so Meta keeps one copy. */
export function bookingEventId(reservationId: number | string): string {
  return `booking-${reservationId}`;
}

/** Normalised for Meta: digits only, with the US country code. */
function normalizePhoneForMeta(phone: string): string | undefined {
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 10) return `1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return digits;
  return digits || undefined;
}

/** The browser details Meta uses to tie an event to an ad click. */
export interface MetaVisitor {
  fbp?: string;
  fbc?: string;
  ip?: string;
  userAgent?: string;
  /** Browser sent Global Privacy Control: no contact details, limited data use. */
  optedOut?: boolean;
}

/** Reads the visitor from the pixel's cookies. A click id the pixel never saved
 *  (blocked, or a faster click) is rebuilt from the one the site captured. */
export function metaVisitor(opts: {
  cookieHeader: string | null | undefined;
  ip: string | undefined;
  userAgent: string | null | undefined;
  fbclid?: string;
  fbclidAt?: string;
  optedOut?: boolean;
}): MetaVisitor {
  const seen = opts.fbclidAt ? Date.parse(opts.fbclidAt) : NaN;
  return {
    fbp: readCookie(opts.cookieHeader, '_fbp'),
    fbc:
      readCookie(opts.cookieHeader, '_fbc') ??
      (opts.fbclid ? `fb.1.${Number.isNaN(seen) ? Date.now() : seen}.${opts.fbclid}` : undefined),
    ip: opts.ip && opts.ip !== 'unknown' ? opts.ip : undefined,
    userAgent: opts.userAgent ?? undefined,
    optedOut: opts.optedOut,
  };
}

/** Sends one event to Meta. False when not sent, for any reason. Never throws. */
export async function postMetaEvent(opts: {
  name: string;
  eventId: string;
  at?: Date;
  sourceUrl: string;
  visitor: MetaVisitor;
  /** Already hashed contact details (em, ph, fn...). */
  contact?: Record<string, string[]>;
  customData: Record<string, unknown>;
}): Promise<boolean> {
  const token = process.env.META_CAPI_TOKEN?.trim();
  if (!token) return false;

  const { fbp, fbc, ip, userAgent, optedOut } = opts.visitor;
  const body = {
    data: [
      {
        event_name: opts.name,
        event_time: Math.floor((opts.at ?? new Date()).getTime() / 1000),
        event_id: opts.eventId,
        action_source: 'website',
        event_source_url: opts.sourceUrl,
        user_data: {
          ...(optedOut ? {} : opts.contact),
          ...(fbp ? { fbp } : {}),
          ...(fbc ? { fbc } : {}),
          ...(ip ? { client_ip_address: ip } : {}),
          ...(userAgent ? { client_user_agent: userAgent } : {}),
        },
        custom_data: opts.customData,
        ...(optedOut
          ? {
              data_processing_options: ['LDU'],
              data_processing_options_country: 0,
              data_processing_options_state: 0,
            }
          : {}),
      },
    ],
  };

  try {
    const res = await fetch(eventsUrl(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      // Meta explains a refusal (bad token, bad field) in the body; never log the token.
      const detail = await res.text().catch(() => '');
      console.error(`[meta-server] ${opts.name} not accepted`, res.status, detail.slice(0, 500));
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[meta-server] ${opts.name} failed; the browser pixel still sends its copy`, err);
    return false;
  }
}

export async function sendServerSchedule(opts: {
  eventId: string;
  cookieHeader: string | null | undefined;
  ip: string | undefined;
  userAgent: string | null | undefined;
  sourceUrl: string;
  email: string;
  phone: string;
  firstName?: string;
  fbclid?: string;
  optedOut?: boolean;
  bookingType: 'in-person' | 'virtual';
  contentCategory?: string;
}): Promise<boolean> {
  const contact: Record<string, string[]> = { em: [sha256(opts.email.trim().toLowerCase())] };
  const ph = normalizePhoneForMeta(opts.phone);
  if (ph) contact.ph = [sha256(ph)];
  const fn = opts.firstName?.trim().split(/\s+/)[0]?.toLowerCase();
  if (fn) contact.fn = [sha256(fn)];

  return postMetaEvent({
    name: 'Schedule',
    eventId: opts.eventId,
    sourceUrl: opts.sourceUrl,
    visitor: metaVisitor(opts),
    contact,
    customData: {
      booking_type: opts.bookingType,
      ...(opts.contentCategory ? { content_category: opts.contentCategory } : {}),
    },
  });
}

// ── The newer sender ────────────────────────────────────────────────────────

/** Sends run after the customer has their answer, so waiting for a slow reply costs them nothing. */
const SEND_TIMEOUT_MS = 10_000;

/** True when the Conversions API token is set, so the server can report to Meta. */
export function metaConfigured(): boolean {
  return Boolean(process.env.META_CAPI_TOKEN?.trim());
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

/**
 * Sends one event to Meta and says what happened. Never throws.
 *
 * Nothing is sent unless this is the live site (`not_production`) and the token
 * is set (`no_secret`). A website event needs the page it happened on
 * (`no_source_url`). An event Meta would refuse for its age is not sent at all
 * (`too_old`): 6.5 days for the website, 62 days for a sale in the showroom.
 * `timeout` means Meta may or may not have it.
 *
 * A showroom sale (`actionSource: 'physical_store'`) carries no page, IP address
 * or browser name. `originalEvent` names the booking it followed.
 *
 * This sender has no opted-out mode: an opted-out visitor's event is never sent,
 * and it is the caller that decides that, before calling.
 */
export async function sendMeta(opts: MetaEventInput): Promise<SendResult> {
  // Previews and local runs must never add to the live ad data.
  if (process.env.VERCEL_ENV !== 'production') return { ok: false, detail: 'not_production' };
  const token = process.env.META_CAPI_TOKEN?.trim();
  if (!token) return { ok: false, detail: 'no_secret' };

  try {
    const website = (opts.actionSource ?? 'website') === 'website';
    if (website && !opts.sourceUrl) return { ok: false, detail: 'no_source_url' };
    // One event past the limit fails the whole request, so it is stopped here.
    if (metaEventTooOld(opts)) return { ok: false, detail: 'too_old' };

    const res = await fetch(eventsUrl(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metaEventBody(opts)),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res.ok) {
      // Meta explains a refusal in the body. Only its error type and code are
      // kept: the message can repeat what was sent.
      const detail = metaErrorCode(await res.text().catch(() => '')) ?? 'rejected';
      console.error(`[meta-server] ${opts.name} not accepted`, res.status, detail);
      return { ok: false, status: res.status, detail };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    // Only the kind of failure is logged: the address that failed holds the token.
    if (isTimeout(err)) {
      console.error(`[meta-server] ${opts.name} timed out`);
      return { ok: false, timeout: true, detail: 'timeout' };
    }
    console.error(`[meta-server] ${opts.name} failed`, err instanceof Error ? err.name : 'error');
    return { ok: false, detail: 'network' };
  }
}
