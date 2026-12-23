// The SQL behind the marketing overview (/admin/marketing): every booking,
// online order and signup of a date range, each with where it came from, and
// what the ads cost over the same days.
//
// The queries hand back plain rows, one per booking, order or signup. They do
// no adding up. The adding up, and the choice of which visit gets the credit,
// is done in lib/marketing-report-math.ts, so there is one definition of every
// number on the screen and it can be tested without a database.
//
// A day here is a showroom day: every date range is compared against the time
// in Chicago, never against the database's own clock (which runs on UTC, where
// an evening booking already belongs to tomorrow).
//
// Every function takes the database as its first argument (`q`, see
// lib/sql-types.ts). lib/marketing-reports.ts hands them the live one;
// tests/tracking-reports.spec.ts runs them on a real Postgres inside the test.

import { sanitizeTouch, type Touch } from './attribution';
// Types only, so nothing from the server-only module is loaded here.
import type { AdSpendRow } from './marketing-db';
import type { Q } from './sql-types';
import { REPORT_TZ } from './tracking-config';

/**
 * The most rows one read may hold. A year of bookings is a few thousand, so
 * this is never reached in normal use. It is here so that no address typed into
 * the browser can make the page read without end.
 */
export const MAX_REPORT_ROWS = 20_000;

/**
 * A read that met more rows than it may hold. The read fails as a whole, and
 * the page says "Could not load" for that part. Handing back the newest rows
 * alone would look like a full answer and make every total read low.
 */
export class TooManyRows extends Error {
  constructor(what: string, limit: number) {
    super(`more than ${limit} ${what} in one range`);
    this.name = 'TooManyRows';
  }
}

/** How many rows a query asks for: one more than it may hold, so that "exactly the limit" and "more than the limit" can be told apart. */
function askFor(opts: { limit?: number }): { limit: number; ask: number } {
  const limit = Math.max(1, Math.floor(opts.limit ?? MAX_REPORT_ROWS));
  return { limit, ask: limit + 1 };
}

function withinLimit<T>(rows: T[], limit: number, what: string): T[] {
  if (rows.length > limit) throw new TooManyRows(what, limit);
  return rows;
}

/** Where one booking, order or signup came from, as saved next to it (`tracking_context`). */
export interface OriginColumns {
  /** A tracking record was saved with it. False for a booking made before tracking, or one whose record was lost. */
  tracked: boolean;
  /** Made in a staff browser. */
  internal: boolean;
  channel_group: string | null;
  channel: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  utm_term: string | null;
  utm_id: string | null;
  campaign_id: string | null;
  ad_id: string | null;
  /** The site the credited arrival came from, as its address without the query. */
  referrer: string | null;
  landing: string | null;
  /** The page it happened on, path only. */
  page: string | null;
  device: string | null;
  /** Country and state, e.g. "US-IL". */
  region: string | null;
  /** Every arrival of that visitor, oldest first. Empty when none was saved, or when the read left them out. */
  touches: Touch[];
}

interface Timed {
  /** The showroom day it happened on (Chicago), YYYY-MM-DD. */
  day: string;
  /** The exact moment, as an ISO time in UTC. */
  at: string;
}

export interface BookingReportRow extends OriginColumns, Timed {
  id: number;
  /** What staff recorded afterwards, if anything. */
  outcome: 'showed' | 'no_show' | 'cancelled' | 'sold' | null;
  sale_cents: number | null;
  paid_via: 'showroom' | 'website' | null;
}

export interface OrderReportRow extends OriginColumns, Timed {
  order_number: string;
  subtotal_cents: number;
  discount_cents: number;
  /** What the customer paid: the goods after the discount, plus shipping and tax. */
  total_cents: number;
  /** Refunds that went through or are on their way. */
  refunded_cents: number;
}

export interface SignupReportRow extends OriginColumns, Timed {
  id: number;
}

export interface ConversionRows {
  bookings: BookingReportRow[];
  orders: OrderReportRow[];
  signups: SignupReportRow[];
}

export interface ReadOptions {
  /**
   * Leave out each visitor's list of arrivals. The totals of a period need
   * none of it, and it is most of what a row weighs.
   */
  paths?: boolean;
  /** The most rows the read may hold (`MAX_REPORT_ROWS` unless a test asks for fewer). One more than this and it throws `TooManyRows`. */
  limit?: number;
}

/** The arrivals as saved come from visitors' browsers, so they are cleaned again on the way out. */
function cleanTouches(value: unknown): Touch[] {
  if (!Array.isArray(value)) return [];
  return value.map(sanitizeTouch).filter((t): t is Touch => Boolean(t));
}

function withCleanTouches<T extends { touches: unknown }>(rows: T[]): Array<Omit<T, 'touches'> & { touches: Touch[] }> {
  return rows.map((row) => ({ ...row, touches: cleanTouches(row.touches) }));
}

/**
 * Bookings made from `from` to `to` (showroom days, both included), by the time
 * the booking was made, not the day of the visit. Each carries its tracking
 * record when it has one and its showroom outcome when staff entered one.
 */
export async function bookingRows(q: Q, from: string, to: string, opts: ReadOptions = {}): Promise<BookingReportRow[]> {
  const paths = opts.paths !== false;
  const { limit, ask } = askFor(opts);
  const rows = await q<BookingReportRow>`
    select r.id::int as id,
           to_char((r.created_at at time zone ${REPORT_TZ}::text)::date, 'YYYY-MM-DD') as day,
           to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at,
           (c.ref is not null) as tracked,
           coalesce(c.internal, false) as internal,
           c.channel_group, c.channel,
           c.utm_source, c.utm_medium, c.utm_campaign, c.utm_content, c.utm_term, c.utm_id,
           c.campaign_id, c.ad_id, c.referrer, c.landing, c.page, c.device, c.region,
           case when ${paths}::boolean then coalesce(c.touches, '[]'::jsonb) else '[]'::jsonb end as touches,
           b.outcome, b.sale_cents, b.paid_via
      from reservations r
      left join tracking_context c on c.kind = 'booking' and c.ref = r.id::text
      left join booking_outcomes b on b.reservation_id = r.id
     where (r.created_at at time zone ${REPORT_TZ}::text)::date between ${from}::date and ${to}::date
     order by r.created_at desc
     limit ${ask}::int
  `;
  return withCleanTouches(withinLimit(rows, limit, 'bookings'));
}

/**
 * Online orders paid from `from` to `to` (showroom days, both included), with
 * what was paid and what was refunded on each. An order whose tracking record
 * is missing falls back to what was saved on the order itself.
 */
export async function orderRows(q: Q, from: string, to: string, opts: ReadOptions = {}): Promise<OrderReportRow[]> {
  const paths = opts.paths !== false;
  const { limit, ask } = askFor(opts);
  const rows = await q<OrderReportRow>`
    select o.order_number,
           to_char((o.paid_at at time zone ${REPORT_TZ}::text)::date, 'YYYY-MM-DD') as day,
           to_char(o.paid_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at,
           o.subtotal_cents::int as subtotal_cents,
           o.discount_cents::int as discount_cents,
           o.total_cents::int as total_cents,
           coalesce((select sum(f.amount_cents)
                       from web_order_refunds f
                      where f.stripe_session_id = o.stripe_session_id
                        and f.status not in ('failed', 'canceled')), 0)::int as refunded_cents,
           (c.ref is not null) as tracked,
           coalesce(c.internal, false) as internal,
           c.channel_group,
           case when c.ref is null then o.channel      else c.channel      end as channel,
           case when c.ref is null then o.utm_source   else c.utm_source   end as utm_source,
           case when c.ref is null then o.utm_medium   else c.utm_medium   end as utm_medium,
           case when c.ref is null then o.utm_campaign else c.utm_campaign end as utm_campaign,
           case when c.ref is null then o.utm_content  else c.utm_content  end as utm_content,
           c.utm_term, c.utm_id, c.campaign_id, c.ad_id, c.referrer, c.landing, c.page, c.device, c.region,
           case when ${paths}::boolean then coalesce(c.touches, '[]'::jsonb) else '[]'::jsonb end as touches
      from web_orders o
      left join tracking_context c on c.kind = 'checkout' and c.ref = o.order_number
     where (o.paid_at at time zone ${REPORT_TZ}::text)::date between ${from}::date and ${to}::date
     order by o.paid_at desc
     limit ${ask}::int
  `;
  return withCleanTouches(withinLimit(rows, limit, 'online orders'));
}

/**
 * Email signups from `from` to `to` (showroom days, both included). One row per
 * address per form, as the table holds them. A signup whose tracking record is
 * missing falls back to the three ad tags saved on the signup itself.
 */
export async function signupRows(q: Q, from: string, to: string, opts: ReadOptions = {}): Promise<SignupReportRow[]> {
  const paths = opts.paths !== false;
  const { limit, ask } = askFor(opts);
  const rows = await q<SignupReportRow>`
    select s.id::int as id,
           to_char((s.created_at at time zone ${REPORT_TZ}::text)::date, 'YYYY-MM-DD') as day,
           to_char(s.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at,
           (c.ref is not null) as tracked,
           coalesce(c.internal, false) as internal,
           c.channel_group, c.channel,
           case when c.ref is null then s.utm_source   else c.utm_source   end as utm_source,
           case when c.ref is null then s.utm_medium   else c.utm_medium   end as utm_medium,
           case when c.ref is null then s.utm_campaign else c.utm_campaign end as utm_campaign,
           c.utm_content, c.utm_term, c.utm_id,
           c.campaign_id, c.ad_id, c.referrer, c.landing, c.page, c.device, c.region,
           case when ${paths}::boolean then coalesce(c.touches, '[]'::jsonb) else '[]'::jsonb end as touches
      from subscribes s
      left join tracking_context c on c.kind = 'signup' and c.ref = s.id::text
     where (s.created_at at time zone ${REPORT_TZ}::text)::date between ${from}::date and ${to}::date
     order by s.created_at desc
     limit ${ask}::int
  `;
  return withCleanTouches(withinLimit(rows, limit, 'signups'));
}

/** Bookings, online orders and signups of one date range, read side by side. */
export async function conversionRows(q: Q, from: string, to: string, opts: ReadOptions = {}): Promise<ConversionRows> {
  const [bookings, orders, signups] = await Promise.all([
    bookingRows(q, from, to, opts),
    orderRows(q, from, to, opts),
    signupRows(q, from, to, opts),
  ]);
  return { bookings, orders, signups };
}

/**
 * What the ads cost from `from` to `to`, one row per campaign per day, as the
 * ad platforms' own exports gave it. Their days are taken as showroom days.
 */
export async function spendRows(q: Q, from: string, to: string, opts: Pick<ReadOptions, 'limit'> = {}): Promise<AdSpendRow[]> {
  const { limit, ask } = askFor(opts);
  const rows = await q<AdSpendRow>`
    select to_char(day, 'YYYY-MM-DD') as day, platform, campaign_key, campaign,
           cost_cents::int as cost_cents, clicks::int as clicks, impressions::int as impressions
      from ad_spend
     where day between ${from}::date and ${to}::date
     order by day desc, platform, campaign_key
     limit ${ask}::int
  `;
  return withinLimit(rows, limit, 'lines of ad spend');
}
