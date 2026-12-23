import 'server-only';
import { sql } from './db';
import type { Touch } from './attribution';
import type { ChannelGroup } from './channels';
import type { Platform } from './send-once';

// The marketing tables (lib/marketing-tables.mjs): where each booking, order and
// signup came from, what happened in the showroom, short links, ad spend and the
// log of what was sent to Google and Meta.
//
// What this module will do (Step B2 fills it in): create those tables the first
// time the live site needs them, run every marketing query through `mq` (which
// creates a missing table and tries once more), and save a conversion's
// `tracking_context` row without ever getting in a customer's way.
//
// Step A (foundation): the row types and signatures are final. The bodies are
// placeholders that are safe to call: nothing is created, `mq` just runs the
// query, nothing is saved and nothing is found.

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
  /** The visitor's state, e.g. "IL". */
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

/** Create the marketing tables if this database has none yet. Placeholder until Step B2: does nothing. */
export async function ensureMarketingTables(): Promise<void> {}

/**
 * Run one marketing query, written as a tagged template so every value is sent
 * separately from the SQL text:  mq`select * from short_links where slug = ${slug}`
 * Placeholder until Step B2: runs the query, with no table creation and no retry.
 */
export async function mq<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> {
  return (await sql()(strings, ...values)) as T[];
}

/**
 * The same as `mq`, for a screen that must still open when a query fails: the
 * answer is null instead of an error. Placeholder until Step B2.
 */
export async function mqSafe<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[] | null> {
  try {
    return await mq<T>(strings, ...values);
  } catch {
    return null;
  }
}

/** Save where a conversion came from. Live site only, never throws. Placeholder until Step B2: saves nothing. */
export async function recordContext(row: TrackingContextInput): Promise<boolean> {
  void row;
  return false;
}

/** The saved context of one conversion, or null. Placeholder until Step B2: finds nothing. */
export async function getContext(kind: ContextKind, ref: string): Promise<TrackingContextRow | null> {
  void kind;
  void ref;
  return null;
}
