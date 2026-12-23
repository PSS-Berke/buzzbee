// What happened after a booking: did the guest come, did they buy. Staff record
// it on /admin/marketing/bookings, and a sale made in the showroom can then be
// reported back to Google and Meta so the ad that brought the guest gets the
// credit.
//
// This file holds the rules, with no database and no network in it, so tests
// can check every one with plain values:
// - what staff may type (the amount, the sale date)
// - when a sale happened, as a moment in time (showroom clocks, Chicago)
// - which reports go out for one booking, and which must not
// - which bookings the nightly job reports again, after a platform refused
//   them or their report never got as far as the log of sends
// - what the screen says about where sales are being reported
//
// lib/outcome-queries.ts holds the SQL, lib/outcome-steps.ts the steps of one
// report, and lib/outcomes.ts hands both the live database and the real senders.

import { sanitizeTouch, type Touch } from './attribution';
import { CHANNEL_GROUPS, channelGroup, channelLabel } from './channels';
import type { TrackingContextRow } from './marketing-db';
import { STAFF, UNKNOWN, groupLabel } from './marketing-report-math';
import type { MetaVisitor } from './meta-server';
import { metaContact } from './order-events';
import type { Platform } from './send-once';
import type { GaEventInput, MetaEventInput } from './server-event-shapes';
import { REPORT_TZ, RETENTION } from './tracking-config';

// ── What staff can record ───────────────────────────────────────────────────

export const OUTCOMES = ['showed', 'no_show', 'cancelled', 'sold'] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const PAID_VIAS = ['showroom', 'website'] as const;
export type PaidVia = (typeof PAID_VIAS)[number];

/** The words the screen uses for each outcome. */
export const OUTCOME_LABELS: Readonly<Record<Outcome, string>> = {
  showed: 'Showed',
  no_show: 'No-show',
  cancelled: 'Cancelled',
  sold: 'Bought',
};

export const PAID_VIA_LABELS: Readonly<Record<PaidVia, string>> = {
  showroom: 'In showroom',
  website: 'On the website',
};

/** A sale is between $1 and $25,000. Outside that it is a typing slip, and a slip must not reach the ad platforms. */
export const SALE_MIN_CENTS = 100;
export const SALE_MAX_CENTS = 2_500_000;

/** What the amount box accepts: up to six digits, then at most two after a dot. No $ and no commas. */
export const AMOUNT_PATTERN = '\\d{1,6}(\\.\\d{1,2})?';
const AMOUNT_RE = new RegExp(`^${AMOUNT_PATTERN}$`);

/**
 * The typed amount in cents, or null when it is not an amount we take.
 * Worked out from the digits, never by multiplying a fraction: 1299.99 * 100 is
 * not quite 129999 in a computer.
 */
export function parseAmount(text: string | null | undefined): number | null {
  const typed = (text ?? '').trim();
  if (!AMOUNT_RE.test(typed)) return null;
  const [dollars, fraction = ''] = typed.split('.');
  const cents = Number(dollars) * 100 + Number(fraction.padEnd(2, '0'));
  return cents >= SALE_MIN_CENTS && cents <= SALE_MAX_CENTS ? cents : null;
}

function validSaleCents(cents: number | null | undefined): cents is number {
  return typeof cents === 'number' && Number.isInteger(cents) && cents >= SALE_MIN_CENTS && cents <= SALE_MAX_CENTS;
}

/** True for a day that exists, written YYYY-MM-DD. "2026-02-30" does not. */
export function isRealDate(day: string | null | undefined): day is string {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const [y, m, d] = day.split('-').map(Number);
  const made = new Date(Date.UTC(y, m - 1, d));
  return made.getUTCFullYear() === y && made.getUTCMonth() === m - 1 && made.getUTCDate() === d;
}

/** Why a form was refused, as one word the screen turns into a sentence. */
export type OutcomeFormError = 'booking' | 'outcome' | 'amount' | 'date' | 'paid';

export interface OutcomeInput {
  reservationId: number;
  outcome: Outcome;
  /** Set for "sold" only. */
  saleCents: number | null;
  /** YYYY-MM-DD, set for "sold" only. */
  soldOn: string | null;
  paidVia: PaidVia | null;
}

/**
 * Read what an outcome form sent. Every field is treated as typed by a
 * stranger: the form is ours, but nothing stops a browser from sending
 * something else, and what is saved here can end up at Google and Meta.
 *
 * `today` is the showroom's date (YYYY-MM-DD). Whether the booking exists, and
 * whether the sale date is on or after the day it was made, is checked by the
 * caller, who has the booking.
 */
export function parseOutcomeForm(
  fields: { booking?: string | null; outcome?: string | null; amount?: string | null; sold_on?: string | null; paid_via?: string | null },
  today: string
): { ok: true; value: OutcomeInput } | { ok: false; error: OutcomeFormError } {
  const refuse = (error: OutcomeFormError) => ({ ok: false as const, error });

  const idText = (fields.booking ?? '').trim();
  // No leading zero, no sign, no decimals, and small enough to be a real id.
  if (!/^[1-9]\d{0,14}$/.test(idText)) return refuse('booking');
  const reservationId = Number(idText);

  const outcome = OUTCOMES.find((o) => o === fields.outcome);
  if (!outcome) return refuse('outcome');

  const amountText = (fields.amount ?? '').trim();
  if (outcome !== 'sold') {
    // An amount next to "no-show" means the wrong button was pressed. Better to
    // say so than to quietly drop a sale.
    if (amountText) return refuse('amount');
    return { ok: true, value: { reservationId, outcome, saleCents: null, soldOn: null, paidVia: null } };
  }

  const saleCents = parseAmount(amountText);
  if (saleCents === null) return refuse('amount');

  const soldOn = (fields.sold_on ?? '').trim();
  if (!isRealDate(soldOn) || soldOn > today) return refuse('date');

  const paidVia = PAID_VIAS.find((p) => p === fields.paid_via);
  if (!paidVia) return refuse('paid');

  return { ok: true, value: { reservationId, outcome, saleCents, soldOn, paidVia } };
}

/** A sale cannot be dated before its booking was made, or after today (both showroom dates). */
export function soldOnAllowed(soldOn: string | null, bookedAt: Date, today: string): boolean {
  return isRealDate(soldOn) && soldOn >= chicagoDay(bookedAt) && soldOn <= today;
}

// ── Showroom clocks ─────────────────────────────────────────────────────────
// A booking has a date and a time slot as the showroom's wall clock shows them.
// Google and Meta want a moment in time. The clocks change twice a year, so the
// same "2:30 PM" is a different moment in July than in December.

let clock: Intl.DateTimeFormat | undefined;

/** What the showroom's clock and calendar show at one moment. */
function showroomClock(ms: number): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  clock ??= new Intl.DateTimeFormat('en-US', {
    timeZone: REPORT_TZ,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const part: Record<string, number> = {};
  for (const p of clock.formatToParts(new Date(ms))) if (p.type !== 'literal') part[p.type] = Number(p.value);
  return { y: part.year, mo: part.month, d: part.day, h: part.hour, mi: part.minute, s: part.second };
}

const two = (n: number) => String(n).padStart(2, '0');

/** The showroom's date at one moment, YYYY-MM-DD. */
export function chicagoDay(at: Date): string {
  const c = showroomClock(at.getTime());
  return `${c.y}-${two(c.mo)}-${two(c.d)}`;
}

/** The showroom's date and time at one moment, "2026-12-20 14:30:00", the form Google's upload files ask for. */
export function chicagoStamp(at: Date): string {
  const c = showroomClock(at.getTime());
  return `${c.y}-${two(c.mo)}-${two(c.d)} ${two(c.h)}:${two(c.mi)}:${two(c.s)}`;
}

/** How far the showroom's clock is from UTC at one moment, in milliseconds (negative: behind). */
function showroomOffset(ms: number): number {
  const c = showroomClock(ms);
  return Date.UTC(c.y, c.mo - 1, c.d, c.h, c.mi, c.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * The showroom's date and time at one moment with how far its clock is from
 * UTC written after it: "2026-12-20T14:30:00-06:00" in winter,
 * "2026-07-04T14:30:00-05:00" in summer.
 *
 * For a file whose reader is not told which time zone the times are in
 * (Google's Data Manager). A time written this way is one moment whoever reads
 * it, so nothing has to be chosen at upload, and no wrong choice can shift
 * every sale by hours. It also tells apart the two 1:30 AMs of the night the
 * clocks go back.
 */
export function chicagoOffsetStamp(at: Date): string {
  const ms = at.getTime();
  const c = showroomClock(ms);
  const minutes = Math.round(showroomOffset(ms) / 60_000);
  const away = Math.abs(minutes);
  const offset = `${minutes < 0 ? '-' : '+'}${two(Math.floor(away / 60))}:${two(away % 60)}`;
  return `${c.y}-${two(c.mo)}-${two(c.d)}T${two(c.h)}:${two(c.mi)}:${two(c.s)}${offset}`;
}

/** When nothing says what time of day it was: the middle of the showroom's day. */
const MIDDAY = '12:00';

/**
 * The moment the showroom's clock shows `slot` ("14:30") on `day` (YYYY-MM-DD).
 * A missing or odd slot counts as midday.
 */
export function chicagoTime(day: string, slot: string | null | undefined): Date {
  const [y, m, d] = day.split('-').map(Number);
  const [h, mi] = (slot && /^([01]\d|2[0-3]):[0-5]\d$/.test(slot) ? slot : MIDDAY).split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, h, mi);
  // The offset depends on the moment, and the moment on the offset. A first
  // guess lands within a few hours; asking again from there gives the offset in
  // force on that day, whichever side of a clock change it falls.
  const guess = wall - showroomOffset(wall);
  return new Date(wall - showroomOffset(guess));
}

/**
 * When a showroom sale happened, as one moment: the sale date at the time of
 * the booked visit, on the showroom's clock.
 *
 * Never later than now (a sale cannot be reported from the future, and both
 * platforms refuse one), and never before the booking itself was made (the sale
 * followed the booking, and Meta is told which booking).
 */
export function saleTime(sale: { soldOn: string; slot: string | null | undefined; bookedAt: Date; now: Date }): Date {
  const wall = chicagoTime(sale.soldOn, sale.slot).getTime();
  return new Date(Math.min(Math.max(wall, sale.bookedAt.getTime()), sale.now.getTime()));
}

// ── Which reports go out ────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * For how long after a booking's first recorded outcome it may still be
 * reported.
 *
 * The log that stops a second copy of a report (lib/send-once.ts) is cleared
 * after 90 days. Past that, the log could no longer tell that "showed" had
 * already gone to Google. Reports stop five days before the log forgets, so a
 * booking is reported once and never again, however often its buttons are
 * pressed later. Every line the log holds for a booking was written after its
 * first outcome, so inside the window none of them has been cleared yet.
 */
export const REPORT_WINDOW_DAYS = RETENTION.sendsDays - 5;

/** The booking, as far as a report needs it. */
export interface ReportBooking {
  id: number;
  name: string;
  email: string;
  phone: string | null;
  /** The booked visit, YYYY-MM-DD. */
  visit_date: string | null;
  /** "14:30". */
  time_slot: string | null;
  created_at: Date;
}

/** What staff recorded for it. */
export interface ReportOutcome {
  outcome: Outcome;
  sale_cents: number | null;
  /** YYYY-MM-DD. */
  sold_on: string | null;
  paid_via: PaidVia | null;
  /**
   * The amount of the sale, once Google or Meta has taken it. From then on that
   * is the amount every report of this sale carries, whatever is corrected on
   * the screen afterwards.
   */
  reported_cents: number | null;
  /** When the first outcome was recorded. Never changes after that. */
  outcome_at: Date;
}

/**
 * What was saved about the visitor when they booked (lib/marketing-db.ts): the
 * parts a report is made from, and the parts that tell an erased person's
 * marker from a visitor's own record (`isEraseMarker`).
 */
export type ReportContext = Pick<
  TrackingContextRow,
  | 'opted_out'
  | 'internal'
  | 'ga_client_id'
  | 'fbp'
  | 'fbc'
  | 'event_id'
  | 'ga_session_id'
  | 'click_ids'
  | 'touches'
  | 'channel'
  | 'channel_group'
  | 'utm_source'
  | 'referrer'
  | 'landing'
  | 'page'
  | 'device'
  | 'region'
>;

/**
 * True for the row scripts/erase-person.mjs leaves on the booking of a person
 * who asked to be forgotten: marked "opted out", and empty otherwise. No id
 * shared with Google or Meta, no browser id, no ad click, no arrival, and
 * nothing of where the booking came from.
 *
 * The record of a visitor who opted out by themselves is not such a row: it
 * still holds the page they booked on and the channel. The difference matters
 * to `planReport`. For the visitor, a report that is not sent is written down
 * as skipped. For the erased person nothing is written at all: a new line in
 * the log of sends would be a line about them again.
 *
 * The same test, column for column, as the `marker` in
 * lib/erase-person-queries.mjs `findPerson`, as lib/order-queries.ts
 * `ordersMarkedDoNotReport`, and as the "Needs an outcome" list in
 * lib/outcome-queries.ts. A test holds them to the same rows.
 */
export function isEraseMarker(c: ReportContext): boolean {
  // The two that are lists must be there and hold nothing. A part that is
  // missing altogether proves nothing, so a row without it is not a marker.
  const clicks: unknown = c.click_ids;
  const noClicks = typeof clicks === 'object' && clicks !== null && !Array.isArray(clicks) && Object.keys(clicks).length === 0;
  const noArrivals = Array.isArray(c.touches) && c.touches.length === 0;
  return (
    c.opted_out === true &&
    c.event_id === null &&
    c.ga_client_id === null &&
    c.ga_session_id === null &&
    c.fbp === null &&
    c.fbc === null &&
    noClicks &&
    noArrivals &&
    c.channel === null &&
    c.channel_group === null &&
    c.utm_source === null &&
    c.referrer === null &&
    c.landing === null &&
    c.page === null &&
    c.device === null &&
    c.region === null
  );
}

export interface ReportFacts {
  /** TRACK_STORE_SALES is "on". */
  switchOn: boolean;
  /** This is the live site. */
  production: boolean;
  /** The password for reporting to Google Analytics is set. */
  gaReady: boolean;
  /** The password for reporting to Meta is set. */
  metaReady: boolean;
  booking: ReportBooking;
  /** Null when nothing was saved at booking time. */
  context: ReportContext | null;
  /** Null when staff have recorded nothing yet. */
  outcome: ReportOutcome | null;
  /**
   * For a sale that was already reported: the log of sends still holds the
   * report that was accepted. Not asked, and not needed, for any other booking.
   */
  reportInLog?: boolean;
  now: Date;
}

/** One report to make: which platform, under which name in the log of sends, and the exact message. */
export type PlannedSend =
  | { platform: 'ga4'; event: 'qualify_lead' | 'close_convert_lead'; sale: boolean; ga: GaEventInput }
  | { platform: 'meta'; event: 'store_purchase'; sale: true; meta: MetaEventInput };

/** Why nothing at all goes out, in one word. */
export type StopReason =
  | 'switch_off'
  | 'not_live'
  | 'no_outcome'
  | 'nothing_to_report'
  | 'already_reported'
  | 'too_late'
  | 'not_set_up'
  | 'no_context'
  | 'opted_out'
  | 'internal';

export interface ReportPlan {
  /** Set when nothing goes out at all. */
  stopped?: StopReason;
  /** What to send. Each goes through the log of sends, so a second press sends nothing. */
  sends: PlannedSend[];
  /**
   * What is deliberately not sent, to be written in the log of sends with the
   * reason. Only for reasons that can never change for this booking: a line in
   * that log is final.
   */
  skips: Array<{ platform: Platform; event: string; reason: string }>;
  /**
   * The amount a sale report carries, in cents: the recorded amount, or for a
   * sale that was already reported, the amount it was reported for. Kept on the
   * booking once a sale report is accepted.
   */
  saleCents?: number;
}

/** Meta's and Google's id for one showroom sale. One per booking, so a repeat is recognisable as a repeat. */
export function saleOrderId(reservationId: number): string {
  return `sale-${reservationId}`;
}

/**
 * Decide what is reported to Google and Meta for one booking. Sends nothing
 * itself: lib/outcome-steps.ts carries the plan out, and the log of sends
 * (lib/send-once.ts) lets each report through once.
 *
 * The rules, in the order they are checked:
 * - Nothing unless the owner switched showroom reporting on, on the live site.
 * - Only "showed" and "bought" are news. Bought counts as showed too.
 * - Nothing once the reporting window has passed (REPORT_WINDOW_DAYS).
 * - A sale that Google or Meta already took stays open, inside the window, to
 *   whatever has not gone out yet: a platform that refused it that day, or one
 *   whose password was added later. It goes out for the amount that was
 *   reported, so both platforms hold the same sale even if the amount on the
 *   screen was corrected since. This leans on the log of sends to stop a second
 *   copy, so it holds only while that log still has the accepted report. If it
 *   does not, nothing more is sent for the booking.
 * - Nothing for a visitor who opted out, for a staff booking, or when no record
 *   of the visitor was saved with the booking: we could not know they agreed.
 *   Each report that is not sent for one of these reasons is written down as
 *   skipped. Not so for a person who was erased on request (`isEraseMarker`):
 *   nothing is sent and nothing is written, so the log of sends stays free of
 *   lines about them.
 * - Google Analytics: "showed" (qualify_lead), and for a showroom sale the sale
 *   with its amount (close_convert_lead). Both under the visitor's own
 *   Analytics id from the day they booked. No id saved, nothing sent.
 * - Meta: a showroom sale only, as a purchase made in a shop.
 * - A sale paid on the website is never reported from here: the website order
 *   already was.
 */
export function planReport(f: ReportFacts): ReportPlan {
  const stop = (stopped: StopReason, skips: ReportPlan['skips'] = []): ReportPlan => ({ stopped, sends: [], skips });

  if (!f.switchOn) return stop('switch_off');
  if (!f.production) return stop('not_live');
  const o = f.outcome;
  if (!o) return stop('no_outcome');
  const reportedCents = o.reported_cents;
  const reported = reportedCents !== null;
  // A sale that was reported and then changed to a no-show or a cancellation:
  // what went out cannot be taken back, and nothing more goes out.
  if (o.outcome !== 'showed' && o.outcome !== 'sold') return stop(reported ? 'already_reported' : 'nothing_to_report');
  if (f.now.getTime() - o.outcome_at.getTime() > REPORT_WINDOW_DAYS * DAY_MS) return stop('too_late');
  // The log of sends is what tells "Meta has this sale" from "Meta never got
  // it". If the accepted report is no longer in it, the log was cleared, and
  // sending on its word could count the sale twice.
  if (reported && !f.reportInLog) return stop('already_reported');

  const saleCents = reported ? reportedCents : o.sale_cents;
  const sale = o.outcome === 'sold' && o.paid_via === 'showroom' && validSaleCents(saleCents) && isRealDate(o.sold_on);

  // A platform with no password set is left alone entirely. Writing "skipped"
  // for it would be final, and the sale could not be sent once the password is added.
  const wanted: Array<{ platform: Platform; event: PlannedSend['event'] }> = [];
  if (f.gaReady) wanted.push({ platform: 'ga4', event: 'qualify_lead' });
  if (sale && f.gaReady) wanted.push({ platform: 'ga4', event: 'close_convert_lead' });
  if (sale && f.metaReady) wanted.push({ platform: 'meta', event: 'store_purchase' });
  // Nothing is wanted only when Google Analytics has no password ("showed" goes
  // there alone). With Meta set up, that leaves a visit that was not a showroom sale.
  if (!wanted.length) return stop(f.metaReady ? 'nothing_to_report' : 'not_set_up');

  // These three can never change for a booking, so each wanted report is
  // written down as skipped, with the reason.
  const refuse = (reason: 'no_context' | 'opted_out' | 'internal') =>
    stop(
      reason,
      wanted.map((w) => ({ ...w, reason }))
    );
  const c = f.context;
  if (!c) return refuse('no_context');
  // The erased person's marker says "opted out" too, and stops the report the
  // same way. But it leaves no line: scripts/erase-person.mjs took this
  // person's lines out of the log, and promises a second run finds none.
  if (isEraseMarker(c)) return stop('opted_out');
  if (c.opted_out) return refuse('opted_out');
  if (c.internal) return refuse('internal');

  const b = f.booking;
  const nowMs = f.now.getTime();
  const visitMs = b.visit_date && isRealDate(b.visit_date) ? Math.min(chicagoTime(b.visit_date, b.time_slot).getTime(), nowMs) : nowMs;
  const soldAt = sale && o.sold_on ? saleTime({ soldOn: o.sold_on, slot: b.time_slot, bookedAt: b.created_at, now: f.now }) : undefined;
  const value = sale && validSaleCents(saleCents) ? saleCents / 100 : undefined;

  // Google's own shape for a client id: two numbers with a dot between.
  const clientId = c.ga_client_id && /^\d{1,20}\.\d{1,20}$/.test(c.ga_client_id) ? c.ga_client_id : undefined;

  const plan: ReportPlan = { sends: [], skips: [] };
  for (const w of wanted) {
    if (w.platform === 'ga4') {
      if (!clientId) {
        plan.skips.push({ ...w, reason: 'no_client_id' });
      } else if (w.event === 'qualify_lead') {
        plan.sends.push({
          platform: 'ga4',
          event: 'qualify_lead',
          sale: false,
          // They came at the time of the visit. If they are recorded as having
          // bought before that, they came no later than they bought.
          ga: { clientId, at: new Date(soldAt ? Math.min(visitMs, soldAt.getTime()) : visitMs), events: [{ name: 'qualify_lead', params: {} }] },
        });
      } else if (soldAt && value !== undefined) {
        plan.sends.push({
          platform: 'ga4',
          event: 'close_convert_lead',
          sale: true,
          ga: { clientId, at: soldAt, events: [{ name: 'close_convert_lead', params: { value, currency: 'USD' } }] },
        });
      }
    } else if (soldAt && value !== undefined) {
      const contact = metaContact({ email: b.email, phone: b.phone, name: b.name });
      const visitor: MetaVisitor = { ...(c.fbp ? { fbp: c.fbp } : {}), ...(c.fbc ? { fbc: c.fbc } : {}) };
      const orderId = saleOrderId(b.id);
      plan.sends.push({
        platform: 'meta',
        event: 'store_purchase',
        sale: true,
        meta: {
          name: 'Purchase',
          eventId: orderId,
          actionSource: 'physical_store',
          at: soldAt,
          contact,
          ...(Object.keys(visitor).length ? { visitor } : {}),
          customData: { currency: 'USD', value, order_id: orderId },
          // The booking this sale followed, by the id Meta already has for it.
          originalEvent: {
            event_name: 'Schedule',
            ...(c.event_id ? { event_id: c.event_id } : {}),
            event_time: Math.floor(b.created_at.getTime() / 1000),
          },
        },
      });
    }
  }
  if (sale && validSaleCents(saleCents) && plan.sends.some((s) => s.sale)) plan.saleCents = saleCents;
  return plan;
}

// ── Trying a report again ───────────────────────────────────────────────────
// A report Google or Meta refused (a password that ran out, a bad hour at the
// platform) is tried again when staff press that booking's button again. So is
// one that never got as far as the log of sends: the database dropped out
// just after the outcome was saved, or the run ended before it began. Nobody
// presses a finished booking twice, so the nightly job (lib/marketing-jobs.ts)
// does it for them. This part decides which bookings it tries.

/**
 * At most this many bookings are put to Google or Meta again in one night. The
 * rest wait for the next. A booking that turns out to have nothing left to
 * send does not use up one of these (`sweepTurn` below).
 */
export const SWEEP_MAX_BOOKINGS = 20;

/**
 * For how many days after an outcome was last saved a report of it that has
 * no line at all in the log of sends is still tried by the nightly job.
 *
 * A report normally leaves its line within seconds of the press. One with no
 * line never ran to the end, and the nights right after are the time to catch
 * it. The limit is there for the day the owner switches TRACK_STORE_SALES on:
 * every outcome recorded while it was off has no line either, and without a
 * limit months of old sales would start going out by themselves. With it, at
 * most the last three days do.
 */
export const RETRY_UNLOGGED_DAYS = 3;

/**
 * One report that did not arrive, with what its booking says now
 * (lib/outcome-queries.ts `failedReports`): a platform refused it, or it has
 * no line in the log of sends at all.
 */
export interface FailedReport {
  reservation_id: number;
  /** "ga4" or "meta", as the log of sends names them. */
  platform: string;
  /** qualify_lead, close_convert_lead or store_purchase. */
  event: string;
  /** How often it has been tried. None for a report with no line in the log. */
  attempts: number;
  /** When it was last tried. For a report with no line in the log, when the outcome was last saved. */
  failed_at: Date;
  outcome: string;
  paid_via: string | null;
  /** When the booking's first outcome was recorded. The window for reporting is counted from it. */
  outcome_at: Date;
}

export interface SweepFacts extends Pick<ReportFacts, 'switchOn' | 'production' | 'gaReady' | 'metaReady'> {
  /** The reports that did not arrive: refused by a platform, or with no line in the log of sends. */
  failed: readonly FailedReport[];
  now: Date;
}

/**
 * Which bookings the nightly job reports again, in the order it tries them.
 *
 * A report that did not arrive counts only when a new run would really send
 * it, by the rules of `planReport`:
 * - Nothing unless the owner switched showroom reporting on, on the live site.
 * - Only inside the reporting window, counted from the booking's first outcome.
 * - Only to a platform whose password is still set.
 * - "Showed" (qualify_lead) only while the booking says showed or bought, and
 *   a sale (close_convert_lead, store_purchase) only while it says bought in
 *   the showroom. A booking staff have since changed to a no-show, or to a
 *   sale paid on the website, has nothing left to send.
 *
 * Each booking is listed once, however many of its reports did not arrive.
 * The one tried least comes first (a report that was never tried at all before
 * any that was), then the one that has waited longest, so a report that is
 * refused night after night does not stand in front of one that has had no
 * second try yet.
 *
 * The list is not cut to the night's twenty here. Some of these bookings will
 * turn out to have nothing left to send once their run looks closer (see
 * `sweepTurn`), and the night's twenty must not be spent on them.
 *
 * This only picks who is tried. What is sent, and whether the visitor may be
 * reported at all, is decided afresh by `planReport` when each booking is run.
 */
export function sweepList(f: SweepFacts): number[] {
  if (!f.switchOn || !f.production) return [];
  const nowMs = f.now.getTime();
  const worth = f.failed.filter((r) => {
    if (!Number.isSafeInteger(r.reservation_id) || r.reservation_id <= 0) return false;
    // Written so that a date that cannot be read counts as outside the window.
    if (!(nowMs - r.outcome_at.getTime() <= REPORT_WINDOW_DAYS * DAY_MS)) return false;
    const showed = r.outcome === 'showed' || r.outcome === 'sold';
    const showroomSale = r.outcome === 'sold' && r.paid_via === 'showroom';
    if (r.platform === 'ga4' && r.event === 'qualify_lead') return f.gaReady && showed;
    if (r.platform === 'ga4' && r.event === 'close_convert_lead') return f.gaReady && showroomSale;
    if (r.platform === 'meta' && r.event === 'store_purchase') return f.metaReady && showroomSale;
    return false;
  });
  const inOrder = [...worth].sort(
    (a, b) => a.attempts - b.attempts || a.failed_at.getTime() - b.failed_at.getTime() || a.reservation_id - b.reservation_id
  );
  return [...new Set(inOrder.map((r) => r.reservation_id))];
}

/**
 * How the run of one booking ended, as the nightly job counts it:
 * - delivered: a platform took a report this time.
 * - asked: a report was started and not taken. The platform refused it again
 *   or gave no answer in time, the sender wrote it off as too old, or the log
 *   of sends could not be reached to let it through.
 * - broke_off: the run stopped on a fault (the database did not answer).
 * - nothing_to_send: the run ended in good order without putting anything to
 *   a platform.
 */
export type SweepTurn = 'delivered' | 'asked' | 'broke_off' | 'nothing_to_send';

/**
 * Read the answer of one booking's run for the nightly job.
 *
 * The first three kinds use up one of the night's twenty: each cost a platform
 * a request, or met a fault that the next booking would meet too. The last
 * does not. Its refused line is still in the log of sends, but a new run has
 * nothing to send for it: the visitor's record no longer holds the id Google
 * knew them by, or the booking is gone. Such a line is never tried, so it
 * never moves down the list. If it counted, twenty of them would stand in
 * front of every real refused sale, night after night, until the reporting
 * window closed.
 *
 * `sends` says how each report ended (lib/send-once.ts). "duplicate" means the
 * platform already has it or another run is sending it right now, and "off"
 * means this is not the live site: nothing went out for either.
 */
export function sweepTurn(run: { stopped?: string; sends: Readonly<Record<string, string>> }): SweepTurn {
  if (run.stopped === 'error' || run.stopped === 'context_unreadable') return 'broke_off';
  const ended = Object.values(run.sends);
  if (ended.includes('ok')) return 'delivered';
  if (ended.some((state) => state !== 'duplicate' && state !== 'off')) return 'asked';
  return 'nothing_to_send';
}

// ── What the screen says ────────────────────────────────────────────────────

/** Where showroom sales are being reported right now. */
export type ReportingState = 'off' | 'not_set_up' | 'google' | 'meta' | 'both';

/**
 * Whether showroom sales reach anybody, and whom. The switch alone is not
 * enough: with no password for Google Analytics and none for Meta there is
 * nobody to report to, and the screen must not say "On".
 */
export function reportingState(f: Pick<ReportFacts, 'switchOn' | 'production' | 'gaReady' | 'metaReady'>): ReportingState {
  if (!f.switchOn || !f.production) return 'off';
  if (f.gaReady && f.metaReady) return 'both';
  if (f.gaReady) return 'google';
  if (f.metaReady) return 'meta';
  return 'not_set_up';
}

/** The word shown after "Showroom sales to Google and Meta:". */
export const REPORTING_LABELS: Readonly<Record<ReportingState, string>> = {
  off: 'Off',
  not_set_up: 'Not set up',
  google: 'Google only',
  meta: 'Meta only',
  both: 'On',
};

/**
 * The two lines under "Came from" on the bookings screen: the channel, under
 * the plain name the overview gives it (lib/marketing-report-math.ts
 * `groupLabel`), and below it the name of the visit itself ("Google ad" under
 * "Paid Search", "ChatGPT (AI assistant)" under "AI Assistant").
 *
 * The channel is whatever was saved with the booking. A bucket we know is
 * spelled out the way the overview spells it. Anything else is shown as it
 * stands and never looked up, so an odd value cannot put odd words on screen.
 *
 * The second line is left out in two cases only, both checked letter for
 * letter: it is the very word of the first line ("Email" under "Email"), or
 * the booking is a direct visit and the line is the name every direct visit
 * carries, which the first line has just said in other words. Looking for one
 * name inside the other is not safe: it would also drop "ChatGPT (AI
 * assistant)" under "AI Assistant", and then nobody could see on this line
 * which assistant sent the booking.
 */
export function cameFrom(row: { internal: boolean | null; channel_group: string | null; channel: string | null }): {
  group: string;
  detail: string | null;
} {
  if (row.internal) return { group: STAFF, detail: null };
  const bucket = CHANNEL_GROUPS.find((g) => g === row.channel_group);
  const group = bucket ? groupLabel(bucket) : row.channel_group || UNKNOWN;
  const detail = row.channel?.trim() || null;
  const direct = bucket === channelGroup({}) && detail === channelLabel({});
  const repeats = detail === row.channel_group || detail === group || direct;
  return { group, detail: repeats ? null : detail };
}

/**
 * The arrivals saved with a booking, oldest first, cleaned the same way they
 * were when they came in. The column is ours, but a row edited by hand or
 * written by older code can hold anything, and one odd value must not take the
 * whole screen of bookings down with it.
 */
export function storedPath(raw: unknown): Touch[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(sanitizeTouch).filter((t): t is Touch => Boolean(t));
}
