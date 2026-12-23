import type { Locator, Page } from '@playwright/test';
import { addDays, showroomToday } from '../lib/slots';
import { expect, hydrated, test } from './helpers';

// Every box a customer types an email address in. An address that looks right on
// the screen is never refused for something its owner cannot see, so what each
// box sends is the tidied address (lib/plain-email.ts).

/** As it can arrive from a message or a contact card: a space and unseen marks at the ends. */
const PASTED = '\u200b ann@example.com\u202c';

/** A Wednesday the showroom is open, a few days out. */
const DAY = [3, 4, 5, 6, 7, 8, 9].map((n) => addDays(showroomToday(), n)).find((d) => new Date(`${d}T12:00:00Z`).getUTCDay() === 3)!;

/** The whole text at once, as a paste puts it there. */
async function paste(page: Page, box: Locator, text: string): Promise<void> {
  await box.click();
  await page.keyboard.insertText(text);
}

async function contact(page: Page, form: Locator): Promise<void> {
  await form.locator('input[name="name"]').fill('Avery Chen');
  await form.locator('input[name="phone"]').fill('6305550142');
  await paste(page, form.locator('input[name="email"]'), PASTED);
}

async function book(page: Page, form: Locator): Promise<Locator> {
  await contact(page, form);
  await form.locator('input[name="date"]').fill(DAY);
  await form.getByRole('group', { name: /Pick a time/ }).locator('button:not([disabled])').first().click();
  return form;
}

async function signUp(page: Page, form: Locator): Promise<Locator> {
  await paste(page, form.locator('input[name="email"]'), PASTED);
  return form;
}

/** Each fills one form and hands it back, ready to be sent. */
const BOXES: [name: string, path: string, fill: (page: Page) => Promise<Locator>][] = [
  ['a showroom visit', '/appointment', (page) => book(page, page.locator('#book form'))],
  ['a fitting', '/book-a-fitting', (page) => book(page, page.locator('form').filter({ has: page.locator('#fit-name') }))],
  ['a video call', '/virtual-consultation', (page) => book(page, page.locator('form').filter({ has: page.locator('#vc-name') }))],
  ['the quick picker on the home page', '/', async (page) => {
    const section = page.locator('#quick-book');
    await section.scrollIntoViewIfNeeded();
    await section.getByRole('group', { name: 'Day' }).getByRole('button', { name: /\d+ open/ }).last().click();
    await section.getByRole('group').nth(1).locator('button:not([disabled])').first().click();
    await contact(page, section.locator('form'));
    return section.locator('form');
  }],
  ['the sleep guide', '/sleep-guide', (page) => signUp(page, page.getByRole('main').locator('form[action="/api/subscribe"]').first())],
  ['the footer', '/terms', (page) => signUp(page, page.getByRole('contentinfo').locator('form[action="/api/subscribe"]'))],
  ['the quiz', '/quiz', async (page) => {
    await page.getByRole('button', { name: 'Start Quiz' }).click();
    const form = page.locator('form').filter({ hasText: 'Want this emailed to you?' });
    for (let step = 0; step < 12 && !(await form.isVisible()); step++) {
      await page.locator('button[aria-pressed]').first().click();
      await page.getByRole('button', { name: /^(Next|See Results)$/ }).click();
    }
    return signUp(page, form);
  }],
];

/** Keep the address each post holds, and let nothing be saved. */
async function keepAddresses(page: Page): Promise<unknown[]> {
  const sent: unknown[] = [];
  await page.route('**/api/availability*', (route) => route.fulfill({ json: { ok: true, booked: [] } }));
  await page.route(/\/api\/(reserve|subscribe|checkout)$/, (route) => {
    sent.push((route.request().postDataJSON() as { email?: unknown }).email);
    return route.fulfill({ status: 500, json: { ok: false, error: 'Not in a test.' } });
  });
  return sent;
}

for (const [name, path, fill] of BOXES) {
  test(`${name}: an address pasted with something unseen at its ends is sent tidied`, async ({ page }) => {
    // The home page's pop-up would open on top of the form. It was dismissed a moment ago.
    await page.addInitScript(() => localStorage.setItem('busby_appt_modal_dismissed', String(Date.now())));
    const sent = await keepAddresses(page);
    await page.goto(path);
    await hydrated(page);
    await (await fill(page)).locator('button[type="submit"]').click();
    await expect.poll(() => sent).toEqual(['ann@example.com']);
  });
}

test('the checkout: the same, and typing is left alone', async ({ page }) => {
  const sent = await keepAddresses(page);
  await page.goto('/products/dream');
  await hydrated(page);
  await page.getByRole('button', { name: /add to cart/i }).first().click();
  await expect.poll(() => page.evaluate(() => JSON.stringify(localStorage))).toContain('dream');

  const box = page.locator('#email');
  for (const pasted of [PASTED, 'ann@example.com\u200e', '\u00a0ann@example.com', 'mary.o\u2019neil@example.com']) {
    sent.length = 0;
    await page.goto('/checkout');
    await hydrated(page);
    await paste(page, box, pasted);
    await page.locator('button[type="submit"]:visible').first().click();
    await expect.poll(() => sent, { message: JSON.stringify(pasted) }).toEqual([pasted.startsWith('mary') ? "mary.o'neil@example.com" : 'ann@example.com']);
  }

  // Changing the text of a box moves its cursor to the end. So a capital typed
  // in the middle of an address has to stay as it is, or what follows it lands
  // in the wrong place and the order's email goes to a stranger.
  await box.fill('ann@example.com');
  await box.press('End');
  for (let i = 0; i < '@example.com'.length; i++) await box.press('ArrowLeft');
  await box.pressSequentially('Mc');
  await expect(box).toHaveValue('annMc@example.com');
});
