import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { reportBookingWith, type BookingReportDeps, type BookingReportInput } from '../lib/booking-report';
import { metaPageAddress } from '../lib/booking-shapes';
import { leadEvent } from '../lib/lead-shapes';
import { metaContact } from '../lib/order-events';
import { contextFrom, type RequestFacts } from '../lib/request-shapes';
import { metaEventBody, type MetaEventInput } from '../lib/server-event-shapes';
import { test, expect } from './helpers';

/**
 * What Meta is told about the page an event happened on, without a browser.
 *
 * /senior-booking is for guests 65 and older. Nothing sent to Meta may carry
 * both a customer's hashed contact details and that page's address: together
 * they would tell Meta a named person's age (lib/booking-shapes.ts).
 *
 * The rule is kept in one place, where every event to Meta is put together
 * (lib/server-event-shapes.ts `metaEventBody`), so no sender has to remember
 * it. It was once kept by the booking alone, and a newsletter signup made in
 * the footer of the senior page went out with its real address.
 *
 * Checked here: the rule itself, each sender that pairs contact details with a
 * page (the booking's Schedule, the signup's Lead, the checkout step), and that
 * there is no second way out to Meta that goes round it.
 *
 * Run with: npm run build && npm run test:tracking
 */

const SITE = 'https://www.mybusby.com';
const NOW = Date.parse('2026-12-20T18:00:00.000Z');
const EID = 'booking-3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const CUSTOMER = { email: 'avery.chen@gmail.com', phone: '+16305550142', name: 'Avery Chen' };

/** The senior page as a request can name it: as it is, with a slash after it, and in capitals. */
const SENIOR_PAGES = ['/senior-booking', '/senior-booking/', '/Senior-Booking', '/SENIOR-BOOKING//'];

/** A visitor on the live site who may be tracked, on `page`. */
function visitorOn(page: string, over: Partial<RequestFacts> = {}) {
  return contextFrom({
    production: true,
    host: 'www.mybusby.com',
    ownOrigin: SITE,
    cookie: '_fbp=fb.1.1766000000000.1116446470',
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    secGpc: null,
    secFetchSite: 'same-origin',
    origin: SITE,
    referer: `${SITE}${page}?fbclid=IwAR-test`,
    country: 'US',
    region: 'IL',
    ip: '203.0.113.77',
    ga: {},
    attribution: undefined,
    nowMs: NOW,
    ...over,
  });
}

/** The one event inside a request to Meta. */
function sentToMeta(event: MetaEventInput): Record<string, unknown> {
  const body = metaEventBody(event, NOW) as { data: Array<Record<string, unknown>> };
  expect(body.data).toHaveLength(1);
  return body.data[0];
}

const event = (over: Partial<MetaEventInput>): MetaEventInput => ({ name: 'Lead', eventId: 'signup-1', customData: {}, ...over });

test.describe('the page address Meta is given', () => {
  test('an event that carries hashed contact details never names the senior page', () => {
    const contacts: Array<Record<string, string[]>> = [
      metaContact(CUSTOMER),
      metaContact({ email: CUSTOMER.email }),
      metaContact({ phone: CUSTOMER.phone }),
      metaContact({ name: CUSTOMER.name }),
    ];
    for (const page of SENIOR_PAGES) {
      for (const contact of contacts) {
        const sent = sentToMeta(event({ sourceUrl: `${SITE}${page}`, contact }));
        const what = `${page} with ${Object.keys(contact).join(', ')}`;
        // The site's front page instead, and the details still go.
        expect(sent.event_source_url, what).toBe(SITE);
        expect(sent.user_data, what).toEqual(contact);
        expect(JSON.stringify(sent), what).not.toMatch(/senior/i);
      }
    }
    // A preview keeps its own address, without the page.
    expect(sentToMeta(event({ sourceUrl: 'https://busby-abc.vercel.app/senior-booking', contact: metaContact(CUSTOMER) })).event_source_url).toBe(
      'https://busby-abc.vercel.app'
    );
  });

  test('an event with no contact details keeps its real address, the senior page included', () => {
    const visitor = { fbp: 'fb.1.1766000000000.1116446470', ip: '203.0.113.77', userAgent: 'Mozilla/5.0' };
    for (const page of SENIOR_PAGES) {
      // No contact at all, and a set of contact details with nothing in it.
      for (const contact of [undefined, {}, metaContact({})]) {
        const sent = sentToMeta(event({ name: 'ViewContent', sourceUrl: `${SITE}${page}`, visitor, contact }));
        expect(sent.event_source_url, page).toBe(`${SITE}${page}`);
        // Nothing of a person's contact details is in it: the cookie and the browser only.
        expect(Object.keys(sent.user_data as object).sort(), page).toEqual(['client_ip_address', 'client_user_agent', 'fbp']);
      }
    }
  });

  test('every other page keeps its address, with contact details or without', () => {
    const contact = metaContact(CUSTOMER);
    for (const page of ['', '/sale-booking', '/elmhurst-booking', '/appointment', '/checkout', '/checkout/success', '/sleep-guide', '/studio-go']) {
      expect(sentToMeta(event({ sourceUrl: `${SITE}${page}`, contact })).event_source_url, page).toBe(`${SITE}${page}`);
      expect(sentToMeta(event({ sourceUrl: `${SITE}${page}` })).event_source_url, page).toBe(`${SITE}${page}`);
    }
  });

  test('a showroom sale carries no page at all, whatever it was handed', () => {
    const sale = event({ name: 'Purchase', eventId: 'sale-4101', actionSource: 'physical_store', sourceUrl: `${SITE}/senior-booking`, contact: metaContact(CUSTOMER) });
    expect(sentToMeta(sale)).not.toHaveProperty('event_source_url');
    expect(JSON.stringify(sentToMeta(sale))).not.toMatch(/senior/i);
  });

  test('it is the same rule the booking has always used, applied to the address alone', () => {
    for (const page of [...SENIOR_PAGES, '/sale-booking', '/appointment', '']) {
      const address = `${SITE}${page}`;
      expect(sentToMeta(event({ sourceUrl: address, contact: metaContact(CUSTOMER) })).event_source_url, page).toBe(metaPageAddress(address));
    }
  });
});

test.describe('each sender that pairs contact details with a page', () => {
  /** A booking's report with stand-ins for the database and the senders: only what would go to Meta is kept. */
  async function scheduleFor(over: Partial<BookingReportInput> & Pick<BookingReportInput, 'ctx'>): Promise<MetaEventInput> {
    const toMeta: MetaEventInput[] = [];
    const deps: BookingReportDeps = {
      recordContext: async () => true,
      sendOnce: async (_key, send) => {
        await send();
        return { state: 'ok' };
      },
      recordSkip: async () => {},
      sendGa: async () => ({ ok: true, status: 204 }),
      sendMeta: async (opts) => {
        toMeta.push(opts);
        return { ok: true, status: 200 };
      },
      gaConfigured: () => false,
      metaConfigured: () => true,
      nowMs: NOW,
    };
    await reportBookingWith(deps, { eid: EID, reservationId: 77, record: CUSTOMER, mode: 'in-person', ...over });
    expect(toMeta).toHaveLength(1);
    return toMeta[0];
  }

  test('the booking: its Schedule goes out exactly as before', async () => {
    // An ordinary ad page is named, with every detail.
    const ctx = visitorOn('/sale-booking');
    expect(sentToMeta(await scheduleFor({ ctx, offer: 'sale' }))).toEqual({
      event_name: 'Schedule',
      event_time: NOW / 1000,
      event_id: EID,
      action_source: 'website',
      event_source_url: `${SITE}/sale-booking`,
      user_data: {
        ...metaContact(CUSTOMER),
        fbp: 'fb.1.1766000000000.1116446470',
        client_ip_address: '203.0.113.77',
        client_user_agent: ctx.meta.userAgent,
      },
      custom_data: { booking_type: 'in-person', content_category: 'sale-booking' },
    });

    // The senior page: the front page and a category that says nothing.
    for (const page of SENIOR_PAGES) {
      const sent = sentToMeta(await scheduleFor({ ctx: visitorOn(page), offer: 'senior' }));
      expect(sent, page).toMatchObject({ event_source_url: SITE, user_data: metaContact(CUSTOMER), custom_data: { content_category: 'offer-booking' } });
      expect(JSON.stringify(sent), page).not.toMatch(/senior/i);
    }
    // A senior booking whose request names another page: still the front page.
    // Only the booking knows its offer, which is why it keeps a rule of its own as well.
    expect(sentToMeta(await scheduleFor({ ctx: visitorOn('/appointment'), offer: 'senior' })).event_source_url).toBe(SITE);
    // A booking from the senior page whose offer was lost on the way: the address alone is enough.
    expect(sentToMeta(await scheduleFor({ ctx: visitorOn('/senior-booking') })).event_source_url).toBe(SITE);
  });

  test('the signup: a Lead from the footer of the senior page gives the front page', () => {
    for (const page of SENIOR_PAGES) {
      const ctx = visitorOn(page);
      expect(ctx.pageUrl, page).toBe(`${SITE}${page}`);
      const sent = sentToMeta(leadEvent({ id: 12, email: 'Guest@Example.com', method: 'newsletter', ctx }));
      expect(sent, page).toMatchObject({
        event_name: 'Lead',
        event_id: 'signup-12',
        event_source_url: SITE,
        user_data: metaContact({ email: 'guest@example.com' }),
        custom_data: { content_name: 'newsletter' },
      });
      expect(JSON.stringify(sent), page).not.toMatch(/senior/i);
    }
    // From any other page it names the page, as before.
    expect(sentToMeta(leadEvent({ id: 13, email: 'guest@example.com', method: 'sleep_guide', ctx: visitorOn('/sleep-guide') })).event_source_url).toBe(
      `${SITE}/sleep-guide`
    );
  });

  test('the checkout step: with the shopper\'s email it could not name the senior page either', () => {
    // Built the way lib/shop-events.ts `sendShopEvent` builds it. That file can
    // only be loaded by the server, so its event is put together here by hand.
    const step = (page: string, email?: string): MetaEventInput => {
      const ctx = visitorOn(page);
      return {
        name: 'InitiateCheckout',
        eventId: 'e-1',
        sourceUrl: ctx.pageUrl,
        visitor: ctx.meta,
        contact: email ? metaContact({ email }) : undefined,
        customData: { currency: 'USD', value: 799 },
      };
    };
    expect(sentToMeta(step('/senior-booking', 'shopper@example.com')).event_source_url).toBe(SITE);
    expect(sentToMeta(step('/checkout', 'shopper@example.com')).event_source_url).toBe(`${SITE}/checkout`);
    // A step with no email carries no contact details, and keeps its page.
    expect(sentToMeta(step('/studio-go')).event_source_url).toBe(`${SITE}/studio-go`);
    // It is still built that way: the page as the request gave it, and the email only when there is one.
    const shop = readFileSync(path.join(__dirname, '..', 'lib/shop-events.ts'), 'utf8');
    expect(shop).toContain('sourceUrl: ctx.pageUrl,');
    expect(shop).toContain('contact: opts.email ? metaContact({ email: opts.email }) : undefined,');
  });
});

test.describe('the one way out to Meta', () => {
  const root = path.join(__dirname, '..');

  /** Every source file of the site under `dir`. */
  function sourcesUnder(dir: string): string[] {
    return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return sourcesUnder(file);
      return /\.tsx?$/.test(entry.name) ? [file] : [];
    });
  }

  test('only lib/meta-server.ts posts to Meta, and what it posts is put together by metaEventBody', () => {
    const files = [...sourcesUnder('app'), ...sourcesUnder('lib')];
    const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
    // Meta's server address appears in one file, so no event can leave by another road.
    expect(files.filter((file) => read(file).includes('graph.facebook.com'))).toEqual(['lib/meta-server.ts']);
    const sender = read('lib/meta-server.ts');
    expect(sender).toContain('body: JSON.stringify(metaEventBody(opts)),');
    expect(sender.match(/\bfetch\(/g)).toHaveLength(1);
  });
});
