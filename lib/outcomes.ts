import 'server-only';
import { gaConfigured, sendGa } from './ga-server';
import { getContext, mq, mqWrite } from './marketing-db';
import { metaConfigured, sendMeta } from './meta-server';
import {
  countBookings as countBookingsWith,
  getBooking as getBookingWith,
  linkedOrders,
  listBookings as listBookingsWith,
  soldForExport as soldForExportWith,
  type BookingListRow,
  type BookingRecord,
  type LinkedOrder,
  type ListOptions,
  type SetOutcomeInput,
  type SoldRow,
} from './outcome-queries';
import type { ReportFacts } from './outcome-shapes';
import { reportSteps, saveSteps, type ReportResult } from './outcome-steps';
import { recordSkip, sendOnce } from './send-once';
import type { Q } from './sql-types';

// What happened after a booking, and telling Google and Meta about it.
//
// Staff record on /admin/marketing/bookings whether a guest showed up and
// whether they bought. With TRACK_STORE_SALES=on, the live site then reports
// "showed" to Google Analytics and a showroom sale to Google Analytics and Meta,
// so the ad that brought the guest is credited with the sale. Without the
// setting nothing leaves: the outcome is only kept in our own table.
//
// A report cannot be taken back, so each one goes out once per platform per
// booking and never again. Two things hold that line: the log of sends
// (lib/send-once.ts), and a window for reporting that closes before that log is
// cleared. The amount of a sale is written on the booking the moment a platform
// takes it, and is what any later report of that sale carries.
//
// A report a platform refused is tried again: by the next press of that
// booking's button, and every night without anyone pressing (the retry in
// lib/marketing-jobs.ts), until the platform takes it or the window closes.
// The same retry picks up a report that never went out at all, because the
// database could not be reached in the moment after the outcome was saved.
//
// The rules are in lib/outcome-shapes.ts, the SQL in lib/outcome-queries.ts and
// the steps of one report in lib/outcome-steps.ts, all tested. This file hands
// them the live database and the real senders.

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
 * Save what staff recorded for a booking (lib/outcome-steps.ts `saveSteps`).
 * Off the live site nothing is saved: a preview may share the live database.
 * Throws when the database cannot be reached, so the screen can say the press
 * did not take.
 */
export async function setOutcome(input: SetOutcomeInput): Promise<SaveResult> {
  if (!isLive()) return { saved: false, reason: 'not_live' };
  try {
    const row = await saveSteps(write, input);
    return row ? { saved: true } : { saved: false, reason: 'no_booking' };
  } catch (err) {
    if (err instanceof NotLive) return { saved: false, reason: 'not_live' };
    throw err;
  }
}

// ── Reporting ───────────────────────────────────────────────────────────────

/**
 * What decides whether showroom sales are reported, and to whom: the owner's
 * switch, the live site, and a password for each platform. Read when asked,
 * never when this file loads.
 */
export function reportingFacts(): Pick<ReportFacts, 'switchOn' | 'production' | 'gaReady' | 'metaReady'> {
  return {
    switchOn: process.env.TRACK_STORE_SALES?.trim() === 'on',
    production: isLive(),
    gaReady: gaConfigured(),
    metaReady: metaConfigured(),
  };
}

/**
 * The owner has switched on sharing showroom sales with Google and Meta, and
 * this is the live site. The upload files for Google Ads hang on the same
 * switch as the automatic reports: they carry the same sales to the same place.
 */
export function storeSalesOn(): boolean {
  const facts = reportingFacts();
  return facts.switchOn && facts.production;
}

export type { ReportResult };

/**
 * Tell Google and Meta what happened after one booking, if that is switched on
 * and allowed (lib/outcome-shapes.ts `planReport` has the rules, and
 * lib/outcome-steps.ts the steps). Reads the booking fresh from the database,
 * so it always reports what is saved, not what a form claimed.
 *
 * Call it after the outcome is saved, inside `after()`: staff do not wait for
 * Google. Never throws. Safe to call again for the same booking at any time:
 * what a platform took is not sent to it twice, and what it refused is tried
 * again, also after the other platform took the sale.
 */
export function reportOutcome(reservationId: number): Promise<ReportResult> {
  return reportSteps(
    {
      read: mq,
      write,
      context: (id) => getContext('booking', String(id)),
      sendOnce,
      recordSkip,
      sendGa,
      sendMeta,
      ...reportingFacts(),
    },
    reservationId
  );
}
