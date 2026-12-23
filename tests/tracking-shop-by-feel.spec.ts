import type { Page } from '@playwright/test';
import { LOCAL, expect, hydrated, test } from './helpers';

/**
 * From Shop by Feel to Compare, with the visitor's own list of beds.
 *
 * The beds Shop by Feel matches follow from what a visitor said about their
 * body, so the list is never put in an address: it is kept in the page's
 * memory and Compare opens at plain /compare (app/compare/heldComparison.ts;
 * tests/tracking-engagement.spec.ts checks that nothing leaks).
 *
 * That memory belongs to one tab. While "Compare 3" was a link, opening it in
 * a new tab (Ctrl or Cmd with the click, the middle button, a long press)
 * showed Compare's usual two beds under a label that promised the visitor's
 * three. So the two controls that carry a list are buttons: they can only open
 * Compare in the tab that has the list.
 *
 * Run with: npm run build && npm run test:tracking
 */

test.use({ timezoneId: 'America/Chicago', viewport: { width: 1280, height: 900 } });

// The beds on Compare, left to right.
const columns = (page: Page) => page.locator('thead [data-track="compare_product_name"]');
const matchedBeds = (page: Page) => page.getByRole('region', { name: 'Your matches' }).getByRole('heading', { level: 3 });

// What Compare shows when no list was left for it (app/compare/CompareClient.tsx).
const USUAL_PAIR = ['Busby Dream', 'Studio Hybrid'];

/** Open Shop by Feel, pick four cards, and say which four beds it matched. They are not Compare's usual pair. */
async function matched(page: Page): Promise<string[]> {
  await page.goto('/shop-by-feel');
  await hydrated(page);
  for (const card of ['Stomach Sleeper', 'Sharing the bed', 'My back bothers me', 'I wake up easily']) {
    await page.getByRole('button', { name: new RegExp(`^${card}`) }).click();
  }
  await expect(matchedBeds(page)).toHaveCount(4);
  const beds = await matchedBeds(page).allTextContents();
  expect(beds.slice(0, 2)).not.toEqual(USUAL_PAIR);
  return beds;
}

test.describe('Shop by Feel hands its list to Compare in this tab only', () => {
  test('"Compare N" in the tray: with Ctrl or Cmd held it still opens here, with the beds picked', async ({ page, context }) => {
    const beds = (await matched(page)).slice(0, 3);
    const matches = page.getByRole('region', { name: 'Your matches' });
    for (const bed of beds) await matches.getByRole('button', { name: `Compare ${bed}`, exact: true }).click();

    const tray = page.getByRole('region', { name: 'Compare tray' });
    const go = tray.getByRole('button', { name: /^Compare 3/ });
    // Nothing in the tray has an address a browser could open somewhere else.
    await expect(tray.getByRole('link')).toHaveCount(0);

    // The middle button opens a link in a new tab. On a button it does nothing at all.
    await go.click({ button: 'middle' });
    await page.waitForTimeout(300);
    expect(context.pages()).toHaveLength(1);
    expect(page.url()).toBe(`${LOCAL}/shop-by-feel`);

    // Ctrl or Cmd with the click opens a link in a new tab. The button opens Compare here.
    await go.click({ modifiers: ['ControlOrMeta'] });
    await expect(columns(page)).toHaveText(beds);
    expect(page.url()).toBe(`${LOCAL}/compare`);
    expect(context.pages()).toHaveLength(1);
    // And the booking link on Compare is for these beds, not for two others.
    await expect(page.getByRole('link', { name: 'Try these in the showroom' })).toHaveAttribute('href', '/appointment#book');
  });

  test('"Compare your top 4" under the matches: the same', async ({ page, context }) => {
    const beds = await matched(page);
    const go = page.getByRole('button', { name: 'Compare your top 4' });
    await expect(page.getByRole('link', { name: 'Compare your top 4' })).toHaveCount(0);
    // It still reads as the link in a sentence it always was.
    expect(await go.evaluate((el) => getComputedStyle(el).textDecorationLine)).toBe('underline');
    expect(await go.evaluate((el) => getComputedStyle(el).cursor)).toBe('pointer');

    await go.click({ button: 'middle' });
    await page.waitForTimeout(300);
    expect(context.pages()).toHaveLength(1);
    expect(page.url()).toBe(`${LOCAL}/shop-by-feel`);

    await go.click({ modifiers: ['ControlOrMeta'] });
    await expect(columns(page)).toHaveText(beds);
    expect(page.url()).toBe(`${LOCAL}/compare`);
    expect(context.pages()).toHaveLength(1);
  });

  test('it works from the keyboard, and "Build your own comparison" is still a link that starts afresh', async ({ page }) => {
    const beds = await matched(page);
    await page.getByRole('button', { name: 'Compare your top 4' }).focus();
    await page.keyboard.press('Enter');
    await expect(columns(page)).toHaveText(beds);

    await page.goBack();
    // A fresh comparison needs no list, so a new tab loses nothing: this one stays a link.
    const own = page.getByRole('link', { name: 'Build your own comparison' });
    await expect(own).toHaveAttribute('href', '/compare');
  });
});
