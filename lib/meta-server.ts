import 'server-only';
import { createHash } from 'node:crypto';

// Server-side copy of the Meta `Schedule` booking event, sent with the Meta
// Conversions API the moment a booking is saved.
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

export const META_PIXEL_ID = '1824635118812873';
const GRAPH_VERSION = process.env.META_GRAPH_VERSION?.trim() || 'v24.0';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function readCookie(header: string | null | undefined, name: string): string | undefined {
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
  bookingType: 'in-person' | 'virtual';
  contentCategory?: string;
}): Promise<boolean> {
  const token = process.env.META_CAPI_TOKEN?.trim();
  if (!token) return false;

  const fbp = readCookie(opts.cookieHeader, '_fbp');
  let fbc = readCookie(opts.cookieHeader, '_fbc');
  if (!fbc && opts.fbclid) fbc = `fb.1.${Date.now()}.${opts.fbclid}`;

  const userData: Record<string, unknown> = {
    em: [sha256(opts.email.trim().toLowerCase())],
  };
  const ph = normalizePhoneForMeta(opts.phone);
  if (ph) userData.ph = [sha256(ph)];
  const fn = opts.firstName?.trim().split(/\s+/)[0]?.toLowerCase();
  if (fn) userData.fn = [sha256(fn)];
  if (fbp) userData.fbp = fbp;
  if (fbc) userData.fbc = fbc;
  if (opts.ip && opts.ip !== 'unknown') userData.client_ip_address = opts.ip;
  if (opts.userAgent) userData.client_user_agent = opts.userAgent;

  const body = {
    data: [
      {
        event_name: 'Schedule',
        event_time: Math.floor(Date.now() / 1000),
        event_id: opts.eventId,
        action_source: 'website',
        event_source_url: opts.sourceUrl,
        user_data: userData,
        custom_data: {
          booking_type: opts.bookingType,
          ...(opts.contentCategory ? { content_category: opts.contentCategory } : {}),
        },
      },
    ],
  };

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${META_PIXEL_ID}/events?access_token=${encodeURIComponent(token)}`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      // Meta explains a refusal (bad token, bad field) in the body; never log the token.
      const detail = await res.text().catch(() => '');
      console.error('[meta-server] Schedule not accepted', res.status, detail.slice(0, 500));
      return false;
    }
    return true;
  } catch (err) {
    console.error('[meta-server] Schedule failed; browser pixel still sends it', err);
    return false;
  }
}
