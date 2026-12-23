import { readAttribution, type Attribution } from './attribution';
import { bookingErrorCode, matchForOffer, type BookingErrorCode } from './booking-shapes';
import type { BookingOffer, ConsultMode } from './consult';
import { trackBookingStep } from './events';
import { writeBookingHandoff } from './handoff';
import { bbState, optOutNote } from './privacy';
import { BOOKING_EVENT_ID_RE, type UserMatch } from './tracking-config';

/**
 * What every booking form does the same way: report its steps, send the
 * booking to /api/reserve, and open the confirmation page once it is saved.
 *
 * Four forms book a visit (components/locations/ReserveForm.tsx, fitting,
 * virtual, and the quick picker on the home page). They used to each carry
 * their own copy of this, and the copies had drifted apart. A booking that is
 * counted twice, or not at all, starts with a difference like that.
 *
 * Browser only. The forms reach it through hooks/useBookingFunnel.ts.
 */

/**
 * Report one step of a booking (lib/events.ts). Counting must never get in the
 * way of booking: if reporting a step ever fails, the step is lost and the
 * visitor carries on.
 */
export function reportStep(...step: Parameters<typeof trackBookingStep>): void {
  try {
    trackBookingStep(...step);
  } catch {
    /* a lost count is better than a lost booking */
  }
}

/** Where the visitor came from, or nothing if that cannot be read. A booking is sent either way. */
function cameFrom(): Attribution | undefined {
  try {
    return readAttribution();
  } catch {
    return undefined;
  }
}

/** What /api/reserve said about a booking it saved. */
export interface BookedReply {
  /** The booking's id at Google and Meta. Absent when nothing is to be counted (the server took the sender for a robot). */
  eventId?: string;
  /** The server reports this booking to Google Analytics, so the browser must not. */
  leadSent: boolean;
  /**
   * The visitor already holds this time, booked from another form (a reloaded
   * page, another tab), and that booking was counted then. Nothing is counted now.
   */
  duplicate: boolean;
  /** The customer's contact details as hashes, for the tags on the confirmation page. */
  match?: UserMatch;
}

export type BookingOutcome =
  | { kind: 'booked'; reply: BookedReply }
  /** The server said no. `error` is its own wording, when it gave one. */
  | { kind: 'refused'; code: BookingErrorCode; error?: string }
  /** No usable answer: the request never arrived (`network`), or the answer was not ours (`server`). */
  | { kind: 'unreachable'; code: 'network' | 'server' };

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object';
}

/**
 * Send one booking. `bookingKey` is the form's own random key: the same form
 * sent again carries the same key, and the server then knows it is the same
 * booking. If the first answer was lost on the way, the second press gets the
 * answer the first one earned. Where the visitor came from is added here.
 * Never throws.
 */
export async function sendBooking(bookingKey: string, fields: Record<string, unknown>): Promise<BookingOutcome> {
  let res: Response;
  try {
    res = await fetch('/api/reserve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...fields,
        bookingKey,
        attribution: cameFrom(),
        // This page loaded no Google or Meta tag for the visitor. The server
        // cannot always tell (it sees a country, the page sees a time zone), so
        // it is told, and reports nothing for this booking either. Said the
        // same way by every form on the site (lib/privacy.ts).
        ...optOutNote(),
      }),
    });
  } catch {
    return { kind: 'unreachable', code: 'network' };
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    json = undefined;
  }
  // An error page from in front of the site (a timeout, a bad gateway) is not one of our answers.
  if (!isRecord(json)) return { kind: 'unreachable', code: 'server' };

  if (json.ok !== true) {
    return {
      kind: 'refused',
      code: bookingErrorCode(res.status, json.code),
      ...(typeof json.error === 'string' && json.error ? { error: json.error } : {}),
    };
  }
  return {
    kind: 'booked',
    reply: {
      // Only an id shaped like ours is used. Anything else counts as none.
      ...(typeof json.eventId === 'string' && BOOKING_EVENT_ID_RE.test(json.eventId) ? { eventId: json.eventId } : {}),
      leadSent: json.leadSent === true,
      duplicate: json.duplicate === true,
      ...(isRecord(json.match) ? { match: json.match as UserMatch } : {}),
    },
  };
}

/**
 * Leave the confirmation page a note about the booking (lib/handoff.ts), then
 * open that page.
 *
 * The note is what lets the confirmation page count the booking: without one
 * it counts nothing. So a booking the server did not give an id (a robot's)
 * gets the same page and no note.
 *
 * The page is opened with a full page load, not a move inside the site. Its
 * head script has to run again: that is where the Meta pixel is started with
 * the hashed contact details of this booking. The address carries the date,
 * time, kind of visit and the booking's id. It never carries the customer's
 * email or anything else they typed: page addresses are reported to Google.
 */
export function openConfirmation(
  reply: BookedReply,
  booking: { date: string; slot: string; mode: ConsultMode; offer?: BookingOffer }
): void {
  const params = new URLSearchParams({ date: booking.date, slot: booking.slot, mode: booking.mode });
  if (booking.offer) params.set('offer', booking.offer);
  if (reply.eventId) {
    // The hashes are only ever used by the tags. For a visitor with no tags
    // (opted out, or staff) they are not kept at all. For a booking made on
    // the senior page Meta's are not kept either, whatever the server sent:
    // the pixel on the confirmation page must start without them
    // (lib/booking-shapes.ts `matchForOffer`).
    const state = bbState();
    const match = state.optedOut || state.internal ? undefined : matchForOffer(reply.match, booking.offer);
    writeBookingHandoff({
      eid: reply.eventId,
      leadSent: reply.leadSent,
      mode: booking.mode,
      ...(booking.offer ? { offer: booking.offer } : {}),
      duplicate: reply.duplicate,
      ...(match ? { match } : {}),
      at: Date.now(),
    });
    params.set('eid', reply.eventId);
  }
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full load on purpose: the head script has to run again
  window.location.assign(`/appointment/confirmed?${params}`);
}
