import 'server-only';
import { findOwnRecentBooking as findOwn } from './booking-queries';
import { reportBookingWith, type BookingReportInput } from './booking-report';
import { bookingValueUsd } from './booking-shapes';
import { gaConfigured, sendGa } from './ga-server';
import { mq, recordContext } from './marketing-db';
import { metaConfigured, sendMeta } from './meta-server';
import type { RequestContext } from './request-context';
import { recordSkip, sendOnce } from './send-once';

// The tracking side of a booking, for app/api/reserve/route.ts.
//
// When a booking is saved the route answers the customer first. Then, with the
// customer already on their way to the confirmation page, `reportBooking` keeps
// our own record of where the booking came from and tells Google Analytics
// (`generate_lead`) and Meta (`Schedule`) about it. A slow or broken Google or
// Meta can therefore never hold a booking up, and nothing here can throw.
//
// Why from the server at all: the browser's own copy on /appointment/confirmed
// only arrives if the visitor's browser lets the tags load and stays long enough
// to send. Ad blockers, private browsers, in-app browsers and a closed tab all
// drop it, and then a real booking never shows up against the ad that earned it.
//
// What switches it on: GA_MP_API_SECRET for Google Analytics, META_CAPI_TOKEN
// for Meta. Without one, that platform gets nothing from the server and the
// browser's copy is the only one, as before. Only the live site sends.
//
// The rules themselves are in lib/booking-report.ts, where tests run them. This
// file gives them the live database and the real senders.

export { bookingMatch, withBrowserOptOut, type BookingReportInput } from './booking-report';
export { bookingIdFromKey, bookingValueUsd } from './booking-shapes';

const TAG = '[booking-events]';

/** The lookup below gets this long. It runs while the customer waits, so it must not hang. */
const LOOKUP_MS = 3000;

/**
 * The id of this visitor's own booking of a time slot, made in the last 30
 * minutes, or null (lib/booking-queries.ts). Asked only when a booking was
 * refused because the slot is taken. Never throws: if the database cannot say,
 * the answer is null and the visitor is told the slot is taken, as before.
 */
export async function findOwnRecentBooking(date: string, slot: string, email: string): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      findOwn(mq, date, slot, email),
      new Promise<null>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`gave up after ${LOOKUP_MS} ms`)), LOOKUP_MS);
      }),
    ]);
  } catch (err) {
    console.error(`${TAG} could not look for an earlier booking`, err instanceof Error ? err.name : 'error');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Does the server tell Google Analytics about this booking? Yes whenever it is
 * set up to, on the live site. The answer goes to the browser as `leadSent`,
 * and the browser then never sends its own copy.
 *
 * It is decided by the set-up, not by how the send went: Google cannot merge
 * two copies of a lead, so "the server's copy timed out, let the browser try
 * too" would count some bookings twice. One owner per booking, known up front.
 */
export function serverOwnsLead(ctx: RequestContext): boolean {
  return ctx.live && gaConfigured();
}

/**
 * Keep our record of the booking and report it to Google Analytics and Meta.
 * Call it inside `after()`. Never throws.
 */
export async function reportBooking(input: BookingReportInput): Promise<void> {
  try {
    await reportBookingWith(
      { recordContext, sendOnce, recordSkip, sendGa, sendMeta, gaConfigured, metaConfigured, value: bookingValueUsd() },
      input
    );
  } catch (err) {
    console.error(`${TAG} ${input.eid} not reported`, err instanceof Error ? err.name : 'error');
  }
}
