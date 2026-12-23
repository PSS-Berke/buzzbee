// Made-up bookings, orders, signups and ad spend for the marketing overview's
// "Sample data" mode (/admin/marketing?demo=1, never on the live site).
//
// It exists so the page can be looked at, and its layout checked, on a laptop
// or a preview that has no database. The rows have the exact shape the real
// queries return and go through the same sums (lib/marketing-report-math.ts),
// so what the sample shows is what real rows would look like.
//
// Nothing here is random from one visit to the next: each day's rows are worked
// out from how many days ago it was, so the page looks the same every time it
// is opened. No name, address or real id appears anywhere.

import type { Touch } from './attribution';
import { creditPath } from './attribution-models';
import { channelGroup, channelLabel } from './channels';
import type { AdSpendRow } from './marketing-db';
import { addDays, showroomTime, type PeriodRows, type Periods } from './marketing-report-math';
import type {
  BookingReportRow,
  OrderReportRow,
  OriginColumns,
  SignupReportRow,
} from './marketing-report-queries';

/** A small repeatable number generator: the same seed always gives the same run of numbers from 0 up to 1. */
function numbers(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Weighted<T> = ReadonlyArray<readonly [number, T]>;

function pick<T>(next: () => number, options: Weighted<T>): T {
  const total = options.reduce((sum, [w]) => sum + w, 0);
  let at = next() * total;
  for (const [w, value] of options) {
    at -= w;
    if (at < 0) return value;
  }
  return options[options.length - 1][1];
}

const between = (next: () => number, low: number, high: number) => Math.round(low + next() * (high - low));

// ── Where the made-up visitors come from ────────────────────────────────────

const SEARCH_AD: Touch = {
  utm_source: 'google',
  utm_medium: 'cpc',
  utm_campaign: 'mattress-store-search',
  utm_id: '21334455667',
  utm_content: 'showroom-visit',
};
const BRAND_AD: Touch = {
  utm_source: 'google',
  utm_medium: 'cpc',
  utm_campaign: 'busby-brand',
  utm_id: '21334455668',
  utm_term: 'busby mattress',
  utm_content: 'brand',
  landing: '/',
};
const SOCIAL_AD: Touch = {
  utm_source: 'instagram',
  utm_medium: 'paid_social',
  utm_campaign: 'spring-sale-video',
  campaign_id: '120210000000001',
};
const RETARGETING_AD: Touch = {
  utm_source: 'facebook',
  utm_medium: 'paid_social',
  utm_campaign: 'retargeting-visitors',
  campaign_id: '120210000000002',
  utm_content: 'come-back-carousel',
  ad_id: '120210000000921',
  landing: '/appointment',
};

/** One kind of arrival and how often it happens. Each call may fill in a keyword, an ad or a landing page. */
const ARRIVALS: Weighted<(next: () => number) => Touch> = [
  [
    26,
    (next) => ({
      ...SEARCH_AD,
      utm_term: pick(next, [
        [5, 'mattress store near me'],
        [3, 'best hybrid mattress'],
        [2, 'mattress showroom elmhurst'],
      ]),
      landing: pick(next, [
        [3, '/sale-booking'],
        [2, '/appointment'],
      ]),
    }),
  ],
  [8, () => BRAND_AD],
  [
    20,
    (next) => ({
      ...SOCIAL_AD,
      ...pick(next, [
        [3, { utm_content: 'couple-video-15s', ad_id: '120210000000911' }],
        [2, { utm_content: 'studio-carousel', ad_id: '120210000000912' }],
      ]),
      landing: pick(next, [
        [3, '/sale-booking'],
        [1, '/studio-go'],
      ]),
    }),
  ],
  [6, () => RETARGETING_AD],
  [
    16,
    (next) => ({
      referrer: 'https://www.google.com/',
      landing: pick(next, [
        [3, '/'],
        [2, '/shop/mattresses'],
        [1, '/products/dream'],
      ]),
    }),
  ],
  [8, () => ({ landing: '/' })],
  [5, () => ({ utm_source: 'instagram', utm_medium: 'social', landing: '/linkinbio' })],
  [3, () => ({ referrer: 'https://chatgpt.com/', landing: '/compare' })],
  [4, () => ({ utm_source: 'mailer', utm_medium: 'direct_mail', utm_campaign: 'spring-mailer', landing: '/sale-booking' })],
  [3, () => ({ referrer: 'https://www.yelp.com/', landing: '/locations/elmhurst' })],
];

const OWN_EMAIL: Touch = {
  utm_source: 'busby',
  utm_medium: 'email',
  utm_campaign: 'sleep-guide',
  landing: '/appointment',
  owned: true,
};

/** How many days before the booking the first visit was. */
const WAITS: Weighted<readonly [number, number]> = [
  [45, [0, 0]],
  [15, [1, 1]],
  [12, [2, 3]],
  [12, [4, 7]],
  [8, [8, 14]],
  [5, [15, 30]],
  [3, [31, 60]],
];

/** Bookings by the hour they are made: lunch breaks and evenings are busiest. */
const HOURS: Weighted<number> = [
  [1, 7],
  [2, 8],
  [4, 9],
  [5, 10],
  [6, 11],
  [9, 12],
  [7, 13],
  [5, 14],
  [4, 15],
  [4, 16],
  [5, 17],
  [6, 18],
  [8, 19],
  [10, 20],
  [8, 21],
  [4, 22],
  [2, 23],
];

/** The moment that is `hour`:`minute` on the showroom's clock on `day`, whichever of its two offsets from UTC is in force. */
function showroomMoment(day: string, hour: number, minute: number): string {
  const [y, m, d] = day.split('-').map(Number);
  for (const offset of [5, 6]) {
    const at = new Date(Date.UTC(y, m - 1, d, hour + offset, minute));
    const local = showroomTime(at);
    if (local?.day === day && local.hour === hour) return at.toISOString().replace('.000Z', 'Z');
  }
  // An hour the clocks skip in spring: the hour after it is close enough for a sample.
  return new Date(Date.UTC(y, m - 1, d, hour + 6, minute)).toISOString().replace('.000Z', 'Z');
}

/** A visitor's arrivals, oldest first, ending on `day`. */
function samplePath(next: () => number, day: string, hour: number): Touch[] {
  const [low, high] = pick(next, WAITS);
  const wait = between(next, low, high);
  const first: Touch = { ...pick(next, ARRIVALS)(next), at: showroomMoment(addDays(day, -wait), between(next, 8, 22), 12) };
  if (wait === 0) return [{ ...first, at: showroomMoment(day, Math.max(0, hour - 1), 5) }];
  const path = [first];
  // Some come back through the sleep guide email, most by a bookmark or another ad.
  if (wait > 2 && next() < 0.3) path.push({ ...OWN_EMAIL, at: showroomMoment(addDays(day, -1), 9, 40) });
  const back = next();
  if (back < 0.4) path.push({ landing: '/appointment', at: showroomMoment(day, Math.max(0, hour - 1), 20) });
  else if (back < 0.7) path.push({ ...pick(next, ARRIVALS)(next), at: showroomMoment(day, Math.max(0, hour - 1), 20) });
  return path;
}

const DEVICES: Weighted<string> = [
  [62, 'phone'],
  [30, 'desktop'],
  [8, 'tablet'],
];
const REGIONS: Weighted<string> = [
  [86, 'US-IL'],
  [5, 'US-IN'],
  [4, 'US-WI'],
  [2, 'US-MI'],
  [2, 'US-TX'],
  [1, 'CA-ON'],
];
const BOOKING_PAGES: Weighted<string> = [
  [40, '/appointment'],
  [25, '/sale-booking'],
  [15, '/'],
  [8, '/book-a-fitting'],
  [7, '/virtual-consultation'],
  [5, '/senior-booking'],
];

const NO_RECORD: OriginColumns = {
  tracked: false,
  internal: false,
  channel_group: null,
  channel: null,
  utm_source: null,
  utm_medium: null,
  utm_campaign: null,
  utm_content: null,
  utm_term: null,
  utm_id: null,
  campaign_id: null,
  ad_id: null,
  referrer: null,
  landing: null,
  page: null,
  device: null,
  region: null,
  touches: [],
};

/** The tracking record the site would have saved for a visitor with this path. */
function record(next: () => number, path: Touch[], page: string): OriginColumns {
  // The saved columns hold the latest arrival that was not direct and not our own link, as the site saves them.
  const credited = path[creditPath(path, 'last')[0]?.index ?? 0];
  return {
    tracked: true,
    internal: false,
    channel_group: channelGroup(credited),
    channel: channelLabel(credited),
    utm_source: credited.utm_source ?? null,
    utm_medium: credited.utm_medium ?? null,
    utm_campaign: credited.utm_campaign ?? null,
    utm_content: credited.utm_content ?? null,
    utm_term: credited.utm_term ?? null,
    utm_id: credited.utm_id ?? null,
    campaign_id: credited.campaign_id ?? null,
    ad_id: credited.ad_id ?? null,
    referrer: credited.referrer ?? null,
    landing: credited.landing ?? null,
    page,
    device: pick(next, DEVICES),
    region: pick(next, REGIONS),
    touches: path,
  };
}

// ── One made-up day ─────────────────────────────────────────────────────────

/** Weekends are the busy days for mattress shopping. Monday first. */
const BOOKINGS_BY_WEEKDAY = [1.1, 0.9, 1.0, 1.2, 1.4, 2.3, 2.0];

interface SampleDay {
  bookings: BookingReportRow[];
  orders: OrderReportRow[];
  signups: SignupReportRow[];
  spend: AdSpendRow[];
}

function howMany(next: () => number, rate: number): number {
  const whole = Math.floor(rate);
  return Math.max(0, whole + (next() < rate - whole ? 1 : 0) + (next() < 0.18 ? 1 : 0) - (next() < 0.22 ? 1 : 0));
}

/**
 * How many of the newest days have no ad spend yet. Spend is imported by hand
 * and always runs a little behind, so the sample does too: the page then shows
 * "through" a day beside its spend, as the real one does most mornings.
 */
export const SPEND_DAYS_BEHIND = 2;
/**
 * How many days back the sample's first import reaches. Ad spend is known from
 * the first file on and not before, so on the longest range the page also shows
 * from which day, as the real one does for its first year.
 */
export const SPEND_DAYS_IMPORTED = 300;

/** Everything that "happened" on the day `daysAgo` days before `lastDay`, the last day of the period on screen. */
function sampleDay(lastDay: string, daysAgo: number): SampleDay {
  const day = addDays(lastDay, -daysAgo);
  // Multiplying by a large odd number scatters neighbouring days across the
  // generator's whole range. Seeds one apart would give days that look alike.
  const next = numbers(Math.imul(daysAgo + 1, 0x9e3779b1));
  const weekday = showroomTime(showroomMoment(day, 12, 0))?.weekday ?? 0;
  const out: SampleDay = { bookings: [], orders: [], signups: [], spend: [] };

  // Some rows are fixed by the calendar, not by chance, so that even the
  // shortest range on the page has something on every tile and one of each
  // special row in the table: a showroom sale every fourth day, an online order
  // every fifth, and once a week each a booking typed in by staff and a booking
  // with no tracking record.
  const fixed: Array<'sale' | 'staff' | 'no record'> = [];
  if (daysAgo % 4 === 2) fixed.push('sale');
  if (daysAgo % 7 === 3) fixed.push('staff');
  if (daysAgo % 7 === 5) fixed.push('no record');
  const sureOrder = daysAgo % 5 === 1;

  const bookings = Math.max(fixed.length, howMany(next, BOOKINGS_BY_WEEKDAY[weekday]));
  for (let i = 0; i < bookings; i++) {
    const hour = pick(next, HOURS);
    const at = showroomMoment(day, hour, between(next, 0, 59));
    const sure = fixed[i] === 'sale';
    const kind = sure ? 1 : fixed[i] === 'no record' ? 0 : fixed[i] === 'staff' ? 0.1 : next();
    const origin: OriginColumns =
      kind < 0.07
        ? NO_RECORD
        : kind < 0.12
          ? { ...NO_RECORD, tracked: true, internal: true, channel_group: 'Direct', page: '/appointment', device: 'desktop', region: 'US-IL' }
          : record(next, samplePath(next, day, hour), pick(next, BOOKING_PAGES));
    // Staff mark what happened a few days after the visit, so the newest bookings have no outcome yet.
    const result = sure ? 0 : daysAgo < 4 ? 1 : next();
    const sold = result < 0.24;
    out.bookings.push({
      ...origin,
      id: 100_000 - daysAgo * 10 - i,
      day,
      at,
      outcome: sold ? 'sold' : result < 0.62 ? 'showed' : result < 0.74 ? 'no_show' : result < 0.8 ? 'cancelled' : null,
      sale_cents: sold ? between(next, 1200, 4200) * 100 : null,
      paid_via: sold ? (sure || next() < 0.88 ? 'showroom' : 'website') : null,
    });
  }

  const orders = Math.max(sureOrder ? 1 : 0, howMany(next, 0.3));
  for (let i = 0; i < orders; i++) {
    const hour = pick(next, HOURS);
    const subtotal = between(next, 399, 2299) * 100;
    const discount = next() < 0.35 ? Math.round(subtotal * 0.1) : 0;
    // What the customer paid: the goods and the sales tax on them.
    const total = Math.round((subtotal - discount) * 1.1);
    const refund = sureOrder && i === 0 ? 1 : next();
    out.orders.push({
      ...(next() < 0.1 ? { ...NO_RECORD, channel: 'Google ad' } : record(next, samplePath(next, day, hour), '/checkout')),
      order_number: `BB-SAMPLE-${daysAgo}-${i}`,
      day,
      at: showroomMoment(day, hour, between(next, 0, 59)),
      subtotal_cents: subtotal,
      discount_cents: discount,
      total_cents: total,
      // A full refund, or $100 of the goods with its tax.
      refunded_cents: refund < 0.05 ? total : refund < 0.1 ? 11_000 : 0,
    });
  }

  const signups = howMany(next, 1.5);
  for (let i = 0; i < signups; i++) {
    const hour = pick(next, HOURS);
    out.signups.push({
      ...(next() < 0.12
        ? NO_RECORD
        : record(next, samplePath(next, day, hour), pick(next, [[3, '/sleep-guide'], [2, '/'], [1, '/quiz']]))),
      id: 500_000 - daysAgo * 10 - i,
      day,
      at: showroomMoment(day, hour, between(next, 0, 59)),
    });
  }

  const spend = (platform: string, key: string, campaign: string, low: number, high: number) => {
    const cost = between(next, low, high);
    const clicks = Math.round(cost / between(next, 140, 260));
    out.spend.push({ day, platform, campaign_key: key, campaign, cost_cents: cost, clicks, impressions: clicks * between(next, 18, 40) });
  };
  // The newest days are not "imported" yet, and the oldest never were.
  if (daysAgo >= SPEND_DAYS_BEHIND && daysAgo < SPEND_DAYS_IMPORTED) {
    spend('google', '21334455667', 'Mattress Store Search', 3600, 6400);
    spend('google', '21334455668', 'Busby Brand', 500, 1100);
    spend('meta', '120210000000001', 'Spring Sale Video', 2400, 4800);
    spend('meta', '120210000000002', 'Retargeting Visitors', 500, 1400);
    // A campaign that was paid for and brought no tracked visit, as every ad account has.
    if (daysAgo % 3 === 0) spend('meta', '120210000000003', 'Video Views Test', 300, 800);
  }

  return out;
}

/** The sample for the period on screen and for the equally long period before it. */
export function sampleRows(periods: Periods): { current: PeriodRows; previous: PeriodRows } {
  const empty = (): PeriodRows & SampleDay => ({ bookings: [], orders: [], signups: [], spend: [] });
  const current = empty();
  const previous = empty();
  for (let daysAgo = 0; daysAgo < periods.days * 2; daysAgo++) {
    const made = sampleDay(periods.to, daysAgo);
    const into = daysAgo < periods.days ? current : previous;
    into.bookings.push(...made.bookings);
    into.orders.push(...made.orders);
    into.signups.push(...made.signups);
    into.spend.push(...made.spend);
  }
  return { current, previous };
}
