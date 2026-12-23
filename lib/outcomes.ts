import 'server-only';
import { gaConfigured, sendGa } from './ga-server';
import { getContext, mq, mqWrite } from './marketing-db';
import { metaConfigured, sendMeta } from './meta-server';
import {
  countBookings as countBookingsWith,
  getBooking as getBookingWith,
  linkedOrders,
  listBookings as listBookingsWith,
  markReported as markReportedWith,
  setOutcome as setOutcomeWith,
  soldForExport as soldForExportWith,
  type BookingListRow,
  type BookingRecord,
  type LinkedOrder,
  type ListOptions,
  type SetOutcomeInput,
  type SoldRow,
} from './outcome-queries';
import { planReport, type PlannedSend, type StopReason } from './outcome-shapes';
import { recordSkip, sendOnce, type SendOutcome } from './send-once';
import type { Q } from './sql-types';

// What happened after a booking, and telling Google and Meta about it.
//
// Staff record on /admin/marketing/bookings whether a guest showed up and
// whether they bought. With TRACK_STORE_SALES=on, the live site then reports
// "showed" to Google Analytics and a showroom sale to Google Analytics and Meta,
// so the ad that brought the guest is credited with the sale. Without the
// setting nothing leaves: the outcome is only kept in our own table.
//
// A report cannot be taken back, so each one goes out once per booking and
// never again. Two things hold that line: the log of sends (lib/send-once.ts),
// and the amount written on the booking the moment a sale report is accepted.
//
// The rules are in lib/outcome-shapes.ts and the SQL in lib/outcome-queries.ts,
// both tested. This file hands them the live database and does the sending.

const TAG = '[outcomes]';

function isLive(): boolean {
  return process.env.VERCEL_ENV === 'production';
}

function isMissingTable(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === '42P01');
}

/** A failure in a few words for the log: never the query, and never a customer's details. */
function why(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split(':')[0].slice(0, 200);
}

// ── Reading, for the admin screen ───────────────────────────────────────────

/**
 * Run a read for a screen that must still open when the database does not
 * answer: null instead of an error, and the failure is logged. Off the live
 * site a missing table reads as `empty`, as it would in a database nobody has
 * written to yet.
 */
async function orNull<T>(what: string, empty: T, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (!isLive() && isMissingTable(err)) return empty;
    console.error(`${TAG} could not load ${what}`, why(err));
    return null;
  }
}

/** One page of the bookings list, or null when it could not be read. */
export function listBookings(opts: ListOptions): Promise<BookingListRow[] | null> {
  return orNull('bookings', [], () => listBookingsWith(mq, opts));
}

/** How many bookings the list holds, or null when it could not be read. */
export function countBookings(opts: Pick<ListOptions, 'waiting' | 'today'>): Promise<number | null> {
  return orNull('the number of bookings', 0, () => countBookingsWith(mq, opts));
}

/** Showroom sales for Google's upload files, or null when they could not be read. */
export function soldForExport(range: { from: string; to: string }): Promise<SoldRow[] | null> {
  return orNull('showroom sales', [], () => soldForExportWith(mq, range));
}

/** One booking with what staff recorded. Throws when the database cannot be read. */
export function getBooking(reservationId: number): Promise<BookingRecord | null> {
  return getBookingWith(mq, reservationId);
}

/** The online order by the same person that followed this booking, if any. Throws when the database cannot be read. */
export async function linkedOrderFor(reservationId: number): Promise<LinkedOrder | null> {
  return (await linkedOrders(mq, [reservationId])).get(reservationId) ?? null;
}

// ── Writing ─────────────────────────────────────────────────────────────────

class NotLive extends Error {}

/**
 * The database for anything that changes a row. `mqWrite` runs nothing off the
 * live site and answers null; that becomes `NotLive` here, so a query function
 * can never mistake "did not run" for "ran and matched no row".
 */
const write: Q = async <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
  const rows = await mqWrite<T>(strings, ...values);
  if (rows === null) throw new NotLive();
  return rows;
};

export type SaveResult = { saved: true } | { saved: false; reason: 'not_live' | 'no_booking' };

/**
 * Save what staff recorded for a booking. Off the live site nothing is saved
 * (a preview may share the live database). Throws when the database cannot be
 * reached, so the screen can say the press did not take.
 */
export async function setOutcome(input: SetOutcomeInput): Promise<SaveResult> {
  try {
    const row = await setOutcomeWith(write, input);
    return row ? { saved: true } : { saved: false, reason: 'no_booking' };
  } catch (err) {
    if (err instanceof NotLive) return { saved: false, reason: 'not_live' };
    throw err;
  }
}

// ── Reporting ───────────────────────────────────────────────────────────────

function runSend(reservationId: number, send: PlannedSend): Promise<SendOutcome> {
  // If the log of sends cannot be reached there is no telling whether this
  // already went out, and a sale counted twice is worse than one counted late:
  // skip, and let a later press try again.
  const key = { platform: send.platform, event: send.event, ref: String(reservationId), onClaimError: 'skip' as const };
  return send.platform === 'ga4' ? sendOnce(key, () => sendGa(send.ga)) : sendOnce(key, () => sendMeta(send.meta));
}

/** How often writing the reported amount is tried, and how long to wait between tries. */
const MARK_TRIES = 3;
const MARK_WAIT_MS = 500;

/**
 * Write the reported amount on the booking. Tried three times: the sale has
 * already gone out and cannot be taken back, so a database hiccup at this
 * moment must not leave the screen saying it was never reported. Returns
 * whether this call wrote it (false when an earlier one already had).
 */
async function writeReported(reservationId: number, cents: number): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await markReportedWith(write, reservationId, cents);
    } catch (err) {
      if (attempt >= MARK_TRIES) {
        console.error(`${TAG} booking ${reservationId}: the sale was reported but could not be marked as reported`, why(err));
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, MARK_WAIT_MS * attempt));
    }
  }
}

export interface ReportResult {
  /** Why nothing went out, when nothing did. */
  stopped?: StopReason | 'no_booking' | 'context_unreadable' | 'error';
  /** How each report ended, e.g. { "meta store_purchase": "ok" }. */
  sends: Record<string, SendOutcome['state']>;
  /** A sale report was accepted and the amount is now written on the booking. */
  reported: boolean;
}

/**
 * Tell Google and Meta what happened after one booking, if that is switched on
 * and allowed (lib/outcome-shapes.ts `planReport` has the rules). Reads the
 * booking fresh from the database, so it always reports what is saved, not what
 * a form claimed.
 *
 * Call it after the outcome is saved, inside `after()`: staff do not wait for
 * Google. Never throws. Safe to call again for the same booking at any time:
 * what was sent is not sent twice, and what failed is tried again.
 */
export async function reportOutcome(reservationId: number): Promise<ReportResult> {
  const result: ReportResult = { sends: {}, reported: false };
  try {
    const switchOn = process.env.TRACK_STORE_SALES?.trim() === 'on';
    // Checked before anything is read: with the switch off this does no work at all.
    if (!switchOn) return { ...result, stopped: 'switch_off' };
    if (!isLive()) return { ...result, stopped: 'not_live' };

    const record = await getBookingWith(mq, reservationId);
    if (!record) return { ...result, stopped: 'no_booking' };

    let context;
    try {
      context = await getContext('booking', String(reservationId));
    } catch (err) {
      // "Could not look" must never pass for "nothing there": the row says
      // whether this visitor opted out. Nothing is sent. The outcome stays
      // saved, so pressing the button again later reports it.
      console.error(`${TAG} booking ${reservationId}: the visitor's record could not be read, nothing sent`, why(err));
      return { ...result, stopped: 'context_unreadable' };
    }

    const plan = planReport({
      switchOn,
      production: true,
      gaReady: gaConfigured(),
      metaReady: metaConfigured(),
      booking: record.booking,
      context,
      outcome: record.outcome,
      now: new Date(),
    });

    for (const skip of plan.skips) {
      await recordSkip({ platform: skip.platform, event: skip.event, ref: String(reservationId) }, skip.reason);
    }
    if (plan.stopped) result.stopped = plan.stopped;
    if (!plan.sends.length) return result;

    const outcomes = await Promise.all(plan.sends.map((send) => runSend(reservationId, send)));
    plan.sends.forEach((send, i) => {
      result.sends[`${send.platform} ${send.event}`] = outcomes[i].state;
    });

    // The amount is written on the booking as soon as one platform has taken
    // the sale. From then on nothing more is sent for this booking, even after
    // the log of sends has been cleared.
    const accepted = plan.sends.some((send, i) => send.sale && outcomes[i].state === 'ok');
    if (accepted && plan.saleCents !== undefined) {
      result.reported = await writeReported(reservationId, plan.saleCents);
    }
    console.log(`${TAG} booking ${reservationId}`, JSON.stringify(result));
    return result;
  } catch (err) {
    console.error(`${TAG} booking ${reservationId}: report stopped`, why(err));
    return { ...result, stopped: 'error' };
  }
}
