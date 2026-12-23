import { BOOKING_OFFERS, type BookingOffer, type ConsultMode } from './consult';
import { BOOKING_EVENT_ID_RE, GOOGLE_ADS_ID, HASH_RE, type BookingSurface, type UserMatch } from './tracking-config';

/**
 * What Google and Meta are told about one booking, built in one place.
 *
 * A booking is reported twice on purpose: by the server the moment it is saved
 * (lib/booking-events.ts), and by the visitor's browser on the confirmation
 * page (components/booking/BookingConfirmedTracker.tsx). Meta keeps one of the
 * two only if they say exactly the same thing under the same id, so both sides
 * build their events with the functions below.
 *
 * Pure functions, safe in the browser and on the server, so tests can check
 * every word that is sent.
 */

// ── The booking's id ────────────────────────────────────────────────────────

/**
 * The id a booking is known by at Google and Meta: "booking-" and the random
 * key its form made. Undefined when the key is not one of ours, so the caller
 * makes a fresh id instead of trusting what was sent.
 */
export function bookingIdFromKey(bookingKey: unknown): string | undefined {
  if (typeof bookingKey !== 'string') return undefined;
  const id = `booking-${bookingKey.trim().toLowerCase()}`;
  return BOOKING_EVENT_ID_RE.test(id) ? id : undefined;
}

// ── What a booking is worth ─────────────────────────────────────────────────

/**
 * The dollar value given to every booking, from the text of
 * NEXT_PUBLIC_BOOKING_VALUE_USD: a plain positive amount under 100000, such as
 * "150" or "149.50". Anything else means "no value", and none is sent.
 */
export function parseBookingValue(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !/^\d{1,5}(\.\d{1,2})?$/.test(raw.trim())) return undefined;
  const value = Number(raw.trim());
  return value > 0 && value < 100_000 ? value : undefined;
}

/**
 * The value set for bookings, or undefined when none is. Read the same way by
 * the server and the browser, so both copies of an event carry the same amount.
 */
export function bookingValueUsd(): number | undefined {
  return parseBookingValue(process.env.NEXT_PUBLIC_BOOKING_VALUE_USD?.trim());
}

function valueFields(value: number | undefined): { value?: number; currency?: 'USD' } {
  return value ? { value, currency: 'USD' } : {};
}

// ── The events ──────────────────────────────────────────────────────────────

export interface BookingFacts {
  mode: ConsultMode;
  /** The ad landing page the booking was made on, if any. */
  offer?: BookingOffer;
  /** From `bookingValueUsd()`. */
  value?: number;
}

/** Google Analytics `generate_lead`. `transaction_id` is the booking's id, so the same booking is always the same lead. */
export function leadParams(eid: string, b: BookingFacts): Record<string, string | number> {
  return {
    lead_source: b.offer ? BOOKING_OFFERS[b.offer].source : 'booking',
    booking_type: b.mode,
    transaction_id: eid,
    ...valueFields(b.value),
  };
}

/**
 * The senior page is for guests 65 and older. Meta receives a booking next to
 * the customer's hashed email and phone, and must not be told their age with
 * it. So that page's bookings go to Meta under a name that says nothing.
 * Google Analytics, which gets no contact details, keeps the real name.
 */
const META_NEUTRAL_CATEGORY = 'offer-booking';

/** What goes with Meta's `Schedule`, from the pixel and from the server alike. */
export function scheduleData(b: BookingFacts): Record<string, string | number> {
  const category = b.offer === 'senior' ? META_NEUTRAL_CATEGORY : b.offer ? BOOKING_OFFERS[b.offer].source : undefined;
  return {
    booking_type: b.mode,
    ...(category ? { content_category: category } : {}),
    ...valueFields(b.value),
  };
}

// ── Google Ads ──────────────────────────────────────────────────────────────

/** Our own Google Ads account, then the label of one conversion: "AW-18309122302/AbC-dEf_123". */
const ADS_SEND_TO_RE = /^AW-\d{6,20}\/[A-Za-z0-9_-]{4,60}$/;

export interface AdsConversion {
  /** Hashed email and phone in Google's format, for `gtag('set', 'user_data', ...)`. Absent when there is neither. */
  userData?: Record<string, string>;
  params: Record<string, string | number>;
}

/**
 * The Google Ads booking conversion, when one is set up. `sendTo` is the text
 * of NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO. Undefined when it is not set, is
 * not shaped like a conversion, or names an account that is not ours: the
 * Google tag on the page only knows our account, so nothing could arrive.
 */
export function adsConversion(
  sendTo: string | undefined,
  eid: string,
  value: number | undefined,
  match: UserMatch | undefined
): AdsConversion | undefined {
  const to = sendTo?.trim();
  if (!to || !ADS_SEND_TO_RE.test(to) || !to.startsWith(`${GOOGLE_ADS_ID}/`)) return undefined;
  // A missing detail is left out. Google reads an empty one as a detail that matches nobody.
  const userData: Record<string, string> = {};
  if (match?.gem && HASH_RE.test(match.gem)) userData.sha256_email_address = match.gem;
  if (match?.gph && HASH_RE.test(match.gph)) userData.sha256_phone_number = match.gph;
  return {
    ...(Object.keys(userData).length ? { userData } : {}),
    params: { send_to: to, transaction_id: eid, ...valueFields(value) },
  };
}

// ── The forms ───────────────────────────────────────────────────────────────

/** Which form a booking step came from: the ad landing page's own name, else the page the form sits on. */
export function offerSurface(offer: BookingOffer): BookingSurface {
  return `offer:${offer}`;
}

/** Why a booking did not go through, as one fixed word. The message the visitor saw is never reported. */
export type BookingErrorCode = 'validation' | 'slot_taken' | 'rate_limited' | 'server' | 'network';

/** The word for a refusal from /api/reserve, from its status and the `code` in its answer. */
export function bookingErrorCode(status: number, code?: unknown): BookingErrorCode {
  if (status === 409 || code === 'slot_taken') return 'slot_taken';
  if (status === 429) return 'rate_limited';
  if (status === 400) return 'validation';
  return 'server';
}

// ── Remembering that this browser booked ────────────────────────────────────

/** localStorage: when this browser last finished a booking, in milliseconds. Nothing else is kept. */
export const BOOKED_AT_KEY = 'bb_booked_at';
/** Someone who has just booked is not asked to book again for this long. */
export const BOOKED_QUIET_DAYS = 30;

/** Note that a booking was just made here, so the home pop-up leaves this visitor alone. */
export function rememberBooked(nowMs: number = Date.now()): void {
  try {
    localStorage.setItem(BOOKED_AT_KEY, String(nowMs));
  } catch {
    /* storage blocked: the pop-up may ask once more, nothing worse */
  }
}

/** Did this browser book in the last 30 days? False when storage is blocked or the note cannot be read. */
export function bookedRecently(nowMs: number = Date.now()): boolean {
  try {
    const at = Number(localStorage.getItem(BOOKED_AT_KEY) || 0);
    // A time in the future is a wrong clock, not a booking still to come.
    return at > 0 && at <= nowMs && nowMs - at < BOOKED_QUIET_DAYS * 24 * 60 * 60 * 1000;
  } catch {
    return false;
  }
}
