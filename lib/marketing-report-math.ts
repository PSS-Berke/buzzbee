// Every number on the marketing overview (/admin/marketing) is worked out here,
// from the plain rows lib/marketing-report-queries.ts reads. One place, so the
// tiles, the table and the charts cannot disagree, and nothing here needs a
// database or a server, so tests/tracking-reports.spec.ts checks each rule with
// plain values.
//
// What each number means:
// - Bookings: bookings made in the period (by when the form was sent, not the
//   day of the visit).
// - Of these: showed up. Of those bookings, the ones staff marked "showed" or
//   "bought". A visit that happened in the period on a booking made before it
//   is not here, which is why the name says "of these".
// - Of these: bought. The ones staff marked "bought".
// - Their showroom sales: what those buyers paid in the showroom. A booking
//   that ended in a website order is left out here, because that order is
//   already in Online sales.
// - Online orders: website orders paid in the period.
// - Online sales: the goods on those orders after discounts and refunds. No
//   tax, no shipping, so the tax handed back with a refund is not taken off the
//   goods either.
// - Signups: email signups in the period.
// - Ad spend: what the ad platforms' exports say was spent on those days.
// - Cost per booking (a row of the table): that row's ad spend divided by the
//   bookings credited to it.
// - Ad spend per booking (the tile, and the "All" row): all ad spend divided
//   by every booking, also the ones no ad brought. It has a name of its own
//   because it is not what an ad's booking costs.
//
// Ad spend is imported by hand, so its newest days are usually missing. The
// overview then says how far it reaches ("through Dec 20"). Every amount of
// spend under that date is the spend up to that day, and every cost per booking
// is that spend over the bookings made up to that day (`spendReach`). The same
// goes for its oldest days when the first import begins partway through the
// period ("from Oct 24").
//
// A day is a showroom day (Chicago), and a period ends yesterday: today is
// still filling up. Money stays in whole cents until the moment it is shown.

import {
  BILLS_APART_DAYS,
  adPlatformLabel,
  isAdPlatform,
  isOtherPlatform,
  otherPlatform,
  otherPlatformSays,
  platformOfSourceWord,
  spendNames,
  usualGroup,
} from './ad-platforms';
import type { Touch } from './attribution';
import { creditPath, type AttributionModel } from './attribution-models';
import {
  CHANNEL_GROUPS,
  cameWithClickId,
  channelGroup,
  channelLabel,
  isDirect,
  isMetaAd,
  standsBack,
  type ChannelGroup,
  type ClickIdKey,
} from './channels';
// Types only, so nothing from the server-only module is loaded here.
import type { AdSpendRow } from './marketing-db';
import type { BookingReportRow, OrderReportRow, OriginColumns, SignupReportRow } from './marketing-report-queries';
import type { SpendCoverageRow, UnmatchedSpendRow } from './spend-queries';
import { CLICK_ID_KEYS, REPORT_TZ, UTM_VOCAB } from './tracking-config';

// ── What the page's address may ask for ─────────────────────────────────────

export const RANGES = [
  { key: '7', label: '7 days', days: 7 },
  { key: '30', label: '30 days', days: 30 },
  { key: '90', label: '90 days', days: 90 },
  { key: '365', label: '12 months', days: 365 },
] as const;
export type RangeKey = (typeof RANGES)[number]['key'];

/** Which visit gets the credit for a booking or an order (lib/attribution-models.ts). */
export const CREDITS = [
  { key: 'last', label: 'Last ad or link' },
  { key: 'first', label: 'First visit' },
  { key: 'linear', label: 'Shared' },
] as const satisfies ReadonlyArray<{ key: AttributionModel; label: string }>;

/** What the table can be broken down by. */
export const DIMENSIONS = [
  { key: 'channel', label: 'Channel' },
  { key: 'campaign', label: 'Campaign' },
  { key: 'ad', label: 'Ad' },
  { key: 'keyword', label: 'Keyword' },
  { key: 'landing', label: 'Landing page' },
  { key: 'page', label: 'Booking page' },
  { key: 'device', label: 'Device' },
  { key: 'state', label: 'State' },
] as const;
export type DimensionKey = (typeof DIMENSIONS)[number]['key'];

/**
 * The numbers on the tiles and in the table, in the order they are shown.
 *
 * The three after Bookings count the bookings MADE in the period, not the
 * visits and sales that happened in it, and their names say so ("Of these",
 * "Their"). Without that, a week in which the showroom sold well on bookings
 * made earlier read as a week of no sales.
 */
export const COLUMNS = [
  { key: 'bookings', label: 'Bookings', money: false },
  { key: 'showed', label: 'Of these: showed up', money: false },
  { key: 'bought', label: 'Of these: bought', money: false },
  { key: 'showroom', label: 'Their showroom sales', money: true },
  { key: 'orders', label: 'Online orders', money: false },
  { key: 'online', label: 'Online sales', money: true },
  { key: 'signups', label: 'Signups', money: false },
  { key: 'spend', label: 'Ad spend', money: true },
  { key: 'cost', label: 'Cost per booking', money: true },
] as const;
export type ColumnKey = (typeof COLUMNS)[number]['key'];
export type SortKey = ColumnKey | 'name';

/**
 * A tile's name where it differs from its column's. A row's "Cost per booking"
 * is that row's spend over that row's bookings. The tile and the "All" row
 * divide all ad spend by every booking, staff entries and bookings no ad
 * brought included, so they are named for what they are.
 */
const TILE_LABELS: Partial<Record<ColumnKey, string>> = { cost: 'Ad spend per booking' };
/** What the "All" row's last cell holds, for its title. */
export const ALL_ROW_COST = 'Ad spend ÷ all bookings';

/** The two columns built on ad spend. */
const SPEND_COLUMNS: readonly ColumnKey[] = ['spend', 'cost'];

export interface ReportParams {
  range: RangeKey;
  credit: AttributionModel;
  by: DimensionKey;
  sort: SortKey;
  dir: 'asc' | 'desc';
  /** The address asks for the sample. Whether it is shown is decided by lib/marketing-reports.ts. */
  demo: boolean;
}

export const DEFAULT_PARAMS: ReportParams = {
  range: '30',
  credit: 'last',
  by: 'channel',
  sort: 'bookings',
  dir: 'desc',
  demo: false,
};

type RawParams = Record<string, string | string[] | undefined>;

function oneOf<T extends string>(value: string | string[] | undefined, allowed: readonly T[], fallback: T): T {
  const v = Array.isArray(value) ? value[0] : value;
  return allowed.find((a) => a === v) ?? fallback;
}

/**
 * The one reading of the page's address. Whatever is typed there, the answer
 * is made only of the fixed words above: an unknown word becomes the default.
 * Nothing from the address travels any further than this.
 */
export function parseReportParams(raw: RawParams | undefined): ReportParams {
  const r = raw ?? {};
  const by = oneOf(r.by, DIMENSIONS.map((x) => x.key), DEFAULT_PARAMS.by);
  // A column this breakdown does not show cannot be what the table is sorted by.
  const sort = oneOf<SortKey>(r.sort, ['name', ...columnsFor(by).map((c) => c.key)], DEFAULT_PARAMS.sort);
  return {
    range: oneOf(r.range, RANGES.map((x) => x.key), DEFAULT_PARAMS.range),
    credit: oneOf(r.credit, CREDITS.map((x) => x.key), DEFAULT_PARAMS.credit),
    by,
    sort,
    // A name reads best A to Z, a number biggest first.
    dir: oneOf(r.dir, ['asc', 'desc'] as const, sort === 'name' ? 'asc' : 'desc'),
    // Only whether the address asked: "1", given once, as lib/sample-mode.ts reads
    // it. Whether the sample may be shown at all is decided there, by the page.
    demo: (Array.isArray(r.demo) ? (r.demo.length === 1 ? r.demo[0] : undefined) : r.demo) === '1',
  };
}

/** The address of the overview with these settings. Only fixed words go into it, and a default is left out. */
export function reportHref(params: ReportParams, change: Partial<ReportParams> = {}): string {
  const p = { ...params, ...change };
  // Moving to a breakdown without the column the table is sorted by: back to the usual order.
  if (p.sort !== 'name' && !columnsFor(p.by).some((c) => c.key === p.sort)) {
    p.sort = DEFAULT_PARAMS.sort;
    p.dir = DEFAULT_PARAMS.dir;
  }
  const query = new URLSearchParams();
  if (p.range !== DEFAULT_PARAMS.range) query.set('range', p.range);
  if (p.credit !== DEFAULT_PARAMS.credit) query.set('credit', p.credit);
  if (p.by !== DEFAULT_PARAMS.by) query.set('by', p.by);
  const usualDir = p.sort === 'name' ? 'asc' : 'desc';
  if (p.sort !== DEFAULT_PARAMS.sort) query.set('sort', p.sort);
  if (p.dir !== usualDir) query.set('dir', p.dir);
  if (p.demo) query.set('demo', '1');
  const text = query.toString();
  return text ? `/admin/marketing?${text}` : '/admin/marketing';
}

// ── Showroom days ───────────────────────────────────────────────────────────

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

let chicagoClock: Intl.DateTimeFormat | undefined;

/** The date, weekday and hour in Chicago at one moment. Made once: building the formatter is the slow part. */
function clock(): Intl.DateTimeFormat {
  chicagoClock ??= new Intl.DateTimeFormat('en-US', {
    timeZone: REPORT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  return chicagoClock;
}

export interface ShowroomTime {
  /** YYYY-MM-DD. */
  day: string;
  /** 0 is Monday, 6 is Sunday. */
  weekday: number;
  /** 0 to 23. */
  hour: number;
}

/**
 * Where a moment falls on the showroom's own calendar and clock. A booking sent
 * at 11:30 at night in Chicago belongs to that day, although the server's clock
 * (UTC) already shows the next one. Undefined for a time that cannot be read.
 */
export function showroomTime(at: Date | string): ShowroomTime | undefined {
  const date = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(date.getTime())) return undefined;
  const parts: Record<string, string> = {};
  for (const p of clock().formatToParts(date)) parts[p.type] = p.value;
  const weekday = WEEKDAYS.findIndex((w) => w === parts.weekday);
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: weekday < 0 ? 0 : weekday,
    hour: Number(parts.hour) % 24,
  };
}

/** The showroom day a moment falls on, YYYY-MM-DD. */
export function showroomDay(at: Date | string): string | undefined {
  return showroomTime(at)?.day;
}

function dayNumber(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

/** The day `n` days after `day` (before it when `n` is negative). Calendar days, so a clock change cannot shift it. */
export function addDays(day: string, n: number): string {
  return new Date((dayNumber(day) + n) * 86_400_000).toISOString().slice(0, 10);
}

/**
 * The same day of the month `n` months later (earlier when `n` is negative).
 * In a shorter month it is that month's last day: a month before Mar 31 is
 * Feb 28.
 */
export function addMonths(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const length = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, length));
  return first.toISOString().slice(0, 10);
}

/** How many calendar days `to` is after `from`. */
export function daysBetween(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from);
}

/** Every day from `from` to `to`, both included. */
export function daysIn(from: string, to: string): string[] {
  const out: string[] = [];
  for (let n = 0, last = daysBetween(from, to); n <= last; n++) out.push(addDays(from, n));
  return out;
}

export interface Periods {
  /** First and last day of the period shown. The last day is yesterday. */
  from: string;
  to: string;
  /** The same number of days just before it, for "compared with". */
  prevFrom: string;
  prevTo: string;
  days: number;
}

/**
 * The last `days` whole showroom days: yesterday and the days before it.
 *
 * Today is left out because it is still filling up. A period that ended today
 * held one day that was mostly still to come, and was compared with a period
 * of whole days, so every count read "down" until late in the evening, most of
 * all on the 7-day view. Google Analytics ends its ranges at yesterday for the
 * same reason.
 */
export function lastWholeDays(days: number, now: Date): { from: string; to: string } {
  const today = showroomDay(now) ?? now.toISOString().slice(0, 10);
  const to = addDays(today, -1);
  return { from: addDays(to, -(days - 1)), to };
}

/** The period for a range ("30 days" is yesterday and the 29 days before it) and the equally long period before that. */
export function reportPeriods(range: RangeKey, now: Date): Periods {
  const days = RANGES.find((r) => r.key === range)?.days ?? 30;
  const { from, to } = lastWholeDays(days, now);
  const prevTo = addDays(from, -1);
  return { from, to, prevFrom: addDays(prevTo, -(days - 1)), prevTo, days };
}

// ── One booking, order or signup, ready to count ────────────────────────────

/** Bookings whose tracking record is missing, and anything made in a staff browser, get a row of their own. */
export const UNKNOWN = 'Unknown';
export const STAFF = 'Entered by staff';
export type GroupName = ChannelGroup | typeof UNKNOWN | typeof STAFF;

/**
 * How a channel is named on screen. The site sorts visits into the buckets of
 * lib/channels.ts, which carry Google Analytics' names so the numbers can be
 * laid next to Google's. Most of those read plainly ("Paid Search", "Email").
 * These six do not tell a shop owner what is in them, so they are spelled out.
 */
const GROUP_LABELS: Partial<Record<GroupName, string>> = {
  Display: 'Banner ads',
  'Paid Other': 'Other ads',
  Referral: 'Link on another site',
  Direct: 'Typed the address or a bookmark',
  Offline: 'QR codes, mailers, TV',
  Own: 'Our own emails and print',
};

/** The name a channel is shown under. */
export function groupLabel(group: GroupName): string {
  return GROUP_LABELS[group] ?? group;
}

/** Only the fields a report reads from an arrival. */
type Origin = Pick<
  Touch,
  | 'utm_source'
  | 'utm_medium'
  | 'utm_campaign'
  | 'utm_content'
  | 'utm_term'
  | 'utm_id'
  | 'campaign_id'
  | 'ad_id'
  | 'referrer'
  | 'landing'
>;

/**
 * What is saved about the arrival the site credited: its ad tags, the site it
 * came from and the page it landed on (the columns of `tracking_context`).
 */
const SAVED_FIELDS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'utm_id',
  'campaign_id',
  'ad_id',
  'referrer',
  'landing',
] as const satisfies ReadonlyArray<keyof Origin>;
/** Each of those columns holds at most this much of the arrival's own value (lib/request-shapes.ts). */
const SAVED_CHARS = 200;

export interface Conversion {
  kind: 'booking' | 'order' | 'signup';
  /** Showroom day, YYYY-MM-DD. */
  day: string;
  /** The exact moment, ISO. */
  at: string;
  /** known: we can say where it came from. staff: made in a staff browser. unknown: nothing was saved. */
  origin: 'known' | 'staff' | 'unknown';
  /** Every arrival, oldest first. May be empty. */
  path: Touch[];
  /** What was saved as the credited arrival. Used when there is no path. */
  stored: Origin;
  storedGroup: GroupName;
  /** The plain name saved with it, e.g. "Google ad". */
  storedChannel: string | null;
  page: string | null;
  device: string | null;
  region: string | null;
  /** A booking that staff marked "showed" or "bought". */
  showed: boolean;
  /** A booking that staff marked "bought". */
  bought: boolean;
  /** Cents paid in the showroom for it. */
  showroomCents: number;
  /** Cents of goods on an online order, after discounts and refunds. */
  onlineCents: number;
}

function text(value: string | null | undefined): string | undefined {
  const v = typeof value === 'string' ? value.trim() : '';
  return v || undefined;
}

function storedOrigin(row: OriginColumns): Origin {
  const out: Origin = {};
  for (const f of SAVED_FIELDS) {
    const v = text(row[f]);
    if (v) out[f] = v;
  }
  return out;
}

const GROUP_NAMES = new Set<string>(CHANNEL_GROUPS);

/** Stands in for an ad click id, or an ad's id, that a saved name says was there. Only ever shown to the rules of lib/channels.ts. */
const WAS_THERE = 'was-there';

/**
 * Google's banner click id and the id of its free listings. Each names an
 * arrival that has nothing else on it ("Google display ad", "Google free
 * listing"). Beside tags the name does not mention them, so a name saved with
 * tags never says one was there.
 */
const NAMED_ONLY_ALONE = new Set<string>(['dclid', 'srsltid']);

/** Sites that give a visit with no tags a name of its own. Each is tried as the site a saved name was read off. */
const NAMED_SITES = ['www.google.com', 'www.bing.com', 'duckduckgo.com', 'www.instagram.com', 'www.facebook.com', 'www.yelp.com'];

/**
 * Arrivals that could be behind a saved name, most likely first. `tags` is
 * what was saved next to the name; every one of these carries it.
 *
 * - The tags as they are.
 * - The tags with each kind of ad click id. "Google ad" on a link that is not
 *   tagged as one means Google's click id was there.
 * - Meta's click id with more beside it: an ad's id, or the site the click
 *   came from. Meta adds its click id to every link clicked in Facebook or
 *   Instagram, a post's as much as an ad's, so by itself it does not make an
 *   arrival an ad, and the name says which of the two sites it was.
 * And for a name saved with no tags:
 * - the site the name is read off ("Link on example.com", "Yelp"),
 * - each medium and each pair of source and medium the link builder offers.
 */
function* arrivalsBehind(name: string, tags: Origin, tagged: boolean): Generator<Touch> {
  yield tags;
  for (const kind of CLICK_ID_KEYS) {
    if (!(tagged && NAMED_ONLY_ALONE.has(kind))) yield { ...tags, [kind]: WAS_THERE };
  }
  yield { ...tags, fbclid: WAS_THERE, campaign_id: WAS_THERE };
  const sites = name.startsWith('link on ') ? [name.slice('link on '.length)] : NAMED_SITES;
  for (const site of sites) {
    const referrer = `https://${site}/`;
    if (!tagged) yield { ...tags, referrer };
    yield { ...tags, referrer, fbclid: WAS_THERE };
    yield { ...tags, referrer, fbclid: WAS_THERE, campaign_id: WAS_THERE };
  }
  if (tagged) return;
  for (const medium of UTM_VOCAB.mediums) yield { ...tags, utm_medium: medium.value };
  for (const source of UTM_VOCAB.sources) {
    for (const medium of UTM_VOCAB.mediums) yield { ...tags, utm_source: source.value, utm_medium: medium.value };
  }
}

/**
 * The broad channel of an order or a signup whose tracking record is missing,
 * from the two things it kept itself: the plain name given to the arrival
 * (`channelLabel` in lib/channels.ts) and its source and medium.
 *
 * The tags decide, by `channelGroup`, the rule that sorted the visit itself.
 * The name adds the one thing the tags cannot hold: that an ad click id was
 * there. So the question is turned around: which arrival, with these tags,
 * would have been given this name? The first one found (`arrivalsBehind`) is
 * sorted by `channelGroup`.
 *
 * This file used to keep its own list of names and buckets instead. The list
 * went stale: "Google display ad" was counted as a social ad, "Google free
 * listing" and "Yelp" as links on another site, and our own email as "Email".
 * Asking lib/channels.ts cannot go stale, whatever a name is changed to there.
 *
 * What is left for a list are names nothing is given any more, and names saved
 * without the tags they were read off. With tags saved and no arrival found,
 * the tags alone decide.
 *
 * Some names cannot tell, because two kinds of arrival share them: a click on
 * a free Google listing that came from Google's own pages is named "Google
 * search (not an ad)" like any search. Then the plainer arrival is taken
 * (tests/tracking-reports.spec.ts lists these names and checks every other).
 */
export function groupFromChannelName(name: string | null | undefined, tags: Origin = {}): GroupName {
  const n = text(name)?.toLowerCase();
  const tagged = Boolean(tags.utm_source || tags.utm_medium);
  if (!n) return tagged ? channelGroup(tags) : UNKNOWN;
  for (const arrival of arrivalsBehind(n, tags, tagged)) {
    if (channelLabel(arrival).toLowerCase() === n) return channelGroup(arrival);
  }
  if (tagged) return channelGroup(tags);

  // A link clicked in Facebook or Instagram that carried no tags and no ad's id: it cannot be told from a post.
  if (n.endsWith('(untagged link)')) return 'Organic Social';
  if (n.endsWith(' ad')) return n.startsWith('google') || n.startsWith('microsoft') ? 'Paid Search' : 'Paid Social';
  if (n.includes('search (not an ad)')) return 'Organic Search';
  if (n.endsWith('(not an ad)')) return 'Organic Social';
  if (n.includes('(ai assistant)') || n === 'ai assistant') return 'AI Assistant';
  if (n === 'email') return 'Email';
  if (n === 'text message') return 'SMS';
  if (n.startsWith('direct visit')) return 'Direct';
  // A name nothing here knows. Somebody's link brought them.
  return 'Referral';
}

/**
 * A record that is there and says nothing: no channel, no name, no tag, no
 * arrival. That is what is left on a booking or an order once a person's
 * tracking has been erased on request (scripts/erase-person.mjs keeps the
 * empty row so nothing about them is ever sent again).
 */
function saysNothing(row: OriginColumns, stored: Origin): boolean {
  return !text(row.channel_group) && !text(row.channel) && !row.touches.length && SAVED_FIELDS.every((f) => !stored[f]);
}

function baseConversion(kind: Conversion['kind'], row: OriginColumns & { day: string; at: string }): Conversion {
  const stored = storedOrigin(row);
  const hasOwnTags = Boolean(text(row.channel) || stored.utm_source || stored.utm_medium || stored.utm_campaign);
  // A booking has no tags of its own to fall back on. An order and a signup do.
  // An erased record counts as no record. Read as "known" it showed as Unknown
  // by channel, "Not tagged" by campaign and "Not recorded" by page: three
  // names for one thing.
  const known = (row.tracked && !saysNothing(row, stored)) || (kind !== 'booking' && hasOwnTags);
  const origin = row.internal ? 'staff' : known ? 'known' : 'unknown';
  const savedGroup = text(row.channel_group);
  return {
    kind,
    day: row.day,
    at: row.at,
    origin,
    path: origin === 'known' ? row.touches : [],
    stored,
    storedGroup:
      origin === 'staff'
        ? STAFF
        : origin === 'unknown'
          ? UNKNOWN
          : savedGroup && GROUP_NAMES.has(savedGroup)
            ? (savedGroup as ChannelGroup)
            : groupFromChannelName(row.channel, stored),
    storedChannel: text(row.channel) ?? null,
    page: text(row.page) ?? null,
    device: text(row.device) ?? null,
    region: text(row.region) ?? null,
    showed: false,
    bought: false,
    showroomCents: 0,
    onlineCents: 0,
  };
}

function wholeCents(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 0;
}

/**
 * The goods on one online order after its discount and refunds. No tax and no
 * shipping.
 *
 * A refund is one amount of money, and part of it is the tax (and sometimes the
 * shipping) that went back with it. Those were never counted as sales, so they
 * are not taken off the goods: only the goods' share of the refund is, which is
 * the same share the goods were of what the customer paid. Refunding the whole
 * payment takes off all the goods. A refund is told to Google the same way
 * (`gaRefundParams` in lib/event-shapes.ts).
 *
 * When what the customer paid is not known, the whole refund is taken off the
 * goods, and never below nothing.
 */
export function onlineSaleCents(
  order: Pick<OrderReportRow, 'subtotal_cents' | 'discount_cents' | 'refunded_cents'> & { total_cents?: number | null }
): number {
  const goods = Math.max(0, wholeCents(order.subtotal_cents) - wholeCents(order.discount_cents));
  const refunded = Math.max(0, wholeCents(order.refunded_cents));
  const paid = wholeCents(order.total_cents);
  const goodsBack = paid > 0 ? Math.round(goods * Math.min(1, refunded / paid)) : refunded;
  return Math.max(0, goods - goodsBack);
}

/** Turn the rows of the three tables into one list, each with the facts the numbers are built from. */
export function toConversions(rows: {
  bookings?: BookingReportRow[] | null;
  orders?: OrderReportRow[] | null;
  signups?: SignupReportRow[] | null;
}): Conversion[] {
  const out: Conversion[] = [];
  for (const b of rows.bookings ?? []) {
    const bought = b.outcome === 'sold';
    out.push({
      ...baseConversion('booking', b),
      showed: bought || b.outcome === 'showed',
      bought,
      showroomCents: bought && b.paid_via === 'showroom' ? Math.max(0, wholeCents(b.sale_cents)) : 0,
    });
  }
  for (const o of rows.orders ?? []) out.push({ ...baseConversion('order', o), onlineCents: onlineSaleCents(o) });
  for (const s of rows.signups ?? []) out.push(baseConversion('signup', s));
  return out;
}

// ── Who gets the credit ─────────────────────────────────────────────────────

export interface Credit {
  /** The share of the booking, order or signup this arrival gets. The shares of one add up to 1. */
  weight: number;
  group: GroupName;
  /** The arrival that earned it. Missing for a staff entry and for one with no record. */
  touch?: Touch;
  /** This is the arrival the site itself credited when the booking was made, so the channel and name saved then describe it. */
  saved?: boolean;
}

/**
 * Where in a visitor's list of arrivals the one the site credited sits, or -1
 * when none of them is it. The saved columns are a copy of that arrival's tags,
 * referring site and landing page, so it is found by comparing them. When two
 * arrivals look alike the later one is taken, because the site credits the
 * latest arrival that came from somewhere.
 *
 * "Came from somewhere" is part of the search. When the saved channel is not a
 * direct visit and not one of our own links, the credited arrival was one that
 * does not stand back (`standsBack` in lib/channels.ts), so a later arrival
 * that does is not it, however alike the two look. A free Google listing known
 * only by its click id and a later visit to the same page with nothing on it
 * have the same tags, site and landing page: none. Taken for the listing, the
 * later visit was given a share of the booking under "Shared".
 *
 * A look-alike that stands back is still taken when it is the only one: that
 * is what an ad visit looks like in a record cleaned of its click ids before
 * their kinds were kept (see `creditsFor`).
 */
function savedArrival(conv: Conversion): number {
  const cameFromSomewhere = conv.storedGroup !== 'Direct' && conv.storedGroup !== 'Own';
  let lookAlike = -1;
  for (let i = conv.path.length - 1; i >= 0; i--) {
    const touch = conv.path[i];
    // The first visit kept for its date was never one of the arrivals the site chose from.
    if (touch.date_only) continue;
    if (!SAVED_FIELDS.every((f) => text(touch[f])?.slice(0, SAVED_CHARS) === conv.stored[f])) continue;
    if (!cameFromSomewhere || !standsBack(touch)) return i;
    if (lookAlike < 0) lookAlike = i;
  }
  return lookAlike;
}

/**
 * Stands in for an ad click id that was removed from our records before the
 * records kept which kinds of id an arrival had. Only ever shown to the credit
 * rule, never counted, shown or sent anywhere.
 */
const CLICK_ID_REMOVED: Touch = { gclid: 'removed' };

/**
 * Share one booking, order or signup between the arrivals that led to it.
 * - "last": the arrival the site itself credited when it happened, which is the
 *   latest one that was not direct and not one of our own links
 * - "first": the earliest such arrival
 * - "linear": an equal share for each of them
 * With no list of arrivals, all of it goes to the channel saved with it. A
 * staff entry and one with no record at all are never shared out.
 *
 * The credited arrival's channel was saved at the time, while the ad click id
 * was still there to go by. Click ids are removed from our records after 100
 * days. An arrival now keeps the kinds of id it had (`click_kinds`), and
 * lib/channels.ts reads those as it read the ids, so such an arrival sorts
 * into the same channel and takes the same credit as before, with no help
 * from here.
 *
 * Records cleaned before that was kept hold neither the id nor its kind. What
 * is left of an ad visit in them can look like an ordinary link, or like a
 * bookmark when the ad's link carried no tags. For those the credited arrival
 * is found in the list by the tags and landing page saved with it, it keeps
 * its saved channel under every rule, and the rule is shown it as an arrival
 * that came from somewhere. Any other arrival is sorted into its channel here,
 * from what is left of it. (For a record that does keep the kinds, all of this
 * finds nothing to correct.)
 *
 * When no arrival in the list is the saved one, the list cannot be trusted to
 * be this booking's story. Then the saved record, which the site worked out
 * with everything in hand, takes all of it under every rule.
 */
export function creditsFor(conv: Conversion, model: AttributionModel): Credit[] {
  if (conv.origin !== 'known') return [{ weight: 1, group: conv.storedGroup }];
  const whole: Credit[] = [{ weight: 1, group: conv.storedGroup, touch: conv.stored, saved: true }];
  if (!conv.path.length) return whole;

  const fromWhatIsLeft = (index: number, weight: number): Credit => ({
    weight,
    group: channelGroup(conv.path[index]),
    touch: conv.path[index],
  });
  // Nothing usable was saved next to the list: every arrival is sorted here.
  if (conv.storedGroup === UNKNOWN) return creditPath(conv.path, model).map((s) => fromWhatIsLeft(s.index, s.weight));

  const at = savedArrival(conv);
  if (at < 0) return whole;
  const saved: Credit = { weight: 1, group: conv.storedGroup, touch: conv.path[at], saved: true };
  if (model === 'last') return [saved];

  // The rule lets a direct visit stand back behind every other arrival. The
  // credited arrival must not be taken for one because its click id is gone.
  const cameFromSomewhere = conv.storedGroup !== 'Direct' && conv.storedGroup !== 'Own';
  const asTheSiteSawIt = conv.path.map((touch, i) =>
    i === at && cameFromSomewhere && isDirect(touch) ? { ...touch, ...CLICK_ID_REMOVED } : touch
  );
  return creditPath(asTheSiteSawIt, model).map(({ index, weight }) =>
    index === at ? { ...saved, weight } : fromWhatIsLeft(index, weight)
  );
}

/**
 * Split an amount of cents by shares so that every part is a whole cent and the
 * parts add up to exactly the amount. Each part is rounded down, then the cents
 * left over go one each to the parts that lost the most.
 */
export function splitCents(cents: number, weights: number[]): number[] {
  const total = wholeCents(cents);
  if (!weights.length) return [];
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const exact = weights.map((w) => (total * w) / sum);
  const parts = exact.map((x) => Math.floor(x + 1e-9));
  let left = total - parts.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, i) => ({ i, lost: x - parts[i] }))
    .sort((a, b) => b.lost - a.lost || a.i - b.i);
  for (let k = 0; left > 0 && order.length; k = (k + 1) % order.length, left--) parts[order[k].i] += 1;
  return parts;
}

// ── Ad platforms and campaigns ──────────────────────────────────────────────

// The platforms themselves, their words and their labels are one list, shared
// with the ad spend import: lib/ad-platforms.ts.

const PAID_GROUPS = new Set<GroupName>(['Paid Search', 'Paid Social', 'Paid Shopping', 'Display', 'Paid Other']);

/**
 * One short name per ad platform, however it was written: "Google Ads",
 * "google" and "adwords" are all `google`; "Facebook", "ig" and "Meta Ads" are
 * all `meta`. A name the list does not know is kept, lower case.
 */
export function platformName(raw: string | null | undefined): string | undefined {
  const words = text(raw)?.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!words) return undefined;
  const whole = words.replace(/ /g, '');
  const bare = whole.replace(/ads?$/, '') || whole;
  return platformOfSourceWord(whole) ?? platformOfSourceWord(bare) ?? platformOfSourceWord(words.split(' ')[0]) ?? whole;
}

/** How a platform is shown on screen. */
export function platformLabel(platform: string): string {
  return adPlatformLabel(platform);
}

/**
 * The ad platform an arrival came through: by its click id when it has one, or
 * had one before the ids were taken out of our records (the arrival still says
 * which kinds it had), else by the name in its tags.
 *
 * Meta's click id is the one that does not settle it. Meta adds it to every
 * link clicked in Facebook or Instagram: a Google ad's tagged address that
 * somebody passed on there, and the ad of a partner we paid to post there. Read
 * as Meta ads, those bookings were set against Meta's spend while the Google
 * ad's or the partner's own cost sat on a row with nobody. Whether it was a
 * Meta ad is decided in one place, the channel rules (`isMetaAd` in
 * lib/channels.ts). When it was not, the rest of the link decides as if the id
 * were not there, and only a link that names no source at all is left with
 * Meta, where it was clicked.
 *
 * And Google's click id does not say which of Google's places the ad ran in. A
 * source that names YouTube does.
 */
export function adPlatform(t: Touch | undefined): string | undefined {
  if (!t) return undefined;
  const had = (kind: ClickIdKey) => cameWithClickId(t, kind);
  const named = platformName(t.utm_source);
  const google = named === 'youtube' ? named : 'google';
  if (had('gclid') || had('gbraid') || had('wbraid') || had('dclid')) return google;
  if (had('msclkid')) return 'microsoft';
  if (isMetaAd(t)) return 'meta';
  if (t.gad_source || t.gad_campaignid) return google;
  if (had('ttclid')) return 'tiktok';
  if (had('twclid')) return 'x';
  if (had('li_fat_id')) return 'linkedin';
  if (had('epik')) return 'pinterest';
  if (had('sccid')) return 'snapchat';
  if (had('rdt_cid')) return 'reddit';
  return named ?? (had('fbclid') ? 'meta' : undefined);
}

/** The same, for a saved plain name ("Google ad") when no arrival is left to read a click id from. */
function platformFromChannelName(name: string | null): string | undefined {
  const n = name?.toLowerCase() ?? '';
  if (!n.endsWith(' ad')) return undefined;
  return platformName(n.slice(0, -3).replace(/\(.*?\)/g, ' ').replace(/ or .*$/, ''));
}

function lower(value: string | null | undefined): string | undefined {
  return text(value)?.toLowerCase();
}

/**
 * What ties an arrival to a line of ad spend: the campaign's id when the link
 * carried one (utm_id, Meta's campaign_id, Google's gad_campaignid), else the
 * campaign's name. Lower case, as the spend table keeps it.
 */
export function campaignKey(t: Touch | undefined): string | undefined {
  if (!t) return undefined;
  return lower(t.utm_id) ?? lower(t.campaign_id) ?? lower(t.gad_campaignid) ?? lower(t.utm_campaign);
}

export interface SpendCampaign {
  /** One of the names in lib/ad-platforms.ts, or "other" with the name the spend was given behind it. */
  platform: string;
  /** The campaign's id, else its name, lower case. */
  key: string;
  name: string | null;
  /** What it cost: on all its days, or on those of them the page has all spend for (`SpendDays`). */
  cents: number;
  /** Has it a line of spend on any of those days? */
  inReach: boolean;
  /** What it cost on all its days, whichever the page has all spend for. */
  allCents: number;
  /** The first and last day it has a line of spend on, YYYY-MM-DD. */
  firstDay: string;
  lastDay: string;
}

/**
 * The days all ad spend is known for (`spendReach`), YYYY-MM-DD. `since` is
 * given when that is not from the first day of the period on, `through` when it
 * is not up to its last day. With neither, the spend is complete.
 */
export interface SpendDays {
  since?: string | null;
  through?: string | null;
}

/** Ad spend added up per campaign, with the ways a visit can be matched to one. */
export interface SpendBook {
  campaigns: SpendCampaign[];
  /** What all of them cost, counted over the same days as each campaign's `cents`. */
  totalCents: number;
  /**
   * The campaign an arrival belongs to, on the platform it came through. An
   * arrival through no platform on the list (`platform` is not one of its
   * names, or is missing) is looked up among the spend filed under "other".
   */
  find(platform: string | undefined, t: Touch | undefined): SpendCampaign | undefined;
}

/**
 * Is this one of the days the page has all ad spend for? Always yes when the
 * spend is complete. Ad spend and cost per booking count the spend of these
 * days, and a cost per booking the bookings of these days, and of no others
 * (see `spendReach`).
 */
function withinReach(day: string, { since, through }: SpendDays): boolean {
  return (!since || day >= since) && (!through || day <= through);
}

/** The name a line of spend is filed under: its platform when the list knows it, else "other" and the name it was given. */
function spendPlatformOf(raw: string | null | undefined): string {
  const named = platformName(raw);
  return isAdPlatform(named) ? named : otherPlatform(raw);
}

/** The words for the printed and broadcast pieces the link builder offers: "radio", "direct_mail" and its label "Mailer". */
const PIECES = UTM_VOCAB.mediums.filter((m) => channelGroup({ utm_medium: m.value }) === 'Offline');
type Piece = (typeof PIECES)[number];
/** Two of them can be on any piece: a QR code is on the mailer and on the flyer, and both are print. */
const onAnyPiece = (piece: Piece) => piece.value === 'qr' || piece.value === 'print';

/** The piece a visit's link was on, by the name its medium goes by: "direct_mail", and "mail" on a link made by hand, are both a "Mailer". */
function pieceOf(t: Touch): Piece | undefined {
  const name = cameOffline(t) ? channelLabel({ utm_medium: lower(t.utm_medium) }) : undefined;
  return PIECES.find((p) => p.label === name);
}

/** Does the bill's name say one of the link builder's words, as it stands in a link or as the builder shows it? */
function billSays(bill: SpendCampaign, word: { value: string; label: string } | undefined): boolean {
  return word !== undefined && (otherPlatformSays(bill.platform, word.value) || otherPlatformSays(bill.platform, word.label));
}

/** Does the bill's name say no kind of piece at all ("Valpak")? */
function namesNoPiece(bill: SpendCampaign): boolean {
  return !PIECES.some((p) => billSays(bill, p));
}

/**
 * Was this bill for something else than what the visit's link was on? The
 * radio spot's is no mailer's, unless its name says the mailer or the link's
 * source as well.
 *
 * - "QR code" and "Print" can be on any piece, in a link and in a bill's name:
 *   the printer's bill ("Print", "QR codes") is for the mailer and the flyer.
 * - A social ad or a link on another site was on no piece at all. Of a partner
 *   we paid to post for us, neither the radio spot's bill nor the printer's is.
 * - A link that says it was on something printed or broadcast and not on what
 *   ("offline"), or that has no medium, is left to its campaign's name.
 */
function forAnotherPiece(bill: SpendCampaign, t: Touch): boolean {
  const piece = pieceOf(t);
  if (!t.utm_medium || (piece ? onAnyPiece(piece) : cameOffline(t))) return false;
  const source = UTM_VOCAB.sources.find((s) => s.value === lower(t.utm_source));
  const itsOwn = [t.utm_source, t.utm_medium].some((word) => otherPlatformSays(bill.platform, word)) || billSays(bill, source) || billSays(bill, piece);
  return !itsOwn && PIECES.some((p) => billSays(bill, p) && !(piece && onAnyPiece(p)));
}

/**
 * Several bills outside the ad platforms are for campaigns of one name: "Spring
 * sale" was a Valpak mailer and a radio spot. Which of them did this visit come
 * from? The one whose name says the visit's source, else the one that says its
 * medium (a link with the medium "radio" is the radio spot's). Else, of what is
 * left, the one bill that names no kind of piece at all: a mailer's visit
 * is not the radio spot's, so it is Valpak's. When that does not settle it
 * nobody can say, and the visit joins none of them.
 *
 * A bill for something else is out before any of that (`forAnotherPiece`),
 * also when it is the only one there is. The two bills rarely have the same
 * date, and a short range can hold one of them: the mailer's visits, or those
 * of a partner's posts, then went to the radio spot, and back to their own bill
 * on the next longer range.
 */
function billOf(found: SpendCampaign[], t: Touch): SpendCampaign | undefined {
  const bills = found.filter((bill) => !forAnotherPiece(bill, t));
  if (bills.length < 2) return bills[0];
  const only = (says: (bill: SpendCampaign) => boolean) => {
    const left = bills.filter(says);
    return left.length === 1 ? left[0] : undefined;
  };
  const piece = pieceOf(t);
  return (
    only((bill) => otherPlatformSays(bill.platform, t.utm_source)) ??
    only((bill) => otherPlatformSays(bill.platform, t.utm_medium) || billSays(bill, piece)) ??
    only(namesNoPiece)
  );
}

/**
 * Add the daily spend rows up per campaign. A visit finds its campaign on the
 * same platform by id first (any of the three ids its link may carry), then by
 * name, so an export that lists the campaign by id and a link that only names
 * it still meet.
 *
 * One campaign can be in the table under two keys: its id on the days that
 * were imported with the "Campaign ID" column, its name on the days that were
 * not. Left as two, each showed part of the cost and part of the bookings. So
 * a campaign filed under its name joins the campaign of the same platform that
 * is filed under an id and has gone by that name, when there is exactly one.
 * With two such campaigns nobody can say which it is, and it stays apart.
 *
 * Spend that names no platform on the list (a mailer, a billboard, a platform
 * nobody listed) is filed under "other" and its own name. A visit does not say
 * that name, so the spend is found by its campaign, and only by a visit that
 * came through no listed platform either: a Google ad of the same campaign name
 * belongs to Google's spend, never to the mailer's. When two such bills share
 * the campaign's name, or the one there is was for something else, `billOf`
 * decides.
 *
 * `known` are the days the spend of every platform is known for, when those are
 * not all days of the period (`spendReach`). Only what was spent on them is
 * added up. The other lines still help to tell which campaign is which.
 */
export function spendBook(rows: AdSpendRow[] | null | undefined, known: SpendDays = {}): SpendBook {
  const byKey = new Map<string, SpendCampaign>();
  /** Every name a campaign has gone by, lower case. */
  const names = new Map<SpendCampaign, Set<string>>();
  let totalCents = 0;
  for (const row of rows ?? []) {
    const platform = spendPlatformOf(row.platform);
    const key = lower(row.campaign_key) ?? lower(row.campaign) ?? '';
    const inReach = withinReach(row.day, known);
    const allCents = wholeCents(row.cost_cents);
    const cents = inReach ? allCents : 0;
    totalCents += cents;
    const id = `${platform}|${key}`;
    let campaign = byKey.get(id);
    if (!campaign) {
      campaign = { platform, key, name: null, cents: 0, inReach: false, allCents: 0, firstDay: row.day, lastDay: row.day };
      byKey.set(id, campaign);
      names.set(campaign, new Set());
    }
    campaign.cents += cents;
    campaign.inReach ||= inReach;
    campaign.allCents += allCents;
    if (row.day < campaign.firstDay) campaign.firstDay = row.day;
    if (row.day > campaign.lastDay) campaign.lastDay = row.day;
    const name = text(row.campaign);
    // Rows arrive newest first, so the first name seen is the campaign's current one.
    if (name && !campaign.name) campaign.name = name;
    if (name) names.get(campaign)?.add(name.toLowerCase());
  }

  // The same campaign under its name and under its id: one campaign.
  const filedByName = (c: SpendCampaign) => names.get(c)?.has(c.key) ?? false;
  for (const [id, byName] of [...byKey]) {
    if (!filedByName(byName)) continue;
    const sameCampaign = [...byKey.values()].filter(
      (c) => c !== byName && c.platform === byName.platform && !filedByName(c) && names.get(c)?.has(byName.key)
    );
    if (sameCampaign.length !== 1) continue;
    const [byId] = sameCampaign;
    byId.cents += byName.cents;
    byId.inReach ||= byName.inReach;
    byId.allCents += byName.allCents;
    if (byName.firstDay < byId.firstDay) byId.firstDay = byName.firstDay;
    if (byName.lastDay > byId.lastDay) byId.lastDay = byName.lastDay;
    for (const name of names.get(byName) ?? []) names.get(byId)?.add(name);
    byKey.delete(id);
  }

  const byName = new Map<string, SpendCampaign>();
  for (const campaign of byKey.values()) {
    for (const name of names.get(campaign) ?? []) {
      if (!byName.has(`${campaign.platform}|${name}`)) byName.set(`${campaign.platform}|${name}`, campaign);
    }
  }

  const byItsId = (platform: string, t: Touch): SpendCampaign | undefined => {
    for (const id of [lower(t.utm_id), lower(t.campaign_id), lower(t.gad_campaignid)]) {
      const hit = id ? byKey.get(`${platform}|${id}`) : undefined;
      if (hit) return hit;
    }
    return undefined;
  };
  const byItsName = (platform: string, t: Touch): SpendCampaign | undefined => {
    const name = lower(t.utm_campaign);
    return name ? (byKey.get(`${platform}|${name}`) ?? byName.get(`${platform}|${name}`)) : undefined;
  };
  const campaigns = [...byKey.values()];
  const others = [...new Set(campaigns.map((c) => c.platform))].filter(isOtherPlatform);
  return {
    campaigns,
    totalCents,
    find(platform, t) {
      if (!t) return undefined;
      if (isAdPlatform(platform)) {
        for (const name of spendNames(platform)) {
          const hit = byItsId(name, t) ?? byItsName(name, t);
          if (hit) return hit;
        }
        return undefined;
      }
      const billsFoundBy = (look: typeof byItsId) => others.map((name) => look(name, t)).filter((c) => c !== undefined);
      const withItsId = billsFoundBy(byItsId);
      return billOf(withItsId.length ? withItsId : billsFoundBy(byItsName), t);
    },
  };
}

function creditPlatform(conv: Conversion, credit: Credit): string | undefined {
  return adPlatform(credit.touch) ?? (credit.saved ? platformFromChannelName(conv.storedChannel) : undefined);
}

/**
 * True for an arrival from something printed or broadcast: a QR code, a
 * mailer, a flyer, a billboard, TV, radio. Its medium alone says so. Our own
 * printed pieces count too, although their bucket is "Own" (the source "busby"
 * decides that one before the medium is read).
 */
function cameOffline(t: Touch): boolean {
  return Boolean(t.utm_medium) && channelGroup({ utm_medium: t.utm_medium }) === 'Offline';
}

/** The link builder's word for somebody else's link to us ("Partner or referral"). */
const PARTNER: (typeof UTM_VOCAB.sources)[number]['value'] = 'partner';

/**
 * Could this arrival have come from something that was paid for outside the ad
 * platforms: a mailer, a billboard, a radio spot, a page or a newsletter that
 * was paid to link to us? Its cost is filed under "other", where a campaign has
 * no platform to be matched on. So the arrivals that surely are something else
 * are kept out of it, however alike the campaign names are:
 *
 * - anything that came through a platform on the list: a Google ad, or an
 *   ordinary post on our own Facebook page. A partner's link that was clicked in
 *   Facebook is still the partner's (`adPlatform`).
 * - our own emails and text messages. "Spring sale" the email is not
 *   "spring sale" the mailer. A partner's email can be one we paid for.
 */
function paidForElsewhere(t: Touch, group: GroupName, platform: string | undefined): boolean {
  if (group === 'Offline') return true;
  if (group === 'Own') return cameOffline(t);
  if (group === UNKNOWN || group === STAFF || isAdPlatform(platform)) return false;
  return (group !== 'Email' && group !== 'SMS') || platformName(t.utm_source) === PARTNER;
}

/**
 * The campaign with spend that an arrival belongs to, if any. This is the one
 * rule for it: the table by campaign, the table by channel and the list of
 * campaigns that brought nobody (`unmatchedSpend`) all ask here.
 *
 * - An ad visit belongs to the campaign of its own platform.
 * - A visit that came through no platform on the list falls back to the spend
 *   filed under "other" (`paidForElsewhere`), so a mailer's cost sits beside the
 *   bookings its QR code or its link brought.
 * - Nothing else can belong to a campaign that was paid for. An ordinary post
 *   may carry the very same campaign name ("spring sale"), and it must not land
 *   on the paid campaign's row: it would be counted as bought with that row's
 *   spend and make its cost per booking look better than it is.
 */
function paidCampaign(book: SpendBook, t: Touch | undefined, group: GroupName, platform: string | undefined): SpendCampaign | undefined {
  if (!t) return undefined;
  const onItsPlatform = PAID_GROUPS.has(group) && isAdPlatform(platform) ? book.find(platform, t) : undefined;
  return onItsPlatform ?? (paidForElsewhere(t, group, platform) ? book.find(undefined, t) : undefined);
}

/**
 * The channel each campaign's spend belongs to. A campaign sits in the channel
 * its own tracked visits came in under (a Google campaign tagged as banner ads
 * is Display, not Paid Search; a mailer's cost is with "QR codes, mailers,
 * TV"). A campaign nobody arrived through yet sits where its platform's ads
 * usually land.
 */
function spendGroups(convs: Conversion[], book: SpendBook): Map<SpendCampaign, ChannelGroup> {
  const seen = new Map<SpendCampaign, Map<ChannelGroup, number>>();
  const count = (campaign: SpendCampaign | undefined, group: GroupName) => {
    if (!campaign || group === UNKNOWN || group === STAFF) return;
    const counts = seen.get(campaign) ?? new Map<ChannelGroup, number>();
    counts.set(group, (counts.get(group) ?? 0) + 1);
    seen.set(campaign, counts);
  };
  for (const conv of convs) {
    if (conv.origin !== 'known') continue;
    for (const touch of conv.path) {
      const group = channelGroup(touch);
      count(paidCampaign(book, touch, group, adPlatform(touch)), group);
    }
    // No list of arrivals: what was saved as the credited one speaks for the visit.
    if (!conv.path.length) {
      const platform = adPlatform(conv.stored) ?? platformFromChannelName(conv.storedChannel);
      count(paidCampaign(book, conv.stored, conv.storedGroup, platform), conv.storedGroup);
    }
  }
  const out = new Map<SpendCampaign, ChannelGroup>();
  for (const campaign of book.campaigns) {
    const usual = usualGroup(campaign.platform);
    let best = usual;
    let bestCount = 0;
    for (const [group, n] of seen.get(campaign) ?? []) {
      if (n > bestCount || (n === bestCount && group === usual)) {
        best = group;
        bestCount = n;
      }
    }
    out.set(campaign, best);
  }
  return out;
}

// ── The numbers ─────────────────────────────────────────────────────────────

/** One line of numbers. The four amounts of money are in cents. */
export interface Metrics {
  bookings: number;
  showed: number;
  bought: number;
  showroom: number;
  orders: number;
  online: number;
  signups: number;
  /** Null where spend cannot be told apart at this level (the platforms report it per campaign, not per page or device). */
  spend: number | null;
  /** Null where there is no spend, or no booking to divide it by. */
  cost: number | null;
}

export interface ReportRow extends Metrics {
  key: string;
  label: string;
  /** A second, smaller line: a campaign's platform and id. */
  detail?: string;
}

function emptyMetrics(): Metrics {
  return { bookings: 0, showed: 0, bought: 0, showroom: 0, orders: 0, online: 0, signups: 0, spend: null, cost: null };
}

/** Shares like a third add up to 0.9999999 in a computer. This puts them back. */
function tidy(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** Ad spend divided by bookings. Null without spend, and null without a booking to divide by. */
export function costPerBooking(spendCents: number | null, bookings: number): number | null {
  if (!spendCents || spendCents <= 0 || bookings <= 0) return null;
  return Math.round(spendCents / bookings);
}

/**
 * Round a line off and work out its cost per booking. `bookingsInReach` are its
 * bookings on the days all ad spend is known for (`withinReach`), the same days
 * its spend is counted over. The other bookings have nothing to set against
 * them: their days' spend is still to be imported, or never was.
 */
function finish(m: Metrics, bookingsInReach: number): void {
  m.bookings = tidy(m.bookings);
  m.showed = tidy(m.showed);
  m.bought = tidy(m.bought);
  m.orders = tidy(m.orders);
  m.signups = tidy(m.signups);
  m.cost = costPerBooking(m.spend, tidy(bookingsInReach));
}

/**
 * The totals of a period. `spendCents` is null when the spend could not be
 * read. These do not depend on who gets the credit: every booking counts once.
 *
 * Its cost per booking is all ad spend over every booking (the "Ad spend per
 * booking" tile and the "All" row). `known` are the days all spend is known
 * for, when those are not the whole period: `spendCents` is then what was spent
 * on them (`SpendBook.totalCents`), and it is divided by the bookings made on
 * them.
 */
export function totals(convs: Conversion[], spendCents: number | null, known: SpendDays = {}): Metrics {
  const m = emptyMetrics();
  let bookingsInReach = 0;
  for (const c of convs) {
    if (c.kind === 'booking') {
      m.bookings += 1;
      if (withinReach(c.day, known)) bookingsInReach += 1;
      if (c.showed) m.showed += 1;
      if (c.bought) m.bought += 1;
      m.showroom += c.showroomCents;
    } else if (c.kind === 'order') {
      m.orders += 1;
      m.online += c.onlineCents;
    } else {
      m.signups += 1;
    }
  }
  m.spend = spendCents;
  finish(m, bookingsInReach);
  return m;
}

const NOT_TAGGED = 'Not tagged';
const NOT_RECORDED = 'Not recorded';

const DEVICE_LABELS: Record<string, string> = { phone: 'Phone', tablet: 'Tablet', desktop: 'Desktop' };

let countryNames: Intl.DisplayNames | undefined;

/**
 * A saved region ("US-IL") as the table shows it: the state for a visitor in
 * the United States ("IL"), the country for anyone else ("Canada").
 */
export function stateLabel(region: string | null | undefined): string {
  const m = /^([A-Z]{2})-([A-Z0-9]{1,3})$/.exec(text(region)?.toUpperCase() ?? '');
  if (!m) return NOT_RECORDED;
  if (m[1] === 'US') return m[2];
  try {
    countryNames ??= new Intl.DisplayNames(['en'], { type: 'region' });
    return countryNames.of(m[1]) ?? m[1];
  } catch {
    return m[1];
  }
}

interface RowId {
  key: string;
  label: string;
  detail?: string;
  /** In the table by ad: the ad's platform and name, for an arrival that was an ad and has both (see `foldAdNames`). */
  adName?: string;
}

/**
 * The campaign row a share of credit lands in: the row of the campaign with
 * spend it belongs to (`paidCampaign` says which visits can belong to one), or
 * a row of its own. Anything that is not an ad gets its channel written under
 * the name, so "spring sale" the post and "spring sale" the ad campaign are
 * told apart at a glance.
 */
function campaignRow(conv: Conversion, credit: Credit, book: SpendBook): RowId {
  const t = credit.touch;
  const key = campaignKey(t);
  if (!key) return { key: 'none', label: NOT_TAGGED };
  const name = text(t?.utm_campaign);
  const id = text(t?.utm_id) ?? text(t?.campaign_id) ?? text(t?.gad_campaignid);
  const label = name ?? id ?? key;
  const withDetail = (rowKey: string, first: string | undefined): RowId => {
    const detail = [first, name && id ? id : undefined].filter(Boolean).join(' · ');
    return { key: rowKey, label, ...(detail ? { detail } : {}) };
  };

  const isAd = PAID_GROUPS.has(credit.group);
  const platform = creditPlatform(conv, credit);
  const matched = paidCampaign(book, t, credit.group, platform);
  if (matched) return spendCampaignRow(matched);
  if (!isAd) return withDetail(`n:${credit.group}|${key}`, credit.group === UNKNOWN ? undefined : groupLabel(credit.group));
  return withDetail(`c:${platform ?? ''}|${key}`, platform ? platformLabel(platform) : undefined);
}

function spendCampaignRow(c: SpendCampaign): RowId {
  const detail = [platformLabel(c.platform), c.name && c.name.toLowerCase() !== c.key ? c.key : undefined]
    .filter(Boolean)
    .join(' · ');
  return { key: `c:${c.platform}|${c.key}`, label: c.name ?? c.key, detail };
}

function channelRow(group: GroupName): RowId {
  return { key: `g:${group}`, label: groupLabel(group) };
}

/** The start of a row's key in the table by ad: an ad known by its id, and one known by its name only. */
const AD_BY_ID = 'a:id|';
const AD_BY_NAME = 'a:name|';

/** Which row of the table a share of credit lands in. */
function rowFor(conv: Conversion, credit: Credit, by: DimensionKey, book: SpendBook): RowId {
  if (conv.origin === 'staff') return { key: 'staff', label: STAFF };
  if (conv.origin === 'unknown') return { key: 'unknown', label: UNKNOWN };
  const t = credit.touch;
  switch (by) {
    case 'channel':
      // An order that kept a campaign name but nothing to tell its channel by joins the other unknowns.
      return credit.group === UNKNOWN ? { key: 'unknown', label: UNKNOWN } : channelRow(credit.group);
    case 'campaign':
      return campaignRow(conv, credit, book);
    case 'ad': {
      const name = text(t?.utm_content);
      const id = text(t?.ad_id);
      if (!name && !id) return { key: 'none', label: NOT_TAGGED };
      const platform = PAID_GROUPS.has(credit.group) ? creditPlatform(conv, credit) : undefined;
      const adName = platform && name ? `${platform}|${name.toLowerCase()}` : undefined;
      // An ad is one row, by its id when the link carried one.
      if (id) return { key: `${AD_BY_ID}${id}`, label: name ?? id, ...(name ? { detail: id } : {}), adName };
      // A name alone gets a row too, until `foldAdNames` finds the ad it is the
      // name of. It is a row per platform, and per channel for what was no ad:
      // an email and a TikTok ad may both be called "spring-video". The platform
      // or the channel is written under the name, as in the table by campaign.
      const where = platform ? platformLabel(platform) : credit.group === UNKNOWN ? undefined : groupLabel(credit.group);
      return {
        key: `${AD_BY_NAME}${platform ?? credit.group}|${(name ?? '').toLowerCase()}`,
        label: name ?? '',
        ...(where ? { detail: where } : {}),
        adName,
      };
    }
    case 'keyword': {
      const term = text(t?.utm_term);
      return term ? { key: `k:${term.toLowerCase()}`, label: term } : { key: 'none', label: NOT_TAGGED };
    }
    case 'landing': {
      const landing = text(t?.landing);
      return landing ? { key: `l:${landing}`, label: landing } : { key: 'none', label: NOT_RECORDED };
    }
    case 'page':
      return conv.page ? { key: `p:${conv.page}`, label: conv.page } : { key: 'none', label: NOT_RECORDED };
    case 'device': {
      const device = conv.device?.toLowerCase();
      return device && DEVICE_LABELS[device]
        ? { key: `d:${device}`, label: DEVICE_LABELS[device] }
        : { key: 'none', label: NOT_RECORDED };
    }
    case 'state': {
      const label = stateLabel(conv.region);
      return { key: label === NOT_RECORDED ? 'none' : `s:${label}`, label };
    }
  }
}

/** Spend can be placed per channel and per campaign. A page, a device or a keyword has no spend of its own. */
export function spendSplitsBy(by: DimensionKey): boolean {
  return by === 'channel' || by === 'campaign';
}

/**
 * The columns the table has for a breakdown. Where spend cannot be split (by
 * ad, keyword, page, device or state) the two spend columns are left out: they
 * were a column of dashes, read aloud as "None" row after row, under a total
 * that did show money.
 */
export function columnsFor(by: DimensionKey): ReadonlyArray<(typeof COLUMNS)[number]> {
  return spendSplitsBy(by) ? COLUMNS : COLUMNS.filter((c) => !SPEND_COLUMNS.includes(c.key));
}

/** One row while it is being added up. */
interface Tally {
  row: ReportRow;
  /** Its bookings on the days all ad spend is known for (see `finish`). */
  bookingsInReach: number;
  /** In the table by ad: every platform and name its ads came with (`RowId.adName`). */
  adNames: Set<string>;
}

/**
 * In the table by ad: join a row known by its name only to the one ad of that
 * name, on the same platform, known by its id.
 *
 * The same ad arrives both ways. A booking's record carries the ad's id and
 * its name; an order that fell back on its own columns kept the name alone.
 * Left apart, one ad showed as two rows with part of its numbers each. With
 * two ads of the same name nobody can say which was meant, and the name keeps
 * its own row.
 *
 * Both must have been ads, and ads on one platform. A sale's email, its TikTok
 * ad and its Meta ad often carry one name ("spring-video"), and Meta's is the
 * only one with an id. Joined by the name alone, the bookings the other two
 * brought were counted as the Meta ad's own.
 */
function foldAdNames(tallies: Map<string, Tally>): void {
  const byName = new Map<string, Tally[]>();
  for (const [key, tally] of tallies) {
    if (!key.startsWith(AD_BY_ID)) continue;
    for (const adName of tally.adNames) byName.set(adName, [...(byName.get(adName) ?? []), tally]);
  }
  for (const [key, named] of [...tallies]) {
    if (!key.startsWith(AD_BY_NAME)) continue;
    // A row by name holds one name on one platform, or none when it was no ad.
    const [adName] = named.adNames;
    const ads = adName ? byName.get(adName) : undefined;
    if (ads?.length !== 1) continue;
    const [ad] = ads;
    for (const column of ['bookings', 'showed', 'bought', 'showroom', 'orders', 'online', 'signups'] as const) {
      ad.row[column] += named.row[column];
    }
    tallies.delete(key);
  }
}

function tableRows(
  convs: Conversion[],
  book: SpendBook,
  spendRead: boolean,
  opts: { credit: AttributionModel; by: DimensionKey } & SpendDays
): ReportRow[] {
  const tallies = new Map<string, Tally>();
  const tallyOf = ({ adName, ...id }: RowId): Tally => {
    let tally = tallies.get(id.key);
    if (!tally) {
      tally = { row: { ...id, ...emptyMetrics() }, bookingsInReach: 0, adNames: new Set() };
      tallies.set(id.key, tally);
    } else if (id.key.startsWith(AD_BY_ID) && id.detail && !tally.row.detail) {
      // An ad first met by its id alone, now with its name.
      tally.row.label = id.label;
      tally.row.detail = id.detail;
    }
    if (adName) tally.adNames.add(adName);
    return tally;
  };

  for (const conv of convs) {
    const credits = creditsFor(conv, opts.credit);
    const weights = credits.map((c) => c.weight);
    const showroom = splitCents(conv.showroomCents, weights);
    const online = splitCents(conv.onlineCents, weights);
    credits.forEach((credit, i) => {
      const tally = tallyOf(rowFor(conv, credit, opts.by, book));
      const row = tally.row;
      if (conv.kind === 'booking') {
        row.bookings += credit.weight;
        if (withinReach(conv.day, opts)) tally.bookingsInReach += credit.weight;
        if (conv.showed) row.showed += credit.weight;
        if (conv.bought) row.bought += credit.weight;
        row.showroom += showroom[i];
      } else if (conv.kind === 'order') {
        row.orders += credit.weight;
        row.online += online[i];
      } else {
        row.signups += credit.weight;
      }
    });
  }
  if (opts.by === 'ad') foldAdNames(tallies);

  if (spendRead && spendSplitsBy(opts.by)) {
    const groups = opts.by === 'channel' ? spendGroups(convs, book) : undefined;
    for (const campaign of book.campaigns) {
      if (opts.by === 'campaign' && opts.since && campaign.lastDay < opts.since) {
        // Billed before the first platform's file begins, so by hand: a mailer's
        // bill of October, with Google imported from November on. Nothing of it
        // is still to come, so its own row keeps what it cost, over all its
        // bookings. The days in the heading are not its own, so the row says when
        // it was billed. The total and the channels stay with the heading's days.
        const id = spendCampaignRow(campaign);
        const tally = tallyOf(id);
        tally.row.detail = [id.detail, fmtSpan(campaign.firstDay, campaign.lastDay, { year: campaign.firstDay.slice(0, 4) !== opts.since.slice(0, 4) })].join(' · ');
        tally.row.spend = campaign.allCents;
        tally.bookingsInReach = tally.row.bookings;
        continue;
      }
      // With no line on the days the spend is shown for, it has none to show. "$0" would say that it cost nothing.
      if (!campaign.inReach) continue;
      const group = groups?.get(campaign);
      const { row } = tallyOf(group ? channelRow(group) : spendCampaignRow(campaign));
      row.spend = (row.spend ?? 0) + campaign.cents;
    }
  }

  return [...tallies.values()].map((tally) => {
    finish(tally.row, tally.bookingsInReach);
    return tally.row;
  });
}

/**
 * The table: one row per channel (or campaign, ad, keyword, page, device or
 * state), with each booking, order and signup shared out by the credit rule.
 * Ad spend joins its channel or its campaign, and a campaign that was paid for
 * but brought nobody still gets a row, so no spend goes missing. `spend` is
 * null when the spend could not be read: then no row has any, and the caller
 * says so (`Overview.table.unread`).
 *
 * `since` and `through` are the days the ad spend is known for, when those are
 * not the whole period (`spendReach`). A row's ad spend is then its spend on
 * those days, and its cost per booking is that over its bookings on those days:
 * the others have no spend to set against them. One kind of row keeps its own
 * days: a campaign billed by hand before `since`, in the table by campaign.
 */
export function groupRows(
  convs: Conversion[],
  spend: AdSpendRow[] | null | undefined,
  opts: { credit: AttributionModel; by: DimensionKey } & SpendDays
): ReportRow[] {
  return tableRows(convs, spendBook(spend, opts), Boolean(spend), opts);
}

/**
 * Campaigns that cost money and brought nobody: no booking, no paid order and
 * no signup, costliest first. For the Ad spend screen.
 *
 * It is read off the overview's own table by campaign, under "Shared", where
 * every ad arrival in a visitor's path has a part of the booking. So a
 * campaign is listed here exactly when the overview shows it with spend and
 * nothing beside it, and a campaign that found a customer who came back
 * another way is not called dead. (The screen used to match by a rule of its
 * own, in SQL, and the two contradicted each other in both directions.)
 */
export function unmatchedSpend(convs: Conversion[], spend: AdSpendRow[] | null | undefined): UnmatchedSpendRow[] {
  const book = spendBook(spend);
  const rows = new Map(tableRows(convs, book, true, { credit: 'linear', by: 'campaign' }).map((row) => [row.key, row]));
  return book.campaigns
    .filter((campaign) => {
      const row = rows.get(spendCampaignRow(campaign).key);
      return campaign.cents > 0 && (!row || (row.bookings <= 0 && row.orders <= 0 && row.signups <= 0));
    })
    .map((c) => ({
      platform: c.platform,
      campaign_key: c.key,
      campaign: c.name,
      cost_cents: c.cents,
      first_day: c.firstDay,
      last_day: c.lastDay,
    }))
    .sort((a, b) => b.cost_cents - a.cost_cents || a.platform.localeCompare(b.platform) || a.campaign_key.localeCompare(b.campaign_key));
}

/** Order the table by one column. A row with nothing in that column goes last either way, and equal rows go by name. */
export function sortRows(rows: ReportRow[], sort: SortKey, dir: 'asc' | 'desc'): ReportRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  const byName = (a: ReportRow, b: ReportRow) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' });
  return [...rows].sort((a, b) => {
    if (sort === 'name') return sign * byName(a, b) || a.key.localeCompare(b.key);
    const x = a[sort];
    const y = b[sort];
    if (x === null || y === null) return x === y ? byName(a, b) : x === null ? 1 : -1;
    return sign * (x - y) || byName(a, b) || a.key.localeCompare(b.key);
  });
}

/**
 * How much a number changed against the period before, as a share (0.25 is
 * "up 25%"). Null when there is nothing to compare with: no earlier number, or
 * an earlier number of zero.
 */
export function change(now: number | null | undefined, before: number | null | undefined): number | null {
  if (typeof now !== 'number' || typeof before !== 'number' || !Number.isFinite(now) || !Number.isFinite(before)) {
    return null;
  }
  if (before <= 0) return null;
  return (now - before) / before;
}

// ── The charts ──────────────────────────────────────────────────────────────

export interface DayCount {
  day: string;
  bookings: number;
  orders: number;
}

/** Bookings and online orders per showroom day, with a zero for every quiet day in the range. */
export function dailySeries(convs: Conversion[], from: string, to: string): DayCount[] {
  const byDay = new Map<string, DayCount>(daysIn(from, to).map((day) => [day, { day, bookings: 0, orders: 0 }]));
  for (const c of convs) {
    const slot = byDay.get(c.day);
    if (!slot) continue;
    if (c.kind === 'booking') slot.bookings += 1;
    else if (c.kind === 'order') slot.orders += 1;
  }
  return [...byDay.values()];
}

/** What one point of the trend chart adds up: a day, a week or a month. */
export type Grain = 'day' | 'week' | 'month';

/**
 * How finely a range is drawn. A point per day is readable for a month. Past
 * that the days are too many and too small (most hold 0 to 3 bookings) to show
 * anything but a saw-tooth, so 90 days are added up by week and a year by month.
 */
export function trendGrain(days: number): Grain {
  return days <= 31 ? 'day' : days <= 120 ? 'week' : 'month';
}

export interface TrendPoint {
  /** First and last showroom day it adds up, both included. The same day twice for a single day. */
  from: string;
  to: string;
  days: number;
  /** The range began partway through this week or month, so it holds fewer days than the others. */
  short: boolean;
  bookings: number;
  orders: number;
}

export interface Trend {
  grain: Grain;
  points: TrendPoint[];
}

/**
 * Bookings and online orders over a range, per day, per week or per month.
 *
 * Weeks and months are counted back from the last day of the range, not by the
 * calendar: a week is that day and the six before it, a month ends on the same
 * day of the month as the range does. That way the newest point is always a
 * whole week or month, where a calendar month would end the line on "the three
 * days of this month so far" and make every chart look like a drop. Only the
 * oldest point can come up short, where the range began.
 */
export function trendSeries(convs: Conversion[], from: string, to: string, grain: Grain = trendGrain(daysBetween(from, to) + 1)): Trend {
  const daily = dailySeries(convs, from, to);
  if (grain === 'day') {
    return { grain, points: daily.map((d) => ({ from: d.day, to: d.day, days: 1, short: false, bookings: d.bookings, orders: d.orders })) };
  }
  const points: TrendPoint[] = [];
  // The guard is only against a range no page asks for: 10 years of weeks.
  for (let back = 0, end = to; end >= from && back < 520; back++) {
    const before = grain === 'week' ? addDays(to, -7 * (back + 1)) : addMonths(to, -(back + 1));
    const start = addDays(before, 1);
    const short = start < from;
    const first = short ? from : start;
    const point: TrendPoint = { from: first, to: end, days: daysBetween(first, end) + 1, short, bookings: 0, orders: 0 };
    for (const d of daily) {
      if (d.day < first || d.day > end) continue;
      point.bookings += d.bookings;
      point.orders += d.orders;
    }
    points.unshift(point);
    end = before;
  }
  return { grain, points };
}

export const WAIT_BUCKETS = [
  { label: 'Same day', max: 0 },
  { label: '1 day', max: 1 },
  { label: '2 to 3 days', max: 3 },
  { label: '4 to 7 days', max: 7 },
  { label: '8 to 14 days', max: 14 },
  { label: '15 to 30 days', max: 30 },
  { label: '31 days or more', max: Infinity },
] as const;

export interface WaitChart {
  buckets: Array<{ label: string; count: number }>;
  /** Bookings the chart could place. */
  counted: number;
  /** Bookings in the period that are not a staff entry. The rest of them had no arrival on record. */
  outOf: number;
}

/**
 * What the chart of days to booking counts from, in words that are true of
 * every booking it holds (see `daysToBook`). The screen says it in three
 * places, so the three wordings are kept here, next to the counting they
 * describe: the chart's caption, the head of the first column of its table,
 * and the start of its description for screen readers.
 */
export const WAIT_COUNTED_FROM = 'From the first visit on record';
export const WAIT_TABLE_HEAD = 'First visit to booking';
export const WAIT_DESCRIBED_AS = 'Counted from the first visit on record';

/**
 * How long people take from their first visit to booking, in showroom days. A
 * first visit at 11 at night and a booking at 9 the next morning is "1 day".
 * Staff entries are left out, and so is a booking with no arrival on record.
 *
 * "First visit" is the earliest entry saved with the booking. Since the site
 * saves a visitor's first visit in front of their arrivals
 * (lib/request-shapes.ts `contextRowFrom`), that is the first time their
 * browser reached the site in the last 90 days, also when they typed the
 * address: someone who typed it on the 1st, clicked an ad on the 10th and
 * booked that day waited nine days.
 *
 * A booking saved before then holds only the arrivals that came through an ad,
 * a link or another site, so the same person was counted from the ad and read
 * as "same day". Nothing in such a row says whether an earlier typed visit is
 * missing from it, so the two cannot be told apart row by row, and the old
 * rows are not guessed at. What holds for both is "the first visit on record",
 * which is what `WAIT_COUNTED_FROM` says. "The first ad or link" is not true
 * of a booking saved from now on.
 */
export function daysToBook(convs: Conversion[]): WaitChart {
  const buckets = WAIT_BUCKETS.map((b) => ({ label: b.label as string, count: 0 }));
  let counted = 0;
  let outOf = 0;
  for (const c of convs) {
    if (c.kind !== 'booking' || c.origin === 'staff') continue;
    outOf += 1;
    let first: number | undefined;
    for (const t of c.path) {
      const at = t.at ? Date.parse(t.at) : NaN;
      if (!Number.isNaN(at) && (first === undefined || at < first)) first = at;
    }
    const firstDay = first === undefined ? undefined : showroomDay(new Date(first));
    if (!firstDay) continue;
    // A device with a wrong clock can date its first visit after the booking. That is the same day.
    const wait = Math.max(0, daysBetween(firstDay, c.day));
    buckets[WAIT_BUCKETS.findIndex((b) => wait <= b.max)].count += 1;
    counted += 1;
  }
  return { buckets, counted, outOf };
}

export interface TimeGrid {
  /** Seven rows, Monday first, of 24 hours each: how many bookings were made in that hour of that weekday. */
  cells: number[][];
  max: number;
  total: number;
}

export const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

/** When bookings are made, by weekday and hour on the showroom's clock. */
export function bookingTimes(convs: Conversion[]): TimeGrid {
  const cells = WEEKDAY_NAMES.map(() => new Array<number>(24).fill(0));
  let max = 0;
  let total = 0;
  for (const c of convs) {
    if (c.kind !== 'booking') continue;
    const when = showroomTime(c.at);
    if (!when) continue;
    const n = (cells[when.weekday][when.hour] += 1);
    if (n > max) max = n;
    total += 1;
  }
  return { cells, max, total };
}

// ── The whole page ──────────────────────────────────────────────────────────

/** What was read for one period. A part is null when it could not be read. */
export interface PeriodRows {
  bookings: BookingReportRow[] | null;
  orders: OrderReportRow[] | null;
  signups: SignupReportRow[] | null;
  spend: AdSpendRow[] | null;
}

export interface Tile {
  key: ColumnKey;
  label: string;
  money: boolean;
  /** Null with `failed` false is "nothing to show" (no spend, so no cost per booking). */
  value: number | null;
  /** Against the period before, as a share. Null hides it: nothing to compare with, or a number that is not compared. */
  change: number | null;
  /** True when a rise is good news, false when it is bad news, null when it is neither (ad spend). */
  upIsGood: boolean | null;
  /** The numbers behind this tile could not be read. */
  failed: boolean;
  /** On the two tiles built on ad spend: the first and the last day it is known for, each when that falls inside the period. Shown beside the name, and the number is for those days. */
  since: string | null;
  through: string | null;
}

export interface Overview {
  periods: Periods;
  /**
   * The first day ad spend is known for, when that is after the start of the
   * period, and the last one, when that is before its end (`spendReach`). Null
   * when it reaches that far. The two spend columns say it in their headings
   * and count the spend of those days.
   */
  spendSince: string | null;
  spendThrough: string | null;
  tiles: Tile[];
  /** Each of these is null when what it needs could not be read. */
  trend: Trend | null;
  table: {
    rows: ReportRow[];
    total: Metrics;
    /** Columns whose numbers could not be read, although the table could be built: the two built on ad spend. An empty cell there does not mean "none". */
    unread: ColumnKey[];
  } | null;
  wait: WaitChart | null;
  times: TimeGrid | null;
}

/** Which tables each tile's number is built from. */
const TILE_NEEDS: Record<ColumnKey, Array<keyof PeriodRows>> = {
  bookings: ['bookings'],
  showed: ['bookings'],
  bought: ['bookings'],
  showroom: ['bookings'],
  orders: ['orders'],
  online: ['orders'],
  signups: ['signups'],
  spend: ['spend'],
  cost: ['spend', 'bookings'],
};

const UP_IS_GOOD: Record<ColumnKey, boolean | null> = {
  bookings: true,
  showed: true,
  bought: true,
  showroom: true,
  orders: true,
  online: true,
  signups: true,
  spend: null,
  cost: false,
};

/**
 * Tiles that are not compared with the period before. These three are filled
 * in by staff after the visit, days or weeks after the booking was made. Most
 * bookings of the period on screen have not had their visit yet, while those of
 * the period before have, so a comparison would show a drop nearly every week
 * that is no drop at all.
 */
const NOT_COMPARED = new Set<ColumnKey>(['showed', 'bought', 'showroom']);

/**
 * A platform this many days behind the newest one is taken to be switched off,
 * not waiting for its next import. Two weeks: somebody who brings one
 * platform's file up to date does the others within that time.
 */
const STOPPED_AFTER_DAYS = 14;
/**
 * And when a bill (a mailer's, a radio spot's) is dated this many days after
 * the last line of every platform's file, the platforms have all stopped. A
 * month and not two weeks, because typing in a bill says less about whether the
 * platforms' files are up to date than importing one of them does.
 */
const ONLY_BILLS_AFTER_DAYS = 30;

/** How far the ad spend of a period is known, and whether it can be compared with the period before. */
export interface SpendReach {
  /** The day the first platform's file begins, when that is after the first day of the period. Null otherwise, and when there is nothing to go by. */
  since: string | null;
  /** The last day all spend is known for, when that is before the last day of the period. Null when the spend is complete, and when there is nothing to go by. */
  through: string | null;
  /** False when spend may be missing from either period. The two spend tiles then show no change. */
  comparable: boolean;
}

/** How far the imported spend of one platform reaches. */
interface PlatformReach {
  first: string;
  last: string;
  /** The first day of its file (`SpendCoverageRow.file_from`). Null when all it has are bills typed in by hand. */
  fileFrom: string | null;
  /** It has a line of spend in the period, and in the period before. */
  now: boolean;
  before: boolean;
  /**
   * Its last line in the two periods stands alone in its week. A platform's
   * file has a line for nearly every day. One line, or one a month, is a bill
   * typed in by hand.
   */
  bill: boolean;
}

/** Are these two days with spend of one platform so close together that they are from its file? */
function fromOneFile(a: string, b: string): boolean {
  return a !== b && Math.abs(daysBetween(a, b)) < BILLS_APART_DAYS;
}

type Coverage = ReadonlyArray<SpendCoverageRow>;

/**
 * What `spendReach` goes by: every platform on the list that has spend, in the
 * two periods or anywhere in the table. `start` is the first day of the two.
 */
function platformsWithSpend(current: AdSpendRow[], previous: AdSpendRow[], coverage: Coverage, start: string): PlatformReach[] {
  const inThePeriods = new Map<string, Set<string>>();
  const daysOf = (rows: AdSpendRow[]) => {
    const seen = new Set<string>();
    for (const row of rows) {
      const platform = spendPlatformOf(row.platform);
      seen.add(platform);
      inThePeriods.set(platform, (inThePeriods.get(platform) ?? new Set()).add(row.day));
    }
    return seen;
  };
  const now = daysOf(current);
  const before = daysOf(previous);
  const inTheTable = new Map<string, Pick<PlatformReach, 'first' | 'last' | 'fileFrom'> & { beforeLast: string | null | undefined }>();
  for (const row of coverage) {
    const platform = spendPlatformOf(row.platform);
    const known = inTheTable.get(platform);
    // Not told where its file begins, it is taken to have one from its first line on, unless that is its only one.
    const fileFrom = row.file_from === undefined ? (row.first_day < row.last_day ? row.first_day : null) : row.file_from;
    inTheTable.set(platform, {
      fileFrom: known?.fileFrom && !(fileFrom && fileFrom < known.fileFrom) ? known.fileFrom : fileFrom,
      first: known && known.first < row.first_day ? known.first : row.first_day,
      last: known && known.last > row.last_day ? known.last : row.last_day,
      beforeLast: known && known.last > row.last_day ? known.beforeLast : row.before_last_day,
    });
  }

  const out: PlatformReach[] = [];
  for (const platform of new Set([...inThePeriods.keys(), ...inTheTable.keys()])) {
    // A mailer's bill, a billboard, a radio spot: no platform's file, so there is no "up to" for it.
    if (isOtherPlatform(platform)) continue;
    const days = [...(inThePeriods.get(platform) ?? [])].sort();
    const newest = days.at(-1);
    const { first, last, fileFrom, beforeLast } = inTheTable.get(platform) ?? {
      first: days[0],
      last: days[days.length - 1],
      fileFrom: days.find((day, i) => i + 1 < days.length && fromOneFile(day, days[i + 1])) ?? null,
      beforeLast: null,
    };
    // The lines before `start` are not in the rows. A file that ends on the very
    // first day of the period before has one line there, and was taken for a
    // bill. So the table says which day of spend came before the last one. Not
    // told, it may have been the day before `start`. Nor are the lines after the
    // period: of a first import that holds yesterday and today, one is in view.
    const outOfView = beforeLast ?? (first < start ? addDays(start, -1) : undefined);
    const bill = newest !== undefined && ![...days, outOfView, last].some((day) => day !== undefined && fromOneFile(day, newest));
    out.push({ first, last, fileFrom, now: now.has(platform), before: before.has(platform), bill });
  }
  return out;
}

/**
 * How far the ad spend of the period is known.
 *
 * Ad spend is imported by hand from the platforms' files, so its newest days
 * are usually missing. Shown without a word, a week with two days of spend
 * read as a week that cost less than a third, its cost per booking fell with
 * it, and the page marked that drop in green as good news. With this day
 * (`through`):
 * - the Ad spend and Ad spend per booking tiles and the two spend columns say
 *   "through Dec 20" beside their names,
 * - every one of those numbers is the spend up to that day, and every cost per
 *   booking is that over the bookings made up to that day. The platforms need not
 *   stop on the same day. With Google in through yesterday and Meta a week
 *   behind, Google's newest week is left out until Meta's is in. Counted in,
 *   the date beside the amount was not true, and the two tiles beside each
 *   other were for different days, and
 * - neither tile is compared with the period before: part of a period against
 *   a whole one is no comparison.
 *
 * The day is the earliest "last day with spend" among the platforms that are
 * running: one platform imported through yesterday does not make up for another
 * that stops a week short. A platform does not count as running, and does not
 * hold the day back for the others, when
 * - it has no spend in the period and none in the period before,
 * - it stops more than two weeks before the newest one does
 *   (`STOPPED_AFTER_DAYS`), or
 * - its spend is a bill and not a file (`PlatformReach.bill`), while another
 *   platform has a file.
 * Without this, two days of a TikTok trial in March, or one bill from Nextdoor,
 * cut every number built on spend off at that day, although the platforms that
 * run were imported in full. And when bills are all that has come in for a
 * month (`ONLY_BILLS_AFTER_DAYS`), no platform is running: Google switched off
 * in May does not hide what December's mailer cost.
 *
 * A platform with spend in the period before and none in this one is still
 * running until its two weeks are over. The day is then before the period, and
 * no spend and no cost per booking is shown. Left out, a week that was waiting
 * for Meta's file read as one that had cost only what Google did. The price: a
 * platform that really was switched off takes the cost per booking off the
 * 7-day view until those two weeks have passed.
 *
 * With no spend in the period at all, the newest day any platform reaches says
 * how old the import is. That day is before the period, so there is nothing to
 * cut off at it. It is not given when the period holds a bill of another kind,
 * such as a mailer's, and no platform is running: that spend is known, and so
 * is its cost per booking.
 *
 * The other end can be short too. Spend is only known from the first import
 * on. With that partway through the period, two months of spend were divided by
 * a year of bookings. So the day the first platform's file begins is given as
 * `since`, when it is after the start of the period, and does there what
 * `through` does at the end: the names say "from Oct 24", and the spend and the
 * bookings of a cost per booking are those from that day on. The earliest of
 * all platforms, so one whose ads began later cuts nothing off.
 *
 * A bill typed in by hand is no beginning, whoever sent it: a mailer's, or
 * Nextdoor's for June. Taken for one, Nextdoor's bill hid that Google's file
 * only begins in October, and on its own it cut twelve months down to the one
 * day it was dated. So with nothing but bills there is no such day. Nor when
 * the first file begins after the period, with today: what the period holds is
 * then all bills.
 *
 * And with the first import partway through the period before, a steady shop
 * read "cost per booking up 200%", in red. So the two tiles are compared only
 * when the spend of every running platform goes back to the start of the period
 * before. For a platform whose ads began later that hides a real rise for a
 * while; from the rows alone it looks the same as one whose import begins there.
 *
 * `coverage` is how far each platform's spend reaches in the whole table
 * (`spendCoverage` in lib/spend-queries.ts). Without it, the rows of the two
 * periods are all there is to go by.
 */
export function spendReach(
  periods: Pick<Periods, 'from' | 'to' | 'prevFrom'>,
  current: AdSpendRow[] | null,
  previous: AdSpendRow[] | null,
  coverage?: Coverage | null
): SpendReach {
  if (!current) return { since: null, through: null, comparable: false };
  // Spend after the period is of no matter here: a platform that reaches its end is complete, and none is "behind" a day past it.
  const upTo = (day: string) => (day < periods.to ? day : periods.to);
  const platforms = platformsWithSpend(current, previous ?? [], coverage ?? [], periods.prevFrom).map((p) => ({ ...p, last: upTo(p.last) }));
  const newestOf = (list: PlatformReach[]) => list.map((p) => p.last).sort().at(-1);
  const shortOfTheEnd = (day: string | undefined) => (day && day < periods.to ? day : null);
  const began = platforms.flatMap((p) => p.fileFrom ?? []).sort().at(0);
  const since = began && began > periods.from && began <= periods.to ? began : null;

  const here = platforms.filter((p) => p.now);
  const files = here.filter((p) => !p.bill);
  const imported = files.length ? files : here;
  const newest = newestOf(imported) ?? periods.to;
  const upToDate = (p: PlatformReach) => daysBetween(p.last, newest) <= STOPPED_AFTER_DAYS;
  // In the period before, not in this one, and not for long: still running, and waiting for its next import.
  const waiting = platforms.filter((p) => p.before && !p.now && !p.bill && upToDate(p));
  if (!current.length || (!here.length && !waiting.length)) {
    // No platform's spend in the period. Any rows there are bills of another kind.
    return { since, through: current.length ? null : shortOfTheEnd(newestOf(platforms)), comparable: !platforms.some((p) => p.before) };
  }

  const running = [...imported.filter(upToDate), ...waiting];
  const bills = current.filter((row) => isOtherPlatform(spendPlatformOf(row.platform))).map((row) => row.day);
  const lastBill = [...bills, ...here.filter((p) => p.bill).map((p) => p.last)].sort().at(-1);
  const onlyBillsSince = lastBill !== undefined && daysBetween(newest, lastBill) > ONLY_BILLS_AFTER_DAYS;
  const through = onlyBillsSince ? null : shortOfTheEnd(running.map((p) => p.last).sort()[0]);
  return {
    // With bills alone to go by, `through` is the day of one, and that can be before the first file begins. No day is then in both.
    since: since && through && since > through ? null : since,
    through,
    comparable: !waiting.length && running.every((p) => (p.fileFrom ?? p.first) <= periods.prevFrom),
  };
}

/**
 * Everything the overview shows, from the rows of the period and of the period
 * before it. A part that could not be read takes down only the tiles and
 * sections built from it. `coverage` is how far each platform's imported spend
 * reaches (see `spendReach`).
 */
export function buildOverview(
  current: PeriodRows,
  previous: PeriodRows | null,
  params: Pick<ReportParams, 'credit' | 'by' | 'sort' | 'dir'>,
  periods: Periods,
  coverage?: Coverage | null
): Overview {
  const convs = toConversions(current);
  const { since, through, comparable: spendComparable } = spendReach(periods, current.spend, previous?.spend ?? null, coverage);
  const known: SpendDays = { since, through };
  const now = totals(convs, current.spend && spendBook(current.spend, known).totalCents, known);
  const before = previous ? totals(toConversions(previous), previous.spend && spendBook(previous.spend).totalCents) : null;

  const tiles: Tile[] = COLUMNS.map((col) => {
    const needs = TILE_NEEDS[col.key];
    const failed = needs.some((part) => current[part] === null);
    const onSpend = SPEND_COLUMNS.includes(col.key);
    const comparable =
      !failed &&
      !NOT_COMPARED.has(col.key) &&
      // Part of a period's spend against the whole of another is no comparison, whichever of the two is short.
      !(onSpend && (since || through || !spendComparable)) &&
      previous !== null &&
      needs.every((part) => previous[part] !== null);
    return {
      key: col.key,
      label: TILE_LABELS[col.key] ?? col.label,
      money: col.money,
      value: failed ? null : now[col.key],
      change: comparable && before ? change(now[col.key], before[col.key]) : null,
      upIsGood: UP_IS_GOOD[col.key],
      failed,
      since: onSpend && !failed ? since : null,
      through: onSpend && !failed ? through : null,
    };
  });

  const conversionsRead = current.bookings !== null && current.orders !== null && current.signups !== null;
  return {
    periods,
    spendSince: since,
    spendThrough: through,
    tiles,
    trend: current.bookings && current.orders ? trendSeries(convs, periods.from, periods.to) : null,
    table: conversionsRead
      ? {
          rows: sortRows(groupRows(convs, current.spend, { ...params, ...known }), params.sort, params.dir),
          total: now,
          unread: current.spend === null ? ['spend', 'cost'] : [],
        }
      : null,
    wait: current.bookings ? daysToBook(convs) : null,
    times: current.bookings ? bookingTimes(convs) : null,
  };
}

// ── Showing a number ────────────────────────────────────────────────────────

/** Cents as whole dollars: 123456 is "$1,235". */
export function fmtMoney(cents: number): string {
  return (cents / 100).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  });
}

/** A count. A shared booking can be a part of one ("2.5"), so one decimal is kept when there is one. */
export function fmtCount(n: number): string {
  const rounded = Math.round(n * 10) / 10;
  return rounded.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(rounded) ? 0 : 1, maximumFractionDigits: 1 });
}

/** A change as people say it: "25%", "8%". The direction is shown by the arrow next to it. */
export function fmtChange(share: number): string {
  const percent = Math.abs(share) * 100;
  if (percent >= 1000) return 'over 999%';
  if (percent > 0 && percent < 1) return 'under 1%';
  return `${Math.round(percent)}%`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Dec 3" from "2026-12-03". With `year`, "Dec 3, 2026". With `weekday`, "Thu, Dec 3". */
export function fmtDay(day: string, opts: { year?: boolean; weekday?: boolean } = {}): string {
  const [y, m, d] = day.split('-').map(Number);
  if (!y || !m || !d) return day;
  const base = `${MONTHS[m - 1]} ${d}${opts.year ? `, ${y}` : ''}`;
  return opts.weekday ? `${DAY_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}, ${base}` : base;
}

/**
 * A run of days: "Nov 27 to Dec 3", and with `year` "Nov 27 to Dec 3, 2026".
 * With `short`, as it fits under a chart: "Nov 27–Dec 3", or "Dec 1–7" inside
 * one month. A single day is written as that day.
 */
export function fmtSpan(from: string, to: string, opts: { year?: boolean; short?: boolean } = {}): string {
  if (from === to) return fmtDay(to, { year: opts.year });
  if (opts.short) {
    const sameMonth = from.slice(0, 7) === to.slice(0, 7);
    return `${fmtDay(from)}–${sameMonth ? Number(to.slice(8, 10)) : fmtDay(to)}`;
  }
  const twoYears = from.slice(0, 4) !== to.slice(0, 4);
  return `${fmtDay(from, { year: opts.year && twoYears })} to ${fmtDay(to, { year: opts.year })}`;
}

/**
 * The days ad spend is known for, as they stand beside "Ad spend": "through Dec
 * 20" while the newest are still to be imported, "from Oct 24" when the first
 * import begins partway through the period, "Oct 24 to Dec 20" for both. `end`
 * is the last day of the period: a day in another year than that carries its
 * year, and two of them carry it once, to fit over a column. Nothing when the
 * spend is complete.
 */
export function fmtSpendDays({ since, through }: SpendDays, end: string): string | undefined {
  const yearOf = (day: string) => day.slice(0, 4);
  const written = (day: string) => fmtDay(day, { year: yearOf(day) !== yearOf(end) });
  if (since && through) {
    return yearOf(since) === yearOf(through)
      ? fmtSpan(since, through, { year: yearOf(since) !== yearOf(end) })
      : `${written(since)} to ${written(through)}`;
  }
  if (since) return `from ${written(since)}`;
  return through ? `through ${written(through)}` : undefined;
}

/** An hour of the day as a clock shows it: 0 is "12 AM", 13 is "1 PM". */
export function fmtHour(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  return `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;
}
