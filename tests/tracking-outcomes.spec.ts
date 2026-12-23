import type { APIRequestContext, Page } from '@playwright/test';
import type { Touch } from '../lib/attribution';
import { CHANNEL_GROUPS, channelGroup, channelLabel } from '../lib/channels';
import { eraseOrigins, eraseTracking, findPerson } from '../lib/erase-person-queries.mjs';
import type { TrackingContextInput } from '../lib/marketing-db';
import { sendStats } from '../lib/health-queries';
import { JOB_TIMING, dailyJobSteps, type JobTools } from '../lib/marketing-job-steps';
import { insertContext, selectContext } from '../lib/marketing-queries';
import { groupLabel, onlineSaleCents } from '../lib/marketing-report-math';
import {
  DATA_MANAGER_HEADERS,
  DEFAULT_CONVERSION_NAME,
  GOOGLE_ADS_HEADERS,
  conversionName,
  dataManagerFile,
  exportable,
  googleAdsFile,
  leftOutCount,
  leftOutReasons,
} from '../lib/offline-conversions';
import {
  countBookings,
  failedReports,
  getBooking,
  linkedOrders,
  listBookings,
  markReported,
  markReportedFromLog,
  saleAcceptedAt,
  setOutcome,
  soldForExport,
  type SoldRow,
} from '../lib/outcome-queries';
import { sampleBookings, sampleSold } from '../lib/outcome-sample';
import {
  REPORTING_LABELS,
  REPORT_WINDOW_DAYS,
  RETRY_UNLOGGED_DAYS,
  SWEEP_MAX_BOOKINGS,
  cameFrom,
  chicagoDay,
  chicagoOffsetStamp,
  chicagoStamp,
  chicagoTime,
  isEraseMarker,
  isRealDate,
  parseAmount,
  parseOutcomeForm,
  planReport,
  reportingState,
  saleTime,
  soldOnAllowed,
  storedPath,
  sweepList,
  sweepTurn,
  type FailedReport,
  type ReportBooking,
  type ReportContext,
  type ReportFacts,
  type ReportOutcome,
} from '../lib/outcome-shapes';
import { SWEEP_READ_LIMIT, reportSteps, saveSteps, sweepSteps, type ReportResult, type ReportTools, type SweepTools } from '../lib/outcome-steps';
import type { SendResult } from '../lib/send-once';
import { recordSkipWith, sendOnceWith } from '../lib/send-steps';
import { gaEventBody, metaEventBody } from '../lib/server-event-shapes';
import { addDays } from '../lib/slots';
import type { Q } from '../lib/sql-types';
import { RETENTION } from '../lib/tracking-config';
import { ADMIN, LOCAL, expect, expectNoSevereViolations, hydrated, pressAndWait, test } from './helpers';
import { makeTestDb, type TestDb } from './pg';

/**
 * What happens after a booking: the outcome staff record, the report of a
 * showroom sale to Google and Meta, and the two upload files for Google Ads.
 *
 * Four kinds of test:
 * - the rules, with plain values (what staff may type, when a sale happened,
 *   which reports go out, every character of the files);
 * - the SQL, run against a real Postgres inside the test;
 * - one report from start to finish, against that Postgres and made-up
 *   platforms that accept, refuse or time out;
 * - the screen itself, opened in a browser with its sample bookings.
 *
 * Run with: npm run build && npm run test:tracking
 */

const SHA = {
  // SHA-256 of the tidied values, worked out once by hand, so a change to the
  // tidying or the hashing shows up here.
  googleEmail: 'aebec66a2ecff1c5e272695bf28d1cbeac23a67e5c3989dba28e0c4c40942c1d', // danasmith@gmail.com
  googlePhone: '92807f2989049bead00aa431c665188c60c940d8dfbb31b628e7118c0f18fa50', // +16305550142
  plainEmail: 'fe9733fcc96501276776fc927df08a395835461a2c5b12c65ebab3454877e227', // pat@example.com
  metaEmail: 'e4a1b8efe85d61e41b6e903f00f6a587969bac9aeb0e8c57e30b246ee72ee2ae', // dana.smith@example.com
  metaPhone: '31b9d39f28270f7ded58ceeb86dc7c1879d024ef1b70389713dd935ffa017686', // 16305550142
  dana: '2c9e0a2585dc7406589a3724f0027811506e0f133726303a15d6779d532a2573',
  smith: '6627835f988e2c5e50533d491163072d3f4f41f5c8b04630150debb3722ca2dd',
};

/**
 * The rest of what is saved with a booking: where the visitor came from, and
 * on what. No report is made from these. They are what tells a visitor's own
 * record from the empty marker left for a person who was erased on request.
 */
const WHERE_FROM: Omit<ReportContext, 'opted_out' | 'internal' | 'ga_client_id' | 'fbp' | 'fbc' | 'event_id'> = {
  ga_session_id: null,
  click_ids: {},
  touches: [],
  channel: 'Google ad',
  channel_group: 'Paid Search',
  utm_source: 'google',
  referrer: null,
  landing: '/sale-booking',
  page: '/appointment',
  device: 'phone',
  region: 'US-IL',
};

/** The row scripts/erase-person.mjs leaves on an erased person's booking: "opted out", and nothing else. */
const ERASE_MARKER: ReportContext = {
  opted_out: true,
  internal: false,
  event_id: null,
  ga_client_id: null,
  ga_session_id: null,
  fbp: null,
  fbc: null,
  click_ids: {},
  touches: [],
  channel: null,
  channel_group: null,
  utm_source: null,
  referrer: null,
  landing: null,
  page: null,
  device: null,
  region: null,
};

/** Rows that differ from that marker in one place each. Every one still holds something, so none is a marker. */
const NOT_ERASE_MARKERS: Array<Partial<TrackingContextInput>> = [
  { opted_out: false },
  { event_id: 'booking-0b0c7d0e-1111-4222-8333-000000000009' },
  { ga_client_id: '1.2' },
  { ga_session_id: '1798048000' },
  { fbp: 'fb.1.1.1' },
  { fbc: 'fb.1.1.click' },
  { click_ids: { gclid: 'Cj0' } },
  { touches: [{ utm_source: 'google', at: '2026-12-01T00:00:00.000Z' }] },
  { channel: 'Direct visit' },
  { channel_group: 'Direct' },
  { utm_source: 'google' },
  { referrer: 'https://www.google.com/' },
  { landing: '/dream' },
  { page: '/appointment' },
  { device: 'phone' },
  { region: 'US-IL' },
];

// ── What staff may type ─────────────────────────────────────────────────────

test.describe('the amount of a sale', () => {
  test('a plain amount from $1 to $25,000 becomes cents, exactly', () => {
    expect(parseAmount('1')).toBe(100);
    expect(parseAmount('1.00')).toBe(100);
    expect(parseAmount('450.5')).toBe(45050);
    // The classic rounding trap: 1299.99 * 100 is 129998.99999999999 in a computer.
    expect(parseAmount('1299.99')).toBe(129999);
    expect(parseAmount('19.99')).toBe(1999);
    expect(parseAmount('25000')).toBe(2_500_000);
    expect(parseAmount('25000.00')).toBe(2_500_000);
    expect(parseAmount('  2149.00 ')).toBe(214900);
    expect(parseAmount('0001')).toBe(100);
  });

  test('anything else is refused, never guessed at', () => {
    const refused = [
      '', ' ', '0', '0.99', '25000.01', '99999', '999999', '1234567', '1,299', '$50', '50$', '12.345', '-5', '+5',
      '1e3', '.50', '5.', '5..0', '1 000', 'abc', '12abc', '0x10', '１２', 'NaN', 'Infinity',
    ];
    for (const text of refused) expect(parseAmount(text), JSON.stringify(text)).toBeNull();
    expect(parseAmount(null)).toBeNull();
    expect(parseAmount(undefined)).toBeNull();
  });
});

test.describe('the outcome form, read as if a stranger had sent it', () => {
  const today = '2026-12-23';
  const sold = { booking: '812', outcome: 'sold', amount: '2149.00', sold_on: '2026-12-19', paid_via: 'showroom' };

  test('a real day is a real day', () => {
    for (const day of ['2026-02-28', '2024-02-29', '2026-12-31']) expect(isRealDate(day), day).toBe(true);
    for (const day of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-04-31', '26-01-01', '2026-1-1', '2026-12-19T00:00', '', null, undefined]) {
      expect(isRealDate(day), String(day)).toBe(false);
    }
  });

  test('the three plain outcomes need a booking and nothing else', () => {
    for (const outcome of ['showed', 'no_show', 'cancelled'] as const) {
      expect(parseOutcomeForm({ booking: '812', outcome }, today)).toEqual({
        ok: true,
        value: { reservationId: 812, outcome, saleCents: null, soldOn: null, paidVia: null },
      });
    }
    // A date or a "paid" left over from the sale form means nothing here and is dropped.
    expect(parseOutcomeForm({ booking: '812', outcome: 'showed', sold_on: '2026-12-19', paid_via: 'showroom' }, today)).toEqual({
      ok: true,
      value: { reservationId: 812, outcome: 'showed', saleCents: null, soldOn: null, paidVia: null },
    });
  });

  test('a sale needs an amount, a date and where it was paid', () => {
    expect(parseOutcomeForm(sold, today)).toEqual({
      ok: true,
      value: { reservationId: 812, outcome: 'sold', saleCents: 214900, soldOn: '2026-12-19', paidVia: 'showroom' },
    });
    expect(parseOutcomeForm({ ...sold, paid_via: 'website', sold_on: today }, today)).toEqual({
      ok: true,
      value: { reservationId: 812, outcome: 'sold', saleCents: 214900, soldOn: today, paidVia: 'website' },
    });
  });

  test('the booking id must be a plain positive number', () => {
    for (const booking of ['', '0', '-1', '1.5', '01', '1e3', 'abc', '12 or 1=1', '9999999999999999', null, undefined]) {
      expect(parseOutcomeForm({ ...sold, booking }, today), String(booking)).toEqual({ ok: false, error: 'booking' });
    }
  });

  test('the outcome must be one of the four', () => {
    for (const outcome of ['', 'Sold', 'bought', 'showed ', 'refunded', null, undefined]) {
      expect(parseOutcomeForm({ ...sold, outcome }, today), String(outcome)).toEqual({ ok: false, error: 'outcome' });
    }
  });

  test('an amount is required for a sale and refused for anything else', () => {
    for (const amount of ['', '0.50', '25000.01', '1,000', null, undefined]) {
      expect(parseOutcomeForm({ ...sold, amount }, today), String(amount)).toEqual({ ok: false, error: 'amount' });
    }
    for (const outcome of ['showed', 'no_show', 'cancelled']) {
      expect(parseOutcomeForm({ booking: '812', outcome, amount: '2149.00' }, today), outcome).toEqual({ ok: false, error: 'amount' });
    }
  });

  test('the sale date must be a real day, today at the latest', () => {
    for (const sold_on of ['', '2026-12-24', '2027-01-01', '2026-02-30', '12/19/2026', 'yesterday', null, undefined]) {
      expect(parseOutcomeForm({ ...sold, sold_on }, today), String(sold_on)).toEqual({ ok: false, error: 'date' });
    }
  });

  test('where it was paid must be the showroom or the website', () => {
    for (const paid_via of ['', 'cash', 'Showroom', 'online', null, undefined]) {
      expect(parseOutcomeForm({ ...sold, paid_via }, today), String(paid_via)).toEqual({ ok: false, error: 'paid' });
    }
  });

  test('a sale cannot be dated before its booking was made, on the showroom calendar', () => {
    // Booked at 11 PM Chicago on the 15th, which is already the 16th in UTC.
    const bookedAt = new Date('2026-12-16T05:00:00Z');
    expect(soldOnAllowed('2026-12-15', bookedAt, today)).toBe(true);
    expect(soldOnAllowed('2026-12-14', bookedAt, today)).toBe(false);
    expect(soldOnAllowed(today, bookedAt, today)).toBe(true);
    expect(soldOnAllowed('2026-12-24', bookedAt, today)).toBe(false);
    expect(soldOnAllowed('2026-02-30', bookedAt, today)).toBe(false);
    expect(soldOnAllowed(null, bookedAt, today)).toBe(false);
  });
});

// ── Showroom clocks ─────────────────────────────────────────────────────────

test.describe('when a sale happened, on the showroom clock', () => {
  test('a slot is a different moment in winter than in summer', () => {
    // Winter: Chicago is 6 hours behind UTC. Summer: 5.
    expect(chicagoTime('2026-12-19', '14:30').toISOString()).toBe('2026-12-19T20:30:00.000Z');
    expect(chicagoTime('2026-07-04', '14:30').toISOString()).toBe('2026-07-04T19:30:00.000Z');
  });

  test('the days the clocks change are right on both sides', () => {
    // Clocks go forward on 8 March 2026, at 2 AM.
    expect(chicagoTime('2026-03-07', '09:00').toISOString()).toBe('2026-03-07T15:00:00.000Z');
    expect(chicagoTime('2026-03-07', '18:30').toISOString()).toBe('2026-03-08T00:30:00.000Z');
    expect(chicagoTime('2026-03-08', '01:30').toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(chicagoTime('2026-03-08', '03:00').toISOString()).toBe('2026-03-08T08:00:00.000Z');
    expect(chicagoTime('2026-03-08', '09:00').toISOString()).toBe('2026-03-08T14:00:00.000Z');
    expect(chicagoTime('2026-03-08', '18:30').toISOString()).toBe('2026-03-08T23:30:00.000Z');
    // And back on 1 November 2026, at 2 AM.
    expect(chicagoTime('2026-10-31', '18:30').toISOString()).toBe('2026-10-31T23:30:00.000Z');
    expect(chicagoTime('2026-11-01', '00:30').toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(chicagoTime('2026-11-01', '03:00').toISOString()).toBe('2026-11-01T09:00:00.000Z');
    expect(chicagoTime('2026-11-01', '09:00').toISOString()).toBe('2026-11-01T15:00:00.000Z');
    expect(chicagoTime('2026-11-02', '09:00').toISOString()).toBe('2026-11-02T15:00:00.000Z');
  });

  test('every showroom slot of every day of a year comes back as the same wall time', () => {
    // The files write the sale time back as showroom time. Whatever the date,
    // "2:30 PM" must come back as "14:30:00", never an hour off.
    for (let day = '2026-01-01'; day <= '2026-12-31'; day = addDays(day, 1)) {
      for (const slot of ['09:00', '12:00', '14:30', '18:30']) {
        expect(chicagoStamp(chicagoTime(day, slot)), `${day} ${slot}`).toBe(`${day} ${slot}:00`);
      }
    }
  });

  test('a booking with no slot, or a slot that is not a time, counts as midday', () => {
    for (const slot of [null, undefined, '', 'afternoon', '25:00', '9:00', '14:60']) {
      expect(chicagoTime('2026-07-04', slot).toISOString(), String(slot)).toBe('2026-07-04T17:00:00.000Z');
    }
  });

  test('a moment is written the way Google reads it, in showroom time', () => {
    expect(chicagoStamp(new Date('2026-12-19T20:30:00Z'))).toBe('2026-12-19 14:30:00');
    expect(chicagoStamp(new Date('2026-07-04T19:30:05Z'))).toBe('2026-07-04 14:30:05');
    // Midnight is 00, not 24.
    expect(chicagoStamp(new Date('2026-12-21T06:00:00Z'))).toBe('2026-12-21 00:00:00');
    // The hour that happens twice when the clocks go back.
    expect(chicagoStamp(new Date('2026-11-01T06:30:00Z'))).toBe('2026-11-01 01:30:00');
    expect(chicagoStamp(new Date('2026-11-01T07:30:00Z'))).toBe('2026-11-01 01:30:00');
    expect(chicagoDay(new Date('2026-12-21T05:59:59Z'))).toBe('2026-12-20');
    expect(chicagoDay(new Date('2026-12-21T06:00:00Z'))).toBe('2026-12-21');
    expect(chicagoDay(new Date('2026-07-04T04:59:59Z'))).toBe('2026-07-03');
  });

  test('with its distance from UTC written after it, a showroom time is one moment for any reader', () => {
    // Six hours behind in winter, five in summer.
    expect(chicagoOffsetStamp(new Date('2026-12-20T20:30:00Z'))).toBe('2026-12-20T14:30:00-06:00');
    expect(chicagoOffsetStamp(new Date('2026-07-04T19:30:05Z'))).toBe('2026-07-04T14:30:05-05:00');
    // Midnight is 00, not 24.
    expect(chicagoOffsetStamp(new Date('2026-12-21T06:00:00Z'))).toBe('2026-12-21T00:00:00-06:00');
    // The night the clocks go forward: the second before 2 AM, and the second after, which is 3 AM.
    expect(chicagoOffsetStamp(new Date('2026-03-08T07:59:59Z'))).toBe('2026-03-08T01:59:59-06:00');
    expect(chicagoOffsetStamp(new Date('2026-03-08T08:00:00Z'))).toBe('2026-03-08T03:00:00-05:00');
    // The night they go back, 1:30 AM happens twice. Without the offset the two read the same.
    expect(chicagoOffsetStamp(new Date('2026-11-01T06:30:00Z'))).toBe('2026-11-01T01:30:00-05:00');
    expect(chicagoOffsetStamp(new Date('2026-11-01T07:30:00Z'))).toBe('2026-11-01T01:30:00-06:00');

    // Every showroom slot of every day of a year: the wall time is the slot,
    // and read back by a machine that knows nothing of Chicago it is the very same moment.
    for (let day = '2026-01-01'; day <= '2026-12-31'; day = addDays(day, 1)) {
      for (const slot of ['09:00', '12:00', '14:30', '18:30']) {
        const moment = chicagoTime(day, slot);
        const stamp = chicagoOffsetStamp(moment);
        expect(stamp, `${day} ${slot}`).toMatch(new RegExp(`^${day}T${slot}:00-0[56]:00$`));
        expect(new Date(stamp).getTime(), stamp).toBe(moment.getTime());
      }
    }
    // Summer time runs from the second Sunday of March to the first of November.
    expect(chicagoOffsetStamp(chicagoTime('2026-03-07', '18:30'))).toBe('2026-03-07T18:30:00-06:00');
    expect(chicagoOffsetStamp(chicagoTime('2026-03-08', '09:00'))).toBe('2026-03-08T09:00:00-05:00');
    expect(chicagoOffsetStamp(chicagoTime('2026-10-31', '18:30'))).toBe('2026-10-31T18:30:00-05:00');
    expect(chicagoOffsetStamp(chicagoTime('2026-11-01', '09:00'))).toBe('2026-11-01T09:00:00-06:00');
  });

  test('a sale happened on its date at the time of the visit', () => {
    const bookedAt = new Date('2026-12-15T16:00:00Z');
    const now = new Date('2026-12-23T18:00:00Z');
    expect(saleTime({ soldOn: '2026-12-19', slot: '14:30', bookedAt, now }).toISOString()).toBe('2026-12-19T20:30:00.000Z');
    // Bought on a later day than the visit: that day, same time.
    expect(saleTime({ soldOn: '2026-12-22', slot: '14:30', bookedAt, now }).toISOString()).toBe('2026-12-22T20:30:00.000Z');
    expect(saleTime({ soldOn: '2026-12-19', slot: null, bookedAt, now }).toISOString()).toBe('2026-12-19T18:00:00.000Z');
  });

  test('never later than now, and never before the booking was made', () => {
    const bookedAt = new Date('2026-12-15T16:00:00Z');
    // Today, 6:30 PM slot, but it is only noon: a sale cannot be reported from the future.
    const noon = new Date('2026-12-23T18:00:00Z');
    expect(saleTime({ soldOn: '2026-12-23', slot: '18:30', bookedAt, now: noon })).toEqual(noon);
    // Dated the day of the booking, at a slot earlier than the booking itself.
    expect(saleTime({ soldOn: '2026-12-15', slot: '09:00', bookedAt, now: noon })).toEqual(bookedAt);
  });
});

// ── Which reports go out ────────────────────────────────────────────────────

test.describe('what is reported to Google and Meta for one booking', () => {
  const now = new Date('2026-12-20T18:00:00Z');
  const booking: ReportBooking = {
    id: 812,
    name: 'Dana Q. Smith',
    email: ' Dana.Smith@Example.com ',
    phone: '+16305550142',
    visit_date: '2026-12-19',
    time_slot: '14:30',
    created_at: new Date('2026-12-15T16:00:00Z'),
  };
  const context: ReportContext = {
    opted_out: false,
    internal: false,
    ga_client_id: '1234567890.1765000000',
    fbp: 'fb.1.1765000000000.123456789',
    fbc: 'fb.1.1765000000000.AbCdEf',
    event_id: 'booking-3f2a8c1e-5b7d-4e9a-8c1f-0a2b4c6d8e0f',
    ...WHERE_FROM,
  };
  const soldInShowroom: ReportOutcome = {
    outcome: 'sold',
    sale_cents: 214900,
    sold_on: '2026-12-19',
    paid_via: 'showroom',
    reported_cents: null,
    outcome_at: new Date('2026-12-19T22:00:00Z'),
  };
  const showed: ReportOutcome = { ...soldInShowroom, outcome: 'showed', sale_cents: null, sold_on: null, paid_via: null };
  const facts = (over: Partial<ReportFacts> = {}): ReportFacts => ({
    switchOn: true,
    production: true,
    gaReady: true,
    metaReady: true,
    booking,
    context,
    outcome: soldInShowroom,
    now,
    ...over,
  });
  const names = (plan: ReturnType<typeof planReport>) => plan.sends.map((s) => `${s.platform} ${s.event}`);
  const ALL = ['ga4 qualify_lead', 'ga4 close_convert_lead', 'meta store_purchase'];
  const soldAt = new Date('2026-12-19T20:30:00Z');

  test('a showroom sale goes to Google Analytics twice over and to Meta once', () => {
    const plan = planReport(facts());
    expect(plan.stopped).toBeUndefined();
    expect(plan.skips).toEqual([]);
    expect(plan.saleCents).toBe(214900);
    expect(names(plan)).toEqual(ALL);
    expect(plan.sends.map((s) => s.sale)).toEqual([false, true, true]);

    const [qualify, close, purchase] = plan.sends;
    expect(qualify).toEqual({
      platform: 'ga4',
      event: 'qualify_lead',
      sale: false,
      ga: { clientId: '1234567890.1765000000', at: soldAt, events: [{ name: 'qualify_lead', params: {} }] },
    });
    expect(close).toEqual({
      platform: 'ga4',
      event: 'close_convert_lead',
      sale: true,
      ga: {
        clientId: '1234567890.1765000000',
        at: soldAt,
        events: [{ name: 'close_convert_lead', params: { value: 2149, currency: 'USD' } }],
      },
    });
    expect(purchase).toEqual({
      platform: 'meta',
      event: 'store_purchase',
      sale: true,
      meta: {
        name: 'Purchase',
        eventId: 'sale-812',
        actionSource: 'physical_store',
        at: soldAt,
        contact: { em: [SHA.metaEmail], ph: [SHA.metaPhone], fn: [SHA.dana], ln: [SHA.smith] },
        visitor: { fbp: 'fb.1.1765000000000.123456789', fbc: 'fb.1.1765000000000.AbCdEf' },
        customData: { currency: 'USD', value: 2149, order_id: 'sale-812' },
        originalEvent: {
          event_name: 'Schedule',
          event_id: 'booking-3f2a8c1e-5b7d-4e9a-8c1f-0a2b4c6d8e0f',
          event_time: 1797350400,
        },
      },
    });
  });

  test('the messages that leave are a shop sale for Meta and a lead closing for Google, with no session and no browser details', () => {
    const [, close, purchase] = planReport(facts()).sends;
    if (close.platform !== 'ga4' || purchase.platform !== 'meta') throw new Error('unexpected plan');

    expect(gaEventBody(close.ga, now.getTime())).toEqual({
      client_id: '1234567890.1765000000',
      timestamp_micros: 1797712200000000,
      events: [
        { name: 'close_convert_lead', params: { value: 2149, currency: 'USD', sent_from: 'server', engagement_time_msec: 1 } },
      ],
    });
    expect(metaEventBody(purchase.meta, now.getTime())).toEqual({
      data: [
        {
          event_name: 'Purchase',
          event_time: 1797712200,
          event_id: 'sale-812',
          action_source: 'physical_store',
          user_data: {
            em: [SHA.metaEmail],
            ph: [SHA.metaPhone],
            fn: [SHA.dana],
            ln: [SHA.smith],
            fbp: 'fb.1.1765000000000.123456789',
            fbc: 'fb.1.1765000000000.AbCdEf',
          },
          custom_data: { currency: 'USD', value: 2149, order_id: 'sale-812' },
          original_event_data: {
            event_name: 'Schedule',
            event_id: 'booking-3f2a8c1e-5b7d-4e9a-8c1f-0a2b4c6d8e0f',
            event_time: 1797350400,
          },
        },
      ],
    });
  });

  test('"showed" is one line to Google Analytics and nothing to Meta', () => {
    const plan = planReport(facts({ outcome: showed }));
    expect(names(plan)).toEqual(['ga4 qualify_lead']);
    expect(plan.saleCents).toBeUndefined();
    expect(plan.skips).toEqual([]);
    // At the time of the visit.
    expect(plan.sends[0]).toMatchObject({ sale: false, ga: { at: soldAt } });
  });

  test('a visit marked before its time is reported as of now, not from the future', () => {
    const early = planReport(facts({ outcome: showed, booking: { ...booking, visit_date: '2026-12-28' } }));
    expect(early.sends[0]).toMatchObject({ ga: { at: now } });
    const undated = planReport(facts({ outcome: showed, booking: { ...booking, visit_date: null, time_slot: null } }));
    expect(undated.sends[0]).toMatchObject({ ga: { at: now } });
  });

  test('a sale paid on the website is not a showroom sale: only "showed" goes out, and nothing is written off', () => {
    const plan = planReport(facts({ outcome: { ...soldInShowroom, paid_via: 'website' } }));
    expect(names(plan)).toEqual(['ga4 qualify_lead']);
    expect(plan.saleCents).toBeUndefined();
    // No "skipped" line either: staff may yet correct it to a showroom sale.
    expect(plan.skips).toEqual([]);
  });

  test('a sale with no usable amount or date is treated as a visit only', () => {
    for (const broken of [{ sale_cents: null }, { sale_cents: 50 }, { sale_cents: 2_500_001 }, { sale_cents: 1299.5 }, { sold_on: null }, { sold_on: '2026-02-30' }, { paid_via: null }]) {
      const plan = planReport(facts({ outcome: { ...soldInShowroom, ...broken } }));
      expect(names(plan), JSON.stringify(broken)).toEqual(['ga4 qualify_lead']);
      expect(plan.saleCents).toBeUndefined();
    }
  });

  test('with the switch off, or off the live site, nothing goes out and nothing is written down', () => {
    expect(planReport(facts({ switchOn: false }))).toEqual({ stopped: 'switch_off', sends: [], skips: [] });
    expect(planReport(facts({ production: false }))).toEqual({ stopped: 'not_live', sends: [], skips: [] });
    // The switch is asked first: off means off everywhere.
    expect(planReport(facts({ switchOn: false, production: false })).stopped).toBe('switch_off');
  });

  test('no outcome, a no-show and a cancellation are not news', () => {
    expect(planReport(facts({ outcome: null }))).toEqual({ stopped: 'no_outcome', sends: [], skips: [] });
    for (const outcome of ['no_show', 'cancelled'] as const) {
      expect(planReport(facts({ outcome: { ...showed, outcome } }))).toEqual({ stopped: 'nothing_to_report', sends: [], skips: [] });
    }
  });

  test('a visitor who opted out is never reported, and the log says why', () => {
    const plan = planReport(facts({ context: { ...context, opted_out: true } }));
    expect(plan.stopped).toBe('opted_out');
    expect(plan.sends).toEqual([]);
    expect(plan.skips).toEqual([
      { platform: 'ga4', event: 'qualify_lead', reason: 'opted_out' },
      { platform: 'ga4', event: 'close_convert_lead', reason: 'opted_out' },
      { platform: 'meta', event: 'store_purchase', reason: 'opted_out' },
    ]);
    // Opted out wins over staff: it is the stronger promise.
    expect(planReport(facts({ context: { ...context, opted_out: true, internal: true } })).stopped).toBe('opted_out');
    expect(planReport(facts({ outcome: showed, context: { ...context, opted_out: true } })).skips).toEqual([
      { platform: 'ga4', event: 'qualify_lead', reason: 'opted_out' },
    ]);
  });

  test('a person who was erased on request is never reported, and not one line is written about them', () => {
    // The marker stops every report, like any "opted out". Unlike any other, it leaves nothing to write down.
    expect(planReport(facts({ context: ERASE_MARKER }))).toEqual({ stopped: 'opted_out', sends: [], skips: [] });
    expect(planReport(facts({ outcome: showed, context: ERASE_MARKER }))).toEqual({ stopped: 'opted_out', sends: [], skips: [] });
    // With one platform set up only, or after a sale of theirs was reported before the erase: the same.
    expect(planReport(facts({ gaReady: false, context: ERASE_MARKER }))).toEqual({ stopped: 'opted_out', sends: [], skips: [] });
    expect(planReport(facts({ outcome: { ...soldInShowroom, reported_cents: 214900 }, reportInLog: true, context: ERASE_MARKER }))).toEqual({
      stopped: 'opted_out',
      sends: [],
      skips: [],
    });

    // A visitor who opted out by themselves has ids taken away, but the page
    // and the channel are still on their record. Theirs is written down as skipped, as before.
    const optedOut: ReportContext = { ...context, opted_out: true, ga_client_id: null, fbp: null, fbc: null, click_ids: {}, touches: [] };
    expect(isEraseMarker(optedOut)).toBe(false);
    expect(planReport(facts({ context: optedOut })).skips.map((skip) => skip.reason)).toEqual(['opted_out', 'opted_out', 'opted_out']);

    // The marker is exactly this row. Change any one part of it, and it is a record again.
    expect(isEraseMarker(ERASE_MARKER)).toBe(true);
    for (const over of NOT_ERASE_MARKERS) {
      const row = { ...ERASE_MARKER, ...over } as ReportContext;
      expect(isEraseMarker(row), JSON.stringify(over)).toBe(false);
      // Whatever it is then, it is never sent on the strength of looking nearly empty.
      if (row.opted_out) expect(planReport(facts({ context: row })).skips, JSON.stringify(over)).toHaveLength(3);
    }
    // A part that is missing altogether is not "empty": such a row is no marker either.
    for (const key of Object.keys(ERASE_MARKER)) {
      const rest = Object.fromEntries(Object.entries(ERASE_MARKER).filter(([name]) => name !== key));
      expect(isEraseMarker(rest as unknown as ReportContext), key).toBe(key === 'internal');
    }
    // Staff or not is no part of the test, here as in the other places that read the marker.
    expect(isEraseMarker({ ...ERASE_MARKER, internal: true })).toBe(true);
  });

  test('a staff booking is never reported', () => {
    const plan = planReport(facts({ context: { ...context, internal: true } }));
    expect(plan.stopped).toBe('internal');
    expect(plan.sends).toEqual([]);
    expect(plan.skips.map((s) => s.reason)).toEqual(['internal', 'internal', 'internal']);
  });

  test('a booking with no saved record of the visitor is never reported: we cannot know they agreed', () => {
    const plan = planReport(facts({ context: null }));
    expect(plan.stopped).toBe('no_context');
    expect(plan.sends).toEqual([]);
    expect(plan.skips.map((s) => `${s.platform} ${s.event} ${s.reason}`)).toEqual(ALL.map((n) => `${n} no_context`));
  });

  test('with no Google Analytics id saved, Google gets nothing and Meta still gets the sale', () => {
    for (const ga_client_id of [null, '', 'GA1.1.123.456', '123', 'abc.def', '1234567890.1765000000; drop']) {
      const plan = planReport(facts({ context: { ...context, ga_client_id } }));
      expect(names(plan), String(ga_client_id)).toEqual(['meta store_purchase']);
      expect(plan.skips).toEqual([
        { platform: 'ga4', event: 'qualify_lead', reason: 'no_client_id' },
        { platform: 'ga4', event: 'close_convert_lead', reason: 'no_client_id' },
      ]);
      expect(plan.saleCents).toBe(214900);
    }
    const visit = planReport(facts({ outcome: showed, context: { ...context, ga_client_id: null } }));
    expect(visit.sends).toEqual([]);
    expect(visit.skips).toEqual([{ platform: 'ga4', event: 'qualify_lead', reason: 'no_client_id' }]);
  });

  test('a platform with no password set is left alone, with no line in the log to block it later', () => {
    const noGa = planReport(facts({ gaReady: false }));
    expect(names(noGa)).toEqual(['meta store_purchase']);
    expect(noGa.skips).toEqual([]);

    const noMeta = planReport(facts({ metaReady: false }));
    expect(names(noMeta)).toEqual(['ga4 qualify_lead', 'ga4 close_convert_lead']);
    expect(noMeta.skips).toEqual([]);
    expect(noMeta.saleCents).toBe(214900);

    expect(planReport(facts({ gaReady: false, metaReady: false }))).toEqual({ stopped: 'not_set_up', sends: [], skips: [] });
    expect(planReport(facts({ gaReady: false, outcome: showed }))).toEqual({ stopped: 'nothing_to_report', sends: [], skips: [] });

    // Opted out with only Meta set up: only Meta's report is written off.
    expect(planReport(facts({ gaReady: false, context: { ...context, opted_out: true } })).skips).toEqual([
      { platform: 'meta', event: 'store_purchase', reason: 'opted_out' },
    ]);
  });

  test('a sale one platform took stays open to the other, for the amount that was reported', () => {
    const reported = { ...soldInShowroom, reported_cents: 214900 };
    // Everything is planned again. The log of sends lets through only what has not gone out.
    const again = planReport(facts({ outcome: reported, reportInLog: true }));
    expect(again.stopped).toBeUndefined();
    expect(again.skips).toEqual([]);
    expect(names(again)).toEqual(ALL);
    expect(again.saleCents).toBe(214900);
    expect(again.sends).toEqual(planReport(facts()).sends);

    // The amount was corrected on the screen since: the reports still carry what was reported.
    const corrected = planReport(facts({ outcome: { ...reported, sale_cents: 189900 }, reportInLog: true }));
    expect(corrected.saleCents).toBe(214900);
    expect(corrected.sends).toEqual(again.sends);
    // With one platform's password missing, the other is still planned.
    expect(names(planReport(facts({ outcome: reported, reportInLog: true, gaReady: false })))).toEqual(['meta store_purchase']);
  });

  test('a reported sale that staff changed since is our own record: nothing more of the sale goes out', () => {
    const reported = { ...soldInShowroom, reported_cents: 214900 };
    // Paid on the website after all: the visit still counts, the sale goes nowhere else.
    const website = planReport(facts({ outcome: { ...reported, paid_via: 'website' }, reportInLog: true }));
    expect(names(website)).toEqual(['ga4 qualify_lead']);
    expect(website.saleCents).toBeUndefined();
    // Changed to "showed": the same.
    const visit = planReport(facts({ outcome: { ...showed, reported_cents: 214900 }, reportInLog: true }));
    expect(names(visit)).toEqual(['ga4 qualify_lead']);
    expect(visit.saleCents).toBeUndefined();
    // Changed to a no-show or a cancellation: nothing at all.
    for (const outcome of ['no_show', 'cancelled'] as const) {
      expect(planReport(facts({ outcome: { ...showed, outcome, reported_cents: 214900 }, reportInLog: true }))).toEqual({
        stopped: 'already_reported',
        sends: [],
        skips: [],
      });
    }
  });

  test('without the log of sends to vouch for it, a reported sale is closed for good', () => {
    const reported = { ...soldInShowroom, reported_cents: 214900 };
    for (const reportInLog of [false, undefined]) {
      expect(planReport(facts({ outcome: reported, reportInLog }))).toEqual({ stopped: 'already_reported', sends: [], skips: [] });
      expect(planReport(facts({ outcome: { ...reported, sale_cents: 189900 }, reportInLog })).stopped).toBe('already_reported');
      expect(planReport(facts({ outcome: { ...showed, reported_cents: 214900 }, reportInLog })).stopped).toBe('already_reported');
    }
    // Past the window it is closed whatever the log says.
    const longAgo = new Date(now.getTime() - (REPORT_WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000);
    expect(planReport(facts({ outcome: { ...reported, outcome_at: longAgo }, reportInLog: true }))).toEqual({ stopped: 'too_late', sends: [], skips: [] });
    // A booking with nothing reported yet never needs the log's word.
    expect(names(planReport(facts({ reportInLog: false })))).toEqual(ALL);
  });

  test('reports stop before the log of sends forgets them', () => {
    expect(REPORT_WINDOW_DAYS).toBeGreaterThan(30);
    // The whole point: the window must close while the log still remembers.
    expect(REPORT_WINDOW_DAYS).toBeLessThan(RETENTION.sendsDays);

    const day = 24 * 60 * 60 * 1000;
    const firstRecorded = (daysAgo: number) => new Date(now.getTime() - daysAgo * day);
    const inside = planReport(facts({ outcome: { ...showed, outcome_at: firstRecorded(REPORT_WINDOW_DAYS - 1) } }));
    expect(names(inside)).toEqual(['ga4 qualify_lead']);
    const outside = planReport(facts({ outcome: { ...soldInShowroom, outcome_at: firstRecorded(REPORT_WINDOW_DAYS + 1) } }));
    expect(outside).toEqual({ stopped: 'too_late', sends: [], skips: [] });
  });

  test('Meta is told only what there is: no browser ids and no booking id when none were saved', () => {
    const plan = planReport(facts({ context: { ...context, fbp: null, fbc: null, event_id: null }, booking: { ...booking, phone: null, name: 'Cher' } }));
    const purchase = plan.sends[2];
    if (purchase.platform !== 'meta') throw new Error('unexpected plan');
    expect(purchase.meta.visitor).toBeUndefined();
    expect(purchase.meta.contact).toEqual({ em: [SHA.metaEmail], fn: [expect.stringMatching(/^[0-9a-f]{64}$/)] });
    expect(purchase.meta.originalEvent).toEqual({ event_name: 'Schedule', event_time: 1797350400 });
    const body = JSON.stringify(metaEventBody(purchase.meta, now.getTime()));
    for (const absent of ['fbp', 'fbc', 'client_ip_address', 'client_user_agent', 'event_source_url', 'Dana', 'dana.smith', '6305550142']) {
      expect(body, absent).not.toContain(absent);
    }
  });

  test('a sale recorded for later today is reported as of now', () => {
    const lateToday = { ...soldInShowroom, sold_on: '2026-12-20' };
    // 2:30 PM showroom time is 20:30 UTC; it is only 18:00 UTC.
    const plan = planReport(facts({ outcome: lateToday, booking: { ...booking, visit_date: '2026-12-20' } }));
    for (const send of plan.sends) {
      const at = send.platform === 'ga4' ? send.ga.at : send.meta.at;
      expect(at, send.event).toEqual(now);
    }
  });

  test('a guest who bought before the day of their booked visit showed up no later than they bought', () => {
    const early = { ...soldInShowroom, sold_on: '2026-12-17' };
    const [qualify, close] = planReport(facts({ outcome: early })).sends;
    if (qualify.platform !== 'ga4' || close.platform !== 'ga4') throw new Error('unexpected plan');
    expect(close.ga.at?.toISOString()).toBe('2026-12-17T20:30:00.000Z');
    expect(qualify.ga.at).toEqual(close.ga.at);
  });

  // ── Which bookings the nightly job reports again (`sweepList`) ────────────

  const DAY = 24 * 60 * 60 * 1000;
  /** One report a platform refused: Meta turned down a showroom sale recorded two days ago. */
  const refused = (over: Partial<FailedReport> = {}): FailedReport => ({
    reservation_id: 812,
    platform: 'meta',
    event: 'store_purchase',
    attempts: 1,
    failed_at: new Date(now.getTime() - 3 * 60 * 60 * 1000),
    outcome: 'sold',
    paid_via: 'showroom',
    outcome_at: new Date(now.getTime() - 2 * DAY),
    ...over,
  });
  const swept = (failed: FailedReport[], over: Partial<Parameters<typeof sweepList>[0]> = {}) =>
    sweepList({ switchOn: true, production: true, gaReady: true, metaReady: true, failed, now, ...over });
  const THREE = [
    ['ga4', 'qualify_lead'],
    ['ga4', 'close_convert_lead'],
    ['meta', 'store_purchase'],
  ] as const;

  test('a showroom sale a platform refused is picked up by the nightly job, whichever of its three reports it was', () => {
    for (const [platform, event] of THREE) expect(swept([refused({ platform, event })]), event).toEqual([812]);
    // All three refused is still one booking to run.
    expect(swept(THREE.map(([platform, event]) => refused({ platform, event })))).toEqual([812]);
    expect(swept([])).toEqual([]);
  });

  test('with the switch off, or off the live site, the nightly job picks nobody', () => {
    const failed = [refused()];
    expect(swept(failed, { switchOn: false })).toEqual([]);
    expect(swept(failed, { production: false })).toEqual([]);
    expect(swept(failed, { switchOn: false, production: false })).toEqual([]);
  });

  test('the nightly job picks a refused report exactly when a new run would send it', () => {
    // The two rules are written apart (who is tried, what is sent). Every
    // outcome a booking can show, with and without each password: they agree.
    const outcomes: ReportOutcome[] = [
      soldInShowroom,
      { ...soldInShowroom, paid_via: 'website' },
      showed,
      { ...showed, outcome: 'no_show' },
      { ...showed, outcome: 'cancelled' },
    ];
    for (const outcome of outcomes) {
      for (const gaReady of [true, false]) {
        for (const metaReady of [true, false]) {
          const sent = names(planReport(facts({ outcome, gaReady, metaReady })));
          for (const [platform, event] of THREE) {
            const failed = [refused({ platform, event, outcome: outcome.outcome, paid_via: outcome.paid_via, outcome_at: outcome.outcome_at })];
            const picked = swept(failed, { gaReady, metaReady }).length === 1;
            expect(picked, JSON.stringify({ outcome: outcome.outcome, paid: outcome.paid_via, gaReady, metaReady, event })).toBe(
              sent.includes(`${platform} ${event}`)
            );
          }
        }
      }
    }
  });

  test('the nightly job stops with the reporting window, to the minute', () => {
    const minute = 60 * 1000;
    const firstRecorded = (ms: number) => refused({ outcome_at: new Date(now.getTime() - ms) });
    expect(swept([firstRecorded(REPORT_WINDOW_DAYS * DAY - minute)])).toEqual([812]);
    expect(swept([firstRecorded(REPORT_WINDOW_DAYS * DAY + minute)])).toEqual([]);
    // The same edge a press of the button has.
    const outcome_at = new Date(now.getTime() - REPORT_WINDOW_DAYS * DAY - minute);
    expect(planReport(facts({ outcome: { ...soldInShowroom, outcome_at } })).stopped).toBe('too_late');
    // A date that cannot be read is not "inside the window".
    expect(swept([refused({ outcome_at: new Date('not a date') })])).toEqual([]);
  });

  test('only the three outcome reports count, and only for a real booking id', () => {
    const others = [
      ['meta', 'Schedule'],
      ['ga4', 'generate_lead'],
      ['meta', 'Purchase'],
      ['ga4', 'store_purchase'],
      ['meta', 'qualify_lead'],
      ['google', 'close_convert_lead'],
    ] as const;
    for (const [platform, event] of others) expect(swept([refused({ platform, event })]), `${platform} ${event}`).toEqual([]);
    for (const reservation_id of [0, -5, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(swept([refused({ reservation_id })]), String(reservation_id)).toEqual([]);
    }
  });

  test('the nightly job takes the least tried first, then the one that has waited longest, each booking once', () => {
    expect(SWEEP_MAX_BOOKINGS).toBe(20);
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 60 * 60 * 1000);
    const failed = [
      refused({ reservation_id: 1, attempts: 9, failed_at: hoursAgo(90) }),
      refused({ reservation_id: 2, attempts: 1, failed_at: hoursAgo(2) }),
      refused({ reservation_id: 3, attempts: 1, failed_at: hoursAgo(30) }),
      refused({ reservation_id: 4, attempts: 2, failed_at: hoursAgo(50) }),
      // A second refused report of booking 4, tried less often: the booking moves up, and is listed once.
      refused({ reservation_id: 4, platform: 'ga4', event: 'close_convert_lead', attempts: 1, failed_at: hoursAgo(1) }),
    ];
    expect(swept(failed)).toEqual([3, 2, 4, 1]);
    // The answer does not hang on the order the rows came in.
    expect(swept([...failed].reverse())).toEqual([3, 2, 4, 1]);

    // Thirty waiting: all thirty are listed, for the night's twenty to be drawn
    // from the front (lib/outcome-steps.ts `sweepSteps`). The reports refused
    // night after night stand last, behind the ones with no second try yet.
    const many = Array.from({ length: 30 }, (_, i) => refused({ reservation_id: 100 + i, attempts: i < 5 ? 40 : 1, failed_at: hoursAgo(100 - i) }));
    const picked = swept(many);
    expect(picked).toEqual([...Array.from({ length: 25 }, (_, i) => 105 + i), 100, 101, 102, 103, 104]);
    expect(picked.slice(0, SWEEP_MAX_BOOKINGS)).toEqual(Array.from({ length: 20 }, (_, i) => 105 + i));
  });

  test('a booking uses one of the night\'s twenty only when a platform was asked or its run broke off', () => {
    const turn = (sends: Record<string, string>, stopped?: string) => sweepTurn({ sends, ...(stopped ? { stopped } : {}) });

    // A platform took a report this time.
    expect(turn({ 'meta store_purchase': 'ok' })).toBe('delivered');
    expect(turn({ 'ga4 qualify_lead': 'duplicate', 'ga4 close_convert_lead': 'duplicate', 'meta store_purchase': 'ok' })).toBe('delivered');
    expect(turn({ 'ga4 qualify_lead': 'failed', 'meta store_purchase': 'ok' })).toBe('delivered');
    // A platform was asked and did not take it: refused again, no answer in time, or written off by the sender.
    expect(turn({ 'meta store_purchase': 'failed' })).toBe('asked');
    expect(turn({ 'meta store_purchase': 'unknown' })).toBe('asked');
    expect(turn({ 'meta store_purchase': 'skipped' })).toBe('asked');
    expect(turn({ 'ga4 qualify_lead': 'duplicate', 'meta store_purchase': 'failed' })).toBe('asked');
    // The run stopped on a fault. The next booking would meet the same one, so it counts.
    expect(turn({}, 'error')).toBe('broke_off');
    expect(turn({}, 'context_unreadable')).toBe('broke_off');
    expect(turn({ 'meta store_purchase': 'ok' }, 'error')).toBe('broke_off');

    // Nothing went to a platform, in good order: the refused line is still on
    // file, but a new run has nothing to send for it.
    expect(turn({})).toBe('nothing_to_send');
    for (const stopped of ['no_booking', 'no_context', 'opted_out', 'internal', 'nothing_to_report', 'already_reported', 'too_late', 'not_set_up', 'no_outcome']) {
      expect(turn({}, stopped), stopped).toBe('nothing_to_send');
    }
    // What the platform already has is not asked again either.
    expect(turn({ 'meta store_purchase': 'duplicate' })).toBe('nothing_to_send');
    expect(turn({ 'ga4 qualify_lead': 'duplicate', 'ga4 close_convert_lead': 'duplicate', 'meta store_purchase': 'duplicate' })).toBe('nothing_to_send');
    expect(turn({ 'meta store_purchase': 'off' })).toBe('nothing_to_send');
  });
});

// ── What the screen says ────────────────────────────────────────────────────

test.describe('what the screen says, from plain values', () => {
  const label = (switchOn: boolean, production: boolean, gaReady: boolean, metaReady: boolean) =>
    REPORTING_LABELS[reportingState({ switchOn, production, gaReady, metaReady })];
  const BOTH = [true, false] as const;

  test('reporting is "On" only when there is somebody to report to', () => {
    expect(label(true, true, true, true)).toBe('On');
    expect(label(true, true, true, false)).toBe('Google only');
    expect(label(true, true, false, true)).toBe('Meta only');
    // The switch is on and no password is set: nothing can leave, and the screen does not say "On".
    expect(label(true, true, false, false)).toBe('Not set up');
    for (const ga of BOTH) {
      for (const meta of BOTH) {
        expect(label(false, true, ga, meta)).toBe('Off');
        expect(label(true, false, ga, meta)).toBe('Off');
        expect(label(false, false, ga, meta)).toBe('Off');
      }
    }
  });

  test('the word on the screen matches what a showroom sale would really send', () => {
    const sale: ReportFacts = {
      switchOn: true,
      production: true,
      gaReady: true,
      metaReady: true,
      booking: { id: 7, name: 'Dana Smith', email: 'dana@example.com', phone: null, visit_date: '2026-12-19', time_slot: '14:30', created_at: new Date('2026-12-15T16:00:00Z') },
      context: { opted_out: false, internal: false, ga_client_id: '1234567890.1765000000', fbp: null, fbc: null, event_id: null, ...WHERE_FROM },
      outcome: { outcome: 'sold', sale_cents: 214900, sold_on: '2026-12-19', paid_via: 'showroom', reported_cents: null, outcome_at: new Date('2026-12-19T22:00:00Z') },
      now: new Date('2026-12-20T18:00:00Z'),
    };
    const expected: Record<string, string[]> = { On: ['ga4', 'meta'], 'Google only': ['ga4'], 'Meta only': ['meta'], 'Not set up': [], Off: [] };
    for (const switchOn of BOTH) {
      for (const production of BOTH) {
        for (const gaReady of BOTH) {
          for (const metaReady of BOTH) {
            const platforms = [...new Set(planReport({ ...sale, switchOn, production, gaReady, metaReady }).sends.map((s) => s.platform))].sort();
            expect(platforms, JSON.stringify({ switchOn, production, gaReady, metaReady })).toEqual(expected[label(switchOn, production, gaReady, metaReady)]);
          }
        }
      }
    }
  });

  test('"Came from" names a channel the way the overview does, and adds a second line only when it says more', () => {
    const from = (channel_group: string | null, channel: string | null = null, internal: boolean | null = false) =>
      cameFrom({ internal, channel_group, channel });

    // The six buckets whose short names tell a shop owner nothing are spelled out.
    expect(from('Direct').group).toBe('Typed the address or a bookmark');
    expect(from('Referral').group).toBe('Link on another site');
    expect(from('Display').group).toBe('Banner ads');
    expect(from('Paid Other').group).toBe('Other ads');
    expect(from('Offline').group).toBe('QR codes, mailers, TV');
    expect(from('Own').group).toBe('Our own emails and print');
    // Every bucket reads here exactly as it does on the overview.
    for (const group of CHANNEL_GROUPS) expect(from(group).group, group).toBe(groupLabel(group));

    // The name of the visit itself goes underneath when it adds something...
    expect(from('Paid Search', 'Google ad')).toEqual({ group: 'Paid Search', detail: 'Google ad' });
    expect(from('Offline', 'QR code')).toEqual({ group: 'QR codes, mailers, TV', detail: 'QR code' });
    expect(from('Referral', 'Link on yelp.com')).toEqual({ group: 'Link on another site', detail: 'Link on yelp.com' });
    // ...and not when it would say the same thing twice.
    expect(from('Email', 'Email')).toEqual({ group: 'Email', detail: null });
    expect(from('Direct', 'Direct visit, typed the address or a bookmark')).toEqual({ group: 'Typed the address or a bookmark', detail: null });
    expect(from('Direct', channelLabel({}))).toEqual({ group: 'Typed the address or a bookmark', detail: null });
    expect(from('Paid Search', '  ')).toEqual({ group: 'Paid Search', detail: null });
    // "The same thing" is the same words, not words that share a few: which
    // assistant sent the booking is news, and so is which email.
    expect(from('AI Assistant', 'ChatGPT (AI assistant)')).toEqual({ group: 'AI Assistant', detail: 'ChatGPT (AI assistant)' });
    expect(from('Email', 'Email newsletter')).toEqual({ group: 'Email', detail: 'Email newsletter' });
    expect(from('Referral', 'link on another site, via a partner')).toMatchObject({ detail: 'link on another site, via a partner' });
    // The direct visit's name is dropped under a direct visit only.
    expect(from('Paid Search', channelLabel({})).detail).toBe(channelLabel({}));

    // Every kind of visit the site can tell apart, as it is saved with a
    // booking (lib/channels.ts): the second line is there unless it is the
    // first line's own word or the visit was direct.
    const visits: Touch[] = [
      { referrer: 'https://chatgpt.com/' },
      { referrer: 'https://gemini.google.com/' },
      { referrer: 'https://www.perplexity.ai/' },
      { referrer: 'https://claude.ai/' },
      { utm_source: 'klaviyo', utm_medium: 'email' },
      { utm_source: 'attentive', utm_medium: 'sms' },
      { referrer: 'https://www.google.com/' },
      { referrer: 'https://www.yelp.com/biz/busby' },
      { referrer: 'https://www.elmhurstchamber.org/members' },
      { referrer: 'https://www.facebook.com/' },
      { utm_source: 'tiktok', utm_medium: 'social' },
      { utm_source: 'yelp', utm_medium: 'display' },
      { dclid: 'abc' },
      { ttclid: 'x' },
      { gclid: 'x' },
      { utm_source: 'showroom', utm_medium: 'qr' },
      { utm_source: 'wgn', utm_medium: 'tv' },
      { utm_source: 'partner', utm_medium: 'cpc' },
      { srsltid: 'x' },
      {},
    ];
    let shown = 0;
    for (const visit of visits) {
      const stored = { group: channelGroup(visit), label: channelLabel(visit) };
      const direct = stored.group === 'Direct' && stored.label === channelLabel({});
      const expected = stored.label === stored.group || direct ? null : stored.label;
      expect(from(stored.group, stored.label).detail, JSON.stringify(stored)).toBe(expected);
      if (expected) shown += 1;
    }
    // The list above is not all direct visits and same-word names by accident.
    expect(shown).toBeGreaterThanOrEqual(15);
    for (const assistant of visits.slice(0, 4)) {
      expect(from(channelGroup(assistant), channelLabel(assistant)).detail).toMatch(/\(AI assistant\)$/);
    }

    // A staff booking is a staff booking, wherever the browser came from.
    expect(from('Paid Search', 'Google ad', true)).toEqual({ group: 'Entered by staff', detail: null });
    // Nothing saved, or a word that is not one of our buckets: shown as it stands, never looked up.
    expect(from(null).group).toBe('Unknown');
    expect(from('').group).toBe('Unknown');
    for (const odd of ['Affiliates', 'constructor', '__proto__', 'toString', '<b>x</b>']) {
      expect(from(odd), odd).toEqual({ group: odd, detail: null });
    }
  });

  test('a saved path with odd values in it is cleaned, never fatal', () => {
    const saved: unknown[] = [
      // As a row edited by hand might look: a number and an object where text belongs.
      { utm_source: 5, utm_medium: {}, at: 20261212 },
      { utm_source: 'google', utm_medium: ['cpc'], gclid: 'abc', at: '2026-12-10T00:00:00.000Z' },
      null,
      'text',
      42,
      [],
      {},
      { utm_source: 'newsletter', utm_medium: 'email', at: '2026-12-11T00:00:00.000Z', extra: '<b>' },
    ];
    const path = storedPath(saved);
    expect(path).toEqual([
      { utm_source: 'google', gclid: 'abc', at: '2026-12-10T00:00:00.000Z' },
      { utm_source: 'newsletter', utm_medium: 'email', at: '2026-12-11T00:00:00.000Z' },
    ]);
    // The name of each arrival can be worked out without an error.
    for (const touch of path) expect(typeof channelLabel(touch)).toBe('string');
    for (const notAList of [null, undefined, 'x', 7, {}, { 0: { utm_source: 'google' } }]) expect(storedPath(notAList)).toEqual([]);
    // A well-formed path comes back as it was saved.
    const good = [
      { utm_source: 'instagram', utm_medium: 'paid_social', fbclid: 'fb-click-1', landing: '/products/dream', at: '2026-12-02T01:00:00.000Z' },
      { referrer: 'https://www.google.com/', landing: '/', at: '2026-12-10T14:50:00.000Z' },
    ];
    expect(storedPath(good)).toEqual(good);
  });

  test('every sample path runs oldest first and ends before its booking was made', () => {
    for (const at of [new Date('2026-12-23T18:00:00Z'), new Date('2027-03-08T07:30:00Z'), new Date('2027-11-07T06:30:00Z'), new Date()]) {
      const bookings = sampleBookings(at);
      for (const booking of bookings) {
        const times = storedPath(booking.touches).map((t) => Date.parse(t.at ?? ''));
        expect(times.every((t) => !Number.isNaN(t)), booking.name).toBe(true);
        expect(times, booking.name).toEqual([...times].sort((a, b) => a - b));
        for (const t of times) expect(t, booking.name).toBeLessThan(booking.created_at.getTime());
        // The row is named after the arrival that gets the credit: the last one that is not a direct visit.
        const credited = storedPath(booking.touches).filter((t) => channelLabel(t) !== channelLabel({})).at(-1);
        if (credited && !booking.internal) expect(channelLabel(credited), booking.name).toBe(booking.channel);
      }
      // The click in the sample Google Ads file is the first arrival on that sample booking's path.
      const sale = sampleSold(at).find((s) => s.reservation_id === 409);
      const carlos = bookings.find((b) => b.id === 409);
      expect(carlos?.touches?.map((t) => channelLabel(t))).toEqual(['Google ad', 'Email']);
      expect(carlos?.touches?.[0]).toMatchObject({ gclid: sale?.click_ids.gclid, at: sale?.touches[0].at });
    }
  });
});

// ── The two files for Google Ads ────────────────────────────────────────────

test.describe('the upload files for Google Ads', () => {
  const now = new Date('2026-12-23T18:00:00Z');
  const GCLID = 'EAIaIQobChMI_abc-123.x';
  const sale = (over: Partial<SoldRow> = {}): SoldRow => ({
    reservation_id: 501,
    sale_cents: 214900,
    sold_on: '2026-12-19',
    paid_via: 'showroom',
    time_slot: '14:30',
    booked_at: new Date('2026-12-15T16:00:00Z'),
    email: 'Dana.Smith@gmail.com',
    phone: '+16305550142',
    opted_out: false,
    internal: false,
    click_ids: { gclid: GCLID },
    touches: [{ gclid: GCLID, at: '2026-12-10T03:00:00.000Z' }],
    ...over,
  });
  const sales: SoldRow[] = [
    sale(),
    // An iPhone ad click, no phone number, no time slot, an amount with cents.
    sale({
      reservation_id: 502,
      sale_cents: 99950,
      sold_on: '2026-12-20',
      time_slot: null,
      email: ' Pat@Example.com',
      phone: null,
      click_ids: { gbraid: 'GB.raid_1' },
      touches: [{ gbraid: 'GB.raid_1', at: '2026-12-01T12:00:00.000Z' }],
    }),
    // A click id that is really a spreadsheet formula.
    sale({ reservation_id: 503, click_ids: { gclid: '=HYPERLINK("http://example.com","x")' }, touches: [] }),
    // A click from the summer: too old for Google to count.
    sale({
      reservation_id: 504,
      sale_cents: 150000,
      sold_on: '2026-12-18',
      time_slot: '10:00',
      phone: '(630) 555-0142',
      touches: [{ gclid: GCLID, at: '2026-08-01T00:00:00.000Z' }],
    }),
    // No ad click at all.
    sale({ reservation_id: 505, sale_cents: 320000, sold_on: '2026-12-17', time_slot: '16:30', click_ids: {}, touches: [] }),
    // Opted out. The query never returns one; the builder must refuse it anyway.
    sale({ reservation_id: 506, opted_out: true }),
  ];

  test('the Google Ads file, character for character', () => {
    const file = googleAdsFile(sales, { now });
    expect(file.csv).toBe(
      [
        'Parameters:TimeZone=America/Chicago',
        'Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency,Order ID',
        `${GCLID},Showroom sale,2026-12-19 14:30:00,2149.00,USD,sale-501`,
        '',
      ].join('\r\n')
    );
    expect(file.rows).toBe(1);
    expect(file.leftOut).toEqual({ notEligible: 1, noClickId: 2, badClickId: 1, clickTooOld: 1 });
    expect(leftOutCount(file)).toBe(2);
  });

  test('the Data Manager file, character for character', () => {
    const file = dataManagerFile(sales, { now });
    expect(file.csv).toBe(
      [
        'Conversion Name,Conversion Time,Conversion Value,Conversion Currency,Order ID,GCLID,GBRAID,WBRAID,Email,Phone',
        // Each time carries how far the showroom's clock is from UTC: this file has no line that names the zone.
        `Showroom sale,2026-12-19T14:30:00-06:00,2149.00,USD,sale-501,${GCLID},,,${SHA.googleEmail},${SHA.googlePhone}`,
        `Showroom sale,2026-12-20T12:00:00-06:00,999.50,USD,sale-502,,GB.raid_1,,${SHA.plainEmail},`,
        // The old click id is left blank; the sale is still matched by email and phone.
        `Showroom sale,2026-12-18T10:00:00-06:00,1500.00,USD,sale-504,,,,${SHA.googleEmail},${SHA.googlePhone}`,
        `Showroom sale,2026-12-17T16:30:00-06:00,3200.00,USD,sale-505,,,,${SHA.googleEmail},${SHA.googlePhone}`,
        '',
      ].join('\r\n')
    );
    expect(file.rows).toBe(4);
    expect(file.leftOut).toEqual({ notEligible: 1, noClickId: 0, badClickId: 1, clickTooOld: 0 });
    expect(leftOutCount(file)).toBe(1);
    // Nobody's address or number is in the file as typed.
    for (const typed of ['@', 'Dana', 'gmail', 'Example', '6305550142']) expect(file.csv, typed).not.toContain(typed);
  });

  test('the header rows are the ones Google documents', () => {
    expect(GOOGLE_ADS_HEADERS).toEqual(['Google Click ID', 'Conversion Name', 'Conversion Time', 'Conversion Value', 'Conversion Currency', 'Order ID']);
    expect(DATA_MANAGER_HEADERS).toEqual(['Conversion Name', 'Conversion Time', 'Conversion Value', 'Conversion Currency', 'Order ID', 'GCLID', 'GBRAID', 'WBRAID', 'Email', 'Phone']);
    expect(googleAdsFile([], { now }).csv).toBe(`Parameters:TimeZone=America/Chicago\r\n${GOOGLE_ADS_HEADERS.join(',')}\r\n`);
    expect(dataManagerFile([], { now }).csv).toBe(`${DATA_MANAGER_HEADERS.join(',')}\r\n`);
  });

  test('only a showroom sale of a visitor who did not opt out and is not staff can go in a file', () => {
    expect(exportable(sale())).toBe(true);
    const refused: Array<Partial<SoldRow>> = [
      { paid_via: 'website' },
      { opted_out: true },
      { internal: true },
      { sale_cents: 0 },
      { sale_cents: 99 },
      { sale_cents: 2_500_001 },
      { sale_cents: 1299.5 },
      { sold_on: '2026-02-30' },
      { reservation_id: 0 },
    ];
    for (const over of refused) {
      const row = sale(over);
      expect(exportable(row), JSON.stringify(over)).toBe(false);
      for (const build of [googleAdsFile, dataManagerFile]) {
        const file = build([row], { now });
        expect(file.rows).toBe(0);
        expect(file.leftOut.notEligible).toBe(1);
        expect(file.csv).not.toContain('sale-');
      }
    }
    // A flag that is missing is not a "no": it must be a clear false.
    const unknown = { ...sale(), opted_out: undefined } as unknown as SoldRow;
    expect(exportable(unknown)).toBe(false);
  });

  test('a click id that is not a click id keeps the whole sale out, and is counted', () => {
    const spoiled = ['=SUM(A1:A9)', '+1', '-1+1', '@x', 'abc def', 'abc,def', 'abc"def', 'abc\r\ndef', "abc'def", 'a|b!c', '<script>', 'é', 'a'.repeat(501)];
    // Made of nothing but the letters a click id may hold, yet starting with a
    // dash or a dot: a spreadsheet would read each of these as a sum.
    const sums = ['-A1', '--5', '.5', '-A1-B2', '-1.5', '-SUM', '-', '.', '.A1', '-_a'];
    for (const id of [...spoiled, ...sums]) {
      for (const key of ['gclid', 'gbraid', 'wbraid']) {
        const row = sale({ click_ids: { [key]: id }, touches: [] });
        const dm = dataManagerFile([row], { now });
        expect(dm.rows, `${key} ${id}`).toBe(0);
        expect(dm.leftOut.badClickId).toBe(1);
        expect(dm.csv).toBe(`${DATA_MANAGER_HEADERS.join(',')}\r\n`);
      }
      const ads = googleAdsFile([sale({ click_ids: { gclid: id }, touches: [] })], { now });
      expect(ads.rows, id).toBe(0);
      expect(ads.leftOut.badClickId).toBe(1);
    }
    // One good id does not carry a spoiled one in with it.
    const mixed = dataManagerFile([sale({ click_ids: { gclid: GCLID, wbraid: '=1+1' } })], { now });
    expect(mixed.rows).toBe(0);
    expect(mixed.leftOut.badClickId).toBe(1);
    expect(dataManagerFile([sale({ click_ids: { gclid: GCLID, gbraid: '-A1' } })], { now }).leftOut.badClickId).toBe(1);

    // A dash, a dot or an underscore anywhere after the first letter is an
    // ordinary part of a click id, and so is an underscore or a digit in front.
    for (const id of ['A-1', 'a.b', 'Cj0_a-B.c', '_abc', '0abc', '9', 'EAIaIQobChMI_abc-123.x']) {
      const ads = googleAdsFile([sale({ click_ids: { gclid: id }, touches: [] })], { now });
      expect(ads.rows, id).toBe(1);
      expect(ads.csv.split('\r\n')[2].split(',')[0], id).toBe(id);
      expect(dataManagerFile([sale({ click_ids: { wbraid: id }, touches: [] })], { now }).rows, id).toBe(1);
    }
    // No row of either file ever starts a cell with something a spreadsheet would work out.
    const every = [...spoiled, ...sums].map((id, i) => sale({ reservation_id: 600 + i, click_ids: { gclid: id }, touches: [] }));
    for (const file of [googleAdsFile(every, { now }), dataManagerFile(every, { now })]) {
      expect(file.rows).toBe(0);
      expect(file.leftOut.badClickId).toBe(every.length);
    }
  });

  test('a click counts for 90 days: to the sale, and to the day the file is made', () => {
    const clickedAt = (iso: string) => [{ gclid: GCLID, at: iso }];
    // 89 days before the sale: in.
    const fresh = googleAdsFile([sale({ sold_on: '2026-12-19', touches: clickedAt('2026-09-22T00:00:00.000Z') })], { now: new Date('2026-12-19T23:00:00Z') });
    expect(fresh.rows).toBe(1);
    // 91 days before the sale: out.
    const old = googleAdsFile([sale({ sold_on: '2026-12-19', touches: clickedAt('2026-09-18T00:00:00.000Z') })], { now: new Date('2026-12-19T23:00:00Z') });
    expect(old.rows).toBe(0);
    expect(old.leftOut.clickTooOld).toBe(1);
    // Fresh on the day of the sale, but the file is made 94 days after the click: Google would turn it away.
    const lateUpload = googleAdsFile(
      [sale({ sold_on: '2026-10-01', booked_at: new Date('2026-09-25T16:00:00Z'), touches: clickedAt('2026-09-20T00:00:00.000Z') })],
      { now }
    );
    expect(lateUpload.rows).toBe(0);
    expect(lateUpload.leftOut.clickTooOld).toBe(1);
  });

  test('the time of a click is that of the latest arrival that carried it, or of the booking when unknown', () => {
    // The same click id seen twice: the later arrival counts.
    const twice = sale({
      touches: [
        { gclid: GCLID, at: '2026-08-01T00:00:00.000Z' },
        { gclid: 'another-click', at: '2026-12-12T00:00:00.000Z' },
        { gclid: GCLID, at: '2026-12-10T00:00:00.000Z' },
      ],
    });
    expect(googleAdsFile([twice], { now }).rows).toBe(1);
    // No arrival says when: counted from the booking.
    expect(googleAdsFile([sale({ touches: [] })], { now }).rows).toBe(1);
    expect(googleAdsFile([sale({ touches: [{ gclid: GCLID, at: 'not a time' }] })], { now }).rows).toBe(1);
    const longAgo = sale({ touches: [], booked_at: new Date('2026-08-01T16:00:00Z') });
    expect(googleAdsFile([longAgo], { now }).leftOut.clickTooOld).toBe(1);
  });

  test('a sale with nothing to match on stays out of the Data Manager file', () => {
    const nothing = dataManagerFile([sale({ email: '', phone: null, click_ids: {}, touches: [] })], { now });
    expect(nothing.rows).toBe(0);
    expect(nothing.leftOut.noClickId).toBe(1);
    const onlyAnOldClick = dataManagerFile(
      [sale({ email: '', phone: null, touches: [{ gclid: GCLID, at: '2026-08-01T00:00:00.000Z' }] })],
      { now }
    );
    expect(onlyAnOldClick.rows).toBe(0);
    expect(onlyAnOldClick.leftOut.clickTooOld).toBe(1);
  });

  test('all three of Google\'s click ids have their own column', () => {
    const row = sale({ click_ids: { gclid: GCLID, gbraid: 'gb-1', wbraid: 'wb_2', fbclid: 'not-googles' }, touches: [] });
    const line = dataManagerFile([row], { now }).csv.split('\r\n')[1];
    expect(line).toBe(`Showroom sale,2026-12-19T14:30:00-06:00,2149.00,USD,sale-501,${GCLID},gb-1,wb_2,${SHA.googleEmail},${SHA.googlePhone}`);
  });

  test('sale times follow the showroom clock through the year, and the cap and floor', () => {
    const time = (over: Partial<SoldRow>, at: Date) => googleAdsFile([sale({ touches: [], ...over })], { now: at }).csv.split('\r\n')[2].split(',')[2];
    // The Sunday the clocks go forward, and the one they go back.
    const march = { booked_at: new Date('2026-03-01T16:00:00Z') };
    expect(time({ ...march, sold_on: '2026-03-07', time_slot: '18:30' }, new Date('2026-03-20T18:00:00Z'))).toBe('2026-03-07 18:30:00');
    expect(time({ ...march, sold_on: '2026-03-08', time_slot: '09:00' }, new Date('2026-03-20T18:00:00Z'))).toBe('2026-03-08 09:00:00');
    const autumn = { booked_at: new Date('2026-10-20T16:00:00Z') };
    expect(time({ ...autumn, sold_on: '2026-10-31', time_slot: '18:30' }, new Date('2026-11-10T18:00:00Z'))).toBe('2026-10-31 18:30:00');
    expect(time({ ...autumn, sold_on: '2026-11-01', time_slot: '09:00' }, new Date('2026-11-10T18:00:00Z'))).toBe('2026-11-01 09:00:00');
    // Sold "today at 6:30 PM", and it is noon: written as noon.
    expect(time({ sold_on: '2026-12-23', time_slot: '18:30' }, now)).toBe('2026-12-23 12:00:00');
    // Dated the day of the booking, before the booking was made (10 AM): written as 10 AM.
    expect(time({ sold_on: '2026-12-15', time_slot: '09:00' }, now)).toBe('2026-12-15 10:00:00');
  });

  test('the Data Manager file writes each time with its own offset, right on both sides of both clock changes', () => {
    const at = (over: Partial<SoldRow>, made: Date) => dataManagerFile([sale({ touches: [], ...over })], { now: made }).csv.split('\r\n')[1].split(',')[1];
    const spring = new Date('2026-03-20T18:00:00Z');
    const march = { booked_at: new Date('2026-03-01T16:00:00Z') };
    // The evening before the clocks go forward is still six hours behind; the morning after, five.
    expect(at({ ...march, sold_on: '2026-03-07', time_slot: '18:30' }, spring)).toBe('2026-03-07T18:30:00-06:00');
    expect(at({ ...march, sold_on: '2026-03-08', time_slot: '09:00' }, spring)).toBe('2026-03-08T09:00:00-05:00');
    const fall = new Date('2026-11-10T18:00:00Z');
    const autumn = { booked_at: new Date('2026-10-20T16:00:00Z') };
    expect(at({ ...autumn, sold_on: '2026-10-31', time_slot: '18:30' }, fall)).toBe('2026-10-31T18:30:00-05:00');
    expect(at({ ...autumn, sold_on: '2026-11-01', time_slot: '09:00' }, fall)).toBe('2026-11-01T09:00:00-06:00');
    // A summer sale and a winter sale in one file: each row says its own.
    const both = dataManagerFile(
      [
        sale({ reservation_id: 601, sold_on: '2026-10-30', time_slot: '14:30', booked_at: autumn.booked_at, touches: [] }),
        sale({ reservation_id: 602, sold_on: '2026-11-02', time_slot: '14:30', booked_at: autumn.booked_at, touches: [] }),
      ],
      { now: fall }
    );
    expect(both.csv.split('\r\n').slice(1, 3).map((line) => line.split(',')[1])).toEqual(['2026-10-30T14:30:00-05:00', '2026-11-02T14:30:00-06:00']);
    // The cap and the floor hold here too: sold "today at 6:30 PM" at noon is noon, and never before the booking.
    expect(at({ sold_on: '2026-12-23', time_slot: '18:30' }, now)).toBe('2026-12-23T12:00:00-06:00');
    expect(at({ sold_on: '2026-12-15', time_slot: '09:00' }, now)).toBe('2026-12-15T10:00:00-06:00');

    // Read by a machine that is told nothing about time zones, every time in
    // the file is the moment of the sale. The Google Ads file's time for the
    // same sale is the same wall clock, with the zone named once in its first line.
    for (const [sold_on, time_slot] of [['2026-03-07', '18:30'], ['2026-03-08', '09:00'], ['2026-07-04', '14:30'], ['2026-10-31', '18:30'], ['2026-11-01', '09:00'], ['2026-12-19', '14:30']]) {
      const made = new Date('2026-12-23T18:00:00Z');
      const row = sale({ sold_on, time_slot, booked_at: new Date('2026-03-01T16:00:00Z'), click_ids: {}, touches: [] });
      const written = dataManagerFile([row], { now: made }).csv.split('\r\n')[1].split(',')[1];
      expect(new Date(written).getTime(), written).toBe(chicagoTime(sold_on, time_slot).getTime());
      const ads = googleAdsFile([{ ...row, click_ids: { gclid: GCLID }, touches: [{ gclid: GCLID, at: '2026-12-10T03:00:00.000Z' }] }], { now: made });
      expect(ads.csv.split('\r\n')[0]).toBe('Parameters:TimeZone=America/Chicago');
      expect(ads.csv.split('\r\n')[2].split(',')[2]).toBe(`${sold_on} ${time_slot}:00`);
      expect(written.slice(0, 19)).toBe(`${sold_on}T${time_slot}:00`);
    }
  });

  test('the reasons sales are not in a file are put in words, each with its count', () => {
    // The two files of the test above: every reason at once.
    expect(leftOutReasons(googleAdsFile(sales, { now }), 'google-ads')).toEqual([
      'broken click id (1)',
      'ad click over 90 days old (1)',
      'no Google click id (2)',
      'not a showroom sale to report (1)',
    ]);
    // The Data Manager file takes a sale by email or phone as well, so its word for "no way to match" says so.
    expect(leftOutReasons(dataManagerFile(sales, { now }), 'data-manager')).toEqual(['broken click id (1)', 'not a showroom sale to report (1)']);
    const nothingToMatch = dataManagerFile([sale({ email: '', phone: null, click_ids: {}, touches: [] }), sale({ email: '', phone: null, click_ids: {}, touches: [] })], { now });
    expect(leftOutReasons(nothingToMatch, 'data-manager')).toEqual(['no click id, email or phone (2)']);
    // A reason that does not apply is not mentioned, and a file that holds every sale has none.
    expect(leftOutReasons(googleAdsFile([sale({ touches: [{ gclid: GCLID, at: '2026-08-01T00:00:00.000Z' }] })], { now }), 'google-ads')).toEqual(['ad click over 90 days old (1)']);
    expect(leftOutReasons(googleAdsFile([sale()], { now }), 'google-ads')).toEqual([]);
    expect(leftOutReasons(dataManagerFile([], { now }), 'data-manager')).toEqual([]);
    // The count on the button is of the first two reasons, the ones that mean something was wrong with a click.
    const file = googleAdsFile(sales, { now });
    expect(leftOutCount(file)).toBe(file.leftOut.badClickId + file.leftOut.clickTooOld);
    // The sample screen's two buttons.
    const sample = sampleSold(now);
    expect(leftOutReasons(googleAdsFile(sample, { now }), 'google-ads')).toEqual(['broken click id (1)', 'no Google click id (1)']);
    expect(leftOutReasons(dataManagerFile(sample, { now }), 'data-manager')).toEqual(['broken click id (1)']);
  });

  test('the conversion name comes from the setting, and can never break the file', () => {
    expect(DEFAULT_CONVERSION_NAME).toBe('Showroom sale');
    expect(conversionName(undefined)).toBe('Showroom sale');
    expect(conversionName(null)).toBe('Showroom sale');
    expect(conversionName('   ')).toBe('Showroom sale');
    expect(conversionName(' In-store sale (Elmhurst) ')).toBe('In-store sale (Elmhurst)');
    for (const unsafe of ['=cmd', '+x', '-x', '@x', 'two\nlines', 'tab\there', 'x'.repeat(101)]) {
      expect(conversionName(unsafe), JSON.stringify(unsafe)).toBe('Showroom sale');
    }
    // A comma or a quote in the name is kept, wrapped the way a CSV file wraps it.
    const named = googleAdsFile([sale()], { now, conversionName: 'Sale, "Elmhurst"' });
    expect(named.csv.split('\r\n')[2]).toBe(`${GCLID},"Sale, ""Elmhurst""",2026-12-19 14:30:00,2149.00,USD,sale-501`);
  });

  test('the sample sales give one row to the Google Ads file and two to the Data Manager file, whatever the date', () => {
    for (const at of [new Date('2026-12-23T18:00:00Z'), new Date('2027-03-08T07:30:00Z'), new Date('2027-11-07T06:30:00Z'), new Date()]) {
      const sample = sampleSold(at);
      const ads = googleAdsFile(sample, { now: at });
      expect(ads.rows, at.toISOString()).toBe(1);
      expect(ads.leftOut).toEqual({ notEligible: 0, noClickId: 1, badClickId: 1, clickTooOld: 0 });
      expect(dataManagerFile(sample, { now: at }).rows).toBe(2);
    }
  });
});

// ── The SQL, against a real Postgres ────────────────────────────────────────

/** What is saved about a visitor when they book: one who may be reported, unless `over` says otherwise. */
function contextFor(id: number, over: Partial<TrackingContextInput> = {}): TrackingContextInput {
  return {
    kind: 'booking',
    ref: String(id),
    event_id: `booking-test-${id}`,
    opted_out: false,
    internal: false,
    ga_client_id: '1234567890.1765000000',
    ga_session_id: null,
    fbp: 'fb.1.1765000000000.123456789',
    fbc: null,
    click_ids: {},
    channel_group: 'Direct',
    channel: null,
    utm_source: null,
    utm_medium: null,
    utm_campaign: null,
    utm_content: null,
    utm_term: null,
    utm_id: null,
    campaign_id: null,
    adset_id: null,
    ad_id: null,
    referrer: null,
    landing: null,
    touches: [],
    page: '/appointment',
    device: 'phone',
    region: 'US-IL',
    value_cents: null,
    ...over,
  };
}

test.describe('the bookings in the database', () => {
  // One database for the group, and the tests in order: later ones build on the rows of earlier ones.
  test.describe.configure({ mode: 'serial' });

  let db: TestDb;
  test.beforeAll(async () => {
    db = await makeTestDb();
  });
  test.afterAll(async () => {
    await db.close();
  });

  async function addBooking(b: { name: string; email: string; phone?: string; date: string | null; slot: string | null; created: string; source?: string }): Promise<number> {
    const rows = await db.q<{ id: string }>`
      insert into reservations (name, email, phone, preferred_date, time_slot, source, location, created_at)
      values (${b.name}, ${b.email}, ${b.phone ?? null}, ${b.date}, ${b.slot}, ${b.source ?? 'reserve-elmhurst'}, 'elmhurst', ${b.created})
      returning id
    `;
    return Number(rows[0].id);
  }

  /** A paid online order. Shipping is $99 and tax $10 unless given, and the total is what they add up to. */
  async function addOrder(o: { number: string; email: string | null; paidAt: string; subtotal: number; discount?: number; shipping?: number; tax?: number }): Promise<void> {
    const discount = o.discount ?? 0;
    const shipping = o.shipping ?? 9900;
    const tax = o.tax ?? 1000;
    await db.q`
      insert into web_orders (stripe_session_id, order_number, paid_at, fulfillment, email, currency,
                              subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents)
      values (${`cs_${o.number}`}, ${o.number}, ${o.paidAt}, 'ship', ${o.email}, 'USD',
              ${o.subtotal}, ${discount}, ${shipping}, ${tax}, ${o.subtotal - discount + shipping + tax})
    `;
  }

  const outcomeRow = async (id: number) =>
    (
      await db.q<{ outcome: string; sale_cents: number | null; sold_on: string | null; paid_via: string | null; web_order_number: string | null; reported_cents: number | null; outcome_at: Date; updated_at: Date }>`
        select outcome, sale_cents, to_char(sold_on, 'YYYY-MM-DD') as sold_on, paid_via, web_order_number,
               reported_cents, outcome_at, updated_at
          from booking_outcomes where reservation_id = ${id}
      `
    )[0];

  const plain = { saleCents: null, soldOn: null, paidVia: null, webOrderNumber: null };
  let ana = 0;
  let ben = 0;
  let cy = 0;
  let di = 0;

  test('the list shows the latest visit first, with where each booking came from and an online order by the same person', async () => {
    ana = await addBooking({ name: 'Ana Alvarez', email: 'ana@example.com', phone: '+16305550101', date: '2026-12-21', slot: '10:00', created: '2026-12-10T15:00:00Z', source: 'sale-booking' });
    ben = await addBooking({ name: 'Ben Brooks', email: 'ben@example.com', date: '2026-12-21', slot: '14:30', created: '2026-12-11T15:00:00Z' });
    cy = await addBooking({ name: 'Cy Cole', email: 'cy@example.com', date: '2026-12-23', slot: '09:00', created: '2026-12-12T15:00:00Z' });
    di = await addBooking({ name: 'Di Diaz', email: 'di@example.com', date: null, slot: null, created: '2026-12-01T15:00:00Z' });

    const touches = [
      { utm_source: 'instagram', utm_medium: 'paid_social', fbclid: 'fb-click-1', landing: '/products/dream', at: '2026-12-02T01:00:00.000Z' },
      { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'winter-sale', utm_term: 'mattress store', gclid: 'g-click-1', landing: '/sale-booking', at: '2026-12-10T14:50:00.000Z' },
    ];
    expect(
      await insertContext(db.q, contextFor(ana, {
        channel_group: 'Paid Search',
        channel: 'Google ad',
        utm_source: 'google',
        utm_medium: 'cpc',
        utm_campaign: 'winter-sale',
        utm_term: 'mattress store',
        page: '/sale-booking',
        click_ids: { gclid: 'g-click-1', fbclid: 'fb-click-1' },
        touches,
      }))
    ).toBe(true);
    expect(await insertContext(db.q, contextFor(cy, { internal: true }))).toBe(true);
    // A checkout that happens to carry the same number as a booking's id is not that booking's record.
    expect(await insertContext(db.q, { ...contextFor(ben, { event_id: 'checkout-x', opted_out: true }), kind: 'checkout' })).toBe(true);

    // Ana: an order before she booked (no), one after (yes), and a later one (not the first).
    await addOrder({ number: 'BB-EARLY', email: 'ana@example.com', paidAt: '2026-12-09T12:00:00Z', subtotal: 50000 });
    await addOrder({ number: 'BB-AFTER', email: 'ANA@Example.com', paidAt: '2026-12-22T19:00:00Z', subtotal: 149900, discount: 10000 });
    await addOrder({ number: 'BB-LATER', email: 'ana@example.com', paidAt: '2026-12-28T19:00:00Z', subtotal: 20000 });
    // Ben: an order 94 days after he booked. Too late to be the same purchase.
    await addOrder({ number: 'BB-SPRING', email: 'ben@example.com', paidAt: '2027-03-15T15:00:00Z', subtotal: 99900 });
    // Somebody else, and an order with no address at all.
    await addOrder({ number: 'BB-OTHER', email: 'zed@example.com', paidAt: '2026-12-22T19:00:00Z', subtotal: 99900 });
    await addOrder({ number: 'BB-NOEMAIL', email: null, paidAt: '2026-12-22T19:00:00Z', subtotal: 99900 });

    const rows = await listBookings(db.q, { limit: 50, offset: 0 });
    expect(rows.map((r) => r.name)).toEqual(['Cy Cole', 'Ben Brooks', 'Ana Alvarez', 'Di Diaz']);

    const row = rows[2];
    // Ids as numbers, days as text, moments as dates: what the page relies on.
    expect(row).toEqual({
      id: ana,
      name: 'Ana Alvarez',
      visit_date: '2026-12-21',
      time_slot: '10:00',
      source: 'sale-booking',
      created_at: new Date('2026-12-10T15:00:00Z'),
      has_context: true,
      opted_out: false,
      internal: false,
      channel_group: 'Paid Search',
      channel: 'Google ad',
      utm_campaign: 'winter-sale',
      utm_term: 'mattress store',
      page: '/sale-booking',
      touches,
      outcome: null,
      sale_cents: null,
      sold_on: null,
      paid_via: null,
      web_order_number: null,
      reported_cents: null,
      outcome_at: null,
      updated_at: null,
      linked_order: { order_number: 'BB-AFTER', paid_at: new Date('2026-12-22T19:00:00Z'), goods_cents: 139900 },
    });

    // Ben has no saved record (the checkout row is not his), and no order close enough.
    expect(rows[1]).toMatchObject({ id: ben, has_context: false, opted_out: null, internal: null, channel_group: null, touches: null, linked_order: null });
    expect(rows[0]).toMatchObject({ id: cy, has_context: true, internal: true, linked_order: null });
    expect(rows[3]).toMatchObject({ id: di, visit_date: null, time_slot: null, linked_order: null });
  });

  test('an order counts from the moment after booking to 90 days on, and not a second later', async () => {
    const id = await addBooking({ name: 'Edge Case', email: 'edge@example.com', date: '2026-11-02', slot: '09:00', created: '2026-09-01T12:00:00Z' });
    // Paid in the very second of the booking: that is not "after".
    await addOrder({ number: 'BB-SAME', email: 'edge@example.com', paidAt: '2026-09-01T12:00:00Z', subtotal: 1000 });
    expect((await linkedOrders(db.q, [id])).get(id)).toBeUndefined();
    // One second past the 90 days.
    await addOrder({ number: 'BB-91', email: 'edge@example.com', paidAt: '2026-11-30T12:00:01Z', subtotal: 1000 });
    expect((await linkedOrders(db.q, [id])).get(id)).toBeUndefined();
    // On the last second of the 90 days.
    await addOrder({ number: 'BB-90', email: 'edge@example.com', paidAt: '2026-11-30T12:00:00Z', subtotal: 1000 });
    expect((await linkedOrders(db.q, [id])).get(id)?.order_number).toBe('BB-90');

    expect(await linkedOrders(db.q, [])).toEqual(new Map());
    expect(await linkedOrders(db.q, [987654])).toEqual(new Map());
    const several = await linkedOrders(db.q, [ana, ben, id]);
    expect([...several.keys()].sort()).toEqual([ana, id].sort());
  });

  test('the list is cut into pages, and can show only visits that still need an outcome', async () => {
    expect(await countBookings(db.q)).toBe(5);
    const firstTwo = await listBookings(db.q, { limit: 2, offset: 0 });
    const nextTwo = await listBookings(db.q, { limit: 2, offset: 2 });
    const last = await listBookings(db.q, { limit: 2, offset: 4 });
    expect([...firstTwo, ...nextTwo, ...last].map((r) => r.name)).toEqual(['Cy Cole', 'Ben Brooks', 'Ana Alvarez', 'Edge Case', 'Di Diaz']);
    expect(await listBookings(db.q, { limit: 2, offset: 10 })).toEqual([]);

    // On the 21st: Cy's visit (the 23rd) is still to come, Di has no date.
    const waiting = { waiting: true, today: '2026-12-21' };
    expect((await listBookings(db.q, { limit: 50, offset: 0, ...waiting })).map((r) => r.name)).toEqual(['Ben Brooks', 'Ana Alvarez', 'Edge Case']);
    expect(await countBookings(db.q, waiting)).toBe(3);
    expect(await countBookings(db.q, { waiting: true, today: '2026-12-23' })).toBe(4);
    // Without a date to compare with, the filter is simply off.
    expect(await countBookings(db.q, { waiting: true })).toBe(5);
  });

  test('recording an outcome is one row per booking, whatever is pressed and however often', async () => {
    const saved = await setOutcome(db.q, { reservationId: ben, outcome: 'showed', ...plain });
    expect(saved).toMatchObject({ reservation_id: ben, outcome: 'showed', sale_cents: null, sold_on: null, paid_via: null, web_order_number: null, reported_cents: null });
    expect(saved?.outcome_at).toBeInstanceOf(Date);
    expect(saved?.updated_at).toBeInstanceOf(Date);

    // As if it had been recorded three days ago.
    await db.q`update booking_outcomes set outcome_at = now() - interval '3 days', updated_at = now() - interval '3 days' where reservation_id = ${ben}`;
    const before = await outcomeRow(ben);

    // The same press again: the same row.
    await setOutcome(db.q, { reservationId: ben, outcome: 'showed', ...plain });
    expect(await outcomeRow(ben)).toMatchObject({ outcome: 'showed', sale_cents: null, reported_cents: null, outcome_at: before.outcome_at });

    // Changed to a sale.
    const sold = await setOutcome(db.q, { reservationId: ben, outcome: 'sold', saleCents: 214900, soldOn: '2026-12-21', paidVia: 'showroom', webOrderNumber: null });
    expect(sold).toMatchObject({ reservation_id: ben, outcome: 'sold', sale_cents: 214900, sold_on: '2026-12-21', paid_via: 'showroom', web_order_number: null, reported_cents: null });
    // When the first outcome was recorded never moves; the last change does.
    expect(sold?.outcome_at).toEqual(before.outcome_at);
    expect(sold!.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());

    // Paid on the website after all, with the order it was paid by.
    expect(await setOutcome(db.q, { reservationId: ben, outcome: 'sold', saleCents: 139900, soldOn: '2026-12-22', paidVia: 'website', webOrderNumber: 'BB-AFTER' })).toMatchObject({
      sale_cents: 139900, sold_on: '2026-12-22', paid_via: 'website', web_order_number: 'BB-AFTER',
    });

    // Changed to a no-show: nothing of the sale is left behind, even if the caller passes it.
    await setOutcome(db.q, { reservationId: ben, outcome: 'no_show', saleCents: 5000, soldOn: '2026-12-01', paidVia: 'showroom', webOrderNumber: 'BB-X' });
    expect(await outcomeRow(ben)).toMatchObject({ outcome: 'no_show', sale_cents: null, sold_on: null, paid_via: null, web_order_number: null, outcome_at: before.outcome_at });

    // The list shows it, and "needs an outcome" no longer does.
    const listed = (await listBookings(db.q, { limit: 50, offset: 0 })).find((r) => r.id === ben);
    expect(listed).toMatchObject({ outcome: 'no_show', sale_cents: null, reported_cents: null });
    expect(listed?.outcome_at).toEqual(before.outcome_at);
    expect((await listBookings(db.q, { limit: 50, offset: 0, waiting: true, today: '2026-12-21' })).map((r) => r.name)).toEqual(['Ana Alvarez', 'Edge Case']);

    const count = await db.q<{ n: number }>`select count(*)::int as n from booking_outcomes`;
    expect(count[0].n).toBe(1);
  });

  test('six presses arriving together leave one row, and a booking that does not exist gets none', async () => {
    const press = () => setOutcome(db.q, { reservationId: ana, outcome: 'sold', saleCents: 214900, soldOn: '2026-12-21', paidVia: 'showroom', webOrderNumber: null });
    const results = await Promise.all(Array.from({ length: 6 }, press));
    for (const r of results) expect(r).toMatchObject({ reservation_id: ana, outcome: 'sold', sale_cents: 214900 });
    const rows = await db.q<{ n: number }>`select count(*)::int as n from booking_outcomes where reservation_id = ${ana}`;
    expect(rows[0].n).toBe(1);

    expect(await setOutcome(db.q, { reservationId: 987654, outcome: 'showed', ...plain })).toBeNull();
    const all = await db.q<{ n: number }>`select count(*)::int as n from booking_outcomes`;
    expect(all[0].n).toBe(2);
  });

  test('one booking, with its contact details and outcome, as a report needs it', async () => {
    expect(await getBooking(db.q, ana)).toEqual({
      booking: {
        id: ana,
        name: 'Ana Alvarez',
        email: 'ana@example.com',
        phone: '+16305550101',
        visit_date: '2026-12-21',
        time_slot: '10:00',
        created_at: new Date('2026-12-10T15:00:00Z'),
      },
      outcome: {
        outcome: 'sold',
        sale_cents: 214900,
        sold_on: '2026-12-21',
        paid_via: 'showroom',
        web_order_number: null,
        reported_cents: null,
        outcome_at: expect.any(Date),
        updated_at: expect.any(Date),
      },
    });
    expect(await getBooking(db.q, di)).toMatchObject({ booking: { id: di, phone: null, visit_date: null, time_slot: null }, outcome: null });
    expect(await getBooking(db.q, 987654)).toBeNull();
  });

  test('the amount that went out is written once, and later presses change our record only', async () => {
    const context = await selectContext(db.q, 'booking', String(ana));
    const facts = async (): Promise<ReportFacts> => {
      const record = (await getBooking(db.q, ana))!;
      const reportInLog = (await saleAcceptedAt(db.q, ana)) !== null;
      return { switchOn: true, production: true, gaReady: true, metaReady: true, booking: record.booking, context, outcome: record.outcome, reportInLog, now: new Date() };
    };
    // Straight from the database, the plan is the full report.
    const plan = planReport(await facts());
    expect(plan.sends.map((s) => s.event)).toEqual(['qualify_lead', 'close_convert_lead', 'store_purchase']);
    expect(plan.saleCents).toBe(214900);

    expect(await markReported(db.q, ana, 214900)).toBe(true);
    await db.q`update booking_outcomes set updated_at = '2026-12-21T23:00:00Z' where reservation_id = ${ana}`;
    const reported = await outcomeRow(ana);
    expect(reported.reported_cents).toBe(214900);

    // A second mark, with another amount, changes nothing.
    expect(await markReported(db.q, ana, 999)).toBe(false);
    expect((await outcomeRow(ana)).reported_cents).toBe(214900);

    // Nothing was really sent in this test, so the log of sends holds no report
    // to vouch for: the booking is closed, whatever is pressed.
    expect(await saleAcceptedAt(db.q, ana)).toBeNull();
    expect(planReport(await facts()).stopped).toBe('already_reported');

    // Staff correct the amount and where it was paid: our record follows.
    const corrected = await setOutcome(db.q, { reservationId: ana, outcome: 'sold', saleCents: 189900, soldOn: '2026-12-22', paidVia: 'website', webOrderNumber: 'BB-AFTER' });
    expect(corrected).toMatchObject({ outcome: 'sold', sale_cents: 189900, sold_on: '2026-12-22', paid_via: 'website', web_order_number: 'BB-AFTER' });
    // What was reported, and when, does not.
    expect(corrected?.reported_cents).toBe(214900);
    expect(corrected?.updated_at).toEqual(new Date('2026-12-21T23:00:00Z'));
    expect(corrected?.outcome_at).toEqual(reported.outcome_at);
    expect(planReport(await facts()).stopped).toBe('already_reported');

    // Even "cancelled" leaves the reported amount standing.
    await setOutcome(db.q, { reservationId: ana, outcome: 'cancelled', ...plain });
    expect(await outcomeRow(ana)).toMatchObject({ outcome: 'cancelled', sale_cents: null, reported_cents: 214900, updated_at: new Date('2026-12-21T23:00:00Z') });
    expect(planReport(await facts()).stopped).toBe('already_reported');

    // A booking with no outcome has nothing to mark.
    expect(await markReported(db.q, di, 100)).toBe(false);
    expect(await markReported(db.q, 987654, 100)).toBe(false);
  });

  test('the files get showroom sales only: not website sales, opted-out visitors, staff bookings or bookings with no saved record', async () => {
    let n = 0;
    const sold = async (name: string, soldOn: string, opts: { paidVia?: 'showroom' | 'website'; context?: Partial<TrackingContextInput> | null; outcome?: 'sold' | 'showed'; cents?: number } = {}) => {
      n += 1;
      const id = await addBooking({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@example.com`, phone: '+16305550142', date: addDays('2026-06-01', n), slot: '14:30', created: '2026-11-20T16:00:00Z' });
      if (opts.context !== null) await insertContext(db.q, contextFor(id, opts.context ?? {}));
      if (opts.outcome === 'showed') await setOutcome(db.q, { reservationId: id, outcome: 'showed', ...plain });
      else await setOutcome(db.q, { reservationId: id, outcome: 'sold', saleCents: opts.cents ?? 100000, soldOn, paidVia: opts.paidVia ?? 'showroom', webOrderNumber: null });
      return id;
    };
    const touches = [{ gclid: 'g-click-9', at: '2026-12-10T03:00:00.000Z' }];
    const good = await sold('Good Sale', '2026-12-19', { cents: 214900, context: { click_ids: { gclid: 'g-click-9' }, touches } });
    await sold('Web Sale', '2026-12-19', { paidVia: 'website' });
    await sold('Opted Out', '2026-12-19', { context: { opted_out: true } });
    await sold('Staff Test', '2026-12-19', { context: { internal: true } });
    await sold('No Record', '2026-12-19', { context: null });
    await sold('Only Showed', '2026-12-19', { outcome: 'showed' });
    await sold('Day Before', '2026-11-30');
    const first = await sold('First Day', '2026-12-01');
    const last = await sold('Last Day', '2026-12-23');
    await sold('Day After', '2026-12-24');

    const rows = await soldForExport(db.q, { from: '2026-12-01', to: '2026-12-23' });
    expect(rows.map((r) => r.reservation_id)).toEqual([first, good, last]);
    expect(rows[1]).toEqual({
      reservation_id: good,
      sale_cents: 214900,
      sold_on: '2026-12-19',
      paid_via: 'showroom',
      time_slot: '14:30',
      booked_at: new Date('2026-11-20T16:00:00Z'),
      email: 'good.sale@example.com',
      phone: '+16305550142',
      opted_out: false,
      internal: false,
      click_ids: { gclid: 'g-click-9' },
      touches,
    });
    // Ana's sale was reported, then changed to cancelled: not a sale any more.
    expect(rows.some((r) => r.reservation_id === ana)).toBe(false);

    // Straight into the files.
    const now = new Date('2026-12-23T18:00:00Z');
    const ads = googleAdsFile(rows, { now });
    expect(ads.csv.split('\r\n').slice(2)).toEqual([`g-click-9,Showroom sale,2026-12-19 14:30:00,2149.00,USD,sale-${good}`, '']);
    expect(ads.leftOut).toEqual({ notEligible: 0, noClickId: 2, badClickId: 0, clickTooOld: 0 });
    expect(dataManagerFile(rows, { now }).rows).toBe(3);

    expect(await soldForExport(db.q, { from: '2027-01-01', to: '2027-01-31' })).toEqual([]);
  });

  test('an online order that was refunded in full does not count as bought online, and a part refund takes off only the goods\' share', async () => {
    const id = await addBooking({ name: 'Rae Refund', email: 'rae@example.com', date: '2026-10-05', slot: '09:00', created: '2026-10-01T12:00:00Z' });
    // Goods $900 (total $1,009 with shipping and tax), then goods $500 (total $609).
    await addOrder({ number: 'BB-BACK', email: 'rae@example.com', paidAt: '2026-10-02T12:00:00Z', subtotal: 100000, discount: 10000 });
    await addOrder({ number: 'BB-KEPT', email: 'rae@example.com', paidAt: '2026-10-03T12:00:00Z', subtotal: 50000 });
    const refund = (refundId: string, order: string, cents: number, status: string) => db.q`
      insert into web_order_refunds (stripe_refund_id, stripe_session_id, amount_cents, status, refunded_at)
      values (${refundId}, ${`cs_${order}`}, ${cents}, ${status}, '2026-10-04T12:00:00Z')
    `;
    const linked = async () => (await linkedOrders(db.q, [id])).get(id);

    expect(await linked()).toMatchObject({ order_number: 'BB-BACK', goods_cents: 90000 });
    // A refund that failed or was called off is no refund.
    await refund('re_failed', 'BB-BACK', 90000, 'failed');
    await refund('re_canceled', 'BB-BACK', 90000, 'canceled');
    expect(await linked()).toMatchObject({ order_number: 'BB-BACK', goods_cents: 90000 });
    // Part of the money back: still bought online, for what was kept. $300 of
    // the $1,009 paid went back, so the same share of the $900 of goods did:
    // $267.59. The rest of the $300 was tax and shipping, never counted as sales.
    await refund('re_part', 'BB-BACK', 30000, 'succeeded');
    expect(await linked()).toEqual({ order_number: 'BB-BACK', paid_at: new Date('2026-10-02T12:00:00Z'), goods_cents: 63241 });
    // More back than the goods cost, though not all that was paid ($1,000 of
    // $1,009): still an online purchase, and a little of the goods is still kept.
    await refund('re_more', 'BB-BACK', 70000, 'succeeded');
    expect(await linked()).toEqual({ order_number: 'BB-BACK', paid_at: new Date('2026-10-02T12:00:00Z'), goods_cents: 803 });
    // The rest back as well, that refund still on its way: not a purchase any more. The next order takes its place.
    await refund('re_rest', 'BB-BACK', 900, 'pending');
    expect(await linked()).toEqual({ order_number: 'BB-KEPT', paid_at: new Date('2026-10-03T12:00:00Z'), goods_cents: 50000 });
    // That one refunded in full too: nothing was bought online, and the list says the same.
    await refund('re_all', 'BB-KEPT', 60900, 'succeeded');
    expect(await linked()).toBeUndefined();
    expect((await listBookings(db.q, { limit: 50, offset: 0 })).find((r) => r.id === id)).toMatchObject({ name: 'Rae Refund', linked_order: null });
    // Somebody else's order is untouched by all this.
    expect((await linkedOrders(db.q, [ana])).get(ana)).toMatchObject({ order_number: 'BB-AFTER', goods_cents: 139900 });
  });

  test('the bookings screen and the overview keep the same goods after a refund, for the same order', async () => {
    // Each guest books, then orders online, then gets some money back.
    const cases = [
      // Goods $1,000 and tax $80, half of it all refunded: half the goods are kept.
      { name: 'Half Back', subtotal: 100000, shipping: 0, tax: 8000, refunded: 54000, kept: 50000 },
      // Goods $100, shipping $50, tax $10, and $105 back. That is more than the
      // goods cost, yet not everything: $34.37 of goods is kept, and the order
      // still counts as bought online.
      { name: 'Most Back', subtotal: 10000, shipping: 5000, tax: 1000, refunded: 10500, kept: 3437 },
      // To the cent short of everything: still an order, with next to nothing kept.
      { name: 'All But A Cent', subtotal: 10000, shipping: 5000, tax: 1000, refunded: 15999, kept: 1 },
      // Nothing back.
      { name: 'None Back', subtotal: 10000, shipping: 5000, tax: 1000, refunded: 0, kept: 10000 },
    ];
    for (const [i, c] of cases.entries()) {
      const email = `${c.name.toLowerCase().replace(/\W+/g, '.')}@example.com`;
      const id = await addBooking({ name: c.name, email, date: addDays('2026-08-01', i), slot: '09:00', created: '2026-07-20T12:00:00Z' });
      const number = `BB-SHARE-${i}`;
      await addOrder({ number, email, paidAt: '2026-07-25T12:00:00Z', subtotal: c.subtotal, shipping: c.shipping, tax: c.tax });
      if (c.refunded) {
        await db.q`
          insert into web_order_refunds (stripe_refund_id, stripe_session_id, amount_cents, status, refunded_at)
          values (${`re_share_${i}`}, ${`cs_${number}`}, ${c.refunded}, 'succeeded', '2026-07-28T12:00:00Z')
        `;
      }
      const order = (await linkedOrders(db.q, [id])).get(id);
      // The order is there: it is what starts the "Paid" control on "On the website".
      expect(order, c.name).toMatchObject({ order_number: number, goods_cents: c.kept });
      // The overview's own rule, given the same order, says the same amount.
      const total = c.subtotal + c.shipping + c.tax;
      expect(onlineSaleCents({ subtotal_cents: c.subtotal, discount_cents: 0, refunded_cents: c.refunded, total_cents: total }), c.name).toBe(order!.goods_cents);
      expect((await listBookings(db.q, { limit: 100, offset: 0 })).find((r) => r.id === id)?.linked_order, c.name).toEqual(order);
    }

    // Refunded in full, to the cent: passed over, and only then.
    const email = 'all.back@example.com';
    const id = await addBooking({ name: 'All Back', email, date: '2026-08-20', slot: '09:00', created: '2026-07-20T12:00:00Z' });
    await addOrder({ number: 'BB-SHARE-ALL', email, paidAt: '2026-07-25T12:00:00Z', subtotal: 10000, shipping: 5000, tax: 1000 });
    await db.q`
      insert into web_order_refunds (stripe_refund_id, stripe_session_id, amount_cents, status, refunded_at)
      values ('re_share_all', 'cs_BB-SHARE-ALL', 16000, 'succeeded', '2026-07-28T12:00:00Z')
    `;
    expect((await linkedOrders(db.q, [id])).get(id)).toBeUndefined();
    // An order a promo code made free was never paid for, so it cannot be "refunded in full": it stays an order.
    const free = await addBooking({ name: 'Free Order', email: 'free@example.com', date: '2026-08-21', slot: '09:00', created: '2026-07-20T12:00:00Z' });
    await addOrder({ number: 'BB-SHARE-FREE', email: 'free@example.com', paidAt: '2026-07-25T12:00:00Z', subtotal: 10000, discount: 10000, shipping: 0, tax: 0 });
    expect((await linkedOrders(db.q, [free])).get(free)).toMatchObject({ order_number: 'BB-SHARE-FREE', goods_cents: 0 });
  });

  test('an erased person\'s booking does not come back on "Needs an outcome"', async () => {
    const waiting = { waiting: true, today: '2026-12-31' };
    const names = async () => (await listBookings(db.q, { limit: 200, offset: 0, ...waiting })).map((r) => r.name);
    const before = await names();
    const countBefore = await countBookings(db.q, waiting);
    expect(countBefore).toBe(before.length);

    // Three guests came on the 28th. Staff recorded each visit.
    const erased = await addBooking({ name: 'Erin Erased', email: 'Erin@Example.com', date: '2026-12-28', slot: '10:00', created: '2026-12-20T15:00:00Z' });
    const optedOut = await addBooking({ name: 'Otto Optout', email: 'otto@example.com', date: '2026-12-28', slot: '11:00', created: '2026-12-20T15:00:00Z' });
    const plainGuest = await addBooking({ name: 'Paula Plain', email: 'paula@example.com', date: '2026-12-28', slot: '12:00', created: '2026-12-20T15:00:00Z' });
    await insertContext(db.q, contextFor(erased, { channel_group: 'Paid Search', channel: 'Google ad', click_ids: { gclid: 'g-click-erin' } }));
    // Otto opted out by himself: no ids, but the page and the channel are on his record.
    await insertContext(db.q, contextFor(optedOut, { opted_out: true, event_id: null, ga_client_id: null, fbp: null }));
    for (const id of [erased, optedOut, plainGuest]) await setOutcome(db.q, { reservationId: id, outcome: 'showed', ...plain });
    expect(await names()).toEqual(before);

    // Erin asks to be forgotten. The script takes her saved origin and what
    // staff recorded, and leaves its marker.
    const found = await findPerson(db.q, 'erin@example.com');
    expect(found.bookingRefs).toEqual([String(erased)]);
    expect(await eraseTracking(db.q, found)).toMatchObject({ contexts: 1, outcomes: 1, markers: 1 });
    // The other two lose their outcome some other way (say it was recorded on the wrong guest).
    await db.q`delete from booking_outcomes where reservation_id = any(${[optedOut, plainGuest]}::bigint[])`;

    // Those two need an outcome again. Erin does not: nobody is asked to
    // write down a second time what she asked us to forget.
    expect(await names()).toEqual(['Paula Plain', 'Otto Optout', ...before]);
    expect(await countBookings(db.q, waiting)).toBe(countBefore + 2);
    // The page links are counted from the very rows the list shows.
    expect((await listBookings(db.q, { limit: 200, offset: 0, ...waiting })).length).toBe(await countBookings(db.q, waiting));

    // On the full list she is still there, like any booking, with nothing said of where she came from.
    const all = await listBookings(db.q, { limit: 200, offset: 0 });
    expect(all.find((r) => r.id === erased)).toMatchObject({
      name: 'Erin Erased', has_context: true, opted_out: true, channel_group: null, channel: null, utm_campaign: null, page: null, touches: [], outcome: null,
    });
    expect(await countBookings(db.q)).toBe(all.length);
    // If staff record an outcome for her after all, it is saved like any other.
    await setOutcome(db.q, { reservationId: erased, outcome: 'no_show', ...plain });
    expect((await listBookings(db.q, { limit: 200, offset: 0 })).find((r) => r.id === erased)).toMatchObject({ outcome: 'no_show' });
  });
});

test('before the first online order there is no orders table, and the list still works', async () => {
  const db = await makeTestDb();
  try {
    await db.exec('drop table web_order_items; drop table web_order_refunds; drop table web_orders;');
    await db.q`
      insert into reservations (name, email, preferred_date, time_slot, source, location)
      values ('Early Bird', 'early@example.com', '2026-12-21', '10:00', 'reserve-elmhurst', 'elmhurst')
    `;
    const rows = await listBookings(db.q, { limit: 50, offset: 0 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Early Bird', linked_order: null, has_context: false, outcome: null });
    // Any other failure is still a failure: a missing bookings table is not "no bookings".
    await db.exec('drop table booking_outcomes;');
    await expect(listBookings(db.q, { limit: 50, offset: 0 })).rejects.toMatchObject({ code: '42P01' });
  } finally {
    await db.close();
  }
});

test('every place that asks "was this person erased?" answers the same, row for row', async () => {
  // Its own database: one booking per kind of saved record, and nothing else.
  const db = await makeTestDb();
  try {
    // The marker as the script leaves it, then rows that differ from it in one
    // place each, then a booking with no saved record at all.
    const EMPTY: TrackingContextInput = {
      ...contextFor(0),
      event_id: null,
      opted_out: true,
      ga_client_id: null,
      fbp: null,
      channel_group: null,
      page: null,
      device: null,
      region: null,
    };
    const kinds = ['the marker', ...NOT_ERASE_MARKERS.map((over) => JSON.stringify(over)), 'no saved record'];
    const ids: number[] = [];
    for (const [i] of kinds.entries()) {
      const rows = await db.q<{ id: string }>`
        insert into reservations (name, email, preferred_date, time_slot, source, location, created_at)
        values (${`Guest ${i}`}, 'rows@example.com', '2026-12-01', ${`${String(9 + Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`},
                'reserve-elmhurst', 'elmhurst', '2026-11-20T15:00:00Z')
        returning id
      `;
      ids.push(Number(rows[0].id));
    }
    const marker = ids[0];
    const noRecord = ids.at(-1)!;
    await db.q`insert into tracking_context (kind, ref, opted_out) values ('booking', ${String(marker)}, true)`;
    for (const [i, over] of NOT_ERASE_MARKERS.entries()) await insertContext(db.q, { ...EMPTY, ref: String(ids[i + 1]), ...over });
    const others = ids.slice(1);

    // 1. The rule a report is planned by, on the row as the site reads it.
    for (const [i, id] of ids.entries()) {
      const row = await selectContext(db.q, 'booking', String(id));
      expect(row ? isEraseMarker(row) : false, kinds[i]).toBe(id === marker);
    }
    // And the row the test above takes for the marker is what the database really holds for one.
    expect(await selectContext(db.q, 'booking', String(marker))).toMatchObject(ERASE_MARKER);

    // 2. The script: every other row is tracking to remove, and the marker is neither listed nor missing.
    const found = await findPerson(db.q, 'rows@example.com');
    expect(found.contexts.map((c: { ref: string }) => Number(c.ref)).sort((a: number, b: number) => a - b)).toEqual(others.slice(0, -1));
    expect(found.unmarked).toEqual([String(noRecord)]);

    // 3. "Needs an outcome", the list and its count: every visit has happened
    // and none has an outcome, and only the erased person's is left off.
    const waiting = { waiting: true, today: '2026-12-31' };
    const listed = await listBookings(db.q, { limit: 100, offset: 0, ...waiting });
    expect(listed.map((r) => r.id).sort((a, b) => a - b)).toEqual(others);
    expect(await countBookings(db.q, waiting)).toBe(others.length);
    // The full list and its count hold all of them.
    expect(await countBookings(db.q)).toBe(ids.length);
    expect(await listBookings(db.q, { limit: 100, offset: 0 })).toHaveLength(ids.length);

    // 4. The nightly job's list of reports with no line: a "showed" is
    // recorded for every one, nothing is ever run, and again only the erased
    // person's booking is left off.
    for (const id of ids) await setOutcome(db.q, { reservationId: id, outcome: 'showed', saleCents: null, soldOn: null, paidVia: null, webOrderNumber: null });
    const unsent = await failedReports(db.q, { windowDays: REPORT_WINDOW_DAYS, unloggedDays: RETRY_UNLOGGED_DAYS, limit: 100 });
    expect(unsent.map((r) => r.reservation_id).sort((a, b) => a - b)).toEqual(others);
    expect(new Set(unsent.map((r) => `${r.platform} ${r.event} x${r.attempts}`))).toEqual(new Set(['ga4 qualify_lead x0']));
  } finally {
    await db.close();
  }
});

// ── One report, start to finish ─────────────────────────────────────────────

const ACCEPTED: SendResult = { ok: true, status: 204 };
const REFUSED: SendResult = { ok: false, status: 400, detail: 'OAuthException_190' };
const TIMED_OUT: SendResult = { ok: false, timeout: true, detail: 'timeout' };

/** A database that is down. */
const down: Q = async () => {
  throw new Error('fetch failed');
};
/** A database that drops out in the middle of a write. */
const lost: Q = async () => {
  throw new Error('connection lost: update on table "booking_outcomes"');
};

/** Keeps expected log lines out of the test output, and hands back the error lines. */
async function quietly<T>(run: () => Promise<T>): Promise<{ result: T; errors: string[] }> {
  const errors: string[] = [];
  const real = { log: console.log, error: console.error };
  console.log = () => {};
  console.error = (...parts: unknown[]) => void errors.push(parts.map(String).join(' '));
  try {
    return { result: await run(), errors };
  } finally {
    console.log = real.log;
    console.error = real.error;
  }
}

test.describe('one report to Google and Meta, start to finish', () => {
  // One database for the group. The real steps (lib/outcome-steps.ts) and the
  // real log of sends (lib/send-steps.ts) run against it; only the platforms
  // are made up.
  test.describe.configure({ mode: 'serial' });

  let db: TestDb;
  test.beforeAll(async () => {
    db = await makeTestDb();
  });
  test.afterAll(async () => {
    await db.close();
  });

  const DAY_MS = 24 * 60 * 60 * 1000;
  const visitDay = chicagoDay(new Date(Date.now() - 2 * DAY_MS));
  let made = 0;

  /** A booking made six days ago for a visit two days ago, with the visitor's record saved unless `context` is null. */
  async function booked(context: Partial<TrackingContextInput> | null = {}): Promise<number> {
    made += 1;
    // The table takes one booking per date and time, so each gets its own minute.
    const slot = `${String(9 + Math.floor(made / 60)).padStart(2, '0')}:${String(made % 60).padStart(2, '0')}`;
    const rows = await db.q<{ id: string }>`
      insert into reservations (name, email, phone, preferred_date, time_slot, source, location, created_at)
      values ('Dana Q. Smith', 'dana.smith@example.com', '+16305550142', ${visitDay}, ${slot}, 'reserve-elmhurst', 'elmhurst',
              ${new Date(Date.now() - 6 * DAY_MS).toISOString()})
      returning id
    `;
    const id = Number(rows[0].id);
    if (context !== null) await insertContext(db.q, contextFor(id, context));
    return id;
  }

  const sale = (id: number, cents = 214900, paidVia: 'showroom' | 'website' = 'showroom') =>
    setOutcome(db.q, { reservationId: id, outcome: 'sold', saleCents: cents, soldOn: visitDay, paidVia, webOrderNumber: null });
  const visit = (id: number, outcome: 'showed' | 'no_show' | 'cancelled') =>
    setOutcome(db.q, { reservationId: id, outcome, saleCents: null, soldOn: null, paidVia: null, webOrderNumber: null });

  /** Made-up platforms. They note what they were sent, and accept it unless told to answer otherwise. */
  function platforms() {
    const sent: string[] = [];
    const answers: { google: (name: string) => SendResult | Promise<SendResult>; meta: () => SendResult | Promise<SendResult> } = {
      google: () => ACCEPTED,
      meta: () => ACCEPTED,
    };
    const tools: ReportTools = {
      read: db.q,
      write: db.q,
      context: (id) => selectContext(db.q, 'booking', String(id)),
      sendOnce: (key, send) => sendOnceWith(db.q, key, send),
      recordSkip: (key, reason) => recordSkipWith(db.q, key, reason),
      sendGa: async (event) => {
        const { name, params } = event.events[0];
        sent.push(params.value === undefined ? `google ${name}` : `google ${name} ${String(params.value)}`);
        return answers.google(name);
      },
      sendMeta: async (event) => {
        sent.push(`meta ${event.name} ${String(event.customData.value)}`);
        return answers.meta();
      },
      switchOn: true,
      production: true,
      gaReady: true,
      metaReady: true,
      markWaitMs: 0,
    };
    const run = (id: number, other: Partial<ReportTools> = {}) => quietly(() => reportSteps({ ...tools, ...other }, id));
    return { sent, answers, tools, run };
  }

  const ledger = async (id: number) =>
    (
      await db.q<{ platform: string; event: string; state: string; detail: string | null; attempts: number }>`
        select platform, event, state, detail, attempts from tracking_sends where ref = ${String(id)} order by platform, event
      `
    ).map((r) => `${r.platform} ${r.event} ${r.state}${r.detail ? ` ${r.detail}` : ''} x${r.attempts}`);
  const saved = async (id: number) =>
    (
      await db.q<{ outcome: string; sale_cents: number | null; reported_cents: number | null; updated_at: Date }>`
        select outcome, sale_cents, reported_cents, updated_at from booking_outcomes where reservation_id = ${id}
      `
    )[0];

  const ALL_THREE = ['google close_convert_lead 2149', 'google qualify_lead', 'meta Purchase 2149'];
  const ONCE = { 'ga4 qualify_lead': 'ok', 'ga4 close_convert_lead': 'ok', 'meta store_purchase': 'ok' };
  const AGAIN = { 'ga4 qualify_lead': 'duplicate', 'ga4 close_convert_lead': 'duplicate', 'meta store_purchase': 'duplicate' };

  test('a showroom sale goes out once: three reports, the amount written on the booking, nothing on a second run', async () => {
    const id = await booked();
    await sale(id);
    const { sent, run } = platforms();

    const first = await run(id);
    expect(first.result).toEqual({ sends: ONCE, reported: true });
    expect(first.errors).toEqual([]);
    expect([...sent].sort()).toEqual(ALL_THREE);
    expect(await saved(id)).toMatchObject({ outcome: 'sold', sale_cents: 214900, reported_cents: 214900 });
    expect(await ledger(id)).toEqual(['ga4 close_convert_lead ok x1', 'ga4 qualify_lead ok x1', 'meta store_purchase ok x1']);

    // The same press again, then a correction of the amount: nothing more leaves.
    expect((await run(id)).result).toEqual({ sends: AGAIN, reported: true });
    await sale(id, 189900);
    expect((await run(id)).result).toEqual({ sends: AGAIN, reported: true });
    expect(sent).toHaveLength(3);
    expect(await saved(id)).toMatchObject({ sale_cents: 189900, reported_cents: 214900 });
  });

  test('the platform that refused the sale gets it on a later run, and the one that took it does not get it twice', async () => {
    const id = await booked();
    await sale(id);
    const { sent, answers, run } = platforms();

    // Meta's password has expired. Google takes the sale.
    answers.meta = () => REFUSED;
    expect((await run(id)).result).toEqual({ sends: { ...ONCE, 'meta store_purchase': 'failed' }, reported: true });
    expect(await saved(id)).toMatchObject({ reported_cents: 214900 });
    expect(await ledger(id)).toContain('meta store_purchase failed OAuthException_190 x1');

    // Still expired at the next press: Meta is tried again, Google is left alone.
    sent.length = 0;
    expect((await run(id)).result.sends).toEqual({ ...AGAIN, 'meta store_purchase': 'failed' });
    expect(sent).toEqual(['meta Purchase 2149']);

    // The password is renewed. In between, staff corrected the amount on the screen.
    await sale(id, 189900);
    answers.meta = () => ACCEPTED;
    sent.length = 0;
    expect((await run(id)).result).toEqual({ sends: { ...AGAIN, 'meta store_purchase': 'ok' }, reported: true });
    // Meta is told the amount Google was told, not the corrected one.
    expect(sent).toEqual(['meta Purchase 2149']);
    expect(await ledger(id)).toEqual(['ga4 close_convert_lead ok x1', 'ga4 qualify_lead ok x1', 'meta store_purchase ok x3']);
    expect(await saved(id)).toMatchObject({ sale_cents: 189900, reported_cents: 214900 });

    // And from here on, nothing.
    sent.length = 0;
    expect((await run(id)).result.sends).toEqual(AGAIN);
    expect(sent).toEqual([]);
  });

  test('a platform whose password is added later still gets the sale', async () => {
    const id = await booked();
    await sale(id);
    const { sent, run } = platforms();

    // Only Meta is set up.
    expect((await run(id, { gaReady: false })).result).toEqual({ sends: { 'meta store_purchase': 'ok' }, reported: true });
    expect(sent).toEqual(['meta Purchase 2149']);
    expect(await ledger(id)).toEqual(['meta store_purchase ok x1']);

    // Google's password is added.
    sent.length = 0;
    expect((await run(id)).result).toEqual({
      sends: { 'ga4 qualify_lead': 'ok', 'ga4 close_convert_lead': 'ok', 'meta store_purchase': 'duplicate' },
      reported: true,
    });
    expect([...sent].sort()).toEqual(['google close_convert_lead 2149', 'google qualify_lead']);
  });

  test('a "showed" that Google refused is tried again, also after the sale was reported', async () => {
    const id = await booked();
    await sale(id);
    const { sent, answers, run } = platforms();

    answers.google = (name) => (name === 'qualify_lead' ? { ok: false, status: 500 } : ACCEPTED);
    expect((await run(id)).result).toEqual({ sends: { ...ONCE, 'ga4 qualify_lead': 'failed' }, reported: true });

    answers.google = () => ACCEPTED;
    sent.length = 0;
    expect((await run(id)).result.sends).toEqual({ ...AGAIN, 'ga4 qualify_lead': 'ok' });
    expect(sent).toEqual(['google qualify_lead']);
  });

  test('a report that got no answer in time is never repeated: the platform may have it', async () => {
    const id = await booked();
    await sale(id);
    const { sent, answers, run } = platforms();
    answers.meta = () => TIMED_OUT;
    expect((await run(id)).result).toEqual({ sends: { ...ONCE, 'meta store_purchase': 'unknown' }, reported: true });
    answers.meta = () => ACCEPTED;
    expect((await run(id)).result.sends).toEqual(AGAIN);
    expect(sent).toHaveLength(3);

    // Nobody answered in time: nothing is known to be reported, and nothing is sent again.
    const other = await booked();
    await sale(other);
    const silent = platforms();
    silent.answers.google = () => TIMED_OUT;
    silent.answers.meta = () => TIMED_OUT;
    expect((await silent.run(other)).result).toEqual({
      sends: { 'ga4 qualify_lead': 'unknown', 'ga4 close_convert_lead': 'unknown', 'meta store_purchase': 'unknown' },
      reported: false,
    });
    expect((await silent.run(other)).result).toEqual({ sends: AGAIN, reported: false });
    expect(silent.sent).toHaveLength(3);
    expect((await saved(other)).reported_cents).toBeNull();
  });

  test('six runs at once send one of each and write the amount once', async () => {
    const id = await booked();
    await sale(id);
    const { sent, tools } = platforms();
    const { result: results } = await quietly(() => Promise.all(Array.from({ length: 6 }, () => reportSteps(tools, id))));
    expect([...sent].sort()).toEqual(ALL_THREE);
    for (const name of Object.keys(ONCE)) expect(results.filter((r) => r.sends[name] === 'ok'), name).toHaveLength(1);
    expect(await saved(id)).toMatchObject({ reported_cents: 214900 });
    expect(await ledger(id)).toEqual(['ga4 close_convert_lead ok x1', 'ga4 qualify_lead ok x1', 'meta store_purchase ok x1']);
  });

  test('a visit goes to Google once, and a sale recorded afterwards adds only the sale', async () => {
    const id = await booked();
    const { sent, run } = platforms();
    await visit(id, 'showed');
    expect((await run(id)).result).toEqual({ sends: { 'ga4 qualify_lead': 'ok' }, reported: false });
    await visit(id, 'no_show');
    expect((await run(id)).result).toEqual({ stopped: 'nothing_to_report', sends: {}, reported: false });
    // Paid on the website: that order was reported as a website order, so not from here.
    await sale(id, 214900, 'website');
    expect((await run(id)).result).toEqual({ sends: { 'ga4 qualify_lead': 'duplicate' }, reported: false });
    // Corrected: it was paid in the showroom.
    await sale(id);
    expect((await run(id)).result).toEqual({
      sends: { 'ga4 qualify_lead': 'duplicate', 'ga4 close_convert_lead': 'ok', 'meta store_purchase': 'ok' },
      reported: true,
    });
    expect([...sent].sort()).toEqual(ALL_THREE);
  });

  test('if the amount cannot be written down after the sale went out, the next run catches it up from the log of sends', async () => {
    const id = await booked();
    await sale(id);
    const { sent, run } = platforms();

    const first = await run(id, { write: lost });
    expect(first.result).toEqual({ sends: ONCE, reported: false });
    expect(first.errors).toEqual([`[outcomes] booking ${id}: the sale was reported but could not be marked as reported connection lost`]);
    expect((await saved(id)).reported_cents).toBeNull();

    // The same press again. The log of sends says all three went out: nothing is sent, and the amount is written now.
    expect((await run(id)).result).toEqual({ sends: AGAIN, reported: true });
    expect(sent).toHaveLength(3);
    const row = await saved(id);
    expect(row.reported_cents).toBe(214900);
    // Dated when the platform took the sale, not when it was caught up.
    expect(row.updated_at).toEqual(await saleAcceptedAt(db.q, id));

    expect((await run(id)).result).toEqual({ sends: AGAIN, reported: true });
    expect(sent).toHaveLength(3);
  });

  test('a corrected amount never becomes the reported one: a press catches the booking up before it changes anything', async () => {
    const id = await booked();
    await sale(id);
    const { sent, run } = platforms();
    await run(id, { write: lost });
    expect((await saved(id)).reported_cents).toBeNull();

    // The next press on the screen corrects the amount. The save catches the
    // booking up first, from the row as it stood when the sale went out.
    const pressed = await saveSteps(db.q, { reservationId: id, outcome: 'sold', saleCents: 999900, soldOn: visitDay, paidVia: 'showroom', webOrderNumber: null });
    expect(pressed).toMatchObject({ sale_cents: 999900, reported_cents: 214900 });
    expect(pressed?.updated_at).toEqual(await saleAcceptedAt(db.q, id));

    expect((await run(id)).result).toEqual({ sends: AGAIN, reported: true });
    expect(sent).toHaveLength(3);
    expect(await saved(id)).toMatchObject({ sale_cents: 999900, reported_cents: 214900 });

    // For a booking with nothing to catch up, a press is just the save.
    const plain = await booked();
    expect(await saveSteps(db.q, { reservationId: plain, outcome: 'showed', saleCents: null, soldOn: null, paidVia: null, webOrderNumber: null })).toMatchObject({
      reservation_id: plain,
      outcome: 'showed',
      reported_cents: null,
    });
    expect(await saveSteps(db.q, { reservationId: 987654, outcome: 'showed', saleCents: null, soldOn: null, paidVia: null, webOrderNumber: null })).toBeNull();
    // If the log of sends cannot be asked, the press is still saved, or fails as a save would.
    const noLog: Q = <T>(strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.join(' ').includes('tracking_sends') ? down<T>(strings, ...values) : db.q<T>(strings, ...values);
    const anyway = await quietly(() => saveSteps(noLog, { reservationId: plain, outcome: 'no_show', saleCents: null, soldOn: null, paidVia: null, webOrderNumber: null }));
    expect(anyway.result).toMatchObject({ outcome: 'no_show' });
    expect(anyway.errors).toEqual([`[outcomes] booking ${plain}: could not check the log of sends before saving fetch failed`]);
    await expect(quietly(() => saveSteps(down, { reservationId: plain, outcome: 'showed', saleCents: null, soldOn: null, paidVia: null, webOrderNumber: null }))).rejects.toThrow('fetch failed');
  });

  test('a booking changed since its sale went out is never caught up on a guess', async () => {
    const id = await booked();
    await sale(id);
    const { sent, run } = platforms();
    await run(id, { write: lost });

    // A change that went around the screen's own order of steps: the row no
    // longer holds what was sent, and nothing else does.
    await sale(id, 999900);
    expect(await markReportedFromLog(db.q, id)).toBeNull();
    expect((await run(id)).result).toEqual({ sends: AGAIN, reported: false });
    expect(sent).toHaveLength(3);
    expect(await saved(id)).toMatchObject({ sale_cents: 999900, reported_cents: null });
  });

  test('a second press with another amount, made while the first is still on its way, cannot become the reported amount', async () => {
    const id = await booked();
    await sale(id);
    const first = platforms();
    const second = platforms();
    let secondResult: ReportResult | undefined;

    // While Google is taking the sale, somebody saves another amount for the same booking.
    first.answers.google = async (name) => {
      if (name === 'close_convert_lead') {
        await saveSteps(db.q, { reservationId: id, outcome: 'sold', saleCents: 250000, soldOn: visitDay, paidVia: 'showroom', webOrderNumber: null });
      }
      return ACCEPTED;
    };
    // And while Meta is still taking it, that second press runs its own report.
    first.answers.meta = async () => {
      while ((await saleAcceptedAt(db.q, id)) === null) await new Promise((resolve) => setTimeout(resolve, 5));
      secondResult = await reportSteps(second.tools, id);
      return ACCEPTED;
    };

    const { result } = await quietly(() => reportSteps(first.tools, id));
    expect(result).toEqual({ sends: ONCE, reported: true });
    // The second press found everything sent or on its way. It sent nothing, and wrote no amount of its own.
    expect(secondResult).toEqual({ sends: AGAIN, reported: false });
    expect(second.sent).toEqual([]);
    expect([...first.sent].sort()).toEqual(ALL_THREE);
    // The platforms were told $2,149, and that is what the booking says was reported.
    expect(await saved(id)).toMatchObject({ sale_cents: 250000, reported_cents: 214900 });
  });

  test('only an accepted report of the sale itself counts as "the sale was taken"', async () => {
    const id = await booked();
    await sale(id);
    const line = (platform: string, event: string, state: string, ref = String(id)) => db.q`
      insert into tracking_sends (platform, event, ref, state) values (${platform}, ${event}, ${ref}, ${state})
      on conflict (platform, event, ref) do update set state = excluded.state
    `;
    const taken = async () => [await saleAcceptedAt(db.q, id), await markReportedFromLog(db.q, id)];

    expect(await taken()).toEqual([null, null]);
    // "Showed" went out. The sale failed, or timed out.
    await line('ga4', 'qualify_lead', 'ok');
    await line('ga4', 'close_convert_lead', 'failed');
    await line('meta', 'store_purchase', 'unknown');
    expect(await taken()).toEqual([null, null]);
    // The sale was written off, or is on its way right now.
    await line('ga4', 'close_convert_lead', 'skipped');
    await line('meta', 'store_purchase', 'pending');
    expect(await taken()).toEqual([null, null]);
    // Another booking's sale, and other events that happen to carry this booking's number.
    await line('meta', 'store_purchase', 'ok', String(id + 1000));
    await line('meta', 'Purchase', 'ok');
    await line('ga4', 'purchase', 'ok');
    await line('meta', 'close_convert_lead', 'ok');
    expect(await taken()).toEqual([null, null]);
    expect((await saved(id)).reported_cents).toBeNull();

    // Meta takes it.
    await line('meta', 'store_purchase', 'ok');
    const at = await saleAcceptedAt(db.q, id);
    expect(at).toBeInstanceOf(Date);
    expect(await markReportedFromLog(db.q, id)).toBe(214900);
    expect(await saved(id)).toMatchObject({ reported_cents: 214900, updated_at: at });
    // Once only: a later press corrects our record, not the reported amount or its date.
    await sale(id, 100000);
    expect(await markReportedFromLog(db.q, id)).toBeNull();
    expect(await saved(id)).toMatchObject({ sale_cents: 100000, reported_cents: 214900, updated_at: at });

    // A booking that is not a sale has no amount to write, whatever the log says.
    const visitOnly = await booked();
    await visit(visitOnly, 'showed');
    await line('meta', 'store_purchase', 'ok', String(visitOnly));
    expect(await markReportedFromLog(db.q, visitOnly)).toBeNull();
    expect((await saved(visitOnly)).reported_cents).toBeNull();
    // And a booking nobody recorded anything for has no row to write on.
    expect(await markReportedFromLog(db.q, 987654)).toBeNull();
  });

  test('once the log of sends no longer holds the report, a reported sale is closed', async () => {
    const id = await booked();
    await sale(id);
    const { sent, answers, run } = platforms();
    answers.meta = () => REFUSED;
    expect((await run(id)).result).toEqual({ sends: { ...ONCE, 'meta store_purchase': 'failed' }, reported: true });

    // The log is cleared (by hand: the nightly clean-up only clears what is older than the window).
    await db.q`delete from tracking_sends where ref = ${String(id)}`;
    answers.meta = () => ACCEPTED;
    sent.length = 0;
    for (const press of [() => sale(id), () => sale(id, 555500), () => visit(id, 'showed'), () => sale(id)]) {
      await press();
      expect((await run(id)).result).toEqual({ stopped: 'already_reported', sends: {}, reported: true });
    }
    expect(sent).toEqual([]);
    expect(await ledger(id)).toEqual([]);
  });

  test('after the reporting window nothing goes out, reported or not', async () => {
    const later = new Date(Date.now() + (REPORT_WINDOW_DAYS + 1) * DAY_MS);
    const untouched = await booked();
    await sale(untouched);
    const half = await booked();
    await sale(half);
    const { sent, answers, run } = platforms();
    answers.meta = () => REFUSED;
    await run(half);
    answers.meta = () => ACCEPTED;
    sent.length = 0;

    expect((await run(untouched, { now: later })).result).toEqual({ stopped: 'too_late', sends: {}, reported: false });
    expect((await run(half, { now: later })).result).toEqual({ stopped: 'too_late', sends: {}, reported: true });
    expect(sent).toEqual([]);
    // One day before the window closes, Meta would still get the half-reported sale.
    const intime = new Date(Date.now() + (REPORT_WINDOW_DAYS - 1) * DAY_MS);
    expect((await run(half, { now: intime })).result.sends).toEqual({ ...AGAIN, 'meta store_purchase': 'ok' });
  });

  test('a visitor who opted out, a staff booking and a booking with no saved record are never reported', async () => {
    const cases = [
      ['opted_out', { opted_out: true }],
      ['internal', { internal: true }],
      ['no_context', null],
    ] as const;
    for (const [reason, context] of cases) {
      const id = await booked(context);
      await sale(id);
      const { sent, run } = platforms();
      for (let press = 0; press < 2; press++) {
        expect((await run(id)).result, reason).toEqual({ stopped: reason, sends: {}, reported: false });
      }
      expect(sent).toEqual([]);
      expect(await ledger(id)).toEqual([
        `ga4 close_convert_lead skipped ${reason} x1`,
        `ga4 qualify_lead skipped ${reason} x1`,
        `meta store_purchase skipped ${reason} x1`,
      ]);
      expect((await saved(id)).reported_cents).toBeNull();
    }
  });

  test('an outcome recorded for a person who was erased sends nothing and writes nothing about them', async () => {
    // Every booking of this group is made under one address. This guest gets
    // her own, so the erase script finds her and nobody else.
    const EMAIL = 'erin.erased@example.com';
    const id = await booked();
    await db.q`update reservations set email = ${EMAIL} where id = ${id}`;
    await sale(id);
    const { sent, run } = platforms();
    expect((await run(id)).result).toEqual({ sends: ONCE, reported: true });
    expect(await ledger(id)).toHaveLength(3);

    // She asks to be forgotten: her lines leave the log of sends, and the booking is left with the script's marker.
    const found = await findPerson(db.q, EMAIL);
    expect([found.bookingRefs, found.sends.length, found.outcomes.length]).toEqual([[String(id)], 3, 1]);
    await eraseTracking(db.q, found);
    expect(await ledger(id)).toEqual([]);
    expect(isEraseMarker((await selectContext(db.q, 'booking', String(id)))!)).toBe(true);
    sent.length = 0;

    // Later, staff record the sale again (or any other outcome), more than once.
    for (const press of [() => sale(id), () => sale(id, 189900), () => visit(id, 'showed')]) {
      await press();
      const pressed = await run(id);
      expect(pressed.result).toEqual({ stopped: 'opted_out', sends: {}, reported: false });
      expect(pressed.errors).toEqual([]);
    }
    // Nothing went to Google or Meta, and the log of sends still holds no line about her.
    expect(sent).toEqual([]);
    expect(await ledger(id)).toEqual([]);
    const lines = await db.q<{ n: number }>`select count(*)::int as n from tracking_sends where ref in (${String(id)}, ${`sale-${id}`})`;
    expect(lines[0].n).toBe(0);
    // So a second run of the script finds no line of hers to remove, as it promises.
    const again = await findPerson(db.q, EMAIL);
    expect([again.sends, again.contexts, again.unmarked]).toEqual([[], [], []]);
    // The nightly job does not pick her booking up either, though its reports have no line.
    const listed = await failedReports(db.q, { windowDays: REPORT_WINDOW_DAYS, unloggedDays: RETRY_UNLOGGED_DAYS, limit: SWEEP_READ_LIMIT });
    expect(listed.filter((r) => r.reservation_id === id)).toEqual([]);

    // A visitor who opted out by themselves is not such a marker: theirs is still written down as skipped.
    const optedOut = await booked({ opted_out: true, event_id: null, ga_client_id: null, fbp: null });
    await sale(optedOut);
    expect((await run(optedOut)).result).toEqual({ stopped: 'opted_out', sends: {}, reported: false });
    expect(await ledger(optedOut)).toEqual([
      'ga4 close_convert_lead skipped opted_out x1',
      'ga4 qualify_lead skipped opted_out x1',
      'meta store_purchase skipped opted_out x1',
    ]);
  });

  test('with the switch off nothing is even read, and when something cannot be read nothing is sent on a guess', async () => {
    const id = await booked();
    await sale(id);
    const { sent, run } = platforms();

    expect((await run(id, { switchOn: false, read: down, write: down })).result).toEqual({ stopped: 'switch_off', sends: {}, reported: false });
    expect((await run(id, { production: false, read: down, write: down })).result).toEqual({ stopped: 'not_live', sends: {}, reported: false });
    expect((await run(987654)).result).toEqual({ stopped: 'no_booking', sends: {}, reported: false });

    // The visitor's record says whether they opted out. Unreadable is not "did not opt out".
    const unreadable = await run(id, { context: () => Promise.reject(new Error('fetch failed')) });
    expect(unreadable.result).toEqual({ stopped: 'context_unreadable', sends: {}, reported: false });
    expect(unreadable.errors).toEqual([`[outcomes] booking ${id}: the visitor's record could not be read, nothing sent fetch failed`]);
    expect((await run(id, { read: down })).result).toEqual({ stopped: 'error', sends: {}, reported: false });
    // The log of sends cannot be reached: nothing could stop a second copy, so nothing is sent.
    const noLog = await run(id, { sendOnce: (key, send) => sendOnceWith(down, key, send) });
    expect(noLog.result).toEqual({
      sends: { 'ga4 qualify_lead': 'failed', 'ga4 close_convert_lead': 'failed', 'meta store_purchase': 'failed' },
      reported: false,
    });
    expect(sent).toEqual([]);
    expect(await ledger(id)).toEqual([]);

    // The outcome stayed saved through all of that, so the next press reports it.
    expect((await run(id)).result).toEqual({ sends: ONCE, reported: true });

    // Now it is a reported sale. If the log of sends cannot be read, nothing is sent on a guess either.
    const blind: Q = <T>(strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.join(' ').includes('tracking_sends') ? down<T>(strings, ...values) : db.q<T>(strings, ...values);
    sent.length = 0;
    expect((await run(id, { read: blind })).result).toEqual({ stopped: 'error', sends: {}, reported: true });
    expect(sent).toEqual([]);
  });

  // ── The nightly retry ─────────────────────────────────────────────────────
  // The last tests of the group, in order: each builds on the rows of the one
  // before. The retry itself (lib/outcome-steps.ts `sweepSteps`) and the run it
  // starts for each booking are the real ones; only the platforms are made up.

  type Platforms = ReturnType<typeof platforms>;
  const sweep = (p: Platforms, other: Partial<SweepTools> = {}) =>
    quietly(() =>
      sweepSteps({
        read: db.q,
        report: (id) => reportSteps(p.tools, id),
        switchOn: true,
        production: true,
        gaReady: true,
        metaReady: true,
        budgetMs: 60_000,
        ...other,
      })
    );
  const NOTHING_FOUND = { found: 0, tried: 0, delivered: 0, errors: 0, nothingToSend: 0, leftForLater: 0 };
  /** What a made-up run answers: Meta was asked and said no again, or there was nothing to ask it. */
  const REFUSED_AGAIN: ReportResult = { sends: { 'meta store_purchase': 'failed' }, reported: false };
  const NOTHING_TO_SEND: ReportResult = { sends: {}, reported: false };
  const firstOutcomeDaysAgo = (id: number, days: number) =>
    db.q`update booking_outcomes set outcome_at = now() - make_interval(days => ${days}::int) where reservation_id = ${id}`;

  let refusedSale = 0;
  let refusedVisit = 0;
  let nearlyClosed = 0;
  let closed = 0;
  let changedSince = 0;

  /** The reports the nightly job would look at: refused by a platform, or with no line in the log of sends. */
  const notArrived = (over: Partial<Parameters<typeof failedReports>[1]> = {}) =>
    failedReports(db.q, { windowDays: REPORT_WINDOW_DAYS, unloggedDays: RETRY_UNLOGGED_DAYS, limit: 50, ...over });

  test('the refused reports are read from the log of sends: the three outcome reports only, inside the reporting window', async () => {
    // The tests above left lines of their own, and outcomes whose reports this test is not about.
    await db.q`delete from tracking_sends`;
    await db.q`delete from booking_outcomes`;
    const p = platforms();

    // Meta's password has run out: it refuses the sale, Google takes it.
    p.answers.meta = () => REFUSED;
    refusedSale = await booked();
    await sale(refusedSale);
    await p.run(refusedSale);
    // The same for a sale whose window is about to close, one whose window has
    // closed, and one that staff have since changed to a no-show.
    nearlyClosed = await booked();
    closed = await booked();
    changedSince = await booked();
    for (const id of [nearlyClosed, closed, changedSince]) {
      await sale(id);
      await p.run(id);
    }
    await firstOutcomeDaysAgo(nearlyClosed, REPORT_WINDOW_DAYS - 1);
    await firstOutcomeDaysAgo(closed, REPORT_WINDOW_DAYS + 1);
    await visit(changedSince, 'no_show');
    p.answers.meta = () => ACCEPTED;

    // Google refused "showed" for another guest, on the first press and on the second.
    p.answers.google = () => ({ ok: false, status: 500 });
    refusedVisit = await booked();
    await visit(refusedVisit, 'showed');
    await p.run(refusedVisit);
    await p.run(refusedVisit);
    p.answers.google = () => ACCEPTED;

    // Not refused: a sale that went through whole, and one Meta gave no answer for.
    const whole = await booked();
    await sale(whole);
    await p.run(whole);
    p.answers.meta = () => TIMED_OUT;
    const noAnswer = await booked();
    await sale(noAnswer);
    await p.run(noAnswer);
    // Not ours: a refused report of the booking itself, of a signup, and a line that belongs to no booking.
    await db.q`
      insert into tracking_sends (platform, event, ref, state)
      values ('meta', 'Schedule', ${String(whole)}, 'failed'), ('meta', 'Lead', 'signup-7', 'failed'),
             ('meta', 'store_purchase', '999999', 'failed'), ('ga4', 'qualify_lead', 'sale-1', 'failed')
    `;

    const rows = await notArrived();
    const line = (r: FailedReport) => `${r.reservation_id} ${r.platform} ${r.event} x${r.attempts} ${r.outcome} ${String(r.paid_via)}`;
    // Tried once before tried twice, and among those the one that has waited longest first.
    expect(rows.map(line)).toEqual([
      `${refusedSale} meta store_purchase x1 sold showroom`,
      `${nearlyClosed} meta store_purchase x1 sold showroom`,
      `${changedSince} meta store_purchase x1 no_show null`,
      `${refusedVisit} ga4 qualify_lead x2 showed null`,
    ]);
    // As the driver hands them over: numbers as numbers, moments as dates.
    for (const r of rows) {
      expect(typeof r.reservation_id).toBe('number');
      expect(typeof r.attempts).toBe('number');
      expect(r.failed_at).toBeInstanceOf(Date);
      expect(r.outcome_at).toBeInstanceOf(Date);
    }
    expect(Date.now() - rows[1].outcome_at.getTime()).toBeGreaterThan((REPORT_WINDOW_DAYS - 2) * DAY_MS);

    // The window and the number of rows are the caller's to set.
    expect((await notArrived({ windowDays: REPORT_WINDOW_DAYS + 5 })).map((r) => r.reservation_id)).toContain(closed);
    expect((await notArrived({ limit: 2 })).map((r) => r.reservation_id)).toEqual([refusedSale, nearlyClosed]);
    expect(await notArrived({ windowDays: 0 })).toEqual([]);
    // A platform that is left out of the question is left out of the answer.
    expect((await notArrived({ platforms: ['ga4'] })).map(line)).toEqual([`${refusedVisit} ga4 qualify_lead x2 showed null`]);
    expect(await notArrived({ platforms: [] })).toEqual([]);
  });

  test('the nightly job sends a refused sale again without anyone pressing, and only what was refused', async () => {
    // Meta's password has been renewed, and Google is well again.
    const p = platforms();
    const first = await sweep(p);
    // Three bookings are worth a try. The no-show has nothing left to send, and the closed window stays closed.
    expect(first.result).toEqual({ found: 3, tried: 3, delivered: 3, errors: 0, nothingToSend: 0, leftForLater: 0 });
    expect(first.errors).toEqual([]);
    expect([...p.sent].sort()).toEqual(['google qualify_lead', 'meta Purchase 2149', 'meta Purchase 2149']);
    expect(await ledger(refusedSale)).toEqual(['ga4 close_convert_lead ok x1', 'ga4 qualify_lead ok x1', 'meta store_purchase ok x2']);
    expect(await ledger(nearlyClosed)).toContain('meta store_purchase ok x2');
    expect(await ledger(refusedVisit)).toEqual(['ga4 qualify_lead ok x3']);
    // Left exactly as they were.
    expect(await ledger(closed)).toContain('meta store_purchase failed OAuthException_190 x1');
    expect(await ledger(changedSince)).toContain('meta store_purchase failed OAuthException_190 x1');
    expect(await saved(refusedSale)).toMatchObject({ sale_cents: 214900, reported_cents: 214900 });

    // The next night there is nothing to do, and nothing is sent.
    p.sent.length = 0;
    expect((await sweep(p)).result).toEqual(NOTHING_FOUND);
    expect(p.sent).toEqual([]);
  });

  test('a report that is refused again waits for the next night, and a platform with no password is not asked', async () => {
    const p = platforms();
    p.answers.meta = () => REFUSED;
    const id = await booked();
    await sale(id);
    await p.run(id);
    p.sent.length = 0;

    // Say Meta first refused it three days ago. The alert email goes by the
    // last 24 hours of the log (lib/health-alert.ts), and so far this is not in them.
    await db.q`update tracking_sends set first_at = now() - interval '3 days', last_at = now() - interval '3 days' where ref = ${String(id)}`;
    const refusedToday = async () =>
      (await sendStats(db.q, 1)).find((r) => r.platform === 'meta' && r.event === 'store_purchase' && r.state === 'failed')?.n ?? 0;
    const before = await refusedToday();

    // Still refused: tried, not delivered, and still in the log as refused.
    expect((await sweep(p)).result).toEqual({ found: 1, tried: 1, delivered: 0, errors: 0, nothingToSend: 0, leftForLater: 0 });
    expect(p.sent).toEqual(['meta Purchase 2149']);
    expect(await ledger(id)).toContain('meta store_purchase failed OAuthException_190 x2');
    // Tonight's refusal is tonight's failure: it counts for the alert again,
    // so the team is reminded for as long as the sale stays refused.
    expect(await refusedToday()).toBe(before + 1);

    // Meta's password was taken out altogether: nobody to send to, so nobody is tried.
    p.sent.length = 0;
    expect((await sweep(p, { metaReady: false })).result).toEqual(NOTHING_FOUND);
    expect(p.sent).toEqual([]);

    // Renewed: the third night delivers it, for the amount Google was told.
    await sale(id, 189900);
    p.answers.meta = () => ACCEPTED;
    expect((await sweep(p)).result).toEqual({ found: 1, tried: 1, delivered: 1, errors: 0, nothingToSend: 0, leftForLater: 0 });
    expect(p.sent).toEqual(['meta Purchase 2149']);
    expect(await ledger(id)).toContain('meta store_purchase ok x3');
  });

  test('with the switch off, or off the live site, the nightly job does not even ask the database', async () => {
    const p = platforms();
    p.answers.meta = () => REFUSED;
    const id = await booked();
    await sale(id);
    await p.run(id);
    p.answers.meta = () => ACCEPTED;
    p.sent.length = 0;

    // `down` fails on any question. Not asked means no error, and nothing in the log.
    const off = await sweep(p, { switchOn: false, read: down });
    expect(off.result).toEqual({ ...NOTHING_FOUND, stopped: 'switch_off' });
    expect(off.errors).toEqual([]);
    const preview = await sweep(p, { production: false, read: down });
    expect(preview.result).toEqual({ ...NOTHING_FOUND, stopped: 'not_live' });
    expect(preview.errors).toEqual([]);
    expect(p.sent).toEqual([]);
    expect(await ledger(id)).toContain('meta store_purchase failed OAuthException_190 x1');

    // Switched on, with a database that is down: it says so once and sends nothing.
    const dark = await sweep(p, { read: down });
    expect(dark.result).toEqual({ ...NOTHING_FOUND, stopped: 'error' });
    expect(dark.errors).toHaveLength(1);
    expect(dark.errors[0]).toContain('nightly retry: the refused reports could not be read');
    // Before the first booking after the release the tables are not there: nothing to do, and nothing to complain about.
    const noTables: Q = async () => {
      throw Object.assign(new Error('relation "tracking_sends" does not exist'), { code: '42P01' });
    };
    const fresh = await sweep(p, { read: noTables });
    expect(fresh.result).toEqual(NOTHING_FOUND);
    expect(fresh.errors).toEqual([]);
    expect(p.sent).toEqual([]);
  });

  test('one booking that fails does not stop the ones after it, and the time cap leaves the rest for the next night', async () => {
    // The one refused sale of the test above, and two more.
    const p = platforms();
    p.answers.meta = () => REFUSED;
    for (let i = 0; i < 2; i++) {
      const id = await booked();
      await sale(id);
      await p.run(id);
    }

    // The first run breaks off, and its message names a customer.
    const tried: number[] = [];
    const broken = await sweep(p, {
      report: async (id): Promise<ReportResult> => {
        tried.push(id);
        if (tried.length === 1) throw new Error('fetch failed: for dana.smith@example.com');
        if (tried.length === 2) return { stopped: 'error', sends: {}, reported: false };
        return { sends: { 'ga4 qualify_lead': 'duplicate', 'meta store_purchase': 'ok' }, reported: true };
      },
    });
    expect(broken.result).toEqual({ found: 3, tried: 3, delivered: 1, errors: 2, nothingToSend: 0, leftForLater: 0 });
    expect(new Set(tried).size).toBe(3);
    expect(broken.errors).toHaveLength(1);
    expect(broken.errors[0]).toContain(`booking ${tried[0]}: nightly retry broke off fetch failed`);
    expect(broken.errors[0]).not.toContain('dana');

    // Each booking takes four seconds here and the cap is ten: two are started, the third waits.
    let clock = 0;
    const started: number[] = [];
    const capped = await sweep(p, {
      budgetMs: 10_000,
      clock: () => (clock += 4000),
      report: async (id) => {
        started.push(id);
        return REFUSED_AGAIN;
      },
    });
    expect(capped.result).toEqual({ found: 3, tried: 2, delivered: 0, errors: 0, nothingToSend: 0, leftForLater: 1 });
    expect(started).toEqual(tried.slice(0, 2));
    // The cap is on the clock, not on the count: bookings with nothing left to send are held to it too.
    clock = 0;
    const idle = await sweep(p, { budgetMs: 10_000, clock: () => (clock += 4000), report: async () => NOTHING_TO_SEND });
    expect(idle.result).toEqual({ found: 3, tried: 0, delivered: 0, errors: 0, nothingToSend: 2, leftForLater: 1 });
    // No time at all: nothing is started.
    expect((await sweep(p, { budgetMs: 0, report: async () => REFUSED_AGAIN })).result).toEqual({
      found: 3,
      tried: 0,
      delivered: 0,
      errors: 0,
      nothingToSend: 0,
      leftForLater: 3,
    });
  });

  test('however many are waiting, one night puts twenty to the platforms', async () => {
    // Twenty-five more refused sales, written straight into the tables. With
    // the three of the test above, twenty-eight are waiting.
    await db.q`
      insert into booking_outcomes (reservation_id, outcome, sale_cents, sold_on, paid_via)
      select g, 'sold', 100000, current_date, 'showroom' from generate_series(900001, 900025) g
    `;
    await db.q`
      insert into tracking_sends (platform, event, ref, state)
      select 'meta', 'store_purchase', g::text, 'failed' from generate_series(900001, 900025) g
    `;
    const p = platforms();
    const ran: number[] = [];
    const night = await sweep(p, {
      report: async (id) => {
        ran.push(id);
        return REFUSED_AGAIN;
      },
    });
    expect(night.result).toEqual({ found: 28, tried: SWEEP_MAX_BOOKINGS, delivered: 0, errors: 0, nothingToSend: 0, leftForLater: 8 });
    expect(ran).toHaveLength(20);
    expect(new Set(ran).size).toBe(20);

    // A run that broke off counts towards the twenty as well: a database that
    // is down is not asked about every booking on the list.
    ran.length = 0;
    const sick = await sweep(p, {
      report: async (id): Promise<ReportResult> => {
        ran.push(id);
        return { stopped: 'error', sends: {}, reported: false };
      },
    });
    expect(sick.result).toEqual({ found: 28, tried: SWEEP_MAX_BOOKINGS, delivered: 0, errors: SWEEP_MAX_BOOKINGS, nothingToSend: 0, leftForLater: 8 });
    expect(ran).toHaveLength(20);
  });

  test('refused reports that can no longer be sent do not use up the night, however many stand in front', async () => {
    await db.q`delete from tracking_sends`;
    await db.q`delete from booking_outcomes`;
    const p = platforms();

    // Twenty-two guests whose "showed" Google refused, three days ago. Since
    // then each visitor's record has lost the id Google knew them by, so a new
    // run has nothing to send for them, and their lines are never tried again.
    const stuck: number[] = [];
    for (let i = 0; i < 22; i++) {
      const id = await booked({ ga_client_id: null });
      await visit(id, 'showed');
      stuck.push(id);
    }
    // And one whose booking has since been deleted.
    const gone = 910_001;
    await db.q`insert into booking_outcomes (reservation_id, outcome) values (${gone}, 'showed')`;
    for (const id of [...stuck, gone]) {
      await db.q`insert into tracking_sends (platform, event, ref, state) values ('ga4', 'qualify_lead', ${String(id)}, 'failed')`;
    }
    await db.q`update tracking_sends set first_at = now() - interval '3 days', last_at = now() - interval '3 days'`;

    // Behind all of them: a real showroom sale Meta refused today.
    p.answers.meta = () => REFUSED;
    const real = await booked();
    await sale(real);
    await p.run(real);
    p.answers.meta = () => ACCEPTED;
    p.sent.length = 0;
    // The twenty-three come first in the list: tried as often, and waiting longer.
    const listed = sweepList({
      switchOn: true,
      production: true,
      gaReady: true,
      metaReady: true,
      failed: await notArrived({ limit: SWEEP_READ_LIMIT }),
      now: new Date(),
    });
    expect(listed).toHaveLength(24);
    expect(listed[23]).toBe(real);

    // The first night reaches the real sale all the same, and delivers it.
    const night = await sweep(p);
    expect(night.result).toEqual({ found: 24, tried: 1, delivered: 1, errors: 0, nothingToSend: 23, leftForLater: 0 });
    expect(night.errors).toEqual([]);
    expect(p.sent).toEqual(['meta Purchase 2149']);
    expect(await ledger(real)).toContain('meta store_purchase ok x2');
    expect(await saved(real)).toMatchObject({ reported_cents: 214900 });
    // The others were looked at and left exactly as they were.
    expect(await ledger(stuck[0])).toEqual(['ga4 qualify_lead failed x1']);
    expect(await ledger(gone)).toEqual(['ga4 qualify_lead failed x1']);

    // The next night passes over them again, and sends nothing.
    p.sent.length = 0;
    expect((await sweep(p)).result).toEqual({ found: 23, tried: 0, delivered: 0, errors: 0, nothingToSend: 23, leftForLater: 0 });
    expect(p.sent).toEqual([]);
  });

  test('a report that never left a line in the log of sends is found by the nightly job too, for three days', async () => {
    await db.q`delete from tracking_sends`;
    await db.q`delete from booking_outcomes`;
    const p = platforms();
    const FAILED = { 'ga4 qualify_lead': 'failed', 'ga4 close_convert_lead': 'failed', 'meta store_purchase': 'failed' };
    /** As if the outcome had last been saved this many days ago. */
    const savedDaysAgo = (id: number, days: number) =>
      db.q`update booking_outcomes set outcome_at = now() - make_interval(days => ${days}::int), updated_at = now() - make_interval(days => ${days}::int) where reservation_id = ${id}`;

    // Three ways a report ends without a line. The log of sends could not be
    // reached when the button was pressed:
    const noLog = await booked();
    await sale(noLog);
    expect((await p.run(noLog, { sendOnce: (key, send) => sendOnceWith(down, key, send) })).result).toEqual({ sends: FAILED, reported: false });
    // The visitor's record could not be read:
    const noRecord = await booked();
    await sale(noRecord);
    expect((await p.run(noRecord, { context: () => Promise.reject(new Error('fetch failed')) })).result.stopped).toBe('context_unreadable');
    // The run never began (the function ended first). Two days have passed since.
    const neverRan = await booked();
    await visit(neverRan, 'showed');
    await savedDaysAgo(neverRan, 2);
    // A sale paid on the website, never run either: only its "showed" is wanted.
    const website = await booked();
    await sale(website, 139900, 'website');

    // And outcomes that have no line and must not be picked up.
    // Saved four days ago, as every outcome is that was recorded while the owner's switch was off:
    const longAgo = await booked();
    await sale(longAgo);
    await savedDaysAgo(longAgo, RETRY_UNLOGGED_DAYS + 1);
    // Nothing to report: a no-show.
    const noShow = await booked();
    await visit(noShow, 'no_show');
    // A person who was erased on request, with an outcome recorded since.
    const erased = await booked();
    await db.q`update reservations set email = ${'forgotten@example.com'} where id = ${erased}`;
    await eraseTracking(db.q, await findPerson(db.q, 'forgotten@example.com'));
    await sale(erased);
    // And outcomes with lines that are not "failed": a visitor who opted out
    // (written down as skipped), and a sale that went through whole.
    const optedOut = await booked({ opted_out: true });
    await sale(optedOut);
    await p.run(optedOut);
    expect(await ledger(optedOut)).toHaveLength(3);
    const whole = await booked();
    await sale(whole);
    await p.run(whole);
    p.sent.length = 0;
    for (const id of [noLog, noRecord, neverRan, website, longAgo, noShow, erased]) expect(await ledger(id), String(id)).toEqual([]);

    // The list: each report the outcome calls for, never tried (x0), the one saved longest ago first.
    const line = (r: FailedReport) => `${r.reservation_id} ${r.platform} ${r.event} x${r.attempts} ${r.outcome} ${String(r.paid_via)}`;
    const rows = await notArrived();
    expect(rows.map(line)).toEqual([
      `${neverRan} ga4 qualify_lead x0 showed null`,
      `${noLog} ga4 close_convert_lead x0 sold showroom`,
      `${noLog} ga4 qualify_lead x0 sold showroom`,
      `${noLog} meta store_purchase x0 sold showroom`,
      `${noRecord} ga4 close_convert_lead x0 sold showroom`,
      `${noRecord} ga4 qualify_lead x0 sold showroom`,
      `${noRecord} meta store_purchase x0 sold showroom`,
      `${website} ga4 qualify_lead x0 sold website`,
    ]);
    for (const r of rows) {
      expect(typeof r.attempts).toBe('number');
      expect(r.failed_at).toBeInstanceOf(Date);
    }
    // "When it was last tried" is, for these, when the outcome was saved.
    expect(Date.now() - rows[0].failed_at.getTime()).toBeGreaterThan(2 * DAY_MS - 60_000);
    // The three days are the caller's to set, and a platform with no password is not asked about.
    expect((await notArrived({ unloggedDays: RETRY_UNLOGGED_DAYS + 2 })).map((r) => r.reservation_id)).toContain(longAgo);
    expect((await notArrived({ unloggedDays: 1 })).map((r) => r.reservation_id)).not.toContain(neverRan);
    expect(await notArrived({ unloggedDays: 0 })).toEqual([]);
    expect((await notArrived({ platforms: ['ga4'] })).some((r) => r.platform === 'meta')).toBe(false);
    expect(RETRY_UNLOGGED_DAYS).toBe(3);

    // The night: all four bookings are run, and every report they were owed arrives.
    const night = await sweep(p);
    expect(night.result).toEqual({ found: 4, tried: 4, delivered: 4, errors: 0, nothingToSend: 0, leftForLater: 0 });
    expect(night.errors).toEqual([]);
    expect([...p.sent].sort()).toEqual([
      'google close_convert_lead 2149',
      'google close_convert_lead 2149',
      'google qualify_lead',
      'google qualify_lead',
      'google qualify_lead',
      'google qualify_lead',
      'meta Purchase 2149',
      'meta Purchase 2149',
    ]);
    for (const id of [noLog, noRecord]) {
      expect(await ledger(id)).toEqual(['ga4 close_convert_lead ok x1', 'ga4 qualify_lead ok x1', 'meta store_purchase ok x1']);
      expect(await saved(id)).toMatchObject({ reported_cents: 214900 });
    }
    expect(await ledger(neverRan)).toEqual(['ga4 qualify_lead ok x1']);
    expect(await ledger(website)).toEqual(['ga4 qualify_lead ok x1']);
    // The others were not touched: nothing sent, nothing written.
    for (const id of [longAgo, noShow, erased]) expect(await ledger(id), String(id)).toEqual([]);

    // The next night has nothing to do.
    p.sent.length = 0;
    expect((await sweep(p)).result).toEqual(NOTHING_FOUND);
    expect(p.sent).toEqual([]);

    // A report that is still without a line after a night (the log was down
    // again) is found again the night after, until its three days are up.
    const stillDown = await booked();
    await sale(stillDown);
    const blind: ReportTools['sendOnce'] = (key, send) => sendOnceWith(down, key, send);
    const dark = await sweep(p, { report: (id) => reportSteps({ ...p.tools, sendOnce: blind }, id) });
    expect(dark.result).toEqual({ found: 1, tried: 1, delivered: 0, errors: 0, nothingToSend: 0, leftForLater: 0 });
    expect(await ledger(stillDown)).toEqual([]);
    expect((await sweep(p)).result).toEqual({ found: 1, tried: 1, delivered: 1, errors: 0, nothingToSend: 0, leftForLater: 0 });
    expect(await ledger(stillDown)).toHaveLength(3);
  });

  test('an erase that stops part way, wherever it stops, never has the nightly job report the person a second time', async () => {
    await db.q`delete from tracking_sends`;
    await db.q`delete from booking_outcomes`;
    const p = platforms();

    // The script's two steps, on a connection that drops at the given
    // statement (the first is 1). Returns that statement, or null when the
    // script got to its end before it.
    const eraseUntil = async (email: string, dropsAt: number): Promise<string | null> => {
      let asked = 0;
      let droppedAt: string | null = null;
      const q: Q = <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
        asked += 1;
        if (asked < dropsAt) return db.q<T>(strings, ...values);
        droppedAt ??= strings.join('?').replace(/\s+/g, ' ').trim();
        return Promise.reject(new Error('connection lost'));
      };
      const found = await findPerson(db.q, email);
      try {
        await eraseTracking(q, found);
        await eraseOrigins(q, found);
      } catch (err) {
        expect(String(err)).toContain('connection lost');
      }
      return droppedAt;
    };

    // One person per place the script can stop at, each with a visit, a
    // showroom sale and a sale paid on the website, all reported today. The
    // notes hold a click id and a "came from" line, so no statement is idle.
    const stops: string[] = [];
    for (let dropsAt = 1; ; dropsAt++) {
      const email = `stop-${dropsAt}@example.com`;
      const ids = [await booked(), await booked(), await booked()];
      await db.q`
        update reservations
           set email = ${email}, notes = ${'firm please [gclid: Cj0OLDNOTE] [came from: Google ad]'}
         where id = any(${ids}::bigint[])
      `;
      await visit(ids[0], 'showed');
      await sale(ids[1]);
      await sale(ids[2], 139900, 'website');
      for (const id of ids) await p.run(id);
      expect([...p.sent].sort()).toEqual([ALL_THREE[0], ALL_THREE[1], ALL_THREE[1], ALL_THREE[1], ALL_THREE[2]]);
      p.sent.length = 0;

      const droppedAt = await eraseUntil(email, dropsAt);
      const lines = await Promise.all(ids.map(ledger));

      // The night comes before anybody runs the script again. Google and Meta
      // hear nothing, and no line about the person is written.
      const night = (await sweep(p)).result;
      expect(p.sent, `stopped at: ${droppedAt}`).toEqual([]);
      expect(night, `stopped at: ${droppedAt}`).toEqual(NOTHING_FOUND);
      expect(await Promise.all(ids.map(ledger))).toEqual(lines);

      // The next run finds what is left, the lines of the visits included, and finishes.
      expect(await eraseUntil(email, Infinity)).toBeNull();
      expect(await Promise.all(ids.map(ledger))).toEqual([[], [], []]);
      const left = await findPerson(db.q, email);
      expect([left.contexts, left.outcomes, left.sends, left.noteRefs, left.cameFromRefs, left.unmarked]).toEqual([[], [], [], [], [], []]);
      expect((await sweep(p)).result).toEqual(NOTHING_FOUND);
      expect(p.sent).toEqual([]);

      if (droppedAt === null) break;
      stops.push(droppedAt);
    }
    // It did stop at each table the script changes for a booking.
    for (const change of ['delete from tracking_sends', 'delete from booking_outcomes', 'update reservations', 'delete from tracking_context', 'insert into tracking_context']) {
      expect(stops.some((s) => s.includes(change)), change).toBe(true);
    }
  });

  // ── The whole night ───────────────────────────────────────────────────────
  // lib/marketing-job-steps.ts `dailyJobSteps`: the clean-up, the retry and the
  // alert as the nightly run strings them together. lib/marketing-jobs.ts
  // hands it the live database, `reportOutcome` and the real alert; here it
  // gets this test's database, the same run with made-up platforms, and an
  // alert that only notes it was asked.

  /** What happened in one night, in order: every question put to the database, every booking run, the alert. */
  function night(p: Platforms, other: Partial<JobTools> = {}) {
    const log: string[] = [];
    const asked: Q = <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
      log.push(`sql ${strings.join(' ').replace(/\s+/g, ' ').trim()}`);
      return db.q<T>(strings, ...values);
    };
    const tools: JobTools = {
      production: true,
      q: asked,
      reporting: () => ({ switchOn: true, production: true, gaReady: true, metaReady: true }),
      report: (id) => {
        log.push(`report ${id}`);
        return reportSteps(p.tools, id);
      },
      alert: async () => {
        log.push('alert');
      },
      ...other,
    };
    return { log, run: () => quietly(() => dailyJobSteps(tools)) };
  }
  const CLEAN_UP = /^sql (with done as \( update tracking_context|with gone as \( delete from tracking_sends|with gone as \(delete from rate_limits|with done as \( update reservations)/;
  const RETRY_READ = 'left join tracking_sends s on s.platform = w.platform and s.event = w.event and s.ref = o.reservation_id::text';
  const CLEAN = { contextIdsCleared: 0, sendsDeleted: 0, rateLimitsDeleted: 0, notesCleaned: 0 };

  let stillRefused = 0;

  test('the nightly run cleans up, then sends the refused sale again, then checks whether the team needs an email', async () => {
    await db.q`delete from tracking_sends`;
    await db.q`delete from booking_outcomes`;
    const p = platforms();
    p.answers.meta = () => REFUSED;
    stillRefused = await booked();
    await sale(stillRefused);
    await p.run(stillRefused);
    p.answers.meta = () => ACCEPTED;
    p.sent.length = 0;
    // A line of the log that is past its ninety days, for the clean-up to take.
    await db.q`insert into tracking_sends (platform, event, ref, state, last_at) values ('meta', 'Schedule', 'old-1', 'ok', now() - interval '91 days')`;

    const first = night(p);
    const { result, errors } = await first.run();
    expect(errors).toEqual([]);
    expect(result).toEqual({
      ran: true,
      ...CLEAN,
      sendsDeleted: 1,
      refusedReports: { found: 1, tried: 1, delivered: 1, errors: 0, nothingToSend: 0, leftForLater: 0 },
      alert: 'checked',
    });
    expect(p.sent).toEqual(['meta Purchase 2149']);
    expect(await ledger(stillRefused)).toContain('meta store_purchase ok x2');

    // The order of the night: all four clean-up statements, the question
    // "what was refused?", the booking, and the alert last of all, so its
    // email counts what is still refused after the retry.
    const cleanUps = first.log.flatMap((line, i) => (CLEAN_UP.test(line) ? [i] : []));
    const read = first.log.findIndex((line) => line.includes(RETRY_READ));
    const ran = first.log.indexOf(`report ${stillRefused}`);
    expect(cleanUps).toEqual([0, 1, 2, 3]);
    expect(read).toBe(4);
    expect(ran).toBe(5);
    expect(first.log.indexOf('alert')).toBe(first.log.length - 1);
    expect(first.log.filter((line) => line === 'alert')).toHaveLength(1);

    // The next night has nothing to send, and still cleans up and checks.
    p.sent.length = 0;
    const second = night(p);
    expect((await second.run()).result).toEqual({ ran: true, ...CLEAN, refusedReports: NOTHING_FOUND, alert: 'checked' });
    expect(second.log.filter((line) => line.startsWith('report'))).toEqual([]);
    expect(p.sent).toEqual([]);
  });

  test('with the owner\'s switch off the nightly run asks the database nothing about refused reports, and off the live site it does nothing at all', async () => {
    const p = platforms();
    p.answers.meta = () => REFUSED;
    stillRefused = await booked();
    await sale(stillRefused);
    await p.run(stillRefused);
    p.answers.meta = () => ACCEPTED;
    p.sent.length = 0;

    // Switched off: the clean-up and the alert are not the switch's business and still run.
    for (const facts of [
      { switchOn: false, production: true, gaReady: true, metaReady: true },
      { switchOn: true, production: false, gaReady: true, metaReady: true },
    ]) {
      const off = night(p, { reporting: () => facts });
      const { result, errors } = await off.run();
      expect(result).toEqual({ ran: true, ...CLEAN, refusedReports: 'off', alert: 'checked' });
      expect(errors).toEqual([]);
      expect(off.log.filter((line) => CLEAN_UP.test(line))).toHaveLength(4);
      expect(off.log.filter((line) => line.includes('booking_outcomes'))).toEqual([]);
      expect(off.log.filter((line) => line.startsWith('report'))).toEqual([]);
      expect(off.log.at(-1)).toBe('alert');
    }

    // A preview may share the live database: no question, no booking, no alert, whatever the switch says.
    const preview = night(p, { production: false });
    expect((await preview.run()).result).toEqual({ ran: false });
    expect(preview.log).toEqual([]);

    expect(p.sent).toEqual([]);
    expect(await ledger(stillRefused)).toContain('meta store_purchase failed OAuthException_190 x1');
  });

  test('a slow night: the retry waits for tomorrow, a retry that hangs is left behind, and the alert is checked every time', async () => {
    // `stillRefused` of the test above is waiting, and Meta would take it.
    const p = platforms();

    // The database stops answering at the first clean-up statement: the other
    // three are not tried, and neither is the retry.
    const silent: Q = () => new Promise(() => {});
    const stuck = night(p, { q: silent, timing: { stepMs: 40 } });
    const stuckNight = await stuck.run();
    expect(stuckNight.result).toEqual({
      ran: true,
      contextIdsCleared: 'timed_out',
      sendsDeleted: 'not_run',
      rateLimitsDeleted: 'not_run',
      notesCleaned: 'not_run',
      refusedReports: 'not_run',
      alert: 'checked',
    });
    expect(stuckNight.errors).toHaveLength(1);
    expect(stuck.log).toEqual(['alert']);

    // It answers, but the clean-up took six seconds where it usually takes
    // well under one: the retry is left for a better night.
    let clock = 0;
    const slow = night(p, { clock: () => (clock += 6000) });
    expect((await slow.run()).result).toEqual({ ran: true, ...CLEAN, refusedReports: 'not_run', alert: 'checked' });
    expect(slow.log.filter((line) => line.includes(RETRY_READ) || line.startsWith('report'))).toEqual([]);
    expect(slow.log.at(-1)).toBe('alert');
    expect(p.sent).toEqual([]);

    // A database that fails outright fails fast: every step says so, nothing is thrown, the alert is still checked.
    const broken = night(p, { q: down });
    const brokenNight = await broken.run();
    expect(brokenNight.result).toEqual({
      ran: true,
      contextIdsCleared: 'failed',
      sendsDeleted: 'failed',
      rateLimitsDeleted: 'failed',
      notesCleaned: 'failed',
      refusedReports: { ...NOTHING_FOUND, stopped: 'error' },
      alert: 'checked',
    });
    expect(brokenNight.errors).toHaveLength(5);
    // Before the first booking after the release there are no tables: nothing to do, nothing to complain about.
    const noTables: Q = async () => {
      throw Object.assign(new Error('relation "tracking_sends" does not exist'), { code: '42P01' });
    };
    const fresh = await night(p, { q: noTables }).run();
    expect(fresh.result).toEqual({
      ran: true,
      contextIdsCleared: 'no_table',
      sendsDeleted: 'no_table',
      rateLimitsDeleted: 'no_table',
      notesCleaned: 'no_table',
      refusedReports: NOTHING_FOUND,
      alert: 'checked',
    });
    expect(fresh.errors).toEqual([]);

    // A booking whose report never comes back: the night stops waiting, says so, and goes on to the alert.
    const hanging = night(p, { report: () => new Promise(() => {}), timing: { retryWaitMs: 150 } });
    const hangingNight = await hanging.run();
    expect(hangingNight.result).toEqual({ ran: true, ...CLEAN, refusedReports: 'timed_out', alert: 'checked' });
    expect(hangingNight.errors).toHaveLength(1);
    expect(hangingNight.errors[0]).toContain('retry of refused reports failed');
    expect(hanging.log.filter((line) => line === 'alert')).toHaveLength(1);

    // The alert itself failing or hanging cannot fail the night either.
    const noMail = await night(p, { reporting: () => ({ switchOn: false, production: true, gaReady: true, metaReady: true }), alert: () => Promise.reject(new Error('mail service down')) }).run();
    expect(noMail.result).toEqual({ ran: true, ...CLEAN, refusedReports: 'off', alert: 'failed' });
    const mailHangs = await night(p, { reporting: () => ({ switchOn: false, production: true, gaReady: true, metaReady: true }), alert: () => new Promise(() => {}), timing: { alertMs: 40 } }).run();
    expect(mailHangs.result).toEqual({ ran: true, ...CLEAN, refusedReports: 'off', alert: 'failed' });

    // Through all of that nothing was sent, and the refused sale is still waiting for an ordinary night.
    expect(p.sent).toEqual([]);
    expect(await ledger(stillRefused)).toContain('meta store_purchase failed OAuthException_190 x1');
    expect((await night(p).run()).result).toMatchObject({ refusedReports: { found: 1, tried: 1, delivered: 1 } });
  });

  test('a night that ran long before the housekeeping: what is left of the minute decides what is started, and the alert is checked every time', async () => {
    // A showroom sale Meta refused is waiting for the retry, and Meta would take it now.
    const p = platforms();
    p.answers.meta = () => REFUSED;
    const waiting = await booked();
    await sale(waiting);
    await p.run(waiting);
    p.answers.meta = () => ACCEPTED;
    p.sent.length = 0;
    const { stepMs, retryWaitMs, alertMs } = JOB_TIMING;
    const NOT_RUN = { contextIdsCleared: 'not_run', sendsDeleted: 'not_run', rateLimitsDeleted: 'not_run', notesCleaned: 'not_run' };

    // The order check and the look at refunds before it ran long. What is left
    // is one millisecond short of the retry at its longest plus the alert. The
    // clean-up still fits, and is quick. The retry is left for tomorrow night,
    // and the database is not even asked what was refused.
    const tight = night(p, { leftMs: retryWaitMs + alertMs - 1, clock: () => 0 });
    expect((await tight.run()).result).toEqual({ ran: true, ...CLEAN, refusedReports: 'not_run', alert: 'checked' });
    expect(tight.log.filter((line) => CLEAN_UP.test(line))).toHaveLength(4);
    expect(tight.log.filter((line) => line.includes(RETRY_READ) || line.startsWith('report'))).toEqual([]);
    expect(tight.log.at(-1)).toBe('alert');

    // The time runs out during the clean-up: 22 seconds left, and each
    // statement takes four by this clock. A statement is only started while
    // there is time for it (five seconds at most) and the alert (ten).
    let now = 0;
    let statements = 0;
    const fourSecondsEach: Q = <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
      now += 4000;
      statements += 1;
      return db.q<T>(strings, ...values);
    };
    const during = night(p, { q: fourSecondsEach, leftMs: 22_000, clock: () => now });
    expect((await during.run()).result).toEqual({
      ran: true,
      // Started with 22 seconds left, and with 18.
      contextIdsCleared: 0,
      sendsDeleted: 0,
      // With 14 left, not started.
      rateLimitsDeleted: 'not_run',
      notesCleaned: 'not_run',
      refusedReports: 'not_run',
      alert: 'checked',
    });
    expect(statements).toBe(2);
    expect(during.log).toEqual(['alert']);

    // Next to nothing left, or less than nothing: the alert is all that is tried.
    for (const leftMs of [stepMs + alertMs - 1, 3000, 0, -20_000]) {
      const late = night(p, { leftMs, clock: () => 0 });
      expect((await late.run()).result, String(leftMs)).toEqual({ ran: true, ...NOT_RUN, refusedReports: 'not_run', alert: 'checked' });
      expect(late.log, String(leftMs)).toEqual(['alert']);
    }

    // Through all of that nothing was sent, and the refused sale is still waiting.
    expect(p.sent).toEqual([]);
    expect(await ledger(waiting)).toContain('meta store_purchase failed OAuthException_190 x1');

    // With exactly enough left the retry runs, as on any night.
    const enough = night(p, { leftMs: retryWaitMs + alertMs, clock: () => 0 });
    const { result, errors } = await enough.run();
    expect(errors).toEqual([]);
    expect(result).toEqual({
      ran: true,
      ...CLEAN,
      refusedReports: { found: 1, tried: 1, delivered: 1, errors: 0, nothingToSend: 0, leftForLater: 0 },
      alert: 'checked',
    });
    expect(p.sent).toEqual(['meta Purchase 2149']);
    expect(enough.log.at(-1)).toBe('alert');
  });

  test('the nightly run leaves the order check its minute: at the very worst its own parts take 33 seconds', () => {
    const { stepMs, quickMs, retryMs, retryWaitMs, alertMs } = JOB_TIMING;
    // A slow database: four clean-up statements, no retry, the alert.
    expect(4 * stepMs + alertMs).toBe(30_000);
    // A quick one: the clean-up inside its quick limit, the retry, the alert.
    expect(quickMs + retryWaitMs + alertMs).toBe(33_000);
    // A report that is on its way gets the ten seconds a platform is given to answer.
    expect(retryWaitMs - retryMs).toBeGreaterThanOrEqual(10_000);
    expect(quickMs).toBeLessThanOrEqual(stepMs);
  });
});

// ── The screen ──────────────────────────────────────────────────────────────

const SCREEN = '/admin/marketing/bookings';
const FILES = '/api/admin/marketing/offline-conversions';
const BOOKINGS_TITLE = 'Bookings · Admin · Busby';

// Every scan and every press of an outcome button goes through tests/helpers.ts
// (`expectNoSevereViolations`, `pressAndWait`), which says why.

test.describe('the bookings screen', () => {
  test.use({ httpCredentials: ADMIN });
  test.skip(!ADMIN.username || !ADMIN.password, 'this server has no admin password (PW_NO_ADMIN)');

  const today = () => chicagoDay(new Date());
  const row = (page: Page, id: number) => page.locator(`#booking-${id}`);

  test('with sample data it shows every kind of booking, marked as a sample', async ({ page }) => {
    await page.goto(`${SCREEN}?demo=1`);
    await expect(page.getByRole('heading', { level: 1, name: /Bookings/ })).toBeVisible();
    await expect(page.getByText('Sample data', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Bookings', exact: true })).toHaveAttribute('aria-current', 'page');
    // Nothing is ever reported from a test server.
    await expect(page.getByText('Showroom sales to Google and Meta: Off')).toBeVisible();

    const sample = sampleBookings(new Date());
    await expect(page.locator('tbody tr')).toHaveCount(sample.length);
    await expect(page.locator('tbody tr td:nth-child(2)')).toHaveText(sample.map((b) => b.name));

    // Where each came from.
    await expect(row(page, 412)).toContainText('Paid Search');
    await expect(row(page, 412)).toContainText('Google ad');
    await expect(row(page, 412)).toContainText('winter-sale · mattress store elmhurst');
    await expect(row(page, 412)).toContainText('/sale-booking');
    await expect(row(page, 407)).toContainText('Entered by staff');
    await expect(row(page, 406).locator('td').nth(3)).toHaveText(/Unknown/);
    await expect(row(page, 405)).toContainText('Opted out');
    // A channel is named the way the overview names it, never by the bucket's
    // short name, and a second line is there only when it adds something.
    const from = (id: number) => row(page, id).locator('td').nth(3).locator('> div');
    await expect(from(408)).toHaveText(['Typed the address or a bookmark']);
    await expect(from(404).nth(0)).toHaveText('QR codes, mailers, TV');
    await expect(from(404).nth(1)).toHaveText('QR code');
    await expect(from(409).nth(0)).toHaveText('Email');
    await expect(from(409).nth(1)).not.toHaveText('Email');
    await expect(page.locator('tbody td:nth-child(4) > div').filter({ hasText: /^(Direct|Own|Offline|Referral|Display|Paid Other)$/ })).toHaveCount(0);

    // What staff recorded: the button for it is lit.
    await expect(row(page, 410).getByRole('button', { name: 'Showed' })).toHaveAttribute('aria-pressed', 'true');
    await expect(row(page, 410).getByRole('button', { name: 'No-show' })).toHaveAttribute('aria-pressed', 'false');
    await expect(row(page, 408).getByRole('button', { name: 'No-show' })).toHaveAttribute('aria-pressed', 'true');
    await expect(row(page, 407).getByRole('button', { name: 'Cancelled' })).toHaveAttribute('aria-pressed', 'true');
    for (const name of ['Showed', 'No-show', 'Cancelled']) {
      await expect(row(page, 412).getByRole('button', { name })).toHaveAttribute('aria-pressed', 'false');
    }
    // The buttons of one booking are grouped under the guest's name.
    const mayas = page.getByRole('group', { name: 'Maya Thompson' });
    for (const name of ['Showed', 'No-show', 'Cancelled']) await expect(mayas.getByRole('button', { name })).toBeVisible();
    await expect(mayas.locator('summary')).toHaveText('Bought');

    // A recorded sale is not undone by one stray tap: its other outcomes are one press further away.
    const carlos = row(page, 409);
    await expect(carlos.getByRole('button', { name: 'Cancelled' })).toBeHidden();
    await carlos.locator('summary', { hasText: 'Change outcome' }).click();
    for (const name of ['Showed', 'No-show', 'Cancelled']) {
      await expect(carlos.getByRole('button', { name })).toBeVisible();
      await expect(carlos.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'false');
    }
    await expect(page.locator('summary', { hasText: 'Change outcome' })).toHaveCount(sample.filter((b) => b.outcome === 'sold').length);

    // A reported sale, a sale paid online, an online order waiting to be matched.
    await expect(row(page, 409)).toContainText('Bought $2,149.00 · In showroom');
    await expect(row(page, 409)).toContainText(/Reported \$2,149\.00 on [A-Z][a-z]{2} \d{1,2}/);
    await expect(row(page, 406)).toContainText('Bought $1,299.00 · On the website · BB-SAMPLE-M3PQ7R');
    await expect(row(page, 406)).not.toContainText('Bought online');
    await expect(row(page, 411)).toContainText('Bought online · BB-SAMPLE-7KQ2MX · $1,499.00');
    await expect(row(page, 404)).toContainText('Bought $3,200.00 · In showroom');
    await expect(row(page, 404)).not.toContainText('Reported');

    // The two files, with what is in them.
    const ads = page.getByRole('link', { name: /Google Ads file/ });
    await expect(ads).toHaveAttribute('href', `${FILES}?format=google-ads&days=90&demo=1`);
    await expect(ads).toContainText('1 sale, 1 left out');
    const dataManager = page.getByRole('link', { name: /Data Manager file/ });
    await expect(dataManager).toHaveAttribute('href', `${FILES}?format=data-manager&days=90&demo=1`);
    await expect(dataManager).toContainText('2 sales, 1 left out');
    // Each button says, in its title, why sales are not in its file: the one
    // "left out" has a click id that is not one, and the Google Ads file also
    // lacks the sale that did not start with a Google ad.
    await expect(ads).toHaveAttribute('title', 'Not in the file: broken click id (1), no Google click id (1)');
    await expect(dataManager).toHaveAttribute('title', 'Not in the file: broken click id (1)');
  });

  test('the path of a booking opens to list each arrival with its date', async ({ page }) => {
    await page.goto(`${SCREEN}?demo=1`);
    const maya = row(page, 412);
    const path = maya.locator('details', { has: page.locator('summary', { hasText: 'Path' }) });
    await expect(path.locator('summary')).toContainText('(3)');
    await expect(path.locator('li').first()).toBeHidden();
    await path.locator('summary').click();
    await expect(path.locator('li')).toHaveCount(3);
    await expect(path.locator('li').nth(0)).toHaveText(/^[A-Z][a-z]{2} \d{1,2}Instagram ad$/);
    await expect(path.locator('li').nth(1)).toHaveText(/^[A-Z][a-z]{2} \d{1,2}Google ad$/);
    // Oldest first: the ad that brought him, then the email he booked from.
    const carlosPath = row(page, 409).locator('details', { has: page.locator('summary', { hasText: 'Path' }) });
    await carlosPath.locator('summary').click();
    await expect(carlosPath.locator('li')).toHaveText([/Google ad$/, /Email$/]);
    // A staff booking with no arrivals has no path to open.
    await expect(row(page, 407).locator('summary', { hasText: 'Path' })).toHaveCount(0);
  });

  test('"Bought" opens the amount, the sale date and where it was paid, each with a sensible start', async ({ page }) => {
    await page.goto(`${SCREEN}?demo=1`);
    const open = async (id: number) => {
      const r = row(page, id);
      await expect(r.getByLabel('Amount ($)')).toBeHidden();
      await r.locator('summary', { hasText: 'Bought' }).click();
      await expect(r.getByLabel('Amount ($)')).toBeVisible();
      return r;
    };

    // A visit still to come: a sale cannot be dated in the future, so today.
    const maya = await open(412);
    await expect(maya.getByLabel('Amount ($)')).toHaveValue('');
    await expect(maya.getByLabel('Sale date')).toHaveValue(today());
    await expect(maya.getByLabel('Sale date')).toHaveAttribute('max', today());
    await expect(maya.getByRole('radio', { name: 'In showroom' })).toBeChecked();
    await expect(maya.getByRole('radio', { name: 'On the website' })).not.toBeChecked();

    // Yesterday's visit, and the same person has since ordered online.
    const daniel = await open(411);
    await expect(daniel.getByLabel('Sale date')).toHaveValue(addDays(today(), -1));
    await expect(daniel.getByRole('radio', { name: 'On the website' })).toBeChecked();

    // A recorded sale opens with what was recorded.
    const carlos = await open(409);
    await expect(carlos.getByLabel('Amount ($)')).toHaveValue('2149.00');
    await expect(carlos.getByLabel('Sale date')).toHaveValue(addDays(today(), -3));
    await expect(carlos.getByRole('radio', { name: 'In showroom' })).toBeChecked();
    await expect(carlos.getByRole('button', { name: 'Save sale' })).toBeVisible();
  });

  test('pressing an outcome off the live site saves nothing and says so, next to the booking', async ({ page }) => {
    await page.goto(`${SCREEN}?demo=1`);
    await hydrated(page);
    await pressAndWait(page, row(page, 411).getByRole('button', { name: 'Showed' }));
    await expect(page).toHaveURL(/[?&]status=not_live&row=411#booking-411$/);
    await expect(page).toHaveURL(/[?&]demo=1/);
    await expect(row(page, 411).getByRole('alert')).toHaveText('Not saved: this is not the live site');
    // Nothing changed, and no other booking carries the message.
    await expect(row(page, 411).getByRole('button', { name: 'Showed' })).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('tbody').getByText('Not saved')).toHaveCount(1);
    await expect(page.getByText('Sample data', { exact: true })).toBeVisible();
    // The page as the press left it is as readable as the page as it opened.
    await expectNoSevereViolations(page, BOOKINGS_TITLE);
  });

  test('the server checks a sale itself: a wrong amount or a date in the future is refused even when the browser lets it through', async ({ page }) => {
    await page.goto(`${SCREEN}?demo=1`);
    await hydrated(page);
    const sale = async (amount: string, date: string) => {
      const r = row(page, 404);
      // The form may still be open from the press before.
      if (!(await r.getByLabel('Amount ($)').isVisible())) await r.locator('summary', { hasText: 'Bought' }).click();
      // Take away the browser's own checks, as a meddling visitor could.
      await r.locator('form', { has: page.getByLabel('Amount ($)') }).evaluate((form) => {
        form.setAttribute('novalidate', '');
        for (const input of form.querySelectorAll('input')) {
          input.removeAttribute('pattern');
          input.removeAttribute('max');
          input.removeAttribute('min');
        }
      });
      await r.getByLabel('Amount ($)').fill(amount);
      await r.getByLabel('Sale date').fill(date);
      await pressAndWait(page, r.getByRole('button', { name: 'Save sale' }));
    };

    await sale('99999999', today());
    await expect(page).toHaveURL(/[?&]status=amount&row=404/);
    await expect(row(page, 404).getByRole('alert')).toHaveText('Not saved: the amount must be from $1 to $25,000');

    await sale('1299.00', addDays(today(), 2));
    await expect(page).toHaveURL(/[?&]status=date&row=404/);
    await expect(row(page, 404).getByRole('alert')).toHaveText('Not saved: the sale date must be from the booking date to today');

    // A sale the form would accept gets as far as "not the live site".
    await sale('1299.00', today());
    await expect(page).toHaveURL(/[?&]status=not_live&row=404/);
  });

  test('every button works as a plain form, with scripts switched off', async ({ browser }) => {
    // "Reduce motion", so the jump back to the pressed booking is a jump and not a
    // glide: a button cannot be pressed reliably while the page is still gliding.
    const context = await browser.newContext({ javaScriptEnabled: false, httpCredentials: ADMIN, reducedMotion: 'reduce' });
    const page = await context.newPage();
    try {
      await page.goto(`${LOCAL}${SCREEN}?demo=1&view=waiting`);
      // "Needs an outcome": only yesterday's visit with nothing recorded.
      await expect(page.locator('tbody tr')).toHaveCount(1);
      await pressAndWait(page, row(page, 411).getByRole('button', { name: 'No-show' }));
      await expect(page).toHaveURL(/view=waiting&demo=1&status=not_live&row=411#booking-411$/);
      await expect(row(page, 411).getByRole('alert')).toHaveText('Not saved: this is not the live site');

      await row(page, 411).locator('summary', { hasText: 'Bought' }).click();
      await row(page, 411).getByLabel('Amount ($)').fill('1499');
      await pressAndWait(page, row(page, 411).getByRole('button', { name: 'Save sale' }));
      // The page came back fresh: the sale form is closed again, and the answer is the same.
      await expect(row(page, 411).getByLabel('Amount ($)')).toBeHidden();
      await expect(page).toHaveURL(/status=not_live&row=411/);
      await expect(row(page, 411).getByRole('alert')).toHaveText('Not saved: this is not the live site');

      // The list links are plain links too.
      await page.getByRole('link', { name: 'All', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`${SCREEN}\\?demo=1$`));
      await expect(page.locator('tbody tr')).toHaveCount(sampleBookings(new Date()).length);
    } finally {
      await context.close();
    }
  });

  test('without a database the screen still opens and says the bookings could not be loaded', async ({ page }) => {
    for (const address of [SCREEN, `${SCREEN}?view=waiting`, `${SCREEN}?page=3`, `${SCREEN}?status=saved&row=12`]) {
      const response = await page.goto(address);
      expect(response?.status(), address).toBe(200);
      await expect(page.getByRole('heading', { level: 1, name: 'Bookings' })).toBeVisible();
      await expect(page.getByText('Bookings could not be loaded. Try again in a minute.')).toBeVisible();
      await expect(page.getByText('Sample data')).toHaveCount(0);
      await expect(page.locator('table')).toHaveCount(0);
    }
    // Showroom reporting is off here, so there are no files to offer: no link to either.
    await expect(page.getByText('Showroom sales to Google and Meta: Off')).toBeVisible();
    await expect(page.getByRole('link', { name: /file \(CSV\)/ })).toHaveCount(0);
    await expect(page.locator(`a[href*="${FILES}"]`)).toHaveCount(0);
    // A result with no booking on screen to hang it on is shown at the top.
    await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toHaveText('Saved');
  });

  test('the address cannot put words on the screen', async ({ page }) => {
    await page.goto(`${SCREEN}?demo=1&status=${encodeURIComponent('<b>hacked</b>')}&row=411`);
    await expect(page.locator('tbody tr')).toHaveCount(sampleBookings(new Date()).length);
    await expect(page.getByText('hacked')).toHaveCount(0);
    await page.goto(`${SCREEN}?demo=1&status=toString&row=411`);
    await expect(row(page, 411).getByRole('alert')).toHaveCount(0);
    await expect(row(page, 411).getByRole('status')).toHaveCount(0);
  });

  for (const width of [1280, 390]) {
    test(`axe: the sample screen at ${width} px, closed and with everything opened`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${SCREEN}?demo=1&status=not_live&row=411`);
      await expect(page.locator('tbody tr')).toHaveCount(sampleBookings(new Date()).length);
      await expectNoSevereViolations(page, BOOKINGS_TITLE);

      // Every disclosure open: the sale forms and the paths.
      await page.evaluate(() => {
        for (const d of document.querySelectorAll('details')) d.open = true;
      });
      await expect(row(page, 412).getByLabel('Amount ($)')).toBeVisible();
      await expectNoSevereViolations(page, BOOKINGS_TITLE);

      // Nothing runs off the side of the page.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }

  test('axe: the screen with nothing to show', async ({ page }) => {
    await page.goto(SCREEN);
    await expect(page.getByText('Bookings could not be loaded. Try again in a minute.')).toBeVisible();
    await expectNoSevereViolations(page, BOOKINGS_TITLE);
  });
});

// ── The download ────────────────────────────────────────────────────────────

test.describe('downloading the files', () => {
  test.use({ httpCredentials: ADMIN });
  test.skip(!ADMIN.username || !ADMIN.password, 'this server has no admin password (PW_NO_ADMIN)');

  const STAMP = String.raw`\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}`;
  // The Data Manager file names no time zone, so each of its times carries the showroom's distance from UTC.
  const OFFSET_STAMP = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-0[56]:00`;

  test('the Google Ads file comes as a CSV download that is never cached', async ({ request }) => {
    const res = await request.get(`${LOCAL}${FILES}?format=google-ads&days=30&demo=1`, { maxRedirects: 0 });
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers()['content-disposition']).toMatch(/^attachment; filename="showroom-sales-google-ads-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers()['cache-control']).toBe('no-store');
    const lines = (await res.text()).split('\r\n');
    expect(lines[0]).toBe('Parameters:TimeZone=America/Chicago');
    expect(lines[1]).toBe(GOOGLE_ADS_HEADERS.join(','));
    expect(lines[2]).toMatch(new RegExp(`^SAMPLE-gclid-1,Showroom sale,${STAMP},2149\\.00,USD,sale-409$`));
    expect(lines.slice(3)).toEqual(['']);
  });

  test('the Data Manager file holds hashes, never an address or a number as typed', async ({ request }) => {
    const res = await request.get(`${LOCAL}${FILES}?format=data-manager&demo=1`, { maxRedirects: 0 });
    expect(res.status()).toBe(200);
    expect(res.headers()['content-disposition']).toMatch(/^attachment; filename="showroom-sales-data-manager-\d{4}-\d{2}-\d{2}\.csv"$/);
    const body = await res.text();
    const lines = body.split('\r\n');
    expect(lines[0]).toBe(DATA_MANAGER_HEADERS.join(','));
    expect(lines[1]).toMatch(new RegExp(`^Showroom sale,${OFFSET_STAMP},3200\\.00,USD,sale-404,,,,[0-9a-f]{64},[0-9a-f]{64}$`));
    expect(lines[2]).toMatch(new RegExp(`^Showroom sale,${OFFSET_STAMP},2149\\.00,USD,sale-409,SAMPLE-gclid-1,,,[0-9a-f]{64},[0-9a-f]{64}$`));
    // Read with no knowledge of Chicago, the first sale happened at 5:30 PM
    // there, seven days before the file was made (eight, if midnight fell
    // between the download and this line).
    const soldAt = new Date(lines[1].split(',')[1]);
    expect(chicagoStamp(soldAt)).toMatch(/ 17:30:00$/);
    const today = chicagoDay(new Date());
    expect([addDays(today, -7), addDays(today, -8)]).toContain(chicagoDay(soldAt));
    expect(lines.slice(3)).toEqual(['']);
    for (const typed of ['@', 'example.com', '6305550', '=SUM']) expect(body, typed).not.toContain(typed);
  });

  test('a format it does not know is refused, and with showroom reporting switched off there is no file of real sales', async ({ request }) => {
    for (const query of ['', '?format=xlsx', '?format=google-ads%0d%0a', '?demo=1']) {
      const res = await request.get(`${LOCAL}${FILES}${query}`, { maxRedirects: 0 });
      expect(res.status(), query).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'Pass ?format=google-ads or ?format=data-manager.' });
    }
    // The test server is not the live site and has no TRACK_STORE_SALES: the
    // switch is off. Only the made-up sample (demo=1, exactly) can be downloaded.
    for (const query of ['?format=google-ads', '?format=data-manager', '?format=data-manager&days=7', '?format=google-ads&days=abc', '?format=google-ads&demo=true']) {
      const res = await request.get(`${LOCAL}${FILES}${query}`, { maxRedirects: 0 });
      expect(res.status(), query).toBe(403);
      expect(res.headers()['content-disposition']).toBeUndefined();
      expect(res.headers()['cache-control']).toBe('no-store');
      expect(await res.text()).toBe('Showroom sales are switched off, so there is no file to download.');
    }
  });
});

// ── Who may press, and who may download ─────────────────────────────────────

test.describe('the gate in front of the outcome buttons and the files', () => {
  // No sign-in is remembered here: each request says exactly who it claims to be.
  test.skip(!ADMIN.username || !ADMIN.password, 'this server has no admin password (PW_NO_ADMIN)');

  const authorization = `Basic ${Buffer.from(`${ADMIN.username}:${ADMIN.password}`, 'utf8').toString('base64')}`;

  /** The hidden field every outcome form carries, which tells the server which action a plain form post is for. */
  async function actionField(request: APIRequestContext): Promise<string> {
    const html = await (await request.get(`${LOCAL}${SCREEN}?demo=1`, { headers: { authorization } })).text();
    const field = /name="(\$ACTION_ID_[0-9a-f]+)"/.exec(html)?.[1];
    expect(field, 'the form carries the id of its action').toBeTruthy();
    return field!;
  }

  test('a press that does not come from our own admin page is turned away', async ({ request }) => {
    const field = await actionField(request);
    const press = (headers: Record<string, string>) =>
      request.post(`${LOCAL}${SCREEN}?demo=1`, {
        headers,
        // The browser sends the action field empty. Its value is never read.
        multipart: { [field]: '1', booking: '411', outcome: 'showed', page: '1', view: 'all', demo: '1' },
        maxRedirects: 0,
      });

    // From our own page: accepted, and answered with the way back to the booking.
    const own = await press({ authorization, origin: LOCAL });
    expect(own.status()).toBe(303);
    expect(own.headers().location).toBe(`${SCREEN}?demo=1&status=not_live&row=411#booking-411`);

    // The same press from another site's page, from a sandboxed frame, or from no page at all.
    const forged: Array<Record<string, string>> = [
      { authorization, origin: 'https://evil.example' },
      { authorization, origin: `http://evil.example:${new URL(LOCAL).port}` },
      { authorization, origin: 'null' },
      { authorization },
    ];
    for (const headers of forged) {
      const res = await press(headers);
      expect(res.status(), String(headers.origin)).toBeGreaterThanOrEqual(400);
      expect(res.headers().location ?? '', String(headers.origin)).not.toContain('status=');
    }

    // And without the password the gate answers before the action is even looked at.
    const strangers: Array<Record<string, string>> = [{ origin: LOCAL }, { origin: LOCAL, authorization: `${authorization}x` }];
    for (const headers of strangers) {
      const res = await press(headers);
      expect(res.status()).toBe(401);
      expect(await res.text()).toBe('Authentication required.');
    }
  });

  test('only what the address may say comes back in the address', async ({ request }) => {
    const field = await actionField(request);
    const press = (fields: Record<string, string>) =>
      request.post(`${LOCAL}${SCREEN}`, { headers: { authorization, origin: LOCAL }, multipart: { [field]: '1', ...fields }, maxRedirects: 0 });

    const junk = await press({ booking: '12<script>', outcome: 'sold', page: '2&x=1', view: 'https://evil.example', demo: 'yes', amount: '5' });
    expect(junk.status()).toBe(303);
    expect(junk.headers().location).toBe(`${SCREEN}?status=booking`);

    const kept = await press({ booking: '77', outcome: 'refunded', page: '3', view: 'waiting', demo: '1' });
    expect(kept.headers().location).toBe(`${SCREEN}?page=3&view=waiting&demo=1&status=outcome&row=77#booking-77`);

    // An amount next to anything but a sale is refused, not dropped.
    const stray = await press({ booking: '77', outcome: 'no_show', amount: '1200' });
    expect(stray.headers().location).toBe(`${SCREEN}?status=amount&row=77#booking-77`);
    const noDate = await press({ booking: '77', outcome: 'sold', amount: '1200', paid_via: 'showroom' });
    expect(noDate.headers().location).toBe(`${SCREEN}?status=date&row=77#booking-77`);
    const noPlace = await press({ booking: '77', outcome: 'sold', amount: '1200', sold_on: '2026-01-05' });
    expect(noPlace.headers().location).toBe(`${SCREEN}?status=paid&row=77#booking-77`);
  });

  test('the files are behind the admin password', async ({ request }) => {
    for (const query of ['?format=google-ads&demo=1', '?format=data-manager&demo=1', '?format=google-ads']) {
      for (const headers of [{}, { authorization: `${authorization}x` }, { authorization: 'Basic' }] as Array<Record<string, string>>) {
        const res = await request.get(`${LOCAL}${FILES}${query}`, { headers, maxRedirects: 0 });
        expect(res.status(), query).toBe(401);
        expect(await res.text()).toBe('Authentication required.');
        expect(res.headers()['content-disposition']).toBeUndefined();
      }
    }
    const signedIn = await request.get(`${LOCAL}${FILES}?format=google-ads&demo=1`, { headers: { authorization }, maxRedirects: 0 });
    expect(signedIn.status()).toBe(200);
  });
});
