// The steps of saving what staff recorded for a booking, and of telling Google
// and Meta about it: read the booking, decide what goes out
// (lib/outcome-shapes.ts `planReport`), send each report through the log of
// sends, and write the reported amount on the booking. Last come the steps of
// the nightly retry, which runs a report again for the bookings a platform
// refused, and for the ones whose report never got as far as the log of sends.
//
// lib/outcomes.ts is the door the admin screen uses; it hands these steps the
// live database and the real senders. They live here, with both passed in, so
// tests/tracking-outcomes.spec.ts can run every path against a real Postgres
// with made-up senders: the platform that refuses a sale and takes it on a
// later try, the password that is added later, the database that drops out
// right after a sale went through.

import {
  failedReports,
  getBooking,
  isMissingTable,
  markReported,
  markReportedFromLog,
  saleAcceptedAt,
  setOutcome,
  type SetOutcomeInput,
} from './outcome-queries';
import {
  REPORT_WINDOW_DAYS,
  RETRY_UNLOGGED_DAYS,
  SWEEP_MAX_BOOKINGS,
  planReport,
  sweepList,
  sweepTurn,
  type PlannedSend,
  type ReportContext,
  type StopReason,
  type SweepTurn,
} from './outcome-shapes';
// Types only, so nothing from the server-only modules is loaded here.
import type { BookingOutcomeRow } from './marketing-db';
import type { SendKey, SendOutcome, SendResult } from './send-once';
import type { GaEventInput, MetaEventInput } from './server-event-shapes';
import type { Q } from './sql-types';

const TAG = '[outcomes]';

/** A failure in a few words for the log: never the query, and never a customer's details. */
function why(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split(':')[0].slice(0, 200);
}

/**
 * Save one press of an outcome button. Returns the saved row, or null when
 * there is no such booking. `write` must throw when a change did not run.
 *
 * Before the press changes anything, the booking is caught up with the log of
 * sends: if its sale reached Google or Meta earlier and the amount could not be
 * written down then, it is written down now, while the row still holds the
 * amount that went out. What the press changes after that is our own record,
 * as the screen says.
 */
export async function saveSteps(write: Q, input: SetOutcomeInput): Promise<BookingOutcomeRow | null> {
  try {
    await markReportedFromLog(write, input.reservationId);
  } catch (err) {
    // Not a reason to refuse the press. If the database is down, the save
    // below fails too and says so.
    console.error(`${TAG} booking ${input.reservationId}: could not check the log of sends before saving`, why(err));
  }
  return setOutcome(write, input);
}

export interface ReportResult {
  /** Why nothing went out, when nothing did. */
  stopped?: StopReason | 'no_booking' | 'context_unreadable' | 'error';
  /** How each report ended, e.g. { "meta store_purchase": "ok" }. */
  sends: Record<string, SendOutcome['state']>;
  /** The reported amount is written on the booking: it was there already, or this run wrote it. */
  reported: boolean;
}

/** Everything the steps reach outside themselves for. */
export interface ReportTools {
  /** The database, for reading. */
  read: Q;
  /** The database, for anything that changes a row. Must throw when the change did not run. */
  write: Q;
  /** What was saved about the visitor when they booked. Must throw when it cannot be read. */
  context: (reservationId: number) => Promise<ReportContext | null>;
  /** lib/send-once.ts `sendOnce`: lets each report through once. */
  sendOnce: (key: SendKey, send: () => Promise<SendResult>) => Promise<SendOutcome>;
  /** lib/send-once.ts `recordSkip`. */
  recordSkip: (key: Pick<SendKey, 'platform' | 'event' | 'ref'>, reason: string) => Promise<void>;
  sendGa: (event: GaEventInput) => Promise<SendResult>;
  sendMeta: (event: MetaEventInput) => Promise<SendResult>;
  /** TRACK_STORE_SALES is "on". */
  switchOn: boolean;
  /** This is the live site. */
  production: boolean;
  /** The password for reporting to Google Analytics is set. */
  gaReady: boolean;
  /** The password for reporting to Meta is set. */
  metaReady: boolean;
  /** The time, for tests that fix the clock. */
  now?: Date;
  /** How long to wait between tries at writing the reported amount. Tests do not wait. */
  markWaitMs?: number;
}

function runSend(tools: ReportTools, reservationId: number, send: PlannedSend): Promise<SendOutcome> {
  // If the log of sends cannot be reached there is no telling whether this
  // already went out, and a sale counted twice is worse than one counted late:
  // skip. Nothing is written down then, and the nightly retry finds the report
  // by exactly that: an outcome that calls for it, and no line (`sweepSteps`).
  const key = { platform: send.platform, event: send.event, ref: String(reservationId), onClaimError: 'skip' as const };
  return send.platform === 'ga4'
    ? tools.sendOnce(key, () => tools.sendGa(send.ga))
    : tools.sendOnce(key, () => tools.sendMeta(send.meta));
}

/** How often writing the reported amount is tried, and how long to wait between tries. */
const MARK_TRIES = 3;
const MARK_WAIT_MS = 500;

/**
 * Write the reported amount on the booking. Tried three times: the sale has
 * already gone out and cannot be taken back, so a database hiccup at this
 * moment should not leave the screen saying it was never reported. Returns
 * whether the amount now stands on the booking. If all three tries fail, the
 * next press catches it up from the log of sends (`catchUp` below).
 */
async function writeReported(tools: ReportTools, reservationId: number, cents: number): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      // False here only means an earlier run had already written it.
      await markReported(tools.write, reservationId, cents);
      return true;
    } catch (err) {
      if (attempt >= MARK_TRIES) {
        console.error(`${TAG} booking ${reservationId}: the sale was reported but could not be marked as reported`, why(err));
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, (tools.markWaitMs ?? MARK_WAIT_MS) * attempt));
    }
  }
}

/**
 * The log of sends says a sale report "already went out", yet the booking
 * carries no reported amount: an earlier run got the sale through and then
 * could not write the amount down. Write it now, from the log. Returns whether
 * it did. (The log says the same while another run is still sending, or when a
 * second press changed the booking while the first was on its way. Then there
 * is nothing to catch up here: the run that sent the sale writes the amount it
 * sent.)
 */
async function catchUp(tools: ReportTools, reservationId: number): Promise<boolean> {
  try {
    return (await markReportedFromLog(tools.write, reservationId)) !== null;
  } catch (err) {
    console.error(`${TAG} booking ${reservationId}: the reported amount could not be caught up from the log of sends`, why(err));
    return false;
  }
}

/**
 * Tell Google and Meta what happened after one booking, if that is switched on
 * and allowed. Reads the booking fresh from the database, so it always reports
 * what is saved, not what a form claimed.
 *
 * Never throws. Safe to run again for the same booking at any time: what a
 * platform took is not sent to it twice, and what it refused is tried again.
 * That holds after a sale was taken by one platform only: the other still gets
 * it on a later run, for the same amount.
 */
export async function reportSteps(tools: ReportTools, reservationId: number): Promise<ReportResult> {
  const result: ReportResult = { sends: {}, reported: false };
  try {
    // Checked before anything is read: with the switch off this does no work at all.
    if (!tools.switchOn) return { ...result, stopped: 'switch_off' };
    if (!tools.production) return { ...result, stopped: 'not_live' };

    const record = await getBooking(tools.read, reservationId);
    if (!record) return { ...result, stopped: 'no_booking' };

    let context: ReportContext | null;
    try {
      context = await tools.context(reservationId);
    } catch (err) {
      // "Could not look" must never pass for "nothing there": the row says
      // whether this visitor opted out. Nothing is sent. The outcome stays
      // saved, so the nightly retry reports it, or the next press of the button.
      console.error(`${TAG} booking ${reservationId}: the visitor's record could not be read, nothing sent`, why(err));
      return { ...result, stopped: 'context_unreadable' };
    }

    const alreadyReported = record.outcome !== null && record.outcome.reported_cents !== null;
    result.reported = alreadyReported;
    // Asked only for a sale that was already reported. If this read fails, the
    // run stops below with nothing sent, the same as for the visitor's record.
    const reportInLog = alreadyReported ? (await saleAcceptedAt(tools.read, reservationId)) !== null : undefined;

    const plan = planReport({
      switchOn: tools.switchOn,
      production: tools.production,
      gaReady: tools.gaReady,
      metaReady: tools.metaReady,
      booking: record.booking,
      context,
      outcome: record.outcome,
      reportInLog,
      now: tools.now ?? new Date(),
    });

    for (const skip of plan.skips) {
      await tools.recordSkip({ platform: skip.platform, event: skip.event, ref: String(reservationId) }, skip.reason);
    }
    if (plan.stopped) result.stopped = plan.stopped;
    if (!plan.sends.length) return result;

    const outcomes = await Promise.all(plan.sends.map((send) => runSend(tools, reservationId, send)));
    plan.sends.forEach((send, i) => {
      result.sends[`${send.platform} ${send.event}`] = outcomes[i].state;
    });

    // The amount is written on the booking as soon as one platform has taken
    // the sale. From then on that amount is what any later report of this sale
    // carries, and the screen says "Reported".
    if (!alreadyReported && plan.saleCents !== undefined) {
      const saleEnded = (state: SendOutcome['state']) => plan.sends.some((send, i) => send.sale && outcomes[i].state === state);
      if (saleEnded('ok')) result.reported = await writeReported(tools, reservationId, plan.saleCents);
      else if (saleEnded('duplicate')) result.reported = await catchUp(tools, reservationId);
    }
    console.log(`${TAG} booking ${reservationId}`, JSON.stringify(result));
    return result;
  } catch (err) {
    console.error(`${TAG} booking ${reservationId}: report stopped`, why(err));
    return { ...result, stopped: 'error' };
  }
}

// ── The nightly retry ───────────────────────────────────────────────────────

/**
 * How many reports that did not arrive are read at most. A booking has up to
 * three, and some have nothing left to send (lib/outcome-shapes.ts `sweepList`
 * drops the ones it can tell, `sweepTurn` passes over the rest), so this is
 * well above the number of bookings put to a platform in a night.
 */
export const SWEEP_READ_LIMIT = SWEEP_MAX_BOOKINGS * 10;

/** Everything the nightly retry reaches outside itself for. */
export interface SweepTools {
  /** The database, for reading. */
  read: Q;
  /** Report one booking again: `reportSteps` with the live tools (lib/outcomes.ts `reportOutcome`). */
  report: (reservationId: number) => Promise<ReportResult>;
  /** TRACK_STORE_SALES is "on". */
  switchOn: boolean;
  /** This is the live site. */
  production: boolean;
  /** The password for reporting to Google Analytics is set. */
  gaReady: boolean;
  /** The password for reporting to Meta is set. */
  metaReady: boolean;
  /** No booking is started once this long has passed. One that is under way is not cut short. */
  budgetMs: number;
  /** The time in milliseconds, for tests that fix the clock. */
  clock?: () => number;
}

export interface SweepResult {
  /** Why nothing was looked at, when nothing was. */
  stopped?: 'switch_off' | 'not_live' | 'error';
  /** Bookings with a report worth another try: one a platform refused, or one that never left a line in the log of sends. */
  found: number;
  /** Bookings put to a platform again in this run, or whose run broke off. Twenty at most. */
  tried: number;
  /** Of those, the ones where a platform took a report this time. */
  delivered: number;
  /** Of those, the ones whose run broke off. */
  errors: number;
  /** Bookings looked at that had nothing left to send. They do not count towards the twenty. */
  nothingToSend: number;
  /** Bookings not started: the night's twenty were used up, or the time ran out. The next night finds them again. */
  leftForLater: number;
}

/**
 * Report again the bookings that have a report Google or Meta refused, so a
 * showroom sale is not lost because nobody pressed its button a second time.
 * Run once a night by lib/marketing-jobs.ts.
 *
 * It also picks up a report that never left a line in the log of sends: the
 * log could not be reached when the button was pressed, the visitor's record
 * could not be read, or the run was cut off before it began. Such a booking
 * looks finished on the screen, so nobody would press it again. Only outcomes
 * saved in the last few days are picked up this way
 * (lib/outcome-shapes.ts RETRY_UNLOGGED_DAYS says why).
 *
 * It sends nothing itself. Each booking goes through `tools.report`, the same
 * run a press of its button starts: planned afresh from the saved row, sent
 * through the log of sends, closed after the reporting window. So what a
 * platform already took is not sent twice, and a visitor who may not be
 * reported is still not reported.
 *
 * One booking at a time, so a platform that is having a bad night is not
 * handed twenty requests at once. Never throws, and one booking that fails
 * does not stop the ones after it.
 *
 * Twenty bookings a night are put to a platform at most. A booking whose run
 * finds nothing left to send is passed over without using one of the twenty
 * (lib/outcome-shapes.ts `sweepTurn` says why), so the bookings behind it are
 * still reached that night. The time cap holds for all of them alike.
 */
export async function sweepSteps(tools: SweepTools): Promise<SweepResult> {
  const result: SweepResult = { found: 0, tried: 0, delivered: 0, errors: 0, nothingToSend: 0, leftForLater: 0 };
  // Checked before anything is read: with the switch off this does no work at all.
  if (!tools.switchOn) return { ...result, stopped: 'switch_off' };
  if (!tools.production) return { ...result, stopped: 'not_live' };

  const clock = tools.clock ?? Date.now;
  const started = clock();
  let ids: number[];
  try {
    // A platform with no password set is left out of the question. No line is
    // ever written for it, so it would otherwise be asked about for every
    // recent outcome.
    const platforms = [...(tools.gaReady ? ['ga4'] : []), ...(tools.metaReady ? ['meta'] : [])];
    const failed = await failedReports(tools.read, {
      windowDays: REPORT_WINDOW_DAYS,
      unloggedDays: RETRY_UNLOGGED_DAYS,
      limit: SWEEP_READ_LIMIT,
      platforms,
    });
    ids = sweepList({
      switchOn: tools.switchOn,
      production: tools.production,
      gaReady: tools.gaReady,
      metaReady: tools.metaReady,
      failed,
      now: new Date(started),
    });
  } catch (err) {
    // The tables are made with the first booking after this release. Until
    // then nothing can have been refused.
    if (isMissingTable(err)) return result;
    console.error(`${TAG} nightly retry: the refused reports could not be read`, why(err));
    return { ...result, stopped: 'error' };
  }
  result.found = ids.length;

  for (const id of ids) {
    if (result.tried >= SWEEP_MAX_BOOKINGS) break;
    if (clock() - started >= tools.budgetMs) break;
    let turn: SweepTurn;
    try {
      turn = sweepTurn(await tools.report(id));
    } catch (err) {
      // `reportSteps` does not throw. Should a run ever do so, the bookings after it are still tried.
      turn = 'broke_off';
      console.error(`${TAG} booking ${id}: nightly retry broke off`, why(err));
    }
    if (turn === 'nothing_to_send') {
      result.nothingToSend += 1;
      continue;
    }
    result.tried += 1;
    // Everything a platform already had comes back as "duplicate", so a
    // delivery here is a report that was refused before, or never went out,
    // and has now arrived.
    if (turn === 'delivered') result.delivered += 1;
    if (turn === 'broke_off') result.errors += 1;
  }
  result.leftForLater = result.found - result.tried - result.nothingToSend;
  if (result.found) console.log(`${TAG} nightly retry`, JSON.stringify(result));
  return result;
}
