import AxeBuilder from '@axe-core/playwright';
import type { APIRequestContext, Page } from '@playwright/test';
import type { TrackingContextInput } from '../lib/marketing-db';
import { insertContext, selectContext } from '../lib/marketing-queries';
import {
  DATA_MANAGER_HEADERS,
  DEFAULT_CONVERSION_NAME,
  GOOGLE_ADS_HEADERS,
  conversionName,
  dataManagerFile,
  exportable,
  googleAdsFile,
  leftOutCount,
} from '../lib/offline-conversions';
import {
  countBookings,
  getBooking,
  linkedOrders,
  listBookings,
  markReported,
  setOutcome,
  soldForExport,
  type SoldRow,
} from '../lib/outcome-queries';
import { sampleBookings, sampleSold } from '../lib/outcome-sample';
import {
  REPORT_WINDOW_DAYS,
  chicagoDay,
  chicagoStamp,
  chicagoTime,
  isRealDate,
  parseAmount,
  parseOutcomeForm,
  planReport,
  saleTime,
  soldOnAllowed,
  type ReportBooking,
  type ReportContext,
  type ReportFacts,
  type ReportOutcome,
} from '../lib/outcome-shapes';
import { gaEventBody, metaEventBody } from '../lib/server-event-shapes';
import { addDays } from '../lib/slots';
import { RETENTION } from '../lib/tracking-config';
import { ADMIN, LOCAL, expect, hydrated, test } from './helpers';
import { makeTestDb, type TestDb } from './pg';

/**
 * What happens after a booking: the outcome staff record, the report of a
 * showroom sale to Google and Meta, and the two upload files for Google Ads.
 *
 * Three kinds of test:
 * - the rules, with plain values (what staff may type, when a sale happened,
 *   which reports go out, every character of the files);
 * - the SQL, run against a real Postgres inside the test;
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

  test('once a sale was reported, nothing is ever sent for that booking again', () => {
    const reported = { ...soldInShowroom, reported_cents: 214900 };
    expect(planReport(facts({ outcome: reported }))).toEqual({ stopped: 'already_reported', sends: [], skips: [] });
    // A corrected amount, a changed outcome: our own record only.
    expect(planReport(facts({ outcome: { ...reported, sale_cents: 189900 } })).stopped).toBe('already_reported');
    expect(planReport(facts({ outcome: { ...showed, reported_cents: 214900 } })).stopped).toBe('already_reported');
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
        `Showroom sale,2026-12-19 14:30:00,2149.00,USD,sale-501,${GCLID},,,${SHA.googleEmail},${SHA.googlePhone}`,
        `Showroom sale,2026-12-20 12:00:00,999.50,USD,sale-502,,GB.raid_1,,${SHA.plainEmail},`,
        // The old click id is left blank; the sale is still matched by email and phone.
        `Showroom sale,2026-12-18 10:00:00,1500.00,USD,sale-504,,,,${SHA.googleEmail},${SHA.googlePhone}`,
        `Showroom sale,2026-12-17 16:30:00,3200.00,USD,sale-505,,,,${SHA.googleEmail},${SHA.googlePhone}`,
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
    for (const id of spoiled) {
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
    expect(line).toBe(`Showroom sale,2026-12-19 14:30:00,2149.00,USD,sale-501,${GCLID},gb-1,wb_2,${SHA.googleEmail},${SHA.googlePhone}`);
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

  async function addOrder(o: { number: string; email: string | null; paidAt: string; subtotal: number; discount?: number }): Promise<void> {
    const discount = o.discount ?? 0;
    await db.q`
      insert into web_orders (stripe_session_id, order_number, paid_at, fulfillment, email, currency,
                              subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents)
      values (${`cs_${o.number}`}, ${o.number}, ${o.paidAt}, 'ship', ${o.email}, 'USD',
              ${o.subtotal}, ${discount}, 9900, 1000, ${o.subtotal - discount + 10900})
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

  test('a reported sale is locked: the amount that went out is written once, and later presses change our record only', async () => {
    const context = await selectContext(db.q, 'booking', String(ana));
    const facts = async (): Promise<ReportFacts> => {
      const record = (await getBooking(db.q, ana))!;
      return { switchOn: true, production: true, gaReady: true, metaReady: true, booking: record.booking, context, outcome: record.outcome, now: new Date() };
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

    // From now on the plan is empty, whatever is pressed.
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

// ── The screen ──────────────────────────────────────────────────────────────

const SCREEN = '/admin/marketing/bookings';
const FILES = '/api/admin/marketing/offline-conversions';

async function severeViolations(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return results.violations
    .filter((v) => v.impact === 'critical' || v.impact === 'serious')
    .map((v) => ({ id: v.id, help: v.help, nodes: v.nodes.slice(0, 5).map((n) => n.html) }));
}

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
    await row(page, 411).getByRole('button', { name: 'Showed' }).click();
    await expect(page).toHaveURL(/[?&]status=not_live&row=411#booking-411$/);
    await expect(page).toHaveURL(/[?&]demo=1/);
    await expect(row(page, 411).getByRole('alert')).toHaveText('Not saved: this is not the live site');
    // Nothing changed, and no other booking carries the message.
    await expect(row(page, 411).getByRole('button', { name: 'Showed' })).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('tbody').getByText('Not saved')).toHaveCount(1);
    await expect(page.getByText('Sample data', { exact: true })).toBeVisible();
  });

  test('the server checks a sale itself: a wrong amount or a date in the future is refused even when the browser lets it through', async ({ page }) => {
    await page.goto(`${SCREEN}?demo=1`);
    await hydrated(page);
    const sale = async (amount: string, date: string) => {
      const r = row(page, 404);
      // The form may still be open from the press before.
      if (!(await r.getByLabel('Amount ($)').isVisible())) await r.locator('summary', { hasText: 'Bought' }).click();
      // Take away the browser's own checks, as a meddling visitor could.
      await r.locator('form').last().evaluate((form) => {
        form.setAttribute('novalidate', '');
        for (const input of form.querySelectorAll('input')) {
          input.removeAttribute('pattern');
          input.removeAttribute('max');
          input.removeAttribute('min');
        }
      });
      await r.getByLabel('Amount ($)').fill(amount);
      await r.getByLabel('Sale date').fill(date);
      await r.getByRole('button', { name: 'Save sale' }).click();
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
      await row(page, 411).getByRole('button', { name: 'No-show' }).click();
      await expect(page).toHaveURL(/view=waiting&demo=1&status=not_live&row=411#booking-411$/);
      await expect(row(page, 411).getByRole('alert')).toHaveText('Not saved: this is not the live site');

      await row(page, 411).locator('summary', { hasText: 'Bought' }).click();
      await row(page, 411).getByLabel('Amount ($)').fill('1499');
      await row(page, 411).getByRole('button', { name: 'Save sale' }).click();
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
    // The links to the files stay, without a count, and without the sample.
    await expect(page.getByRole('link', { name: 'Google Ads file (CSV)', exact: true })).toHaveAttribute('href', `${FILES}?format=google-ads&days=90`);
    await expect(page.getByRole('link', { name: 'Data Manager file (CSV)', exact: true })).toHaveAttribute('href', `${FILES}?format=data-manager&days=90`);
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
      expect(await severeViolations(page)).toEqual([]);

      // Every disclosure open: the sale forms and the paths.
      await page.evaluate(() => {
        for (const d of document.querySelectorAll('details')) d.open = true;
      });
      await expect(row(page, 412).getByLabel('Amount ($)')).toBeVisible();
      expect(await severeViolations(page)).toEqual([]);

      // Nothing runs off the side of the page.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }

  test('axe: the screen with nothing to show', async ({ page }) => {
    await page.goto(SCREEN);
    await expect(page.getByText('Bookings could not be loaded. Try again in a minute.')).toBeVisible();
    expect(await severeViolations(page)).toEqual([]);
  });
});

// ── The download ────────────────────────────────────────────────────────────

test.describe('downloading the files', () => {
  test.use({ httpCredentials: ADMIN });
  test.skip(!ADMIN.username || !ADMIN.password, 'this server has no admin password (PW_NO_ADMIN)');

  const STAMP = String.raw`\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}`;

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
    expect(lines[1]).toMatch(new RegExp(`^Showroom sale,${STAMP},3200\\.00,USD,sale-404,,,,[0-9a-f]{64},[0-9a-f]{64}$`));
    expect(lines[2]).toMatch(new RegExp(`^Showroom sale,${STAMP},2149\\.00,USD,sale-409,SAMPLE-gclid-1,,,[0-9a-f]{64},[0-9a-f]{64}$`));
    expect(lines.slice(3)).toEqual(['']);
    for (const typed of ['@', 'example.com', '6305550', '=SUM']) expect(body, typed).not.toContain(typed);
  });

  test('a format it does not know is refused, and without a database it says so instead of sending an empty file', async ({ request }) => {
    for (const query of ['', '?format=xlsx', '?format=google-ads%0d%0a', '?demo=1']) {
      const res = await request.get(`${LOCAL}${FILES}${query}`, { maxRedirects: 0 });
      expect(res.status(), query).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'Pass ?format=google-ads or ?format=data-manager.' });
    }
    for (const query of ['?format=google-ads', '?format=data-manager&days=7', '?format=google-ads&days=abc', '?format=google-ads&demo=true']) {
      const res = await request.get(`${LOCAL}${FILES}${query}`, { maxRedirects: 0 });
      expect(res.status(), query).toBe(503);
      expect(res.headers()['content-disposition']).toBeUndefined();
      expect(await res.text()).toBe('The sales could not be read. Try again in a minute.');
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
