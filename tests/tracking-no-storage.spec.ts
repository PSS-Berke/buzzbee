import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';
import { addDays, earliestBookingDate } from '../lib/slots';
import { test, expect, hydrated, seal, LIVE } from './helpers';

/**
 * A browser that refuses storage.
 *
 * Safari set to block all cookies, Firefox with site data blocked for one site,
 * a browser built into another app: in each of them a page may not even look
 * at its own storage. Reaching for `localStorage` or `sessionStorage` throws.
 *
 * Before the tracking upgrade the site did not start in such a browser. The
 * cart read its saved contents as the page began, the error took the whole
 * page with it, and the customer saw "Application error" where the shop should
 * be. The cart now carries on with nothing saved (contexts/CartContext.tsx),
 * and so does everything the tracking keeps in storage. These tests walk a
 * customer through the shop and a booking in such a browser, so that the first
 * unguarded read anybody adds is caught here and not by a customer.
 *
 * The site runs under its live name, with both tags asked for, because that is
 * the page a real customer gets. Nothing leaves this machine (tests/helpers.ts).
 *
 * Run with: npm run build && npm run test:tracking
 */

// The machine's own clock must not decide the result: Europe counts as opted out.
test.use({ timezoneId: 'America/Chicago', viewport: { width: 1280, height: 900 } });

/** A day that can always be booked: a few days out, in the showroom's calendar. */
const DAY = addDays(earliestBookingDate(), 3);
const CUSTOMER = { name: 'Avery Chen', email: 'avery.chen@gmail.com', phone: '(630) 555-0142' };

type Booking = Record<string, unknown> & { bookingKey?: string };

/** Every error a page of the site throws while the test runs. */
function pageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  return errors;
}

/** No time is taken on any day, and a booking is "saved" the way the real route answers. */
async function answerBookings(context: BrowserContext): Promise<Booking[]> {
  const bookings: Booking[] = [];
  await context.route('**/api/availability*', (route) => route.fulfill({ json: { ok: true, booked: [] } }));
  await context.route('**/api/reserve', async (route) => {
    const body = route.request().postDataJSON() as Booking;
    bookings.push(body);
    await route.fulfill({ json: { ok: true, leadSent: false, eventId: `booking-${body.bookingKey}` } });
  });
  return bookings;
}

/** What the page gets when it reaches for its storage: "open", or the name of the error. */
const storageAnswers = (page: Page) =>
  page.evaluate(() =>
    (['localStorage', 'sessionStorage'] as const).map((name) => {
      try {
        window[name].getItem('anything');
        return 'open';
      } catch (error) {
        return (error as Error).name;
      }
    })
  );

/**
 * Both kinds of storage throw the moment the page reaches for them, the way
 * Safari and Firefox do it. Runs before anything of the page's own.
 */
function refuseStorage() {
  const refuse = () => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  };
  Object.defineProperty(window, 'localStorage', { configurable: true, get: refuse });
  Object.defineProperty(window, 'sessionStorage', { configurable: true, get: refuse });
}

/** No cookie to read, and one that is written is dropped without a word. */
function keepNoCookies() {
  Object.defineProperty(Document.prototype, 'cookie', { configurable: true, get: () => '', set: () => {} });
}

/**
 * The walk: the home page, a product, into the cart, the cart page, then a
 * showroom visit booked through to its confirmation page.
 */
async function shopAndBook(page: Page) {
  await page.goto(LIVE + '/');
  await hydrated(page);
  expect(await storageAnswers(page)).toEqual(['SecurityError', 'SecurityError']);
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await expect(page.getByText('Application error')).toHaveCount(0);

  await page.goto(LIVE + '/products/dream');
  await hydrated(page);
  await page.getByRole('button', { name: 'Add to Cart' }).first().click();
  const drawer = page.getByRole('dialog', { name: /your cart/i });
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('Dream');
  // Nothing can be saved, so the cart lives as long as the page does. Moving
  // inside the site keeps it.
  await drawer.getByRole('link', { name: 'View Cart' }).click();
  await page.waitForURL(LIVE + '/cart');
  await expect(page.getByRole('heading', { level: 1, name: 'Shopping Cart' })).toBeVisible();
  await expect(page.getByRole('main')).toContainText('Dream');

  await page.goto(LIVE + '/appointment');
  await hydrated(page);
  const form = page.locator('#book form');
  await form.locator('input[name="name"]').fill(CUSTOMER.name);
  await form.locator('input[name="email"]').fill(CUSTOMER.email);
  await form.locator('input[name="phone"]').fill(CUSTOMER.phone);
  await form.locator('input[name="date"]').fill(DAY);
  await form.getByRole('group', { name: /Pick a time/ }).locator('button:not([disabled])').first().click();
  await form.locator('button[type="submit"]').click();
  await page.waitForURL(/\/appointment\/confirmed\?/);
  await hydrated(page);
  await expect(page.getByRole('heading', { name: 'You’re booked.' })).toBeVisible();
}

test('with storage refused the shop and a booking still work, with no error on any page', async ({ page, context }) => {
  await context.addInitScript(refuseStorage);
  const errors = pageErrors(page);
  const bookings = await answerBookings(context);

  await shopAndBook(page);

  expect(bookings).toHaveLength(1);
  expect(bookings[0]).toMatchObject({ name: CUSTOMER.name, email: CUSTOMER.email, date: DAY });
  // Refusing storage is not a "no" to sharing: this browser keeps cookies, so
  // the switch would hold, and the visitor is an ordinary one.
  expect(bookings[0]).not.toHaveProperty('optedOut');
  expect(await page.evaluate(() => window.__bb)).toMatchObject({ live: true, optedOut: false, tags: true });
  expect(errors).toEqual([]);
});

test('in a browser set to block all site data the same walk works, and the visitor counts as having said no', async ({ playwright }, testInfo) => {
  // A browser of its own whose settings block cookies and storage for every
  // site, which is what "Block all cookies" switches on. It gets the same seal
  // as every other test browser (tests/helpers.ts).
  const profile = testInfo.outputPath('profile-with-site-data-blocked');
  mkdirSync(path.join(profile, 'Default'), { recursive: true });
  writeFileSync(
    path.join(profile, 'Default', 'Preferences'),
    JSON.stringify({ profile: { default_content_setting_values: { cookies: 2 } } })
  );
  const context = await playwright.chromium.launchPersistentContext(profile, {
    timezoneId: 'America/Chicago',
    viewport: { width: 1280, height: 900 },
  });
  try {
    await seal(context);
    const bookings = await answerBookings(context);
    const page = context.pages()[0] ?? (await context.newPage());
    // The browser the tests run in on GitHub is a cut-down Chromium with no
    // such setting: it reads the profile and blocks nothing. There the page is
    // given the same two answers by hand.
    await page.goto(LIVE + '/robots.txt');
    if ((await storageAnswers(page)).includes('open')) {
      await context.addInitScript(refuseStorage);
      await context.addInitScript(keepNoCookies);
    }
    const errors = pageErrors(page);
    const tagFiles: string[] = [];
    page.on('request', (r) => {
      if (/googletagmanager\.com|connect\.facebook\.net/.test(r.url())) tagFiles.push(r.url());
    });

    await shopAndBook(page);

    // The browser says cookies are on, and keeps none. The site found out by trying.
    expect(await page.evaluate(() => ({ enabled: navigator.cookieEnabled, cookies: document.cookie }))).toEqual({ enabled: true, cookies: '' });
    expect(await context.cookies()).toEqual([]);
    expect(await page.evaluate(() => window.__bb)).toMatchObject({ live: true, gpc: false, consentRegion: false, optedOut: true, tags: false });
    // No tag was asked for on any of the five pages, and the booking told the server.
    expect(tagFiles).toEqual([]);
    expect(bookings).toHaveLength(1);
    expect(bookings[0]).toMatchObject({ name: CUSTOMER.name, optedOut: true });

    // The switch says why it is off, and cannot be pressed.
    await page.goto(LIVE + '/privacy-choices');
    await hydrated(page);
    const toggle = page.getByRole('main').getByRole('switch', { name: 'Share my activity with Google and Meta' });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(toggle).toBeDisabled();
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Off: this browser keeps no cookies');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
