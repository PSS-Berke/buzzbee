import type { Locator, Page } from '@playwright/test';
import { bookingMatch } from '../lib/booking-report';
import { BOOKED_AT_KEY, parseBookingValue } from '../lib/booking-shapes';
import { comparableProducts } from '../lib/compare';
import { scheduledSlotsForDate } from '../lib/availability';
import { ALL_SLOTS, addDays, earliestBookingDate, showroomToday } from '../lib/slots';
import { BOOKING_EVENT_ID_RE, META_PIXEL_ID } from '../lib/tracking-config';
import { test, expect, watch, names, hydrated, withGpc, LIVE, LOCAL, type Sent } from './helpers';

/**
 * Booking a visit, from the first look at a form to the confirmation page.
 *
 * Every booking form reports the same steps (hooks/useBookingFunnel.ts), sends
 * the booking with its own random key and where the visitor came from
 * (lib/booking-client.ts), and hands over to /appointment/confirmed, which
 * counts the booking once and only for the browser that just made it
 * (components/booking/BookingConfirmedTracker.tsx).
 *
 * A visitor who compared beds first finds them ticked on the form. The beds of
 * a comparison that began on Shop by Feel follow from what the visitor said
 * about their body, so those reach the form without ever being in an address,
 * an event or the browser's storage.
 *
 * No booking is saved and nothing is emailed: /api/reserve is answered here, in
 * the test, the way the server would. Off the live site every event is printed
 * instead of sent, and the tests read those lines.
 *
 * Run with: npm run build && npm run test:tracking
 */

// The machine's own clock must not decide the result: Europe counts as opted out.
test.use({ timezoneId: 'America/Chicago', viewport: { width: 1280, height: 900 } });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A day that can always be booked: a few days out, in the showroom's calendar. */
const DAY = addDays(earliestBookingDate(), 3);
const CUSTOMER = { name: 'Avery Chen', email: 'avery.chen@gmail.com', phone: '(630) 555-0142' };
const NOTES = 'side sleeper with shoulder pain';
// Nothing the customer typed may ever show up in an event.
const TYPED = /avery|chen|gmail|@|630|555|0142|shoulder|sleeper/i;
/** A printed event with the booking's random id taken out: its digits could spell part of a phone number by chance. */
const withoutIds = (line: string) => line.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>');

type Body = Record<string, unknown> & { bookingKey?: string };
type Answer = { status?: number; json?: unknown; abort?: boolean };

/** No time is taken on any day. */
async function stubAvailability(page: Page) {
  await page.route('**/api/availability*', (route) => route.fulfill({ json: { ok: true, booked: [] } }));
}

/** Answer /api/reserve as the server would, and keep what each form sent. */
async function stubReserve(page: Page, answer: (body: Body, nth: number) => Answer): Promise<Body[]> {
  const bodies: Body[] = [];
  await page.route('**/api/reserve', async (route) => {
    const body = route.request().postDataJSON() as Body;
    bodies.push(body);
    const { status = 200, json, abort } = answer(body, bodies.length);
    if (abort) return route.abort();
    await route.fulfill({ status, json });
  });
  return bodies;
}

/** "Saved": the id is built from the form's key, as the real route builds it. */
const saved =
  (extra: Record<string, unknown> = {}) =>
  (body: Body): Answer => ({ json: { ok: true, leadSent: false, eventId: `booking-${body.bookingKey}`, ...extra } });

/** Every preview line as printed, to look for things that must never be in one. */
function rawLines(page: Page): string[] {
  const lines: string[] = [];
  page.on('console', (msg) => {
    if (msg.text().startsWith('[tracking preview]')) lines.push(msg.text());
  });
  return lines;
}

/** Keep a copy of the note the form leaves for the confirmation page, which that page removes as it reads it. */
async function keepHandoff(page: Page) {
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (this === window.sessionStorage && key === 'bb_booked') set.call(window.localStorage, 'test_handoff', value);
      return set.call(this, key, value);
    };
  });
}
const keptHandoff = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('test_handoff') ?? 'null'));

const steps = (sent: Sent[]) => sent.filter((e) => e.name.startsWith('booking_')).map((e) => e.name);
const only = (sent: Sent[], ...wanted: string[]) => sent.filter((e) => wanted.includes(e.name));
const count = (sent: Sent[], name: string) => sent.filter((e) => e.name === name).length;

/** The events a confirmation page can send for a booking. */
const COUNTING = ['generate_lead', 'Schedule', 'conversion', 'sale_booking', 'SaleBooking', 'senior_booking', 'SeniorBooking'];
const counted = (sent: Sent[]) => names(only(sent, ...COUNTING));

/** Name, email, phone, a day and the first open time, in the three forms that share that layout. */
async function fill(form: Locator, opts: { skipName?: boolean } = {}) {
  if (!opts.skipName) await form.locator('input[name="name"]').fill(CUSTOMER.name);
  await form.locator('input[name="email"]').fill(CUSTOMER.email);
  await form.locator('input[name="phone"]').fill(CUSTOMER.phone);
  await form.locator('input[name="date"]').fill(DAY);
  await pickTime(form);
}
const pickTime = (form: Locator) =>
  form.getByRole('group', { name: /Pick a time/ }).locator('button:not([disabled])').first().click();
const submit = (form: Locator) => form.locator('button[type="submit"]').click();

async function onConfirmedPage(page: Page): Promise<URL> {
  await page.waitForURL(/\/appointment\/confirmed\?/);
  await hydrated(page);
  return new URL(page.url());
}

/** Give a page that should send nothing the time to prove it. */
const settle = (page: Page) => page.waitForTimeout(400);

test.describe('the steps of a booking', () => {
  test('/appointment: each step once and in order, then the booking is counted once', async ({ page, browser }) => {
    const sent = await watch(page);
    const lines = rawLines(page);
    await stubAvailability(page);
    await keepHandoff(page);
    const bodies = await stubReserve(page, saved());

    await page.goto('/appointment?utm_source=google&utm_medium=cpc&utm_campaign=spring&gclid=Test-Click_123');
    await hydrated(page);
    await expect.poll(() => steps(sent)).toEqual(['booking_view']);

    const form = page.locator('#book form');
    // Switching to a video call is the first touch of the form, so "started" comes with it.
    await form.getByRole('button', { name: /Talk by video first/ }).click();
    await expect.poll(() => steps(sent)).toEqual(['booking_view', 'booking_form_start', 'booking_mode_toggle']);
    // Pressing the choice that is already made is not a switch.
    await form.getByRole('button', { name: /Talk by video first/ }).click();

    await form.locator('textarea[name="notes"]').fill(NOTES);
    await fill(form);
    // The same day and the same time again are not new steps.
    await form.locator('input[name="date"]').fill(DAY);
    await pickTime(form);
    await submit(form);
    const url = await onConfirmedPage(page);

    expect(steps(sent)).toEqual([
      'booking_view',
      'booking_form_start',
      'booking_mode_toggle',
      'booking_date_pick',
      'booking_slot_pick',
      'booking_submit',
    ]);
    // All to Google, all under this form's own name.
    for (const e of sent.filter((s) => s.name.startsWith('booking_'))) {
      expect(e.to).toBe('google');
      expect(e.params.booking_page).toBe('appointment');
    }
    expect(only(sent, 'booking_mode_toggle')[0].params).toEqual({ booking_page: 'appointment', booking_type: 'virtual' });
    expect(only(sent, 'booking_submit')[0].params).toEqual({ booking_page: 'appointment', booking_type: 'virtual' });
    // A plain page is not an ad landing page: Meta hears nothing about the form.
    expect(names(sent)).not.toContain('meta:BookingFormStart');

    // What the form sent: its own key, and every arrival of this visitor.
    expect(bodies).toHaveLength(1);
    const body = bodies[0];
    expect(body.bookingKey).toMatch(UUID_RE);
    expect(body).toMatchObject({ source: 'reserve-virtual', date: DAY, name: CUSTOMER.name, email: CUSTOMER.email });
    const arrival = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring', gclid: 'Test-Click_123', landing: '/appointment' };
    expect(body.attribution).toMatchObject({ first: arrival, last: arrival, path: [arrival] });
    // The click id travels inside the arrivals, not as a field of its own, and nobody is opted out here.
    expect(body).not.toHaveProperty('gclid');
    expect(body).not.toHaveProperty('optedOut');

    // The address of the confirmation page names the booking and nothing about the customer.
    const eid = `booking-${body.bookingKey}`;
    expect(eid).toMatch(BOOKING_EVENT_ID_RE);
    expect(Object.fromEntries(url.searchParams)).toEqual({ date: DAY, slot: String(body.timeSlot), mode: 'virtual', eid });
    expect(await keptHandoff(page)).toEqual({ eid, leadSent: false, mode: 'virtual', duplicate: false, at: expect.any(Number) });

    // Counted: one lead for Google, one Schedule for Meta under the booking's id.
    await expect.poll(() => counted(sent)).toEqual(['google:generate_lead', 'meta:Schedule']);
    expect(only(sent, 'generate_lead')[0].params).toEqual({ lead_source: 'booking', booking_type: 'virtual', transaction_id: eid });
    expect(only(sent, 'Schedule')[0].params).toEqual({ booking_type: 'virtual', eventID: eid });
    // The note is used up, and the browser remembers that it booked.
    expect(await page.evaluate(() => sessionStorage.getItem('bb_booked'))).toBeNull();
    expect(Number(await page.evaluate((k) => localStorage.getItem(k), BOOKED_AT_KEY))).toBeGreaterThan(Date.now() - 60_000);

    // A reload counts nothing more.
    await page.reload();
    await hydrated(page);
    await settle(page);
    expect(counted(sent)).toEqual(['google:generate_lead', 'meta:Schedule']);

    // Nor does going back to the form and forward again.
    await page.goBack();
    await page.goForward();
    await hydrated(page);
    await settle(page);
    expect(count(sent, 'generate_lead')).toBe(1);
    expect(count(sent, 'Schedule')).toBe(1);

    // The same link opened by somebody else (another device, a friend) counts nothing.
    const other = await browser.newContext({ timezoneId: 'America/Chicago' });
    const theirs = await other.newPage();
    const theirSent = await watch(theirs);
    await theirs.goto(LOCAL + url.pathname + url.search);
    await hydrated(theirs);
    await expect(theirs.getByRole('heading', { name: 'You’re booked.' })).toBeVisible();
    await settle(theirs);
    expect(theirSent).toEqual([]);
    expect(await theirs.evaluate((k) => localStorage.getItem(k), BOOKED_AT_KEY)).toBeNull();
    await other.close();

    // No Google Ads conversion unless one is set up (it is not, in this build).
    expect(names(sent)).not.toContain('google:conversion');
    // Nothing the customer typed is in any event.
    expect(lines.length).toBeGreaterThan(6);
    for (const line of lines) expect(withoutIds(line)).not.toMatch(TYPED);
  });

  test('an ad landing page: its own name on every step and its own events for the booking', async ({ page }) => {
    const sent = await watch(page);
    await stubAvailability(page);
    await keepHandoff(page);
    const match = bookingMatch(CUSTOMER);
    const bodies = await stubReserve(page, saved({ match }));

    await page.goto('/sale-booking');
    await hydrated(page);
    // The page's own view event stays; Meta no longer gets a product view for it.
    await expect.poll(() => names(sent).sort()).toEqual(['google:booking_view', 'google:sale_booking_view']);
    expect(only(sent, 'booking_view')[0].params).toEqual({ booking_page: 'offer:sale', offer: 'sale' });

    const form = page.locator('#book form');
    await form.locator('input[name="name"]').focus();
    // Meta hears that a form on an ad page was started, under the page's name as before.
    await expect.poll(() => names(sent).slice(2)).toEqual(['google:booking_form_start', 'meta:BookingFormStart']);
    expect(only(sent, 'BookingFormStart')[0].params).toEqual({ booking_page: 'sale' });

    await fill(form);
    await submit(form);
    const url = await onConfirmedPage(page);

    expect(steps(sent)).toEqual(['booking_view', 'booking_form_start', 'booking_date_pick', 'booking_slot_pick', 'booking_submit']);
    for (const e of sent.filter((s) => s.name.startsWith('booking_'))) {
      expect(e.params).toMatchObject({ booking_page: 'offer:sale', offer: 'sale' });
    }
    expect(names(sent)).not.toContain('meta:ViewContent');
    // The old per-form "submit" events are gone: `booking_submit` replaced them.
    expect(names(sent).filter((n) => /(_booking|reserve|consult|request)_submit$/.test(n))).toEqual([]);

    const eid = `booking-${bodies[0].bookingKey}`;
    expect(bodies[0]).toMatchObject({ source: 'sale-booking' });
    expect(Object.fromEntries(url.searchParams)).toEqual({ date: DAY, slot: String(bodies[0].timeSlot), mode: 'in-person', offer: 'sale', eid });
    // The hashed contact details ride in the note for the tags on the next page, never in the address.
    expect(await keptHandoff(page)).toEqual({ eid, leadSent: false, mode: 'in-person', offer: 'sale', duplicate: false, match, at: expect.any(Number) });
    expect(page.url()).not.toContain(match.em);

    await expect.poll(() => counted(sent)).toEqual(['google:generate_lead', 'google:sale_booking', 'meta:Schedule', 'meta:SaleBooking']);
    expect(only(sent, 'generate_lead')[0].params).toEqual({ lead_source: 'sale-booking', booking_type: 'in-person', transaction_id: eid });
    expect(only(sent, 'sale_booking')[0].params).toEqual({ booking_type: 'in-person' });
    expect(only(sent, 'Schedule')[0].params).toEqual({ booking_type: 'in-person', content_category: 'sale-booking', eventID: eid });
    expect(only(sent, 'SaleBooking')[0].params).toEqual({ booking_type: 'in-person' });

    await page.reload();
    await hydrated(page);
    await settle(page);
    expect(counted(sent)).toHaveLength(4);
  });

  test('an ad landing page names its "Pick my time" button and the part of the page a click came from', async ({ page }) => {
    // Let the site see each click, then stop the browser from dialling or jumping down the page.
    await page.addInitScript(() => window.addEventListener('click', (e) => e.preventDefault(), true));
    const sent = await watch(page);
    await stubAvailability(page);
    await page.goto('/sale-booking');
    await hydrated(page);
    await page.getByRole('link', { name: /Rather call/ }).click();
    await page.getByRole('link', { name: 'Pick my time' }).click();
    await expect.poll(() => names(only(sent, 'contact_click', 'cta_click'))).toEqual(['google:contact_click', 'google:cta_click']);
    expect(only(sent, 'contact_click')[0].params).toEqual({ method: 'phone', target: 'showroom', placement: 'offer_top' });
    expect(only(sent, 'cta_click')[0].params).toEqual({ cta: 'pick_my_time', placement: 'offer_where' });
  });

  test('the senior page is named to Google and not to Meta, and its note keeps no Meta hashes', async ({ page }) => {
    const sent = await watch(page);
    await stubAvailability(page);
    await keepHandoff(page);
    const match = bookingMatch(CUSTOMER);
    // Even if the server handed over all six hashes, as it does for every other page.
    const bodies = await stubReserve(page, saved({ match }));
    await page.goto('/senior-booking');
    await hydrated(page);
    const form = page.locator('form[action="/api/reserve"]');
    await fill(form);
    await submit(form);
    await onConfirmedPage(page);

    const eid = `booking-${bodies[0].bookingKey}`;
    await expect.poll(() => counted(sent)).toEqual(['google:generate_lead', 'google:senior_booking', 'meta:Schedule', 'meta:SeniorBooking']);
    expect(only(sent, 'generate_lead')[0].params).toMatchObject({ lead_source: 'senior-booking' });
    // Meta's Schedule does not say "senior".
    expect(only(sent, 'Schedule')[0].params).toEqual({ booking_type: 'in-person', content_category: 'offer-booking', eventID: eid });
    // The confirmation page's address and the SeniorBooking event do name the offer, so the note
    // for that page holds Google's two hashes only: the pixel there is given none.
    expect(await keptHandoff(page)).toEqual({
      eid,
      leadSent: false,
      mode: 'in-person',
      offer: 'senior',
      duplicate: false,
      match: { gem: match.gem, gph: match.gph },
      at: expect.any(Number),
    });
  });

  test('/book-a-fitting and /virtual-consultation report under their own names', async ({ page }) => {
    const sent = await watch(page);
    const lines = rawLines(page);
    await stubAvailability(page);
    const bodies = await stubReserve(page, saved());

    await page.goto('/book-a-fitting');
    await hydrated(page);
    let form = page.locator('form').filter({ has: page.locator('#fit-name') });
    await form.locator('#fit-notes').fill(NOTES);
    await fill(form);
    await submit(form);
    let url = await onConfirmedPage(page);
    expect(steps(sent)).toEqual(['booking_view', 'booking_form_start', 'booking_date_pick', 'booking_slot_pick', 'booking_submit']);
    for (const e of sent.filter((s) => s.name.startsWith('booking_'))) expect(e.params.booking_page).toBe('book_a_fitting');
    expect(bodies[0]).toMatchObject({ source: 'book-a-fitting' });
    expect(url.searchParams.get('mode')).toBe('in-person');
    await expect.poll(() => counted(sent)).toEqual(['google:generate_lead', 'meta:Schedule']);
    expect(only(sent, 'generate_lead')[0].params).toMatchObject({ lead_source: 'booking', booking_type: 'in-person' });

    sent.length = 0;
    await page.goto('/virtual-consultation');
    await hydrated(page);
    form = page.locator('form').filter({ has: page.locator('#vc-name') });
    await form.locator('#vc-notes').fill(NOTES);
    await fill(form);
    await submit(form);
    url = await onConfirmedPage(page);
    expect(steps(sent)).toEqual(['booking_view', 'booking_form_start', 'booking_date_pick', 'booking_slot_pick', 'booking_submit']);
    for (const e of sent.filter((s) => s.name.startsWith('booking_'))) expect(e.params.booking_page).toBe('virtual_consultation');
    expect(only(sent, 'booking_submit')[0].params).toEqual({ booking_page: 'virtual_consultation', booking_type: 'virtual' });
    expect(bodies[1]).toMatchObject({ source: 'virtual-national' });
    // A second form is a second booking: its key is its own.
    expect(bodies[1].bookingKey).toMatch(UUID_RE);
    expect(bodies[1].bookingKey).not.toBe(bodies[0].bookingKey);
    expect(url.searchParams.get('mode')).toBe('virtual');
    await expect.poll(() => counted(sent)).toEqual(['google:generate_lead', 'meta:Schedule']);
    expect(only(sent, 'Schedule')[0].params).toEqual({ booking_type: 'virtual', eventID: `booking-${bodies[1].bookingKey}` });

    for (const line of lines) expect(withoutIds(line)).not.toMatch(TYPED);
  });

  test('the quick picker on the home page', async ({ page }) => {
    // The home pop-up would open on top of the picker in a slow run. It was dismissed a moment ago.
    await page.addInitScript(() => localStorage.setItem('busby_appt_modal_dismissed', String(Date.now())));
    const sent = await watch(page);
    // The second day the showroom is open has no time left. Every other open day is wide open.
    // Days it is closed (WEEK_OVERRIDE) are on the strip too, so they are passed over here.
    const strip = [1, 2, 3, 4, 5, 6, 7].map((n) => addDays(showroomToday(), n));
    const [, fullDay, openDay] = strip.filter((d) => scheduledSlotsForDate(d).length > 0);
    await page.route('**/api/availability*', (route) => {
      const asked = new URL(route.request().url()).searchParams.get('date');
      return route.fulfill({ json: { ok: true, booked: asked === fullDay ? [...ALL_SLOTS] : [] } });
    });
    const bodies = await stubReserve(page, saved());

    await page.goto('/');
    await hydrated(page);
    // Nothing is reported until the picker is on screen.
    await settle(page);
    expect(steps(sent)).toEqual([]);
    const section = page.locator('#quick-book');
    await section.scrollIntoViewIfNeeded();
    const days = section.getByRole('group', { name: 'Day' }).getByRole('button');
    const full = days.filter({ hasText: 'Full' });
    await expect(full).toHaveCount(1);
    await expect.poll(() => steps(sent)).toEqual(['booking_view']);

    // A day is already chosen for the visitor. Pressing it starts the form, but it is not a pick of theirs.
    const chosen = section.getByRole('group', { name: 'Day' }).locator('button[aria-pressed="true"]');
    await expect(chosen).toHaveCount(1);
    await expect(chosen).not.toContainText('Full');
    await chosen.click();
    await expect.poll(() => steps(sent)).toEqual(['booking_view', 'booking_form_start']);
    // Nor is a day with no time left: it shows, and there is nothing to pick on it.
    await full.click();
    await expect(full).toHaveAttribute('aria-pressed', 'true');
    await expect(section.getByRole('group').nth(1).locator('button:not([disabled])')).toHaveCount(0);
    await settle(page);
    expect(steps(sent)).toEqual(['booking_view', 'booking_form_start']);

    // A day with a time open, other than the one showing, is.
    const open = days.nth(strip.indexOf(openDay));
    await expect(open).toContainText('open');
    await open.click();
    await section.getByRole('group').nth(1).locator('button:not([disabled])').first().click();
    const form = section.locator('form');
    await form.locator('input[name="name"]').fill(CUSTOMER.name);
    await form.locator('input[name="email"]').fill(CUSTOMER.email);
    await form.locator('input[name="phone"]').fill(CUSTOMER.phone);
    await submit(form);
    const url = await onConfirmedPage(page);

    expect(steps(sent)).toEqual(['booking_view', 'booking_form_start', 'booking_date_pick', 'booking_slot_pick', 'booking_submit']);
    for (const e of sent.filter((s) => s.name.startsWith('booking_'))) expect(e.params.booking_page).toBe('home_quick_book');
    expect(bodies[0]).toMatchObject({ source: 'reserve-elmhurst', date: openDay });
    expect(bodies[0].bookingKey).toMatch(UUID_RE);
    expect(url.searchParams.get('eid')).toBe(`booking-${bodies[0].bookingKey}`);
    await expect.poll(() => counted(sent)).toEqual(['google:generate_lead', 'meta:Schedule']);
  });

  test('the home pop-up reports being shown and being closed, and its form reports as the pop-up', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.install();
    const sent = await watch(page);
    await stubAvailability(page);
    await page.goto('/');
    const dialog = page.getByRole('dialog', { name: /book a sleep guide/i });
    // Retried because the delay only starts counting once the page has hydrated.
    await expect(async () => {
      await page.clock.fastForward(60_000);
      await expect(dialog).toBeVisible({ timeout: 1_000 });
    }).toPass();
    expect(steps(sent)).toEqual(['booking_popup_shown']);
    expect(only(sent, 'booking_popup_shown')).toEqual([
      { to: 'google', name: 'booking_popup_shown', params: { booking_page: 'home_popup' } },
    ]);

    await dialog.locator('input[name="name"]').fill('A');
    await expect.poll(() => steps(sent)).toEqual(['booking_popup_shown', 'booking_form_start']);
    expect(only(sent, 'booking_form_start')[0].params).toEqual({ booking_page: 'home_popup' });

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(steps(sent)).toEqual(['booking_popup_shown', 'booking_form_start', 'booking_popup_dismissed']);
    expect(only(sent, 'booking_popup_dismissed')[0].params).toEqual({ booking_page: 'home_popup' });
    // The pop-up never reports a plain "view": being shown is its own step.
    expect(steps(sent)).not.toContain('booking_view');
  });

  test('the home pop-up leaves alone someone who booked in the last 30 days', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.install();
    const sent = await watch(page);
    const dialog = page.getByRole('dialog', { name: /book a sleep guide/i });
    const DAY_MS = 24 * 60 * 60 * 1000;

    // Booked 29 days ago: it stays shut however long the page is open.
    await page.addInitScript(([key, ago]) => localStorage.setItem(key as string, String(Date.now() - (ago as number))), [BOOKED_AT_KEY, 29 * DAY_MS]);
    await page.goto('/');
    await hydrated(page);
    for (let i = 0; i < 3; i++) {
      // Real time between the jumps, so the page has started its own clock before each one.
      await page.waitForTimeout(250);
      await page.clock.fastForward(60_000);
    }
    await expect(dialog).toBeHidden();
    expect(steps(sent)).toEqual([]);

    // Booked 31 days ago: it may ask again.
    await page.addInitScript(([key, ago]) => localStorage.setItem(key as string, String(Date.now() - (ago as number))), [BOOKED_AT_KEY, 31 * DAY_MS]);
    await page.goto('/');
    await expect(async () => {
      await page.clock.fastForward(60_000);
      await expect(dialog).toBeVisible({ timeout: 1_000 });
    }).toPass();
    expect(steps(sent)).toEqual(['booking_popup_shown']);
  });
});

// ── Beds compared before booking ────────────────────────────────────────────

// Every bed either page can show, by address and by each name it goes under.
const BED_WORDS = comparableProducts.flatMap((p) => [p.slug, p.name, p.name.replace(/^Busby /, '')]);
/** The bed words found in `text` as whole words, in any letter case. */
function bedWordsIn(text: string): string[] {
  return BED_WORDS.filter((word) => {
    const plain = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^A-Za-z0-9_])${plain}($|[^A-Za-z0-9_])`, 'i').test(text);
  });
}
/** An address as a person would read it: "%20" is a space again, and a "+" in the part after "?" too. */
const readable = (url: string) => decodeURIComponent(url.replace(/\+/g, ' '));

/** The beds ticked on a booking form, in the order the form lists them. */
const ticked = (form: Locator) =>
  form.locator('input[name="mattresses"]:checked').evaluateAll((boxes) => boxes.map((box) => (box as HTMLInputElement).value));
/** Press a bed's pill on the form, as a visitor does: on, or off again. The box itself is hidden inside it. */
const pressBed = (form: Locator, bed: string) => form.locator(`label:has(input[name="mattresses"][value="${bed}"])`).click();
/** Everything this browser keeps for the site: both storages and the cookies. */
const kept = (page: Page) =>
  page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));

test.describe('beds compared before booking', () => {
  // The list these four give on Shop by Feel comes up only when all four are picked.
  const FOUR_PICKS = ['Stomach Sleeper', 'Sharing the bed', 'My back bothers me', 'I wake up easily'];

  test('a comparison that began on Shop by Feel is ticked on the form, and is in no address, event or storage on the way', async ({ page }) => {
    const sent = await watch(page);
    const lines = rawLines(page);
    // Every page this tab shows, and every call it makes to the site's own routes.
    const shown: string[] = [];
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) shown.push(frame.url());
    });
    const calls: Array<{ url: string; body: string }> = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/')) calls.push({ url: request.url(), body: request.postData() ?? '' });
    });
    await stubAvailability(page);
    await keepHandoff(page);
    const bodies = await stubReserve(page, saved());

    await page.goto('/shop-by-feel');
    await hydrated(page);
    for (const card of FOUR_PICKS) await page.getByRole('button', { name: new RegExp(`^${card}`) }).click();
    await page.getByRole('button', { name: 'Compare your top 4' }).click();
    await page.waitForURL(`${LOCAL}/compare`);
    // The beds Compare shows, left to right, by the names the booking form lists them under.
    const columns = page.locator('thead [data-track="compare_product_name"]');
    await expect(columns).toHaveCount(4);
    const compared = (await columns.allTextContents()).map((name) => name.replace(/^Busby /, ''));

    await page.getByRole('link', { name: 'Try these in the showroom' }).click();
    await page.waitForURL(`${LOCAL}/appointment#book`);
    const form = page.locator('#book form');
    const listed = await form.locator('input[name="mattresses"]').evaluateAll((boxes) => boxes.map((box) => (box as HTMLInputElement).value));
    const expected = listed.filter((bed) => compared.includes(bed));
    // The form lists most beds, so most of the four can be ticked.
    expect(expected.length).toBeGreaterThanOrEqual(2);
    await expect.poll(() => ticked(form)).toEqual(expected);
    // Shown as ticked to someone who cannot see the colour, too.
    await expect(form.getByRole('checkbox', { name: expected[0], exact: true })).toBeChecked();

    // Nothing of it was written down on the way here.
    expect(bedWordsIn(await kept(page))).toEqual([]);

    // They are the visitor's ticks from here on: one comes off, another goes on.
    const added = listed.find((bed) => !expected.includes(bed) && bed !== 'Not sure yet')!;
    await pressBed(form, expected[0]);
    await pressBed(form, added);
    const mine = listed.filter((bed) => bed === added || expected.slice(1).includes(bed));
    await expect.poll(() => ticked(form)).toEqual(mine);

    await fill(form);
    await submit(form);
    const url = await onConfirmedPage(page);
    await expect.poll(() => counted(sent)).toEqual(['google:generate_lead', 'meta:Schedule']);

    // The booking carries what was ticked when it was sent, as it always has. Nowhere else in it is a bed named.
    expect(bodies).toHaveLength(1);
    expect([...(bodies[0].mattresses as string[])].sort()).toEqual([...mine].sort());
    expect(bedWordsIn(JSON.stringify({ ...bodies[0], mattresses: [] }))).toEqual([]);

    // No page on the way had a bed in its address, and only the last one has anything after a "?".
    expect(shown.map((address) => new URL(address).pathname)).toEqual(
      expect.arrayContaining(['/shop-by-feel', '/compare', '/appointment', '/appointment/confirmed'])
    );
    for (const address of shown) expect(bedWordsIn(readable(address)), address).toEqual([]);
    expect([...new Set(shown.filter((address) => new URL(address).search !== ''))]).toEqual([url.href]);
    expect([...url.searchParams.keys()].sort()).toEqual(['date', 'eid', 'mode', 'slot']);
    // Nor did any call to the site's own routes, apart from the booking itself.
    expect(calls.some((call) => new URL(call.url).pathname === '/api/reserve')).toBe(true);
    for (const call of calls) {
      expect(bedWordsIn(readable(call.url)), call.url).toEqual([]);
      if (new URL(call.url).pathname !== '/api/reserve') expect(bedWordsIn(call.body), call.url).toEqual([]);
    }
    // No event named a bed, from the first press on Shop by Feel to the counted booking.
    expect(lines.length).toBeGreaterThan(6);
    for (const line of lines) expect(bedWordsIn(line), line).toEqual([]);
    // And the browser still keeps nothing of it, nor does the note left for this page.
    expect(bedWordsIn(await kept(page))).toEqual([]);
    expect(bedWordsIn(JSON.stringify(await keptHandoff(page)))).toEqual([]);
  });

  test('a comparison built on Compare itself still ticks its beds from the address', async ({ page }) => {
    await stubAvailability(page);
    await page.goto('/compare?m=dream,studio-hybrid');
    await hydrated(page);
    // Moved to by the site's own link, without a full page load.
    await page.getByRole('link', { name: 'Try these in the showroom' }).click();
    await page.waitForURL(/\/appointment\?try=/);
    const form = page.locator('#book form');
    await expect.poll(() => ticked(form)).toEqual(['Dream', 'Studio Hybrid']);

    // Opened from that address afresh, as from a bookmark: the same ticks. A name the form does not list is passed over.
    await page.goto('/appointment?try=Studio%2012,Nod,Waterbed#book');
    await hydrated(page);
    await expect.poll(() => ticked(form)).toEqual(['Nod', 'Studio 12']);
    await pressBed(form, 'Nod');
    await expect.poll(() => ticked(form)).toEqual(['Studio 12']);
  });

  test('only the form on /appointment takes its ticks from a Shop by Feel comparison: a landing page and the home pop-up do not', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.install();
    await stubAvailability(page);
    await page.goto('/shop-by-feel');
    await hydrated(page);
    for (const card of FOUR_PICKS) await page.getByRole('button', { name: new RegExp(`^${card}`) }).click();
    await page.getByRole('button', { name: 'Compare your top 4' }).click();
    await page.waitForURL(`${LOCAL}/compare`);
    const columns = page.locator('thead [data-track="compare_product_name"]');
    await expect(columns).toHaveCount(4);
    const compared = (await columns.allTextContents()).map((name) => name.replace(/^Busby /, ''));

    // Every move from here is the site's own, with no full page load, so the
    // list stays in the page's memory the whole way.
    // A landing page first. Nothing on the site links to one, so the site's own router is asked to go there.
    await page.evaluate(() => (window as unknown as { next: { router: { push(to: string): void } } }).next.router.push('/senior-booking'));
    await page.waitForURL(`${LOCAL}/senior-booking`);
    const offerForm = page.locator('#book form');
    await expect(offerForm.locator('input[name="mattresses"]')).toHaveCount(9);
    await settle(page);
    expect(await ticked(offerForm)).toEqual([]);

    // Then the home page, by the logo, and its pop-up when it opens.
    await page.locator('header a[href="/"]').first().click();
    await page.waitForURL(`${LOCAL}/`);
    const dialog = page.getByRole('dialog', { name: /book a sleep guide/i });
    await expect(async () => {
      await page.clock.fastForward(60_000);
      await expect(dialog).toBeVisible({ timeout: 1_000 });
    }).toPass();
    await expect(dialog.locator('input[name="mattresses"]')).toHaveCount(9);
    await settle(page);
    expect(await ticked(dialog)).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // The list was held all that time. The page Compare would have sent them
    // to still shows it, reached here by the header's link.
    await page.locator('header a[href="/appointment"]').first().click();
    await page.waitForURL(`${LOCAL}/appointment`);
    const form = page.locator('#book form');
    const listed = await form.locator('input[name="mattresses"]').evaluateAll((boxes) => boxes.map((box) => (box as HTMLInputElement).value));
    const expected = listed.filter((bed) => compared.includes(bed));
    expect(expected.length).toBeGreaterThanOrEqual(2);
    await expect.poll(() => ticked(form)).toEqual(expected);
    // Still in no address on the way.
    expect(bedWordsIn(readable(page.url()))).toEqual([]);
  });

  test('with no comparison behind it, the form starts with nothing ticked', async ({ page }) => {
    await stubAvailability(page);
    await page.goto('/appointment');
    await hydrated(page);
    const form = page.locator('#book form');
    await expect(form.locator('input[name="mattresses"]')).toHaveCount(9);
    // Given a moment, in case ticks arrive late.
    await settle(page);
    expect(await ticked(form)).toEqual([]);

    // A comparison that began on Shop by Feel is gone with a full page load: it was only ever in memory.
    await page.goto('/shop-by-feel');
    await hydrated(page);
    for (const card of FOUR_PICKS) await page.getByRole('button', { name: new RegExp(`^${card}`) }).click();
    await page.getByRole('button', { name: 'Compare your top 4' }).click();
    await page.waitForURL(`${LOCAL}/compare`);
    await page.goto('/appointment');
    await hydrated(page);
    await settle(page);
    expect(await ticked(form)).toEqual([]);
  });
});

test.describe('when a booking does not go through', () => {
  test('a time that was just taken is reported as slot_taken', async ({ page }) => {
    const sent = await watch(page);
    await stubAvailability(page);
    const bodies = await stubReserve(page, (body, nth) =>
      nth === 1
        ? { status: 409, json: { ok: false, error: 'That time was just booked. Please pick another.', code: 'slot_taken' } }
        : saved()(body)
    );
    await page.goto('/appointment');
    await hydrated(page);
    const form = page.locator('#book form');
    await fill(form);
    await submit(form);

    await expect(form.getByRole('alert')).toContainText('That time was just taken');
    expect(only(sent, 'booking_error')).toEqual([
      { to: 'google', name: 'booking_error', params: { booking_page: 'appointment', booking_type: 'in-person', error_code: 'slot_taken' } },
    ]);
    // Still on the form, and nothing was counted.
    expect(page.url()).toContain('/appointment');
    expect(counted(sent)).toEqual([]);

    // Picking another time and sending again is the same form: the same key, so the same booking.
    await form.getByRole('group', { name: /Pick a time/ }).locator('button:not([disabled])').nth(1).click();
    await submit(form);
    await onConfirmedPage(page);
    expect(bodies).toHaveLength(2);
    expect(bodies[1].bookingKey).toBe(bodies[0].bookingKey);
    expect(bodies[1].timeSlot).not.toBe(bodies[0].timeSlot);
    expect(steps(sent)).toEqual([
      'booking_view',
      'booking_form_start',
      'booking_date_pick',
      'booking_slot_pick',
      'booking_submit',
      'booking_error',
      'booking_slot_pick',
      'booking_submit',
    ]);
    await expect.poll(() => counted(sent)).toEqual(['google:generate_lead', 'meta:Schedule']);
  });

  test('an answer lost on the way: the same form sent again is the same booking, and it is counted once', async ({ page }) => {
    const sent = await watch(page);
    await stubAvailability(page);
    // The first answer never arrives. The server did save that booking, and knows the form
    // by its key, so the second press gets the answer the first one earned
    // (lib/booking-report.ts `whoHoldsSlotWith`, tested in tests/tracking-booking-sql.spec.ts).
    const bodies = await stubReserve(page, (body, nth) => (nth === 1 ? { abort: true } : saved()(body)));
    await page.goto('/sale-booking');
    await hydrated(page);
    const form = page.locator('#book form');
    await fill(form);
    await submit(form);
    await expect(form.getByRole('alert')).toContainText('We couldn’t reach the server');
    expect(counted(sent)).toEqual([]);

    await submit(form);
    await onConfirmedPage(page);
    // What makes it the same booking to the server: the same key, day and time.
    expect(bodies).toHaveLength(2);
    expect(bodies[1].bookingKey).toBe(bodies[0].bookingKey);
    expect([bodies[1].date, bodies[1].timeSlot]).toEqual([bodies[0].date, bodies[0].timeSlot]);
    expect(steps(sent)).toEqual([
      'booking_view',
      'booking_form_start',
      'booking_date_pick',
      'booking_slot_pick',
      'booking_submit',
      'booking_error',
      'booking_submit',
    ]);
    expect(only(sent, 'booking_error')[0].params.error_code).toBe('network');

    // Counted, once: nothing the browser alone reports is lost with the first answer.
    await expect.poll(() => counted(sent)).toEqual(['google:generate_lead', 'google:sale_booking', 'meta:Schedule', 'meta:SaleBooking']);
    await page.reload();
    await hydrated(page);
    await settle(page);
    expect(counted(sent)).toHaveLength(4);
  });

  test('every other refusal has its own fixed word, and the message shown is never sent', async ({ page }) => {
    const sent = await watch(page);
    const lines = rawLines(page);
    await stubAvailability(page);
    const refusals: Answer[] = [
      { status: 400, json: { ok: false, error: 'Please enter a valid 10-digit US phone number.' } },
      { status: 429, json: { ok: false, error: 'Too many requests. Please wait a moment and try again.' } },
      { status: 500, json: { ok: false, error: 'Something on our end. Try again in a moment.' } },
      // An error page from in front of the site: an answer, but not one of ours.
      { status: 502, json: undefined },
      // No answer at all.
      { abort: true },
    ];
    const bodies = await stubReserve(page, (_, nth) => refusals[nth - 1]);
    await page.goto('/book-a-fitting');
    await hydrated(page);
    const form = page.locator('form').filter({ has: page.locator('#fit-name') });

    // The form's own check comes first: nothing is sent to the server at all.
    await fill(form, { skipName: true });
    await submit(form);
    await expect(form.locator('#fit-name-error')).toBeVisible();
    expect(bodies).toHaveLength(0);
    expect(only(sent, 'booking_error').map((e) => e.params.error_code)).toEqual(['validation']);
    expect(steps(sent)).not.toContain('booking_submit');

    await form.locator('input[name="name"]').fill(CUSTOMER.name);
    const shown = [
      'Please enter a valid 10-digit US phone number.',
      'Too many requests. Please wait a moment and try again.',
      'Something on our end. Try again in a moment.',
      'We couldn’t reach the server.',
      'We couldn’t reach the server.',
    ];
    for (let i = 0; i < refusals.length; i++) {
      await submit(form);
      await expect.poll(() => count(sent, 'booking_error')).toBe(i + 2);
      await expect(form.getByRole('alert')).toContainText(shown[i]);
    }
    expect(only(sent, 'booking_error').map((e) => e.params.error_code)).toEqual([
      'validation',
      'validation',
      'rate_limited',
      'server',
      'server',
      'network',
    ]);
    for (const e of only(sent, 'booking_error')) {
      expect(Object.keys(e.params).sort()).toEqual(['booking_page', 'booking_type', 'error_code']);
    }
    expect(count(sent, 'booking_submit')).toBe(5);
    // Five tries of one form: one key.
    expect(new Set(bodies.map((b) => b.bookingKey)).size).toBe(1);
    expect(counted(sent)).toEqual([]);
    for (const line of lines) expect(line).not.toMatch(/Please|Too many|Something|reach|phone number/i);
  });
});

test.describe('what the confirmation page will not count', () => {
  test('an "ok" without a booking id (the server took the sender for a robot)', async ({ page }) => {
    const sent = await watch(page);
    await stubAvailability(page);
    await keepHandoff(page);
    // No answer of our own: every test browser gets the plain `{ ok: true }` (tests/helpers.ts).
    await page.goto('/appointment');
    await hydrated(page);
    const form = page.locator('#book form');
    await fill(form);
    await submit(form);
    const url = await onConfirmedPage(page);
    // The same page as any booking, so a robot learns nothing from it.
    await expect(page.getByRole('heading', { name: 'You’re booked.' })).toBeVisible();
    expect(Object.fromEntries(url.searchParams)).toEqual({ date: DAY, slot: expect.any(String), mode: 'in-person' });
    await settle(page);
    expect(counted(sent)).toEqual([]);
    expect(await keptHandoff(page)).toBeNull();
    expect(await page.evaluate((k) => localStorage.getItem(k), BOOKED_AT_KEY)).toBeNull();
  });

  test('an id that is not shaped like ours is not used', async ({ page }) => {
    const sent = await watch(page);
    await stubAvailability(page);
    await keepHandoff(page);
    await stubReserve(page, () => ({ json: { ok: true, leadSent: false, eventId: 'booking-42' } }));
    await page.goto('/appointment');
    await hydrated(page);
    const form = page.locator('#book form');
    await fill(form);
    await submit(form);
    const url = await onConfirmedPage(page);
    expect(url.searchParams.has('eid')).toBe(false);
    await settle(page);
    expect(counted(sent)).toEqual([]);
    expect(await keptHandoff(page)).toBeNull();
  });

  test('the lead, when the server says it reports that itself; Meta still gets its copy', async ({ page }) => {
    const sent = await watch(page);
    await stubAvailability(page);
    const bodies = await stubReserve(page, saved({ leadSent: true }));
    await page.goto('/sale-booking');
    await hydrated(page);
    const form = page.locator('#book form');
    await fill(form);
    await submit(form);
    const url = await onConfirmedPage(page);
    // The flag rides in the note, not in the address.
    expect(url.search).not.toContain('lead');
    await expect.poll(() => counted(sent)).toEqual(['google:sale_booking', 'meta:Schedule', 'meta:SaleBooking']);
    expect(only(sent, 'Schedule')[0].params.eventID).toBe(`booking-${bodies[0].bookingKey}`);
    await settle(page);
    expect(count(sent, 'generate_lead')).toBe(0);
  });

  test('a booking the server says was counted before (the visitor\'s own, made from another form)', async ({ page }) => {
    const sent = await watch(page);
    await stubAvailability(page);
    await keepHandoff(page);
    await stubReserve(page, saved({ duplicate: true }));
    await page.goto('/sale-booking');
    await hydrated(page);
    const form = page.locator('#book form');
    await fill(form);
    await submit(form);
    await onConfirmedPage(page);
    await expect(page.getByRole('heading', { name: 'You’re booked.' })).toBeVisible();
    await settle(page);
    expect(counted(sent)).toEqual([]);
    expect(await keptHandoff(page)).toMatchObject({ duplicate: true });
    // They do have a visit coming, so the home page stops asking.
    expect(await page.evaluate((k) => localStorage.getItem(k), BOOKED_AT_KEY)).not.toBeNull();
  });

  test('a note for another booking, an old note, or a booking this browser already counted', async ({ page }) => {
    const sent = await watch(page);
    const A = 'booking-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const B = 'booking-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const note = (eid: string, ageMs = 0) => ({ eid, leadSent: false, mode: 'in-person', duplicate: false, at: Date.now() - ageMs });
    const leave = (n: unknown) => page.evaluate((v) => sessionStorage.setItem('bb_booked', JSON.stringify(v)), n);
    const open = async (eid: string) => {
      await page.goto(`/appointment/confirmed?date=${DAY}&slot=10:00&mode=in-person&eid=${eid}`);
      await hydrated(page);
      await settle(page);
    };
    await page.goto('/terms');

    // A note for booking A does not count booking B, and is left for A's own page.
    await leave(note(A));
    await open(B);
    expect(counted(sent)).toEqual([]);
    expect(await page.evaluate(() => sessionStorage.getItem('bb_booked'))).not.toBeNull();

    // A note older than 30 minutes counts nothing.
    await leave(note(B, 31 * 60 * 1000));
    await open(B);
    expect(counted(sent)).toEqual([]);

    // A fresh note for the same booking counts it, once.
    await leave(note(A));
    await open(A);
    expect(counted(sent)).toEqual(['google:generate_lead', 'meta:Schedule']);

    // The same booking again, even with a new note: this browser has counted it.
    await leave(note(A));
    await open(A);
    expect(counted(sent)).toEqual(['google:generate_lead', 'meta:Schedule']);

    // An address with no id, or a made-up one, never reads the note at all.
    await leave(note(A));
    await page.goto(`/appointment/confirmed?date=${DAY}&slot=10:00&eid=booking-7`);
    await hydrated(page);
    await settle(page);
    expect(counted(sent)).toEqual(['google:generate_lead', 'meta:Schedule']);
    expect(await page.evaluate(() => sessionStorage.getItem('bb_booked'))).not.toBeNull();
  });
});

test.describe('a visitor who is not tracked', () => {
  test('with Global Privacy Control every step is held back, the server is told, and no hashes are kept', async ({ page, context }) => {
    await withGpc(context);
    const sent = await watch(page);
    await stubAvailability(page);
    await keepHandoff(page);
    // Even if the server handed hashes over, this browser must not keep them.
    const bodies = await stubReserve(page, saved({ match: bookingMatch(CUSTOMER) }));

    await page.goto('/sale-booking?utm_source=google&utm_medium=cpc&gclid=Test-Click_123');
    await hydrated(page);
    const form = page.locator('#book form');
    await fill(form);
    await submit(form);
    await onConfirmedPage(page);

    const eid = `booking-${bodies[0].bookingKey}`;
    await expect.poll(() => count(sent, 'SaleBooking')).toBe(1);
    // Everything the page would have sent is there, and all of it marked as not sent.
    for (const e of sent) expect(e.to).toBe('skipped');
    expect(names(sent).slice(0, 2).sort()).toEqual(['skipped:booking_view', 'skipped:sale_booking_view']);
    expect(names(sent).slice(2)).toEqual([
      'skipped:booking_form_start',
      'skipped:BookingFormStart',
      'skipped:booking_date_pick',
      'skipped:booking_slot_pick',
      'skipped:booking_submit',
      'skipped:generate_lead',
      'skipped:sale_booking',
      'skipped:Schedule',
      'skipped:SaleBooking',
    ]);
    // The form tells the server, which then reports nothing either.
    expect(bodies[0].optedOut).toBe(true);
    // No click id was kept for an opted-out visitor, so none is sent with the booking.
    expect(JSON.stringify(bodies[0].attribution)).not.toContain('Test-Click_123');
    expect(bodies[0].attribution).toMatchObject({ last: { utm_source: 'google', utm_medium: 'cpc' } });
    // The note for the confirmation page carries no hashes.
    expect(await keptHandoff(page)).toEqual({ eid, leadSent: false, mode: 'in-person', offer: 'sale', duplicate: false, at: expect.any(Number) });
  });
});

test('a visitor on a European clock is opted out for the server too, on the form\'s word', async ({ browser }) => {
  // The page places a visitor in Europe by the device's clock and loads no tag
  // for them. The server cannot see a clock: from an American connection this
  // request looks like anyone's. So every booking form says it in what it sends
  // (lib/privacy.ts `optOutNote`), and /api/reserve then reports nothing either.
  const context = await browser.newContext({ timezoneId: 'Europe/Berlin' });
  try {
    const page = await context.newPage();
    const sent = await watch(page);
    await stubAvailability(page);
    const bodies = await stubReserve(page, saved());

    // Three of the booking forms, each on its own page.
    const forms: Array<[address: string, form: (page: Page) => Locator]> = [
      ['/appointment', (page) => page.locator('#book form')],
      ['/book-a-fitting', (page) => page.locator('form').filter({ has: page.locator('#fit-name') })],
      ['/virtual-consultation', (page) => page.locator('form').filter({ has: page.locator('#vc-name') })],
    ];
    for (const [address, formOn] of forms) {
      await page.goto(address);
      await hydrated(page);
      // Opted out by the clock alone: this browser sends no Global Privacy Control.
      expect(await page.evaluate(() => (window as unknown as { __bb: object }).__bb), address).toMatchObject({
        gpc: false,
        consentRegion: true,
        optedOut: true,
        tags: false,
      });
      await fill(formOn(page));
      await submit(formOn(page));
      await onConfirmedPage(page);
    }

    // Nor does it carry the site's own opt-out cookie. So nothing in the
    // requests themselves shows the opt-out...
    expect((await context.cookies()).map((cookie) => cookie.name)).not.toContain('bb_optout');
    // ...and each form adds its word, as a plain yes.
    expect(bodies.map((body) => body.optedOut)).toEqual(forms.map(() => true));
    // And in the browser nothing was sent to anyone.
    await expect.poll(() => count(sent, 'generate_lead')).toBe(forms.length);
    expect(names(sent).filter((n) => !n.startsWith('skipped:'))).toEqual([]);
  } finally {
    await context.close();
  }
});

/** What was queued for Google, as plain lists. The entries themselves are `arguments` objects. */
const googleQueue = (page: Page) =>
  page.evaluate(() =>
    (window.dataLayer ?? []).map((entry) => Array.from(entry as ArrayLike<unknown>, (v) => (v instanceof Date ? 'a date' : v)))
  );
/** What was queued for the Meta pixel. */
const metaQueue = (page: Page) =>
  page.evaluate(() => {
    const fbq = (window as unknown as { fbq?: { queue: ArrayLike<unknown>[] } }).fbq;
    return fbq ? Array.from(fbq.queue, (entry) => Array.from(entry)) : undefined;
  });

test.describe('on the live site', () => {
  test('the pixel starts with the booking\'s hashed details, and each event reaches its tag once', async ({ page }) => {
    // The live site is this same local server under its real name. Nothing leaves the machine (tests/helpers.ts).
    const sent = await watch(page);
    await stubAvailability(page);
    const match = bookingMatch(CUSTOMER);
    const bodies = await stubReserve(page, saved({ match }));

    await page.goto(LIVE + '/sale-booking');
    await hydrated(page);
    expect(await page.evaluate(() => window.__bb)).toMatchObject({ live: true, tags: true });
    const form = page.locator('#book form');
    await fill(form);
    await submit(form);
    const url = await onConfirmedPage(page);
    const eid = `booking-${bodies[0].bookingKey}`;
    expect(url.hostname).toBe('www.mybusby.com');

    // Meta: started with the customer's hashes (Meta's four, not Google's two), then the booking under its id.
    await expect.poll(async () => (await metaQueue(page))?.length).toBe(5);
    expect(await metaQueue(page)).toEqual([
      ['set', 'autoConfig', false, META_PIXEL_ID],
      ['init', META_PIXEL_ID, { em: match.em, ph: match.ph, fn: match.fn, ln: match.ln }],
      ['track', 'PageView'],
      ['track', 'Schedule', { booking_type: 'in-person', content_category: 'sale-booking' }, { eventID: eid }],
      ['trackCustom', 'SaleBooking', { booking_type: 'in-person' }],
    ]);

    // Google: the lead and the page's own event. No hashed details and no Ads
    // conversion, because no Ads booking conversion is set up in this build.
    const events = (await googleQueue(page)).filter((entry) => entry[0] === 'event' || entry[0] === 'set');
    expect(events).toEqual([
      ['event', 'generate_lead', { lead_source: 'sale-booking', booking_type: 'in-person', transaction_id: eid }],
      ['event', 'sale_booking', { booking_type: 'in-person' }],
    ]);
    // Sent for real here, so nothing was printed.
    expect(sent).toEqual([]);

    // A reload starts the pixel plain and sends nothing again.
    await page.reload();
    await hydrated(page);
    await settle(page);
    expect(await metaQueue(page)).toEqual([
      ['set', 'autoConfig', false, META_PIXEL_ID],
      ['init', META_PIXEL_ID],
      ['track', 'PageView'],
    ]);
    expect((await googleQueue(page)).filter((entry) => entry[0] === 'event')).toEqual([]);
  });

  test('after a booking on the senior page the pixel is given no hashed details', async ({ page }) => {
    await stubAvailability(page);
    const match = bookingMatch(CUSTOMER);
    // Whatever the server hands over.
    const bodies = await stubReserve(page, saved({ match }));

    await page.goto(LIVE + '/senior-booking');
    await hydrated(page);
    expect(await page.evaluate(() => window.__bb)).toMatchObject({ live: true, tags: true });
    const form = page.locator('form[action="/api/reserve"]');
    await fill(form);
    await submit(form);
    const url = await onConfirmedPage(page);
    const eid = `booking-${bodies[0].bookingKey}`;
    // This page's address names the offer, and so does the SeniorBooking event below.
    expect(url.searchParams.get('offer')).toBe('senior');

    // So the pixel here starts plain, exactly as on any other page, and Schedule goes under a neutral name.
    await expect.poll(async () => (await metaQueue(page))?.length).toBe(5);
    const queued = await metaQueue(page);
    expect(queued).toEqual([
      ['set', 'autoConfig', false, META_PIXEL_ID],
      ['init', META_PIXEL_ID],
      ['track', 'PageView'],
      ['track', 'Schedule', { booking_type: 'in-person', content_category: 'offer-booking' }, { eventID: eid }],
      ['trackCustom', 'SeniorBooking', { booking_type: 'in-person' }],
    ]);
    // Not one hash anywhere in what Meta is given on this page.
    expect(JSON.stringify(queued)).not.toMatch(/[0-9a-f]{64}/);
    for (const hash of Object.values(match)) expect(JSON.stringify(queued)).not.toContain(hash);

    // Google Analytics gets no contact details at all, and keeps the page's real name.
    const events = (await googleQueue(page)).filter((entry) => entry[0] === 'event' || entry[0] === 'set');
    expect(events).toEqual([
      ['event', 'generate_lead', { lead_source: 'senior-booking', booking_type: 'in-person', transaction_id: eid }],
      ['event', 'senior_booking', { booking_type: 'in-person' }],
    ]);
  });
});

// ── With a Google Ads booking conversion set up ─────────────────────────────
// NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO and NEXT_PUBLIC_BOOKING_VALUE_USD are
// read when the site is built, so this test only means something against a
// build made with them. The usual build has neither, and then it is skipped.
// To run it, give the build and the test the same settings:
//
//   export NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO=AW-18309122302/AbC-dEf_123
//   export NEXT_PUBLIC_BOOKING_VALUE_USD=150
//   npm run build && npx playwright test tests/tracking-booking.spec.ts -g "Google Ads booking conversion"
//
// Every other test in this file expects a build without them.

test.describe('with a Google Ads booking conversion set up', () => {
  const SEND_TO = process.env.NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO?.trim();
  const VALUE = parseBookingValue(process.env.NEXT_PUBLIC_BOOKING_VALUE_USD);
  test.skip(!SEND_TO, 'Only against a build made with NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO set.');

  test('the Google Ads booking conversion goes out last, with the hashed details set just before it', async ({ page }) => {
    await stubAvailability(page);
    const match = bookingMatch(CUSTOMER);
    const bodies = await stubReserve(page, saved({ match }));
    await page.goto(LIVE + '/sale-booking');
    await hydrated(page);
    const form = page.locator('#book form');
    await fill(form);
    await submit(form);
    await onConfirmedPage(page);
    const eid = `booking-${bodies[0].bookingKey}`;
    const worth = VALUE ? { value: VALUE, currency: 'USD' } : {};

    await expect.poll(async () => (await googleQueue(page)).some((entry) => entry[1] === 'conversion')).toBe(true);
    expect((await googleQueue(page)).filter((entry) => entry[0] === 'event' || entry[0] === 'set')).toEqual([
      ['event', 'generate_lead', { lead_source: 'sale-booking', booking_type: 'in-person', transaction_id: eid, ...worth }],
      ['event', 'sale_booking', { booking_type: 'in-person' }],
      // Google's two hashes, not Meta's four.
      ['set', 'user_data', { sha256_email_address: match.gem, sha256_phone_number: match.gph }],
      ['event', 'conversion', { send_to: SEND_TO, transaction_id: eid, ...worth }],
    ]);
    // Meta's copy carries the same value as Google's.
    expect((await metaQueue(page))?.[3]).toEqual([
      'track',
      'Schedule',
      { booking_type: 'in-person', content_category: 'sale-booking', ...worth },
      { eventID: eid },
    ]);
  });
});
