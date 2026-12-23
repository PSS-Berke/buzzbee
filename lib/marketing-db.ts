import 'server-only';
import { sql } from './db';
import type { Touch } from './attribution';
import type { ChannelGroup } from './channels';
import { insertContext, selectContext } from './marketing-queries';
import { MARKETING_TABLES } from './marketing-tables.mjs';
import type { Platform } from './send-once';

// The marketing tables (lib/marketing-tables.mjs): where each booking, order and
// signup came from, what happened in the showroom, short links, ad spend and the
// log of what was sent to Google and Meta.
//
// This file is the one door to them. It creates the tables the first time the
// live site needs them, runs every marketing query (`mq`, and `mqSafe` for admin
// screens), and saves a conversion's `tracking_context` row without ever getting
// in a customer's way.
//
// The SQL itself lives in files named lib/*-queries.ts, written against a plain
// "run this query" function so tests can run it on a real database. This file
// hands them the live one.
//
// Only the live site creates tables or saves rows. Previews may share its
// database, and a preview must never change it. `mq` itself runs whatever it is
// given, so everything that changes a row goes through `mqWrite`, `recordContext`
// or the send log (lib/send-once.ts), which all stand down off the live site.

// ── Rows ────────────────────────────────────────────────────────────────────

export type ContextKind = 'booking' | 'checkout' | 'signup';

/** What is saved next to a booking, a checkout or a signup. No IP, no user agent, nothing the visitor typed. */
export interface TrackingContextInput {
  kind: ContextKind;
  /** The reservation id, the order number or the subscribes id. */
  ref: string;
  /** The id shared with Google and Meta for this conversion. */
  event_id: string | null;
  opted_out: boolean;
  internal: boolean;
  ga_client_id: string | null;
  ga_session_id: string | null;
  fbp: string | null;
  fbc: string | null;
  /** The latest ad click id per platform, e.g. { gclid: "...", fbclid: "..." }. */
  click_ids: Record<string, string>;
  channel_group: ChannelGroup | null;
  channel: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  utm_term: string | null;
  utm_id: string | null;
  campaign_id: string | null;
  adset_id: string | null;
  ad_id: string | null;
  referrer: string | null;
  landing: string | null;
  /** Every arrival, oldest first. */
  touches: Touch[];
  /** The page the conversion happened on, path only. */
  page: string | null;
  device: 'phone' | 'tablet' | 'desktop' | null;
  /** The visitor's country and state, e.g. "US-IL". */
  region: string | null;
  value_cents: number | null;
}

export interface TrackingContextRow extends TrackingContextInput {
  created_at: Date;
}

/**
 * The database driver returns a bigint as text and a date as a Date. A query
 * that fills this type must cast both in its SQL, as lib/db.ts does:
 * `reservation_id::int` and `to_char(sold_on, 'YYYY-MM-DD') as sold_on`.
 */
export interface BookingOutcomeRow {
  reservation_id: number;
  outcome: 'showed' | 'no_show' | 'cancelled' | 'sold';
  sale_cents: number | null;
  /** YYYY-MM-DD. */
  sold_on: string | null;
  paid_via: 'showroom' | 'website' | null;
  web_order_number: string | null;
  /** The amount that went to Google and Meta, once reported. */
  reported_cents: number | null;
  outcome_at: Date;
  updated_at: Date;
}

export interface ShortLinkRow {
  slug: string;
  /** A path on this site, e.g. "/sale-booking". */
  path: string;
  label: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  utm_term: string | null;
  created_at: Date;
  archived_at: Date | null;
}

/** One row of `short_link_clicks`: how often a short link was opened on one day. */
export interface ShortLinkClickRow {
  slug: string;
  /** YYYY-MM-DD. Cast in the SQL: `to_char(day, 'YYYY-MM-DD') as day` (the driver returns a date as a Date). */
  day: string;
  clicks: number;
}

export interface AdSpendRow {
  /** YYYY-MM-DD. Cast in the SQL: `to_char(day, 'YYYY-MM-DD') as day` (the driver returns a date as a Date). */
  day: string;
  platform: string;
  /** What ties spend to conversions: the campaign id, else the campaign name, lower case. */
  campaign_key: string;
  campaign: string | null;
  cost_cents: number;
  clicks: number | null;
  impressions: number | null;
}

/** One line of the log of sends to Google and Meta. */
export interface SendRow {
  platform: Platform;
  event: string;
  ref: string;
  state: 'pending' | 'ok' | 'failed' | 'unknown' | 'skipped';
  attempts: number;
  status: number | null;
  detail: string | null;
  ms: number | null;
  first_at: Date;
  last_at: Date;
}

// ── Queries ─────────────────────────────────────────────────────────────────

const TAG = '[marketing-db]';

function isLive(): boolean {
  return process.env.VERCEL_ENV === 'production';
}

/** The Postgres error code of a failed query, e.g. "42P01". */
function codeOf(err: unknown): string | undefined {
  if (!err || typeof err !== 'object' || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

/** "This table does not exist." */
function isMissingTable(err: unknown): boolean {
  return codeOf(err) === '42P01';
}

/** A missing table, or a column that a newer version of the tables adds. Both are cured by creating the tables. */
function needsTables(err: unknown): boolean {
  const code = codeOf(err);
  return code === '42P01' || code === '42703';
}

/**
 * A failure in a few words, for the log: the database's error code and what it
 * says went wrong. Postgres quotes the offending value after a colon; that part
 * is left out, as is the query.
 */
function describe(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const code = codeOf(err);
  return (code ? `${code} ${message.split(':')[0]}` : message).slice(0, 200);
}

/** How long a failed attempt to create the tables stands before another is allowed. */
const RETRY_CREATE_MS = 10 * 60 * 1000;

let tablesReady: Promise<void> | null = null;
let tablesCreated = false;
let lastFailedAt = 0;

async function createTables(): Promise<void> {
  // One transaction behind a lock: two visitors arriving together after a
  // release must not both create the tables. The lock has its own name, so it
  // never waits on the shop tables' lock (lib/db.ts).
  await sql().transaction([
    sql().query(`select pg_advisory_xact_lock(hashtext('busby marketing tables'))`),
    ...MARKETING_TABLES.map((statement) => sql().query(statement)),
  ]);
  tablesCreated = true;
}

/**
 * Create the marketing tables if this database has none yet. Live site only;
 * anywhere else it does nothing.
 *
 * It runs at most once per server: every later call gets the same answer back
 * without touching the database. If it fails (database down), the failure is
 * handed to every caller for the next ten minutes, then one more attempt is
 * allowed. Without that, each query during an outage would also try to create
 * all the tables, on the database the bookings use.
 */
export function ensureMarketingTables(): Promise<void> {
  if (!isLive()) return Promise.resolve();
  if (lastFailedAt && Date.now() - lastFailedAt > RETRY_CREATE_MS) tablesReady = null;
  if (!tablesReady) {
    lastFailedAt = 0;
    tablesReady = createTables().catch((err) => {
      lastFailedAt = Date.now();
      throw err;
    });
    // Handed back to each caller, who handles it. This stops Node from also
    // reporting it as a failure nobody dealt with.
    tablesReady.catch(() => {});
  }
  return tablesReady;
}

/**
 * Run one marketing query, written as a tagged template so every value is sent
 * separately from the SQL text:  mq`select * from short_links where slug = ${slug}`
 *
 * On the live site, a query that fails because a table or column is missing
 * makes the tables (once per server, see `ensureMarketingTables`) and is tried
 * once more. A query that still fails after that has a mistake in it, and the
 * error is passed on. Off the live site nothing is created and the error is
 * passed on at once.
 */
export async function mq<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> {
  // If this server had already made the tables before the query began, a
  // "missing" error is the query's own fault and a second try cannot help.
  const madeBefore = tablesCreated;
  try {
    return (await sql()(strings, ...values)) as T[];
  } catch (err) {
    if (!isLive() || madeBefore || !needsTables(err)) throw err;
    await ensureMarketingTables();
    return (await sql()(strings, ...values)) as T[];
  }
}

/**
 * The same as `mq`, for a screen that must still open when a query fails: the
 * answer is null instead of an error, and the failure is logged. An admin page
 * shows "could not load" for that one section and carries on with the rest.
 *
 * Off the live site a missing table reads as no rows, as it would in a database
 * nobody has written to yet.
 */
export async function mqSafe<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[] | null> {
  try {
    return await mq<T>(strings, ...values);
  } catch (err) {
    if (!isLive() && isMissingTable(err)) return [];
    console.error(`${TAG} query failed`, describe(err));
    return null;
  }
}

/**
 * The same as `mq`, for a query that CHANGES something (insert, update, delete).
 * Off the live site it runs nothing and answers null, so a preview or a laptop
 * that shares the live database can never write to it. Null therefore means
 * "not saved, this is not the live site"; an admin screen says so in a word.
 * Errors are passed on, as with `mq`.
 */
export async function mqWrite<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[] | null> {
  if (!isLive()) return null;
  return mq<T>(strings, ...values);
}

const GIVE_UP_MS = 4000;

/**
 * Save where a conversion came from. Returns whether a row was written: false
 * off the live site, when this conversion was already saved, and when the
 * database was slow or down. Never throws, and gives up after four seconds, so
 * it can never hold up a booking or an order.
 */
export async function recordContext(row: TrackingContextInput): Promise<boolean> {
  if (!isLive()) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      insertContext(mq, row),
      new Promise<boolean>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`gave up after ${GIVE_UP_MS} ms`)), GIVE_UP_MS);
      }),
    ]);
  } catch (err) {
    console.error(`${TAG} ${row.kind} ${row.ref} not saved`, describe(err));
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The saved context of one conversion, or null when none was saved.
 *
 * A database that cannot be read throws here instead of answering null. The
 * caller decides from this row whether a visitor opted out, and "could not
 * look" must never pass for "nothing there". Off the live site a missing table
 * is simply nothing saved.
 */
export async function getContext(kind: ContextKind, ref: string): Promise<TrackingContextRow | null> {
  try {
    return await selectContext(mq, kind, ref);
  } catch (err) {
    if (!isLive() && isMissingTable(err)) return null;
    throw err;
  }
}
