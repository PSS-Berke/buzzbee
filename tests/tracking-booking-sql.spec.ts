import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Touch } from '../lib/attribution';
import { OWN_BOOKING_MINUTES, findOwnRecentBooking, savedBookingEventId } from '../lib/booking-queries';
import {
  bookingMatch,
  reportBookingWith,
  skipReason,
  startReport,
  whoHoldsSlotWith,
  type BookingReportDeps,
  type BookingReportInput,
  type SlotLookups,
} from '../lib/booking-report';
import {
  adsConversion,
  bookingErrorCode,
  bookingIdFromKey,
  leadParams,
  matchForOffer,
  metaPageAddress,
  parseBookingValue,
  scheduleData,
} from '../lib/booking-shapes';
import { BOOKING_OFFERS, KNOWN_SOURCES, knownSource, offerFromSource, type BookingOffer } from '../lib/consult';
import { normEmail, normGmail } from '../lib/contact-normalize';
import type { TrackingContextInput } from '../lib/marketing-db';
import { insertContext, selectContext } from '../lib/marketing-queries';
import { googleContact, metaContact } from '../lib/order-events';
import { contextFrom, contextRowFrom, type RequestFacts } from '../lib/request-shapes';
import type { SendKey, SendResult } from '../lib/send-once';
import type { GaEventInput, MetaEventInput } from '../lib/server-event-shapes';
import { syntheticClientId } from '../lib/server-event-shapes';
import { BOOKING_EVENT_ID_RE, CLICK_ID_KEYS, GOOGLE_ADS_ID, HASH_RE } from '../lib/tracking-config';
import { test, expect, LOCAL } from './helpers';
import { makeTestDb, type TestDb } from './pg';

/**
 * The server side of booking tracking, without a browser.
 *
 * - The two database questions the booking route asks when a time slot is
 *   already held (lib/booking-queries.ts), and what it answers from them
 *   (lib/booking-report.ts), run against a real Postgres inside the test.
 *   With them, when our record of a booking is written: early enough that a
 *   second press of the same form is always recognised.
 * - What is sent to Google and Meta for a saved booking, and for whom nothing
 *   is (lib/booking-report.ts), with stand-ins for the senders: nothing here
 *   can reach either of them.
 * - What becomes of a booking whose page said "this visitor is opted out",
 *   from the form's word to what is saved and sent.
 * - The hashing of a customer's contact details, against values worked out by hand.
 * - The real /api/reserve, for the answers it can give without a database.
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
  async function book(date: string, slot: string, email: string, minutesAgo = 0, source = 'reserve-elmhurst'): Promise<number> {
    const rows = await db.q<{ id: string }>`
      insert into reservations (name, email, phone, preferred_date, time_slot, mattresses, notes, source, location)
      values (${'Avery Chen'}, ${email}, ${'+16305550142'}, ${date}, ${slot}, ${[]}, ${null}, ${source}, ${'elmhurst'})
      returning id
    `;
    const id = Number(rows[0].id);
    await db.q`update reservations set created_at = now() - (${minutesAgo}::int * interval '1 minute') where id = ${id}`;
    return id;
  }

  /** The two lookups, on the test database. */
  const lookups = (): SlotLookups => ({
    findOwn: (date, slot, email) => findOwnRecentBooking(db.q, date, slot, email),
    savedEventId: (reservationId) => savedBookingEventId(db.q, reservationId),
  });
  /** Our own record of a booking, saved the way the route saves it, under the id of the form that made it. */
  const remember = (reservationId: number, eid: string | undefined) =>
    insertContext(db.q, contextRowFrom('booking', String(reservationId), contextFrom(facts()), { eventId: eid }));
  /** A booking id of its own for each form in these tests: one id belongs to one booking. */
  const formId = (n: number) => `booking-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  test('finds the visitor\'s own booking of that slot, made a moment ago', async () => {
    expect(await findOwnRecentBooking(db.q, '2027-01-12', '10:00', 'avery.chen@gmail.com')).toBeNull();

    const id = await book('2027-01-12', '10:00', 'avery.chen@gmail.com');
    const found = await findOwnRecentBooking(db.q, '2027-01-12', '10:00', 'avery.chen@gmail.com');
    // With the page it was made on, and its number as a number, not the text the driver gives back for a bigserial.
    expect(found).toEqual({ id, source: 'reserve-elmhurst' });
    expect(typeof found?.id).toBe('number');
  });

  test('the address is matched whatever its capitals or stray spaces', async () => {
    const id = await book('2027-01-12', '10:30', 'Avery.Chen@Gmail.com');
    expect((await findOwnRecentBooking(db.q, '2027-01-12', '10:30', 'avery.chen@gmail.com'))?.id).toBe(id);
    expect((await findOwnRecentBooking(db.q, '2027-01-12', '10:30', '  AVERY.CHEN@GMAIL.COM '))?.id).toBe(id);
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
    expect((await findOwnRecentBooking(db.q, '2027-01-15', '09:00', 'avery.chen@gmail.com'))?.id).toBe(recent);
    expect(await findOwnRecentBooking(db.q, '2027-01-15', '09:30', 'avery.chen@gmail.com')).toBeNull();
  });

  test('a value that looks like SQL is only ever a value', async () => {
    const id = await book('2027-01-16', '09:00', 'avery.chen@gmail.com');
    expect(await findOwnRecentBooking(db.q, '2027-01-16', '09:00', "x' or '1'='1")).toBeNull();
    expect(await findOwnRecentBooking(db.q, '2027-01-16', "09:00' or '1'='1", 'avery.chen@gmail.com')).toBeNull();
    // The table is still there and the real booking is still found.
    expect((await findOwnRecentBooking(db.q, '2027-01-16', '09:00', 'avery.chen@gmail.com'))?.id).toBe(id);
  });

  test('which form made a saved booking is read from our own record of it', async () => {
    const id = await book('2027-01-18', '09:00', 'avery.chen@gmail.com');
    // No record yet: it is saved a moment after the booking itself.
    expect(await savedBookingEventId(db.q, id)).toBeNull();
    expect(formId(1)).toMatch(BOOKING_EVENT_ID_RE);
    expect(await remember(id, formId(1))).toBe(true);
    expect(await savedBookingEventId(db.q, id)).toBe(formId(1));

    // A record kept without an id says nothing about the form.
    const other = await book('2027-01-18', '09:30', 'avery.chen@gmail.com');
    await remember(other, undefined);
    expect(await savedBookingEventId(db.q, other)).toBeNull();
    // An order or a signup with the same number is not this booking.
    await insertContext(db.q, contextRowFrom('signup', '987654', contextFrom(facts()), { eventId: formId(2) }));
    expect(await savedBookingEventId(db.q, 987654)).toBeNull();
  });

  test('a second press of the very same form gets the first answer again; any other is a duplicate or "taken"', async () => {
    const ask = { date: '2027-01-19', slot: '10:00', email: 'avery.chen@gmail.com', source: 'sale-booking', eid: formId(3) };
    // Nobody holds the slot's booking under this address: it is simply taken.
    expect(await whoHoldsSlotWith(lookups(), ask)).toBe('someone_else');

    const id = await book(ask.date, ask.slot, ask.email, 0, 'sale-booking');
    // Their own booking, but our record of it is not saved yet: they are booked, nothing is counted again.
    expect(await whoHoldsSlotWith(lookups(), ask)).toBe('this_visitor');

    await remember(id, ask.eid);
    // The same form (the same key, so the same id) pressed again: its lost answer is given again.
    expect(await whoHoldsSlotWith(lookups(), ask)).toBe('this_form');
    // The same visitor on a fresh form (a reload, another tab): booked, and not counted twice.
    expect(await whoHoldsSlotWith(lookups(), { ...ask, eid: formId(4) })).toBe('this_visitor');
    // Somebody else asking for that slot learns nothing but "taken".
    expect(await whoHoldsSlotWith(lookups(), { ...ask, email: 'someone.else@example.com' })).toBe('someone_else');
  });

  test('the visitor\'s own booking of another kind does not make this one "booked"', async () => {
    // A showroom visit is booked. The same slot asked for as a video call was never made: no meeting, no email.
    const id = await book('2027-01-20', '10:00', 'avery.chen@gmail.com', 0, 'reserve-elmhurst');
    const ask = { date: '2027-01-20', slot: '10:00', email: 'avery.chen@gmail.com', eid: formId(5) };
    await remember(id, ask.eid);
    expect(await whoHoldsSlotWith(lookups(), { ...ask, source: 'reserve-virtual' })).toBe('someone_else');
    // Nor does a plain visit stand in for one booked with the senior discount.
    expect(await whoHoldsSlotWith(lookups(), { ...ask, source: 'senior-booking' })).toBe('someone_else');
    expect(await whoHoldsSlotWith(lookups(), { ...ask, source: 'reserve-elmhurst' })).toBe('this_form');
  });

  test('a lookup that fails is read the careful way round, and nothing is thrown', async () => {
    const id = await book('2027-01-21', '10:00', 'avery.chen@gmail.com');
    const ask = { date: '2027-01-21', slot: '10:00', email: 'avery.chen@gmail.com', source: 'reserve-elmhurst', eid: formId(6) };
    await remember(id, ask.eid);
    const down = async () => {
      throw new Error('database down');
    };
    // Cannot find their booking: the slot is taken, as it always was.
    expect(await whoHoldsSlotWith({ ...lookups(), findOwn: down }, ask)).toBe('someone_else');
    // Cannot tell which form made it: they are booked, and nothing is counted.
    expect(await whoHoldsSlotWith({ ...lookups(), savedEventId: down }, ask)).toBe('this_visitor');
    let asked = 0;
    await whoHoldsSlotWith({ findOwn: async () => null, savedEventId: async () => (asked++, ask.eid) }, ask);
    // The second question is only asked once the first has found their booking.
    expect(asked).toBe(0);
  });

  test('our record is written the moment the booking is saved, so a second press during the Teams meeting and the emails is still this very form', async () => {
    const ask = { date: '2027-01-22', slot: '10:00', email: 'avery.chen@gmail.com', source: 'reserve-virtual', eid: formId(7) };

    // The first request, in the order app/api/reserve/route.ts runs it. First the booking is saved.
    const id = await book(ask.date, ask.slot, ask.email, 0, ask.source);
    // A press that lands before anything else has happened finds no record of
    // the form. That is never read as "this very form": they are booked, and nothing is counted twice.
    expect(await whoHoldsSlotWith(lookups(), ask)).toBe('this_visitor');

    // Next the report is started, here with the site's own insert on this
    // database, and `after` is handed the wait for it.
    const seen = newSeen();
    const afterTheAnswer: Array<() => Promise<void>> = [];
    startReport(
      () =>
        reportBookingWith(
          deps({ recordContext: (row) => insertContext(db.q, row) }, seen),
          booking({ reservationId: id, eid: ask.eid, mode: 'virtual' })
        ),
      (work) => void afterTheAnswer.push(work)
    );
    // The route now makes the Teams meeting and sends the emails, which takes
    // seconds. It has not answered yet: nothing handed to `after` has been run.
    expect(afterTheAnswer).toHaveLength(1);

    // Our record lands meanwhile, one database call behind the booking.
    await expect.poll(() => savedBookingEventId(db.q, id)).toBe(ask.eid);

    // The second request: the same form pressed again, while the first is
    // still at work. It gets the first answer, and the browser counts the booking.
    expect(await whoHoldsSlotWith(lookups(), ask)).toBe('this_form');
    // The same visitor on a fresh form is told "booked", and counted once, as before.
    expect(await whoHoldsSlotWith(lookups(), { ...ask, eid: formId(8) })).toBe('this_visitor');

    // The first request answers. `after` waits for the report already under
    // way: it is not run a second time, and nothing is saved or sent twice.
    for (const work of afterTheAnswer) await work();
    expect([seen.ga.length, seen.meta.length]).toEqual([1, 1]);
    expect(await db.q`select 1 from tracking_context where kind = 'booking' and ref = ${String(id)}`).toHaveLength(1);
  });

  test('starting the report never waits for it and never throws, whatever goes wrong', async () => {
    const order: string[] = [];
    const waits: Array<() => Promise<void>> = [];
    const later = (work: () => Promise<void>) => void waits.push(work);

    // It has begun by the time `startReport` returns, and has not finished.
    let finish = () => {};
    const slow = () => {
      order.push('report started');
      return new Promise<void>((resolve) => {
        finish = () => {
          order.push('report finished');
          resolve();
        };
      });
    };
    expect(startReport(slow, later)).toBeUndefined();
    order.push('route carries on');
    expect(order).toEqual(['report started', 'route carries on']);

    // What `after` is handed is the wait for that same report, not a second run of it.
    let waited = false;
    const waiting = waits[0]().then(() => {
      waited = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(waited).toBe(false);
    finish();
    await waiting;
    expect(order).toEqual(['report started', 'route carries on', 'report finished']);

    // A report that fails, a report that cannot even begin, and an `after`
    // that cannot be reached: none of it gets out into the booking.
    const logged: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
    try {
      startReport(async () => {
        throw new Error('for avery.chen@gmail.com');
      }, later);
      startReport(() => {
        throw new Error('at once');
      }, later);
      startReport(async () => {}, () => {
        throw new RangeError('no request to wait on');
      });
      // The wait for the failed report ends quietly too.
      await expect(waits[1]()).resolves.toBeUndefined();
    } finally {
      console.error = realError;
    }
    // The report that could not begin left nothing to wait for.
    expect(waits).toHaveLength(2);
    expect(logged).toEqual(['[booking-events] report not seen through RangeError']);
  });

  test('the route starts the report as soon as the booking is saved, before the Teams meeting and the emails', () => {
    // The route cannot be run here as far as a saved booking: that needs a
    // database. So the order the tests above stand on is read as written.
    const source = (file: string) => readFileSync(path.join(__dirname, '..', file), 'utf8');
    const route = source('app/api/reserve/route.ts');
    const at = (text: string): number => {
      expect(route, text).toContain(text);
      return route.indexOf(text);
    };
    const started = route.search(/\breportBooking\(\s/);
    expect(started).toBeGreaterThan(at('reservationId = await insertReservation(record);'));
    expect(started).toBeLessThan(at('await createVideoMeeting({'));
    expect(started).toBeLessThan(at("await rateLimit('reserveEmail',"));
    expect(started).toBeLessThan(at('sendAdminReservationEmail({'));
    expect(started).toBeLessThan(at('sendUserReservationEmail(emailPayload)'));
    // Started there, and not from inside `after`: `after` is only handed the wait.
    expect(route.match(/\breportBooking\(\s/g)).toHaveLength(1);
    expect(route).not.toMatch(/after\(\s*(async\s*)?\(\)\s*=>\s*\{?\s*(return\s+|await\s+)?reportBooking\(/);
    expect(route).toContain('(work) => after(work)');
    // And the door it calls starts the report before it hands the wait on.
    expect(source('lib/booking-events.ts')).toContain('startReport(() => report(input), later);');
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

  test('the senior page is named to Google Analytics, and nothing sent to Meta with the hashed details names it', async () => {
    const seen = newSeen();
    // Booked on the senior page itself, as a real one is: that address is what the server sees.
    const ctx = contextFrom(facts({ referer: 'https://www.mybusby.com/senior-booking?fbclid=IwAR-test' }));
    expect(ctx.pageUrl).toBe('https://www.mybusby.com/senior-booking');
    await reportBookingWith(deps({}, seen), booking({ ctx, offer: 'senior' }));

    expect(seen.ga[0].events[0].params.lead_source).toBe('senior-booking');
    // Meta's copy carries the customer's hashed details, so it gives the front page as its address and a plain category.
    expect(seen.meta).toEqual([
      {
        name: 'Schedule',
        eventId: EID,
        sourceUrl: 'https://www.mybusby.com',
        visitor: ctx.meta,
        contact: metaContact(CUSTOMER),
        customData: { booking_type: 'in-person', content_category: 'offer-booking' },
      },
    ]);
    expect(Object.keys(seen.meta[0].contact ?? {}).sort()).toEqual(['em', 'fn', 'ln', 'ph']);
    expect(JSON.stringify(seen.meta)).not.toMatch(/senior/i);
    // Our own record is not sent anywhere, and keeps the real page.
    expect(seen.rows[0].page).toBe('/senior-booking');

    // A request from that page is treated the same even if its source was lost on the way.
    const lost = newSeen();
    await reportBookingWith(deps({}, lost), booking({ ctx }));
    expect(lost.meta[0].sourceUrl).toBe('https://www.mybusby.com');
    expect(JSON.stringify(lost.meta)).not.toMatch(/senior/i);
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

  test('off the live site nothing is saved, nothing is sent and nothing is logged as skipped', async () => {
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
      const ctx = contextFrom(facts(over));
      expect(ctx.live, JSON.stringify(over)).toBe(false);
      await reportBookingWith(deps({}, seen), booking({ ctx }));
      expect([seen.claims, seen.ga, seen.meta, seen.skips], JSON.stringify(over)).toEqual([[], [], [], []]);
      // Nor is our own record kept: it would later be read as a customer's booking.
      expect(seen.rows, JSON.stringify(over)).toEqual([]);
    }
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

// ── The page's word that the visitor is opted out ───────────────────────────

test.describe('a booking from a page that treated the visitor as opted out', () => {
  /**
   * The visitor behind a booking, as app/api/reserve/route.ts reads them: all
   * of what the form sent is handed to the one reading of a request
   * (lib/request-context.ts), which passes these facts to `contextFrom`. The
   * request is the same every time, an American connection with no privacy
   * header and no opt-out cookie. Only what the form said differs.
   *
   * The form's word is passed on here exactly as it came, whatever it is, so
   * the rule that reads it is the site's and not a copy written for the test.
   */
  const visitorBehind = (sent: { optedOut?: unknown }) =>
    contextFrom(facts({ browserOptedOut: sent.optedOut as RequestFacts['browserOptedOut'] }));

  const THEIR_IDS = ['Cj0-test_click', '1234567890.1733400000', '1766000000', 'fb.1.1766000000000', '203.0.113.77', 'iPhone'];

  test('an ordinary booking: their ids are saved with it and sent with it', async () => {
    const ctx = visitorBehind({});
    expect(ctx).toMatchObject({ optedOut: false, sendable: true, clickIds: { gclid: 'Cj0-test_click' } });
    const seen = newSeen();
    await reportBookingWith(deps({}, seen), booking({ ctx }));

    expect(seen.rows[0]).toMatchObject({
      opted_out: false,
      ga_client_id: '1234567890.1733400000',
      // Sent with the booking, as checked below, but not kept: nothing reads it back.
      ga_session_id: null,
      fbp: 'fb.1.1766000000000.1116446470',
      click_ids: { gclid: 'Cj0-test_click' },
    });
    expect(seen.rows[0].touches[0]).toMatchObject({ gclid: 'Cj0-test_click' });
    expect(seen.ga).toHaveLength(1);
    expect(seen.ga[0]).toMatchObject({ clientId: '1234567890.1733400000', sessionId: '1766000000' });
    expect(seen.meta).toHaveLength(1);
    expect(seen.meta[0].visitor).toMatchObject({ fbp: 'fb.1.1766000000000.1116446470', ip: '203.0.113.77' });
    expect(seen.skips).toEqual([]);
  });

  test('the same booking with the page\'s word: nothing is sent, and none of their ids is saved', async () => {
    const ctx = visitorBehind({ optedOut: true });
    // No hashes go back to the page either: the route hands those out only for a visitor who may be reported.
    expect(ctx).toMatchObject({ optedOut: true, sendable: false, ga: {}, clickIds: {} });
    // Nothing of their browser is kept for Meta: no cookie, no click, no address, no browser name.
    for (const kept of ['fbp', 'fbc', 'ip', 'userAgent']) expect(ctx.meta, kept).not.toHaveProperty(kept);
    for (const id of THEIR_IDS) expect(JSON.stringify(ctx), id).not.toContain(id);

    const seen = newSeen();
    await reportBookingWith(deps({}, seen), booking({ ctx }));
    expect([seen.claims, seen.ga, seen.meta]).toEqual([[], [], []]);
    expect(seen.skips).toEqual([
      { key: { platform: 'ga4', event: 'generate_lead', ref: EID }, reason: 'opted_out' },
      { key: { platform: 'meta', event: 'Schedule', ref: EID }, reason: 'opted_out' },
    ]);
    expect(seen.rows).toHaveLength(1);
    expect(seen.rows[0]).toMatchObject({
      opted_out: true,
      ga_client_id: null,
      ga_session_id: null,
      fbp: null,
      fbc: null,
      click_ids: {},
    });
    for (const touch of seen.rows[0].touches) for (const k of CLICK_ID_KEYS) expect(touch).not.toHaveProperty(k);
    for (const id of THEIR_IDS) expect(JSON.stringify(seen.rows[0]), id).not.toContain(id);
    // What the ad was is still known, only not which click.
    expect(seen.rows[0]).toMatchObject({ utm_source: 'google', utm_campaign: 'spring', channel_group: 'Paid Search' });
  });

  test('anything but a plain yes is not the page\'s word, and changes nothing', async () => {
    const plain = visitorBehind({});
    // A plain form post (no JavaScript) has no such field at all, and is one of these.
    for (const said of [undefined, false, 'true', 'yes', 1, null, {}, []]) {
      const ctx = visitorBehind({ optedOut: said });
      expect(ctx, String(said)).toEqual(plain);
      const seen = newSeen();
      await reportBookingWith(deps({}, seen), booking({ ctx }));
      expect([seen.ga.length, seen.meta.length, seen.skips.length], String(said)).toEqual([1, 1, 0]);
      expect(seen.rows[0], String(said)).toMatchObject({ opted_out: false, click_ids: { gclid: 'Cj0-test_click' } });
    }
  });

  test('it can only switch reporting off: a visitor the server sees as opted out stays so', () => {
    for (const said of [false, undefined, 'no', true]) {
      const ctx = contextFrom(facts({ secGpc: '1', browserOptedOut: said as RequestFacts['browserOptedOut'] }));
      expect(ctx, String(said)).toMatchObject({ optedOut: true, sendable: false, clickIds: {} });
    }
  });

  test('the route hands the form\'s whole answer to that one reading, and the forms say it with the one helper', () => {
    // The route cannot be run here as far as a saved booking: that needs a
    // database. So the two lines the tests above stand on are read as written.
    const source = (file: string) => readFileSync(path.join(__dirname, '..', file), 'utf8');

    const route = source('app/api/reserve/route.ts');
    // What the form sent is copied over untouched, and all of it goes to the reading.
    expect(route).toContain('optedOut: sent.optedOut,');
    expect(route).toContain('return requestContext(req, payload);');
    expect(route.match(/requestContext\(/g)).toHaveLength(1);

    // Every booking form sends through lib/booking-client.ts, which adds the
    // word with lib/privacy.ts `optOutNote`. Nothing builds it by hand.
    const senders = [
      'lib/booking-client.ts',
      'hooks/useBookingFunnel.ts',
      'components/locations/ReserveForm.tsx',
      'components/fitting/FittingForm.tsx',
      'components/virtual/VirtualConsultForm.tsx',
      'components/home/QuickBook.tsx',
      'components/home/AppointmentModal.tsx',
    ];
    const byHand = /optedOut\s*:\s*true/;
    expect(byHand.test('...(bbState().optedOut ? { optedOut: true } : {}),')).toBe(true);
    expect(senders.filter((file) => byHand.test(source(file)))).toEqual([]);
    expect(source('lib/booking-client.ts')).toContain('...optOutNote(),');
    // One place sends a booking from the page, so one place has to say it.
    const sending = senders.filter((file) => source(file).includes("fetch('/api/reserve'"));
    expect(sending).toEqual(['lib/booking-client.ts']);
  });
});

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

  test('the page address given to Meta is the page itself, except for the senior page', () => {
    const site = 'https://www.mybusby.com';
    expect(metaPageAddress(`${site}/sale-booking`, 'sale')).toBe(`${site}/sale-booking`);
    expect(metaPageAddress(`${site}/appointment`)).toBe(`${site}/appointment`);
    expect(metaPageAddress(site)).toBe(site);
    // By the booking's offer, wherever the request says it came from.
    expect(metaPageAddress(`${site}/senior-booking`, 'senior')).toBe(site);
    expect(metaPageAddress(`${site}/appointment`, 'senior')).toBe(site);
    expect(metaPageAddress(site, 'senior')).toBe(site);
    // And by the address, whatever the booking's offer.
    for (const page of ['/senior-booking', '/senior-booking/', '/Senior-Booking']) {
      expect(metaPageAddress(`${site}${page}`), page).toBe(site);
      expect(metaPageAddress(`${site}${page}`, 'sale'), page).toBe(site);
    }
    // A preview keeps its own address, without the page.
    expect(metaPageAddress('https://busby-abc.vercel.app/senior-booking', 'senior')).toBe('https://busby-abc.vercel.app');
    // Something that is not an address at all still never comes back for the senior page.
    expect(metaPageAddress('senior-booking', 'senior')).toMatch(/^https?:\/\/[^/]+$/);
    expect(metaPageAddress('not an address', 'sale')).toBe('not an address');
  });

  test('the confirmation page is handed no Meta hashes after a booking on the senior page', () => {
    const match = bookingMatch(CUSTOMER);
    expect(Object.keys(match).sort()).toEqual(['em', 'fn', 'gem', 'gph', 'ln', 'ph']);
    // Every other page: all of them, untouched.
    for (const offer of [undefined, 'sale', 'local', 'studio-go', 'sleep-tips', 'made-up']) {
      expect(matchForOffer(match, offer), String(offer)).toBe(match);
    }
    // The senior page: Google's two only.
    expect(matchForOffer(match, 'senior')).toEqual({ gem: match.gem, gph: match.gph });
    expect(matchForOffer({ em: match.em, fn: match.fn, gph: match.gph }, 'senior')).toEqual({ gph: match.gph });
    // Nothing left is nothing at all, not an empty set.
    expect(matchForOffer({ em: match.em, ph: match.ph, fn: match.fn, ln: match.ln }, 'senior')).toBeUndefined();
    expect(matchForOffer(undefined, 'senior')).toBeUndefined();
    expect(matchForOffer(undefined, 'sale')).toBeUndefined();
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

  test('a Gmail address is hashed for Google without its dots and without a plus tag, and for Meta as typed', () => {
    // SHA-256 worked out separately, e.g. `printf %s johndoe@gmail.com | sha256sum`.
    const FOR_GOOGLE = '06a240d11cc201676da976f7b49341181fd180da37cbe40a77432c0a366c80c3'; // "johndoe@gmail.com"
    const FOR_META = '10d3751c9e26e358175748bd29cc0405aef2667f728273c9c18ed5d76042d95a'; // "john.doe+busby@gmail.com"
    const typed = ' John.Doe+Busby@Gmail.com ';

    // What the confirmation page is handed for the Google tag and the Meta pixel.
    expect(bookingMatch({ email: typed, phone: '', name: '' })).toEqual({ em: FOR_META, gem: FOR_GOOGLE });
    // The one function both the tag and the files uploaded to Google get their
    // hash from, so an uploaded sale matches what the tag sent.
    expect(googleContact({ email: typed })).toEqual({ sha256_email_address: FOR_GOOGLE });
    // Meta's rule is as it was: trimmed and lower case, nothing taken out.
    expect(metaContact({ email: typed })).toEqual({ em: [FOR_META] });
    expect(normEmail(typed)).toBe('john.doe+busby@gmail.com');

    // Google's own example, and the other name Gmail goes by.
    expect(normGmail('cloudy.sanfrancisco+shopping@gmail.com')).toBe('cloudysanfrancisco@gmail.com');
    expect(normGmail('J.Doe+one+two@GoogleMail.com')).toBe('jdoe@googlemail.com');
    expect(normGmail('avery.chen@gmail.com')).toBe('averychen@gmail.com');
    // Any other address keeps its dots and its plus: there they can be part of the name.
    expect(normGmail('User.Name+NYC@Example.com')).toBe('user.name+nyc@example.com');
    expect(normGmail('a.b+c@gmail.com.example')).toBe('a.b+c@gmail.com.example');
    // An address that would be left with no name at all is kept as typed.
    for (const odd of ['+tag@gmail.com', '...@gmail.com', '.+x@googlemail.com']) expect(normGmail(odd), odd).toBe(odd);
    for (const none of [undefined, null, '', '   ']) expect(normGmail(none)).toBeUndefined();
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

  test('an address with anything around it is refused, so the daily limit on confirmations counts every email to an inbox', async ({ request }) => {
    const refusal = async (email: string) => {
      const res = await post(request, { name: 'Avery Chen', email, phone: '12345' });
      expect(res.status(), email).toBe(400);
      return ((await res.json()) as { error: string }).error;
    };
    for (const email of ['a1<victim@gmail.com>', '"victim"@gmail.com', '(a)victim@gmail.com', 'victim@gmail.com.', 'x@example.com,victim@gmail.com']) {
      expect(await refusal(email), email).toBe('Name and a valid email are required.');
    }
    // A plain address passes, tag and apostrophe and all. The phone number is the next thing looked at.
    for (const email of ['victim@gmail.com', ' Avery.Chen+busby@Gmail.com ', "sean.o'brien@example.co.uk"]) {
      expect(await refusal(email), email).toBe('Please enter a valid 10-digit US phone number.');
    }
  });

  test('an address that only looks right on the screen is tidied, not refused', async ({ request }) => {
    // Pasted from a message or a contact card with an unseen mark at an end, or
    // typed on a phone that curls its apostrophes. The customer sees a good
    // address, so a refusal would leave them nothing to correct. The phone
    // number is the next thing looked at, so its refusal means the address passed.
    const refusal = async (email: string) => {
      const res = await post(request, { name: 'Avery Chen', email, phone: '12345' });
      expect(res.status(), JSON.stringify(email)).toBe(400);
      return ((await res.json()) as { error: string }).error;
    };
    for (const email of ['\u200bann@example.com', '\u202aann@example.com\u202c', 'ann@example.com\u200e', 'mary.o\u2019neil@example.com']) {
      expect(await refusal(email), JSON.stringify(email)).toBe('Please enter a valid 10-digit US phone number.');
    }
    // Inside the address the same marks are a new spelling of one inbox, and stay refused.
    for (const email of ['an\u200bn@example.com', 'ann@\u200eexample.com', '\u200bann<ann@example.com>\u200b']) {
      expect(await refusal(email), JSON.stringify(email)).toBe('Name and a valid email are required.');
    }

    // The route cannot be run here as far as a saved booking: that needs a
    // database. So what happens to the tidied address is read as written: it is
    // the one checked, saved (and so emailed, and hashed for the reports),
    // looked up when the time is taken, and counted for the daily limit.
    const route = readFileSync(path.join(__dirname, '..', 'app/api/reserve/route.ts'), 'utf8');
    expect(route).toContain("const normalizedEmail = tidyEmail(email ?? '');");
    expect(route).toContain('!isPlainEmail(normalizedEmail)');
    expect(route.match(/email: normalizedEmail,/g)).toHaveLength(2);
    expect(route).toContain("rateLimit('reserveEmail', canonicalizeEmail(normalizedEmail))");
  });

  test('a request that is not a form at all is refused, not answered with a server error', async ({ request }) => {
    const json = { 'content-type': 'application/json' };
    const bodies = ['null', '[]', '"booking"', '42', '{"name":', ''];
    for (const data of bodies) {
      const res = await request.post(`${LOCAL}/api/reserve`, { data, headers: json, failOnStatusCode: false });
      expect(res.status(), data).toBe(400);
      expect(await res.json(), data).toEqual({ ok: false, error: 'Name and a valid email are required.' });
    }
    // Fields of the wrong kind count as left out.
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ name: 42, email: 'avery.chen@gmail.com' }, 'Name and a valid email are required.'],
      [{ name: 'Avery Chen', email: { a: 1 } }, 'Name and a valid email are required.'],
      [{ name: 'Avery Chen', email: 'avery.chen@gmail.com', phone: 6305550142 }, 'Please enter a valid 10-digit US phone number.'],
      [{ name: 'Avery Chen', email: 'avery.chen@gmail.com', phone: '6305550142', date: 20270112 }, 'Please choose a valid date.'],
    ];
    for (const [data, error] of cases) {
      const res = await post(request, data);
      expect(res.status(), error).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error });
    }
    // The hidden field marks a robot however it is filled in.
    const robot = await post(request, { name: 'Bot', email: 'bot@example.com', bb_check: true });
    expect(robot.status()).toBe(200);
    expect(await robot.json()).toEqual({ ok: true });
  });

  test('a plain form post (no JavaScript) is read, and sent back to the page it belongs to', async ({ request }) => {
    // Never followed: only the answer itself is read (tests/helpers.ts).
    const form = (fields: Record<string, string>) =>
      request.post(`${LOCAL}/api/reserve`, { form: fields, maxRedirects: 0, failOnStatusCode: false });
    const sentTo = (res: import('@playwright/test').APIResponse) => {
      const to = new URL(res.headers().location ?? '', LOCAL);
      return to.pathname + to.search;
    };

    // A robot that fills the hidden field: the same "ok" page as anyone, and nothing is saved.
    const robot = await form({ name: 'Bot', email: 'bot@example.com', phone: '6305550142', bb_check: 'on' });
    expect(robot.status()).toBe(303);
    expect(sentTo(robot)).toBe('/locations/elmhurst?reserve=ok');

    // An incomplete form goes back with the error flag. It used to end in a server error.
    const incomplete: Array<Record<string, string>> = [
      { name: '', email: 'avery.chen@gmail.com' },
      { name: 'Avery Chen', email: 'avery.chen@gmail.com', phone: '12345' },
      { name: 'Avery Chen', email: 'avery.chen@gmail.com', phone: '6305550142', date: '2026-13-45' },
    ];
    for (const fields of incomplete) {
      const res = await form(fields);
      expect(res.status(), JSON.stringify(fields)).toBe(303);
      expect(sentTo(res), JSON.stringify(fields)).toBe('/locations/elmhurst?reserve=error');
    }
  });
});
