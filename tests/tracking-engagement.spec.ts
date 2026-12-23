import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { sale } from '../data/sale';
import { comparableProducts } from '../lib/compare';
import { calculateResult, productDetails, quizQuestions, type QuizAnswers } from '../lib/quiz-logic';
import { test, expect, watch, names, hydrated, withGpc, LIVE, type Sent } from './helpers';

/**
 * What visitors do outside the booking form and the cart: the sleep quiz, Shop
 * by Feel, Compare, the home page's buttons, the store page, the giveaway and
 * Instagram bio pages, and a page that does not exist.
 *
 * Two things are checked everywhere. Each press is reported under a fixed name
 * and the part of the page it sits in, so a booking or a shop visit can be
 * traced back to the button it began with. And nothing a visitor told us about
 * their body (a quiz answer, a Shop by Feel pick, the mattress either one led
 * to) is in any event or any address.
 *
 * Run with: npm run build && npm run test:tracking
 */

test.use({ timezoneId: 'America/Chicago', viewport: { width: 1280, height: 900 } });

/** Every preview line as the page printed it, so a test can look for words that must never be in one. */
function rawLines(page: Page): string[] {
  const lines: string[] = [];
  page.on('console', (msg) => {
    if (msg.text().startsWith('[tracking preview]')) lines.push(msg.text());
  });
  return lines;
}

/** Every address the browser asked for or moved to. */
function addresses(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (request) => seen.push(request.url()));
  page.on('framenavigated', (frame) => seen.push(frame.url()));
  return seen;
}

/** Let the site see each click, then stop the browser from acting on it (leaving the page, opening a new tab). */
async function cancelClicks(page: Page) {
  await page.addInitScript(() => {
    window.addEventListener('click', (e) => e.preventDefault(), true);
  });
}

/** The home page's booking pop-up opens by itself after 20 seconds. Not in these tests. */
async function noBookingPopup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('busby_appt_modal_dismissed', String(Date.now()));
  });
}

async function open(page: Page, url: string) {
  await page.goto(url);
  await hydrated(page);
}

/** The events handed to the Google tag on the live site, where nothing is printed. */
const googleEvents = (page: Page) =>
  page.evaluate(() =>
    (window.dataLayer ?? [])
      .map((entry) => Array.from(entry as ArrayLike<unknown>))
      .filter((entry) => entry[0] === 'event')
      .map((entry) => ({ name: String(entry[1]), params: entry[2] }))
  );

const only = (sent: Sent[], ...wanted: string[]) => sent.filter((e) => wanted.includes(e.name));
// The home page also holds the booking forms, which report their own steps.
// These are the kinds of event this file is about.
const clicks = (sent: Sent[]) => only(sent, 'cta_click', 'get_directions', 'FindLocation', 'contact_click', 'Contact', 'social_click');
const press = (cta: string, placement: string): Sent => ({ to: 'google', name: 'cta_click', params: { cta, placement } });

/** Which of `words` appear in a line as a word of their own, in any letter case. A clean line gives none. */
function wordsIn(line: string, words: string[]): string[] {
  return words.filter((word) => {
    const plain = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^A-Za-z0-9_])${plain}($|[^A-Za-z0-9_])`, 'i').test(line);
  });
}

// ── The sleep quiz ──────────────────────────────────────────────────────────

// One answer per question, by the answer's own id. The second is the health one.
const PICKS: QuizAnswers = {
  'sleep-position': 'side',
  discomfort: 'lower-back',
  'firmness-pref': 'plush',
  temperature: 'overheat',
  sleepers: 'partner',
  feel: 'memory-foam',
  collection: 'artisan',
};
const MATCH = calculateResult(PICKS);

// Everything the quiz knows about a visitor: the questions, every answer on
// offer (picked or not), and every mattress and firmness it can recommend.
const QUIZ_WORDS = [
  ...quizQuestions.flatMap((q) => [q.id, ...q.options.flatMap((o) => [o.id, o.label, ...(o.sublabel ? [o.sublabel] : [])])]),
  ...Object.keys(productDetails),
  ...Object.values(productDetails).map((p) => p.name),
  'Soft',
  'Medium',
  'Firm',
  'firmness',
];

// The quiz's own buttons (Start, Back, Next), apart from the answers: one answer is also called "Back".
const quizButton = (page: Page, name: string) =>
  page.locator('[data-page="quiz"] button:not([aria-pressed])').filter({ hasText: new RegExp(`^${name}$`) });

/** Pick the answer for the question on screen. Answers are told apart by their place in the list, as their words overlap. */
async function answer(page: Page, step: number, picks: QuizAnswers = PICKS) {
  const question = quizQuestions[step - 1];
  const at = question.options.findIndex((o) => o.id === picks[question.id]);
  await expect(page.getByRole('heading', { name: question.question })).toBeVisible();
  await page.locator('[data-page="quiz"] button[aria-pressed]').nth(at).click();
}

const next = (page: Page, step: number) => quizButton(page, step === quizQuestions.length ? 'See Results' : 'Next').click();

const QUIZ_RUN: Sent[] = [
  { to: 'google', name: 'quiz_start', params: {} },
  ...quizQuestions.map((_, i) => ({ to: 'google', name: 'quiz_step', params: { step_number: i + 1 } })),
  { to: 'google', name: 'quiz_complete', params: {} },
];

test.describe('the sleep quiz', () => {
  test('the check for leaked words catches an answer, a label and a mattress', () => {
    const leak = (params: unknown) => wordsIn(`[tracking preview] google quiz_step ${JSON.stringify(params)}`, QUIZ_WORDS);
    expect(leak({ step_number: 2 })).toEqual([]);
    expect(leak({ step_number: 2, answer: 'lower-back' })).toContain('lower-back');
    expect(leak({ step_number: 2, answer: 'Lower back pain' })).toContain('Lower back pain');
    expect(leak({ step_number: 4, answer: 'no' })).toContain('no');
    expect(leak({ item_id: 'slumber' })).toEqual(['slumber']);
    expect(leak({ item_name: 'Busby Slumber' })).toContain('Busby Slumber');
    expect(leak({ recommended_firmness: 'Soft' })).toEqual(['Soft']);
    expect(leak({ link: '/products/dream?firmness=Firm' })).toEqual(expect.arrayContaining(['dream', 'Firm', 'firmness']));
    // A fixed button name is one word: it is not mistaken for the answer inside it.
    expect(leak({ cta: 'quiz_result_studio_go', placement: 'quiz_result' })).toEqual([]);
  });

  test('reports its start, each question by number and its end, and never an answer or the match', async ({ page }) => {
    const sent = await watch(page);
    const lines = rawLines(page);
    const seen = addresses(page);
    await open(page, '/quiz');

    await quizButton(page, 'Start Quiz').click();
    for (let step = 1; step <= quizQuestions.length; step++) {
      await answer(page, step);
      // Tapping an answer says nothing yet: it can still be changed.
      expect(only(sent, 'quiz_step')).toHaveLength(step - 1);
      await next(page, step);
    }
    await expect(page.getByRole('heading', { name: MATCH.headline })).toBeVisible();
    await expect(page.getByRole('heading', { name: productDetails[MATCH.product].name })).toBeVisible();

    // Exactly these, each with nothing but the question's number.
    await expect.poll(() => sent).toEqual(QUIZ_RUN);

    // Both buttons go to the mattress's page, and say nothing more in the address.
    // The header has a "Shop Now" of its own.
    const result = page.locator('[data-track-zone="quiz_result"]');
    const shop = result.getByRole('link', { name: 'Shop Now' });
    const details = result.getByRole('link', { name: 'See Pricing & Details' });
    for (const link of [shop, details]) {
      expect(await link.getAttribute('href')).toBe(`/products/${MATCH.product}`);
    }
    // Nothing the listener reads says which mattress or firmness it was.
    const marks = await result.evaluate((zone) =>
      [zone, ...zone.querySelectorAll('[data-track], [data-track-zone], [data-video-id]')].flatMap((el) =>
        ['data-track', 'data-track-zone', 'data-video-id'].map((name) => el.getAttribute(name)).filter((v): v is string => v !== null)
      )
    );
    expect(marks.sort()).toEqual(['quiz_result', 'quiz_result_details', 'quiz_result_shop', 'quiz_result_studio_go']);

    await shop.click();
    await page.waitForURL(`**/products/${MATCH.product}`);
    await expect.poll(() => only(sent, 'cta_click')).toEqual([press('quiz_result_shop', 'quiz_result')]);

    // Everything the quiz itself reported, up to and including that press. The
    // product page that opens next reports its own view of the product, as it
    // does for any visitor: that is the shop's event, not the quiz's.
    const quizLines = lines.slice(0, lines.findIndex((line) => line.includes('quiz_result_shop')) + 1);
    expect(quizLines).toHaveLength(QUIZ_RUN.length + 1);
    for (const line of quizLines) expect(wordsIn(line, QUIZ_WORDS), line).toEqual([]);

    // The link used to carry "?firmness=Soft". No address asked for or opened does now.
    expect(new URL(page.url()).search).toBe('');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((url) => /firmness/i.test(url))).toEqual([]);
  });

  test('going back does not count a question twice, and a retake is a new run', async ({ page }) => {
    const sent = await watch(page);
    await open(page, '/quiz');
    await quizButton(page, 'Start Quiz').click();
    await answer(page, 1);
    await next(page, 1);
    await answer(page, 2);
    await next(page, 2);

    // Back to the first question, back to the opening screen, and forward again
    // with a different first answer.
    await quizButton(page, 'Back').click();
    await quizButton(page, 'Back').click();
    await quizButton(page, 'Back').click();
    await quizButton(page, 'Start Quiz').click();
    await answer(page, 1, { ...PICKS, 'sleep-position': 'stomach' });
    await next(page, 1);
    await next(page, 2);
    for (let step = 3; step <= quizQuestions.length; step++) {
      await answer(page, step);
      await next(page, step);
    }
    await expect(page.getByText('Your Perfect Match')).toBeVisible();
    await expect.poll(() => sent).toEqual(QUIZ_RUN);

    await quizButton(page, 'Retake Quiz').click();
    await quizButton(page, 'Start Quiz').click();
    await answer(page, 1);
    await next(page, 1);
    await expect.poll(() => sent.slice(QUIZ_RUN.length)).toEqual([
      { to: 'google', name: 'quiz_retake', params: {} },
      { to: 'google', name: 'quiz_start', params: {} },
      { to: 'google', name: 'quiz_step', params: { step_number: 1 } },
    ]);
  });

  test('is not reported for a visitor who opted out', async ({ page, context }) => {
    await withGpc(context);
    const sent = await watch(page);
    await open(page, LIVE + '/quiz');
    await quizButton(page, 'Start Quiz').click();
    await answer(page, 1);
    await next(page, 1);
    await expect.poll(() => names(sent)).toEqual(['skipped:quiz_start', 'skipped:quiz_step']);
    expect(await googleEvents(page)).toEqual([]);
  });
});

// ── Shop by Feel and Compare ────────────────────────────────────────────────

// The beds either page can show, by address and by name, and every Shop by Feel
// pick (app/shop-by-feel/page.tsx), by its id and by the words on its card.
const BED_WORDS = comparableProducts.flatMap((p) => [p.slug, p.name, p.name.replace(/^Busby /, '')]);
const FEEL_WORDS = [
  ...['side-sleeper', 'back-sleeper', 'stomach-sleeper', 'combination', 'hot-sleeper', 'couples', 'back-pain', 'light-sleeper'],
  ...['Side Sleeper', 'Back Sleeper', 'Stomach Sleeper', 'I move around', 'I sleep hot', 'Sharing the bed', 'My back bothers me', 'I wake up easily'],
  ...['back', 'pain', 'hot', 'side', 'stomach'],
];

test.describe('Shop by Feel and Compare', () => {
  test('Shop by Feel counts its links by name, never by what was picked or matched', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    const lines = rawLines(page);
    await open(page, '/shop-by-feel');

    await page.getByRole('button', { name: /^Side Sleeper/ }).click();
    await page.getByRole('button', { name: /^My back bothers me/ }).click();
    await page.getByRole('button', { name: /^I sleep hot/ }).click();
    const matches = page.getByRole('region', { name: 'Your matches' });
    await expect(matches.getByText('Best match')).toBeVisible();
    // Picking says nothing at all.
    expect(sent).toEqual([]);

    await matches.getByRole('link', { name: /^View / }).first().click();
    await matches.getByRole('button', { name: /^Compare / }).nth(0).click();
    await matches.getByRole('button', { name: /^Compare / }).nth(0).click();
    await page.getByRole('region', { name: 'Compare tray' }).getByRole('link', { name: /^Compare 2/ }).click();
    await page.getByRole('link', { name: 'Build your own comparison' }).click();
    await page.getByRole('link', { name: 'Or take our full sleep quiz' }).click();
    await page.waitForTimeout(300);

    expect(sent).toEqual([
      press('shop_by_feel_view', 'shop_by_feel'),
      press('shop_by_feel_compare', 'shop_by_feel'),
      press('shop_by_feel_build_comparison', 'shop_by_feel'),
      press('shop_by_feel_quiz', 'shop_by_feel'),
    ]);
    for (const line of lines) expect(wordsIn(line, [...FEEL_WORDS, ...BED_WORDS]), line).toEqual([]);
  });

  test('Compare counts the showroom button and a watched video, never which beds', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    const lines = rawLines(page);
    await open(page, '/compare?m=dream,studio-hybrid');

    await page.getByRole('link', { name: 'Try these in the showroom' }).click();
    await page.getByRole('link', { name: /^View details/ }).first().click();
    await page.getByRole('button', { name: /^Watch/ }).first().click();
    const video = page.locator('dialog[open] video');
    await expect(video).toHaveAttribute('data-video-id', 'compare_explainer');
    // Whether or not this browser can play the file, the site must count the
    // play and the full watch once each. The browser's own events are stood in for.
    await video.evaluate((el) => {
      for (const kind of ['play', 'ended', 'play', 'ended']) el.dispatchEvent(new Event(kind));
    });
    await expect.poll(() => only(sent, 'video_complete')).toHaveLength(1);
    await page.waitForTimeout(300);

    expect(sent).toEqual([
      press('compare_book_visit', 'compare'),
      press('compare_view_details', 'compare'),
      press('compare_watch_video', 'compare'),
      { to: 'google', name: 'video_start', params: { video_id: 'compare_explainer', placement: 'compare_dialog' } },
      { to: 'google', name: 'video_complete', params: { video_id: 'compare_explainer', placement: 'compare_dialog' } },
    ]);
    for (const line of lines) expect(wordsIn(line, BED_WORDS), line).toEqual([]);
  });
});

// ── The product page's video ────────────────────────────────────────────────

test.describe("a product page's video", () => {
  const starts = (sent: Sent[]) => only(sent, 'video_start', 'video_complete');

  test('is counted when the visitor presses play, once', async ({ page }) => {
    // A visitor who asked for less motion gets a still picture and starts the video themselves.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const sent = await watch(page);
    const lines = rawLines(page);
    await open(page, '/products/dream');
    const button = page.getByRole('button', { name: /the Busby Dream video$/ });
    await button.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    expect(starts(sent)).toEqual([]);

    await button.click();
    await expect
      .poll(() => starts(sent))
      .toEqual([{ to: 'google', name: 'video_start', params: { video_id: 'product_explainer', placement: 'product_page' } }]);
    // Paused and played again is the same watch.
    await button.click();
    await button.click();
    await button.click();
    await page.waitForTimeout(300);
    expect(starts(sent)).toHaveLength(1);
    for (const line of lines.filter((l) => l.includes('video_'))) expect(wordsIn(line, BED_WORDS), line).toEqual([]);
  });

  test('is not counted when it starts by itself', async ({ page }) => {
    const sent = await watch(page);
    await open(page, '/products/dream');
    const video = page.locator('video[aria-label="Busby Dream video"]');
    // Scrolled into view it starts on its own, silent and on a loop.
    await video.scrollIntoViewIfNeeded();
    await video.evaluate((el) => el.dispatchEvent(new Event('play')));
    await page.waitForTimeout(500);
    expect(starts(sent)).toEqual([]);
  });
});

// ── The home page ───────────────────────────────────────────────────────────

test.describe('the home page', () => {
  test('says which hero button a visit began with, and on which slide', async ({ page }) => {
    await cancelClicks(page);
    await noBookingPopup(page);
    // No motion: the slides stay put until the test moves them.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const sent = await watch(page);
    const lines = rawLines(page);
    await open(page, '/');
    const hero = page.getByRole('region', { name: 'Featured at Busby' });
    const dots = hero.getByRole('group', { name: 'Choose a slide' });
    const expected: Sent[] = [];

    const video = hero.locator('[data-slide="video"]');
    await video.getByRole('link', { name: /^See the Hybrid/ }).click();
    await video.getByRole('link', { name: 'Try it in Elmhurst' }).click();
    expected.push(press('hero_video_see_bed', 'hero_video'), press('hero_try_in_elmhurst', 'hero_video'));

    if (sale.active) {
      await dots.getByRole('button', { name: /^Mattress sale/ }).click();
      const slide = hero.locator('[data-slide="sale"]');
      await slide.getByRole('link', { name: 'Shop the sale' }).click();
      await slide.getByRole('link', { name: 'Try them in Elmhurst' }).click();
      await slide.getByRole('listitem').first().getByRole('link').click();
      expected.push(
        press('hero_sale_shop', 'hero_sale'),
        press('hero_try_in_elmhurst', 'hero_sale'),
        press('hero_sale_bed', 'hero_sale')
      );
    }

    await dots.getByRole('button', { name: 'Busby Dream' }).click();
    const dream = hero.locator('[data-slide="dream"]');
    await dream.getByRole('link', { name: 'See the Dream' }).click();
    await dream.getByRole('link', { name: 'Try it in Elmhurst' }).click();
    expected.push(press('hero_see_dream', 'hero_dream'), press('hero_try_in_elmhurst', 'hero_dream'));

    await dots.getByRole('button', { name: 'Studio 12' }).click();
    await hero.locator('[data-slide="studio12"]').getByRole('link', { name: 'See the Studio 12' }).click();
    expected.push(press('hero_see_studio_12', 'hero_studio12'));

    // Moving between slides is not counted, only the buttons.
    await expect.poll(() => clicks(sent)).toEqual(expected);
    // Never the words on a button or where it goes.
    expect(lines.join('\n')).not.toMatch(/See the|Try it|Shop the|products\/|quick-book|http/);
  });

  test('counts the store section, the quiz button and the notice at the bottom, each by name', async ({ page }) => {
    await cancelClicks(page);
    await noBookingPopup(page);
    const sent = await watch(page);
    await open(page, '/');

    const store = page.locator('[data-track-zone="home_store"]');
    await store.getByRole('link', { name: 'Visit the Showroom' }).click();
    await store.getByRole('link', { name: 'Book an appointment' }).click();
    await store.getByRole('link', { name: /^Open in Maps/ }).click();
    await store.locator('a[href^="tel:"]').click();
    await page.getByRole('link', { name: 'Find Your Perfect Mattress' }).click();

    // The notice is whichever one is showing today, counted under its own number.
    const notice = page.getByRole('region', { name: 'Site announcement' });
    await notice.getByRole('link').click();
    await expect.poll(() => only(sent, 'cta_click')).toHaveLength(4);
    const noticePress = only(sent, 'cta_click')[3];
    expect(noticePress.params.cta).toMatch(/^announcement_v\d+$/);

    expect(clicks(sent)).toEqual([
      press('home_store_visit', 'home_store'),
      press('home_store_reserve', 'home_store'),
      { to: 'google', name: 'get_directions', params: { placement: 'home_store' } },
      { to: 'meta', name: 'FindLocation', params: { placement: 'home_store' } },
      { to: 'google', name: 'contact_click', params: { method: 'phone', target: 'showroom', placement: 'home_store' } },
      { to: 'meta', name: 'Contact', params: { method: 'phone', target: 'showroom', placement: 'home_store' } },
      press('home_quiz', 'home_quiz'),
      press(String(noticePress.params.cta), 'announcement'),
    ]);

    // Closing the notice is not counted.
    await notice.getByRole('button', { name: 'Dismiss announcement' }).click();
    await expect(notice).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(clicks(sent)).toHaveLength(8);
  });
});

// ── The store page, the giveaway, the guide, About ──────────────────────────

test.describe('other pages', () => {
  test('the store page counts directions and the booking link, with where each sits', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    await open(page, '/locations/elmhurst');

    await page.getByRole('link', { name: /^Get directions/ }).click();
    const hero = page.locator('[data-track-zone="store_hero"]');
    await hero.getByRole('link', { name: /^Open in Maps/ }).click();
    await hero.getByRole('link', { name: 'Book a visit' }).click();
    await expect.poll(() => only(sent, 'cta_click')).toHaveLength(1);

    // Nothing for merely opening the page: the page view already says that.
    expect(sent).toEqual([
      { to: 'google', name: 'get_directions', params: { placement: 'store_getting_here' } },
      { to: 'meta', name: 'FindLocation', params: { placement: 'store_getting_here' } },
      { to: 'google', name: 'get_directions', params: { placement: 'store_hero' } },
      { to: 'meta', name: 'FindLocation', params: { placement: 'store_hero' } },
      press('store_hero_book', 'store_hero'),
    ]);
  });

  test('the giveaway page counts its Instagram link and its booking button', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    await open(page, '/giveaway');
    await page.getByRole('main').locator('a[href*="instagram.com"]').first().click();
    await page.getByRole('main').getByRole('link', { name: 'Book an appointment' }).click();
    await expect.poll(() => sent).toEqual([
      { to: 'google', name: 'social_click', params: { network: 'instagram', placement: 'giveaway' } },
      press('giveaway_book', 'giveaway'),
    ]);
  });

  test('the sleep guide and About pages count their buttons', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    // The guide page used to send its own "viewed" event with the ad tags in it.
    await open(page, '/sleep-guide?utm_source=facebook&utm_medium=paid&utm_campaign=guide');
    await page.getByRole('link', { name: 'Take the Sleep Quiz' }).click();
    await expect.poll(() => sent).toEqual([press('sleep_guide_quiz', 'sleep_guide')]);

    await open(page, '/about');
    const main = page.getByRole('main');
    await main.getByRole('link', { name: 'Explore our mattresses' }).click();
    await main.getByRole('link', { name: 'Shop Mattresses' }).click();
    await main.getByRole('link', { name: 'Take the Sleep Quiz' }).click();
    await expect.poll(() => sent.slice(1)).toEqual([
      press('about_explore_mattresses', 'about'),
      press('about_shop', 'about'),
      press('about_quiz', 'about'),
    ]);
  });

  test('a page that does not exist is reported once', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    const response = await page.goto('/this-page-does-not-exist?email=jane@example.com');
    expect(response?.status()).toBe(404);
    await hydrated(page);
    await expect(page.getByRole('heading', { name: 'Page Not Found' })).toBeVisible();
    await expect.poll(() => sent).toEqual([{ to: 'google', name: 'page_not_found', params: {} }]);

    await page.getByRole('main').getByRole('link', { name: 'Go Home' }).click();
    await page.waitForTimeout(500);
    expect(sent.slice(1)).toEqual([press('not_found_home', 'not_found')]);

    // A page that does exist says nothing of the kind.
    await open(page, '/about');
    await page.waitForTimeout(300);
    expect(only(sent, 'page_not_found')).toHaveLength(1);
  });

  // The same scan tests/a11y.spec.ts runs over the pages that exist.
  test('the page shown for an address that does not exist passes the accessibility scan', async ({ page }) => {
    await open(page, '/this-page-does-not-exist');
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    const severe = results.violations
      .filter((v) => v.impact === 'critical' || v.impact === 'serious')
      .map((v) => ({ id: v.id, nodes: v.nodes.slice(0, 5).map((n) => n.html) }));
    expect(severe).toEqual([]);
  });
});

// ── On the live site ────────────────────────────────────────────────────────

test('on the live site the new names reach Google, and the old ones are gone', async ({ page }) => {
  await cancelClicks(page);
  await noBookingPopup(page);
  // Each page starts its own list, so each is read before the next is opened.
  const counted = async () => (await googleEvents(page)).filter((e) => ['cta_click', 'get_directions'].includes(e.name));
  const everything: string[] = [];

  await open(page, LIVE + '/sleep-guide?utm_source=facebook&utm_medium=paid&utm_campaign=guide');
  await page.getByRole('link', { name: 'Take the Sleep Quiz' }).click();
  await expect.poll(counted).toEqual([{ name: 'cta_click', params: { cta: 'sleep_guide_quiz', placement: 'sleep_guide' } }]);
  everything.push(JSON.stringify(await googleEvents(page)));

  await open(page, LIVE + '/locations/elmhurst');
  await page.getByRole('link', { name: /^Get directions/ }).click();
  await expect.poll(counted).toEqual([{ name: 'get_directions', params: { placement: 'store_getting_here' } }]);
  everything.push(JSON.stringify(await googleEvents(page)));

  await open(page, LIVE + '/');
  await page.locator('[data-track-zone="home_store"]').getByRole('link', { name: 'Visit the Showroom' }).click();
  const notice = page.getByRole('region', { name: 'Site announcement' });
  await notice.getByRole('link').click();
  await notice.getByRole('button', { name: 'Dismiss announcement' }).click();
  await expect(notice).toHaveCount(0);
  await expect
    .poll(async () => (await counted()).map((e) => e.params))
    .toEqual([
      { cta: 'home_store_visit', placement: 'home_store' },
      { cta: expect.stringMatching(/^announcement_v\d+$/), placement: 'announcement' },
    ]);
  everything.push(JSON.stringify(await googleEvents(page)));

  // lp_view, store_view, store_directions_click, home_store_section_click,
  // home_announcement_click and home_announcement_dismiss are no longer sent.
  expect(everything.join('\n')).not.toMatch(/lp_view|store_view|directions_click|section_click|home_announcement/);
});

// ── The Instagram bio page, on a phone ──────────────────────────────────────

test.describe('the Instagram bio page', () => {
  // The announcement floats over the bottom of the screen. On a phone it used to
  // sit on top of this page's last row with no way to scroll the row clear of it.
  // `strip` is the space some phones keep for themselves along the bottom edge,
  // which pushes the announcement further up.
  for (const [height, strip] of [[780, 0], [664, 0], [780, 34]] as const) {
    test.describe(`on a phone 390 by ${height}${strip ? ' that keeps a strip at the bottom' : ''}`, () => {
      test.use({ viewport: { width: 390, height } });

      test('the privacy choices under the announcement can be reached and pressed', async ({ page, context }) => {
        if (strip) {
          const browser = await context.newCDPSession(page);
          await browser.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: strip } });
        }
        await open(page, '/linkinbio');
        const notice = page.getByRole('region', { name: 'Site announcement' });
        await expect(notice).toBeVisible();
        const choices = page.getByRole('button', { name: 'Your privacy choices' });
        const instagram = page.getByRole('link', { name: /^Busby on Instagram/ });

        // As far down as the page goes, the way a thumb would take it.
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        const pill = (await notice.boundingBox())!;
        expect(pill.y + pill.height).toBeLessThanOrEqual(height - 16 - strip);
        for (const row of [instagram, choices]) {
          const box = (await row.boundingBox())!;
          // Clear of the announcement with room to spare, not by a hair.
          expect(pill.y - (box.y + box.height), 'gap above the announcement').toBeGreaterThanOrEqual(16);
          expect(box.y, 'still on the screen').toBeGreaterThanOrEqual(0);
        }

        // Pressed where it is, with no help from the test tool to bring it into view.
        const box = (await choices.boundingBox())!;
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await expect(page.getByRole('dialog', { name: 'Your privacy choices' })).toBeVisible();
      });
    });
  }

  test('counts each link by name and keeps the Instagram tags on the links into the site', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    await open(page, '/linkinbio');
    const links = page.getByRole('navigation', { name: 'Busby links' });
    const tags = '?utm_source=instagram&utm_medium=social&utm_campaign=bio';
    const book = links.getByRole('link', { name: /^Book an appointment/ });
    const website = links.getByRole('link', { name: /^Check out our website/ });
    expect(await book.getAttribute('href')).toBe('/appointment' + tags);
    expect(await website.getAttribute('href')).toBe('/' + tags);

    await book.click();
    await links.getByRole('link', { name: /^Directions to our store/ }).click();
    await website.click();
    await links.getByRole('link', { name: /^Find us on Yelp/ }).click();
    await page.getByRole('link', { name: /^Busby on Instagram/ }).click();
    await expect.poll(() => only(sent, 'social_click')).toHaveLength(2);

    expect(sent).toEqual([
      press('linkinbio_book', 'linkinbio'),
      { to: 'google', name: 'get_directions', params: { placement: 'linkinbio' } },
      { to: 'meta', name: 'FindLocation', params: { placement: 'linkinbio' } },
      press('linkinbio_website', 'linkinbio'),
      { to: 'google', name: 'social_click', params: { network: 'yelp', placement: 'linkinbio' } },
      { to: 'google', name: 'social_click', params: { network: 'instagram', placement: 'linkinbio' } },
    ]);
  });
});

// ── Every event goes through the one sender ─────────────────────────────────

const ROOT = path.resolve(__dirname, '..');

/** Every code file under a folder, as a path from the top of the repository. */
function codeFiles(folder: string): string[] {
  return readdirSync(path.join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
    const inside = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return codeFiles(inside);
    return /\.(ts|tsx|js|jsx|mjs)$/.test(entry.name) ? [inside] : [];
  });
}

// A page or component must not talk to the Google tag, the Meta pixel or Vercel's
// event counter by itself. Such a call skips the live-site check, the opt-out,
// the staff check and the preview line every test reads: it goes through
// lib/events.ts, lib/track.ts or lib/tracker.ts instead.
const DIRECT_CALLS = [/window\.gtag/, /window\.fbq/, /from\s+['"]@vercel\/analytics['"]/];

// The root layout mounts Vercel's page-view counter, which is not an event call.
const ALLOWED = ['app/layout.tsx'];

// Files other parts of this upgrade are rewriting at the same time: the booking
// forms and trackers, the email forms, the order confirmation, the Studio Go buy
// box. Each loses its direct calls there. Empty this list once they are merged.
const BEING_REWRITTEN = [
  'app/checkout/success/page.tsx',
  'components/booking/BookingConfirmedTracker.tsx',
  'components/booking/BookingPageView.tsx',
  'components/fitting/FittingForm.tsx',
  'components/forms/EmailCaptureForm.tsx',
  'components/home/QuickBook.tsx',
  'components/locations/ReserveForm.tsx',
  'components/quiz/QuizEmailCapture.tsx',
  'components/studio-go/StudioGoBuy.tsx',
  'components/virtual/VirtualConsultForm.tsx',
];

test('no page or component calls the Google tag, the Meta pixel or Vercel events directly', () => {
  const files = [...codeFiles('app'), ...codeFiles('components')];
  expect(files.length).toBeGreaterThan(100);
  const skip = new Set([...ALLOWED, ...BEING_REWRITTEN]);
  const offenders = files.filter((file) => {
    if (skip.has(file)) return false;
    const text = readFileSync(path.join(ROOT, file), 'utf8');
    return DIRECT_CALLS.some((call) => call.test(text));
  });
  expect(offenders).toEqual([]);

  // The check must be able to see a call when there is one. The one sender has the first two.
  const sender = readFileSync(path.join(ROOT, 'lib/tracker.ts'), 'utf8');
  expect(DIRECT_CALLS.slice(0, 2).every((call) => call.test(sender))).toBe(true);
  expect(DIRECT_CALLS[2].test(`import { track } from '@vercel/analytics';`)).toBe(true);
  expect(DIRECT_CALLS[2].test(`import { Analytics } from "@vercel/analytics/next";`)).toBe(false);
});
