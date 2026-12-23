import { withoutClickIds, type Touch } from '../lib/attribution';
import { creditPath } from '../lib/attribution-models';
import { channelGroup, channelLabel, isMetaAd } from '../lib/channels';
import type { AdSpendRow, TrackingContextInput } from '../lib/marketing-db';
import {
  ALL_ROW_COST,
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
  columnsFor,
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
  fmtSpendDays,
  groupFromChannelName,
  groupLabel,
  groupRows,
  lastWholeDays,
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
  spendReach,
  splitCents,
  stateLabel,
  toConversions,
  totals,
  trendGrain,
  trendSeries,
  unmatchedSpend,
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
import { SPEND_DAYS_BEHIND, SPEND_DAYS_IMPORTED, sampleRows } from '../lib/marketing-report-sample';
import { parseSpendCsv } from '../lib/link-shapes';
import { insertContext } from '../lib/marketing-queries';
import { spendCoverage, upsertSpend, type SpendCoverageRow } from '../lib/spend-queries';
import { CLICK_ID_KEYS, UTM_VOCAB } from '../lib/tracking-config';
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

/** How far each platform's spend reaches in the whole table: both since July, Google and Meta each up to a day. */
const reach = (google: string, meta: string): SpendCoverageRow[] => [
  { platform: 'google', first_day: '2026-07-01', last_day: google },
  { platform: 'meta', first_day: '2026-07-01', last_day: meta },
];
/** Both platforms are in from long before the two weeks to the end of the second. */
const ALL_IMPORTED = reach(TO, TO);

const PERIODS = { from: FROM, to: TO, prevFrom: PREV_FROM, prevTo: PREV_TO, days: 7 };
/** A moment on the day after the week: 11:30 PM on Dec 4 in Chicago. The newest whole day is then Dec 3. */
const NOW = new Date('2026-12-05T05:30:00Z');
const SETTINGS = { credit: 'last', by: 'channel', sort: 'bookings', dir: 'desc' } as const;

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
    // By campaign, because a breakdown that spend cannot be split by has no cost column to sort by.
    const full: ReportParams = { range: '365', credit: 'linear', by: 'campaign', sort: 'cost', dir: 'asc', demo: true };
    const href = reportHref(full);
    expect(href).toBe('/admin/marketing?range=365&credit=linear&by=campaign&sort=cost&dir=asc&demo=1');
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

  test('a range ends yesterday in Chicago, so both periods hold whole days, and is compared with the same number of days before it', () => {
    // 11:30 PM on Dec 4 in Chicago: UTC already says Dec 5. Yesterday is Dec 3.
    expect(reportPeriods('7', NOW)).toEqual(PERIODS);
    expect(reportPeriods('30', NOW)).toEqual({ from: '2026-11-04', to: '2026-12-03', prevFrom: '2026-10-05', prevTo: '2026-11-03', days: 30 });
    expect(reportPeriods('90', NOW)).toMatchObject({ from: '2026-09-05', to: '2026-12-03', prevTo: '2026-09-04', days: 90 });
    expect(reportPeriods('365', NOW)).toMatchObject({ from: '2025-12-04', to: '2026-12-03', prevFrom: '2024-12-04', prevTo: '2025-12-03' });
    // The whole of Dec 4, from half past midnight to half past eleven at night, shows the same days: today is never one of them.
    expect(reportPeriods('7', new Date('2026-12-04T06:30:00Z'))).toEqual(PERIODS);
    // Half an hour later it is Dec 5 in Chicago, and Dec 4 has become a whole day.
    expect(reportPeriods('7', new Date('2026-12-05T06:00:00Z'))).toMatchObject({ from: '2026-11-28', to: '2026-12-04' });
    expect(lastWholeDays(90, NOW)).toEqual({ from: '2026-09-05', to: '2026-12-03' });
    expect(lastWholeDays(1, NOW)).toEqual({ from: '2026-12-03', to: '2026-12-03' });
    for (const r of RANGES) {
      const p = reportPeriods(r.key, NOW);
      expect(daysIn(p.from, p.to)).toHaveLength(r.days);
      expect(daysIn(p.prevFrom, p.prevTo)).toHaveLength(r.days);
      expect(addDays(p.prevTo, 1)).toBe(p.from);
    }
  });

  test('a steady shop reads level all day long, not "down" until the evening', () => {
    // Two bookings every day, at 10 in the morning and at 4 in the afternoon.
    const steady = (from: string, to: string): BookingReportRow[] =>
      daysIn(from, to).flatMap((day, i) =>
        ['16:00:00Z', '22:00:00Z'].map((time, j) => ({ ...NO_RECORD, id: i * 2 + j, day, at: `${day}T${time}`, ...NO_OUTCOME }))
      );
    // Half past midnight, nine in the morning and a minute before midnight on Dec 4.
    for (const now of ['2026-12-04T06:30:00Z', '2026-12-04T15:00:00Z', '2026-12-05T05:59:00Z']) {
      const periods = reportPeriods('7', new Date(now));
      const read = (from: string, to: string): PeriodRows => ({
        // What the database would hand back at that moment: nothing later than now.
        bookings: steady(from, to).filter((b) => b.at <= now),
        orders: [],
        signups: [],
        spend: [],
      });
      const overview = buildOverview(read(periods.from, periods.to), read(periods.prevFrom, periods.prevTo), SETTINGS, periods);
      expect(overview.tiles[0], now).toMatchObject({ key: 'bookings', value: 14, change: 0 });
      // The chart ends on the same whole day.
      expect(overview.trend?.points.at(-1), now).toMatchObject({ to: '2026-12-03', bookings: 2 });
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

  test('an order without a record: its tags decide the channel, and its saved name adds what the tags cannot say', () => {
    // No tags were saved: the name alone, read the way lib/channels.ts gives it out.
    const cases: Array<[string | null, string]> = [
      ['Google ad', 'Paid Search'],
      ['Microsoft (Bing) ad', 'Paid Search'],
      ['Instagram ad', 'Paid Social'],
      ['Facebook ad', 'Paid Social'],
      ['Facebook or Instagram ad', 'Paid Social'],
      ['TikTok ad', 'Paid Social'],
      // These two were filed as a social ad and as a link on another site.
      ['Google display ad', 'Display'],
      ['Google free listing', 'Organic Shopping'],
      ['Google search (not an ad)', 'Organic Search'],
      ['Web search (not an ad)', 'Organic Search'],
      ['Instagram (not an ad)', 'Organic Social'],
      ['ChatGPT (AI assistant)', 'AI Assistant'],
      ['Email', 'Email'],
      ['Text message', 'SMS'],
      ['QR code', 'Offline'],
      ['Mailer', 'Offline'],
      ['Link on example.com', 'Referral'],
      ['Direct visit, typed the address or a bookmark', 'Direct'],
      // A link clicked in Facebook or Instagram with no tags and no ad's id cannot be told from a post.
      ['Instagram (untagged link)', 'Organic Social'],
      ['Facebook (untagged link)', 'Organic Social'],
      ['Facebook or Instagram (untagged link)', 'Organic Social'],
      // Names this file has never heard of.
      ['Some new ad', 'Paid Social'],
      ['Something else entirely', 'Referral'],
      [null, UNKNOWN],
      ['  ', UNKNOWN],
    ];
    for (const [name, group] of cases) expect(groupFromChannelName(name), String(name)).toBe(group);
    // A site goes where the channel rules put that site, not always to "Link on another site".
    for (const site of ['www.yelp.com', 'youtube.com', 't.co', 'pinterest.com', 'reddit.com', 'amazon.com', 'example.com']) {
      const visit: Touch = { referrer: `https://${site}/` };
      expect(groupFromChannelName(channelLabel(visit)), site).toBe(channelGroup(visit));
    }
    expect(groupFromChannelName('Yelp')).toBe(channelGroup({ referrer: 'https://www.yelp.com/' }));
    expect(groupFromChannelName('Link on youtube.com')).not.toBe('Referral');

    // With its tags saved, the tags decide, by the rule that sorted the visit itself.
    const tagged = (name: string | null, utm_source: string | undefined, utm_medium: string | undefined) =>
      groupFromChannelName(name, { utm_source, utm_medium });
    expect(tagged('Google ad', 'google', 'cpc')).toBe('Paid Search');
    // The same name on a link tagged as a banner ad. It was filed as a search ad.
    expect(tagged('Google ad', 'google', 'display')).toBe('Display');
    // Our own email. It was filed as "Email".
    expect(tagged('Email', 'busby', 'email')).toBe('Own');
    expect(tagged('Email', 'newsletter', 'email')).toBe('Email');
    expect(tagged('QR code', 'showroom', 'qr')).toBe('Offline');
    expect(tagged(null, 'busby', 'email')).toBe('Own');
    // The name says an ad click id was there, which the tags cannot: a Google ad whose link was tagged as a post.
    expect(tagged('Google ad', 'facebook', 'social')).toBe(channelGroup({ utm_source: 'facebook', utm_medium: 'social', gclid: 'x' }));
    expect(tagged('Google ad', 'facebook', 'social')).toBe('Paid Search');
    expect(tagged('TikTok ad', 'tiktok', 'social')).toBe('Paid Social');
    // The raw tags as older orders show them, and a name no arrival with these tags is given: the tags alone decide.
    expect(tagged('newsletter / email', 'newsletter', 'email')).toBe('Email');
    expect(tagged('partner / ad', 'partner', 'referral')).toBe('Referral');
    expect(tagged('Something else entirely', 'google', 'organic')).toBe('Organic Search');
  });

  test('every name the channel rules give out is sorted where the rules sorted the visit, or cannot tell', () => {
    // What an order keeps of an arrival when its tracking record is lost: the
    // plain name, the source and the medium. Arrivals that leave the same three
    // behind form one class. Where every arrival of a class is in one bucket,
    // the guess must be that bucket. This runs against `channelLabel` and
    // `channelGroup` themselves, so it follows whatever a name is changed to.
    const tags: Touch[] = [{}];
    for (const source of UTM_VOCAB.sources) {
      tags.push({ utm_source: source.value });
      for (const medium of UTM_VOCAB.mediums) tags.push({ utm_source: source.value, utm_medium: medium.value });
    }
    for (const medium of UTM_VOCAB.mediums) tags.push({ utm_medium: medium.value });
    const byHand: Array<[string, string]> = [
      ['ig', 'paid'], ['fb', 'cpc'], ['meta', 'ads'], ['facebook', 'paid social'], ['newsletter', 'email'], ['klaviyo', 'sms'],
      ['mailer', 'direct_mail'], ['google', 'organic'], ['microsoft', 'cpc'], ['partner', 'affiliate'], ['chatgpt.com', 'referral'],
    ];
    for (const [utm_source, utm_medium] of byHand) tags.push({ utm_source, utm_medium });
    const sites = ['www.google.com', 'www.bing.com', 'duckduckgo.com', 'l.instagram.com', 'm.facebook.com', 'www.yelp.com', 'chatgpt.com',
      'gemini.google.com', 'mail.google.com', 'example.com', 'www.youtube.com', 't.co', 'www.amazon.com', 'checkout.stripe.com'];
    /** The click id each platform adds to its own ads' links. */
    const ownClickId: Record<string, Touch> = {
      google: { gclid: 'x' }, bing: { msclkid: 'x' }, microsoft: { msclkid: 'x' }, tiktok: { ttclid: 'x' }, pinterest: { epik: 'x' },
    };

    const arrivals: Touch[] = [];
    for (const t of tags) {
      const isTagged = Boolean(t.utm_source || t.utm_medium);
      // A tagged link arrives bare, with the click id its own platform adds, or
      // with Meta's, which Meta adds to any link that is clicked in Facebook or
      // Instagram. An untagged one arrives with any click id.
      const clickIds: Touch[] = isTagged
        ? [{}, { fbclid: 'x' }, ...(ownClickId[t.utm_source ?? ''] ? [ownClickId[t.utm_source ?? '']] : [])]
        : [{}, ...CLICK_ID_KEYS.map((kind): Touch => ({ [kind]: 'x' })), { gad_source: '1' }, { fbclid: 'x', campaign_id: '1' }, { fbclid: 'x', ad_id: '1' }];
      for (const ids of clickIds) {
        for (const referrer of [undefined, ...sites.map((site) => `https://${site}/`)]) {
          arrivals.push({ ...t, ...ids, ...(referrer ? { referrer } : {}) });
        }
      }
    }
    expect(arrivals.length).toBeGreaterThan(8_000);

    interface Kept {
      name: string;
      tags: Touch;
      /** Each bucket the class holds, with the first arrival that landed in it. */
      buckets: Map<string, Touch>;
      /** The bucket of the arrival that is its tags and nothing else, when the class holds one. */
      plain?: string;
    }
    const classes = new Map<string, Kept>();
    for (const arrival of arrivals) {
      // Google's banner click id and the id of its free listings leave no mark
      // on a name once the link has tags or came from a site. They have their
      // own check below.
      if ((arrival.dclid || arrival.srsltid) && (arrival.utm_source || arrival.utm_medium || arrival.referrer)) continue;
      const name = channelLabel(arrival);
      const kept: Touch = { utm_source: arrival.utm_source, utm_medium: arrival.utm_medium };
      const key = [name, kept.utm_source ?? '', kept.utm_medium ?? ''].join(' | ');
      const seen = classes.get(key) ?? { name, tags: kept, buckets: new Map<string, Touch>() };
      const bucket = channelGroup(arrival);
      if (!seen.buckets.has(bucket)) seen.buckets.set(bucket, arrival);
      if (Object.keys(arrival).every((field) => field === 'utm_source' || field === 'utm_medium')) seen.plain = bucket;
      classes.set(key, seen);
    }
    expect(classes.size).toBeGreaterThan(400);

    // Names that cannot tell: arrivals in different buckets were given the same
    // name and the same tags. Short, and each with the reason.
    const cannotTell: Array<{ name: RegExp; why: string }> = [
      {
        name: / ad$/,
        why: 'An ad\'s name says which platform, not how it ran. A link tagged as a banner ad is "Banner ads" by its tags and a social ad by its click id.',
      },
      {
        name: /^Google search \(not an ad\)$/,
        why: 'A link opened from Gmail, or a click on a free Google listing made on Google\'s own pages, is named like any Google search.',
      },
    ];
    const told: string[] = [];
    for (const [key, kept] of classes) {
      const guess = groupFromChannelName(kept.name, kept.tags);
      if (kept.buckets.size === 1) {
        expect(guess, `${key}: ${JSON.stringify([...kept.buckets.values()][0])}`).toBe([...kept.buckets.keys()][0]);
        told.push(key);
        continue;
      }
      expect(cannotTell.some((entry) => entry.name.test(kept.name)), `"${kept.name}" is in ${[...kept.buckets.keys()].join(' and ')}: ${JSON.stringify([...kept.buckets.values()])}`).toBe(true);
      // Even then the guess is one of them: the bucket of the tags alone, when an arrival of nothing but its tags has this name.
      expect([...kept.buckets.keys()], key).toContain(guess);
      if (kept.plain) expect(guess, key).toBe(kept.plain);
    }
    // Nearly every class tells.
    expect(told.length).toBeGreaterThan(classes.size * 0.95);

    // The two silent ids: beside tags or a site the name does not mention them,
    // so the order is sorted as the same arrival without the id.
    const listing: Touch = { srsltid: 'x', referrer: 'https://www.google.com/' };
    expect([channelLabel(listing), channelGroup(listing)]).toEqual(['Google search (not an ad)', 'Organic Shopping']);
    expect(groupFromChannelName(channelLabel(listing))).toBe('Organic Search');
    const emailed: Touch = { utm_source: 'newsletter', utm_medium: 'email' };
    expect(groupFromChannelName(channelLabel({ ...emailed, dclid: 'x' }), emailed)).toBe(channelGroup(emailed));
    // Alone, each has a name of its own and is told.
    expect(groupFromChannelName(channelLabel({ dclid: 'x' }))).toBe('Display');
    expect(groupFromChannelName(channelLabel({ srsltid: 'x' }))).toBe('Organic Shopping');
  });

  test('a record that is there and says nothing, as an erase leaves it, is no record', () => {
    // What scripts/erase-person.mjs leaves on a booking and an order: the row, and nothing in it.
    const erased: OriginColumns = { ...NO_RECORD, tracked: true };
    const booking: BookingReportRow = { ...erased, id: 20, day: '2026-12-02', at: '2026-12-02T18:00:00Z', ...NO_OUTCOME };
    const order: OrderReportRow = { ...ORDERS[1], ...erased, order_number: 'BB-261202-EEEEEE' };
    const convs = toConversions({ bookings: [booking], orders: [order] });
    expect(convs.map((c) => [c.kind, c.origin, c.storedGroup])).toEqual([
      ['booking', 'unknown', UNKNOWN],
      ['order', 'unknown', UNKNOWN],
    ]);
    // One name in every breakdown. It used to read "Unknown" by channel, "Not tagged" by campaign and "Not recorded" by page.
    for (const d of DIMENSIONS) {
      for (const c of CREDITS) {
        const rows = groupRows(convs, [], { credit: c.key, by: d.key });
        expect(rows.map((r) => [r.label, r.bookings, r.orders]), `${d.key} / ${c.key}`).toEqual([[UNKNOWN, 1, 1]]);
      }
    }
    // A record with anything in it is still a record: a channel alone, a name alone, a landing page, a single arrival.
    const kept = (more: Partial<OriginColumns>) => toConversions({ bookings: [{ ...booking, ...more }] })[0].origin;
    expect(kept({ channel_group: 'Direct' })).toBe('known');
    expect(kept({ channel: 'Email' })).toBe('known');
    expect(kept({ landing: '/' })).toBe('known');
    expect(kept({ touches: [{ landing: '/' }] })).toBe('known');
    // A staff entry stays a staff entry.
    expect(kept({ internal: true })).toBe('staff');
  });

  test('the totals of the week', () => {
    expect(numbers(totals(convs, 19_000))).toEqual(WEEK_TOTALS);
    // Spend that could not be read leaves both spend numbers empty.
    expect(totals(convs, null)).toMatchObject({ bookings: 5, spend: null, cost: null });
    // No spend at all is $0 spent, and nothing to divide.
    expect(totals(convs, 0)).toMatchObject({ spend: 0, cost: null });
    expect(numbers(totals([], 0))).toEqual({ ...none, spend: 0 });
    // All spend is known through Dec 2 only, and $110 was spent by then: $110 over the four bookings made by then, of the five.
    expect(totals(convs, 11_000, { through: '2026-12-02' })).toMatchObject({ bookings: 5, spend: 11_000, cost: 2_750 });
    // It reaches no day of the week: nothing to divide by.
    expect(totals(convs, 0, { through: '2026-11-26' })).toMatchObject({ bookings: 5, spend: 0, cost: null });
    // The same at the other end. It is known from Dec 2 on, $150 of it: over the three bookings made since.
    expect(totals(convs, 15_000, { since: '2026-12-02' })).toMatchObject({ bookings: 5, spend: 15_000, cost: 5_000 });
    expect(totals(convs, 7_000, { since: '2026-12-02', through: '2026-12-02' })).toMatchObject({ bookings: 5, spend: 7_000, cost: 3_500 });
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
    // The same visitor as above: an Instagram ad with no tags, then a Google ad that got the booking.
    // The ad's link carried its campaign's id beside Meta's click id. That id is what makes it an ad:
    // Meta's click id alone is on every link clicked in Instagram, a post's as much as an ad's.
    const metaAd: Touch = {
      fbclid: 'click-f-2',
      campaign_id: '120210000000009',
      referrer: 'https://l.instagram.com/',
      landing: '/sale-booking',
      at: '2026-08-01T15:00:00.000Z',
    };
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
    expect(cleaned[0]).toEqual({
      click_kinds: 'fbclid',
      campaign_id: '120210000000009',
      referrer: 'https://l.instagram.com/',
      landing: '/sale-booking',
      at: '2026-08-01T15:00:00.000Z',
    });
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

  test('a later visit that only looks like the credited arrival is not taken for it', () => {
    // Three ads, then a click on a free Google listing that carried nothing but
    // Google's id, then a visit to the same page from a link tagged with a
    // placement and nothing else. The last two have the same tags, the same
    // site and the same landing page: none, none and "/". The site credited the
    // listing, which came from somewhere. The last visit did not.
    const pinterestAd: Touch = { epik: 'p1', landing: '/sale-booking', at: '2026-11-28T15:00:00.000Z' };
    const paidSearch: Touch = { gclid: 'g1', landing: '/appointment', at: '2026-11-29T15:00:00.000Z' };
    const metaAd: Touch = { fbclid: 'f1', campaign_id: '777', utm_medium: 'paid_social', landing: '/studio-go', at: '2026-11-30T15:00:00.000Z' };
    const listing: Touch = { srsltid: 's1', landing: '/', at: '2026-12-01T15:00:00.000Z' };
    const lookAlike: Touch = { placement: 'feed', landing: '/', at: '2026-12-02T15:00:00.000Z' };
    const path = [pinterestAd, paidSearch, metaAd, listing, lookAlike];
    // What the rule itself gives over the list: four arrivals that came from somewhere, a quarter each.
    expect(creditPath(path, 'linear').map((share) => [share.index, share.weight])).toEqual([[0, 0.25], [1, 0.25], [2, 0.25], [3, 0.25]]);
    const saved = (touches: Touch[]): Conversion =>
      toConversions({ bookings: [{ ...BOOKINGS[1], ...record(listing, 'Organic Shopping', 'Google free listing', { touches }) }] })[0];
    const shares = (conv: Conversion, credit: ReportParams['credit']) => creditsFor(conv, credit).map((share) => [share.group, share.weight, share.touch?.at]);

    // The report used to give five arrivals a fifth each, the last one under the listing's channel.
    expect(shares(saved(path), 'linear')).toEqual([
      ['Paid Social', 0.25, pinterestAd.at],
      ['Paid Search', 0.25, paidSearch.at],
      ['Paid Social', 0.25, metaAd.at],
      ['Organic Shopping', 0.25, listing.at],
    ]);
    expect(shares(saved(path), 'last')).toEqual([['Organic Shopping', 1, listing.at]]);
    expect(shares(saved(path), 'first')).toEqual([['Paid Social', 1, pinterestAd.at]]);
    // The same once the click ids are taken out and each arrival keeps only the kinds it had.
    expect(shares(saved(path.map(withoutClickIds)), 'linear')).toEqual(shares(saved(path), 'linear'));
    // A record cleaned before the kinds were kept: the credited arrival itself now looks like a
    // bookmark. With no better match it is still found, and still the latest of its look-alikes.
    const bare = (touch: Touch): Touch => ({ landing: touch.landing, at: touch.at });
    expect(shares(saved([bare(listing), lookAlike]), 'last')).toEqual([['Organic Shopping', 1, lookAlike.at]]);
    // A booking saved as a direct visit keeps the old rule: the latest look-alike, whatever it is.
    const typed: Touch = { landing: '/', at: '2026-12-01T15:00:00.000Z' };
    const typedAgain: Touch = { landing: '/', at: '2026-12-02T15:00:00.000Z' };
    const [direct] = toConversions({
      bookings: [{ ...BOOKINGS[1], ...record(typedAgain, 'Direct', 'Direct visit, typed the address or a bookmark', { touches: [typed, typedAgain] }) }],
    });
    expect(shares(direct, 'last')).toEqual([['Direct', 1, typedAgain.at]]);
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
    for (const name of ['google', 'Google', 'Google Ads', 'google_ads', 'AdWords']) expect(platformName(name), name).toBe('google');
    for (const name of ['YouTube', 'youtube.com', 'YouTube Ads']) expect(platformName(name), name).toBe('youtube');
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
    // Meta's click id is on every link clicked in Facebook or Instagram, so the
    // channel rules decide whether it was a Meta ad (`isMetaAd` in lib/channels.ts).
    expect(adPlatform({ fbclid: 'f', utm_source: 'google', utm_medium: 'cpc' })).toBe('google');
    expect(adPlatform({ fbclid: 'f', utm_source: 'tiktok', utm_medium: 'paid_social' })).toBe('tiktok');
    expect(adPlatform({ fbclid: 'f', utm_source: 'bing', utm_medium: 'cpc' })).toBe('microsoft');
    expect(adPlatform({ click_kinds: 'fbclid', utm_source: 'google', utm_medium: 'cpc' })).toBe('google');
    // With no source at all it is what there is to go by.
    expect(adPlatform({ fbclid: 'f' })).toBe('meta');
    expect(adPlatform({ fbclid: 'f', utm_source: 'ig', utm_medium: 'paid' })).toBe('meta');
    // A link that says it is somebody else's is theirs. Both of these used to be Meta's.
    expect(adPlatform({ fbclid: 'f', utm_source: 'newsletter' })).toBe('newsletter');
    expect(adPlatform({ fbclid: 'f', utm_source: 'partner', utm_medium: 'paid_social' })).toBe('partner');
    // A word nobody knows is Meta's only on a link with a Meta ad's own ids, as the channel rules have it.
    expect(adPlatform({ fbclid: 'f', utm_source: 'spring-push', utm_medium: 'cpc', ad_id: 'AD9' })).toBe('meta');
    expect(adPlatform({ fbclid: 'f', utm_source: 'spring-push', utm_medium: 'cpc' })).toBe('springpush');
    // Beside another ad platform's id, or Google's own marks, it is the same question.
    expect(adPlatform({ fbclid: 'f', ttclid: 't' })).toBe('tiktok');
    expect(adPlatform({ fbclid: 'f', gad_source: '1' })).toBe('google');
    expect(adPlatform({ fbclid: 'f', gad_source: '1', ad_id: 'AD9' })).toBe('meta');
    // Held against the channel rules for every link the builder can make, and a few made by hand: what they
    // do not call a Meta ad has the platform it has without Meta's click id.
    let metaAds = 0;
    for (const utm_source of [...UTM_VOCAB.sources.map((s) => s.value), 'houzz', 'valpak', 'newsletter', 'social-team', 'th', 'facebook_ads']) {
      for (const { value: utm_medium } of UTM_VOCAB.mediums) {
        for (const ids of [{}, { campaign_id: '1202', ad_id: 'AD9' }] as Touch[]) {
          const link: Touch = { utm_source, utm_medium, ...ids };
          for (const clicked of [{ ...link, fbclid: 'f' }, { ...link, click_kinds: 'fbclid' }] as Touch[]) {
            expect(adPlatform(clicked), JSON.stringify(clicked)).toBe(isMetaAd(clicked) ? 'meta' : adPlatform(link));
            if (isMetaAd(clicked)) metaAds += 1;
          }
        }
      }
    }
    expect(metaAds).toBeGreaterThan(50);
    // YouTube's ads are bought in Google Ads and carry Google's click id. The source says which of the two it was.
    expect(adPlatform({ gclid: 'g', utm_source: 'youtube', utm_medium: 'cpc' })).toBe('youtube');
    expect(adPlatform({ gclid: 'g', utm_source: 'facebook', utm_medium: 'cpc' })).toBe('google');
    // Once the click ids are taken out of our records, the kind each arrival had still ties it to its platform.
    expect(adPlatform({ click_kinds: 'fbclid', landing: '/' })).toBe('meta');
    expect(adPlatform({ click_kinds: 'ttclid', utm_source: 'google' })).toBe('tiktok');
    const everyKind: Touch[] = [
      { gclid: 'g' }, { gbraid: 'g' }, { wbraid: 'g' }, { dclid: 'd' }, { msclkid: 'm' }, { fbclid: 'f' }, { ttclid: 't' }, { twclid: 't' },
      { li_fat_id: 'l' }, { epik: 'e' }, { sccid: 's' }, { rdt_cid: 'r' }, { srsltid: 's' }, { srsltid: 's', utm_source: 'bing' }, { fbclid: 'f', gclid: 'g' },
      { fbclid: 'f', utm_source: 'google' }, { fbclid: 'f', utm_source: 'pinterest' }, { gclid: 'g', utm_source: 'youtube' },
    ];
    for (const touch of everyKind) {
      expect(adPlatform(withoutClickIds(touch)), JSON.stringify(touch)).toBe(adPlatform(touch));
      expect(campaignKey(withoutClickIds({ ...touch, utm_campaign: 'Brand' }))).toBe('brand');
    }
  });

  test('a Google ad passed on in Facebook stays with its own campaign and its own spend', () => {
    // The tagged address of a Google ad, shared on Facebook: Meta's click id is added to it there.
    const shared: Touch = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'brand', fbclid: 'click-f-9', landing: '/' };
    const booking: BookingReportRow = {
      ...record(shared, channelGroup(shared), channelLabel(shared), { touches: [shared] }),
      id: 30,
      day: '2026-12-02',
      at: '2026-12-02T18:00:00Z',
      ...NO_OUTCOME,
    };
    const spend = [spendLine('2026-12-02', 'google', 'brand', 'Brand', 9_000)];
    const convs = toConversions({ bookings: [booking] });
    // One campaign row, with the booking and the money on it. It used to be two: "brand" under Meta with the booking, "Brand" under Google with the $90.
    for (const c of CREDITS) {
      const campaigns = groupRows(convs, spend, { credit: c.key, by: 'campaign' });
      expect(campaigns.map((r) => [r.key, r.detail, r.bookings, r.spend, r.cost]), c.key).toEqual([['c:google|brand', 'Google Ads', 1, 9_000, 9_000]]);
      // By channel the spend sits in the row the booking is in, whichever bucket the channel rules give it.
      const channels = groupRows(convs, spend, { credit: c.key, by: 'channel' });
      expect(channels.map((r) => [r.bookings, r.spend, r.cost]), c.key).toEqual([[1, 9_000, 9_000]]);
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
    // Each campaign knows the first and last day it has spend on.
    expect(book.campaigns.map((c) => [c.firstDay, c.lastDay])).toEqual([
      ['2026-12-01', '2026-12-03'],
      ['2026-12-02', '2026-12-03'],
      ['2026-12-03', '2026-12-03'],
    ]);
  });

  test('a campaign imported under its name on some days and its id on others is one campaign', () => {
    // Google's "Fall Sale": Dec 1 and 2 from an export with the Campaign ID column, Dec 3 from one without.
    const mixed = [
      spendLine('2026-12-03', 'google', 'fall sale', 'Fall Sale', 5_000),
      spendLine('2026-12-02', 'google', '111', 'Fall Sale', 5_000),
      spendLine('2026-12-01', 'google', '111', 'Fall Sale', 5_000),
    ];
    const book = spendBook(mixed);
    expect(book.campaigns.map((c) => [c.platform, c.key, c.name, c.cents, c.firstDay, c.lastDay])).toEqual([
      ['google', '111', 'Fall Sale', 15_000, '2026-12-01', '2026-12-03'],
    ]);
    expect(book.totalCents).toBe(15_000);
    // A link with the id and a link with only the name find the same campaign.
    expect(book.find('google', { utm_id: '111' })?.cents).toBe(15_000);
    expect(book.find('google', { utm_campaign: 'fall sale' })?.key).toBe('111');
    // In the table: one row with all of the money and both bookings. It used to be two rows of $100 and $50.
    const byId: Touch = { gclid: 'g1', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'fall sale', utm_id: '111' };
    const byName: Touch = { gclid: 'g2', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'Fall Sale' };
    const booked = (touch: Touch, id: number): BookingReportRow => ({
      ...record(touch, 'Paid Search', 'Google ad', { touches: [touch] }),
      id,
      day: '2026-12-02',
      at: '2026-12-02T18:00:00Z',
      ...NO_OUTCOME,
    });
    const rows = groupRows(toConversions({ bookings: [booked(byId, 1), booked(byName, 2)] }), mixed, { credit: 'last', by: 'campaign' });
    expect(rows.map((r) => [r.key, r.label, r.detail, r.bookings, r.spend, r.cost])).toEqual([
      ['c:google|111', 'Fall Sale', 'Google Ads · 111', 2, 15_000, 7_500],
    ]);

    // The same name on another platform is somebody else's campaign and stays apart.
    const elsewhere = spendBook([...mixed, spendLine('2026-12-03', 'meta', 'fall sale', 'Fall Sale', 700)]);
    expect(elsewhere.campaigns.map((c) => [c.platform, c.key, c.cents])).toEqual([
      ['google', '111', 15_000],
      ['meta', 'fall sale', 700],
    ]);
    // Two campaigns with ids share the name: nobody can say which one the name-only days belong to, so they stay apart.
    const twins = spendBook([
      spendLine('2026-12-03', 'google', 'fall sale', 'Fall Sale', 5_000),
      spendLine('2026-12-02', 'google', '111', 'Fall Sale', 5_000),
      spendLine('2026-12-02', 'google', '222', 'Fall Sale', 2_000),
    ]);
    expect(twins.campaigns.map((c) => [c.key, c.cents])).toEqual([
      ['fall sale', 5_000],
      ['111', 5_000],
      ['222', 2_000],
    ]);
    // A campaign that was renamed is found by the name it had on the older days too.
    const renamed = spendBook([
      spendLine('2026-12-03', 'google', '111', 'Autumn Sale', 5_000),
      spendLine('2026-12-02', 'google', '111', 'Fall Sale', 5_000),
      spendLine('2026-12-01', 'google', 'fall sale', 'Fall Sale', 5_000),
    ]);
    expect(renamed.campaigns.map((c) => [c.key, c.name, c.cents])).toEqual([['111', 'Autumn Sale', 15_000]]);
  });

  test('spend under a platform the list knows meets that platform\'s visits; spend under "other" is found by its campaign alone', () => {
    const spend = [
      spendLine('2026-12-02', 'tiktok', 'tt launch', 'tt launch', 8_000),
      spendLine('2026-12-02', 'meta', 'holiday', 'Holiday', 10_000),
      // A mailer and a radio spot: no platform on the list, so the import files them under "other".
      spendLine('2026-12-01', 'other', 'winter-sale-2026', 'winter-sale-2026', 120_000),
      spendLine('2026-12-01', 'other', 'morning show', 'Morning Show', 30_000),
      // A row somebody wrote by hand with a platform nobody listed reads as "other" too, under its own name.
      spendLine('2026-12-01', 'Spotify Ads', 'drive time', 'Drive Time', 4_000),
    ];
    const book = spendBook(spend);
    expect(book.campaigns.map((c) => [c.platform, c.key])).toEqual([
      ['tiktok', 'tt launch'],
      ['meta', 'holiday'],
      ['other', 'winter-sale-2026'],
      ['other', 'morning show'],
      ['other:spotify ads', 'drive time'],
    ]);
    expect(platformLabel('tiktok')).toBe('TikTok');
    expect(platformLabel('other')).toBe('Other');
    // A visit through a platform on the list is looked up there and nowhere else.
    expect(book.find('tiktok', { utm_campaign: 'TT Launch' })?.cents).toBe(8_000);
    expect(book.find('google', { utm_campaign: 'winter-sale-2026' })).toBeUndefined();
    expect(book.find('meta', { utm_campaign: 'morning show' })).toBeUndefined();
    // A visit through no platform on the list is looked up under "other".
    expect(book.find(undefined, { utm_campaign: 'winter-sale-2026' })?.cents).toBe(120_000);
    expect(book.find('spotify', { utm_campaign: 'Drive Time' })?.cents).toBe(4_000);
    expect(book.find('spotify', { utm_campaign: 'tt launch' })).toBeUndefined();

    const visit = (touch: Touch, id: number): BookingReportRow => ({
      ...record(touch, channelGroup(touch), channelLabel(touch), { touches: [touch] }),
      id,
      day: '2026-12-02',
      at: '2026-12-02T18:00:00Z',
      ...NO_OUTCOME,
    });
    const tiktokAd: Touch = { utm_source: 'tiktok', utm_medium: 'paid_social', utm_campaign: 'tt launch', ttclid: 't1' };
    const metaAd: Touch = { utm_source: 'facebook', utm_medium: 'paid_social', utm_campaign: 'holiday', fbclid: 'f1' };
    // The mailer's QR code, on our own printed piece and on one that names another source.
    const ownMailer: Touch = { utm_source: 'busby', utm_medium: 'direct_mail', utm_campaign: 'winter-sale-2026', owned: true };
    const mailer: Touch = { utm_source: 'mailer', utm_medium: 'qr', utm_campaign: 'winter-sale-2026' };
    const radio: Touch = { utm_source: 'wxyz', utm_medium: 'radio', utm_campaign: 'morning show' };
    const audioAd: Touch = { utm_source: 'spotify', utm_medium: 'cpc', utm_campaign: 'drive time' };
    // The same campaign name in an email and in a Google ad: neither is the mailer.
    const email: Touch = { utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'winter-sale-2026' };
    const googleSameName: Touch = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'winter-sale-2026', gclid: 'g1' };
    const convs = toConversions({
      bookings: [tiktokAd, tiktokAd, metaAd, ownMailer, mailer, mailer, radio, audioAd, email, googleSameName].map(visit),
    });

    const campaigns = groupRows(convs, spend, { credit: 'last', by: 'campaign' });
    const line = (key: string) => {
      const r = campaigns.find((x) => x.key === key);
      return r && [r.label, r.detail, r.bookings, r.spend, r.cost];
    };
    // TikTok's $80 is on the row of its two bookings. It used to sit on a row of its own, "other", with none.
    expect(line('c:tiktok|tt launch')).toEqual(['tt launch', 'TikTok', 2, 8_000, 4_000]);
    expect(line('c:meta|holiday')).toEqual(['Holiday', 'Meta', 1, 10_000, 10_000]);
    // The mailer's cost beside the three bookings its QR code brought.
    expect(line('c:other|winter-sale-2026')).toEqual(['winter-sale-2026', 'Other', 3, 120_000, 40_000]);
    expect(line('c:other|morning show')).toEqual(['Morning Show', 'Other', 1, 30_000, 30_000]);
    expect(line('c:other:spotify ads|drive time')).toEqual(['Drive Time', 'Spotify Ads', 1, 4_000, 4_000]);
    // The email and the Google ad keep rows of their own, with no spend.
    expect(line('n:Email|winter-sale-2026')).toEqual(['winter-sale-2026', 'Email', 1, null, null]);
    expect(line('c:google|winter-sale-2026')).toEqual(['winter-sale-2026', 'Google Ads', 1, null, null]);
    expect(campaigns).toHaveLength(7);

    // By channel each campaign's money is in the row its own visits are in.
    const channels = groupRows(convs, spend, { credit: 'last', by: 'channel' });
    const channel = (label: string) => {
      const r = row(channels, label);
      return r && [r.bookings, r.spend, r.cost];
    };
    expect(channel('Paid Social')).toEqual([3, 18_000, 6_000]);
    // Two bookings came by the mailer's QR code on another source and one by the radio spot.
    expect(channel('QR codes, mailers, TV')).toEqual([3, 150_000, 50_000]);
    expect(channel('Our own emails and print')).toEqual([1, null, null]);
    expect(channel('Other ads')).toEqual([1, 4_000, 4_000]);
    expect(channel('Email')).toEqual([1, null, null]);
    expect(channel('Paid Search')).toEqual([1, null, null]);
    expect(channels.reduce((sum, r) => sum + (r.spend ?? 0), 0)).toBe(172_000);
    // With nobody arriving, spend under "other" sits with the other ads.
    expect(groupRows([], spend.slice(2, 3), { credit: 'last', by: 'channel' }).map((r) => [r.label, r.spend])).toEqual([['Other ads', 120_000]]);
  });

  /** Two bookings through the same link, as the report reads them. */
  const twice = (touch: Touch): Conversion[] =>
    toConversions({
      bookings: [1, 2].map((id) => ({
        ...record(touch, channelGroup(touch), channelLabel(touch), { touches: [touch] }),
        id,
        day: '2026-12-02',
        at: '2026-12-02T18:00:00Z',
        ...NO_OUTCOME,
      })),
    });
  /** The rows that hold anything, as [bookings, spend, cost]. One row means the money met its bookings. */
  const met = (touch: Touch, spend: AdSpendRow[], by: 'channel' | 'campaign') =>
    groupRows(twice(touch), spend, { credit: 'last', by }).map((r) => [r.bookings, r.spend, r.cost]);

  test('spend under "other" meets the bookings of a link somebody was paid to place, not those of our own emails and posts', () => {
    const spend = [spendLine('2026-12-01', 'other', 'sleep blog', 'Sleep Blog', 30_000)];
    const link = (utm_source: string | undefined, utm_medium: string | undefined, more: Touch = {}): Touch => ({
      utm_source,
      utm_medium,
      utm_campaign: 'sleep blog',
      ...more,
    });
    const paidFor: Touch[] = [
      // A page and a newsletter that were paid to link to us, by the link builder's own word for them.
      link('partner', 'referral'),
      link('partner', 'email'),
      link('partner', 'social'),
      link('partner', 'cpc'),
      link('sleepblog', 'referral'),
      // Meta adds its click id to any link that is clicked in Facebook, a partner's too.
      link('partner', 'referral', { fbclid: 'f1', referrer: 'https://l.facebook.com/' }),
      link('partner', 'cpc', { fbclid: 'f1' }),
      // A campaign name and nothing else.
      link(undefined, undefined),
    ];
    for (const touch of paidFor) {
      for (const by of ['channel', 'campaign'] as const) expect(met(touch, spend, by), `${JSON.stringify(touch)} by ${by}`).toEqual([[2, 30_000, 15_000]]);
      expect(unmatchedSpend(twice(touch), spend), JSON.stringify(touch)).toEqual([]);
    }
    const notPaidFor: Touch[] = [
      // Our own mailings, however they are tagged.
      link('busby', 'email', { owned: true }),
      link('newsletter', 'email'),
      link('klaviyo', 'sms'),
      // A post, and an ad, on a platform that has spend of its own.
      link('facebook', 'social'),
      link('instagram', 'social', { fbclid: 'f1' }),
      link('google', 'organic'),
      link('google', 'cpc', { gclid: 'g1' }),
      link('facebook', 'paid_social', { fbclid: 'f1' }),
    ];
    for (const touch of notPaidFor) {
      expect(met(touch, spend, 'campaign'), JSON.stringify(touch)).toEqual([[2, null, null], [0, 30_000, null]]);
      expect(unmatchedSpend(twice(touch), spend).map((c) => c.campaign), JSON.stringify(touch)).toEqual(['Sleep Blog']);
    }
    // A Meta ad with a home-made source still finds its campaign among Meta's: it is known by the ad's own ids.
    const metas = [spendLine('2026-12-01', 'meta', 'sleep blog', 'Sleep Blog', 8_000)];
    expect(met(link('social-team', 'cpc', { fbclid: 'f1', ad_id: 'AD9' }), metas, 'campaign')).toEqual([[2, 8_000, 4_000]]);
    // Without them the channel rules call it "social-team / cpc", somebody's ad that was clicked in Facebook. It used
    // to take Meta's spend all the same.
    expect(met(link('social-team', 'cpc', { fbclid: 'f1' }), metas, 'campaign')).toEqual([[2, null, null], [0, 8_000, null]]);
    // And a Meta ad is never the paid page's, whatever its source is called.
    expect(met(link('social-team', 'cpc', { fbclid: 'f1', ad_id: 'AD9' }), spend, 'campaign')).toEqual([[2, null, null], [0, 30_000, null]]);
  });

  test("a partner's ad clicked in Instagram is the partner's: with the names of the campaign and the ad in common, it and our Meta ad stay two campaigns and two ads", () => {
    // $300 on Meta, and $600 to somebody we paid to post there. Meta adds its click id to the links of both.
    const spend = [spendLine('2026-12-01', 'meta', 'spring sale', 'Spring sale', 30_000), spendLine('2026-11-30', 'other:influencer', 'spring sale', 'Spring sale', 60_000)];
    const clicked = (more: Touch): Touch => ({ utm_campaign: 'Spring sale', utm_content: 'spring-video', fbclid: 'f1', referrer: 'https://l.instagram.com/', landing: '/appointment', ...more });
    const ours = clicked({ utm_source: 'ig', utm_medium: 'paid_social', campaign_id: '1202', ad_id: 'AD9' });
    let id = 200;
    const booked = (touch: Touch, times: number): BookingReportRow[] =>
      Array.from({ length: times }, () => ({
        ...record(touch, channelGroup(touch), channelLabel(touch), { touches: [touch] }),
        id: (id += 1),
        day: '2026-12-02',
        at: '2026-12-02T18:00:00Z',
        ...NO_OUTCOME,
      }));
    // The link builder's words for somebody else's ad, and two sources typed by hand.
    for (const utm_source of ['partner', 'print_ad', 'showroom', 'houzz', 'valpak']) {
      for (const utm_medium of ['paid_social', 'cpc', 'display']) {
        const theirs = clicked({ utm_source, utm_medium });
        const convs = toConversions({ bookings: [...booked(ours, 1), ...booked(theirs, 4)] });
        for (const c of CREDITS) {
          const where = `${utm_source} / ${utm_medium}, ${c.label}`;
          // All five bookings used to be Meta's, at $60 each, beside a partner who cost $600 and brought nobody.
          const campaigns = groupRows(convs, spend, { credit: c.key, by: 'campaign' });
          expect(campaigns.map((r) => [r.detail, r.bookings, r.spend, r.cost]).sort(), where).toEqual([['Influencer', 4, 60_000, 15_000], ['Meta', 1, 30_000, 30_000]]);
          const ads = groupRows(convs, spend, { credit: c.key, by: 'ad' });
          expect(ads.map((r) => [r.key, r.bookings]).sort(), where).toEqual([['a:id|AD9', 1], [`a:name|${utm_source.replace('_', '')}|spring-video`, 4]]);
          // Meta's money stays in the channel its own ad is in.
          const channels = groupRows(convs, spend, { credit: c.key, by: 'channel' });
          const together = channelGroup(theirs) === 'Paid Social';
          expect(row(channels, 'Paid Social'), where).toMatchObject(together ? { bookings: 5, spend: 90_000 } : { bookings: 1, spend: 30_000, cost: 30_000 });
        }
        expect(unmatchedSpend(convs, spend), `${utm_source} / ${utm_medium}`).toEqual([]);
        // With nobody through our own ad, Meta's campaign is the one that brought nobody.
        expect(unmatchedSpend(toConversions({ bookings: booked(theirs, 4) }), spend).map((x) => x.platform)).toEqual(['meta']);
      }
    }
  });

  test('two bills for campaigns of one name: each visit joins the one its link points to, or neither when nothing says', () => {
    const spend = [
      spendLine('2026-12-01', 'other:valpak', 'spring sale', 'Spring sale', 30_000),
      spendLine('2026-12-01', 'other:radio', 'spring sale', 'Spring sale', 45_000),
    ];
    const link = (utm_source: string, utm_medium: string): Touch => ({ utm_source, utm_medium, utm_campaign: 'spring sale' });
    /** The bill a visit's booking lands on, by the table by campaign. */
    const joined = (touch: Touch, bills = spend) =>
      groupRows(twice(touch), bills, { credit: 'last', by: 'campaign' })
        .filter((r) => r.bookings > 0)
        .map((r) => [r.detail, r.spend, r.cost]);

    // By the source, when the bill is named for it.
    expect(joined(link('valpak', 'direct_mail'))).toEqual([['Valpak', 30_000, 15_000]]);
    expect(joined(link('Valpak', 'cpc'))).toEqual([['Valpak', 30_000, 15_000]]);
    // By the medium: the radio spot's own link.
    expect(joined(link('busby', 'radio'))).toEqual([['Radio', 45_000, 22_500]]);
    // A mailer that does not name Valpak is not the radio spot, and Valpak is what is left.
    expect(joined(link('busby', 'direct_mail'))).toEqual([['Valpak', 30_000, 15_000]]);
    // The link builder calls "direct_mail" a mailer, and so may the bill.
    const mailerAndRadio = [spendLine('2026-12-01', 'other:mailer', 'spring sale', 'Spring sale', 30_000), spend[1]];
    expect(joined(link('busby', 'direct_mail'), mailerAndRadio)).toEqual([['Mailer', 30_000, 15_000]]);
    // Nothing in the link says which of two: the bookings keep a row of their own, and neither bill is given them.
    const twoPapers = [spendLine('2026-12-01', 'other:tribune', 'spring sale', 'Spring sale', 30_000), spendLine('2026-12-01', 'other:elm leaves', 'spring sale', 'Spring sale', 5_000)];
    expect(joined(link('busby', 'print'), twoPapers)).toEqual([['Our own emails and print', null, null]]);
    expect(joined(link('tribune', 'print'), twoPapers)).toEqual([['Tribune', 30_000, 15_000]]);
    expect(joined(link('elm_leaves', 'referral'), twoPapers)).toEqual([['Elm Leaves', 5_000, 2_500]]);
    // A single bill is found by its campaign alone, as before, whatever it is called.
    for (const bill of spend) expect(joined(link('busby', 'qr'), [bill])).toEqual([[bill.platform === 'other:valpak' ? 'Valpak' : 'Radio', bill.cost_cents, bill.cost_cents / 2]]);
    // Both amounts are there whoever arrived, and a bill nobody came through is still listed as such.
    const table = groupRows(twice(link('busby', 'radio')), spend, { credit: 'last', by: 'campaign' });
    expect(table.reduce((sum, r) => sum + (r.spend ?? 0), 0)).toBe(75_000);
    expect(unmatchedSpend(twice(link('busby', 'radio')), spend).map((c) => [c.platform, c.cost_cents])).toEqual([['other:valpak', 30_000]]);
  });

  test('a bill for one kind of piece never takes the visits of another, also when it is the only bill in the range', () => {
    const valpak = spendLine('2026-11-10', 'other:valpak', 'spring sale', 'Spring sale', 30_000);
    const radio = spendLine('2026-12-01', 'other:radio', 'spring sale', 'Spring sale', 45_000);
    const link = (utm_source: string, utm_medium: string): Touch => ({ utm_source, utm_medium, utm_campaign: 'spring sale' });
    const convs = [...[1, 2, 3].flatMap(() => twice(link('print_ad', 'direct_mail'))), twice(link('print_ad', 'radio'))[0]];
    const campaigns = (bills: AdSpendRow[]) => groupRows(convs, bills, { credit: 'last', by: 'campaign' }).map((r) => [r.detail, r.bookings, r.spend, r.cost]).sort();
    // The mailer went out three weeks before the radio spot. A month holds both bills.
    expect(campaigns([valpak, radio])).toEqual([['Radio', 1, 45_000, 45_000], ['Valpak', 6, 30_000, 5_000]]);
    // Seven days hold only the radio spot's, which was given all seven bookings: $64 each, and no other row.
    expect(campaigns([radio])).toEqual([['QR codes, mailers, TV', 6, null, null], ['Radio', 1, 45_000, 45_000]]);
    expect(unmatchedSpend(twice(link('print_ad', 'direct_mail')), [radio]).map((c) => c.platform)).toEqual(['other:radio']);

    /** Does a visit through this link land on this bill, the only one there is? */
    const joins = (touch: Touch, bill: string) =>
      groupRows(twice(touch), [spendLine('2026-12-01', bill, 'spring sale', 'Spring sale', 30_000)], { credit: 'last', by: 'campaign' }).some((r) => r.bookings === 2 && r.spend === 30_000);
    for (const [medium, bill] of [['tv', 'other:mailer'], ['direct_mail', 'other:wgn radio'], ['flyer', 'other:billboard i290'], ['radio', 'other:direct mail']]) {
      expect(joins(link('print_ad', medium), bill), `${medium} on ${bill}`).toBe(false);
    }
    // A QR code can be on any piece, and most of them are print.
    for (const medium of ['qr', 'print']) for (const bill of ['other:radio', 'other:mailer', 'other:billboard i290']) expect(joins(link('print_ad', medium), bill), `${medium} on ${bill}`).toBe(true);
    // The bill says the visit's own piece as well, or its source: it is the visit's.
    expect(joins(link('print_ad', 'direct_mail'), 'other:radio and mailer')).toBe(true);
    expect(joins(link('wgn', 'tv'), 'other:wgn radio')).toBe(true);
    // A bill that says no kind of piece is found by its campaign.
    for (const [source, medium] of [['print_ad', 'tv'], ['partner', 'paid_social'], ['partner', 'referral']]) expect(joins(link(source, medium), 'other:valpak'), medium).toBe(true);
    // The other way round it is the same: the printer's bill is for whatever was printed. These four were taken
    // for a piece of their own, and the campaign showed no booking beside its own mailer's six.
    for (const bill of ['other:print', 'other:print ads', 'other:sir speedy print', 'other:qr codes']) {
      for (const medium of ['direct_mail', 'flyer', 'billboard', 'mail', 'qr']) expect(joins(link('print_ad', medium), bill), `${medium} on ${bill}`).toBe(true);
      expect(unmatchedSpend(twice(link('print_ad', 'direct_mail')), [spendLine('2026-12-01', bill, 'spring sale', 'Spring sale', 30_000)]), bill).toEqual([]);
    }
    // It still names what else it was for.
    expect(joins(link('print_ad', 'direct_mail'), 'other:radio and print')).toBe(false);
    // On a link made by hand "mail" is a mailer and "ooh" a billboard, as their bookings are named. "Offline" does not say.
    for (const [medium, bill, its] of [['mail', 'other:radio', false], ['mail', 'other:mailer', true], ['ooh', 'other:mailer', false], ['ooh', 'other:billboard i290', true], ['offline', 'other:radio', true]] as const) {
      expect(joins(link('print_ad', medium), bill), `${medium} on ${bill}`).toBe(its);
    }
    // Two bills that could both be it: the one that says the piece, by either of its names.
    const mailerAndPrinter = ['other:mailer', 'other:print'].map((bill) => spendLine('2026-12-01', bill, 'spring sale', 'Spring sale', 30_000));
    for (const medium of ['direct_mail', 'mail']) {
      expect(groupRows(twice(link('print_ad', medium)), mailerAndPrinter, { credit: 'last', by: 'campaign' }).map((r) => [r.detail, r.bookings]), medium).toEqual([['Mailer', 2], ['Print', 0]]);
    }
  });

  test('a social ad and a link on another site were on no printed or broadcast piece: its bill never takes a partner\'s visits', () => {
    const influencer = spendLine('2026-11-13', 'other:influencer', 'spring sale', 'Spring sale', 60_000);
    const radio = spendLine('2026-11-30', 'other:radio', 'spring sale', 'Spring sale', 45_000);
    const link = (utm_source: string, utm_medium: string, more: Touch = {}): Touch => ({ utm_source, utm_medium, utm_campaign: 'spring sale', ...more });
    // Six bookings from an influencer's post, clicked in Instagram, and one from the radio spot.
    const convs = [...[1, 2, 3].flatMap(() => twice(link('partner', 'paid_social', { fbclid: 'x' }))), twice(link('print_ad', 'radio'))[0]];
    const table = (bills: AdSpendRow[], by: 'campaign' | 'channel') =>
      groupRows(convs, bills, { credit: 'last', by }).map((r) => [r.detail ?? r.label, r.bookings, r.spend, r.cost]).sort();
    expect(table([influencer, radio], 'campaign')).toEqual([['Influencer', 6, 60_000, 10_000], ['Radio', 1, 45_000, 45_000]]);
    // Seven days hold only the radio spot's bill. It was given all seven bookings, $64 each, and the radio money sat in Paid Social.
    expect(table([radio], 'campaign')).toEqual([['Radio', 1, 45_000, 45_000], ['partner', 6, null, null]]);
    expect(table([radio], 'channel')).toEqual([['Paid Social', 6, null, null], ['QR codes, mailers, TV', 1, 45_000, 45_000]]);

    const takes = (touch: Touch, bill: string) =>
      groupRows(twice(touch), [spendLine('2026-12-01', bill, 'spring sale', 'Spring sale', 30_000)], { credit: 'last', by: 'campaign' }).some((r) => r.bookings === 2 && r.spend === 30_000);
    for (const medium of ['paid_social', 'referral', 'cpc', 'email', 'social']) {
      for (const bill of ['other:radio', 'other:mailer', 'other:print ads', 'other:qr codes']) expect(takes(link('partner', medium), bill), `${medium} on ${bill}`).toBe(false);
      // The bill says whose it is, or names no piece: it is found by its campaign.
      for (const bill of ['other:partner radio', 'other:influencer', 'other:print ads partner']) expect(takes(link('partner', medium), bill), `${medium} on ${bill}`).toBe(true);
    }
    expect(takes(link('wgn', 'referral'), 'other:wgn radio')).toBe(true);
    // A link with no medium says nothing about it.
    expect(takes({ utm_source: 'elmhurst_paper', utm_campaign: 'spring sale' }, 'other:print ads')).toBe(true);
  });

  test('a YouTube campaign meets its bookings whichever way its cost came in: typed as YouTube, or inside the Google export', () => {
    const visits: Touch[] = [
      { utm_source: 'youtube', utm_medium: 'cpc', utm_campaign: 'winter' },
      { utm_source: 'youtube', utm_medium: 'cpc', utm_campaign: 'winter', gclid: 'g1' },
      // Google adds its click id by itself, also where nobody wrote a source on the link.
      { utm_campaign: 'winter', gclid: 'g1' },
    ];
    for (const touch of visits) {
      for (const by of ['channel', 'campaign'] as const) {
        const where = `${JSON.stringify(touch)} by ${by}`;
        expect(met(touch, [spendLine('2026-12-01', 'youtube', 'winter', 'Winter', 8_000)], by), where).toEqual([[2, 8_000, 4_000]]);
        expect(met(touch, [spendLine('2026-12-01', 'google', '555', 'Winter', 8_000)], by), where).toEqual([[2, 8_000, 4_000]]);
      }
    }
    // With a campaign of that name on each, a YouTube visit takes YouTube's and a Google visit Google's.
    const both = spendBook([spendLine('2026-12-01', 'google', '555', 'Winter', 8_000), spendLine('2026-12-01', 'youtube', 'winter', 'Winter', 3_000)]);
    expect(both.campaigns).toHaveLength(2);
    expect(both.find(adPlatform(visits[1]), visits[1])?.platform).toBe('youtube');
    expect(both.find(adPlatform(visits[2]), visits[2])?.platform).toBe('google');
    // No other platform is looked for under a second name.
    expect(both.find('tiktok', visits[0])).toBeUndefined();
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
    expect(row(ad, 'showroom-visit')).toMatchObject({ key: 'a:name|google|showroom-visit', detail: 'Google Ads', bookings: 1, bought: 1 });
    expect(row(ad, 'couple-video')).toMatchObject({ key: 'a:id|911', detail: '911', orders: 1, online: 85_000 });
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

  test('one ad is one row: by its id, and a name alone joins the one ad of that name on the same platform', () => {
    // A signup with its record (the ad's name and id) and an order that fell back on its own columns (the name only).
    const withId: Touch = { utm_source: 'facebook', utm_medium: 'paid_social', utm_content: 'video-a', ad_id: 'AD9', fbclid: 'f1' };
    const signup: SignupReportRow = { ...SIGNUPS[0], ...record(withId, 'Paid Social', 'Facebook ad', { touches: [withId] }) };
    const order = (more: Partial<OrderReportRow>): OrderReportRow => ({
      ...ORDERS[1],
      channel: 'Facebook ad',
      utm_source: 'facebook',
      utm_medium: 'paid_social',
      utm_content: 'Video-A',
      order_number: 'BB-261202-FFFFFF',
      refunded_cents: 0,
      ...more,
    });
    const ads = (rows: { orders?: OrderReportRow[]; signups?: SignupReportRow[]; bookings?: BookingReportRow[] }) =>
      groupRows(toConversions(rows), [], { credit: 'last', by: 'ad' }).map((r) => [r.key, r.label, r.detail, r.orders, r.online, r.signups]);
    // One row. It used to be "video-a · AD9" with the signup and "video-a" with the order.
    expect(ads({ signups: [signup], orders: [order({})] })).toEqual([['a:id|AD9', 'video-a', 'AD9', 1, 50_000, 1]]);
    // In either order of meeting them.
    expect(ads({ orders: [order({})] })).toEqual([['a:name|meta|video-a', 'Video-A', 'Meta', 1, 50_000, 0]]);

    // The same ad met once with its name and once by its id alone is one row, under its name.
    const idOnly: Touch = { utm_source: 'facebook', utm_medium: 'paid_social', ad_id: 'AD9', fbclid: 'f2' };
    const bare: SignupReportRow = { ...SIGNUPS[0], ...record(idOnly, 'Paid Social', 'Facebook ad', { touches: [idOnly] }) };
    expect(ads({ signups: [bare, signup] })).toEqual([['a:id|AD9', 'video-a', 'AD9', 0, 0, 2]]);
    expect(ads({ signups: [bare] })).toEqual([['a:id|AD9', 'AD9', undefined, 0, 0, 1]]);

    // Two ads carry the same name: the name alone cannot say which, and keeps its own row.
    const twin: Touch = { ...withId, ad_id: 'AD10' };
    const other: SignupReportRow = { ...SIGNUPS[0], ...record(twin, 'Paid Social', 'Facebook ad', { touches: [twin] }) };
    expect(ads({ signups: [signup, other], orders: [order({})] }).sort()).toEqual([
      ['a:id|AD10', 'video-a', 'AD10', 0, 0, 1],
      ['a:id|AD9', 'video-a', 'AD9', 0, 0, 1],
      ['a:name|meta|video-a', 'Video-A', 'Meta', 1, 50_000, 0],
    ]);
    // Whatever is folded, the rows still add up to what there is.
    const shared = groupRows(toConversions({ signups: [signup, bare], orders: [order({})] }), [], { credit: 'linear', by: 'ad' });
    expect(shared.reduce((sum, r) => sum + r.orders + r.signups, 0)).toBe(3);
    expect(shared).toHaveLength(1);
  });

  test('an email, a post or another platform\'s ad with the same name is not the ad: each keeps a row of its own', () => {
    const tagged = (utm_source: string, utm_medium: string, more: Touch = {}): Touch => ({
      utm_source,
      utm_medium,
      utm_campaign: 'spring',
      utm_content: 'spring-video',
      landing: '/',
      ...more,
    });
    let id = 100;
    const booked = (touch: Touch, times: number): BookingReportRow[] =>
      Array.from({ length: times }, () => ({
        ...record(touch, channelGroup(touch), channelLabel(touch), { touches: [touch] }),
        id: (id += 1),
        day: '2026-12-02',
        at: '2026-12-02T18:00:00Z',
        ...NO_OUTCOME,
      }));
    const metaAd = tagged('facebook', 'paid_social', { ad_id: 'AD9', fbclid: 'f1' });
    const tiktokAd = tagged('tiktok', 'paid_social');
    const email = tagged('newsletter', 'email');
    const post = tagged('facebook', 'social');
    const bookings = [...booked(email, 3), ...booked(metaAd, 1), ...booked(tiktokAd, 2), ...booked(post, 1)];
    for (const c of CREDITS) {
      // The ad found the one booking it found. It used to be given all seven, because it is the only one with an id.
      const rows = groupRows(toConversions({ bookings }), [], { credit: c.key, by: 'ad' });
      expect(rows.map((r) => [r.key, r.label, r.detail, r.bookings]).sort(), c.key).toEqual([
        ['a:id|AD9', 'spring-video', 'AD9', 1],
        ['a:name|Email|spring-video', 'spring-video', 'Email', 3],
        ['a:name|Organic Social|spring-video', 'spring-video', groupLabel('Organic Social'), 1],
        ['a:name|tiktok|spring-video', 'spring-video', 'TikTok', 2],
      ]);
    }

    // What is folded is still folded: an order that kept only the ad's name joins Meta's ad and not TikTok's.
    const kept: OrderReportRow = { ...ORDERS[1], channel: 'Facebook ad', utm_source: 'facebook', utm_medium: 'paid_social', utm_content: 'Spring-Video' };
    const withOrder = groupRows(toConversions({ bookings, orders: [kept] }), [], { credit: 'last', by: 'ad' });
    expect(withOrder).toHaveLength(4);
    expect(withOrder.find((r) => r.key === 'a:id|AD9')).toMatchObject({ bookings: 1, orders: 1 });
    // Two platforms each know their ad by an id. The name still finds the one on its own platform.
    const tiktokById = tagged('tiktok', 'paid_social', { ad_id: 'TT5', ttclid: 't1' });
    const both = groupRows(toConversions({ bookings: [...booked(metaAd, 1), ...booked(tiktokById, 1), ...booked(tiktokAd, 2)], orders: [kept] }), [], {
      credit: 'last',
      by: 'ad',
    });
    expect(both.map((r) => [r.key, r.bookings, r.orders]).sort()).toEqual([
      ['a:id|AD9', 1, 1],
      ['a:id|TT5', 3, 0],
    ]);
  });

  test('the two spend columns are shown only where spend can be split, and the table is never sorted by a column it lacks', () => {
    const all = COLUMNS.map((c) => c.key);
    expect(columnsFor('channel').map((c) => c.key)).toEqual(all);
    expect(columnsFor('campaign').map((c) => c.key)).toEqual(all);
    for (const by of ['ad', 'keyword', 'landing', 'page', 'device', 'state'] as const) {
      expect(columnsFor(by).map((c) => c.key), by).toEqual(['bookings', 'showed', 'bought', 'showroom', 'orders', 'online', 'signups']);
      // Asked for in the address all the same: the usual order.
      expect(parseReportParams({ by, sort: 'spend' }), by).toMatchObject({ by, sort: 'bookings', dir: 'desc' });
      expect(parseReportParams({ by, sort: 'cost', dir: 'asc' }).sort, by).toBe('bookings');
      expect(parseReportParams({ by, sort: 'online' }).sort, by).toBe('online');
      // And a link from a table sorted by spend to this breakdown does not carry the sort along.
      expect(reportHref({ ...DEFAULT_PARAMS, by: 'campaign', sort: 'spend' }, { by })).toBe(`/admin/marketing?by=${by}`);
    }
    expect(parseReportParams({ by: 'campaign', sort: 'spend' }).sort).toBe('spend');
    expect(reportHref({ ...DEFAULT_PARAMS, sort: 'cost' }, { by: 'campaign' })).toBe('/admin/marketing?by=campaign&sort=cost');
  });

  test('campaigns that brought nobody are read off the table itself, so the Ad spend screen and the overview cannot disagree', () => {
    // The week: Google's search campaign has bookings, Meta's video has an order, "Video Views Test" has nobody.
    expect(unmatchedSpend(convs, SPEND)).toEqual([
      { platform: 'meta', campaign_key: 'video views test', campaign: 'Video Views Test', cost_cents: 1_000, first_day: '2026-12-03', last_day: '2026-12-03' },
    ]);
    // With nobody at all, every campaign that cost money is listed, costliest first, each with its days.
    expect(unmatchedSpend([], SPEND)).toEqual([
      { platform: 'google', campaign_key: '21334455667', campaign: 'Mattress Store Search', cost_cents: 12_000, first_day: '2026-12-01', last_day: '2026-12-03' },
      { platform: 'meta', campaign_key: '120210000000001', campaign: 'Spring Sale Video', cost_cents: 6_000, first_day: '2026-12-02', last_day: '2026-12-03' },
      { platform: 'meta', campaign_key: 'video views test', campaign: 'Video Views Test', cost_cents: 1_000, first_day: '2026-12-03', last_day: '2026-12-03' },
    ]);
    // A campaign that cost nothing is never listed. No spend, no list.
    expect(unmatchedSpend([], [spendLine('2026-12-03', 'google', 'paused', 'Paused', 0)])).toEqual([]);
    expect(unmatchedSpend(convs, [])).toEqual([]);
    expect(unmatchedSpend(convs, null)).toEqual([]);

    // An ad that found a customer who came back another way is not called dead: the
    // Instagram ad was the first visit of the Dec 2 booking, which a Google search got.
    const onlyThatBooking = toConversions({ bookings: [BOOKINGS[1]] });
    expect(row(groupRows(onlyThatBooking, SPEND, { credit: 'last', by: 'campaign' }), 'Spring Sale Video')).toMatchObject({ bookings: 0, spend: 6_000 });
    expect(unmatchedSpend(onlyThatBooking, SPEND).map((c) => c.campaign)).toEqual(['Mattress Store Search', 'Video Views Test']);
    // A staff entry and a booking with no record are nobody's.
    expect(unmatchedSpend(toConversions({ bookings: [BOOKINGS[2], { ...BOOKINGS[0], internal: true }] }), SPEND)).toHaveLength(3);

    // The one rule, stated as a check: under every set of rows the list is exactly the
    // campaigns the overview's own table shows with spend and nothing beside it.
    const sets: PeriodRows[] = [
      WEEK,
      { ...WEEK, bookings: [] },
      { bookings: [BOOKINGS[1]], orders: [], signups: SIGNUPS, spend: SPEND },
      sampleRows(reportPeriods('30', NOW)).current,
    ];
    for (const rows of sets) {
      const all = toConversions(rows);
      const deadInTheTable = groupRows(all, rows.spend, { credit: 'linear', by: 'campaign' })
        .filter((r) => (r.spend ?? 0) > 0 && r.bookings === 0 && r.orders === 0 && r.signups === 0)
        .map((r) => r.key)
        .sort();
      expect(unmatchedSpend(all, rows.spend).map((c) => `c:${c.platform}|${c.campaign_key}`).sort()).toEqual(deadInTheTable);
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
    const { from, to } = reportPeriods('90', NOW);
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
    const { from, to } = reportPeriods('365', NOW);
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
    const leap = reportPeriods('365', new Date('2028-03-12T05:30:00Z'));
    const leapPoints = trendSeries([], leap.from, leap.to).points;
    expect(leapPoints).toHaveLength(12);
    expect(leapPoints[0]).toMatchObject({ from: '2027-03-12', to: '2027-04-10', days: 30, short: true });
    expect(leapPoints.reduce((sum, p) => sum + p.days, 0)).toBe(365);
  });

  test('every booking and order of the range is in exactly one point, however it is drawn', () => {
    for (const r of RANGES) {
      const periods = reportPeriods(r.key, NOW);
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
    const { tiles, spendThrough: through } = buildOverview(WEEK, WEEK_BEFORE, params, PERIODS, ALL_IMPORTED);
    // The three after Bookings count the bookings made in the period, and say so.
    // The last one is all ad spend over every booking, and is named for that.
    expect(tiles.map((t) => t.label)).toEqual([
      'Bookings',
      'Of these: showed up',
      'Of these: bought',
      'Their showroom sales',
      'Online orders',
      'Online sales',
      'Signups',
      'Ad spend',
      'Ad spend per booking',
    ]);
    // The table's columns have the same names, but a row's last number is that row's own cost per booking.
    expect(COLUMNS.map((c) => c.label)).toEqual([...tiles.slice(0, 8).map((t) => t.label), 'Cost per booking']);
    expect(ALL_ROW_COST).toBe('Ad spend ÷ all bookings');
    // The week's spend reaches its last day: nothing to say about how far it goes.
    expect(through).toBeNull();
    expect(tiles.map((t) => t.through)).toEqual(new Array(9).fill(null));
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
    const { tiles } = buildOverview(WEEK, busier, params, PERIODS, ALL_IMPORTED);
    const tile = (key: string) => tiles.find((t) => t.key === key);
    expect(tile('showed')).toMatchObject({ value: 3, change: null, failed: false });
    expect(tile('bought')).toMatchObject({ value: 2, change: null, failed: false });
    expect(tile('showroom')).toMatchObject({ value: 250_000, change: null, failed: false });
    // The numbers that are complete the moment they happen are compared as usual.
    expect(tile('bookings')).toMatchObject({ value: 5, change: 0.25 });
    expect(tile('cost')).toMatchObject({ value: 3_800, change: 0.9 });
  });

  test('ad spend that stops short of the period: the page says through which day, compares nothing, and counts the spend and the bookings up to that day', () => {
    // The week's spend as it is two days before the import catches up: Dec 1 and
    // Dec 2 are in ($110), Dec 3 is not ($80 still to come).
    const imported = SPEND.filter((s) => s.day <= '2026-12-02');
    const short = buildOverview({ ...WEEK, spend: imported }, WEEK_BEFORE, params, PERIODS, reach('2026-12-02', '2026-12-02'));
    const tile = (overview: typeof short, key: string) => overview.tiles.find((t) => t.key === key);
    expect(short.spendThrough).toBe('2026-12-02');
    // Both spend tiles carry the day and show no change. Read against the week
    // before, this was "cost per booking down 73%", in green.
    expect(tile(short, 'spend')).toMatchObject({ value: 11_000, through: '2026-12-02', change: null });
    // Four of the five bookings were made by Dec 2: $110 over four, not over five.
    expect(tile(short, 'cost')).toMatchObject({ value: 2_750, through: '2026-12-02', change: null, label: 'Ad spend per booking' });
    // No other tile is touched.
    expect(tile(short, 'bookings')).toMatchObject({ value: 5, change: 4, through: null });
    expect(short.tiles.filter((t) => t.through).map((t) => t.key)).toEqual(['spend', 'cost']);
    // The "All" row is the tile, and each row divides its own spend by its own bookings up to that day.
    expect(short.table!.total).toMatchObject({ bookings: 5, spend: 11_000, cost: 2_750 });
    // Paid Search: $80 of spend, two bookings, one of them made on Dec 3. $80 over one.
    expect(row(short.table!.rows, 'Paid Search')).toMatchObject({ bookings: 2, spend: 8_000, cost: 8_000 });
    expect(row(groupRows(toConversions(WEEK), imported, { credit: 'last', by: 'campaign', through: '2026-12-02' }), 'Mattress Store Search')).toMatchObject({
      bookings: 2,
      spend: 8_000,
      cost: 8_000,
    });
    // Without the day the same rows divide by every booking, as before.
    expect(row(groupRows(toConversions(WEEK), imported, { credit: 'last', by: 'channel' }), 'Paid Search')).toMatchObject({ bookings: 2, cost: 4_000 });
    // A share of a booking counts as a share: under "Shared" Paid Social has half of the Dec 2 booking.
    expect(row(groupRows(toConversions(WEEK), imported, { credit: 'linear', by: 'channel', through: '2026-12-02' }), 'Paid Social')).toMatchObject({
      bookings: 0.5,
      spend: 3_000,
      cost: 6_000,
    });

    // The two platforms rarely stop on the same day. Google is in for the whole week ($120), Meta for Dec 1 and Dec 2 ($40).
    const googleAhead = [spendLine('2026-12-01', 'meta', '120210000000001', 'Spring Sale Video', 1_000), ...SPEND.filter((s) => s.platform === 'google' || s.day <= '2026-12-02')];
    const uneven = buildOverview({ ...WEEK, spend: googleAhead }, WEEK_BEFORE, params, PERIODS, reach('2026-12-03', '2026-12-02'));
    expect(uneven.spendThrough).toBe('2026-12-02');
    // The amount is for the days the date beside it names: $80 of Google's and Meta's $40. It used to
    // include Google's $40 of Dec 3 under "through Dec 2", beside a cost per booking that did not.
    expect(tile(uneven, 'spend')).toMatchObject({ value: 12_000, through: '2026-12-02', change: null });
    expect(tile(uneven, 'cost')).toMatchObject({ value: 3_000, through: '2026-12-02', change: null });
    // So on the whole page the ad spend shown is what each cost per booking is worked out from.
    for (const by of ['channel', 'campaign'] as const) {
      const { rows, total } = buildOverview({ ...WEEK, spend: googleAhead }, WEEK_BEFORE, { ...params, by }, PERIODS, reach('2026-12-03', '2026-12-02')).table!;
      expect(total, by).toMatchObject({ bookings: 5, spend: 12_000, cost: 3_000 });
      expect(rows.reduce((sum, r) => sum + (r.spend ?? 0), 0), by).toBe(12_000);
      expect(rows.find((r) => r.label === (by === 'channel' ? 'Paid Search' : 'Mattress Store Search')), by).toMatchObject({ bookings: 2, spend: 8_000, cost: 8_000 });
    }

    // The same over a month. One Google booking and $50 of Google spend every day is $50 per booking,
    // also while Meta's file is ten days behind.
    const month = { from: '2026-11-04', to: '2026-12-03', prevFrom: '2026-10-05', prevTo: '2026-11-03', days: 30 };
    const days = daysIn(month.from, month.to);
    const steady = days.map((day, id): BookingReportRow => ({ ...BOOKINGS[0], id, day, at: `${day}T18:00:00Z` }));
    const metaFor = (n: number) =>
      days.flatMap((day, i) => [
        spendLine(day, 'google', '21334455667', 'Mattress Store Search', 5_000),
        ...(i < n ? [spendLine(day, 'meta', 'old reel', 'Old Reel', 1_000)] : []),
      ]);
    const behind = buildOverview({ bookings: steady, orders: [], signups: [], spend: metaFor(20) }, null, params, month);
    expect(behind.spendThrough).toBe('2026-11-23');
    expect(row(behind.table!.rows, 'Paid Search')).toMatchObject({ bookings: 30, spend: 100_000, cost: 5_000 });
    // Both platforms' $1,200 of those twenty days over their twenty bookings.
    expect(tile(behind, 'spend')).toMatchObject({ value: 120_000 });
    expect(tile(behind, 'cost')).toMatchObject({ value: 6_000 });

    // A campaign filed under its name on some days and its id on others is cut at the same day.
    const split = [
      spendLine('2026-12-03', 'google', 'mattress store search', 'Mattress Store Search', 4_000),
      spendLine('2026-12-02', 'google', '21334455667', 'Mattress Store Search', 3_000),
      spendLine('2026-12-01', 'google', '21334455667', 'Mattress Store Search', 5_000),
    ];
    const cents = (through?: string) => {
      const book = spendBook(split, { through });
      expect(book.totalCents).toBe(book.campaigns.reduce((sum, c) => sum + c.cents, 0));
      return book.campaigns.map((c) => [c.key, c.cents]);
    };
    expect(cents('2026-12-02')).toEqual([['21334455667', 8_000]]);
    expect(cents('2026-12-03')).toEqual([['21334455667', 12_000]]);
    expect(cents()).toEqual([['21334455667', 12_000]]);
    // A campaign that only began after that day: the booking whose link names it is shown, and neither spend nor a cost per booking yet.
    const later = { credit: 'last', by: 'campaign', through: '2026-12-02' } as const;
    expect(row(groupRows(toConversions(WEEK), split.slice(0, 1), later), 'Mattress Store Search')).toMatchObject({ bookings: 1, spend: null, cost: null });
    // With nobody arriving through it, it has no row yet: the table is about the days up to then.
    expect(groupRows([], split.slice(0, 1), later)).toEqual([]);

    // Spend that ends before the period began: $0 "through" that day, and no cost per booking at all.
    const stale = buildOverview({ ...WEEK, spend: [] }, WEEK_BEFORE, params, PERIODS, reach('2026-11-25', '2026-11-20'));
    expect(stale.spendThrough).toBe('2026-11-25');
    expect(stale.table!.rows.every((r) => r.spend === null && r.cost === null)).toBe(true);
    expect(tile(stale, 'spend')).toMatchObject({ value: 0, through: '2026-11-25', change: null });
    expect(tile(stale, 'cost')).toMatchObject({ value: null, through: '2026-11-25', change: null });
    // Spend that could not be read says "Could not load", not a day.
    const unread = buildOverview({ ...WEEK, spend: null }, WEEK_BEFORE, params, PERIODS, reach('2026-12-01', '2026-12-01'));
    expect(unread.spendThrough).toBeNull();
    expect(unread.tiles.filter((t) => t.through)).toEqual([]);
  });

  test('the day the spend reaches is the earliest last day of the platforms that are running', () => {
    const through = (current: AdSpendRow[] | null, previous: AdSpendRow[] | null, coverage?: SpendCoverageRow[] | null) =>
      spendReach(PERIODS, current, previous, coverage).through;
    // Both platforms through the last day, or beyond it: complete.
    expect(through(SPEND, PREV_SPEND, ALL_IMPORTED)).toBeNull();
    expect(through(SPEND, PREV_SPEND, reach('2026-12-09', '2026-12-04'))).toBeNull();
    // One platform up to date does not make up for another that stops short: the earliest last day counts.
    expect(through(SPEND, PREV_SPEND, reach('2026-12-03', '2026-12-01'))).toBe('2026-12-01');
    // Spend dated after the period does not make a platform that is two days short of its end look long stopped.
    expect(through(SPEND, PREV_SPEND, reach('2026-12-30', '2026-12-01'))).toBe('2026-12-01');
    // Platform names are read as the report reads them.
    const written = [
      { platform: 'Google Ads', first_day: '2026-07-01', last_day: '2026-12-03' },
      { platform: 'Facebook', first_day: '2026-07-01', last_day: '2026-11-30' },
    ];
    expect(through(SPEND, PREV_SPEND, written)).toBe('2026-11-30');
    // No spend in either period: the newest day any platform reaches says how old the import is.
    expect(through([], [], reach('2026-10-31', '2026-11-10'))).toBe('2026-11-10');
    // Nor in this one, with some the week before: the same.
    expect(through([], PREV_SPEND, reach('2026-11-25', '2026-11-20'))).toBe('2026-11-25');
    expect(through([], PREV_SPEND)).toBe('2026-11-25');
    // Nothing imported, ever: nothing to say. Nor when the spend could not be read.
    expect(through([], [], [])).toBeNull();
    expect(through(null, PREV_SPEND, reach('2026-12-01', '2026-12-01'))).toBeNull();
    // Without that reading, the rows of the two periods are what there is to go by.
    const imported = SPEND.filter((s) => s.day <= '2026-12-02');
    expect(through(imported, PREV_SPEND)).toBe('2026-12-02');
    expect(through(imported, PREV_SPEND, null)).toBe('2026-12-02');
    expect(through(SPEND, null)).toBeNull();
  });

  /** A shop that spends $20 a day on Google and gets one Google booking a day, read on Dec 23, with whatever else was imported. */
  const steadyShop = (range: ReportParams['range'], more: AdSpendRow[] = [], opts: { googleFrom?: string; googleTo?: string; bookings?: boolean } = {}) => {
    const periods = reportPeriods(range, new Date('2026-12-23T18:00:00Z'));
    const google = daysIn(opts.googleFrom ?? '2024-12-01', opts.googleTo ?? '2026-12-22').map((day) => spendLine(day, 'google', 'steady', 'Steady', 2_000));
    const spend = [...google, ...more];
    const within = <T extends { day: string }>(rows: T[], from: string, to: string) => rows.filter((r) => r.day >= from && r.day <= to);
    const read = (from: string, to: string): PeriodRows => ({
      bookings: daysIn(from, to).map((day, id) => ({ ...BOOKINGS[0], id, day, at: `${day}T18:00:00Z` })),
      orders: [],
      signups: [],
      spend: within(spend, from, to),
    });
    // As `spendCoverage` reads it from the table.
    const coverage = [...new Set(spend.map((s) => s.platform))].map((platform) => {
      const its = [...new Set(spend.filter((s) => s.platform === platform).map((s) => s.day))].sort();
      const file_from = its.find((day, i) => i + 1 < its.length && daysBetween(day, its[i + 1]) < 7) ?? null;
      return { platform, first_day: its[0], last_day: its[its.length - 1], before_last_day: its.at(-2) ?? null, file_from };
    });
    const open = (by: ReportParams['by']) => buildOverview(read(periods.from, periods.to), read(periods.prevFrom, periods.prevTo), { ...params, by }, periods, coverage);
    const overview = open('campaign');
    const tile = (key: string) => overview.tiles.find((t) => t.key === key)!;
    return { overview, spend: tile('spend'), cost: tile('cost'), channel: (label: string) => row(open('channel').table!.rows, label) };
  };
  const trial = (platform: string, ...days: string[]) => days.map((day) => spendLine(day, platform, 'trial', 'Trial', 4_000));

  test('a platform that was switched off, or billed once, does not hold the day back for the others', () => {
    // Nothing but Google, imported in full: $20 a booking and no date, over every range.
    for (const r of RANGES) {
      expect(steadyShop(r.key).overview.spendThrough, r.label).toBeNull();
      expect(steadyShop(r.key).cost.value, r.label).toBe(2_000);
    }

    // One bill from Nextdoor on Nov 10. The 30 days start on Nov 23: the page used to say "through Nov 10",
    // a day before they begin, and showed no cost per booking at all.
    const nextdoor = trial('nextdoor', '2026-11-10');
    const month = steadyShop('30', nextdoor);
    expect(month.overview.periods.from).toBe('2026-11-23');
    expect(month.overview.spendThrough).toBeNull();
    expect(month.spend).toMatchObject({ value: 60_000, through: null });
    expect(month.cost).toMatchObject({ value: 2_000, through: null });
    // Inside the range it is money like any other, and still cuts nothing off: $1,840 over 90 bookings.
    expect(steadyShop('90', nextdoor).spend).toMatchObject({ value: 184_000, through: null });
    expect(steadyShop('90', nextdoor).cost).toMatchObject({ value: 2_044, through: null });
    // Also in the days right after the bill came, and when it comes once a month.
    expect(steadyShop('30', trial('yelp', '2026-12-18')).overview.spendThrough).toBeNull();
    expect(steadyShop('30', trial('yelp', '2026-11-15', '2026-12-15')).overview.spendThrough).toBeNull();

    // A two-day trial on TikTok in March: twelve months are twelve months, not the ones up to March 11.
    const tiktok = trial('tiktok', '2026-03-10', '2026-03-11');
    const year = steadyShop('365', tiktok);
    expect(year.overview.spendThrough).toBeNull();
    expect(year.spend).toMatchObject({ value: 365 * 2_000 + 8_000 });
    expect(year.cost).toMatchObject({ value: 2_022 });
    // Two weeks is the line. Meta 14 days behind Google may be waiting for its import. At 15 it has stopped.
    const metaTo = (day: string) => trial('meta', ...daysIn('2024-12-01', day));
    expect(steadyShop('30', metaTo('2026-12-08')).overview.spendThrough).toBe('2026-12-08');
    expect(steadyShop('30', metaTo('2026-12-07')).overview.spendThrough).toBeNull();
    // Off for longer than that, it has stopped, and the drop is real.
    const stopped = steadyShop('30', metaTo('2026-11-22'));
    expect(stopped.overview.spendThrough).toBeNull();
    expect(stopped.spend.change).toBeCloseTo((2_000 - 6_000) / 6_000, 6);

    // One day imported and nothing else anywhere is not a bill beside a file. It is how far the import got.
    const firstDay = steadyShop('30', [], { googleFrom: '2026-12-10', googleTo: '2026-12-10' });
    expect(firstDay.overview.spendThrough).toBe('2026-12-10');
    // It does not say that ad spend began there: a line on its own may as well be a bill. $20 over the 18 bookings up to that day.
    expect(firstDay.overview.spendSince).toBeNull();
    expect(firstDay.cost.value).toBe(111);
  });

  test('a platform a week or two behind is waiting for its import: the 7 days say through which day, as the 30 days do, and show no cost per booking without it', () => {
    // Google's $20 and Meta's $40 every day for one booking a day: $60. These seven days start on Dec 16.
    const metaTo = (...days: string[]) => trial('meta', ...daysIn('2024-12-01', days[0]), ...days.slice(1));
    expect(steadyShop('7').overview.periods).toMatchObject({ from: '2026-12-16', to: '2026-12-22', prevFrom: '2026-12-09' });
    expect(steadyShop('7', metaTo('2026-12-16')).cost).toMatchObject({ value: 6_000, through: '2026-12-16' });
    for (let behind = 7; behind <= 13; behind++) {
      const last = addDays('2026-12-22', -behind);
      const week = steadyShop('7', metaTo(last));
      // This read "$20" with no date, from Google's spend alone: two thirds too low, from the very day the
      // Ad spend screen starts to mark Meta as late. On the last of these days it was "down" in green.
      expect(week.overview.spendThrough, last).toBe(last);
      expect(week.spend, last).toMatchObject({ value: 0, through: last, change: null });
      expect(week.cost, last).toMatchObject({ value: null, through: last, change: null });
      expect(week.overview.table!.rows.every((r) => r.cost === null), last).toBe(true);
      const month = steadyShop('30', metaTo(last));
      expect(month.overview.spendThrough, last).toBe(last);
      expect(month.cost.value, last).toBe(6_000);
    }
    // Two weeks: with no spend in either of the two weeks on screen, it is taken to be switched off.
    expect(steadyShop('7', metaTo('2026-12-08')).cost).toMatchObject({ value: 2_000, through: null });

    // One line of the file is left in view, and the lines before it are not. It is a file all the same, also when it skips a day.
    expect(steadyShop('7', metaTo('2026-12-07', '2026-12-10')).overview.spendThrough).toBe('2026-12-10');
    // A bill that comes once a month is no file, whichever day it came on, and is not waited for.
    for (const day of daysIn('2026-12-09', '2026-12-15')) {
      const billed = steadyShop('7', trial('nextdoor', addMonths(day, -2), addMonths(day, -1), day));
      expect(billed.cost, day).toMatchObject({ value: 2_000, through: null });
    }
    // Not told which day of spend came before the last one, a line of the file may be out of view.
    const metaLast = spendLine(PREV_FROM, 'meta', 'old reel', 'Old Reel', 1_000);
    expect(spendReach(PERIODS, SPEND.filter((s) => s.platform === 'google'), [...PREV_SPEND, metaLast], reach(TO, PREV_FROM))).toEqual({ since: null, through: PREV_FROM, comparable: false });

    // Beside a mailer's bill and nothing else, too: Google's file ends the week before and is on its way.
    const mailer = spendLine('2026-12-18', 'other:valpak', 'winter mailer', 'Winter Mailer', 120_000);
    expect(steadyShop('7', [mailer], { googleTo: '2026-12-14' }).cost).toMatchObject({ value: null, through: '2026-12-14' });
    expect(steadyShop('30', [mailer], { googleTo: '2026-12-14' }).cost).toMatchObject({ value: 2_000, through: '2026-12-14' });
  });

  test('a mailer\'s bill is no platform\'s file: it holds no day back, and with nothing else in the period its cost per booking is shown', () => {
    const bill = (day: string, platform = 'other:valpak') => spendLine(day, platform, 'winter mailer', 'Winter Mailer', 120_000);
    for (const platform of ['other', 'other:valpak', 'Valpak']) {
      const mailer = bill('2026-11-28', platform);
      const listed = { platform, first_day: '2026-11-28', last_day: '2026-11-28' };
      expect(spendReach(PERIODS, [...SPEND, mailer], PREV_SPEND).through, platform).toBeNull();
      expect(spendReach(PERIODS, [...SPEND, mailer], PREV_SPEND, [...ALL_IMPORTED, listed]).through, platform).toBeNull();
      expect(spendReach(PERIODS, [mailer], [], [listed]), platform).toEqual({ since: null, through: null, comparable: true });
      // The bill does not hide that a platform is behind.
      expect(spendReach(PERIODS, [...SPEND, mailer], PREV_SPEND, [...reach('2026-12-03', '2026-12-01'), listed]).through, platform).toBe('2026-12-01');
    }

    // Google stopped on May 5, and a $1,200 mailer on Dec 10 brought bookings. The page used to say
    // "through May 5" beside that $1,200 and left the mailer's cost per booking empty.
    const mailerOnly = steadyShop('30', [bill('2026-12-10')], { googleTo: '2026-05-05' });
    expect(mailerOnly.overview.spendThrough).toBeNull();
    expect(mailerOnly.spend).toMatchObject({ value: 120_000, through: null });
    expect(mailerOnly.cost).toMatchObject({ value: 4_000, through: null });
    const scan: Touch = { utm_source: 'busby', utm_medium: 'direct_mail', utm_campaign: 'winter mailer', owned: true };
    const four = ['12', '14', '15', '18'].map((d, id): BookingReportRow => ({
      ...record(scan, channelGroup(scan), channelLabel(scan), { touches: [scan] }),
      id,
      day: `2026-12-${d}`,
      at: `2026-12-${d}T18:00:00Z`,
      ...NO_OUTCOME,
    }));
    const { periods } = mailerOnly.overview;
    const page = buildOverview({ bookings: four, orders: [], signups: [], spend: [bill('2026-12-10')] }, WEEK_BEFORE, { ...params, by: 'campaign' }, periods, reach('2026-05-05', '2026-05-05'));
    expect(page.table!.rows.map((r) => [r.label, r.detail, r.bookings, r.spend, r.cost])).toEqual([['Winter Mailer', 'Valpak', 4, 120_000, 30_000]]);
    // The same on twelve months, which hold Google's last spend too: 126 days at $20 and the mailer, over a year of bookings.
    const year = steadyShop('365', [bill('2026-12-10')], { googleFrom: '2025-12-31', googleTo: '2026-05-05' });
    expect(year.overview.spendThrough).toBeNull();
    expect(year.spend).toMatchObject({ value: 126 * 2_000 + 120_000, through: null });
    expect(row(year.overview.table!.rows, 'Winter Mailer')).toMatchObject({ spend: 120_000 });
    // A bill says less than a platform's file does. Google three weeks behind a mailer is still taken to be behind; after a month it has stopped.
    expect(steadyShop('90', [bill('2026-12-10')], { googleTo: '2026-11-19' }).overview.spendThrough).toBe('2026-11-19');
    expect(steadyShop('90', [bill('2026-12-10')], { googleTo: '2026-11-10' }).overview.spendThrough).toBe('2026-11-10');
    expect(steadyShop('90', [bill('2026-12-10')], { googleTo: '2026-11-09' }).overview.spendThrough).toBeNull();
    expect(steadyShop('90', trial('yelp', '2026-12-10'), { googleTo: '2026-11-09' }).overview.spendThrough).toBeNull();
    // With no bill either, the date is shown, and there is no spend for it to cut off.
    expect(steadyShop('30', [], { googleTo: '2026-05-05' }).spend).toMatchObject({ value: 0, through: '2026-05-05', change: null });
  });

  test('imports that begin partway through the period before: the spend tiles are not compared with it', () => {
    // The same $20 and one booking every day all along. Only the last 40 days were imported.
    const partway = steadyShop('30', [], { googleFrom: '2026-11-13' });
    expect(partway.overview.spendThrough).toBeNull();
    expect(partway.spend.value).toBe(60_000);
    expect(partway.cost.value).toBe(2_000);
    // This read "up 200%" on both, the second in red, with nothing changed.
    expect([partway.spend.change, partway.cost.change]).toEqual([null, null]);
    // The other tiles are compared as usual.
    expect(partway.overview.tiles.find((t) => t.key === 'bookings')).toMatchObject({ change: 0 });
    // Seven days need only two weeks of spend, and those are in.
    const week = steadyShop('7', [], { googleFrom: '2026-11-13' });
    expect([week.spend.change, week.cost.change]).toEqual([0, 0]);
    // The first day of the period before is enough, and the day after it is one day short.
    expect(partway.overview.periods.prevFrom).toBe('2026-10-24');
    expect(steadyShop('30', [], { googleFrom: '2026-10-24' }).spend.change).toBe(0);
    expect(steadyShop('30', [], { googleFrom: '2026-10-25' }).spend.change).toBeNull();
    // One platform's history does not stand in for another's: Meta's import begins on Nov 13, and Google's long before.
    const meta = trial('meta', ...daysIn('2026-11-13', '2026-12-22'));
    expect(steadyShop('30', meta).cost).toMatchObject({ value: 6_000, change: null });
    // A bill, or a platform that has stopped since, does not decide it: Google's spend is all there.
    expect(steadyShop('30', trial('yelp', '2026-12-01')).cost.change).not.toBeNull();
    expect(steadyShop('30', trial('tiktok', '2026-11-25', '2026-11-26')).cost.change).not.toBeNull();
    // Nor does an old bill vouch for a platform whose import begins later, its own bill or another platform's.
    for (const platform of ['yelp', 'google']) {
      expect(steadyShop('30', trial(platform, '2026-01-05'), { googleFrom: '2026-11-13' }).cost.change, platform).toBeNull();
    }
  });

  test('imports that begin partway through the period: the page says from which day, and counts the spend and the bookings since then', () => {
    // $20 of Google and one booking a day all along, so $20 per booking, whatever part of it was imported. This is the last 60 days.
    const sixty = { googleFrom: '2026-10-24' };
    for (const r of RANGES) {
      const { overview, spend, cost, channel } = steadyShop(r.key, [], sixty);
      const partial = r.days > 60;
      const since = partial ? '2026-10-24' : null;
      expect(overview.spendSince, r.label).toBe(since);
      expect(overview.spendThrough, r.label).toBeNull();
      expect(spend, r.label).toMatchObject({ value: Math.min(r.days, 60) * 2_000, since, through: null });
      // Over the bookings of the whole range this was $13 on 90 days and $3 on 12 months, for as long as the import was young.
      expect(cost, r.label).toMatchObject({ value: 2_000, since, through: null });
      expect(channel('Paid Search'), r.label).toMatchObject({ bookings: r.days, spend: spend.value, cost: 2_000 });
      expect(overview.table!.total, r.label).toMatchObject({ bookings: r.days, cost: 2_000 });
      // Part of a range is not compared with the one before it. Nor is a range whose period before is not all in.
      expect([spend.change, cost.change], r.label).toEqual(r.key === '7' || r.key === '30' ? [0, 0] : [null, null]);
      // No other tile says a day.
      expect(overview.tiles.filter((t) => t.since).map((t) => t.key), r.label).toEqual(partial ? ['spend', 'cost'] : []);
    }
    // Two days imported so far: this was $1.33.
    expect(steadyShop('30', [], { googleFrom: '2026-12-21' }).cost).toMatchObject({ value: 2_000, since: '2026-12-21' });
    // Both ends open: 58 days, over their 58 bookings.
    const both = steadyShop('90', [], { ...sixty, googleTo: '2026-12-20' });
    expect(both.spend).toMatchObject({ value: 58 * 2_000, since: '2026-10-24', through: '2026-12-20', change: null });
    expect(both.cost).toMatchObject({ value: 2_000, since: '2026-10-24', through: '2026-12-20', change: null });

    // The first day of the range is enough, and the day after it is one day short.
    const from = steadyShop('90').overview.periods.from;
    expect(steadyShop('90', [], { googleFrom: from }).overview.spendSince).toBeNull();
    expect(steadyShop('90', [], { googleFrom: addDays(from, 1) }).overview.spendSince).toBe(addDays(from, 1));
    // The earliest day of any platform decides: Meta's ads began later, and nothing is cut off for that.
    const meta = trial('meta', ...daysIn('2026-12-01', '2026-12-22'));
    expect(steadyShop('90', meta).cost).toMatchObject({ value: Math.round((90 * 2_000 + 22 * 4_000) / 90), since: null });
    expect(steadyShop('90', meta, sixty).cost).toMatchObject({ value: Math.round((60 * 2_000 + 22 * 4_000) / 60), since: '2026-10-24' });

    // The amount is for the days the date names, so a mailer's bill from before the first import is not in it.
    const bill = (day: string) => spendLine(day, 'other:valpak', 'winter mailer', 'Winter Mailer', 120_000);
    const early = steadyShop('90', [bill('2026-10-05')], sixty);
    expect(early.spend).toMatchObject({ value: 120_000, since: '2026-10-24' });
    // Its own row in the table by campaign still says what it cost, and when.
    const mailerRow = (shop: ReturnType<typeof steadyShop>) => row(shop.overview.table!.rows, 'Winter Mailer');
    expect(mailerRow(early)).toMatchObject({ detail: 'Valpak · Oct 5', bookings: 0, spend: 120_000, cost: null });
    expect(mailerRow(steadyShop('365', [bill('2025-12-28'), bill('2026-01-28')], sixty))).toMatchObject({ detail: 'Valpak · Dec 28, 2025 to Jan 28, 2026', spend: 240_000 });
    const inside = steadyShop('90', [bill('2026-11-05')], sixty);
    expect(inside.spend).toMatchObject({ value: 240_000, since: '2026-10-24' });
    expect(mailerRow(inside)).toMatchObject({ detail: 'Valpak', spend: 120_000 });
    // Billed on both sides of the days in the heading and never on one of them: no spend to show. "$0" said that it was free.
    const around = steadyShop('90', [bill('2026-10-05'), bill('2026-12-21')], { ...sixty, googleTo: '2026-12-18' });
    expect(around.spend).toMatchObject({ value: 56 * 2_000, since: '2026-10-24', through: '2026-12-18' });
    expect(mailerRow(around)).toBeUndefined();
    expect(row(around.overview.table!.rows, 'Steady')).toMatchObject({ spend: 56 * 2_000 });
    // With no platform imported at all there is nothing to wait for: the bill is over every booking, as before.
    const billOnly = buildOverview({ ...WEEK, spend: [bill('2026-12-01')] }, WEEK_BEFORE, params, PERIODS, [{ platform: 'other:valpak', first_day: '2026-12-01', last_day: '2026-12-01' }]);
    expect(billOnly).toMatchObject({ spendSince: null, spendThrough: null });
    expect(billOnly.tiles.find((t) => t.key === 'cost')?.value).toBe(24_000);

    // The first import holds nothing but today, which is after the period.
    expect(steadyShop('30', [], { googleFrom: '2026-12-23', googleTo: '2026-12-23' }).cost).toMatchObject({ value: null, since: null, through: null });
    // Yesterday and today are a file that begins yesterday. One of the two is in view, and it is no bill beside Nextdoor's.
    expect(steadyShop('30', trial('nextdoor', '2026-12-10'), { googleFrom: '2026-12-22', googleTo: '2026-12-23' }).cost).toMatchObject({ value: 2_000, since: '2026-12-22', through: null });
    // Nothing imported, or not read: no day to say.
    expect(spendReach(PERIODS, [], [], [])).toMatchObject({ since: null, through: null });
    expect(spendReach(PERIODS, null, null, reach('2026-12-03', '2026-12-03'))).toMatchObject({ since: null, through: null });
  });

  test('a bill typed in by hand is not the day the imports begin', () => {
    const none = { googleFrom: '2026-12-02', googleTo: '2026-12-01' };
    const monthly = (platform: string, last: string, months: number) => trial(platform, ...Array.from({ length: months }, (_, n) => addMonths(last, n - months + 1)));
    for (const r of RANGES) {
      // Nothing but bills, one or one a month: no first day, on any range. One bill cut every longer range down to the day it was dated.
      expect(steadyShop(r.key, trial('nextdoor', '2026-12-01'), none).overview, r.label).toMatchObject({ spendSince: null, spendThrough: '2026-12-01' });
      expect(steadyShop(r.key, monthly('yelp', '2026-12-22', 7), none).overview, r.label).toMatchObject({ spendSince: null, spendThrough: null });
      // An old bill, or a run of them, hid that Google's file only begins on Oct 24: $13 on 90 days, and $6 on twelve months.
      for (const old of [trial('nextdoor', '2026-06-06'), monthly('yelp', '2026-09-15', 6), trial('google', '2026-06-06')]) {
        const shop = steadyShop(r.key, old, { googleFrom: '2026-10-24' });
        const since = r.days > 60 ? '2026-10-24' : null;
        expect(shop.cost, `${r.label}, ${old[0].platform}`).toMatchObject({ value: 2_000, since, through: null });
      }
    }
    // Nor does a file that begins after the period: what the period holds is the mailer's bill, all of it.
    const mailer = spendLine('2026-11-28', 'other:valpak', 'winter mailer', 'Winter Mailer', 120_000);
    const tomorrow = { platform: 'google', first_day: addDays(TO, 1), last_day: addDays(TO, 2), before_last_day: addDays(TO, 1), file_from: addDays(TO, 1) };
    expect(spendReach(PERIODS, [mailer], [], [tomorrow])).toMatchObject({ since: null, through: null });
    // The two spend tiles are not compared when only the start of the period is missing: Nextdoor's monthly bill goes
    // back a year and is up to date, and a trial on TikTok, long over, began a day into the period.
    const alone = steadyShop('30', [...monthly('nextdoor', '2026-12-22', 12), ...trial('tiktok', '2026-11-24', '2026-11-25', '2026-12-03')], none);
    expect(alone.spend).toMatchObject({ since: '2026-11-24', through: null, change: null });
    expect(alone.cost).toMatchObject({ since: '2026-11-24', through: null, change: null });
    // With only bills to go by at the end, the last day can be before the first one. Then only the last is said, and what was spent up to it is counted.
    const apart = steadyShop('30', [...trial('nextdoor', '2026-11-28'), ...trial('meta', '2026-12-01', '2026-12-02', '2026-12-09')], none);
    expect(apart.spend).toMatchObject({ value: 4_000, since: null, through: '2026-11-28' });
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
    const noBefore = buildOverview(WEEK, { ...WEEK_BEFORE, bookings: null }, params, PERIODS, ALL_IMPORTED);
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
    const now = NOW;
    // In the sample, as on the real page most mornings, the newest days of ad spend are still to be imported.
    const sampleThrough = addDays(TO, -SPEND_DAYS_BEHIND);
    expect(SPEND_DAYS_BEHIND).toBeGreaterThan(0);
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
      // So the two spend tiles say through which day, and are not compared either.
      expect(overview.spendThrough, r.label).toBe(sampleThrough);
      // Only the longest range goes back to before the first import.
      expect(overview.spendSince, r.label).toBe(r.key === '365' ? addDays(TO, 1 - SPEND_DAYS_IMPORTED) : null);
      expect(sample.current.spend!.every((x) => x.day <= sampleThrough), r.label).toBe(true);
      expect(overview.tiles.filter((t) => t.through === sampleThrough).map((t) => t.key), r.label).toEqual(['spend', 'cost']);
      expect(overview.tiles.filter((t) => t.change === null).map((t) => t.key), r.label).toEqual([...NOT_COMPARED, 'spend', 'cost']);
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
      const now = new Date(NOW.getTime() + n * 86_400_000);
      const periods = reportPeriods('7', now);
      const sample = sampleRows(periods);
      const overview = buildOverview(sample.current, sample.previous, params, periods);
      const day = periods.to;
      expect(overview.tiles.filter((t) => t.failed || !t.value || t.value <= 0).map((t) => t.key), day).toEqual([]);
      expect(overview.tiles.filter((t) => t.change === null).map((t) => t.key), day).toEqual([...NOT_COMPARED, 'spend', 'cost']);
      expect(overview.spendThrough, day).toBe(addDays(day, -SPEND_DAYS_BEHIND));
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

  test('the days ad spend is known for, as they stand beside "Ad spend"', () => {
    const end = '2026-12-22';
    expect(fmtSpendDays({ through: '2026-12-20' }, end)).toBe('through Dec 20');
    expect(fmtSpendDays({ since: '2026-10-24' }, end)).toBe('from Oct 24');
    expect(fmtSpendDays({ since: '2026-10-24', through: '2026-12-20' }, end)).toBe('Oct 24 to Dec 20');
    // One day imported so far.
    expect(fmtSpendDays({ since: '2026-12-10', through: '2026-12-10' }, end)).toBe('Dec 10');
    // Complete: nothing to say.
    expect(fmtSpendDays({ since: null, through: null }, end)).toBeUndefined();
    expect(fmtSpendDays({}, end)).toBeUndefined();
    // A day in another year than the end of the period says which year.
    expect(fmtSpendDays({ through: '2025-12-30' }, '2026-01-05')).toBe('through Dec 30, 2025');
    expect(fmtSpendDays({ since: '2025-12-31' }, end)).toBe('from Dec 31, 2025');
    expect(fmtSpendDays({ since: '2025-12-31', through: '2026-12-20' }, end)).toBe('Dec 31, 2025 to Dec 20');
    expect(fmtSpendDays({ since: '2026-10-24', through: '2026-12-20' }, '2027-01-05')).toBe('Oct 24 to Dec 20, 2026');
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
    // Imports that go back to July, so the week before is known in full and the spend is compared with it. (Two days of it: one alone is a bill.)
    await addSpend(['google', 'meta'].flatMap((platform) => ['2026-07-01', '2026-07-02'].map((day) => spendLine(day, platform, 'summer', 'Summer', 100))));
    const read = async (from: string, to: string, paths: boolean): Promise<PeriodRows> => ({
      ...(await conversionRows(db.q, from, to, { paths })),
      spend: await spendRows(db.q, from, to),
    });
    const overview = buildOverview(
      await read(FROM, TO, true),
      await read(PREV_FROM, PREV_TO, false),
      { credit: 'last', by: 'channel', sort: 'bookings', dir: 'desc' },
      PERIODS,
      await spendCoverage(db.q)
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

  test('from imported files to both screens: the overview and the list of campaigns that brought nobody give the same answer', async () => {
    // A month of its own (June 2026), so nothing above is in the way. Spend goes
    // in the way it does on the Ad spend screen: read from a file, then saved.
    const june = { from: '2026-06-01', to: '2026-06-30' };
    const files = [
      // Google's export with the Campaign ID column.
      ['Day,Campaign,Campaign ID,Currency code,Cost,Clicks,Impr.', '2026-06-10,Winter Promo,222,USD,50.00,10,100', '2026-06-10,Dead Campaign,333,USD,70.00,9,90'],
      // Meta's export.
      ['Day,Campaign name,Campaign ID,Amount spent (USD),Link clicks,Impressions', '2026-06-10,Spring Sale,120216000000000001,80.00,8,800'],
      // A list typed by hand: more Meta, TikTok and Pinterest with the same campaign name on the same day, and a mailer.
      [
        'date,platform,campaign,cost',
        '2026-06-10,facebook,Retarget,40.00',
        '2026-06-10,TikTok,tt-winter,60.00',
        '2026-06-10,Pinterest,tt-winter,30.00',
        '2026-06-09,Mailer,summer-mailer,500.00',
      ],
    ];
    for (const lines of files) {
      const parsed = parseSpendCsv(lines.join('\n'));
      expect(parsed.skipped).toEqual([]);
      expect((await upsertSpend(db.q, parsed.rows)).written).toBe(parsed.rows.length);
    }
    const spend = await spendRows(db.q, june.from, june.to);
    // TikTok and Pinterest each keep their own name and their own row. Both used to be saved as "other", one over the other.
    expect(spend.map((x) => [x.platform, x.campaign_key, x.cost_cents])).toEqual([
      ['google', '222', 5_000],
      ['google', '333', 7_000],
      ['meta', '120216000000000001', 8_000],
      ['meta', 'retarget', 4_000],
      ['pinterest', 'tt-winter', 3_000],
      ['tiktok', 'tt-winter', 6_000],
      ['other:mailer', 'summer-mailer', 50_000],
    ]);

    const saved = (touch: Touch, path: Touch[] = [touch]) => record(touch, channelGroup(touch), channelLabel(touch), { touches: path, page: '/appointment' });
    const booking = (origin: OriginColumns, at: string): BookingReportRow => ({ ...origin, id: 0, day: '', at, ...NO_OUTCOME });
    // A Google ad whose link names the campaign and carries no id. The file lists that campaign by its id.
    const promoAd: Touch = { gclid: 'g-june', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'winter promo', landing: '/sale-booking' };
    await addBooking(booking(saved(promoAd), '2026-06-10T18:00:00Z'));
    // An email that carries the same campaign name as Meta's "Spring Sale". It is not that ad.
    const email: Touch = { utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'Spring Sale', landing: '/' };
    await addBooking(booking(saved(email), '2026-06-10T19:00:00Z'));
    // A checkout that was opened from the "Retarget" ad and never paid: its record is saved, no order is.
    const retargetAd: Touch = { fbclid: 'f-june', utm_source: 'facebook', utm_medium: 'paid_social', utm_campaign: 'retarget', landing: '/cart' };
    expect(await insertContext(db.q, contextOf('checkout', 'BB-260610-UNPAID', saved(retargetAd)))).toBe(true);
    // A TikTok ad brought a signup.
    const tiktokAd: Touch = { ttclid: 't-june', utm_source: 'tiktok', utm_medium: 'paid_social', utm_campaign: 'tt-winter', landing: '/quiz' };
    await addSignup({ ...saved(tiktokAd), id: 0, day: '', at: '2026-06-11T15:00:00Z' }, 'june-signup@example.com');
    // The mailer's QR code brought a paid order.
    const mailer: Touch = { utm_source: 'busby', utm_medium: 'direct_mail', utm_campaign: 'summer-mailer', landing: '/sale-booking', owned: true };
    await addOrder(
      { ...ORDERS[1], ...saved(mailer), order_number: 'BB-260611-MAILER', at: '2026-06-11T16:00:00Z', refunded_cents: 0 },
      { channel: null, utm_source: null }
    );
    // A Pinterest ad was the first visit of a booking that a Google search got in the end.
    const pinterestAd: Touch = { epik: 'p-june', utm_source: 'pinterest', utm_medium: 'paid_social', utm_campaign: 'tt-winter', landing: '/', at: '2026-06-09T15:00:00.000Z' };
    const search: Touch = { referrer: 'https://www.google.com/', landing: '/', at: '2026-06-11T15:00:00.000Z' };
    await addBooking(booking(saved(search, [pinterestAd, search]), '2026-06-11T17:00:00Z'));
    // A staff test booking through the dead campaign's ad is nobody the campaign brought.
    const deadAd: Touch = { gclid: 'g-staff', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'dead campaign', utm_id: '333', landing: '/' };
    await addBooking(booking({ ...saved(deadAd), internal: true }, '2026-06-11T18:00:00Z'));

    const convs = toConversions(await conversionRows(db.q, june.from, june.to));
    expect(convs.map((c) => c.kind).sort()).toEqual(['booking', 'booking', 'booking', 'booking', 'order', 'signup']);

    // The list on the Ad spend screen: Meta's two campaigns and the dead Google one.
    const dead = unmatchedSpend(convs, spend);
    expect(dead).toEqual([
      { platform: 'meta', campaign_key: '120216000000000001', campaign: 'Spring Sale', cost_cents: 8_000, first_day: '2026-06-10', last_day: '2026-06-10' },
      { platform: 'google', campaign_key: '333', campaign: 'Dead Campaign', cost_cents: 7_000, first_day: '2026-06-10', last_day: '2026-06-10' },
      { platform: 'meta', campaign_key: 'retarget', campaign: 'Retarget', cost_cents: 4_000, first_day: '2026-06-10', last_day: '2026-06-10' },
    ]);

    // The overview by campaign says the same of every campaign, under every credit rule that can.
    const byCampaign = (credit: ReportParams['credit']) => groupRows(convs, spend, { credit, by: 'campaign' });
    const line = (rows: ReportRow[], key: string) => {
      const r = rows.find((x) => x.key === key);
      return r && [r.label, r.bookings, r.orders, r.signups, r.spend];
    };
    const last = byCampaign('last');
    // "Winter Promo" has its booking and its $50. The spend screen used to list it as having nobody.
    expect(line(last, 'c:google|222')).toEqual(['Winter Promo', 1, 0, 0, 5_000]);
    expect(line(last, 'c:tiktok|tt-winter')).toEqual(['tt-winter', 0, 0, 1, 6_000]);
    expect(line(last, 'c:other:mailer|summer-mailer')).toEqual(['summer-mailer', 0, 1, 0, 50_000]);
    // The two the spend screen used to pass as matched, by an email and by a checkout that was never paid.
    expect(line(last, 'c:meta|120216000000000001')).toEqual(['Spring Sale', 0, 0, 0, 8_000]);
    expect(line(last, 'c:meta|retarget')).toEqual(['Retarget', 0, 0, 0, 4_000]);
    expect(line(last, 'c:google|333')).toEqual(['Dead Campaign', 0, 0, 0, 7_000]);
    // The Pinterest ad found a customer: nothing under "Last ad or link", half a booking under "Shared", so it is not listed.
    expect(line(last, 'c:pinterest|tt-winter')).toEqual(['tt-winter', 0, 0, 0, 3_000]);
    expect(line(byCampaign('linear'), 'c:pinterest|tt-winter')).toEqual(['tt-winter', 0.5, 0, 0, 3_000]);
    const deadInTheTable = byCampaign('linear')
      .filter((r) => (r.spend ?? 0) > 0 && r.bookings === 0 && r.orders === 0 && r.signups === 0)
      .map((r) => r.key)
      .sort();
    expect(dead.map((c) => `c:${c.platform}|${c.campaign_key}`).sort()).toEqual(deadInTheTable);

    // By channel the mailer's cost sits with the order its QR code brought, and TikTok's with its signup.
    const channels = groupRows(convs, spend, { credit: 'last', by: 'channel' });
    expect(row(channels, 'Our own emails and print')).toMatchObject({ orders: 1, spend: 50_000 });
    expect(row(channels, 'Paid Social')).toMatchObject({ signups: 1, spend: 6_000 + 3_000 + 8_000 + 4_000 });
    expect(row(channels, 'Other ads')).toBeUndefined();

    // How far the spend reaches is read from the same table, and the overview says so.
    const inTheTable = await spendCoverage(db.q);
    expect(inTheTable.filter((r) => ['pinterest', 'tiktok', 'other:mailer'].includes(r.platform))).toEqual([
      { platform: 'other:mailer', first_day: '2026-06-09', last_day: '2026-06-09', before_last_day: null, file_from: null },
      { platform: 'pinterest', first_day: '2026-06-10', last_day: '2026-06-10', before_last_day: null, file_from: null },
      { platform: 'tiktok', first_day: '2026-06-10', last_day: '2026-06-10', before_last_day: null, file_from: null },
    ]);
    const periods = { from: '2026-06-06', to: '2026-06-12', prevFrom: '2026-05-30', prevTo: '2026-06-05', days: 7 };
    const overview = buildOverview(
      { ...(await conversionRows(db.q, periods.from, periods.to)), spend: await spendRows(db.q, periods.from, periods.to) },
      { ...(await conversionRows(db.q, periods.prevFrom, periods.prevTo, { paths: false })), spend: await spendRows(db.q, periods.prevFrom, periods.prevTo) },
      SETTINGS,
      periods,
      inTheTable
    );
    // TikTok's and Pinterest's spend stop on Jun 10, two days before the week ends. (The mailer's single line on
    // Jun 9 is no platform's file and does not move that day.) No platform has more than that one day, so nothing
    // says that ad spend began there, and the mailer's $500 of the day before is in the amount.
    expect(overview).toMatchObject({ spendSince: null, spendThrough: '2026-06-10' });
    expect(overview.tiles.find((t) => t.key === 'spend')).toMatchObject({ value: 83_000, since: null, through: '2026-06-10', change: null });
    // Four bookings in the week, two of them made up to Jun 10: $830 over two.
    expect(overview.tiles.find((t) => t.key === 'cost')).toMatchObject({ value: 41_500, since: null, through: '2026-06-10', change: null });
    expect(overview.tiles.find((t) => t.key === 'bookings')).toMatchObject({ value: 4 });
  });

  test('a mailer billed by hand beside a first import: from the table to the page, neither hides what the other cost', async () => {
    const own = await makeTestDb();
    const mailer: Touch = { utm_source: 'print_ad', utm_medium: 'direct_mail', utm_campaign: 'Winter' };
    const google: Touch = { gclid: 'g', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'search' };
    const booked = (day: string, touch: Touch): BookingReportRow => ({
      ...record(touch, channelGroup(touch), channelLabel(touch), { touches: [touch] }),
      id: 0,
      day,
      at: `${day}T18:00:00Z`,
      ...NO_OUTCOME,
    });
    // Six bookings by the mailer, and one a day by a Google ad that costs $20 a day.
    const bookings = [
      ...['2026-11-29', '2026-11-30', '2026-12-03', '2026-12-05', '2026-12-08', '2026-12-15'].map((day) => booked(day, mailer)),
      ...daysIn('2025-12-23', '2026-12-22').map((day) => booked(day, google)),
    ];
    const valpak = '2026-11-28,Valpak,Winter,900';
    const search = (from: string, to: string) => daysIn(from, to).map((day) => `${day},Google Ads,Search,20`);
    const nextdoor = (day: string) => `${day},Nextdoor,Local,300`;
    const open = async (spend: string[], range: ReportParams['range'], by: ReportParams['by'] = 'campaign') => {
      await own.q`delete from ad_spend`;
      await upsertSpend(own.q, parseSpendCsv(['date,platform,campaign,cost', ...spend].join('\n')).rows);
      const periods = reportPeriods(range, new Date('2026-12-23T18:00:00Z'));
      const current = { bookings: bookings.filter((b) => b.day >= periods.from), orders: [], signups: [], spend: await spendRows(own.q, periods.from, periods.to) };
      const previous = { bookings: [], orders: [], signups: [], spend: await spendRows(own.q, periods.prevFrom, periods.prevTo) };
      const overview = buildOverview(current, previous, { ...SETTINGS, by }, periods, await spendCoverage(own.q));
      const line = (label: string) => {
        const r = row(overview.table!.rows, label);
        return r && [r.detail, r.bookings, r.spend, r.cost];
      };
      const [spent, cost] = ['spend', 'cost'].map((key) => overview.tiles.find((t) => t.key === key)?.value);
      return { days: [overview.spendSince, overview.spendThrough], spent, cost, line };
    };

    for (const range of ['30', '90', '365'] as const) {
      // One bill from Nextdoor beside it. It was both the first and the last day: the page counted $300 of the $1,200, and the mailer's row was empty.
      const billed = await open([valpak, nextdoor('2026-12-01')], range);
      expect(billed.days, range).toEqual([null, '2026-12-01']);
      expect(billed.spent, range).toBe(120_000);
      expect(billed.line('Winter'), range).toEqual(['Valpak', 6, 90_000, 45_000]);
      // The first line of Google's is today's, a day after the period. All of the mailer's cost read "$0".
      const today = await open([valpak, ...search('2026-12-23', '2026-12-23')], range);
      expect(today.days, range).toEqual([null, null]);
      expect(today.spent, range).toBe(90_000);
      expect(today.line('Winter'), range).toEqual(['Valpak', 6, 90_000, 15_000]);
      // Google's file begins on Dec 13. The page's amount is from that day on. The mailer's row lost its $150 per
      // booking, for as long as the range began before that day. Its bill is known in full, so the row keeps it and says when it was.
      const later = await open([valpak, ...search('2026-12-13', '2026-12-22')], range);
      expect(later.days, range).toEqual(['2026-12-13', null]);
      expect([later.spent, later.cost], range).toEqual([20_000, Math.round(20_000 / 11)]);
      expect(later.line('Winter'), range).toEqual(['Valpak · Nov 28', 6, 90_000, 15_000]);
      expect(later.line('Search'), range).toEqual(['Google Ads', Math.min(Number(range), 365), 20_000, 2_000]);
    }
    // By channel the one bill has no row to say its day on. The mailers' row is for the days in the heading, like all others.
    const channels = await open([valpak, ...search('2026-12-13', '2026-12-22')], '30', 'channel');
    expect(channels.line('QR codes, mailers, TV')).toEqual([undefined, 6, null, null]);
    expect(channels.line('Paid Search')).toEqual([undefined, 30, 20_000, 2_000]);
    expect(channels.line('Winter')).toBeUndefined();
    // An old bill from Nextdoor does not hide that Google's file begins on Oct 24. Google's cost read $6 per booking over the year.
    const year = await open([nextdoor('2026-06-06'), ...search('2026-10-24', '2026-12-22')], '365');
    expect(year.days).toEqual(['2026-10-24', null]);
    expect(year.line('Search')).toEqual(['Google Ads', 365, 120_000, 2_000]);
    expect(year.line('Local')).toEqual(['Nextdoor · Jun 6', 0, 30_000, null]);
    await own.close();
  });
});

// ── 3. The screen ───────────────────────────────────────────────────────────

// Every scan goes through tests/helpers.ts `expectNoSevereViolations`, which says why.
const OVERVIEW_TITLE = 'Marketing overview · Admin · Busby';

/** The table's column headings, and the tiles' names: the same but for the last, which is all ad spend over every booking. */
const COLUMN_NAMES = COLUMNS.map((c) => c.label);
const TILE_NAMES = [...COLUMN_NAMES.slice(0, 8), 'Ad spend per booking'];
/** How far the ad spend reaches, as the page writes it beside a name: "through Dec 20". */
const THROUGH = 'through [A-Z][a-z]{2} \\d{1,2}(, \\d{4})?';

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

    // Nine tiles, each with a number. Four show their change against the 30 days
    // before. The three that staff fill in after the visit are never compared.
    // Nor are the two built on ad spend here: the sample's spend, like most real
    // imports, stops a few days short, and both tiles say through which day.
    const tiles = page.locator('dl > div');
    await expect(tiles.locator('dt')).toHaveText([
      ...TILE_NAMES.slice(0, 7),
      new RegExp(`^Ad spend ${THROUGH}$`),
      new RegExp(`^Ad spend per booking ${THROUGH}$`),
    ]);
    for (const [i, name] of TILE_NAMES.entries()) {
      const tile = tiles.nth(i);
      await expect(tile.locator('dd > span').first(), name).toHaveText(/^\$?[\d,]+$/);
      if (['Bookings', 'Online orders', 'Online sales', 'Signups'].includes(name)) {
        await expect(tile.locator('dd p'), name).toContainText(/(Up|Down) (under |over )?\d+% vs the 30 days before|No change vs the 30 days before/);
      } else {
        await expect(tile.locator('dd p'), name).toHaveCount(0);
      }
    }
    // The day is the same wherever it is written: on both tiles and over both spend columns.
    const spendThroughDay = (await tiles.nth(7).locator('dt span').innerText()).trim();
    expect(spendThroughDay).toMatch(new RegExp(`^${THROUGH}$`));
    await expect(tiles.nth(8).locator('dt span')).toHaveText(spendThroughDay);
    // The period in the heading ends yesterday: today is still filling up and is not on the page.
    const yesterday = lastWholeDays(1, new Date()).to;
    await expect(page.getByText(new RegExp(`^[A-Z][a-z]{2} \\d+(, \\d{4})? to ${fmtDay(yesterday, { year: true })} · Chicago time$`))).toBeVisible();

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
    await expect(table.locator('thead th')).toHaveText([
      'Channel',
      ...COLUMN_NAMES.slice(0, 7),
      `Ad spend ${spendThroughDay}`,
      `Cost per booking ${spendThroughDay}`,
    ]);
    await expect(table.locator('thead th').nth(1)).toHaveAttribute('aria-sort', 'descending');
    expect(await table.locator('tbody tr').count()).toBeGreaterThan(5);
    await expect(table.locator('tbody th', { hasText: 'Paid Search' })).toBeVisible();
    await expect(table.locator('tbody th', { hasText: 'Entered by staff' })).toBeVisible();
    // A channel is named for what is in it, not by the bucket's short name.
    await expect(table.locator('tbody th', { hasText: 'Typed the address or a bookmark' })).toBeVisible();
    await expect(table.locator('tbody th').filter({ hasText: /^(Direct|Own|Offline|Referral|Display|Paid Other)$/ })).toHaveCount(0);
    await expect(table.locator('tfoot th')).toHaveText('All');
    // The tile and the foot of the table are the same number.
    const bookingsTile = await tiles.first().locator('dd > span').first().innerText();
    await expect(table.locator('tfoot td').first()).toHaveText(bookingsTile);
    // So are the last tile and the last cell of the foot: all ad spend over every booking. The cell says so in its title,
    // because the column it stands under is each row's own cost per booking.
    const perBookingTile = await tiles.nth(8).locator('dd > span').first().innerText();
    await expect(table.locator('tfoot td').last()).toHaveText(perBookingTile);
    await expect(table.locator('tfoot td').last()).toHaveAttribute('title', ALL_ROW_COST);
    await expect(table.locator('[title]')).toHaveCount(1);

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

    // A breakdown the platforms give no spend for has no spend columns at all. They used to be
    // two columns of dashes, each read aloud as "None", over a total that did show money.
    await head('Ad spend').getByRole('link').click();
    await expect(page).toHaveURL(/sort=spend&demo=1$/);
    await page.getByRole('group', { name: 'Show by' }).getByRole('link', { name: 'Device' }).click();
    const devices = page.getByRole('region', { name: 'By device table' }).locator('table');
    await expect(devices.locator('tbody th', { hasText: 'Phone' })).toBeVisible();
    await expect(devices.locator('thead th')).toHaveText(['Device', ...COLUMN_NAMES.slice(0, 7)]);
    await expect(devices.locator('tbody tr').first().locator('td')).toHaveCount(7);
    await expect(devices.locator('tfoot td')).toHaveCount(7);
    await expect(devices.getByText('None', { exact: true })).toHaveCount(0);
    await expect(devices.getByText(/^through/)).toHaveCount(0);
    // The table was sorted by spend, which this breakdown lacks: it is back in its usual order.
    await expect(page).toHaveURL(/range=7&credit=linear&by=device&demo=1$/);
    await expect(devices.locator('thead th', { hasText: 'Bookings' })).toHaveAttribute('aria-sort', 'descending');
    // The tiles above still say what the ads cost.
    await expect(page.locator('dl > div').nth(7).locator('dd > span').first()).toHaveText(/^\$[\d,]+$/);
    // Asked for by hand in the address, the missing column is not sorted by either.
    await page.goto('/admin/marketing?demo=1&by=state&sort=cost');
    const states = page.getByRole('region', { name: 'By state table' }).locator('table');
    await expect(states.locator('thead th')).toHaveCount(8);
    await expect(states.locator('thead th', { hasText: 'Bookings' })).toHaveAttribute('aria-sort', 'descending');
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

  test('ad spend known for a part of the range: both tiles and both columns name its first and its last day', async ({ page }) => {
    const yesterday = lastWholeDays(1, new Date()).to;
    const through = addDays(yesterday, -SPEND_DAYS_BEHIND);
    const since = addDays(yesterday, 1 - SPEND_DAYS_IMPORTED);
    for (const [range, days] of [
      ['90', fmtSpendDays({ through }, yesterday)],
      ['365', fmtSpendDays({ since, through }, yesterday)],
    ] as const) {
      await page.goto(`/admin/marketing?demo=1&range=${range}&by=campaign`);
      const tiles = page.locator('dl > div');
      await expect(tiles.nth(7).locator('dt')).toHaveText(`Ad spend ${days}`);
      await expect(tiles.nth(8).locator('dt')).toHaveText(`Ad spend per booking ${days}`);
      // Part of a range is not compared with the one before it.
      await expect(tiles.nth(7).locator('dd p')).toHaveCount(0);
      await expect(tiles.nth(8).locator('dd p')).toHaveCount(0);
      const heads = page.getByRole('region', { name: 'By campaign table' }).locator('thead th');
      await expect(heads.nth(8)).toHaveText(`Ad spend ${days}`);
      await expect(heads.nth(9)).toHaveText(`Cost per booking ${days}`);
      // No other tile and no other column names a day.
      await expect(tiles.locator('dt span')).toHaveCount(2);
    }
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
