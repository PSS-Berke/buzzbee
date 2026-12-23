// The SQL behind the bookings screen (/admin/marketing/bookings): the list of
// bookings with where each came from, what staff recorded about the visit, the
// showroom sales that go into Google's upload files, and the reports a platform
// refused, for the nightly job that tries them again.
//
// Every function takes the database as its first argument (`q`, see
// lib/sql-types.ts). On the site that is the live connection, handed over by
// lib/outcomes.ts. In tests/tracking-outcomes.spec.ts it is a real Postgres
// inside the test, so each statement here has been run for real before it ships.
//
// The driver returns a bigint as text and a date as a Date, so ids are cast to
// int and dates to 'YYYY-MM-DD' text in the SQL, as lib/db.ts does.

import type { Touch } from './attribution';
// Types only, so nothing from the server-only module is loaded here.
import type { BookingOutcomeRow } from './marketing-db';
import type { FailedReport, Outcome, PaidVia, ReportBooking, ReportOutcome } from './outcome-shapes';
import type { Q } from './sql-types';

// ── The list ────────────────────────────────────────────────────────────────

/** An online order by the same person, paid after they booked. */
export interface LinkedOrder {
  order_number: string;
  paid_at: Date;
  /** What the goods cost and was kept: subtotal less discount and refunds, no tax or shipping. */
  goods_cents: number;
}

/** One line of the bookings screen. */
export interface BookingListRow {
  id: number;
  name: string;
  /** The booked visit, YYYY-MM-DD. */
  visit_date: string | null;
  /** "14:30". */
  time_slot: string | null;
  /** Which form took the booking. */
  source: string;
  created_at: Date;

  // Where the visitor came from, saved when they booked. All null when nothing was saved.
  has_context: boolean;
  opted_out: boolean | null;
  internal: boolean | null;
  channel_group: string | null;
  channel: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  /** The page the booking was made on. */
  page: string | null;
  /** Every arrival, oldest first. */
  touches: Touch[] | null;

  // What staff recorded. All null until they do.
  outcome: Outcome | null;
  sale_cents: number | null;
  /** YYYY-MM-DD. */
  sold_on: string | null;
  paid_via: PaidVia | null;
  web_order_number: string | null;
  reported_cents: number | null;
  outcome_at: Date | null;
  /** Once a sale is reported this stays at the moment of the report (see `setOutcome`). */
  updated_at: Date | null;

  linked_order: LinkedOrder | null;
}

export interface ListOptions {
  limit: number;
  offset: number;
  /** Only visits that have happened and have no outcome yet. Needs `today`. */
  waiting?: boolean;
  /** The showroom's date, YYYY-MM-DD. */
  today?: string;
}

/** True for Postgres' "there is no such table": a table that is made on first use and has not been used yet. */
export function isMissingTable(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === '42P01');
}

/**
 * The first online order by the same email address, paid after the booking was
 * made and within 90 days of it, for each of the given bookings.
 *
 * It is there to stop one sale being reported twice: a guest who books, visits
 * and then pays on the website is already counted as a website order.
 *
 * An order that was refunded in full is passed over: the guest did not buy
 * online after all, and the row must not steer staff to "On the website". A
 * part refund comes off the amount shown. Refunds are counted the way the
 * orders screen counts them (lib/db.ts): every refund Stripe has not marked
 * failed or canceled.
 *
 * The orders tables are made the first time an order is saved. Until then there
 * are no orders to find, which is what this answers.
 */
export async function linkedOrders(q: Q, reservationIds: number[]): Promise<Map<number, LinkedOrder>> {
  const found = new Map<number, LinkedOrder>();
  if (!reservationIds.length) return found;
  let rows: Array<LinkedOrder & { reservation_id: number }>;
  try {
    rows = await q<LinkedOrder & { reservation_id: number }>`
      select r.id::int as reservation_id, w.order_number, w.paid_at, w.goods_cents
        from reservations r
       cross join lateral (
              select o.order_number, o.paid_at,
                     (o.subtotal_cents - o.discount_cents - coalesce(back.cents, 0))::int as goods_cents
                from web_orders o
                left join lateral (
                       select sum(f.amount_cents) as cents
                         from web_order_refunds f
                        where f.stripe_session_id = o.stripe_session_id
                          and f.status not in ('failed', 'canceled')
                     ) back on true
               where lower(o.email) = lower(r.email)
                 and o.paid_at > r.created_at
                 and o.paid_at <= r.created_at + interval '90 days'
                 and (coalesce(back.cents, 0) = 0 or o.subtotal_cents - o.discount_cents - back.cents > 0)
               order by o.paid_at asc
               limit 1
            ) w
       where r.id = any(${reservationIds}::bigint[])
    `;
  } catch (err) {
    if (isMissingTable(err)) return found;
    throw err;
  }
  for (const { reservation_id, ...order } of rows) found.set(Number(reservation_id), order);
  return found;
}

/**
 * Bookings, the latest visit first, each with where it came from, what staff
 * recorded, and an online order by the same person if there is one.
 */
export async function listBookings(q: Q, opts: ListOptions): Promise<BookingListRow[]> {
  const waiting = Boolean(opts.waiting && opts.today);
  const rows = await q<Omit<BookingListRow, 'linked_order'>>`
    select r.id::int as id, r.name,
           to_char(r.preferred_date, 'YYYY-MM-DD') as visit_date, r.time_slot, r.source, r.created_at,
           (c.ref is not null) as has_context, c.opted_out, c.internal,
           c.channel_group, c.channel, c.utm_campaign, c.utm_term, c.page, c.touches,
           o.outcome, o.sale_cents, to_char(o.sold_on, 'YYYY-MM-DD') as sold_on, o.paid_via,
           o.web_order_number, o.reported_cents, o.outcome_at, o.updated_at
      from reservations r
      left join tracking_context c on c.kind = 'booking' and c.ref = r.id::text
      left join booking_outcomes o on o.reservation_id = r.id
     where not ${waiting}::boolean
        or (o.reservation_id is null and r.preferred_date <= ${opts.today ?? null}::date)
     order by r.preferred_date desc nulls last, r.time_slot desc nulls last, r.id desc
     limit ${opts.limit}::int offset ${opts.offset}::int
  `;
  const orders = await linkedOrders(
    q,
    rows.map((r) => r.id)
  );
  return rows.map((r) => ({ ...r, linked_order: orders.get(r.id) ?? null }));
}

/** How many bookings the list holds in all, for the page links. */
export async function countBookings(q: Q, opts: Pick<ListOptions, 'waiting' | 'today'> = {}): Promise<number> {
  const waiting = Boolean(opts.waiting && opts.today);
  const rows = await q<{ n: number }>`
    select count(*)::int as n
      from reservations r
      left join booking_outcomes o on o.reservation_id = r.id
     where not ${waiting}::boolean
        or (o.reservation_id is null and r.preferred_date <= ${opts.today ?? null}::date)
  `;
  return Number(rows[0]?.n ?? 0);
}

// ── One booking ─────────────────────────────────────────────────────────────

/** One booking with its contact details and what staff recorded, as a report to Google and Meta needs it. */
export interface BookingRecord {
  booking: ReportBooking;
  outcome: (ReportOutcome & { web_order_number: string | null; updated_at: Date }) | null;
}

/** Null when there is no such booking. */
export async function getBooking(q: Q, reservationId: number): Promise<BookingRecord | null> {
  const rows = await q<
    ReportBooking & {
      outcome: Outcome | null;
      sale_cents: number | null;
      sold_on: string | null;
      paid_via: PaidVia | null;
      web_order_number: string | null;
      reported_cents: number | null;
      outcome_at: Date | null;
      updated_at: Date | null;
    }
  >`
    select r.id::int as id, r.name, r.email, r.phone,
           to_char(r.preferred_date, 'YYYY-MM-DD') as visit_date, r.time_slot, r.created_at,
           o.outcome, o.sale_cents, to_char(o.sold_on, 'YYYY-MM-DD') as sold_on, o.paid_via,
           o.web_order_number, o.reported_cents, o.outcome_at, o.updated_at
      from reservations r
      left join booking_outcomes o on o.reservation_id = r.id
     where r.id = ${reservationId}::bigint
  `;
  const row = rows[0];
  if (!row) return null;
  const { outcome, sale_cents, sold_on, paid_via, web_order_number, reported_cents, outcome_at, updated_at, ...booking } = row;
  return {
    booking,
    outcome:
      outcome && outcome_at && updated_at
        ? { outcome, sale_cents, sold_on, paid_via, web_order_number, reported_cents, outcome_at, updated_at }
        : null,
  };
}

// ── What staff record ───────────────────────────────────────────────────────

export interface SetOutcomeInput {
  reservationId: number;
  outcome: Outcome;
  /** Set for "sold" only. */
  saleCents: number | null;
  /** YYYY-MM-DD, set for "sold" only. */
  soldOn: string | null;
  paidVia: PaidVia | null;
  /** The online order the sale was paid with, when paid on the website. */
  webOrderNumber: string | null;
}

/**
 * Record what happened after a booking. One statement, so two presses arriving
 * together cannot leave half of each: the row ends up as one of them. Pressing
 * the same button twice leaves the same row. Returns the row, or null when
 * there is no such booking.
 *
 * What it never touches:
 * - `reported_cents`, the amount that went to Google and Meta. Only
 *   `markReported` and `markReportedFromLog` write it, once.
 * - `outcome_at`, when the first outcome was recorded. The window for reporting
 *   is counted from it (lib/outcome-shapes.ts REPORT_WINDOW_DAYS).
 * - `updated_at`, once a sale has been reported. From then on it stands for the
 *   moment of the report, which is the date the screen shows next to "Reported".
 *   The table has no column of its own for that.
 * After a report the other columns can still be corrected: that changes our own
 * record and nothing at the platforms.
 */
export async function setOutcome(q: Q, input: SetOutcomeInput): Promise<BookingOutcomeRow | null> {
  const sold = input.outcome === 'sold';
  const rows = await q<BookingOutcomeRow>`
    insert into booking_outcomes (reservation_id, outcome, sale_cents, sold_on, paid_via, web_order_number)
    select r.id, ${input.outcome}::text, ${sold ? input.saleCents : null}::int, ${sold ? input.soldOn : null}::date,
           ${sold ? input.paidVia : null}::text, ${sold ? input.webOrderNumber : null}::text
      from reservations r
     where r.id = ${input.reservationId}::bigint
    on conflict (reservation_id) do update
       set outcome = excluded.outcome,
           sale_cents = excluded.sale_cents,
           sold_on = excluded.sold_on,
           paid_via = excluded.paid_via,
           web_order_number = excluded.web_order_number,
           updated_at = case when booking_outcomes.reported_cents is null then now() else booking_outcomes.updated_at end
    returning reservation_id::int as reservation_id, outcome, sale_cents,
              to_char(sold_on, 'YYYY-MM-DD') as sold_on, paid_via, web_order_number,
              reported_cents, outcome_at, updated_at
  `;
  return rows[0] ?? null;
}

/**
 * Write down that a booking's sale reached Google or Meta, and for how much.
 * Only the first call for a booking does anything: the amount that was reported
 * is a fact, and a later press must not rewrite it. Returns whether this call
 * was the one that wrote it.
 */
export async function markReported(q: Q, reservationId: number, cents: number): Promise<boolean> {
  const rows = await q`
    update booking_outcomes
       set reported_cents = ${cents}::int, updated_at = now()
     where reservation_id = ${reservationId}::bigint
       and reported_cents is null
    returning reservation_id
  `;
  return rows.length > 0;
}

// The two reports that carry a sale, as the log of sends names them: Google
// Analytics' close_convert_lead and Meta's store_purchase (lib/outcome-shapes.ts
// plans them, and marks them `sale: true`). The log's `ref` for both is the
// booking's id, as text.

/**
 * When Google or Meta first took this booking's sale, by the log of sends. Null
 * when neither has, or when the log no longer holds it.
 */
export async function saleAcceptedAt(q: Q, reservationId: number): Promise<Date | null> {
  const rows = await q<{ accepted_at: Date | null }>`
    select min(last_at) as accepted_at
      from tracking_sends
     where ref = ${String(reservationId)}
       and state = 'ok'
       and ((platform = 'ga4' and event = 'close_convert_lead') or (platform = 'meta' and event = 'store_purchase'))
  `;
  return rows[0]?.accepted_at ?? null;
}

/**
 * Catch up a booking whose sale reached Google or Meta without the amount being
 * written on it (the database dropped out in the moment between the two). The
 * log of sends says the sale was taken, so the amount on the booking becomes
 * the reported amount, dated when the platform took it. Returns that amount, or
 * null when there was nothing to catch up.
 *
 * Only a booking that has not been changed since that report was first tried
 * is caught up: then the amount on the row is the amount that went out. If it
 * was changed in between, nobody can say any more what the platform was told,
 * and a guess must not be written down as fact. The screen does not get there:
 * lib/outcome-steps.ts `saveSteps` runs this before every change it saves.
 */
export async function markReportedFromLog(q: Q, reservationId: number): Promise<number | null> {
  const rows = await q<{ reported_cents: number }>`
    update booking_outcomes o
       set reported_cents = o.sale_cents, updated_at = taken.accepted_at
      from (
            select last_at as accepted_at, first_at as first_tried_at
              from tracking_sends
             where ref = ${String(reservationId)}
               and state = 'ok'
               and ((platform = 'ga4' and event = 'close_convert_lead') or (platform = 'meta' and event = 'store_purchase'))
             order by last_at asc
             limit 1
           ) taken
     where o.reservation_id = ${reservationId}::bigint
       and o.reported_cents is null
       and o.sale_cents is not null
       and o.updated_at <= taken.first_tried_at
    returning o.reported_cents
  `;
  return rows.length ? Number(rows[0].reported_cents) : null;
}

// ── Reports a platform refused ──────────────────────────────────────────────

/**
 * The outcome reports a platform refused, for bookings whose first outcome is
 * no older than `windowDays` days: the lines of the log of sends that say
 * "failed" for "showed" (qualify_lead) or for a showroom sale
 * (close_convert_lead, store_purchase). For the nightly job that tries them
 * again (lib/marketing-jobs.ts). Which of them really are tried is decided by
 * lib/outcome-shapes.ts `sweepList`, from what each booking says now.
 *
 * The log names a booking by its id, as text. A line that has been tried least
 * comes first, then the one that has waited longest, so when there are more
 * than `limit` a report that is refused night after night does not stand in
 * front of one that has had no second try yet.
 *
 * That order only moves a line that is tried. A line no new run can send any
 * more (its booking is gone, or the visitor's record has lost the id) is never
 * tried, so it keeps its place at the front. The nightly job passes over such
 * lines without counting them against its twenty a night
 * (lib/outcome-shapes.ts `sweepTurn`), which is why it reads more lines here
 * than it will ever send.
 */
export async function failedReports(q: Q, opts: { windowDays: number; limit: number }): Promise<FailedReport[]> {
  return q<FailedReport>`
    select o.reservation_id::int as reservation_id, s.platform, s.event, s.attempts, s.last_at as failed_at,
           o.outcome, o.paid_via, o.outcome_at
      from tracking_sends s
      join booking_outcomes o on o.reservation_id::text = s.ref
     where s.state = 'failed'
       and ((s.platform = 'ga4' and s.event in ('qualify_lead', 'close_convert_lead'))
            or (s.platform = 'meta' and s.event = 'store_purchase'))
       and o.outcome_at > now() - make_interval(days => ${opts.windowDays}::int)
     order by s.attempts asc, s.last_at asc, o.reservation_id asc
     limit ${opts.limit}::int
  `;
}

// ── Sales for Google's upload files ─────────────────────────────────────────

/** One showroom sale, with what Google can match it to an ad click by. */
export interface SoldRow {
  reservation_id: number;
  sale_cents: number;
  /** YYYY-MM-DD. */
  sold_on: string;
  paid_via: PaidVia;
  /** The booked visit's time, "14:30". */
  time_slot: string | null;
  booked_at: Date;
  email: string;
  phone: string | null;
  opted_out: boolean;
  internal: boolean;
  /** The latest ad click id per platform, e.g. { gclid: "..." }. */
  click_ids: Record<string, string>;
  /** Every arrival, oldest first. Says when each click happened. */
  touches: Touch[];
}

/**
 * Showroom sales dated `from` to `to` (YYYY-MM-DD, both included), oldest first.
 *
 * Left out here, so their contact details are never even read: sales paid on
 * the website (already reported as website orders), visitors who opted out,
 * staff bookings, and bookings with no saved record of the visitor (we could
 * not know they agreed).
 */
export async function soldForExport(q: Q, range: { from: string; to: string }): Promise<SoldRow[]> {
  return q<SoldRow>`
    select o.reservation_id::int as reservation_id, o.sale_cents,
           to_char(o.sold_on, 'YYYY-MM-DD') as sold_on, o.paid_via,
           r.time_slot, r.created_at as booked_at, r.email, r.phone,
           c.opted_out, c.internal, c.click_ids, c.touches
      from booking_outcomes o
      join reservations r on r.id = o.reservation_id
      join tracking_context c on c.kind = 'booking' and c.ref = o.reservation_id::text
     where o.outcome = 'sold'
       and o.paid_via = 'showroom'
       and o.sale_cents is not null
       and o.sold_on between ${range.from}::date and ${range.to}::date
       and not c.opted_out
       and not c.internal
     order by o.sold_on asc, o.reservation_id asc
  `;
}
