import type { Touch } from '../lib/attribution';
import { OWN_BOOKING_MINUTES, findOwnRecentBooking } from '../lib/booking-queries';
import {
  bookingMatch,
  reportBookingWith,
  skipReason,
  withBrowserOptOut,
  type BookingReportDeps,
  type BookingReportInput,
} from '../lib/booking-report';
import {
  adsConversion,
  bookingErrorCode,
  bookingIdFromKey,
  leadParams,
  parseBookingValue,
  scheduleData,
} from '../lib/booking-shapes';
import { BOOKING_OFFERS, KNOWN_SOURCES, knownSource, offerFromSource, type BookingOffer } from '../lib/consult';
import type { TrackingContextInput } from '../lib/marketing-db';
import { insertContext, selectContext } from '../lib/marketing-queries';
import { googleContact, metaContact } from '../lib/order-events';
import { contextFrom, type RequestFacts } from '../lib/request-shapes';
import type { SendKey, SendResult } from '../lib/send-once';
import type { GaEventInput, MetaEventInput } from '../lib/server-event-shapes';
import { syntheticClientId } from '../lib/server-event-shapes';
import { BOOKING_EVENT_ID_RE, CLICK_ID_KEYS, GOOGLE_ADS_ID, HASH_RE } from '../lib/tracking-config';
import { test, expect, LOCAL } from './helpers';
import { makeTestDb, type TestDb } from './pg';

/**
 * The server side of booking tracking, without a browser.
 *
 * - The one database question the booking route asks (lib/booking-queries.ts),
 *   run against a real Postgres inside the test.
 * - What is sent to Google and Meta for a saved booking, and for whom nothing
 *   is (lib/booking-report.ts), with stand-ins for the senders: nothing here
 *   can reach either of them.
 * - The hashing of a customer's contact details, against values worked out by hand.
 * - The real /api/reserve, for the two answers it can give without a database.
 *
 * Run with: npm run build && npm run test:tracking
 */

// ── Is the slot taken by this visitor's own booking? ────────────────────────

test.describe('a second press of the same booking', () => {
  let db: TestDb;

  // One database for the group, and the tests in order: each uses its own slot.
  test.describe.configure({ mode: 'default' });
  test.beforeAll(async () => {
    db = await makeTestDb();
  });
  test.afterAll(async () => {
    await db.close();
  });

  /** Save a booking the way lib/db.ts does, and move its creation back by `minutesAgo`. */
  async function book(date: string, slot: string, email: string, minutesAgo = 0): Promise<number> {
    const rows = await db.q<{ id: string }>`
      insert into reservations (name, email, phone, preferred_date, time_slot, mattresses, notes, source, location)
      values (${'Avery Chen'}, ${email}, ${'+16305550142'}, ${date}, ${slot}, ${[]}, ${null}, ${'reserve-elmhurst'}, ${'elmhurst'})
      returning id
    `;
    const id = Number(rows[0].id);
    await db.q`update reservations set created_at = now() - (${minutesAgo}::int * interval '1 minute') where id = ${id}`;
    return id;
  }

  test('finds the visitor\'s own booking of that slot, made a moment ago', async () => {
    expect(await findOwnRecentBooking(db.q, '2027-01-12', '10:00', 'avery.chen@gmail.com')).toBeNull();

    const id = await book('2027-01-12', '10:00', 'avery.chen@gmail.com');
    const found = await findOwnRecentBooking(db.q, '2027-01-12', '10:00', 'avery.chen@gmail.com');
    // A number, not the text the driver gives back for a bigserial.
    expect(found).toBe(id);
    expect(typeof found).toBe('number');
  });

  test('the address is matched whatever its capitals or stray spaces', async () => {
    const id = await book('2027-01-12', '10:30', 'Avery.Chen@Gmail.com');
    expect(await findOwnRecentBooking(db.q, '2027-01-12', '10:30', 'avery.chen@gmail.com')).toBe(id);
    expect(await findOwnRecentBooking(db.q, '2027-01-12', '10:30', '  AVERY.CHEN@GMAIL.COM ')).toBe(id);
  });

  test('somebody else\'s booking of the slot is still "taken"', async () => {
    await book('2027-01-12', '11:00', 'someone.else@example.com');
    expect(await findOwnRecentBooking(db.q, '2027-01-12', '11:00', 'avery.chen@gmail.com')).toBeNull();
  });

  test('the visitor\'s booking of another day or time does not count', async () => {
    await book('2027-01-13', '12:00', 'avery.chen@gmail.com');
    expect(await findOwnRecentBooking(db.q, '2027-01-13', '12:30', 'avery.chen@gmail.com')).toBeNull();
    expect(await findOwnRecentBooking(db.q, '2027-01-14', '12:00', 'avery.chen@gmail.com')).toBeNull();
  });

  test('only a booking from the last 30 minutes counts', async () => {
    expect(OWN_BOOKING_MINUTES).toBe(30);
    const recent = await book('2027-01-15', '09:00', 'avery.chen@gmail.com', 29);
    await book('2027-01-15', '09:30', 'avery.chen@gmail.com', 31);
    expect(await findOwnRecentBooking(db.q, '2027-01-15', '09:00', 'avery.chen@gmail.com')).toBe(recent);
    expect(await findOwnRecentBooking(db.q, '2027-01-15', '09:30', 'avery.chen@gmail.com')).toBeNull();
  });

  test('a value that looks like SQL is only ever a value', async () => {
    const id = await book('2027-01-16', '09:00', 'avery.chen@gmail.com');
    expect(await findOwnRecentBooking(db.q, '2027-01-16', '09:00', "x' or '1'='1")).toBeNull();
    expect(await findOwnRecentBooking(db.q, '2027-01-16', "09:00' or '1'='1", 'avery.chen@gmail.com')).toBeNull();
    // The table is still there and the real booking is still found.
    expect(await findOwnRecentBooking(db.q, '2027-01-16', '09:00', 'avery.chen@gmail.com')).toBe(id);
  });

  test('the row a booking leaves behind is saved and read back as built', async () => {
    const saved: TrackingContextInput[] = [];
    await reportBookingWith(
      deps({ recordContext: async (row) => (saved.push(row), insertContext(db.q, row)) }),
      booking({ reservationId: 4242, eid: EID })
    );
    expect(saved).toHaveLength(1);
    const row = await selectContext(db.q, 'booking', '4242');
    expect(row).toMatchObject({
      kind: 'booking',
      ref: '4242',
      event_id: EID,
      opted_out: false,
      internal: false,
      ga_client_id: '1234567890.1733400000',
      click_ids: { gclid: 'Cj0-test_click' },
      channel_group: 'Paid Search',
      utm_source: 'google',
      utm_campaign: 'spring',
      page: '/sale-booking',
      device: 'phone',
      region: 'US-IL',
      value_cents: null,
    });
    // Nothing the customer typed is in it.
    expect(JSON.stringify(row)).not.toMatch(/avery|chen|6305550142/i);
  });
});

// ── What is sent for a saved booking ────────────────────────────────────────

const EID = 'booking-3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const NOW = Date.parse('2026-12-20T18:00:00.000Z');
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const GOOGLE_AD: Touch = {
  utm_source: 'google',
  utm_medium: 'cpc',
  utm_campaign: 'spring',
  gclid: 'Cj0-test_click',
  landing: '/sale-booking',
  at: '2026-12-19T10:00:00.000Z',
};
const CUSTOMER = { email: 'avery.chen@gmail.com', phone: '+16305550142', name: 'Avery Chen' };

function facts(over: Partial<RequestFacts> = {}): RequestFacts {
  return {
    production: true,
    host: 'www.mybusby.com',
    ownOrigin: 'https://www.mybusby.com',
    cookie: '_ga=GA1.1.1234567890.1733400000; _fbp=fb.1.1766000000000.1116446470',
    userAgent: IPHONE,
    secGpc: null,
    secFetchSite: 'same-origin',
    origin: 'https://www.mybusby.com',
    referer: 'https://www.mybusby.com/sale-booking?gclid=Cj0-test_click',
    country: 'US',
    region: 'IL',
    ip: '203.0.113.77',
    ga: { clientId: '1234567890.1733400000', sessionId: '1766000000' },
    attribution: { first: GOOGLE_AD, last: GOOGLE_AD, path: [GOOGLE_AD] },
    nowMs: NOW,
    ...over,
  };
}

function booking(over: Partial<BookingReportInput> = {}): BookingReportInput {
  return { ctx: contextFrom(facts()), eid: EID, reservationId: 77, record: CUSTOMER, mode: 'in-person', ...over };
}

interface Seen {
  rows: TrackingContextInput[];
  claims: SendKey[];
  skips: Array<{ key: Pick<SendKey, 'platform' | 'event' | 'ref'>; reason: string }>;
  ga: GaEventInput[];
  meta: MetaEventInput[];
}

/** Stand-ins for the database and the senders. Each records what it was asked to do and does nothing else. */
function deps(over: Partial<BookingReportDeps> = {}, seen: Seen = newSeen()): BookingReportDeps {
  const ok: SendResult = { ok: true, status: 200 };
  return {
    recordContext: async (row) => {
      seen.rows.push(row);
      return true;
    },
    sendOnce: async (key, send) => {
      seen.claims.push(key);
      await send();
      return { state: 'ok' };
    },
    recordSkip: async (key, reason) => {
      seen.skips.push({ key, reason });
    },
    sendGa: async (opts) => {
      seen.ga.push(opts);
      return ok;
    },
    sendMeta: async (opts) => {
      seen.meta.push(opts);
      return ok;
    },
    gaConfigured: () => true,
    metaConfigured: () => true,
    nowMs: NOW,
    ...over,
  };
}

function newSeen(): Seen {
  return { rows: [], claims: [], skips: [], ga: [], meta: [] };
}

test.describe('reporting a saved booking', () => {
  test('a customer on the live site: our record, one lead to Google, one Schedule to Meta', async () => {
    const seen = newSeen();
    const b = booking({ offer: 'sale' });
    await reportBookingWith(deps({}, seen), b);

    expect(seen.rows).toHaveLength(1);
    expect(seen.rows[0]).toMatchObject({ kind: 'booking', ref: '77', event_id: EID, opted_out: false, value_cents: null });

    // Google: claimed under the booking's id, and not marked as safe to repeat.
    expect(seen.claims).toEqual([
      { platform: 'ga4', event: 'generate_lead', ref: EID },
      { platform: 'meta', event: 'Schedule', ref: EID, dedupeSafe: true },
    ]);
    expect(seen.ga).toEqual([
      {
        clientId: '1234567890.1733400000',
        sessionId: '1766000000',
        events: [
          {
            name: 'generate_lead',
            params: { lead_source: 'sale-booking', booking_type: 'in-person', transaction_id: EID },
          },
        ],
      },
    ]);
    expect(seen.meta).toEqual([
      {
        name: 'Schedule',
        eventId: EID,
        sourceUrl: 'https://www.mybusby.com/sale-booking',
        visitor: b.ctx.meta,
        contact: metaContact(CUSTOMER),
        customData: { booking_type: 'in-person', content_category: 'sale-booking' },
      },
    ]);
    // The page address sent to Meta never carries the query string (the click id sits there).
    expect(seen.meta[0].sourceUrl).not.toContain('?');
    expect(seen.skips).toEqual([]);
  });

  test('a browser that blocked Google\'s tag gets a stand-in id made from the booking, the same every time', async () => {
    const noCookie = contextFrom(facts({ cookie: null, ga: {} }));
    const first = newSeen();
    const second = newSeen();
    await reportBookingWith(deps({}, first), booking({ ctx: noCookie }));
    await reportBookingWith(deps({}, second), booking({ ctx: noCookie }));
    const id = syntheticClientId(EID, Math.floor(NOW / 1000));
    expect(first.ga[0].clientId).toBe(id);
    expect(second.ga[0].clientId).toBe(id);
    expect(id).toMatch(/^\d{1,10}\.\d{10}$/);
    expect(first.ga[0].sessionId).toBeUndefined();
  });

  test('a booking value, when one is set, is on both events and in our record', async () => {
    const seen = newSeen();
    await reportBookingWith(deps({ value: 149.5 }, seen), booking());
    expect(seen.ga[0].events[0].params).toMatchObject({ value: 149.5, currency: 'USD' });
    expect(seen.meta[0].customData).toMatchObject({ value: 149.5, currency: 'USD' });
    expect(seen.rows[0].value_cents).toBe(14950);
  });

  test('the senior page is named to Google Analytics and not to Meta', async () => {
    const seen = newSeen();
    await reportBookingWith(deps({}, seen), booking({ offer: 'senior' }));
    expect(seen.ga[0].events[0].params.lead_source).toBe('senior-booking');
    expect(seen.meta[0].customData).toEqual({ booking_type: 'in-person', content_category: 'offer-booking' });
    expect(JSON.stringify(seen.meta)).not.toMatch(/senior/i);
  });

  test('a video booking from no ad page carries no page name', async () => {
    const seen = newSeen();
    await reportBookingWith(deps({}, seen), booking({ mode: 'virtual' }));
    expect(seen.ga[0].events[0].params).toEqual({ lead_source: 'booking', booking_type: 'virtual', transaction_id: EID });
    expect(seen.meta[0].customData).toEqual({ booking_type: 'virtual' });
  });

  test('each platform is only sent to when its password is set', async () => {
    const onlyMeta = newSeen();
    await reportBookingWith(deps({ gaConfigured: () => false }, onlyMeta), booking());
    expect(onlyMeta.ga).toEqual([]);
    expect(onlyMeta.meta).toHaveLength(1);
    expect(onlyMeta.skips).toEqual([]);

    const neither = newSeen();
    await reportBookingWith(deps({ gaConfigured: () => false, metaConfigured: () => false }, neither), booking());
    expect([neither.claims, neither.ga, neither.meta, neither.skips]).toEqual([[], [], [], []]);
    // Our own record does not depend on either.
    expect(neither.rows).toHaveLength(1);
  });

  const notReported: Array<[string, Partial<RequestFacts>, string]> = [
    ['a visitor who sends Global Privacy Control', { secGpc: '1' }, 'opted_out'],
    ['a visitor who used the site\'s own switch', { cookie: 'bb_optout=1; _ga=GA1.1.1234567890.1733400000' }, 'opted_out'],
    ['a visitor in Europe', { country: 'DE' }, 'opted_out'],
    ['a staff browser', { cookie: 'bb_internal=1; _ga=GA1.1.1234567890.1733400000' }, 'internal'],
    ['a staff browser that also opted out', { cookie: 'bb_internal=1; bb_optout=1' }, 'internal'],
    ['a robot', { userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }, 'bot'],
  ];
  for (const [who, over, reason] of notReported) {
    test(`${who}: nothing is sent, and the log says why`, async () => {
      const seen = newSeen();
      const ctx = contextFrom(facts(over));
      expect(ctx.sendable).toBe(false);
      await reportBookingWith(deps({}, seen), booking({ ctx }));
      expect([seen.claims, seen.ga, seen.meta]).toEqual([[], [], []]);
      expect(seen.skips).toEqual([
        { key: { platform: 'ga4', event: 'generate_lead', ref: EID }, reason },
        { key: { platform: 'meta', event: 'Schedule', ref: EID }, reason },
      ]);
      expect(skipReason(ctx)).toBe(reason);
      // The reason is one plain word, the only kind the log keeps.
      expect(reason).toMatch(/^[A-Za-z0-9_-]{1,60}$/);
      // The booking itself is still recorded, flagged, and for an opted-out visitor without any id.
      expect(seen.rows).toHaveLength(1);
      if (reason === 'opted_out') {
        expect(seen.rows[0]).toMatchObject({
          opted_out: true,
          ga_client_id: null,
          ga_session_id: null,
          fbp: null,
          fbc: null,
          click_ids: {},
        });
        for (const touch of seen.rows[0].touches) for (const k of CLICK_ID_KEYS) expect(touch).not.toHaveProperty(k);
      }
      if (reason === 'internal') expect(seen.rows[0].internal).toBe(true);
    });
  }

  test('off the live site nothing is sent and nothing is logged as skipped', async () => {
    const cases: Array<Partial<RequestFacts>> = [
      { production: false },
      { production: false, host: 'localhost:3000' },
      // The live deployment reached by its vercel.app address.
      { host: 'buzzbee.vercel.app' },
      // A preview, even with an opted-out visitor: still no log line.
      { production: false, secGpc: '1' },
    ];
    for (const over of cases) {
      const seen = newSeen();
      await reportBookingWith(deps({}, seen), booking({ ctx: contextFrom(facts(over)) }));
      expect([seen.claims, seen.ga, seen.meta, seen.skips], JSON.stringify(over)).toEqual([[], [], [], []]);
    }
  });

  test('a page that treated the visitor as opted out is believed, even when the server saw nothing', async () => {
    const plain = contextFrom(facts());
    expect(plain.sendable).toBe(true);
    // Anything but a plain `true` changes nothing: the form can only switch reporting off.
    for (const said of [undefined, false, 'true', 1, null, {}]) expect(withBrowserOptOut(plain, said)).toBe(plain);

    const ctx = withBrowserOptOut(plain, true);
    expect(ctx).toMatchObject({ optedOut: true, sendable: false, ga: {}, meta: { optedOut: true }, clickIds: {} });
    const seen = newSeen();
    await reportBookingWith(deps({}, seen), booking({ ctx }));
    expect([seen.claims, seen.ga, seen.meta]).toEqual([[], [], []]);
    expect(seen.skips.map((s) => s.reason)).toEqual(['opted_out', 'opted_out']);
    expect(seen.rows[0]).toMatchObject({ opted_out: true, ga_client_id: null, fbp: null, fbc: null, click_ids: {} });
    for (const touch of seen.rows[0].touches) for (const k of CLICK_ID_KEYS) expect(touch).not.toHaveProperty(k);
    // What the ad was is still known, only not which click.
    expect(seen.rows[0]).toMatchObject({ utm_source: 'google', utm_campaign: 'spring' });

    // It cannot be used the other way round.
    const gpc = contextFrom(facts({ secGpc: '1' }));
    expect(withBrowserOptOut(gpc, false)).toBe(gpc);
    expect(withBrowserOptOut(gpc, false).sendable).toBe(false);
  });

  test('one part failing does not stop the others, and nothing is thrown', async () => {
    const seen = newSeen();
    const logged: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
    try {
      await reportBookingWith(
        deps(
          {
            recordContext: async () => {
              throw new Error('database down for avery.chen@gmail.com');
            },
            sendGa: async () => {
              throw new Error('boom');
            },
            sendOnce: async (key, send) => {
              seen.claims.push(key);
              await send();
              return { state: 'ok' };
            },
          },
          seen
        ),
        booking()
      );
    } finally {
      console.error = realError;
    }
    // Meta still got its event.
    expect(seen.meta).toHaveLength(1);
    // What was logged names the booking, never the customer or the error's own words.
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).toContain(EID);
      expect(line).not.toMatch(/avery|@|6305550142/i);
    }
  });
});

// ── The events themselves ───────────────────────────────────────────────────

test.describe('what a booking is called', () => {
  test('the lead names the ad page it came from, or plain "booking"', () => {
    for (const offer of Object.keys(BOOKING_OFFERS) as BookingOffer[]) {
      expect(leadParams(EID, { mode: 'in-person', offer })).toEqual({
        lead_source: BOOKING_OFFERS[offer].source,
        booking_type: 'in-person',
        transaction_id: EID,
      });
    }
    expect(leadParams(EID, { mode: 'virtual' })).toEqual({ lead_source: 'booking', booking_type: 'virtual', transaction_id: EID });
  });

  test('value and currency travel together or not at all', () => {
    expect(leadParams(EID, { mode: 'in-person', value: 150 })).toMatchObject({ value: 150, currency: 'USD' });
    expect(scheduleData({ mode: 'in-person', value: 150 })).toEqual({ booking_type: 'in-person', value: 150, currency: 'USD' });
    for (const none of [undefined, 0]) {
      expect(leadParams(EID, { mode: 'in-person', value: none })).not.toHaveProperty('value');
      expect(leadParams(EID, { mode: 'in-person', value: none })).not.toHaveProperty('currency');
      expect(scheduleData({ mode: 'in-person', value: none })).toEqual({ booking_type: 'in-person' });
    }
  });

  test('Meta is told every ad page by name except the senior one', () => {
    expect(scheduleData({ mode: 'in-person', offer: 'sale' })).toEqual({ booking_type: 'in-person', content_category: 'sale-booking' });
    expect(scheduleData({ mode: 'in-person', offer: 'senior' })).toEqual({ booking_type: 'in-person', content_category: 'offer-booking' });
  });

  test('the booking value is a plain positive amount under 100000, or nothing', () => {
    expect(parseBookingValue('150')).toBe(150);
    expect(parseBookingValue(' 149.50 ')).toBe(149.5);
    expect(parseBookingValue('0.5')).toBe(0.5);
    expect(parseBookingValue('99999.99')).toBe(99999.99);
    for (const bad of [undefined, null, '', ' ', '0', '0.00', '-5', '100000', '1e3', '1,500', '$150', '150 USD', '12.345', 'abc', 'NaN', 'Infinity', 150, true, {}]) {
      expect(parseBookingValue(bad), String(bad)).toBeUndefined();
    }
  });

  test('a booking\'s id is built only from a key shaped like ours', () => {
    expect(bookingIdFromKey('3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b')).toBe(EID);
    expect(bookingIdFromKey(' 3F2A1B4C-5D6E-4F70-8A9B-0C1D2E3F4A5B ')).toBe(EID);
    expect(EID).toMatch(BOOKING_EVENT_ID_RE);
    for (const bad of [undefined, null, '', '123', 'booking-3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', '3f2a1b4c5d6e4f708a9b0c1d2e3f4a5b', '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b?x=1', 42, {}, ['3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b']]) {
      expect(bookingIdFromKey(bad), String(bad)).toBeUndefined();
    }
  });

  test('a refusal is reported as one of five fixed words', () => {
    expect(bookingErrorCode(409)).toBe('slot_taken');
    expect(bookingErrorCode(200, 'slot_taken')).toBe('slot_taken');
    expect(bookingErrorCode(429)).toBe('rate_limited');
    expect(bookingErrorCode(400)).toBe('validation');
    expect(bookingErrorCode(500)).toBe('server');
    expect(bookingErrorCode(502, 'anything <b>typed</b>')).toBe('server');
  });

  test('the Google Ads conversion is sent only to a conversion of our own account', () => {
    const sendTo = `${GOOGLE_ADS_ID}/AbC-dEf_123`;
    const match = bookingMatch(CUSTOMER);
    expect(adsConversion(sendTo, EID, undefined, match)).toEqual({
      userData: { sha256_email_address: match.gem, sha256_phone_number: match.gph },
      params: { send_to: sendTo, transaction_id: EID },
    });
    expect(adsConversion(` ${sendTo} `, EID, 150, undefined)).toEqual({
      params: { send_to: sendTo, transaction_id: EID, value: 150, currency: 'USD' },
    });
    // A missing detail is left out, never sent empty. Anything that is not a hash is dropped.
    expect(adsConversion(sendTo, EID, undefined, { gem: match.gem })?.userData).toEqual({ sha256_email_address: match.gem });
    expect(adsConversion(sendTo, EID, undefined, { gem: 'avery.chen@gmail.com', gph: '' })).not.toHaveProperty('userData');
    // Meta's hashes are never handed to Google.
    expect(JSON.stringify(adsConversion(sendTo, EID, undefined, match))).not.toContain(match.em);

    for (const bad of [undefined, '', '   ', GOOGLE_ADS_ID, `${GOOGLE_ADS_ID}/`, 'AW-999999999/AbC-dEf_123', 'G-QTPQJDTM2Z', `${GOOGLE_ADS_ID}/a b`, `${GOOGLE_ADS_ID}/<script>`]) {
      expect(adsConversion(bad, EID, 150, match), String(bad)).toBeUndefined();
    }
  });

  test('only a source the site itself sends is saved', () => {
    expect([...KNOWN_SOURCES].sort()).toEqual(
      [
        'book-a-fitting',
        'elmhurst-booking',
        'reserve-elmhurst',
        'reserve-virtual',
        'sale-booking',
        'senior-booking',
        'sleep-tips-booking',
        'studio-go-booking',
        'virtual-national',
      ].sort()
    );
    for (const source of KNOWN_SOURCES) expect(knownSource(source)).toBe(source);
    // Every ad page's source is known, or its bookings would be saved as plain visits.
    for (const offer of Object.keys(BOOKING_OFFERS) as BookingOffer[]) {
      expect(offerFromSource(knownSource(BOOKING_OFFERS[offer].source))).toBe(offer);
    }
    for (const bad of [undefined, null, '', 'Reserve-Virtual', 'reserve-virtual ', 'request-visit', 'made-up', 42, ['reserve-virtual']]) {
      expect(knownSource(bad), String(bad)).toBe('reserve-elmhurst');
    }
  });
});

// ── Hashing the customer's contact details ──────────────────────────────────

test.describe('the hashed contact details for the confirmation page', () => {
  // SHA-256 of each value after it is tidied, worked out separately (e.g. `printf %s averychen@gmail.com | sha256sum`).
  const KNOWN = {
    // "avery.chen@gmail.com", as Meta takes it.
    em: 'fb74f08b2bc108342d30fad5a8e37d00f1fcceb72a4c4ac5d563ea2b467821eb',
    // "16305550142"
    ph: '31b9d39f28270f7ded58ceeb86dc7c1879d024ef1b70389713dd935ffa017686',
    // "avery"
    fn: '99c215a550764c2780c71503ed7dc36d355bcedbfef9df641c2fa91b335443ed',
    // "chen"
    ln: '3abd72ec6352d6085d85e34f0478dca7d14ef8048f3c1986e28106d654713946',
    // "averychen@gmail.com": Google drops the dots of a Gmail address.
    gem: 'a90e6db4ba127298ed14be1f824e180f8e470eddc6a45e5d2355cf2aa66e8871',
    // "+16305550142"
    gph: '92807f2989049bead00aa431c665188c60c940d8dfbb31b628e7118c0f18fa50',
  };

  test('known values', () => {
    expect(bookingMatch(CUSTOMER)).toEqual(KNOWN);
  });

  test('however the customer typed them', () => {
    expect(bookingMatch({ email: '  Avery.Chen@Gmail.com ', phone: '(630) 555-0142', name: '  AVERY   Chen ' })).toEqual(KNOWN);
    expect(bookingMatch({ email: 'AVERY.CHEN@GMAIL.COM', phone: '1-630-555-0142', name: 'Avery M. Chen' })).toEqual(KNOWN);
  });

  test('they are the same hashes the server sends to Meta and Google itself', () => {
    const people = [
      CUSTOMER,
      { email: 'Sam@Example.com', phone: '+13125550199', name: 'Sam' },
      { email: 'mary-ann.oneil@googlemail.com', phone: '6305550142', name: "Mary-Ann O'Neil" },
      { email: 'jose@example.com', phone: '+16305550142', name: 'José Álvarez de la Cruz' },
    ];
    for (const person of people) {
      const match = bookingMatch(person);
      const meta = metaContact(person);
      const google = googleContact(person);
      expect(match).toEqual({
        em: meta.em[0],
        ph: meta.ph[0],
        fn: meta.fn[0],
        ...(meta.ln ? { ln: meta.ln[0] } : {}),
        gem: google?.sha256_email_address,
        gph: google?.sha256_phone_number,
      });
      for (const hash of Object.values(match)) expect(hash).toMatch(HASH_RE);
    }
    // One name is a first name only.
    expect(bookingMatch(people[1])).not.toHaveProperty('ln');
    // Punctuation in a name is dropped before hashing, as Meta asks: "maryann", "oneil".
    expect(bookingMatch(people[2])).toMatchObject({
      fn: '16b3f07f0ec2f9dd127b71dc2e6c791b7d93116a1c3bc99d057eaa7a8a077e73',
      ln: '67a42a846e98e3c1a96cd6ba14883a5ea05990cd93964ce8b832aa9497ca785c',
    });
  });

  test('a detail that is missing is left out, never hashed as empty', () => {
    expect(bookingMatch({ email: 'sam@example.com', phone: '', name: '' })).toEqual({
      em: 'cd25a6171969f2a3c6e35c7667e3908ef1bd2424241db04411a0eec454ca6c16',
      gem: 'cd25a6171969f2a3c6e35c7667e3908ef1bd2424241db04411a0eec454ca6c16',
    });
    expect(bookingMatch({ email: '', phone: '', name: '' })).toEqual({});
  });
});

// ── The real route, as far as it goes without a database ────────────────────

test.describe('/api/reserve itself', () => {
  // Straight from the test to the local server: no browser, so no canned answer.
  const post = (request: import('@playwright/test').APIRequestContext, data: Record<string, unknown>) =>
    request.post(`${LOCAL}/api/reserve`, { data, failOnStatusCode: false });

  test('a robot that fills the hidden field is told "ok" and given nothing to count', async ({ request }) => {
    const res = await post(request, {
      name: 'Bot',
      email: 'bot@example.com',
      phone: '6305550142',
      bookingKey: '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b',
      bb_check: 'on',
    });
    expect(res.status()).toBe(200);
    // No event id, no lead flag, no hashes: the confirmation page has nothing to fire with.
    expect(await res.json()).toEqual({ ok: true });
  });

  test('a booking that cannot be saved is refused with the same words as before', async ({ request }) => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ name: '', email: 'avery.chen@gmail.com' }, 'Name and a valid email are required.'],
      [{ name: 'Avery Chen', email: 'not-an-email' }, 'Name and a valid email are required.'],
      [{ name: 'Avery Chen', email: 'avery.chen@gmail.com', phone: '12345' }, 'Please enter a valid 10-digit US phone number.'],
      [{ name: 'Avery Chen', email: 'avery.chen@gmail.com', phone: '6305550142', date: '2026-13-45' }, 'Please choose a valid date.'],
    ];
    for (const [data, error] of cases) {
      const res = await post(request, { ...data, bookingKey: '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b' });
      expect(res.status(), error).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error });
    }
  });
});
