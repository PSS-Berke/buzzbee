import type { Page } from '@playwright/test';
import { BASE_TABLES } from '../lib/base-tables.mjs';
import { MARKETING_TABLES } from '../lib/marketing-tables.mjs';
import {
  gaEventBody,
  metaEventBody,
  metaEventTooOld,
  META_WEBSITE_MAX_AGE_MS,
} from '../lib/server-event-shapes';
import { SHOP_TABLES } from '../lib/shop-tables.mjs';
import { CONSENT_COUNTRIES, CONSENT_TZ_EXACT, CONSENT_TZ_PREFIXES } from '../lib/tracking-config';
import { test, expect, LOCAL } from './helpers';
import { makeTestDb, type TestDb } from './pg';

/**
 * Checks on the ground the other tracking tests stand on: the throwaway
 * database (tests/pg.ts), the seal that keeps a test browser from reaching the
 * outside world (tests/helpers.ts, playwright.config.ts), and two small rules
 * every later part relies on.
 *
 * Run with: npm run build && npm run test:tracking
 */

test.describe('the test database', () => {
  let db: TestDb;
  test.beforeAll(async () => {
    db = await makeTestDb();
  });
  test.afterAll(async () => {
    await db.close();
  });

  test('has every table of the site, and creating them again changes nothing', async () => {
    const tables = async () =>
      (await db.q<{ name: string }>`
        select table_name as name from information_schema.tables where table_schema = 'public' order by 1
      `).map((r) => r.name);

    const before = await tables();
    expect(before).toEqual([
      'ad_spend',
      'booking_outcomes',
      'notification_recipients',
      'rate_limits',
      'reservations',
      'shop_events',
      'short_link_clicks',
      'short_links',
      'subscribes',
      'tracking_context',
      'tracking_sends',
      'web_order_items',
      'web_order_refunds',
      'web_orders',
      'welcomed_emails',
    ]);

    // The live site and scripts/init-db.mjs both run these lists more than once.
    await db.q`insert into short_links (slug, path) values (${'kept'}, ${'/appointment'})`;
    for (const statement of [...MARKETING_TABLES, ...MARKETING_TABLES, ...BASE_TABLES, ...SHOP_TABLES]) {
      await db.exec(statement);
    }
    expect(await tables()).toEqual(before);
    expect(await db.q`select slug from short_links`).toEqual([{ slug: 'kept' }]);
  });

  test('gives values back the way the live database driver does', async () => {
    const [booking] = await db.q<{ id: unknown; mattresses: unknown; created_at: unknown; preferred_date: unknown }>`
      insert into reservations (name, email, preferred_date, time_slot, mattresses, location)
      values (${'Pat Example'}, ${'pat@example.com'}, ${'2026-07-24'}, ${'14:30'}, ${['dream', 'studio-hybrid']}, ${'elmhurst'})
      returning id, mattresses, created_at, preferred_date
    `;
    // A bigserial id is a string, as lib/db.ts expects ("comes back from the driver as a string").
    expect(booking.id).toBe('1');
    expect(booking.mattresses).toEqual(['dream', 'studio-hybrid']);
    expect(booking.created_at).toBeInstanceOf(Date);
    expect(booking.preferred_date).toBeInstanceOf(Date);

    const touches = [{ utm_source: 'google', gclid: 'abc' }];
    await db.q`
      insert into tracking_context (kind, ref, click_ids, touches, value_cents)
      values ('booking', ${String(booking.id)}, ${JSON.stringify({ gclid: 'abc' })}::jsonb, ${JSON.stringify(touches)}::jsonb, ${59900})
    `;
    const [saved] = await db.q<Record<string, unknown>>`
      select click_ids, touches, value_cents, opted_out, event_id, count(*) over () as n
        from tracking_context where kind = 'booking'
    `;
    expect(saved).toEqual({
      click_ids: { gclid: 'abc' },
      touches,
      value_cents: 59900,
      opted_out: false,
      event_id: null,
      // count(*) is a bigint, so a string. Code that adds to it must convert first.
      n: '1',
    });
  });

  test('reports a failed query with the Postgres error code', async () => {
    const slot = () => db.q`
      insert into reservations (name, email, preferred_date, time_slot, location)
      values ('A', 'a@example.com', '2026-08-01', '10:00', 'elmhurst')
    `;
    await slot();
    // The booking form tells "slot taken" from this code (lib/db.ts).
    await expect(slot()).rejects.toMatchObject({ code: '23505' });
    // The marketing tables are created on demand when this code is seen (lib/marketing-db.ts).
    await expect(db.q`select 1 from no_such_table`).rejects.toMatchObject({ code: '42P01' });
    // A list handed over as it is becomes a Postgres array, which a jsonb column
    // refuses. The live driver does the same, so the mistake shows up here first.
    await expect(
      db.q`insert into tracking_context (kind, ref, touches) values ('signup', 'x', ${[{ utm_source: 'google' }]})`
    ).rejects.toMatchObject({ code: '22P02' });
  });

  test('keeps two databases apart', async () => {
    const other = await makeTestDb();
    try {
      await other.q`insert into short_links (slug, path) values ('only-here', '/')`;
      expect(await other.q`select slug from short_links where slug = 'only-here'`).toHaveLength(1);
      expect(await db.q`select slug from short_links where slug = 'only-here'`).toHaveLength(0);
    } finally {
      await other.close();
    }
  });
});

test.describe('the seal on the test browser', () => {
  // A name that is not ours. If a request for it ever left the browser it would
  // fail as "name not resolved"; cut off by the seal it fails as "failed".
  const OUTSIDE = 'http://outside.invalid/';

  async function tryToLeave(page: Page) {
    await page.goto(LOCAL + '/terms');
    return page.evaluate(async (outside) => {
      const reached = await fetch(outside, { mode: 'no-cors' }).then(
        () => true,
        () => false
      );
      const signup = await fetch('/api/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email' }),
      });
      return { reached, status: signup.status, answer: await signup.json() };
    }, OUTSIDE);
  }

  // The canned answer, not the real route's "Please enter a valid email address."
  const SEALED = { reached: false, status: 200, answer: { ok: true, inserted: false } };

  test('covers the page a test is given', async ({ page }) => {
    const cutOff = page.waitForEvent('requestfailed', (r) => r.url() === OUTSIDE);
    expect(await tryToLeave(page)).toEqual(SEALED);
    expect((await cutOff).failure()?.errorText).toBe('net::ERR_FAILED');
  });

  test('covers a context a spec opens for itself', async ({ browser }) => {
    const context = await browser.newContext({ timezoneId: 'Europe/Berlin' });
    try {
      const page = await context.newPage();
      const cutOff = page.waitForEvent('requestfailed', (r) => r.url() === OUTSIDE);
      expect(await tryToLeave(page)).toEqual(SEALED);
      expect((await cutOff).failure()?.errorText).toBe('net::ERR_FAILED');
    } finally {
      await context.close();
    }
  });

  test('covers a page opened straight from the browser', async ({ browser }) => {
    const page = await browser.newPage();
    try {
      expect(await tryToLeave(page)).toEqual(SEALED);
    } finally {
      await page.close();
    }
  });

  test('has a second lock: a browser that lost the seal still cannot look up an outside name', async ({ browser }) => {
    const context = await browser.newContext();
    try {
      // What a careless spec could do. Only the browser's own start-up rules
      // (playwright.config.ts) are left to stop the request.
      await context.unrouteAll();
      const page = await context.newPage();
      // A blank page, not one of ours: if the lock were missing, this test must
      // not be the thing that loads a real tag.
      await page.goto('about:blank');
      const failed = page.waitForEvent('requestfailed', (r) => r.url() === 'https://example.com/');
      const reached = await page.evaluate(() =>
        fetch('https://example.com/', { mode: 'no-cors' }).then(
          () => true,
          () => false
        )
      );
      expect(reached).toBe(false);
      expect((await failed).failure()?.errorText).toBe('net::ERR_NAME_NOT_RESOLVED');
    } finally {
      await context.close();
    }
  });

  test('still lets a test give its own answer', async ({ browser }) => {
    const context = await browser.newContext();
    try {
      await context.route('**/api/subscribe', (route) => route.fulfill({ json: { ok: true, inserted: true } }));
      const page = await context.newPage();
      expect((await tryToLeave(page)).answer).toEqual({ ok: true, inserted: true });
    } finally {
      await context.close();
    }
  });
});

test('a server event with an unreadable time is sent as "now", not with a broken time', () => {
  const now = Date.UTC(2026, 6, 1, 12, 0, 0);
  const bad = new Date('nope');
  const input = { name: 'Schedule', eventId: 'booking-1', sourceUrl: 'https://www.mybusby.com/appointment', customData: {} };

  const meta = metaEventBody({ ...input, at: bad }, now) as { data: Array<{ event_time: number }> };
  expect(meta.data[0].event_time).toBe(now / 1000);
  expect(metaEventTooOld({ at: bad }, now)).toBe(false);
  // The same body as when no time is given at all.
  expect(meta).toEqual(metaEventBody(input, now));

  // A real time still goes through, and the age limit still holds.
  const earlier = new Date(now - 60_000);
  expect((metaEventBody({ ...input, at: earlier }, now) as typeof meta).data[0].event_time).toBe((now - 60_000) / 1000);
  expect(metaEventTooOld({ at: new Date(now - META_WEBSITE_MAX_AGE_MS - 1) }, now)).toBe(true);

  // Google's body leaves the time out, which Google reads as "now".
  expect(gaEventBody({ clientId: '1.2', at: bad, events: [{ name: 'generate_lead', params: {} }] }, now)).not.toHaveProperty(
    'timestamp_micros'
  );
});

test('the server asks first wherever the browser does', () => {
  const countries: readonly string[] = CONSENT_COUNTRIES;
  expect(new Set(countries).size).toBe(countries.length);
  for (const code of countries) expect(code).toMatch(/^[A-Z]{2}$/);

  // The EU, Iceland, Liechtenstein, Norway, the UK and Switzerland.
  const required = 'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO GB CH';
  // Lands whose clocks the browser rule already catches, and the parts of France overseas.
  const alsoCaught = 'AX FO SJ GI GG IM JE GP MQ GF RE YT MF';
  for (const code of `${required} ${alsoCaught}`.split(' ')) expect(countries, code).toContain(code);

  // Cyprus is in the EU, but its clock is not named "Europe/...".
  const zones: readonly string[] = CONSENT_TZ_EXACT;
  expect(CONSENT_TZ_PREFIXES).toEqual(['Europe/']);
  for (const zone of ['Asia/Nicosia', 'Atlantic/Reykjavik', 'Atlantic/Canary', 'Indian/Reunion']) {
    expect(zones, zone).toContain(zone);
  }
  expect(new Set(zones).size).toBe(zones.length);
});
