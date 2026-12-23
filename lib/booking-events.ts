import 'server-only';
import { findOwnRecentBooking, savedBookingEventId } from './booking-queries';
import {
  reportBookingWith,
  startReport,
  whoHoldsSlotWith,
  type BookingReportInput,
  type SlotHolder,
  type SlotQuestion,
} from './booking-report';
import { bookingValueUsd } from './booking-shapes';
import { gaConfigured, sendGa } from './ga-server';
import { mq, mqSafe, recordContext } from './marketing-db';
import { metaConfigured, sendMeta } from './meta-server';
import type { RequestContext } from './request-context';
import { recordSkip, sendOnce } from './send-once';
import type { Q } from './sql-types';

// The tracking side of a booking, for app/api/reserve/route.ts.
//
// The moment a booking is saved, `reportBooking` starts keeping our own record
// of where the booking came from and telling Google Analytics (`generate_lead`)
// and Meta (`Schedule`) about it. Nobody waits for that: the route goes on to
// the Teams meeting, the emails and the customer's answer, and the report is
// seen through after the answer is sent. A slow or broken Google or Meta can
// therefore never hold a booking up, and nothing here can throw.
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
// It also answers one question for a booking that was refused because its time
// is already held: is the booking that holds it this visitor's own, and did this
// very form make it (`whoHoldsSlot`)? That is how a second press after a lost
// answer ends in "you are booked", counted once, instead of "that time is taken".
//
// The rules themselves are in lib/booking-report.ts, where tests run them. This
// file gives them the live database and the real senders.

export { bookingMatch, type BookingReportInput, type SlotHolder } from './booking-report';
export { bookingIdFromKey, bookingValueUsd, matchForOffer } from './booking-shapes';

const TAG = '[booking-events]';

/** Each lookup below gets this long. They run while the customer waits, so they must not hang. */
const LOOKUP_MS = 3000;

/** `lookup`, given up on after three seconds. A lookup that fails or is given up on is logged and passed on. */
async function inTime<T>(what: string, lookup: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`gave up after ${LOOKUP_MS} ms`)), LOOKUP_MS);
      }),
    ]);
  } catch (err) {
    console.error(`${TAG} could not look for ${what}`, err instanceof Error ? err.name : 'error');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Our own records, read so that a failure is "nothing there": off the live site
 * the table may not exist at all, and that is not worth an error in the log.
 */
const ourRecords: Q = async <T>(strings: TemplateStringsArray, ...values: unknown[]) =>
  (await mqSafe<T>(strings, ...values)) ?? [];

/**
 * Who holds a time slot that a booking was just refused for: somebody else,
 * this visitor from another form, or this very form on its second press (the
 * rules are in lib/booking-report.ts `whoHoldsSlotWith`). Asked only when a
 * booking was refused because the slot is taken. Never throws: if the database
 * cannot say, the visitor is told the slot is taken, as before.
 */
export function whoHoldsSlot(ask: SlotQuestion): Promise<SlotHolder> {
  return whoHoldsSlotWith(
    {
      findOwn: (date, slot, email) => inTime('an earlier booking', findOwnRecentBooking(mq, date, slot, email)),
      savedEventId: (reservationId) =>
        inTime("an earlier booking's form", savedBookingEventId(ourRecords, reservationId)),
    },
    ask
  );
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

/** Keep our record of the booking and report it to Google Analytics and Meta. Never throws. */
async function report(input: BookingReportInput): Promise<void> {
  try {
    await reportBookingWith(
      { recordContext, sendOnce, recordSkip, sendGa, sendMeta, gaConfigured, metaConfigured, value: bookingValueUsd() },
      input
    );
  } catch (err) {
    console.error(`${TAG} ${input.eid} not reported`, err instanceof Error ? err.name : 'error');
  }
}

/**
 * Keep our record of the booking and report it to Google Analytics and Meta,
 * starting now. Call it the moment the booking is saved, with Next's `after`
 * as `later`: the report runs while the route gets on with the Teams meeting
 * and the emails, and `after` sees it through once the customer has their
 * answer (lib/booking-report.ts `startReport` says why it must not start any
 * later). Nothing waits for it, and it never throws.
 */
export function reportBooking(input: BookingReportInput, later: (work: () => Promise<void>) => void): void {
  startReport(() => report(input), later);
}
