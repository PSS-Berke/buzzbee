import { withoutClickIds, type Touch } from '../lib/attribution';
import type { AdSpendRow, TrackingContextInput } from '../lib/marketing-db';
import {
  COLUMNS,
  CREDITS,
  DEFAULT_PARAMS,
  DIMENSIONS,
  RANGES,
  STAFF,
  UNKNOWN,
  WAIT_BUCKETS,
  WAIT_COUNTED_FROM,
  WAIT_DESCRIBED_AS,
  WAIT_TABLE_HEAD,
  adPlatform,
  addDays,
  addMonths,
  bookingTimes,
  buildOverview,
  campaignKey,
  change,
  costPerBooking,
  creditsFor,
  dailySeries,
  daysBetween,
  daysIn,
  daysToBook,
  fmtChange,
  fmtCount,
  fmtDay,
  fmtHour,
  fmtMoney,
  fmtSpan,
  groupFromChannelName,
  groupLabel,
  groupRows,
  onlineSaleCents,
  parseReportParams,
  platformLabel,
  platformName,
  reportHref,
  reportPeriods,
  showroomDay,
  showroomTime,
  sortRows,
  spendBook,
  spendSplitsBy,
  splitCents,
  stateLabel,
  toConversions,
  totals,
  trendGrain,
  trendSeries,
  type Conversion,
  type Metrics,
  type PeriodRows,
  type ReportParams,
  type ReportRow,
} from '../lib/marketing-report-math';
import {
  MAX_REPORT_ROWS,
  TooManyRows,
  bookingRows,
  conversionRows,
  orderRows,
  signupRows,
  spendRows,
  type BookingReportRow,
  type OrderReportRow,
  type OriginColumns,
  type SignupReportRow,
} from '../lib/marketing-report-queries';
import { sampleRows } from '../lib/marketing-report-sample';
import { insertContext } from '../lib/marketing-queries';
import { test, expect, expectNoSevereViolations, ADMIN, LOCAL, hydrated } from './helpers';
import { makeTestDb, type TestDb } from './pg';

/**
 * The marketing overview (/admin/marketing), in three parts:
 * 1. every sum and rule behind its numbers (lib/marketing-report-math.ts), with plain values;
 * 2. its SQL (lib/marketing-report-queries.ts), run on a real Postgres inside the
 *    test against a small made-up week, and the numbers checked end to end;
 * 3. the screen itself: with the sample, with no database, and for accessibility.
 *
 * Run with: npm run build && npm run test:tracking
 */

// ── One made-up week, used by parts 1 and 2 ─────────────────────────────────
// The period is Nov 27 to Dec 3, 2026 (showroom days). Chicago is 6 hours
// behind UTC that week, so 05:30 UTC on Dec 4 is 11:30 at night on Dec 3.

const FROM = '2026-11-27';
const TO = '2026-12-03';
const PREV_FROM = '2026-11-20';
const PREV_TO = '2026-11-26';

const googleAd: Touch = {
  gclid: 'click-g-1',
  utm_source: 'google',
  utm_medium: 'cpc',
  utm_campaign: 'mattress-store-search',
  utm_id: '21334455667',
  utm_term: 'mattress store near me',
  utm_content: 'showroom-visit',
  landing: '/sale-booking',
  at: '2026-11-28T15:00:00.000Z',
};
const instagramAd: Touch = {
  fbclid: 'click-f-1',
  utm_source: 'ig',
  utm_medium: 'paid',
  utm_campaign: 'Spring Sale Video',
  campaign_id: '120210000000001',
  utm_content: 'couple-video',
  ad_id: '911',
  landing: '/studio-go',
  at: '2026-12-02T14:00:00.000Z',
};
const googleSearch: Touch = { referrer: 'https://www.google.com/', landing: '/', at: '2026-12-02T15:30:00.000Z' };
const bookmark: Touch = { landing: '/appointment', at: '2026-12-04T05:00:00.000Z' };
const ownEmail: Touch = {
  utm_source: 'busby',
  utm_medium: 'email',
  utm_campaign: 'sleep-guide',
  landing: '/appointment',
  owned: true,
  at: '2026-12-03T20:00:00.000Z',
};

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

/** A tracking record as the site saves it: the columns describe the credited arrival, `touches` is the whole path. */
function record(credited: Touch, group: string, channel: string, rest: Partial<OriginColumns>): OriginColumns {
  return {
    ...NO_RECORD,
    tracked: true,
    channel_group: group,
    channel,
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
    ...rest,
  };
}

const NO_OUTCOME = { outcome: null, sale_cents: null, paid_via: null } as const;

// Ids are filled in by the database in part 2. Part 1 never reads them.
const BOOKINGS: BookingReportRow[] = [
  {
    // Found through a Google ad, came back by a bookmark and booked at 11:30 at night. Bought in the showroom.
    ...record(googleAd, 'Paid Search', 'Google ad', {
      touches: [googleAd, bookmark],
      page: '/sale-booking',
      device: 'phone',
      region: 'US-IL',
    }),
    id: 1,
    day: '2026-12-03',
    at: '2026-12-04T05:30:00Z',
    outcome: 'sold',
    sale_cents: 250_000,
    paid_via: 'showroom',
  },
  {
    // An Instagram ad first, a Google search later the same morning. Showed up.
    ...record(googleSearch, 'Organic Search', 'Google search (not an ad)', {
      touches: [instagramAd, googleSearch],
      page: '/appointment',
      device: 'desktop',
      region: 'US-IN',
    }),
    id: 2,
    day: '2026-12-02',
    at: '2026-12-02T16:00:00Z',
    outcome: 'showed',
    sale_cents: null,
    paid_via: null,
  },
  // No tracking record at all.
  { ...NO_RECORD, id: 3, day: '2026-12-01', at: '2026-12-01T18:00:00Z', ...NO_OUTCOME },
  {
    // Typed in by staff. The customer later paid on the website, so it is not a showroom sale.
    ...NO_RECORD,
    tracked: true,
    internal: true,
    channel_group: 'Direct',
    channel: 'Direct visit, typed the address or a bookmark',
    page: '/appointment',
    device: 'desktop',
    region: 'US-IL',
    id: 4,
    day: '2026-12-02',
    at: '2026-12-02T21:00:00Z',
    outcome: 'sold',
    sale_cents: 100_000,
    paid_via: 'website',
  },
  {
    // A record with no list of arrivals: it counts to what was saved. The campaign is known by name only.
    ...record({ utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'Mattress Store Search' }, 'Paid Search', 'Google ad', {
      device: 'phone',
      region: 'CA-ON',
    }),
    id: 5,
    day: '2026-12-01',
    at: '2026-12-01T15:00:00Z',
    outcome: 'no_show',
    sale_cents: null,
    paid_via: null,
  },
];

const ORDERS: OrderReportRow[] = [
  {
    // An Instagram ad, then our own email. The email never takes the credit.
    ...record(instagramAd, 'Paid Social', 'Instagram ad', {
      touches: [instagramAd, ownEmail],
      page: '/checkout',
      device: 'phone',
      region: 'US-IL',
    }),
    order_number: 'BB-261203-AAAAAA',
    day: '2026-12-03',
    at: '2026-12-04T02:00:00Z',
    // $900 of goods after the discount, and $90 of tax. $50 of the goods went back, with its $5 of tax.
    subtotal_cents: 100_000,
    discount_cents: 10_000,
    total_cents: 99_000,
    refunded_cents: 5_500,
  },
  {
    // No tracking record: what the order itself kept is used. Refunded in full, tax included.
    ...NO_RECORD,
    channel: 'Google ad',
    order_number: 'BB-261201-BBBBBB',
    day: '2026-12-01',
    at: '2026-12-01T20:00:00Z',
    subtotal_cents: 50_000,
    discount_cents: 0,
    total_cents: 55_000,
    refunded_cents: 55_000,
  },
];

const SIGNUPS: SignupReportRow[] = [
  {
    ...record(googleSearch, 'Organic Search', 'Google search (not an ad)', { touches: [googleSearch], page: '/sleep-guide' }),
    id: 1,
    day: '2026-12-02',
    at: '2026-12-02T15:40:00Z',
  },
  // No record, but the signup kept its own ad tags.
  { ...NO_RECORD, utm_source: 'newsletter', utm_medium: 'email', id: 2, day: '2026-11-30', at: '2026-11-30T17:00:00Z' },
  // No record and no tags.
  { ...NO_RECORD, id: 3, day: '2026-11-29', at: '2026-11-29T17:00:00Z' },
];

const spendLine = (day: string, platform: string, key: string, campaign: string | null, cents: number): AdSpendRow => ({
  day,
  platform,
  campaign_key: key,
  campaign,
  cost_cents: cents,
  clicks: Math.round(cents / 200),
  impressions: cents,
});

const SPEND: AdSpendRow[] = [
  spendLine('2026-12-01', 'google', '21334455667', 'Mattress Store Search', 4_000),
  spendLine('2026-12-02', 'google', '21334455667', 'Mattress Store Search', 4_000),
  spendLine('2026-12-03', 'google', '21334455667', 'Mattress Store Search', 4_000),
  spendLine('2026-12-02', 'meta', '120210000000001', 'Spring Sale Video', 3_000),
  spendLine('2026-12-03', 'meta', '120210000000001', 'Spring Sale Video', 3_000),
  // Paid for, and nobody arrived through it. Listed by name, with no id.
  spendLine('2026-12-03', 'meta', 'video views test', 'Video Views Test', 1_000),
];

const WEEK: PeriodRows = { bookings: BOOKINGS, orders: ORDERS, signups: SIGNUPS, spend: SPEND };

// The week before: one booking that showed up, and $80 of Google spend.
const PREV_BOOKINGS: BookingReportRow[] = [
  {
    ...record(googleAd, 'Paid Search', 'Google ad', { page: '/appointment', device: 'phone', region: 'US-IL' }),
    id: 6,
    day: '2026-11-26',
    at: '2026-11-26T18:00:00Z',
    outcome: 'showed',
    sale_cents: null,
    paid_via: null,
  },
];
const PREV_SPEND: AdSpendRow[] = [spendLine('2026-11-25', 'google', '21334455667', 'Mattress Store Search', 8_000)];
const WEEK_BEFORE: PeriodRows = { bookings: PREV_BOOKINGS, orders: [], signups: [], spend: PREV_SPEND };

const PERIODS = { from: FROM, to: TO, prevFrom: PREV_FROM, prevTo: PREV_TO, days: 7 };

const row = (rows: ReportRow[], label: string) => rows.find((r) => r.label === label);
const numbers = (m: Metrics | undefined) =>
  m && {
    bookings: m.bookings,
    showed: m.showed,
    bought: m.bought,
    showroom: m.showroom,
    orders: m.orders,
    online: m.online,
    signups: m.signups,
    spend: m.spend,
    cost: m.cost,
  };
const none = { bookings: 0, showed: 0, bought: 0, showroom: 0, orders: 0, online: 0, signups: 0, spend: null, cost: null };

/** What the week adds up to, whoever gets the credit. Used by part 1 and, after the SQL has run, by part 2. */
const WEEK_TOTALS = {
  bookings: 5,
  showed: 3,
  bought: 2,
  showroom: 250_000,
  orders: 2,
  online: 85_000,
  signups: 3,
  spend: 19_000,
  cost: 3_800,
};

/** The three tiles that never show a change: what staff enter after the visit. */
const NOT_COMPARED = ['showed', 'bought', 'showroom'];

/** The table by channel under "Last ad or link". */
function expectChannelTable(rows: ReportRow[]) {
  expect(rows.map((r) => r.label).sort()).toEqual(
    ['Email', 'Entered by staff', 'Organic Search', 'Paid Search', 'Paid Social', 'Unknown'].sort()
  );
  // The Google ad booking, the one saved as Paid Search, and the refunded Google ad order.
  expect(numbers(row(rows, 'Paid Search'))).toEqual({
    ...none,
    bookings: 2,
    showed: 1,
    bought: 1,
    showroom: 250_000,
    orders: 1,
    spend: 12_000,
    cost: 6_000,
  });
  expect(numbers(row(rows, 'Organic Search'))).toEqual({ ...none, bookings: 1, showed: 1, signups: 1 });
  // Spend and an order, but no booking: no cost per booking can be given.
  expect(numbers(row(rows, 'Paid Social'))).toEqual({ ...none, orders: 1, online: 85_000, spend: 7_000 });
  expect(numbers(row(rows, 'Unknown'))).toEqual({ ...none, bookings: 1, signups: 1 });
  expect(numbers(row(rows, 'Entered by staff'))).toEqual({ ...none, bookings: 1, showed: 1, bought: 1 });
  expect(numbers(row(rows, 'Email'))).toEqual({ ...none, signups: 1 });
}

// ── 1. The sums and rules ───────────────────────────────────────────────────

test.describe('reading the page address', () => {
  test('no settings gives the defaults', () => {
    expect(parseReportParams(undefined)).toEqual(DEFAULT_PARAMS);
    expect(parseReportParams({})).toEqual({ range: '30', credit: 'last', by: 'channel', sort: 'bookings', dir: 'desc', demo: false });
  });

  test('every offered value is accepted', () => {
    for (const r of RANGES) expect(parseReportParams({ range: r.key }).range).toBe(r.key);
    for (const c of CREDITS) expect(parseReportParams({ credit: c.key }).credit).toBe(c.key);
    for (const d of DIMENSIONS) expect(parseReportParams({ by: d.key }).by).toBe(d.key);
    for (const c of COLUMNS) expect(parseReportParams({ sort: c.key }).sort).toBe(c.key);
    expect(parseReportParams({ sort: 'name' })).toMatchObject({ sort: 'name', dir: 'asc' });
    expect(parseReportParams({ sort: 'name', dir: 'desc' }).dir).toBe('desc');
    expect(parseReportParams({ sort: 'online', dir: 'asc' }).dir).toBe('asc');
    expect(parseReportParams({ demo: '1' }).demo).toBe(true);
  });

  test('anything else becomes the default, so nothing typed into the address travels further', () => {
    const odd = parseReportParams({
      range: '31',
      credit: 'position',
      by: 'email; drop table reservations',
      sort: 'created_at desc',
      dir: 'sideways',
      demo: 'true',
    });
    expect(odd).toEqual(DEFAULT_PARAMS);
    expect(parseReportParams({ range: ['90', '7'], by: ['state'], demo: ['1'] })).toMatchObject({ range: '90', by: 'state', demo: true });
    // The sample is asked for with "1" given once, as every other admin screen reads it.
    expect(parseReportParams({ demo: ['1', '1'] }).demo).toBe(false);
    expect(parseReportParams({ demo: 'true' }).demo).toBe(false);
    expect(parseReportParams({ range: '' , credit: 'LAST', by: ' channel' })).toEqual(DEFAULT_PARAMS);
  });

  test('a link carries only what differs from the defaults, and reads back the same', () => {
    expect(reportHref(DEFAULT_PARAMS)).toBe('/admin/marketing');
    expect(reportHref(DEFAULT_PARAMS, { range: '7' })).toBe('/admin/marketing?range=7');
    expect(reportHref(DEFAULT_PARAMS, { sort: 'name', dir: 'asc' })).toBe('/admin/marketing?sort=name');
    expect(reportHref(DEFAULT_PARAMS, { dir: 'asc' })).toBe('/admin/marketing?dir=asc');
    const full: ReportParams = { range: '365', credit: 'linear', by: 'landing', sort: 'cost', dir: 'asc', demo: true };
    const href = reportHref(full);
    expect(href).toBe('/admin/marketing?range=365&credit=linear&by=landing&sort=cost&dir=asc&demo=1');
    expect(parseReportParams(Object.fromEntries(new URL(href, LOCAL).searchParams))).toEqual(full);
  });
});

test.describe('showroom days', () => {
  test('a booking at 11:30 at night in Chicago belongs to that day, winter and summer', () => {
    // Winter: Chicago is 6 hours behind UTC. Dec 3, 2026 is a Thursday.
    expect(showroomTime('2026-12-04T05:30:00Z')).toEqual({ day: '2026-12-03', weekday: 3, hour: 23 });
    expect(showroomTime('2026-12-04T06:30:00Z')).toEqual({ day: '2026-12-04', weekday: 4, hour: 0 });
    // Summer: 5 hours behind. Jul 4, 2026 is a Saturday.
    expect(showroomTime('2026-07-05T04:30:00Z')).toEqual({ day: '2026-07-04', weekday: 5, hour: 23 });
    expect(showroomTime('2026-07-05T05:30:00Z')).toEqual({ day: '2026-07-05', weekday: 6, hour: 0 });
    expect(showroomDay(new Date('2026-12-04T05:59:59Z'))).toBe('2026-12-03');
    // Early evening is the case a UTC clock gets wrong every day: 6:30 PM is already "tomorrow" there.
    expect(showroomDay('2026-12-04T00:30:00Z')).toBe('2026-12-03');
  });

  test('the nights the clocks change', () => {
    // Spring: Sunday Mar 8, 2026. 1:59 AM is followed by 3:00 AM.
    expect(showroomTime('2026-03-08T05:30:00Z')).toEqual({ day: '2026-03-07', weekday: 5, hour: 23 });
    expect(showroomTime('2026-03-08T07:59:00Z')).toEqual({ day: '2026-03-08', weekday: 6, hour: 1 });
    expect(showroomTime('2026-03-08T08:00:00Z')).toEqual({ day: '2026-03-08', weekday: 6, hour: 3 });
    // The day is 23 hours long, and 11:30 PM is now 5 hours behind UTC.
    expect(showroomTime('2026-03-09T04:30:00Z')).toEqual({ day: '2026-03-08', weekday: 6, hour: 23 });
    // Autumn: Sunday Nov 1, 2026. 1:30 AM happens twice.
    expect(showroomTime('2026-11-01T06:30:00Z')).toEqual({ day: '2026-11-01', weekday: 6, hour: 1 });
    expect(showroomTime('2026-11-01T07:30:00Z')).toEqual({ day: '2026-11-01', weekday: 6, hour: 1 });
    expect(showroomTime('2026-11-02T05:30:00Z')).toEqual({ day: '2026-11-01', weekday: 6, hour: 23 });
  });

  test('a time that cannot be read gives nothing', () => {
    expect(showroomTime('not a time')).toBeUndefined();
    expect(showroomDay('')).toBeUndefined();
  });

  test('counting in calendar days', () => {
    expect(addDays('2026-12-03', -6)).toBe('2026-11-27');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
    // Across both clock changes a day is still a day.
    expect(addDays('2026-03-07', 2)).toBe('2026-03-09');
    expect(daysBetween('2026-03-07', '2026-03-09')).toBe(2);
    expect(daysBetween('2026-10-31', '2026-11-02')).toBe(2);
    expect(daysBetween('2026-12-03', '2026-12-03')).toBe(0);
    expect(daysBetween('2026-12-03', '2026-11-28')).toBe(-5);
    expect(daysIn('2026-11-29', '2026-12-02')).toEqual(['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']);
    expect(daysIn('2026-12-03', '2026-12-03')).toEqual(['2026-12-03']);
    expect(daysIn('2026-12-03', '2026-12-02')).toEqual([]);
  });

  test('counting in months: the same day of the month, or the last day of a shorter month', () => {
    expect(addMonths('2026-12-03', -1)).toBe('2026-11-03');
    expect(addMonths('2026-12-03', -12)).toBe('2025-12-03');
    expect(addMonths('2026-01-15', -1)).toBe('2025-12-15');
    expect(addMonths('2026-11-30', 3)).toBe('2027-02-28');
    expect(addMonths('2026-03-31', -1)).toBe('2026-02-28');
    expect(addMonths('2028-03-31', -1)).toBe('2028-02-29');
    expect(addMonths('2026-03-31', -2)).toBe('2026-01-31');
    expect(addMonths('2026-05-31', -1)).toBe('2026-04-30');
    expect(addMonths('2026-12-03', 0)).toBe('2026-12-03');
  });

  test('a range ends today in Chicago and is compared with the same number of days before it', () => {
    // 11:30 PM on Dec 3 in Chicago: UTC already says Dec 4.
    const now = new Date('2026-12-04T05:30:00Z');
    expect(reportPeriods('7', now)).toEqual(PERIODS);
    expect(reportPeriods('30', now)).toEqual({ from: '2026-11-04', to: '2026-12-03', prevFrom: '2026-10-05', prevTo: '2026-11-03', days: 30 });
    expect(reportPeriods('90', now)).toMatchObject({ from: '2026-09-05', to: '2026-12-03', prevTo: '2026-09-04', days: 90 });
    expect(reportPeriods('365', now)).toMatchObject({ from: '2025-12-04', to: '2026-12-03', prevFrom: '2024-12-04', prevTo: '2025-12-03' });
    // Half an hour later it is Dec 4 in Chicago too.
    expect(reportPeriods('7', new Date('2026-12-04T06:00:00Z'))).toMatchObject({ from: '2026-11-28', to: '2026-12-04' });
    for (const r of RANGES) {
      const p = reportPeriods(r.key, now);
      expect(daysIn(p.from, p.to)).toHaveLength(r.days);
      expect(daysIn(p.prevFrom, p.prevTo)).toHaveLength(r.days);
      expect(addDays(p.prevTo, 1)).toBe(p.from);
    }
  });
});

test.describe('what each number means', () => {
  const convs = toConversions(WEEK);

  test('showed up, bought and showroom sales come from what staff entered', () => {
    const [gAd, search, noRecord, staff, saved] = convs.filter((c) => c.kind === 'booking');
    expect(gAd).toMatchObject({ showed: true, bought: true, showroomCents: 250_000, origin: 'known' });
    expect(search).toMatchObject({ showed: true, bought: false, showroomCents: 0 });
    expect(noRecord).toMatchObject({ showed: false, bought: false, origin: 'unknown', storedGroup: UNKNOWN });
    // Bought, but paid on the website: that money is in Online sales, not here.
    expect(staff).toMatchObject({ showed: true, bought: true, showroomCents: 0, origin: 'staff', storedGroup: STAFF });
    expect(saved).toMatchObject({ showed: false, bought: false, origin: 'known', storedGroup: 'Paid Search' });

    const outcome = (o: BookingReportRow['outcome'], paid_via: BookingReportRow['paid_via'], sale_cents: number | null) =>
      toConversions({ bookings: [{ ...BOOKINGS[0], outcome: o, paid_via, sale_cents }] })[0];
    expect(outcome('cancelled', null, null)).toMatchObject({ showed: false, bought: false, showroomCents: 0 });
    expect(outcome('no_show', null, null)).toMatchObject({ showed: false, bought: false });
    // A sale with no word on where it was paid is not counted as showroom money.
    expect(outcome('sold', null, 90_000)).toMatchObject({ showed: true, bought: true, showroomCents: 0 });
    // An amount left on a booking that was not a sale is ignored.
    expect(outcome('showed', 'showroom', 90_000)).toMatchObject({ showed: true, bought: false, showroomCents: 0 });
  });

  test('online sales are the goods after discount and refunds, and the tax in a refund is not taken off the goods', () => {
    const order = (subtotal: number, discount: number, total: number, refunded: number) =>
      onlineSaleCents({ subtotal_cents: subtotal, discount_cents: discount, total_cents: total, refunded_cents: refunded });
    expect(order(50_000, 0, 55_000, 0)).toBe(50_000);
    // $1,000 of goods and $80 of tax. $216 went back: $200 of goods and its $16 of tax. $800 of goods were kept.
    expect(order(100_000, 0, 108_000, 21_600)).toBe(80_000);
    // The same with a discount and shipping in the payment.
    expect(order(100_000, 10_000, 99_000, 5_500)).toBe(85_000);
    expect(order(40_000, 0, 40_000 + 3_200 + 4_800, 12_000)).toBe(30_000);
    // The whole payment went back: none of the goods are left, whatever the tax and shipping were.
    expect(order(50_000, 0, 55_000, 55_000)).toBe(0);
    expect(order(50_000, 5_000, 52_650, 52_650)).toBe(0);
    // More refunded than was paid (it should not happen): nothing, never less than nothing.
    expect(order(50_000, 0, 55_000, 60_000)).toBe(0);
    // Always whole cents.
    expect(order(9_999, 0, 10_799, 3_333)).toBe(6_913);
    // What was paid is not known: the whole refund comes off the goods, and never below zero.
    expect(onlineSaleCents({ subtotal_cents: 100_000, discount_cents: 10_000, refunded_cents: 5_000 })).toBe(85_000);
    expect(onlineSaleCents({ subtotal_cents: 50_000, discount_cents: 0, refunded_cents: 54_000 })).toBe(0);
    expect(onlineSaleCents({ subtotal_cents: 50_000, discount_cents: 0, refunded_cents: 54_000, total_cents: 0 })).toBe(0);
    // A discount larger than the goods is no sale, not a negative one.
    expect(order(1_000, 2_000, 0, 0)).toBe(0);
    expect(convs.filter((c) => c.kind === 'order').map((c) => c.onlineCents)).toEqual([85_000, 0]);
  });

  test('an order or a signup without a record falls back to its own tags, a booking has none', () => {
    const [, refunded] = convs.filter((c) => c.kind === 'order');
    expect(refunded).toMatchObject({ origin: 'known', storedGroup: 'Paid Search', path: [] });
    const [, tagged, bare] = convs.filter((c) => c.kind === 'signup');
    expect(tagged).toMatchObject({ origin: 'known', storedGroup: 'Email' });
    expect(bare).toMatchObject({ origin: 'unknown', storedGroup: UNKNOWN });
    // A staff browser is a staff entry whatever else was saved.
    expect(toConversions({ orders: [{ ...ORDERS[0], internal: true }] })[0]).toMatchObject({ origin: 'staff', path: [] });
  });

  test('a plain saved name is sorted into its broad channel', () => {
    const cases: Array<[string | null, string]> = [
      ['Google ad', 'Paid Search'],
      ['Microsoft (Bing) ad', 'Paid Search'],
      ['Instagram ad', 'Paid Social'],
      ['Facebook or Instagram ad', 'Paid Social'],
      ['TikTok ad', 'Paid Social'],
      ['Google search (not an ad)', 'Organic Search'],
      ['Web search (not an ad)', 'Organic Search'],
      ['Instagram (not an ad)', 'Organic Social'],
      ['ChatGPT (AI assistant)', 'AI Assistant'],
      ['Email', 'Email'],
      ['Text message', 'SMS'],
      ['Yelp', 'Referral'],
      ['Link on example.com', 'Referral'],
      ['Direct visit, typed the address or a bookmark', 'Direct'],
      [null, UNKNOWN],
      ['  ', UNKNOWN],
    ];
    for (const [name, group] of cases) expect(groupFromChannelName(name), String(name)).toBe(group);
    // The raw tags, as older orders show them: the tags themselves decide.
    expect(groupFromChannelName('newsletter / email', { utm_source: 'newsletter', utm_medium: 'email' })).toBe('Email');
    expect(groupFromChannelName('partner / ad', { utm_source: 'partner', utm_medium: 'referral' })).toBe('Referral');
    expect(groupFromChannelName('QR code', { utm_source: 'showroom', utm_medium: 'qr' })).toBe('Offline');
    expect(groupFromChannelName(null, { utm_source: 'busby', utm_medium: 'email' })).toBe('Own');
  });

  test('the totals of the week', () => {
    expect(numbers(totals(convs, 19_000))).toEqual(WEEK_TOTALS);
    // Spend that could not be read leaves both spend numbers empty.
    expect(totals(convs, null)).toMatchObject({ bookings: 5, spend: null, cost: null });
    // No spend at all is $0 spent, and nothing to divide.
    expect(totals(convs, 0)).toMatchObject({ spend: 0, cost: null });
    expect(numbers(totals([], 0))).toEqual({ ...none, spend: 0 });
  });

  test('cost per booking needs both spend and a booking', () => {
    expect(costPerBooking(19_000, 5)).toBe(3_800);
    expect(costPerBooking(10_000, 3)).toBe(3_333);
    expect(costPerBooking(7_000, 0.5)).toBe(14_000);
    expect(costPerBooking(7_000, 0)).toBeNull();
    expect(costPerBooking(0, 4)).toBeNull();
    expect(costPerBooking(null, 4)).toBeNull();
  });

  test('change against the period before, hidden when there is nothing to compare with', () => {
    expect(change(5, 1)).toBe(4);
    expect(change(3, 4)).toBe(-0.25);
    expect(change(4, 4)).toBe(0);
    expect(change(0, 4)).toBe(-1);
    expect(change(5, 0)).toBeNull();
    expect(change(0, 0)).toBeNull();
    expect(change(null, 4)).toBeNull();
    expect(change(5, null)).toBeNull();
    expect(change(5, undefined)).toBeNull();
    expect(change(Number.NaN, 4)).toBeNull();
  });
});

test.describe('who gets the credit', () => {
  const [gAd, search, noRecord, staff, saved] = toConversions({ bookings: BOOKINGS });
  const [emailed] = toConversions({ orders: ORDERS });

  test('last ad or link: the latest arrival that was not a bookmark and not our own email', () => {
    expect(creditsFor(gAd, 'last')).toEqual([{ weight: 1, group: 'Paid Search', touch: googleAd, saved: true }]);
    expect(creditsFor(search, 'last')).toEqual([{ weight: 1, group: 'Organic Search', touch: googleSearch, saved: true }]);
    expect(creditsFor(emailed, 'last')).toEqual([{ weight: 1, group: 'Paid Social', touch: instagramAd, saved: true }]);
  });

  test('first visit: the earliest such arrival', () => {
    expect(creditsFor(search, 'first')).toEqual([{ weight: 1, group: 'Paid Social', touch: instagramAd }]);
    expect(creditsFor(gAd, 'first')).toEqual([{ weight: 1, group: 'Paid Search', touch: googleAd, saved: true }]);
  });

  test('shared: an equal part each, and the parts add up to one', () => {
    expect(creditsFor(search, 'linear')).toEqual([
      { weight: 0.5, group: 'Paid Social', touch: instagramAd },
      { weight: 0.5, group: 'Organic Search', touch: googleSearch, saved: true },
    ]);
    // The bookmark and our own email stand back, so the one real arrival keeps it all.
    expect(creditsFor(gAd, 'linear')).toEqual([{ weight: 1, group: 'Paid Search', touch: googleAd, saved: true }]);
    expect(creditsFor(emailed, 'linear')).toEqual([{ weight: 1, group: 'Paid Social', touch: instagramAd, saved: true }]);
    const [three] = toConversions({
      bookings: [{ ...BOOKINGS[0], touches: [instagramAd, googleSearch, { ...googleAd, at: '2026-12-02T18:00:00.000Z' }] }],
    });
    const shares = creditsFor(three, 'linear');
    expect(shares.map((s) => s.group)).toEqual(['Paid Social', 'Organic Search', 'Paid Search']);
    expect(shares.reduce((sum, s) => sum + s.weight, 0)).toBeCloseTo(1, 12);
  });

  test('the arrival the site credited keeps the channel saved with it, after its click id is gone', () => {
    // After 100 days the click ids are taken out of our records. What is left of
    // an Instagram ad that carried no tags is a link from instagram.com.
    const before: Touch = { fbclid: 'click-f-2', referrer: 'https://l.instagram.com/', landing: '/sale-booking', at: '2026-08-01T15:00:00.000Z' };
    const after: Touch = { referrer: before.referrer, landing: before.landing, at: before.at };
    const old: BookingReportRow = {
      ...record(before, 'Paid Social', 'Instagram ad', { touches: [after] }),
      id: 9,
      day: '2026-08-01',
      at: '2026-08-01T16:00:00Z',
      ...NO_OUTCOME,
    };
    const [conv] = toConversions({ bookings: [old] });
    for (const c of CREDITS) expect(creditsFor(conv, c.key)).toEqual([{ weight: 1, group: 'Paid Social', touch: after, saved: true }]);
    // And it still meets its platform's spend, by the name saved with it and the campaign id on its link.
    const withId: Touch = { ...after, campaign_id: '120210000000001' };
    const tagged: BookingReportRow = { ...old, ...record(withId, 'Paid Social', 'Instagram ad', { touches: [withId] }) };
    const rows = groupRows(toConversions({ bookings: [tagged] }), SPEND, { credit: 'last', by: 'campaign' });
    expect(row(rows, 'Spring Sale Video')).toMatchObject({ bookings: 1, spend: 6_000, cost: 6_000 });
    // An earlier arrival of the same visitor has no saved channel to fall back on.
    // In a record cleaned before the kinds of click id were kept, it is misfiled for good.
    const later: Touch = { ...googleAd, at: '2026-08-01T15:30:00.000Z' };
    const two: BookingReportRow = { ...old, ...record(later, 'Paid Search', 'Google ad', { touches: [after, later] }) };
    const [twice] = toConversions({ bookings: [two] });
    expect(creditsFor(twice, 'first')).toEqual([{ weight: 1, group: 'Organic Social', touch: after }]);
    expect(creditsFor(twice, 'last')).toEqual([{ weight: 1, group: 'Paid Search', touch: later, saved: true }]);
  });

  test('a record cleaned of its click ids from now on sorts right by itself: every arrival keeps the kind of id it had', () => {
    // The same visitor as above: an Instagram ad, then a Google ad that got the booking. The Instagram
    // ad's link has no medium. Its campaign id beside Meta's click id is what makes it an ad: Meta adds
    // the click id to every link, so without the campaign id it would be counted with the posts.
    const metaAd: Touch = { fbclid: 'click-f-2', campaign_id: '120210000000009', referrer: 'https://l.instagram.com/', landing: '/sale-booking', at: '2026-08-01T15:00:00.000Z' };
    const laterAd: Touch = { ...googleAd, at: '2026-08-01T15:30:00.000Z' };
    const booking = (touches: Touch[]): BookingReportRow => ({
      ...record(laterAd, 'Paid Search', 'Google ad', { touches }),
      id: 11,
      day: '2026-08-01',
      at: '2026-08-01T16:00:00Z',
      ...NO_OUTCOME,
    });
    const [fresh] = toConversions({ bookings: [booking([metaAd, laterAd])] });
    // As the nightly clean-up and an opted-out browser leave it.
    const cleaned = [metaAd, laterAd].map(withoutClickIds);
    expect(cleaned[0]).toEqual({ click_kinds: 'fbclid', campaign_id: '120210000000009', referrer: 'https://l.instagram.com/', landing: '/sale-booking', at: '2026-08-01T15:00:00.000Z' });
    const [kept] = toConversions({ bookings: [booking(cleaned)] });

    // The earlier ad is not the credited arrival, so nothing saved speaks for it. Its own record does.
    expect(creditsFor(kept, 'first')).toEqual([{ weight: 1, group: 'Paid Social', touch: cleaned[0] }]);
    for (const c of CREDITS) {
      expect(creditsFor(kept, c.key).map((share) => [share.group, share.weight, share.saved]), c.key).toEqual(
        creditsFor(fresh, c.key).map((share) => [share.group, share.weight, share.saved])
      );
      // The table by channel and by landing page is the same before and after the clean-up.
      for (const by of ['channel', 'landing', 'campaign'] as const) {
        const table = (conv: Conversion) => groupRows([conv], SPEND, { credit: c.key, by }).map((r) => [r.label, r.bookings, r.spend]);
        expect(table(kept), `${c.key} by ${by}`).toEqual(table(fresh));
      }
    }

    // An ad that came with a click id and nothing else, before an email that got the booking.
    // Cleaned without its kind it is a landing page and a time: a typed address, which stands back.
    const bareAd: Touch = { gclid: 'click-g-9', landing: '/sale-booking', at: '2026-06-03T15:00:00.000Z' };
    const email: Touch = { utm_source: 'newsletter', utm_medium: 'email', landing: '/', at: '2026-06-05T15:00:00.000Z' };
    const emailed = (touches: Touch[]): Conversion =>
      toConversions({ bookings: [{ ...record(email, 'Email', 'Email', { touches }), id: 12, day: '2026-06-05', at: '2026-06-05T16:00:00Z', ...NO_OUTCOME }] })[0];
    const groups = (conv: Conversion, credit: ReportParams['credit']) => creditsFor(conv, credit).map((share) => [share.group, share.weight]);
    const withKind = emailed([withoutClickIds(bareAd), email]);
    const withoutKind = emailed([{ landing: bareAd.landing, at: bareAd.at }, email]);
    expect(groups(withKind, 'first')).toEqual([['Paid Search', 1]]);
    expect(groups(withKind, 'linear')).toEqual([['Paid Search', 0.5], ['Email', 0.5]]);
    expect(groups(withKind, 'last')).toEqual([['Email', 1]]);
    for (const c of CREDITS) expect(groups(withKind, c.key), c.key).toEqual(groups(emailed([bareAd, email]), c.key));
    // How such a record read before: the email took all of it, under every rule.
    for (const c of CREDITS) expect(groups(withoutKind, c.key), c.key).toEqual([['Email', 1]]);

    // Meta's click id and nothing else is a post, a profile link or an ad nobody tagged. It is counted
    // with the posts, and its kind keeps it from being taken for a typed address all the same.
    const untagged: Touch = { fbclid: 'click-f-9', landing: '/linkinbio', at: '2026-06-03T15:00:00.000Z' };
    const untaggedKept = emailed([withoutClickIds(untagged), email]);
    expect(groups(untaggedKept, 'first')).toEqual([['Organic Social', 1]]);
    expect(groups(untaggedKept, 'linear')).toEqual([['Organic Social', 0.5], ['Email', 0.5]]);
    for (const c of CREDITS) expect(groups(untaggedKept, c.key), c.key).toEqual(groups(emailed([untagged, email]), c.key));
  });

  test('an ad visit whose link had no tags is still the credited one once its click id is gone', () => {
    // A Google search first, then a Google ad whose link carried a click id and
    // nothing else. After 100 days the ad visit is a landing page and a time: it
    // reads like a bookmark. The record saved with the booking still says "Google ad".
    const search: Touch = { referrer: 'https://www.google.com/', landing: '/blog', at: '2026-06-01T15:00:00.000Z' };
    const adThen: Touch = { gclid: 'click-g-9', landing: '/sale-booking', at: '2026-06-03T15:00:00.000Z' };
    const adNow: Touch = { landing: adThen.landing, at: adThen.at };
    const booking: BookingReportRow = {
      ...record(adThen, 'Paid Search', 'Google ad', { touches: [search, adNow], page: '/sale-booking' }),
      id: 10,
      day: '2026-06-03',
      at: '2026-06-03T16:00:00Z',
      ...NO_OUTCOME,
    };
    const [conv] = toConversions({ bookings: [booking] });
    expect(creditsFor(conv, 'last')).toEqual([{ weight: 1, group: 'Paid Search', touch: adNow, saved: true }]);
    // The first visit was the search, and it is not given the ad's channel.
    expect(creditsFor(conv, 'first')).toEqual([{ weight: 1, group: 'Organic Search', touch: search }]);
    // Shared: the search gets its half.
    expect(creditsFor(conv, 'linear')).toEqual([
      { weight: 0.5, group: 'Organic Search', touch: search },
      { weight: 0.5, group: 'Paid Search', touch: adNow, saved: true },
    ]);
    const landing = (credit: ReportParams['credit']) =>
      groupRows([conv], [], { credit, by: 'landing' }).map((r) => [r.label, r.bookings]).sort();
    expect(landing('last')).toEqual([['/sale-booking', 1]]);
    expect(landing('first')).toEqual([['/blog', 1]]);
    expect(landing('linear')).toEqual([
      ['/blog', 0.5],
      ['/sale-booking', 0.5],
    ]);
    const channel = (credit: ReportParams['credit']) =>
      groupRows([conv], [], { credit, by: 'channel' }).map((r) => [r.label, r.bookings]).sort();
    expect(channel('first')).toEqual([['Organic Search', 1]]);
    expect(channel('linear')).toEqual([
      ['Organic Search', 0.5],
      ['Paid Search', 0.5],
    ]);
    // With the click id still there (a newer booking) the answers are the same.
    const [fresh] = toConversions({ bookings: [{ ...booking, touches: [search, adThen] }] });
    expect(creditsFor(fresh, 'linear').map((c) => [c.group, c.weight])).toEqual([
      ['Organic Search', 0.5],
      ['Paid Search', 0.5],
    ]);
    expect(creditsFor(fresh, 'first').map((c) => c.group)).toEqual(['Organic Search']);
  });

  test('two arrivals that look alike: the later one is the credited one, as the site credits the latest', () => {
    const early: Touch = { ...googleSearch, at: '2026-12-01T15:00:00.000Z' };
    const late: Touch = { ...googleSearch, at: '2026-12-02T15:00:00.000Z' };
    const booking: BookingReportRow = { ...BOOKINGS[1], ...record(late, 'Organic Search', 'Google search (not an ad)', { touches: [early, late] }) };
    const [conv] = toConversions({ bookings: [booking] });
    expect(creditsFor(conv, 'last')).toEqual([{ weight: 1, group: 'Organic Search', touch: late, saved: true }]);
    expect(creditsFor(conv, 'first')).toEqual([{ weight: 1, group: 'Organic Search', touch: early }]);
    // A saved value is the first 200 characters of the arrival's own, and still finds it.
    const long: Touch = { utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'c'.repeat(250), landing: '/', at: '2026-12-02T15:00:00.000Z' };
    const [cut] = toConversions({
      bookings: [{ ...BOOKINGS[1], ...record({ ...long, utm_campaign: 'c'.repeat(200) }, 'Email', 'Email', { touches: [googleSearch, long] }) }],
    });
    expect(creditsFor(cut, 'last')).toEqual([{ weight: 1, group: 'Email', touch: long, saved: true }]);
  });

  test('a list of arrivals that does not hold the saved one: the saved record takes it all, under every rule', () => {
    // The record says a Google ad. Neither arrival in the list is that ad.
    const odd: BookingReportRow = { ...BOOKINGS[0], touches: [instagramAd, googleSearch] };
    const [conv] = toConversions({ bookings: [odd] });
    for (const c of CREDITS) {
      expect(creditsFor(conv, c.key), c.key).toEqual([
        {
          weight: 1,
          group: 'Paid Search',
          touch: {
            utm_source: 'google',
            utm_medium: 'cpc',
            utm_campaign: 'mattress-store-search',
            utm_content: 'showroom-visit',
            utm_term: 'mattress store near me',
            utm_id: '21334455667',
            landing: '/sale-booking',
          },
          saved: true,
        },
      ]);
    }
    // It still finds its campaign's spend, by the id saved with it.
    const rows = groupRows([conv], SPEND, { credit: 'first', by: 'campaign' });
    expect(row(rows, 'Mattress Store Search')).toMatchObject({ bookings: 1, bought: 1, spend: 12_000, cost: 12_000 });
  });

  test('only bookmarks and our own emails in the path: then they are all there is to credit', () => {
    // The site saved such a booking as a direct visit, and that is what "last" shows.
    const [lonely] = toConversions({
      bookings: [
        {
          ...BOOKINGS[0],
          ...record(bookmark, 'Direct', 'Direct visit, typed the address or a bookmark', { touches: [bookmark, ownEmail] }),
        },
      ],
    });
    expect(creditsFor(lonely, 'last')).toEqual([{ weight: 1, group: 'Direct', touch: bookmark, saved: true }]);
    expect(creditsFor(lonely, 'first')).toEqual([{ weight: 1, group: 'Direct', touch: bookmark, saved: true }]);
    expect(creditsFor(lonely, 'linear').map((c) => [c.group, c.weight])).toEqual([
      ['Direct', 0.5],
      ['Own', 0.5],
    ]);
    // Nothing usable was saved: each arrival is sorted here.
    const unsaved: Conversion = { ...lonely, storedGroup: UNKNOWN };
    expect(creditsFor(unsaved, 'linear').map((c) => c.group)).toEqual(['Direct', 'Own']);
    expect(creditsFor(unsaved, 'last').map((c) => c.group)).toEqual(['Own']);
  });

  test('no path: all of it goes to the saved channel, under every rule', () => {
    for (const c of CREDITS) {
      expect(creditsFor(saved, c.key)).toEqual([
        {
          weight: 1,
          group: 'Paid Search',
          touch: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'Mattress Store Search' },
          saved: true,
        },
      ]);
      expect(creditsFor(noRecord, c.key)).toEqual([{ weight: 1, group: UNKNOWN }]);
      expect(creditsFor(staff, c.key)).toEqual([{ weight: 1, group: STAFF }]);
    }
  });

  test('money is split into whole cents that add up exactly', () => {
    expect(splitCents(100, [1 / 3, 1 / 3, 1 / 3])).toEqual([34, 33, 33]);
    expect(splitCents(250_001, [0.5, 0.5])).toEqual([125_001, 125_000]);
    expect(splitCents(85_000, [1])).toEqual([85_000]);
    expect(splitCents(0, [0.5, 0.5])).toEqual([0, 0]);
    expect(splitCents(7, [0.25, 0.25, 0.25, 0.25])).toEqual([2, 2, 2, 1]);
    expect(splitCents(100, [])).toEqual([]);
    for (const cents of [1, 99, 100, 12_345, 250_000, 999_999]) {
      for (const n of [1, 2, 3, 6, 7, 20]) {
        const parts = splitCents(cents, new Array(n).fill(1 / n));
        expect(parts.every(Number.isInteger)).toBe(true);
        expect(parts.reduce((a, b) => a + b, 0)).toBe(cents);
        expect(Math.max(...parts) - Math.min(...parts)).toBeLessThanOrEqual(1);
      }
    }
  });
});

test.describe('ad platforms and campaigns', () => {
  test('a platform is known however it is written', () => {
    for (const name of ['google', 'Google', 'Google Ads', 'google_ads', 'AdWords', 'YouTube']) expect(platformName(name), name).toBe('google');
    for (const name of ['meta', 'Meta Ads', 'Facebook', 'facebook ads', 'fb', 'Instagram', 'ig', 'Facebook / Instagram']) {
      expect(platformName(name), name).toBe('meta');
    }
    for (const name of ['bing', 'Microsoft', 'Microsoft Advertising', 'Bing Ads']) expect(platformName(name), name).toBe('microsoft');
    expect(platformName('TikTok')).toBe('tiktok');
    expect(platformName('Twitter')).toBe('x');
    expect(platformName('threads')).toBe('meta');
    // An unknown name is kept as it is, so two rows written the same way still meet.
    expect(platformName('Local Radio')).toBe('localradio');
    expect(platformName('  ')).toBeUndefined();
    expect(platformName(null)).toBeUndefined();
    expect(platformLabel('google')).toBe('Google Ads');
    expect(platformLabel('meta')).toBe('Meta');
    expect(platformLabel('localradio')).toBe('localradio');
  });

  test('an arrival is tied to its platform by click id first, then by the name in its tags', () => {
    expect(adPlatform(googleAd)).toBe('google');
    expect(adPlatform(instagramAd)).toBe('meta');
    expect(adPlatform({ gad_campaignid: '123' })).toBe('google');
    expect(adPlatform({ msclkid: 'm' })).toBe('microsoft');
    expect(adPlatform({ ttclid: 't', utm_source: 'google' })).toBe('tiktok');
    expect(adPlatform({ utm_source: 'Facebook' })).toBe('meta');
    expect(adPlatform(googleSearch)).toBeUndefined();
    expect(adPlatform(undefined)).toBeUndefined();
    // Once the click ids are taken out of our records, the kind each arrival had still ties it to its platform.
    expect(adPlatform({ click_kinds: 'fbclid', landing: '/' })).toBe('meta');
    expect(adPlatform({ click_kinds: 'ttclid', utm_source: 'google' })).toBe('tiktok');
    const everyKind: Touch[] = [
      { gclid: 'g' }, { gbraid: 'g' }, { wbraid: 'g' }, { dclid: 'd' }, { msclkid: 'm' }, { fbclid: 'f' }, { ttclid: 't' }, { twclid: 't' },
      { li_fat_id: 'l' }, { epik: 'e' }, { sccid: 's' }, { rdt_cid: 'r' }, { srsltid: 's' }, { srsltid: 's', utm_source: 'bing' }, { fbclid: 'f', gclid: 'g' },
    ];
    for (const touch of everyKind) {
      expect(adPlatform(withoutClickIds(touch)), JSON.stringify(touch)).toBe(adPlatform(touch));
      expect(campaignKey(withoutClickIds({ ...touch, utm_campaign: 'Brand' }))).toBe('brand');
    }
  });

  test("a campaign's key is its id when the link carried one, else its name, lower case", () => {
    expect(campaignKey(googleAd)).toBe('21334455667');
    expect(campaignKey(instagramAd)).toBe('120210000000001');
    expect(campaignKey({ gad_campaignid: '555', utm_campaign: 'Brand' })).toBe('555');
    expect(campaignKey({ utm_id: 'ABC-1', campaign_id: '9', gad_campaignid: '555' })).toBe('abc-1');
    expect(campaignKey({ utm_campaign: ' Spring Sale ' })).toBe('spring sale');
    expect(campaignKey(googleSearch)).toBeUndefined();
  });

  test('spend is added up per campaign and found by id, then by name, on the same platform only', () => {
    const book = spendBook(SPEND);
    expect(book.totalCents).toBe(19_000);
    expect(book.campaigns.map((c) => [c.platform, c.key, c.name, c.cents])).toEqual([
      ['google', '21334455667', 'Mattress Store Search', 12_000],
      ['meta', '120210000000001', 'Spring Sale Video', 6_000],
      ['meta', 'video views test', 'Video Views Test', 1_000],
    ]);
    expect(book.find('google', googleAd)?.cents).toBe(12_000);
    expect(book.find('meta', instagramAd)?.cents).toBe(6_000);
    // By name: the export lists the campaign by id, the link only named it.
    expect(book.find('google', { utm_campaign: 'mattress store search' })?.key).toBe('21334455667');
    expect(book.find('meta', { utm_campaign: 'Video Views Test' })?.cents).toBe(1_000);
    // Any of the three ids a link may carry.
    expect(book.find('google', { gad_campaignid: '21334455667' })?.cents).toBe(12_000);
    expect(book.find('meta', { utm_id: '120210000000001' })?.cents).toBe(6_000);
    // The same campaign name on another platform is another campaign.
    expect(book.find('meta', { utm_campaign: 'Mattress Store Search' })).toBeUndefined();
    expect(book.find(undefined, googleAd)).toBeUndefined();
    expect(book.find('google', googleSearch)).toBeUndefined();

    // Platform names as an export or a person might write them.
    const mixed = spendBook([
      spendLine('2026-12-01', 'Google Ads', '21334455667', 'Mattress Store Search', 100),
      spendLine('2026-12-02', 'google', '21334455667', null, 200),
      spendLine('2026-12-02', 'Facebook', 'ABC', 'Abc', 50),
    ]);
    expect(mixed.campaigns.map((c) => [c.platform, c.key, c.name, c.cents])).toEqual([
      ['google', '21334455667', 'Mattress Store Search', 300],
      ['meta', 'abc', 'Abc', 50],
    ]);
    expect(spendBook(null).totalCents).toBe(0);
    expect(spendBook([]).campaigns).toEqual([]);
  });
});

test.describe('the table', () => {
  const convs = toConversions(WEEK);
  const table = (by: ReportParams['by'], credit: ReportParams['credit'] = 'last') => groupRows(convs, SPEND, { credit, by });

  test('by channel, with spend in the channel its campaign runs in', () => {
    expectChannelTable(table('channel'));
  });

  test('first visit moves the booking to the ad that found the customer, and its cost per booking appears', () => {
    const rows = table('channel', 'first');
    expect(numbers(row(rows, 'Paid Social'))).toEqual({ ...none, bookings: 1, showed: 1, orders: 1, online: 85_000, spend: 7_000, cost: 7_000 });
    expect(numbers(row(rows, 'Organic Search'))).toEqual({ ...none, signups: 1 });
    expect(numbers(row(rows, 'Paid Search'))).toMatchObject({ bookings: 2, spend: 12_000, cost: 6_000 });
  });

  test('shared splits a booking between its arrivals', () => {
    const rows = table('channel', 'linear');
    expect(numbers(row(rows, 'Paid Social'))).toEqual({ ...none, bookings: 0.5, showed: 0.5, orders: 1, online: 85_000, spend: 7_000, cost: 14_000 });
    expect(numbers(row(rows, 'Organic Search'))).toEqual({ ...none, bookings: 0.5, showed: 0.5, signups: 1 });
  });

  test('under every rule and every breakdown the rows add up to the totals', () => {
    for (const d of DIMENSIONS) {
      for (const c of CREDITS) {
        const rows = table(d.key, c.key);
        const sum = (key: 'bookings' | 'showed' | 'bought' | 'showroom' | 'orders' | 'online' | 'signups') =>
          rows.reduce((total, r) => total + r[key], 0);
        const where = `${d.key} / ${c.key}`;
        expect(sum('bookings'), where).toBeCloseTo(5, 9);
        expect(sum('showed'), where).toBeCloseTo(3, 9);
        expect(sum('bought'), where).toBeCloseTo(2, 9);
        expect(sum('showroom'), where).toBe(250_000);
        expect(sum('orders'), where).toBeCloseTo(2, 9);
        expect(sum('online'), where).toBe(85_000);
        expect(sum('signups'), where).toBeCloseTo(3, 9);
        const spend = rows.reduce((total, r) => total + (r.spend ?? 0), 0);
        expect(spend, where).toBe(spendSplitsBy(d.key) ? 19_000 : 0);
      }
    }
  });

  test('a sale shared between two arrivals is split to the cent', () => {
    const shared: BookingReportRow = { ...BOOKINGS[0], touches: [instagramAd, googleAd], sale_cents: 250_001 };
    const rows = groupRows(toConversions({ bookings: [shared] }), [], { credit: 'linear', by: 'channel' });
    expect(row(rows, 'Paid Social')).toMatchObject({ bookings: 0.5, bought: 0.5, showroom: 125_001 });
    expect(row(rows, 'Paid Search')).toMatchObject({ bookings: 0.5, bought: 0.5, showroom: 125_000 });
  });

  test('by campaign: joined to spend by id or by name, and spend nobody arrived through keeps its own row', () => {
    const rows = table('campaign');
    const search = row(rows, 'Mattress Store Search');
    // One booking carried the campaign id, the other only its name. Both land on the one spend row.
    expect(search).toMatchObject({ key: 'c:google|21334455667', detail: 'Google Ads · 21334455667' });
    expect(numbers(search)).toEqual({ ...none, bookings: 2, showed: 1, bought: 1, showroom: 250_000, spend: 12_000, cost: 6_000 });
    const video = row(rows, 'Spring Sale Video');
    expect(video).toMatchObject({ key: 'c:meta|120210000000001', detail: 'Meta · 120210000000001' });
    expect(numbers(video)).toEqual({ ...none, orders: 1, online: 85_000, spend: 6_000 });
    const unmatched = row(rows, 'Video Views Test');
    expect(unmatched).toMatchObject({ key: 'c:meta|video views test', detail: 'Meta' });
    expect(numbers(unmatched)).toEqual({ ...none, spend: 1_000 });
    // The Google search booking and signup, the refunded order and the newsletter signup carry no campaign.
    expect(numbers(row(rows, 'Not tagged'))).toEqual({ ...none, bookings: 1, showed: 1, orders: 1, signups: 2 });
    expect(numbers(row(rows, 'Unknown'))).toEqual({ ...none, bookings: 1, signups: 1 });
    expect(numbers(row(rows, 'Entered by staff'))).toEqual({ ...none, bookings: 1, showed: 1, bought: 1 });
    expect(rows).toHaveLength(6);

    // A campaign with no spend row keeps the name and id its link carried.
    const alone = groupRows(toConversions({ bookings: [BOOKINGS[0]] }), [], { credit: 'last', by: 'campaign' });
    expect(alone).toHaveLength(1);
    expect(alone[0]).toMatchObject({ label: 'mattress-store-search', detail: 'Google Ads · 21334455667', spend: null, cost: null });
  });

  test('spend follows a campaign into the channel its visits came in under', () => {
    // The same Google campaign, but its links are tagged as banner ads: its spend belongs to Display.
    const banner: Touch = { ...googleAd, utm_medium: 'display' };
    const booking: BookingReportRow = { ...BOOKINGS[0], ...record(banner, 'Display', 'Google ad', { touches: [banner] }) };
    const rows = groupRows(toConversions({ bookings: [booking] }), SPEND, { credit: 'last', by: 'channel' });
    expect(row(rows, 'Banner ads')).toMatchObject({ key: 'g:Display', bookings: 1, spend: 12_000, cost: 12_000 });
    expect(row(rows, 'Paid Search')).toBeUndefined();
    // Nobody arrived through the Meta campaigns here: they sit where Meta ads usually land.
    expect(row(rows, 'Paid Social')).toMatchObject({ bookings: 0, spend: 7_000, cost: null });
    // A platform this file has no usual channel for.
    const radio = groupRows([], [spendLine('2026-12-01', 'Local Radio', 'morning show', 'Morning Show', 500)], { credit: 'last', by: 'channel' });
    expect(radio).toEqual([expect.objectContaining({ key: 'g:Paid Other', label: 'Other ads', spend: 500, bookings: 0 })]);
  });

  test('a channel is shown under a name that says what is in it', () => {
    expect(groupLabel('Display')).toBe('Banner ads');
    expect(groupLabel('Paid Other')).toBe('Other ads');
    expect(groupLabel('Referral')).toBe('Link on another site');
    expect(groupLabel('Direct')).toBe('Typed the address or a bookmark');
    expect(groupLabel('Offline')).toBe('QR codes, mailers, TV');
    expect(groupLabel('Own')).toBe('Our own emails and print');
    // The rest already read plainly and keep the names Google Analytics uses.
    for (const group of ['Paid Search', 'Paid Social', 'Organic Search', 'Email', 'SMS', 'AI Assistant', UNKNOWN, STAFF] as const) {
      expect(groupLabel(group)).toBe(group);
    }
    const visit = (touch: Touch, group: string, name: string): BookingReportRow => ({
      ...BOOKINGS[1],
      ...record(touch, group, name, { touches: [touch] }),
    });
    const rows = groupRows(
      toConversions({
        bookings: [
          visit({ landing: '/' }, 'Direct', 'Direct visit, typed the address or a bookmark'),
          visit({ referrer: 'https://www.yelp.com/', landing: '/' }, 'Referral', 'Yelp'),
          visit({ utm_source: 'mailer', utm_medium: 'direct_mail', landing: '/sale-booking' }, 'Offline', 'Mailer'),
          visit(ownEmail, 'Own', 'Email'),
        ],
      }),
      [],
      { credit: 'last', by: 'channel' }
    );
    expect(rows.map((r) => r.label).sort()).toEqual([
      'Link on another site',
      'Our own emails and print',
      'QR codes, mailers, TV',
      'Typed the address or a bookmark',
    ]);
    // Every channel name fits the one line the table gives a short name.
    for (const group of [...new Set(rows.map((r) => r.label))]) expect(group.length).toBeLessThanOrEqual(32);
  });

  test('by campaign, a visit that was not an ad never lands on a paid campaign of the same name', () => {
    // $100 of Meta spend on "Spring Sale". One booking through the ad, one
    // through an ordinary Facebook post tagged with the same campaign name, and
    // one through an email that names it too.
    const spend = [spendLine('2026-12-02', 'meta', '777', 'Spring Sale', 10_000)];
    const ad: Touch = { fbclid: 'click-f-7', utm_source: 'facebook', utm_medium: 'cpc', utm_campaign: 'SPRING SALE', landing: '/sale-booking' };
    const post: Touch = { utm_source: 'facebook', utm_medium: 'social', utm_campaign: 'spring sale', landing: '/sale-booking' };
    const email: Touch = { utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'Spring Sale', utm_id: 'nl-12', landing: '/sale-booking' };
    const booked = (touch: Touch, group: string, name: string, sale: number | null): BookingReportRow => ({
      ...BOOKINGS[0],
      ...record(touch, group, name, { touches: [touch] }),
      outcome: sale ? 'sold' : null,
      sale_cents: sale,
      paid_via: sale ? 'showroom' : null,
    });
    const convs = toConversions({
      bookings: [
        booked(ad, 'Paid Social', 'Facebook ad', null),
        booked(post, 'Organic Social', 'Facebook (not an ad)', 100_001),
        booked(email, 'Email', 'Email', null),
      ],
    });
    const rows = groupRows(convs, spend, { credit: 'last', by: 'campaign' });
    expect(rows).toHaveLength(3);
    // The ad's row: its one booking, and the whole $100 for it.
    expect(rows.find((r) => r.key === 'c:meta|777')).toMatchObject({
      label: 'Spring Sale',
      detail: 'Meta · 777',
      bookings: 1,
      bought: 0,
      showroom: 0,
      spend: 10_000,
      cost: 10_000,
    });
    // The post and the email each have a row of their own, with their channel under the name and no spend.
    expect(rows.find((r) => r.key === 'n:Organic Social|spring sale')).toMatchObject({
      label: 'spring sale',
      detail: 'Organic Social',
      bookings: 1,
      bought: 1,
      showroom: 100_001,
      spend: null,
      cost: null,
    });
    expect(rows.find((r) => r.key === 'n:Email|nl-12')).toMatchObject({ label: 'Spring Sale', detail: 'Email · nl-12', bookings: 1, spend: null });
    // The same holds when the spend lists the campaign by name only, where the keys would otherwise be the same.
    const byName = groupRows(convs, [spendLine('2026-12-02', 'meta', 'spring sale', 'Spring Sale', 10_000)], { credit: 'last', by: 'campaign' });
    expect(byName.find((r) => r.key === 'c:meta|spring sale')).toMatchObject({ bookings: 1, spend: 10_000, cost: 10_000 });
    expect(byName.find((r) => r.key === 'n:Organic Social|spring sale')).toMatchObject({ bookings: 1, spend: null });
    // By channel nothing changes: the post was never in Paid Social.
    const channels = groupRows(convs, spend, { credit: 'last', by: 'channel' });
    expect(row(channels, 'Paid Social')).toMatchObject({ bookings: 1, spend: 10_000, cost: 10_000 });
    expect(row(channels, 'Organic Social')).toMatchObject({ bookings: 1, spend: null });
    // Our own email and a mailer say which they are under the campaign name.
    const own = groupRows(
      toConversions({
        signups: [
          { ...SIGNUPS[0], ...record(ownEmail, 'Own', 'Email', { touches: [ownEmail] }) },
          { ...SIGNUPS[0], ...record({ utm_source: 'mailer', utm_medium: 'direct_mail', utm_campaign: 'spring-mailer' }, 'Offline', 'Mailer', {}) },
        ],
      }),
      [],
      { credit: 'last', by: 'campaign' }
    );
    expect(own.map((r) => [r.label, r.detail]).sort()).toEqual([
      ['sleep-guide', 'Our own emails and print'],
      ['spring-mailer', 'QR codes, mailers, TV'],
    ]);
  });

  test('an order that kept only a campaign name joins the one Unknown row', () => {
    const named: OrderReportRow = { ...ORDERS[1], channel: null, utm_campaign: 'old-campaign' };
    const bare: OrderReportRow = { ...ORDERS[1], channel: null, order_number: 'BB-261201-DDDDDD' };
    const rows = groupRows(toConversions({ orders: [named, bare] }), [], { credit: 'last', by: 'channel' });
    expect(rows.map((r) => [r.label, r.orders])).toEqual([['Unknown', 2]]);
    // By campaign the name it kept is still shown.
    const byCampaign = groupRows(toConversions({ orders: [named, bare] }), [], { credit: 'last', by: 'campaign' });
    expect(byCampaign.map((r) => [r.label, r.orders]).sort()).toEqual([
      ['Unknown', 1],
      ['old-campaign', 1],
    ]);
  });

  test('spend that could not be read leaves the spend columns empty, not zero, and the table says which columns', () => {
    const rows = groupRows(convs, null, { credit: 'last', by: 'channel' });
    expect(rows.every((r) => r.spend === null && r.cost === null)).toBe(true);
    expect(row(rows, 'Paid Social')).toMatchObject({ orders: 1 });
    const settings = { credit: 'last', by: 'channel', sort: 'bookings', dir: 'desc' } as const;
    expect(buildOverview({ ...WEEK, spend: null }, null, settings, PERIODS).table?.unread).toEqual(['spend', 'cost']);
    // Read, and simply none: nothing is marked.
    expect(buildOverview({ ...WEEK, spend: [] }, null, settings, PERIODS).table?.unread).toEqual([]);
    expect(buildOverview(WEEK, null, settings, PERIODS).table?.unread).toEqual([]);
  });

  test('by ad, keyword, landing page, booking page, device and state', () => {
    const ad = table('ad');
    expect(row(ad, 'showroom-visit')).toMatchObject({ bookings: 1, bought: 1 });
    expect(row(ad, 'couple-video')).toMatchObject({ detail: '911', orders: 1, online: 85_000 });
    expect(row(ad, 'Not tagged')).toMatchObject({ bookings: 2, orders: 1, signups: 2 });

    const keyword = table('keyword');
    expect(row(keyword, 'mattress store near me')).toMatchObject({ bookings: 1, showroom: 250_000 });
    expect(row(keyword, 'Not tagged')).toMatchObject({ bookings: 2, orders: 2, signups: 2 });

    const landing = table('landing');
    expect(row(landing, '/sale-booking')).toMatchObject({ bookings: 1 });
    expect(row(landing, '/')).toMatchObject({ bookings: 1, signups: 1 });
    expect(row(landing, '/studio-go')).toMatchObject({ orders: 1 });
    expect(row(landing, 'Not recorded')).toMatchObject({ bookings: 1, orders: 1, signups: 1 });
    // The landing page follows the credit: under "first visit" the search booking landed on the ad's page.
    expect(row(table('landing', 'first'), '/studio-go')).toMatchObject({ bookings: 1, orders: 1 });

    const page = table('page');
    expect(row(page, '/sale-booking')).toMatchObject({ bookings: 1 });
    expect(row(page, '/appointment')).toMatchObject({ bookings: 1 });
    expect(row(page, '/checkout')).toMatchObject({ orders: 1 });
    expect(row(page, '/sleep-guide')).toMatchObject({ signups: 1 });

    const device = table('device');
    expect(row(device, 'Phone')).toMatchObject({ bookings: 2, orders: 1 });
    expect(row(device, 'Desktop')).toMatchObject({ bookings: 1 });

    const state = table('state');
    expect(row(state, 'IL')).toMatchObject({ bookings: 1, orders: 1 });
    expect(row(state, 'IN')).toMatchObject({ bookings: 1 });
    expect(row(state, 'Canada')).toMatchObject({ bookings: 1 });

    for (const rows of [ad, keyword, landing, page, device, state]) {
      // Staff entries and bookings without a record keep their own rows in every breakdown.
      expect(row(rows, 'Entered by staff')).toMatchObject({ bookings: 1 });
      expect(row(rows, 'Unknown')).toMatchObject({ bookings: 1, signups: 1 });
      // The platforms report spend per campaign, not per ad, page or device.
      expect(rows.every((r) => r.spend === null && r.cost === null)).toBe(true);
    }
  });

  test('a region is shown as the state in the US and as the country elsewhere', () => {
    expect(stateLabel('US-IL')).toBe('IL');
    expect(stateLabel('us-wi')).toBe('WI');
    expect(stateLabel('CA-ON')).toBe('Canada');
    expect(stateLabel('MX-CMX')).toBe('Mexico');
    expect(stateLabel('GB-ENG')).toBe('United Kingdom');
    expect(stateLabel(null)).toBe('Not recorded');
    expect(stateLabel('Illinois')).toBe('Not recorded');
    expect(stateLabel('US')).toBe('Not recorded');
  });

  test('sorting: by any column either way, empty cells last, equal rows by name', () => {
    const rows = table('channel');
    expect(sortRows(rows, 'bookings', 'desc').map((r) => r.label)).toEqual([
      'Paid Search',
      'Entered by staff',
      'Organic Search',
      'Unknown',
      'Email',
      'Paid Social',
    ]);
    expect(sortRows(rows, 'bookings', 'asc').map((r) => r.label)).toEqual([
      'Email',
      'Paid Social',
      'Entered by staff',
      'Organic Search',
      'Unknown',
      'Paid Search',
    ]);
    expect(sortRows(rows, 'name', 'asc').map((r) => r.label)).toEqual([
      'Email',
      'Entered by staff',
      'Organic Search',
      'Paid Search',
      'Paid Social',
      'Unknown',
    ]);
    expect(sortRows(rows, 'name', 'desc')[0].label).toBe('Unknown');
    // Rows with no spend stay at the bottom whichever way the column is sorted.
    expect(sortRows(rows, 'spend', 'desc').slice(0, 2).map((r) => r.label)).toEqual(['Paid Search', 'Paid Social']);
    expect(sortRows(rows, 'spend', 'asc').slice(0, 2).map((r) => r.label)).toEqual(['Paid Social', 'Paid Search']);
    expect(sortRows(rows, 'cost', 'asc')[0].label).toBe('Paid Search');
    expect(sortRows(rows, 'online', 'desc')[0].label).toBe('Paid Social');
    // The list handed in is left as it was.
    const before = rows.map((r) => r.label);
    sortRows(rows, 'name', 'desc');
    expect(rows.map((r) => r.label)).toEqual(before);
  });
});

test.describe('the charts', () => {
  const convs = toConversions(WEEK);

  test('bookings and orders per day, with a zero for every quiet day', () => {
    expect(dailySeries(convs, FROM, TO)).toEqual([
      { day: '2026-11-27', bookings: 0, orders: 0 },
      { day: '2026-11-28', bookings: 0, orders: 0 },
      { day: '2026-11-29', bookings: 0, orders: 0 },
      { day: '2026-11-30', bookings: 0, orders: 0 },
      { day: '2026-12-01', bookings: 2, orders: 1 },
      { day: '2026-12-02', bookings: 2, orders: 0 },
      // The 11:30 PM booking is on the 3rd, where Chicago's calendar puts it.
      { day: '2026-12-03', bookings: 1, orders: 1 },
    ]);
    expect(dailySeries([], TO, TO)).toEqual([{ day: TO, bookings: 0, orders: 0 }]);
  });

  test('a month is drawn by day, 90 days by week and a year by month', () => {
    expect([7, 30, 31].map(trendGrain)).toEqual(['day', 'day', 'day']);
    expect([32, 90, 120].map(trendGrain)).toEqual(['week', 'week', 'week']);
    expect([121, 365, 366].map(trendGrain)).toEqual(['month', 'month', 'month']);
    for (const r of RANGES) expect(trendGrain(r.days), r.label).toBe({ '7': 'day', '30': 'day', '90': 'week', '365': 'month' }[r.key]);
  });

  test('per day: one point for each day of the range', () => {
    const trend = trendSeries(convs, FROM, TO);
    expect(trend.grain).toBe('day');
    expect(trend.points).toHaveLength(7);
    expect(trend.points.slice(-3)).toEqual([
      { from: '2026-12-01', to: '2026-12-01', days: 1, short: false, bookings: 2, orders: 1 },
      { from: '2026-12-02', to: '2026-12-02', days: 1, short: false, bookings: 2, orders: 0 },
      { from: '2026-12-03', to: '2026-12-03', days: 1, short: false, bookings: 1, orders: 1 },
    ]);
  });

  test('per week: seven days at a time counted back from the last day, so the newest week is always whole', () => {
    // 90 days ending Dec 3, 2026: twelve whole weeks, and the six days the range began with.
    const { from, to } = reportPeriods('90', new Date('2026-12-04T05:30:00Z'));
    const trend = trendSeries(convs, from, to);
    expect(trend.grain).toBe('week');
    expect(trend.points).toHaveLength(13);
    expect(trend.points[0]).toEqual({ from: '2026-09-05', to: '2026-09-10', days: 6, short: true, bookings: 0, orders: 0 });
    expect(trend.points[1]).toMatchObject({ from: '2026-09-11', to: '2026-09-17', days: 7, short: false });
    // The made-up week is exactly the newest point, the 11:30 PM booking included.
    expect(trend.points[12]).toEqual({ from: FROM, to: TO, days: 7, short: false, bookings: 5, orders: 2 });
    expect(trend.points.slice(1).every((p) => p.days === 7 && !p.short)).toBe(true);
    // The points follow each other without a gap or an overlap, and cover the range exactly.
    expect(trend.points[0].from).toBe(from);
    expect(trend.points[12].to).toBe(to);
    trend.points.slice(1).forEach((p, i) => expect(p.from).toBe(addDays(trend.points[i].to, 1)));
    expect(trend.points.reduce((sum, p) => sum + p.days, 0)).toBe(90);
    // A range of whole weeks has no short point.
    expect(trendSeries([], '2026-11-06', TO, 'week').points.map((p) => [p.from, p.to, p.short])).toEqual([
      ['2026-11-06', '2026-11-12', false],
      ['2026-11-13', '2026-11-19', false],
      ['2026-11-20', '2026-11-26', false],
      ['2026-11-27', '2026-12-03', false],
    ]);
  });

  test('per month: each point ends on the same day of the month as the range does', () => {
    const { from, to } = reportPeriods('365', new Date('2026-12-04T05:30:00Z'));
    const trend = trendSeries(convs, from, to);
    expect(trend.grain).toBe('month');
    expect(trend.points.map((p) => [p.from, p.to])).toEqual([
      ['2025-12-04', '2026-01-03'],
      ['2026-01-04', '2026-02-03'],
      ['2026-02-04', '2026-03-03'],
      ['2026-03-04', '2026-04-03'],
      ['2026-04-04', '2026-05-03'],
      ['2026-05-04', '2026-06-03'],
      ['2026-06-04', '2026-07-03'],
      ['2026-07-04', '2026-08-03'],
      ['2026-08-04', '2026-09-03'],
      ['2026-09-04', '2026-10-03'],
      ['2026-10-04', '2026-11-03'],
      ['2026-11-04', '2026-12-03'],
    ]);
    expect(trend.points.every((p) => !p.short)).toBe(true);
    expect(trend.points.map((p) => p.days)).toEqual([31, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30]);
    expect(trend.points[11]).toMatchObject({ bookings: 5, orders: 2 });
    expect(trend.points.slice(0, 11).every((p) => p.bookings === 0 && p.orders === 0)).toBe(true);

    // A range that ends on the 31st: shorter months end on their own last day, and nothing is counted twice.
    const marchEnd = trendSeries([], '2025-04-01', '2026-03-31', 'month').points;
    expect(marchEnd.map((p) => p.to).slice(-5)).toEqual(['2025-11-30', '2025-12-31', '2026-01-31', '2026-02-28', '2026-03-31']);
    expect(marchEnd[0]).toMatchObject({ from: '2025-04-01', to: '2025-04-30', short: false });
    marchEnd.slice(1).forEach((p, i) => expect(p.from).toBe(addDays(marchEnd[i].to, 1)));
    expect(marchEnd.reduce((sum, p) => sum + p.days, 0)).toBe(365);

    // A year with Feb 29 in it is 366 days long, and "12 months" is 365: the oldest month is a day short and says so.
    const leap = reportPeriods('365', new Date('2028-03-11T05:30:00Z'));
    const leapPoints = trendSeries([], leap.from, leap.to).points;
    expect(leapPoints).toHaveLength(12);
    expect(leapPoints[0]).toMatchObject({ from: '2027-03-12', to: '2027-04-10', days: 30, short: true });
    expect(leapPoints.reduce((sum, p) => sum + p.days, 0)).toBe(365);
  });

  test('every booking and order of the range is in exactly one point, however it is drawn', () => {
    const now = new Date('2026-12-04T05:30:00Z');
    for (const r of RANGES) {
      const periods = reportPeriods(r.key, now);
      const sample = toConversions(sampleRows(periods).current);
      const trend = trendSeries(sample, periods.from, periods.to);
      expect(trend.points.reduce((sum, p) => sum + p.bookings, 0), r.label).toBe(sample.filter((c) => c.kind === 'booking').length);
      expect(trend.points.reduce((sum, p) => sum + p.orders, 0), r.label).toBe(sample.filter((c) => c.kind === 'order').length);
      expect(trend.points.reduce((sum, p) => sum + p.days, 0), r.label).toBe(r.days);
    }
  });

  test('days from first visit to booking', () => {
    const chart = daysToBook(convs);
    // The Google ad visit was Nov 28, the booking Dec 3: five days. The Instagram ad and its booking were the same day.
    expect(Object.fromEntries(chart.buckets.map((b) => [b.label, b.count]))).toEqual({
      'Same day': 1,
      '1 day': 0,
      '2 to 3 days': 0,
      '4 to 7 days': 1,
      '8 to 14 days': 0,
      '15 to 30 days': 0,
      '31 days or more': 0,
    });
    // Four bookings are not staff entries, and two of them have an arrival on record.
    expect(chart).toMatchObject({ counted: 2, outOf: 4 });
    expect(chart.buckets.map((b) => b.label)).toEqual(WAIT_BUCKETS.map((b) => b.label));
  });

  test('the edges of each bucket, counted in showroom days', () => {
    const waited = (firstVisit: string, bookedAt: string) => {
      const booking: BookingReportRow = {
        ...BOOKINGS[0],
        touches: [{ ...googleSearch, at: firstVisit }],
        at: bookedAt,
        day: showroomDay(bookedAt)!,
      };
      return daysToBook(toConversions({ bookings: [booking] })).buckets.find((b) => b.count === 1)?.label;
    };
    // 11:10 PM, then 9 the next morning: one day, though only ten hours passed.
    expect(waited('2026-12-03T05:10:00Z', '2026-12-03T15:00:00Z')).toBe('1 day');
    // 12:10 AM and 11:50 PM of the same day: same day, though almost 24 hours passed.
    expect(waited('2026-12-02T06:10:00Z', '2026-12-03T05:50:00Z')).toBe('Same day');
    const at = (daysBefore: number) => `${addDays('2026-12-03', -daysBefore)}T18:00:00Z`;
    const booked = '2026-12-03T18:00:00Z';
    expect([0, 1, 2, 3, 4, 7, 8, 14, 15, 30, 31, 80].map((n) => waited(at(n), booked))).toEqual([
      'Same day',
      '1 day',
      '2 to 3 days',
      '2 to 3 days',
      '4 to 7 days',
      '4 to 7 days',
      '8 to 14 days',
      '8 to 14 days',
      '15 to 30 days',
      '15 to 30 days',
      '31 days or more',
      '31 days or more',
    ]);
    // A device whose clock runs ahead dates its first visit after the booking: same day, never a negative wait.
    expect(waited('2026-12-05T18:00:00Z', booked)).toBe('Same day');
    // The earliest arrival counts, wherever it sits in the list, and one with no time is skipped.
    const mixed: BookingReportRow = {
      ...BOOKINGS[0],
      touches: [{ landing: '/' }, { ...googleSearch, at: at(2) }, { ...googleAd, at: at(9) }, { ...bookmark, at: 'nonsense' }],
      at: booked,
      day: '2026-12-03',
    };
    expect(daysToBook(toConversions({ bookings: [mixed] })).buckets.find((b) => b.count)?.label).toBe('8 to 14 days');
    // No time on any arrival: the booking is counted as "not on record".
    const untimed: BookingReportRow = { ...BOOKINGS[0], touches: [{ landing: '/' }] };
    expect(daysToBook(toConversions({ bookings: [untimed] }))).toMatchObject({ counted: 0, outOf: 1 });
  });

  test('the wait is counted from the first visit, also when that was a typed address, and the credit stays where it was', () => {
    // Typed the address on Nov 20, clicked the Google ad on Nov 28, booked on Dec 3.
    // The browser lists only the ad. The site saves the typed visit in front of it, for its date.
    const typed: Touch = { landing: '/', at: '2026-11-20T18:00:00.000Z', date_only: true };
    const withFirstVisit: BookingReportRow = { ...BOOKINGS[0], touches: [typed, googleAd, bookmark] };
    const [counted] = toConversions({ bookings: [withFirstVisit] });
    const [asBefore] = toConversions({ bookings: [BOOKINGS[0]] });
    const bucket = (conv: Conversion) => daysToBook([conv]).buckets.find((b) => b.count === 1)?.label;
    // Thirteen days from the first visit. Saved without it, the same booking read as five days from the ad.
    expect(bucket(counted)).toBe('8 to 14 days');
    expect(bucket(asBefore)).toBe('4 to 7 days');
    // The chart's words for what it counts from: its caption, its table's first column, its description.
    expect([WAIT_COUNTED_FROM, WAIT_TABLE_HEAD, WAIT_DESCRIBED_AS]).toEqual([
      'From the first visit on record',
      'First visit to booking',
      'Counted from the first visit on record',
    ]);
    for (const words of [WAIT_COUNTED_FROM, WAIT_TABLE_HEAD, WAIT_DESCRIBED_AS]) expect(words).not.toMatch(/ad or link/i);

    // Who gets the booking is the same with the first visit saved as without it, under every rule and in every table.
    for (const c of CREDITS) {
      expect(creditsFor(counted, c.key), c.key).toEqual(creditsFor(asBefore, c.key));
      for (const d of DIMENSIONS) {
        const table = (conv: Conversion) => groupRows([conv], SPEND, { credit: c.key, by: d.key }).map((r) => [r.label, numbers(r)]);
        expect(table(counted), `${c.key} by ${d.key}`).toEqual(table(asBefore));
      }
    }
    // Also when nothing after it came through an ad: our own email keeps what it had.
    const own: BookingReportRow = { ...BOOKINGS[0], ...record(ownEmail, 'Own', 'Email', { touches: [typed, ownEmail] }) };
    const ownBefore: BookingReportRow = { ...own, touches: [ownEmail] };
    for (const c of CREDITS) {
      expect(creditsFor(toConversions({ bookings: [own] })[0], c.key), c.key).toEqual(creditsFor(toConversions({ bookings: [ownBefore] })[0], c.key));
      expect(creditsFor(toConversions({ bookings: [own] })[0], c.key).map((share) => share.group), c.key).toEqual(['Own']);
    }
    // And when nothing usable was saved beside the list, so every arrival is sorted from the list alone.
    const unsaved: Conversion = { ...counted, storedGroup: UNKNOWN };
    for (const c of CREDITS) expect(creditsFor(unsaved, c.key).map((share) => share.touch), c.key).not.toContainEqual(typed);
    // A typed visit that looks just like the credited arrival is not taken for it.
    const sameLanding: Touch = { landing: '/sale-booking', at: '2026-11-20T18:00:00.000Z', date_only: true };
    const bare: Touch = { click_kinds: 'gclid', landing: '/sale-booking', at: '2026-11-28T15:00:00.000Z' };
    const [alike] = toConversions({ bookings: [{ ...BOOKINGS[0], ...record({ landing: '/sale-booking' }, 'Paid Search', 'Google ad', { touches: [sameLanding, bare] }) }] });
    for (const c of CREDITS) expect(creditsFor(alike, c.key), c.key).toEqual([{ weight: 1, group: 'Paid Search', touch: bare, saved: true }]);
    // Nor when it is the only entry that looks like the saved record, in a list that is not this
    // booking's story (no arrival in it is the credited one). The first visit was never an arrival
    // the site chose from, so the list is not trusted and the saved record takes all of it.
    const elsewhere: Touch = { utm_source: 'newsletter', utm_medium: 'email', landing: '/appointment', at: '2026-11-29T15:00:00.000Z' };
    const [onlyTheFirstVisit] = toConversions({ bookings: [{ ...BOOKINGS[0], ...record({ landing: '/sale-booking' }, 'Paid Search', 'Google ad', { touches: [sameLanding, elsewhere] }) }] });
    for (const c of CREDITS) {
      expect(creditsFor(onlyTheFirstVisit, c.key), c.key).toEqual([{ weight: 1, group: 'Paid Search', touch: onlyTheFirstVisit.stored, saved: true }]);
    }
    // The wait is still counted from it.
    expect(bucket(onlyTheFirstVisit)).toBe('8 to 14 days');
  });

  test('when people book, by weekday and hour in Chicago', () => {
    const grid = bookingTimes(convs);
    expect(grid.total).toBe(5);
    expect(grid.max).toBe(1);
    const filled: string[] = [];
    grid.cells.forEach((hours, weekday) => hours.forEach((n, hour) => n && filled.push(`${weekday}@${hour}x${n}`)));
    expect(filled.sort()).toEqual(
      [
        '1@9x1', // Tuesday 9 AM
        '1@12x1', // Tuesday noon
        '2@10x1', // Wednesday 10 AM
        '2@15x1', // Wednesday 3 PM
        '3@23x1', // Thursday 11 PM: 05:30 UTC on Friday
      ].sort()
    );
    expect(grid.cells).toHaveLength(7);
    expect(grid.cells.every((hours) => hours.length === 24)).toBe(true);
    // Orders and signups are not bookings.
    expect(bookingTimes(toConversions({ orders: ORDERS, signups: SIGNUPS })).total).toBe(0);
    const twice = bookingTimes(toConversions({ bookings: [BOOKINGS[0], { ...BOOKINGS[0], at: '2026-12-11T05:45:00Z' }] }));
    expect(twice).toMatchObject({ max: 2, total: 2 });
    expect(twice.cells[3][23]).toBe(2);
  });
});

test.describe('the whole page', () => {
  const params = { credit: 'last', by: 'channel', sort: 'bookings', dir: 'desc' } as const;

  test('tiles, with the change against the week before', () => {
    const { tiles } = buildOverview(WEEK, WEEK_BEFORE, params, PERIODS);
    expect(tiles.map((t) => t.label)).toEqual([
      'Bookings',
      'Showed up',
      'Bought',
      'Showroom sales',
      'Online orders',
      'Online sales',
      'Signups',
      'Ad spend',
      'Cost per booking',
    ]);
    expect(Object.fromEntries(tiles.map((t) => [t.key, t.value]))).toEqual(WEEK_TOTALS);
    expect(Object.fromEntries(tiles.map((t) => [t.key, t.change]))).toEqual({
      bookings: 4, // 5 against 1
      // Never compared: staff fill these in after the visit, so this week's bookings are mostly still to come in.
      showed: null,
      bought: null,
      showroom: null,
      // Nothing the week before: no change is shown, not "up by infinity".
      orders: null,
      online: null,
      signups: null,
      spend: 1.375, // $190 against $80
      cost: -0.525, // $38 against $80
    });
    expect(tiles.every((t) => !t.failed)).toBe(true);
    expect(tiles.find((t) => t.key === 'cost')).toMatchObject({ upIsGood: false, money: true });
    expect(tiles.find((t) => t.key === 'spend')).toMatchObject({ upIsGood: null });
    expect(tiles.find((t) => t.key === 'bookings')).toMatchObject({ upIsGood: true, money: false });
  });

  test('what staff enter after the visit is never compared with the period before', () => {
    // The week before had more showing up, more sales and more showroom money than this week.
    const sold: BookingReportRow = { ...PREV_BOOKINGS[0], outcome: 'sold', sale_cents: 900_000, paid_via: 'showroom' };
    const busier: PeriodRows = { ...WEEK_BEFORE, bookings: [sold, sold, sold, sold] };
    const { tiles } = buildOverview(WEEK, busier, params, PERIODS);
    const tile = (key: string) => tiles.find((t) => t.key === key);
    expect(tile('showed')).toMatchObject({ value: 3, change: null, failed: false });
    expect(tile('bought')).toMatchObject({ value: 2, change: null, failed: false });
    expect(tile('showroom')).toMatchObject({ value: 250_000, change: null, failed: false });
    // The numbers that are complete the moment they happen are compared as usual.
    expect(tile('bookings')).toMatchObject({ value: 5, change: 0.25 });
    expect(tile('cost')).toMatchObject({ value: 3_800, change: 0.9 });
  });

  test('no period before, or an empty one: every change is hidden', () => {
    for (const before of [null, { bookings: [], orders: [], signups: [], spend: [] }]) {
      const { tiles } = buildOverview(WEEK, before, params, PERIODS);
      expect(tiles.map((t) => t.change)).toEqual(new Array(9).fill(null));
      expect(tiles.find((t) => t.key === 'bookings')?.value).toBe(5);
    }
  });

  test('the table, sorted as asked, with the totals under it', () => {
    const { table } = buildOverview(WEEK, WEEK_BEFORE, params, PERIODS);
    expectChannelTable(table!.rows);
    expect(table!.rows[0].label).toBe('Paid Search');
    expect(numbers(table!.total)).toEqual(WEEK_TOTALS);
    const byName = buildOverview(WEEK, null, { ...params, sort: 'name', dir: 'asc' }, PERIODS).table!;
    expect(byName.rows[0].label).toBe('Email');
  });

  test('a part that could not be read takes down only what is built from it', () => {
    const noSpend = buildOverview({ ...WEEK, spend: null }, WEEK_BEFORE, params, PERIODS);
    expect(noSpend.tiles.filter((t) => t.failed).map((t) => t.key)).toEqual(['spend', 'cost']);
    expect(noSpend.tiles.find((t) => t.key === 'bookings')).toMatchObject({ value: 5, change: 4 });
    expect(noSpend.table!.total).toMatchObject({ bookings: 5, spend: null, cost: null });
    // The table is still built, and says which of its columns it could not fill.
    expect(noSpend.table!.unread).toEqual(['spend', 'cost']);
    expect(noSpend.table!.rows.every((r) => r.spend === null && r.cost === null)).toBe(true);
    expect(noSpend.trend).not.toBeNull();

    const noOrders = buildOverview({ ...WEEK, orders: null }, WEEK_BEFORE, params, PERIODS);
    expect(noOrders.tiles.filter((t) => t.failed).map((t) => t.key)).toEqual(['orders', 'online']);
    expect(noOrders).toMatchObject({ trend: null, table: null });
    expect(noOrders.wait).not.toBeNull();
    expect(noOrders.times).not.toBeNull();

    const noBookings = buildOverview({ ...WEEK, bookings: null }, WEEK_BEFORE, params, PERIODS);
    expect(noBookings.tiles.filter((t) => t.failed).map((t) => t.key)).toEqual(['bookings', 'showed', 'bought', 'showroom', 'cost']);
    expect(noBookings).toMatchObject({ trend: null, table: null, wait: null, times: null });
    expect(noBookings.tiles.find((t) => t.key === 'signups')).toMatchObject({ value: 3, failed: false });

    // The period before could not be read: the number stands, the change is hidden.
    const noBefore = buildOverview(WEEK, { ...WEEK_BEFORE, bookings: null }, params, PERIODS);
    expect(noBefore.tiles.find((t) => t.key === 'bookings')).toMatchObject({ value: 5, change: null, failed: false });
    expect(noBefore.tiles.find((t) => t.key === 'spend')).toMatchObject({ change: 1.375 });

    const nothing = buildOverview({ bookings: null, orders: null, signups: null, spend: null }, null, params, PERIODS);
    expect(nothing.tiles.every((t) => t.failed && t.value === null && t.change === null)).toBe(true);
    expect(nothing).toMatchObject({ trend: null, table: null, wait: null, times: null });
  });

  test('an empty database is zeros and empty sections, not an error', () => {
    const empty = buildOverview({ bookings: [], orders: [], signups: [], spend: [] }, null, params, PERIODS);
    expect(Object.fromEntries(empty.tiles.map((t) => [t.key, t.value]))).toEqual({ ...none, spend: 0 });
    expect(empty.tiles.every((t) => !t.failed)).toBe(true);
    expect(empty.table).toEqual({ rows: [], total: { ...none, spend: 0 }, unread: [] });
    expect(empty.trend?.points).toHaveLength(7);
    expect(empty.trend?.points.every((p) => p.bookings === 0 && p.orders === 0)).toBe(true);
    expect(empty.wait).toMatchObject({ counted: 0, outOf: 0 });
    expect(empty.times).toMatchObject({ total: 0, max: 0 });
  });

  test('the sample is the same every time and fills every part of the page', () => {
    const now = new Date('2026-12-04T05:30:00Z');
    for (const r of RANGES) {
      const periods = reportPeriods(r.key, now);
      const sample = sampleRows(periods);
      expect(sampleRows(periods), r.label).toEqual(sample);

      const inPeriod = (rows: Array<{ day: string }>, from: string, to: string) => rows.every((x) => x.day >= from && x.day <= to);
      for (const part of ['bookings', 'orders', 'signups', 'spend'] as const) {
        expect(inPeriod(sample.current[part]!, periods.from, periods.to), `${r.label} ${part}`).toBe(true);
        expect(inPeriod(sample.previous[part]!, periods.prevFrom, periods.prevTo), `${r.label} ${part} before`).toBe(true);
      }
      // Every made-up moment falls on the showroom day it is filed under.
      for (const b of sample.current.bookings!) expect(showroomDay(b.at)).toBe(b.day);

      const overview = buildOverview(sample.current, sample.previous, params, periods);
      expect(overview.tiles.every((t) => !t.failed && t.value !== null && t.value > 0), r.label).toBe(true);
      expect(overview.tiles.filter((t) => t.change === null).map((t) => t.key), r.label).toEqual(NOT_COMPARED);
      expect(overview.trend?.points, r.label).toHaveLength({ '7': 7, '30': 30, '90': 13, '365': 12 }[r.key]);
      expect(overview.table!.rows.length).toBeGreaterThan(4);
      expect(overview.wait!.counted).toBeGreaterThan(0);
      expect(overview.times!.total).toBe(overview.tiles[0].value);
    }
    // The same day holds the same rows whichever range it is seen through.
    const week = sampleRows(reportPeriods('7', now)).current.bookings!;
    const month = sampleRows(reportPeriods('30', now)).current.bookings!;
    expect(month.filter((b) => b.day >= addDays('2026-12-03', -6))).toEqual(week);
  });

  test('whatever day the sample is opened on, even its shortest range has every tile and both special rows', () => {
    for (let n = 0; n < 21; n++) {
      const now = new Date(Date.parse('2026-12-04T05:30:00Z') + n * 86_400_000);
      const periods = reportPeriods('7', now);
      const sample = sampleRows(periods);
      const overview = buildOverview(sample.current, sample.previous, params, periods);
      const day = periods.to;
      expect(overview.tiles.filter((t) => t.failed || !t.value || t.value <= 0).map((t) => t.key), day).toEqual([]);
      expect(overview.tiles.filter((t) => t.change === null).map((t) => t.key), day).toEqual(NOT_COMPARED);
      const labels = overview.table!.rows.map((r) => r.label);
      expect(labels, day).toContain(STAFF);
      expect(labels, day).toContain(UNKNOWN);
      expect(labels, day).toContain('Paid Search');
      expect(overview.wait!.counted, day).toBeGreaterThan(0);
    }
  });
});

test.describe('showing a number', () => {
  test('money in whole dollars, counts with one decimal only when shared', () => {
    expect(fmtMoney(250_000)).toBe('$2,500');
    expect(fmtMoney(3_800)).toBe('$38');
    expect(fmtMoney(123_456)).toBe('$1,235');
    expect(fmtMoney(0)).toBe('$0');
    expect(fmtCount(5)).toBe('5');
    expect(fmtCount(1234)).toBe('1,234');
    expect(fmtCount(0.5)).toBe('0.5');
    expect(fmtCount(2.333333)).toBe('2.3');
    expect(fmtCount(0.999999)).toBe('1');
  });

  test('a change, a day and an hour', () => {
    expect(fmtChange(0.25)).toBe('25%');
    expect(fmtChange(-0.53)).toBe('53%');
    expect(fmtChange(4)).toBe('400%');
    expect(fmtChange(0.004)).toBe('under 1%');
    expect(fmtChange(25)).toBe('over 999%');
    expect(fmtDay('2026-12-03')).toBe('Dec 3');
    expect(fmtDay('2026-12-03', { year: true })).toBe('Dec 3, 2026');
    expect(fmtDay('2026-12-03', { weekday: true })).toBe('Thu, Dec 3');
    expect(fmtDay('2026-07-04', { weekday: true, year: true })).toBe('Sat, Jul 4, 2026');
    expect(fmtSpan('2026-11-27', '2026-12-03')).toBe('Nov 27 to Dec 3');
    expect(fmtSpan('2026-11-27', '2026-12-03', { year: true })).toBe('Nov 27 to Dec 3, 2026');
    expect(fmtSpan('2025-12-04', '2026-01-03', { year: true })).toBe('Dec 4, 2025 to Jan 3, 2026');
    expect(fmtSpan('2026-11-27', '2026-12-03', { short: true })).toBe('Nov 27–Dec 3');
    expect(fmtSpan('2026-12-01', '2026-12-07', { short: true })).toBe('Dec 1–7');
    expect(fmtSpan('2026-12-03', '2026-12-03', { short: true })).toBe('Dec 3');
    expect(fmtSpan('2026-12-03', '2026-12-03', { year: true })).toBe('Dec 3, 2026');
    expect([0, 1, 11, 12, 13, 23].map(fmtHour)).toEqual(['12 AM', '1 AM', '11 AM', '12 PM', '1 PM', '11 PM']);
  });
});

// ── 2. The SQL, on a real database ──────────────────────────────────────────

test.describe('the report queries', () => {
  // One database for this part, and the tests in order: the first one seeds the week.
  test.describe.configure({ mode: 'default' });

  let db: TestDb;
  /** The ids the database gave the week's bookings and signups, in the order of BOOKINGS and SIGNUPS. */
  const ids = { bookings: [] as number[], signups: [] as number[] };

  test.beforeAll(async () => {
    db = await makeTestDb();
  });
  test.afterAll(async () => {
    await db.close();
  });

  function contextOf(kind: TrackingContextInput['kind'], ref: string, o: OriginColumns): TrackingContextInput {
    return {
      kind,
      ref,
      event_id: null,
      opted_out: false,
      internal: o.internal,
      ga_client_id: null,
      ga_session_id: null,
      fbp: null,
      fbc: null,
      click_ids: {},
      channel_group: o.channel_group as TrackingContextInput['channel_group'],
      channel: o.channel,
      utm_source: o.utm_source,
      utm_medium: o.utm_medium,
      utm_campaign: o.utm_campaign,
      utm_content: o.utm_content,
      utm_term: o.utm_term,
      utm_id: o.utm_id,
      campaign_id: o.campaign_id,
      adset_id: null,
      ad_id: o.ad_id,
      referrer: o.referrer,
      landing: o.landing,
      touches: o.touches,
      page: o.page,
      device: o.device as TrackingContextInput['device'],
      region: o.region,
      value_cents: null,
    };
  }

  async function addBooking(b: BookingReportRow): Promise<number> {
    const [{ id }] = await db.q<{ id: number }>`
      insert into reservations (name, email, location, created_at)
      values ('Test Customer', 'customer@example.com', 'elmhurst', ${b.at}::timestamptz)
      returning id::int as id
    `;
    if (b.tracked) expect(await insertContext(db.q, contextOf('booking', String(id), b))).toBe(true);
    if (b.outcome) {
      await db.q`
        insert into booking_outcomes (reservation_id, outcome, sale_cents, paid_via)
        values (${id}, ${b.outcome}, ${b.sale_cents}, ${b.paid_via})
      `;
    }
    return id;
  }

  async function addOrder(o: OrderReportRow, own: { channel: string | null; utm_source: string | null }): Promise<string> {
    const session = `cs_test_${o.order_number}`;
    await db.q`
      insert into web_orders
        (stripe_session_id, order_number, paid_at, fulfillment, currency,
         subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents, channel, utm_source)
      values
        (${session}, ${o.order_number}, ${o.at}::timestamptz, 'ship', 'USD',
         ${o.subtotal_cents}, ${o.discount_cents}, 0, ${o.total_cents - (o.subtotal_cents - o.discount_cents)}, ${o.total_cents},
         ${own.channel}, ${own.utm_source})
    `;
    if (o.tracked) expect(await insertContext(db.q, contextOf('checkout', o.order_number, o))).toBe(true);
    return session;
  }

  async function addRefund(session: string, id: string, cents: number, status: string): Promise<void> {
    await db.q`
      insert into web_order_refunds (stripe_refund_id, stripe_session_id, amount_cents, status, refunded_at)
      values (${id}, ${session}, ${cents}, ${status}, now())
    `;
  }

  async function addSignup(s: SignupReportRow, email: string): Promise<number> {
    const [{ id }] = await db.q<{ id: number }>`
      insert into subscribes (email, source, utm_source, utm_medium, utm_campaign, created_at)
      values (${email}, 'footer-newsletter',
              ${s.tracked ? 'saved-on-the-signup' : s.utm_source}, ${s.tracked ? null : s.utm_medium},
              ${s.tracked ? null : s.utm_campaign}, ${s.at}::timestamptz)
      returning id::int as id
    `;
    if (s.tracked) expect(await insertContext(db.q, contextOf('signup', String(id), s))).toBe(true);
    return id;
  }

  async function addSpend(rows: AdSpendRow[]): Promise<void> {
    for (const s of rows) {
      await db.q`
        insert into ad_spend (day, platform, campaign_key, campaign, cost_cents, clicks, impressions)
        values (${s.day}::date, ${s.platform}, ${s.campaign_key}, ${s.campaign}, ${s.cost_cents}, ${s.clicks}, ${s.impressions})
      `;
    }
  }

  const byTime = <T extends { at: string }>(rows: T[]) => [...rows].sort((a, b) => a.at.localeCompare(b.at));
  const bySpendKey = (rows: AdSpendRow[]) =>
    [...rows].sort((a, b) => `${a.day}${a.platform}${a.campaign_key}`.localeCompare(`${b.day}${b.platform}${b.campaign_key}`));

  test('the week reads back exactly as it was saved', async () => {
    for (const b of BOOKINGS) ids.bookings.push(await addBooking(b));
    const [tracked, bare] = ORDERS;
    // A tracked order's own columns hold something else, to prove the tracking record is what is read.
    const session = await addOrder(tracked, { channel: 'Saved on the order', utm_source: 'saved-on-the-order' });
    await addOrder(bare, { channel: bare.channel, utm_source: bare.utm_source });
    await addRefund(session, 're_1', 4_400, 'succeeded');
    await addRefund(session, 're_2', 1_100, 'pending');
    await addRefund(session, 're_3', 2_000, 'failed');
    await addRefund(session, 're_4', 700, 'canceled');
    await addRefund(`cs_test_${bare.order_number}`, 're_5', 55_000, 'succeeded');
    ids.signups.push(await addSignup(SIGNUPS[0], 'one@example.com'));
    ids.signups.push(await addSignup(SIGNUPS[1], 'two@example.com'));
    ids.signups.push(await addSignup(SIGNUPS[2], 'three@example.com'));
    await addSpend(SPEND);

    // The week before, and the first half hour of the day after: neither belongs to the week.
    await addBooking(PREV_BOOKINGS[0]);
    await addSpend(PREV_SPEND);
    await addBooking({ ...NO_RECORD, id: 0, day: '2026-12-04', at: '2026-12-04T06:30:00Z', ...NO_OUTCOME });
    await addOrder({ ...ORDERS[1], order_number: 'BB-261204-CCCCCC', at: '2026-12-04T06:00:00Z' }, { channel: null, utm_source: null });
    await addSignup({ ...SIGNUPS[2], at: '2026-11-27T05:59:59Z' }, 'before@example.com');
    await addSpend([spendLine('2026-12-04', 'google', '21334455667', 'Mattress Store Search', 9_999)]);

    const read = await conversionRows(db.q, FROM, TO);
    expect(byTime(read.bookings)).toEqual(byTime(BOOKINGS.map((b, i) => ({ ...b, id: ids.bookings[i] }))));
    expect(byTime(read.orders)).toEqual(byTime(ORDERS));
    expect(byTime(read.signups)).toEqual(byTime(SIGNUPS.map((s, i) => ({ ...s, id: ids.signups[i] }))));
    expect(bySpendKey(await spendRows(db.q, FROM, TO))).toEqual(bySpendKey(SPEND));

    // Newest first, and every value in the form the page code expects from the live driver.
    expect(read.bookings.map((b) => b.at)).toEqual([...read.bookings.map((b) => b.at)].sort().reverse());
    const late = read.bookings[0];
    expect(late).toMatchObject({ day: '2026-12-03', at: '2026-12-04T05:30:00Z', tracked: true, internal: false });
    expect(typeof late.id).toBe('number');
    expect(typeof late.sale_cents).toBe('number');
    expect(late.touches).toEqual([googleAd, bookmark]);
    expect(typeof read.orders[0].refunded_cents).toBe('number');
    expect(typeof read.orders[0].total_cents).toBe('number');
    // The site the credited arrival came from is read too: it is how that arrival is found in the list.
    expect(read.bookings.find((b) => b.id === ids.bookings[1])).toMatchObject({ referrer: 'https://www.google.com/', landing: '/' });
    const [spend] = await spendRows(db.q, TO, TO);
    expect(spend.day).toBe('2026-12-03');
    expect(typeof spend.cost_cents).toBe('number');
    expect(typeof spend.clicks).toBe('number');
  });

  test('the edges of a range are Chicago days, on both sides', async () => {
    // 11:30 PM on Dec 3 is in a range that ends Dec 3. 12:30 AM on Dec 4 is not.
    const lastDay = await bookingRows(db.q, TO, TO);
    expect(lastDay.map((b) => b.at)).toEqual(['2026-12-04T05:30:00Z']);
    const nextDay = await bookingRows(db.q, '2026-12-04', '2026-12-04');
    expect(nextDay.map((b) => [b.day, b.at])).toEqual([['2026-12-04', '2026-12-04T06:30:00Z']]);
    // 11:59:59 PM on Nov 26 is the day before the week starts.
    const eve = await conversionRows(db.q, PREV_TO, PREV_TO);
    expect(eve.signups.map((s) => [s.day, s.at])).toEqual([['2026-11-26', '2026-11-27T05:59:59Z']]);
    expect(eve.bookings.map((b) => b.id)).toHaveLength(1);
    const order = await conversionRows(db.q, '2026-12-04', '2026-12-04');
    expect(order.orders.map((o) => [o.order_number, o.day])).toEqual([['BB-261204-CCCCCC', '2026-12-04']]);
    // A range with nothing in it, and one given backwards, are simply empty.
    expect(await conversionRows(db.q, '2026-01-01', '2026-01-07')).toEqual({ bookings: [], orders: [], signups: [] });
    expect(await bookingRows(db.q, TO, FROM)).toEqual([]);
    expect(await spendRows(db.q, '2026-01-01', '2026-01-07')).toEqual([]);
  });

  test('the database and the page code agree on the day, through both clock changes', async () => {
    const moments = [
      '2026-03-08T05:30:00Z', // 11:30 PM the night before the clocks go forward
      '2026-03-08T07:59:00Z', // 1:59 AM
      '2026-03-08T08:00:00Z', // 3:00 AM, one minute later
      '2026-03-09T04:30:00Z', // 11:30 PM, now 5 hours behind UTC
      '2026-03-09T05:30:00Z', // 12:30 AM the next day
      '2026-07-05T04:30:00Z', // 11:30 PM on a summer night
      '2026-11-01T06:30:00Z', // 1:30 AM, the first time
      '2026-11-01T07:30:00Z', // 1:30 AM again
      '2026-11-02T05:30:00Z', // 11:30 PM after the clocks went back
    ];
    for (const at of moments) await addBooking({ ...NO_RECORD, id: 0, day: '', at, ...NO_OUTCOME });
    const rows = [...(await bookingRows(db.q, '2026-03-01', '2026-03-31')), ...(await bookingRows(db.q, '2026-07-01', '2026-11-15'))];
    expect(rows).toHaveLength(moments.length);
    for (const b of rows) expect(showroomDay(b.at), b.at).toBe(b.day);
    expect(Object.fromEntries(rows.map((b) => [b.at, b.day]))).toEqual({
      '2026-03-08T05:30:00Z': '2026-03-07',
      '2026-03-08T07:59:00Z': '2026-03-08',
      '2026-03-08T08:00:00Z': '2026-03-08',
      '2026-03-09T04:30:00Z': '2026-03-08',
      '2026-03-09T05:30:00Z': '2026-03-09',
      '2026-07-05T04:30:00Z': '2026-07-04',
      '2026-11-01T06:30:00Z': '2026-11-01',
      '2026-11-01T07:30:00Z': '2026-11-01',
      '2026-11-02T05:30:00Z': '2026-11-01',
    });
    expect((await bookingRows(db.q, '2026-03-08', '2026-03-08')).map((b) => b.at).sort()).toEqual([
      '2026-03-08T07:59:00Z',
      '2026-03-08T08:00:00Z',
      '2026-03-09T04:30:00Z',
    ]);
  });

  test('the period before can be read without its visitors\' paths', async () => {
    const light = await conversionRows(db.q, FROM, TO, { paths: false });
    expect(light.bookings).toHaveLength(5);
    expect(light.bookings.every((b) => b.touches.length === 0)).toBe(true);
    expect(light.orders.every((o) => o.touches.length === 0)).toBe(true);
    expect(light.signups.every((s) => s.touches.length === 0)).toBe(true);
    // Everything the totals need is still there.
    const spend = await spendRows(db.q, FROM, TO);
    expect(numbers(totals(toConversions(light), spendBook(spend).totalCents))).toEqual(WEEK_TOTALS);
  });

  test('from the database to the numbers on the page', async () => {
    const read = async (from: string, to: string, paths: boolean): Promise<PeriodRows> => ({
      ...(await conversionRows(db.q, from, to, { paths })),
      spend: await spendRows(db.q, from, to),
    });
    const overview = buildOverview(
      await read(FROM, TO, true),
      await read(PREV_FROM, PREV_TO, false),
      { credit: 'last', by: 'channel', sort: 'bookings', dir: 'desc' },
      PERIODS
    );
    expect(Object.fromEntries(overview.tiles.map((t) => [t.key, t.value]))).toEqual(WEEK_TOTALS);
    expect(Object.fromEntries(overview.tiles.map((t) => [t.key, t.change]))).toMatchObject({
      bookings: 4,
      showed: null,
      bought: null,
      spend: 1.375,
      cost: -0.525,
    });
    expectChannelTable(overview.table!.rows);
    expect(numbers(overview.table!.total)).toEqual(WEEK_TOTALS);
    expect(overview.trend!.grain).toBe('day');
    expect(overview.trend!.points.slice(-3).map((p) => [p.to, p.bookings, p.orders])).toEqual([
      ['2026-12-01', 2, 1],
      ['2026-12-02', 2, 0],
      ['2026-12-03', 1, 1],
    ]);
    expect(overview.table!.unread).toEqual([]);
    expect(overview.wait).toMatchObject({ counted: 2, outOf: 4 });
    expect(overview.times!.cells[3][23]).toBe(1);

    const campaigns = groupRows(toConversions(await read(FROM, TO, true)), await spendRows(db.q, FROM, TO), { credit: 'first', by: 'campaign' });
    expect(numbers(row(campaigns, 'Spring Sale Video'))).toEqual({ ...none, bookings: 1, showed: 1, orders: 1, online: 85_000, spend: 6_000, cost: 6_000 });
    expect(numbers(row(campaigns, 'Mattress Store Search'))).toEqual({ ...none, bookings: 2, showed: 1, bought: 1, showroom: 250_000, spend: 12_000, cost: 6_000 });
  });

  test('arrivals are cleaned again on the way out, and a broken list reads as none', async () => {
    const id = await addBooking({ ...BOOKINGS[1], at: '2026-01-10T18:00:00Z' });
    const messy = [{ ...googleAd, made_up: 'x', utm_term: 12 }, 'not an arrival', null, { landing: '/ok' }];
    await db.q`update tracking_context set touches = ${JSON.stringify(messy)}::jsonb where kind = 'booking' and ref = ${String(id)}`;
    const [clean] = await bookingRows(db.q, '2026-01-10', '2026-01-10');
    const withoutTerm: Touch = { ...googleAd };
    delete withoutTerm.utm_term;
    expect(clean.touches).toEqual([withoutTerm, { landing: '/ok' }]);

    // What the site itself writes into an arrival comes back as written: the
    // first visit kept for its date, and the kinds of click id an arrival had.
    // Anything else under those two names does not.
    const ours = [
      { landing: '/', at: '2026-01-02T18:00:00.000Z', date_only: true },
      { landing: '/sale-booking', click_kinds: 'gclid fbclid' },
      { landing: '/a', date_only: 'yes', click_kinds: 'Cj0-A_Real_Click_Id' },
    ];
    await db.q`update tracking_context set touches = ${JSON.stringify(ours)}::jsonb where kind = 'booking' and ref = ${String(id)}`;
    const [kept] = await bookingRows(db.q, '2026-01-10', '2026-01-10');
    expect(kept.touches).toEqual([ours[0], ours[1], { landing: '/a' }]);

    await db.q`update tracking_context set touches = '{"not":"a list"}'::jsonb where kind = 'booking' and ref = ${String(id)}`;
    const [broken] = await bookingRows(db.q, '2026-01-10', '2026-01-10');
    expect(broken.touches).toEqual([]);
    expect(broken.channel_group).toBe('Organic Search');
  });

  test('a read is capped, and one that meets more rows than it may hold fails instead of reading low', async () => {
    expect(MAX_REPORT_ROWS).toBeGreaterThanOrEqual(10_000);
    expect(MAX_REPORT_ROWS).toBeLessThanOrEqual(50_000);
    // The week holds 5 bookings, 2 orders, 3 signups and 6 lines of spend. Exactly the limit is a full answer.
    expect(await bookingRows(db.q, FROM, TO, { limit: 5 })).toHaveLength(5);
    expect(await orderRows(db.q, FROM, TO, { limit: 2 })).toHaveLength(2);
    expect(await signupRows(db.q, FROM, TO, { limit: 3 })).toHaveLength(3);
    expect(await spendRows(db.q, FROM, TO, { limit: 6 })).toHaveLength(6);
    // One row more than the limit: the newest rows alone would look like an answer, so there is none.
    await expect(bookingRows(db.q, FROM, TO, { limit: 4 })).rejects.toThrow(TooManyRows);
    await expect(orderRows(db.q, FROM, TO, { limit: 1 })).rejects.toThrow(TooManyRows);
    await expect(signupRows(db.q, FROM, TO, { limit: 2 })).rejects.toThrow(TooManyRows);
    await expect(spendRows(db.q, FROM, TO, { limit: 5 })).rejects.toThrow(TooManyRows);
    await expect(conversionRows(db.q, FROM, TO, { limit: 4 })).rejects.toThrow('more than 4 bookings in one range');
    // The message names no row and no value, so it is safe to log.
    await expect(spendRows(db.q, FROM, TO, { limit: 1 })).rejects.toThrow(/^more than 1 lines of ad spend in one range$/);
  });
});

// ── 3. The screen ───────────────────────────────────────────────────────────

// Every scan goes through tests/helpers.ts `expectNoSevereViolations`, which says why.
const OVERVIEW_TITLE = 'Marketing overview · Admin · Busby';

const TILE_NAMES = COLUMNS.map((c) => c.label);

// Outside the signed-in part below, so no password is sent along.
test('without the password the overview is not shown, sample or not', async ({ request }) => {
  for (const path of ['/admin/marketing', '/admin/marketing?demo=1']) {
    const response = await request.get(`${LOCAL}${path}`, { maxRedirects: 0 });
    expect([401, 500], path).toContain(response.status());
    expect(await response.text(), path).not.toContain('Marketing overview');
  }
});

test.describe('the overview screen', () => {
  test.use({ httpCredentials: ADMIN });

  test('with the sample: every tile, chart and table row is filled in', async ({ page }) => {
    await page.goto('/admin/marketing?demo=1');
    await expect(page.getByRole('heading', { level: 1, name: 'Marketing overview' })).toBeVisible();
    await expect(page.getByText('Sample data', { exact: true })).toBeVisible();
    await expect(page.getByText('Could not load')).toHaveCount(0);
    await expect(page.getByText('No data yet')).toHaveCount(0);

    // Nine tiles, each with a number. Six show their change against the 30 days
    // before. The three that staff fill in after the visit are never compared.
    const tiles = page.locator('dl > div');
    await expect(tiles.locator('dt')).toHaveText(TILE_NAMES);
    for (const name of TILE_NAMES) {
      const tile = tiles.filter({ has: page.getByText(name, { exact: true }) });
      await expect(tile.locator('dd > span').first()).toHaveText(/^\$?[\d,]+$/);
      if (['Showed up', 'Bought', 'Showroom sales'].includes(name)) {
        await expect(tile.locator('dd p')).toHaveCount(0);
      } else {
        await expect(tile.locator('dd p')).toContainText(/(Up|Down) (under |over )?\d+% vs the 30 days before|No change vs the 30 days before/);
      }
    }

    // The three charts, each a picture with a name, a description and a table of its numbers.
    for (const name of ['Bookings and online orders per day', 'Days from first visit to booking', 'When people book']) {
      const chart = page.getByRole('img', { name: new RegExp(`^${name}`) });
      await expect(chart).toBeVisible();
      await expect(chart.locator('title').first()).toHaveText(name);
      await expect(chart.locator('desc')).not.toBeEmpty();
    }
    await expect(page.locator('figure table')).toHaveCount(3);
    await expect(page.locator('figure table').first().locator('tbody tr')).toHaveCount(30);
    await expect(page.locator('figure table').first().locator('caption')).toHaveText('Bookings and online orders per day');
    await expect(page.getByRole('img', { name: /^Bookings and online orders per day/ }).locator('rect title')).toHaveCount(30);
    await expect(page.getByRole('heading', { level: 2, name: 'Bookings and online orders per day' })).toBeVisible();
    // The wait chart says what it counts from.
    await expect(page.getByText(new RegExp(`^${WAIT_COUNTED_FROM} · \\d+ of \\d+ bookings$`))).toBeVisible();
    await expect(page.locator('figure table').nth(1).locator('thead th').first()).toHaveText(WAIT_TABLE_HEAD);

    // The table: by channel, most bookings first, with the totals under it.
    await expect(page.getByRole('heading', { level: 2, name: 'By channel' })).toBeVisible();
    const table = page.getByRole('region', { name: 'By channel table' }).locator('table');
    await expect(table.locator('thead th')).toHaveText(['Channel', ...TILE_NAMES]);
    await expect(table.locator('thead th').nth(1)).toHaveAttribute('aria-sort', 'descending');
    expect(await table.locator('tbody tr').count()).toBeGreaterThan(5);
    await expect(table.locator('tbody th', { hasText: 'Paid Search' })).toBeVisible();
    await expect(table.locator('tbody th', { hasText: 'Entered by staff' })).toBeVisible();
    // A channel is named for what is in it, not by the bucket's short name.
    await expect(table.locator('tbody th', { hasText: 'Typed the address or a bookmark' })).toBeVisible();
    await expect(table.locator('tbody th').filter({ hasText: /^(Direct|Own|Offline|Referral|Display|Paid Other)$/ })).toHaveCount(0);
    await expect(table.locator('tfoot th')).toHaveText('All');
    // The tile and the foot of the table are the same number.
    const bookingsTile = await tiles.filter({ has: page.getByText('Bookings', { exact: true }) }).locator('dd > span').first().innerText();
    await expect(table.locator('tfoot td').first()).toHaveText(bookingsTile);

    // No script wrote markup into the page, and no tag from Google or Meta is on an admin screen.
    expect(await page.locator('script[src*="googletagmanager"], script[src*="facebook"]').count()).toBe(0);
  });

  test('the choices are links: range, breakdown, credit and sorting', async ({ page }) => {
    await page.goto('/admin/marketing?demo=1');
    await hydrated(page);
    const open = (group: string) => page.getByRole('group', { name: group }).locator('[aria-current="true"]');
    await expect(open('Range')).toHaveText('30 days');
    await expect(open('Show by')).toHaveText('Channel');
    await expect(open('Credit')).toHaveText('Last ad or link');
    await expect(page.getByRole('group', { name: 'Range' }).getByRole('link')).toHaveText(['7 days', '30 days', '90 days', '12 months']);
    await expect(page.getByRole('group', { name: 'Credit' }).getByRole('link')).toHaveText(['Last ad or link', 'First visit', 'Shared']);
    await expect(page.getByRole('group', { name: 'Show by' }).getByRole('link')).toHaveText([
      'Channel',
      'Campaign',
      'Ad',
      'Keyword',
      'Landing page',
      'Booking page',
      'Device',
      'State',
    ]);

    await page.getByRole('group', { name: 'Range' }).getByRole('link', { name: '7 days' }).click();
    await expect(open('Range')).toHaveText('7 days');
    await expect(page).toHaveURL(/\/admin\/marketing\?range=7&demo=1$/);
    await expect(page.locator('figure table').first().locator('tbody tr')).toHaveCount(7);
    await expect(page.locator('dl > div').first().locator('dd p')).toContainText('vs the 7 days before');

    await page.getByRole('group', { name: 'Show by' }).getByRole('link', { name: 'Campaign' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'By campaign' })).toBeVisible();
    const table = page.getByRole('region', { name: 'By campaign table' }).locator('table');
    await expect(table.locator('thead th').first()).toHaveText('Campaign');
    // A campaign shows its name, with its platform and id under it.
    await expect(table.locator('tbody th', { hasText: 'Mattress Store Search' })).toContainText('Google Ads · 21334455667');
    await expect(page).toHaveURL(/range=7&by=campaign&demo=1$/);

    await page.getByRole('group', { name: 'Credit' }).getByRole('link', { name: 'Shared' }).click();
    await expect(open('Credit')).toHaveText('Shared');
    await expect(page).toHaveURL(/range=7&credit=linear&by=campaign&demo=1$/);

    // Sorting: a press on another column sorts by it, a second press turns it around.
    const head = (name: string) => table.locator('thead th', { hasText: name });
    await head('Ad spend').getByRole('link').click();
    await expect(head('Ad spend')).toHaveAttribute('aria-sort', 'descending');
    await expect(head('Bookings')).not.toHaveAttribute('aria-sort', /.+/);
    await expect(page).toHaveURL(/sort=spend&demo=1$/);
    const spends = async () =>
      (await table.locator('tbody tr td:nth-child(9)').allInnerTexts())
        .filter((cell) => cell.startsWith('$'))
        .map((cell) => Number(cell.replace(/[$,]/g, '')));
    const high = await spends();
    expect(high.length).toBeGreaterThan(2);
    expect(high).toEqual([...high].sort((a, b) => b - a));
    await head('Ad spend').getByRole('link').click();
    await expect(head('Ad spend')).toHaveAttribute('aria-sort', 'ascending');
    await expect(page).toHaveURL(/sort=spend&dir=asc&demo=1$/);
    const low = await spends();
    expect(low).toEqual([...low].sort((a, b) => a - b));

    await head('Campaign').getByRole('link').click();
    await expect(head('Campaign')).toHaveAttribute('aria-sort', 'ascending');
    await expect(page).toHaveURL(/sort=name&demo=1$/);

    // A breakdown the platforms give no spend for: the column stays, its cells are empty, the total remains.
    await page.getByRole('group', { name: 'Show by' }).getByRole('link', { name: 'Device' }).click();
    const devices = page.getByRole('region', { name: 'By device table' }).locator('table');
    await expect(devices.locator('tbody th', { hasText: 'Phone' })).toBeVisible();
    await expect(devices.locator('tbody tr').first().locator('td:nth-child(9)')).toHaveText('–None');
    await expect(devices.locator('tfoot td:nth-child(9)')).toHaveText(/^\$[\d,]+$/);
  });

  test('a longer range is added up by week or by month, and the chart says which', async ({ page }) => {
    await page.goto('/admin/marketing?demo=1&range=90');
    await expect(page.getByRole('heading', { level: 2, name: 'Bookings and online orders per week' })).toBeVisible();
    const weeks = page.getByRole('img', { name: /^Bookings and online orders per week/ });
    await expect(weeks).toBeVisible();
    // Twelve whole weeks and the six days the range began with.
    await expect(weeks.locator('rect title')).toHaveCount(13);
    await expect(weeks.locator('rect title').first()).toContainText('(6 days)');
    await expect(weeks.locator('rect title').last()).not.toContainText('days)');
    const weekTable = page.locator('figure table').first();
    await expect(weekTable.locator('caption')).toHaveText('Bookings and online orders per week');
    await expect(weekTable.locator('thead th').first()).toHaveText('Week');
    await expect(weekTable.locator('tbody tr')).toHaveCount(13);
    await expect(weekTable.locator('tbody th').last()).toHaveText(/^[A-Z][a-z]{2} \d+(, \d{4})? to [A-Z][a-z]{2} \d+, \d{4}$/);

    await page.goto('/admin/marketing?demo=1&range=365');
    await expect(page.getByRole('heading', { level: 2, name: 'Bookings and online orders per month' })).toBeVisible();
    const months = page.getByRole('img', { name: /^Bookings and online orders per month/ });
    await expect(months.locator('rect title')).toHaveCount(12);
    const monthTable = page.locator('figure table').first();
    await expect(monthTable.locator('thead th').first()).toHaveText('Month');
    await expect(monthTable.locator('tbody tr')).toHaveCount(12);
    // The chart and the tile count the same bookings.
    const perMonth = (await monthTable.locator('tbody td:nth-child(2)').allInnerTexts()).map(Number);
    const tile = await page.locator('dl > div').first().locator('dd > span').first().innerText();
    expect(perMonth.reduce((a, b) => a + b, 0)).toBe(Number(tile.replace(/,/g, '')));
  });

  test('on a laptop the table fits its frame, and a short row name stays on one line', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const by of ['channel', 'campaign', 'landing', 'keyword'] as const) {
      await page.goto(`/admin/marketing?demo=1&range=365&by=${by}`);
      const frame = page.getByRole('region', { name: /^By .+ table$/ });
      await expect(frame.locator('tfoot th')).toHaveText('All');
      const hidden = await frame.evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(hidden, by).toBeLessThanOrEqual(0);
    }
    await page.goto('/admin/marketing?demo=1&range=365');
    const rows = page.getByRole('region', { name: 'By channel table' }).locator('tbody th');
    const height = (name: string) => rows.filter({ hasText: name }).first().evaluate((el) => el.getBoundingClientRect().height);
    const oneLine = await height('Email');
    for (const name of ['Paid Search', 'Entered by staff', 'Typed the address or a bookmark', 'Our own emails and print']) {
      expect(await height(name), name).toBe(oneLine);
    }
  });

  test('anything else in the address falls back to the defaults', async ({ page }) => {
    const response = await page.goto('/admin/marketing?demo=1&range=9999&credit=evil&by=%3Cscript%3E&sort=1%3Bdrop&dir=up');
    expect(response?.status()).toBe(200);
    const open = (group: string) => page.getByRole('group', { name: group }).locator('[aria-current="true"]');
    await expect(open('Range')).toHaveText('30 days');
    await expect(open('Show by')).toHaveText('Channel');
    await expect(open('Credit')).toHaveText('Last ad or link');
    await expect(page.getByRole('heading', { level: 2, name: 'By channel' })).toBeVisible();
    // None of it comes back in a link.
    const links = await page
      .locator('a[href^="/admin/marketing"]')
      .evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''));
    expect(links.length).toBeGreaterThan(20);
    expect(links.filter((href) => /9999|evil|script|drop|dir=up/.test(href))).toEqual([]);
  });

  test('with no database: each part says so in its own place and the page still opens', async ({ page }) => {
    // The test server has no database at all, which is the worst case the live page can meet.
    const response = await page.goto('/admin/marketing');
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1, name: 'Marketing overview' })).toBeVisible();
    await expect(page.getByText('Sample data')).toHaveCount(0);
    const tiles = page.locator('dl > div');
    await expect(tiles.locator('dt')).toHaveText(TILE_NAMES);
    await expect(tiles.locator('dd', { hasText: 'Could not load' })).toHaveCount(9);
    // The trend, the table and the two smaller charts.
    await expect(page.locator('section').getByText('Could not load')).toHaveCount(4);
    await expect(page.locator('figure')).toHaveCount(0);
    // The choices still work.
    await expect(page.getByRole('group', { name: 'Range' }).getByRole('link')).toHaveCount(4);
    await page.getByRole('group', { name: 'Range' }).getByRole('link', { name: '90 days' }).click();
    await expect(page.getByRole('group', { name: 'Range' }).locator('[aria-current="true"]')).toHaveText('90 days');
    await expect(page).toHaveURL(/\/admin\/marketing\?range=90$/);
  });

  for (const [name, path] of [
    ['with the sample', '/admin/marketing?demo=1'],
    ['by campaign, shared credit, a year', '/admin/marketing?demo=1&range=365&by=campaign&credit=linear&sort=cost'],
    ['with no database', '/admin/marketing'],
  ] as const) {
    test(`axe: the overview ${name}`, async ({ page }) => {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1, name: 'Marketing overview' })).toBeVisible();
      await expectNoSevereViolations(page, OVERVIEW_TITLE);
    });
  }

  test('on a phone the page keeps to the screen and the wide parts scroll inside their own frames', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/admin/marketing?demo=1');
    await expect(page.getByRole('img', { name: /^When people book/ })).toBeVisible();
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(sideways).toBeLessThanOrEqual(1);
    for (const name of ['Bookings and online orders per day chart', 'By channel table', 'When people book chart']) {
      const frame = page.getByRole('region', { name });
      await expect(frame).toHaveAttribute('tabindex', '0');
      expect(await frame.evaluate((el) => el.scrollWidth > el.clientWidth), name).toBe(true);
    }
    await expectNoSevereViolations(page, OVERVIEW_TITLE);
  });
});
