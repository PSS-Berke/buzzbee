import type { Locator, Page } from '@playwright/test';
import { getProductBySlug } from '../data/products';
import {
  QUIZ_FIRMNESS,
  cleanTag,
  honeypotTripped,
  leadDecision,
  leadEvent,
  leadRef,
  quizMatch,
  signupEmail,
  signupTags,
} from '../lib/lead-shapes';
import { sha256 } from '../lib/order-events';
import { contextFrom, type RequestFacts } from '../lib/request-shapes';
import { metaEventBody } from '../lib/server-event-shapes';
import { SIGNUP_SOURCES, signupMethod, signupSource } from '../lib/signup-shapes';
import { test, expect, watch, hydrated, withGpc, LOCAL, type Sent } from './helpers';

/**
 * Email signups: the sleep guide page, the newsletter box in the footer, and
 * the "email me my match" box at the end of the quiz.
 *
 * What must hold:
 * - a signup is counted once, as Google's `sign_up`, and only when the server
 *   says the address is new on that form. A repeat and a robot see the same
 *   thank-you and count nothing;
 * - the form sends where the visitor came from, and the quiz sends only which
 *   bed and which firmness, never the answers or any wording;
 * - when the server cannot save the signup, the form says so and counts nothing;
 * - the server uses nothing from the request as it stands (lib/lead-shapes.ts).
 *
 * The browser tests answer the signup post themselves unless they say "real
 * route". The real route runs on the test server, which has no database, so it
 * can save nothing and email nobody.
 *
 * Run with: npm run build && npm run test:tracking
 */

// The machine's own clock must not decide the result: Europe counts as opted out.
test.use({ timezoneId: 'America/Chicago', viewport: { width: 1280, height: 900 } });

const API = '**/api/subscribe';

/** A visitor on the live site who may be tracked, as lib/request-context.ts reads one. */
const VISITOR: RequestFacts = {
  production: true,
  host: 'www.mybusby.com',
  ownOrigin: 'https://www.mybusby.com',
  cookie: '_fbp=fb.1.1767000000000.1234567890',
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  secGpc: null,
  secFetchSite: 'same-origin',
  origin: 'https://www.mybusby.com',
  referer: 'https://www.mybusby.com/sleep-guide?utm_source=facebook&email=typed%40example.com',
  country: 'US',
  region: 'IL',
  ip: '203.0.113.9',
  ga: {},
  attribution: undefined,
  nowMs: Date.UTC(2026, 5, 10, 15, 0, 0),
};

/** Every name a signup has ever been reported under, old or new, to Google or to Meta. */
const SIGNUP_EVENTS = new Set(['sign_up', 'lp_form_submit', 'quiz_email_capture', 'Lead', 'CompleteRegistration']);

type Posted = Record<string, unknown>;

/** Answer the signup post with `answer`, and keep what the form sent. */
async function answerSignup(page: Page, answer: unknown, status = 200): Promise<Posted[]> {
  const posted: Posted[] = [];
  await page.route(API, async (route) => {
    posted.push(route.request().postDataJSON() as Posted);
    await route.fulfill({ status, json: answer });
  });
  return posted;
}

/** Let the signup post through to the real route on the test server. */
async function useRealRoute(page: Page): Promise<void> {
  await page.route(API, (route) => route.continue());
}

let flushes = 0;

/**
 * The signups the page has counted so far. Console lines reach the test a moment
 * after the page prints them, so this first prints a marker and waits for it:
 * every line printed before the marker has arrived by then.
 */
async function counted(page: Page, sent: Sent[]): Promise<Sent[]> {
  const marker = `flushed${++flushes}`;
  await page.evaluate((name) => console.info(`[tracking preview] test ${name} {}`), marker);
  await expect.poll(() => sent.some((e) => e.to === 'test' && e.name === marker)).toBe(true);
  return sent.filter((e) => SIGNUP_EVENTS.has(e.name));
}

/**
 * Signup events handed straight to the Google tag, past the one door every event
 * must use (lib/tracker.ts). Off the live site that door queues nothing, so any
 * entry here is a direct call left in a form.
 */
const queuedForGoogle = (page: Page) =>
  page.evaluate((signupNames) => {
    const queue = (window.dataLayer ?? []).map((entry) => Array.from(entry as ArrayLike<unknown>));
    return queue.filter((entry) => entry[0] === 'event' && signupNames.includes(String(entry[1])));
  }, [...SIGNUP_EVENTS]);

async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await hydrated(page);
}

const guideForm = (page: Page, nth = 0) => page.getByRole('main').locator('form[action="/api/subscribe"]').nth(nth);
const footerForm = (page: Page) => page.getByRole('contentinfo').locator('form[action="/api/subscribe"]');

async function submit(form: Locator, email: string): Promise<void> {
  await form.getByLabel('Email').fill(email);
  await form.locator('button[type="submit"]').click();
}

/** Answer the quiz (first choice each time) up to the result, where the email box is. */
async function takeQuiz(page: Page): Promise<Locator> {
  await open(page, '/quiz');
  await page.getByRole('button', { name: 'Start Quiz' }).click();
  const emailBox = page.locator('form').filter({ hasText: 'Want this emailed to you?' });
  for (let step = 0; step < 12 && !(await emailBox.isVisible()); step++) {
    await page.locator('button[aria-pressed]').first().click();
    await page.getByRole('button', { name: /^(Next|See Results)$/ }).click();
  }
  await expect(emailBox).toBeVisible();
  return emailBox;
}

// ── A new signup is counted once ────────────────────────────────────────────

test.describe('a new signup', () => {
  test('on the sleep guide page is counted once as sleep_guide, and carries where the visitor came from', async ({ page }) => {
    const sent = await watch(page);
    const posted = await answerSignup(page, { ok: true, inserted: true });
    await open(page, '/sleep-guide?utm_source=facebook&utm_medium=paid_social&utm_campaign=spring_sale&utm_content=video_a');

    await submit(guideForm(page), 'New.Person@example.com');
    await expect(page.getByRole('heading', { name: 'Check your inbox.' })).toBeVisible();

    expect(await counted(page, sent)).toEqual([{ to: 'google', name: 'sign_up', params: { method: 'sleep_guide' } }]);
    expect(await queuedForGoogle(page)).toEqual([]);

    expect(posted).toHaveLength(1);
    const body = posted[0];
    expect(body).toMatchObject({
      email: 'New.Person@example.com',
      source: 'sleep-guide-lp',
      utm_source: 'facebook',
      utm_medium: 'paid_social',
      utm_campaign: 'spring_sale',
    });
    // The arrival itself: first, latest and the path, each with the tags and the landing page.
    const arrival = { utm_source: 'facebook', utm_medium: 'paid_social', utm_campaign: 'spring_sale', utm_content: 'video_a', landing: '/sleep-guide' };
    expect(body.attribution).toMatchObject({ first: arrival, last: arrival, path: [arrival] });
    // A clean form sends no word about the hidden box.
    expect(body).not.toHaveProperty('bb_check');
  });

  test('on the second form of the sleep guide page is counted the same way', async ({ page }) => {
    const sent = await watch(page);
    const posted = await answerSignup(page, { ok: true, inserted: true });
    await open(page, '/sleep-guide');

    await submit(guideForm(page, 1), 'second.form@example.com');
    await expect(page.getByRole('heading', { name: 'Check your inbox.' })).toBeVisible();

    expect(await counted(page, sent)).toEqual([{ to: 'google', name: 'sign_up', params: { method: 'sleep_guide' } }]);
    expect(posted[0]).toMatchObject({ source: 'sleep-guide-lp' });
    // No tags on this visit, so none are sent. The arrival is still there.
    expect(posted[0]).not.toHaveProperty('utm_source');
    expect(posted[0].attribution).toMatchObject({ first: { landing: '/sleep-guide' } });
  });

  test('in the footer is counted once as newsletter', async ({ page }) => {
    const sent = await watch(page);
    const posted = await answerSignup(page, { ok: true, inserted: true });
    await open(page, '/terms?utm_source=google&utm_medium=cpc&utm_campaign=brand');

    await submit(footerForm(page), 'footer.reader@example.com');
    await expect(page.getByRole('contentinfo').getByRole('heading', { name: 'Check your inbox.' })).toBeVisible();

    expect(await counted(page, sent)).toEqual([{ to: 'google', name: 'sign_up', params: { method: 'newsletter' } }]);
    expect(await queuedForGoogle(page)).toEqual([]);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      email: 'footer.reader@example.com',
      source: 'footer-newsletter',
      attribution: { last: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'brand', landing: '/terms' } },
    });
  });

  test('at the end of the quiz is counted once as quiz_result, and sends only which bed and which firmness', async ({ page }) => {
    const sent = await watch(page);
    const lines: string[] = [];
    page.on('console', (msg) => {
      if (msg.text().startsWith('[tracking preview]') && msg.text().includes('sign_up')) lines.push(msg.text());
    });
    const posted = await answerSignup(page, { ok: true, inserted: true });
    const emailBox = await takeQuiz(page);

    await emailBox.getByLabel('Email address').fill('quiz.taker@example.com');
    await emailBox.getByRole('button', { name: 'Send it' }).click();
    await expect(page.getByText('On its way.')).toBeVisible();

    expect(await counted(page, sent)).toEqual([{ to: 'google', name: 'sign_up', params: { method: 'quiz_result' } }]);
    expect(await queuedForGoogle(page)).toEqual([]);

    expect(posted).toHaveLength(1);
    const body = posted[0];
    expect(Object.keys(body).sort()).toEqual(['attribution', 'bb_check', 'email', 'quiz', 'source']);
    expect(body).toMatchObject({ email: 'quiz.taker@example.com', source: 'quiz-result', bb_check: '' });

    // Exactly two things about the result, and both from short fixed lists.
    const quiz = body.quiz as { productSlug: string; firmness: string };
    expect(Object.keys(quiz).sort()).toEqual(['firmness', 'productSlug']);
    expect(QUIZ_FIRMNESS).toContain(quiz.firmness);
    // It is the bed the result screen shows, and one the server will accept.
    const match = quizMatch(quiz)!;
    expect(match).toBeTruthy();
    await expect(page.getByRole('heading', { name: match.productName, exact: true })).toBeVisible();

    // No bed name, no wording from the screen, and none of the answers.
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(match.productName);
    expect(raw).not.toMatch(/answers|headline|productName|sleep-position|discomfort/);
    // The arrival is this page and nothing about the result.
    expect(body.attribution).toMatchObject({ first: { landing: '/quiz' } });

    // The event says which form, never which bed or firmness.
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(quiz.productSlug);
    expect(lines[0]).not.toMatch(/Soft|Medium|Firm/);
  });

  test('from a visitor who opted out is not sent to Google', async ({ page, context }) => {
    await withGpc(context);
    const sent = await watch(page);
    await answerSignup(page, { ok: true, inserted: true });
    await open(page, '/sleep-guide');

    await submit(guideForm(page), 'private.person@example.com');
    await expect(page.getByRole('heading', { name: 'Check your inbox.' })).toBeVisible();

    expect(await counted(page, sent)).toEqual([{ to: 'skipped', name: 'sign_up', params: { method: 'sleep_guide' } }]);
  });

  test('never puts the address in an event', async ({ page }) => {
    const lines: string[] = [];
    page.on('console', (msg) => {
      if (msg.text().startsWith('[tracking preview]')) lines.push(msg.text());
    });
    const sent = await watch(page);
    await answerSignup(page, { ok: true, inserted: true });
    await open(page, '/sleep-guide');
    await submit(guideForm(page), 'do.not.leak@example.com');
    await expect(page.getByRole('heading', { name: 'Check your inbox.' })).toBeVisible();
    expect(await counted(page, sent)).toHaveLength(1);
    for (const line of lines) expect(line).not.toMatch(/do\.not\.leak|@/);
  });
});

// ── What is not a new signup counts nothing ─────────────────────────────────

test.describe('nothing is counted', () => {
  // The same thank-you each time: the visitor is never told they signed up before.
  const NOT_NEW: Array<{ what: string; answer: unknown }> = [
    { what: 'an address already on the list', answer: { ok: true, inserted: false } },
    { what: 'an answer that does not say (an older server)', answer: { ok: true } },
    { what: 'an answer that says it some other way', answer: { ok: true, inserted: 'true' } },
  ];

  for (const { what, answer } of NOT_NEW) {
    test(`for ${what}: sleep guide and footer forms`, async ({ page }) => {
      const sent = await watch(page);
      const posted = await answerSignup(page, answer);
      await open(page, '/sleep-guide');
      await submit(guideForm(page), 'already.here@example.com');
      await expect(page.getByRole('heading', { name: 'Check your inbox.' })).toBeVisible();
      expect(await counted(page, sent)).toEqual([]);

      await open(page, '/terms');
      await submit(footerForm(page), 'already.here@example.com');
      await expect(page.getByRole('contentinfo').getByRole('heading', { name: 'Check your inbox.' })).toBeVisible();
      expect(await counted(page, sent)).toEqual([]);
      expect(await queuedForGoogle(page)).toEqual([]);
      expect(posted).toHaveLength(2);
    });
  }

  test('for an address already on the list: quiz form', async ({ page }) => {
    const sent = await watch(page);
    await answerSignup(page, { ok: true, inserted: false });
    const emailBox = await takeQuiz(page);
    await emailBox.getByLabel('Email address').fill('asked.twice@example.com');
    await emailBox.getByRole('button', { name: 'Send it' }).click();
    await expect(page.getByText('On its way.')).toBeVisible();
    expect(await counted(page, sent)).toEqual([]);
    expect(await queuedForGoogle(page)).toEqual([]);
  });

  test('for the answer a test gets when it sets none (tests/helpers.ts)', async ({ page }) => {
    const sent = await watch(page);
    await open(page, '/sleep-guide');
    await submit(guideForm(page), 'canned.answer@example.com');
    await expect(page.getByRole('heading', { name: 'Check your inbox.' })).toBeVisible();
    expect(await counted(page, sent)).toEqual([]);
  });

  test('for a robot that fills the hidden box (real route)', async ({ page }) => {
    const sent = await watch(page);
    await useRealRoute(page);
    await open(page, '/sleep-guide');

    const form = guideForm(page);
    // People cannot see or reach this box. A robot that fills in every field ticks it.
    await form.locator('input[name="bb_check"]').evaluate((box: HTMLInputElement) => {
      box.checked = true;
    });
    const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/subscribe');
    await submit(form, 'robot@example.invalid');
    const response = await answered;

    // The real route answered, before it ever looked for a database.
    expect(response.request().postDataJSON()).toMatchObject({ bb_check: 'on' });
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ ok: true, inserted: false });

    await expect(page.getByRole('heading', { name: 'Check your inbox.' })).toBeVisible();
    expect(await counted(page, sent)).toEqual([]);
    expect(await queuedForGoogle(page)).toEqual([]);
  });

  test('for a robot on the quiz form (real route)', async ({ page }) => {
    const sent = await watch(page);
    await useRealRoute(page);
    const emailBox = await takeQuiz(page);
    await emailBox.locator('input[name="bb_check"]').evaluate((box: HTMLInputElement) => {
      box.checked = true;
    });
    const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/subscribe');
    await emailBox.getByLabel('Email address').fill('robot@example.invalid');
    await emailBox.getByRole('button', { name: 'Send it' }).click();
    expect(await (await answered).json()).toEqual({ ok: true, inserted: false });
    await expect(page.getByText('On its way.')).toBeVisible();
    expect(await counted(page, sent)).toEqual([]);
  });
});

// ── The real route on a server with no database ─────────────────────────────

test.describe('when the signup cannot be saved (real route, no database)', () => {
  // The server Playwright starts has the settings of this test run. With a
  // database in them these posts would be saved for real, so they do not run.
  test.skip(Boolean(process.env.DATABASE_URL), 'this server has a database; these tests are about one that has none');

  const SERVER_ERROR = 'Something on our end. Try again in a moment.';

  test('the sleep guide form shows its error and counts nothing', async ({ page }) => {
    const sent = await watch(page);
    await useRealRoute(page);
    await open(page, '/sleep-guide?utm_source=facebook&utm_medium=paid_social');

    const form = guideForm(page);
    const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/subscribe');
    await submit(form, 'nobody@example.invalid');
    const response = await answered;
    expect(response.status()).toBe(500);
    expect(await response.json()).toEqual({ ok: false, error: SERVER_ERROR });

    await expect(form.getByRole('alert')).toHaveText(SERVER_ERROR);
    await expect(form.getByLabel('Email')).toHaveAttribute('aria-invalid', 'true');
    // Still a form, so the visitor can try again. Not the thank-you.
    await expect(page.getByRole('heading', { name: 'Check your inbox.' })).toHaveCount(0);
    await expect(form.locator('button[type="submit"]')).toBeEnabled();
    expect(await counted(page, sent)).toEqual([]);
    expect(await queuedForGoogle(page)).toEqual([]);
  });

  test('the footer form shows its error and counts nothing', async ({ page }) => {
    const sent = await watch(page);
    await useRealRoute(page);
    await open(page, '/terms');
    const form = footerForm(page);
    await submit(form, 'nobody@example.invalid');
    await expect(form.getByRole('alert')).toHaveText(SERVER_ERROR);
    expect(await counted(page, sent)).toEqual([]);
  });

  test('the quiz form shows its error and counts nothing', async ({ page }) => {
    const sent = await watch(page);
    await useRealRoute(page);
    const emailBox = await takeQuiz(page);

    const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/subscribe');
    await emailBox.getByLabel('Email address').fill('nobody@example.invalid');
    await emailBox.getByRole('button', { name: 'Send it' }).click();
    expect((await answered).status()).toBe(500);

    await expect(emailBox.getByRole('alert')).toHaveText(SERVER_ERROR);
    await expect(page.getByText('On its way.')).toHaveCount(0);
    expect(await counted(page, sent)).toEqual([]);
    expect(await queuedForGoogle(page)).toEqual([]);
  });

  test('a request the route cannot read is refused politely, never with a crash', async ({ request }) => {
    const url = LOCAL + '/api/subscribe';
    const BAD_EMAIL = { ok: false, error: 'Please enter a valid email address.' };

    // Valid JSON of the wrong shape, an address that is not text, and no address at all.
    for (const data of ['null', '[]', '"just text"', '7', '{"email":5}', '{"email":{"a":1}}', '{"email":["a@b.co"]}', '{}']) {
      const res = await request.post(url, { headers: { 'content-type': 'application/json' }, data });
      expect(res.status(), data).toBe(400);
      expect(await res.json(), data).toEqual(BAD_EMAIL);
    }
    // Not JSON at all.
    const broken = await request.post(url, { headers: { 'content-type': 'text/plain' }, data: '{"email": "a@b.co"' });
    expect(broken.status()).toBe(400);
    expect(await broken.json()).toEqual(BAD_EMAIL);
    // An address far longer than any real one.
    const long = await request.post(url, { data: { email: `${'a'.repeat(300)}@example.invalid` } });
    expect(long.status()).toBe(400);

    // A good address reaches the save, which this server cannot do.
    const good = await request.post(url, {
      data: { email: 'nobody@example.invalid', source: 'not-one-of-ours', quiz: { productSlug: 'nod', firmness: 'Firm' }, attribution: 'nonsense' },
    });
    expect(good.status()).toBe(500);
    expect(await good.json()).toEqual({ ok: false, error: SERVER_ERROR });

    // The hidden box, in every form a robot might fill it.
    for (const bb_check of ['on', 'x', true, 1]) {
      const res = await request.post(url, { data: { email: 'robot@example.invalid', bb_check } });
      expect(res.status(), String(bb_check)).toBe(200);
      expect(await res.json(), String(bb_check)).toEqual({ ok: true, inserted: false });
    }
  });

  test('a form posted without JavaScript still lands on the thank-you page', async ({ request }) => {
    const url = LOCAL + '/api/subscribe';
    // Read where the answer points without going there (tests/helpers.ts).
    const landing = async (form: Record<string, string>) => {
      const res = await request.post(url, { form, maxRedirects: 0 });
      expect(res.status()).toBe(303);
      const to = new URL(res.headers().location, LOCAL);
      return to.pathname + to.search;
    };

    // A robot: the plain thank-you, as if it had worked.
    expect(await landing({ email: 'robot@example.invalid', source: 'sleep-guide-lp', bb_check: 'on' })).toBe('/sleep-guide/thanks');
    // A mistyped address, and no address.
    expect(await landing({ email: 'not-an-email', source: 'sleep-guide-lp' })).toBe('/sleep-guide/thanks?error=email');
    expect(await landing({ source: 'footer-newsletter' })).toBe('/sleep-guide/thanks?error=email');
    // A good address, on a server that cannot save it.
    expect(await landing({ email: 'nobody@example.invalid', source: 'sleep-guide-lp' })).toBe('/sleep-guide/thanks?error=server');
  });
});

// ── Which form a signup came from (lib/signup-shapes.ts) ────────────────────

test.describe('the form a signup came from', () => {
  test('each of our forms has its own name in reports', () => {
    expect(SIGNUP_SOURCES).toEqual(['sleep-guide-lp', 'footer-newsletter', 'quiz-result']);
    expect(SIGNUP_SOURCES.map(signupMethod)).toEqual(['sleep_guide', 'newsletter', 'quiz_result']);
    for (const source of SIGNUP_SOURCES) expect(signupSource(source)).toBe(source);
  });

  test('anything else is saved as "unknown" and has no name in reports', () => {
    const NOT_OURS: unknown[] = [
      undefined,
      null,
      '',
      'unknown',
      'sleep-guide',
      'Sleep-Guide-LP',
      ' sleep-guide-lp',
      'sleep-guide-lp\n',
      'footer',
      '<script>alert(1)</script>',
      "'; drop table subscribes; --",
      'x'.repeat(5000),
      // Names every object has. A lookup that forgot about them would let these through.
      'constructor',
      'toString',
      '__proto__',
      'hasOwnProperty',
      7,
      true,
      {},
      ['sleep-guide-lp'],
    ];
    for (const raw of NOT_OURS) {
      expect(signupSource(raw), String(raw).slice(0, 40)).toBe('unknown');
      expect(signupMethod(raw), String(raw).slice(0, 40)).toBeUndefined();
    }
  });
});

// ── Reading the request (lib/lead-shapes.ts) ────────────────────────────────

test.describe('reading a signup request', () => {
  test('the hidden box counts as filled for anything but empty', () => {
    for (const filled of ['on', 'x', ' y ', true, 1, 0, {}, []]) expect(honeypotTripped(filled), String(filled)).toBe(true);
    for (const empty of [undefined, null, '', '   ', false]) expect(honeypotTripped(empty), String(empty)).toBe(false);
  });

  test('the address is trimmed and lower-cased, and must look like one', () => {
    expect(signupEmail('  New.Person@Example.COM ')).toBe('new.person@example.com');
    expect(signupEmail(`${'a'.repeat(242)}@example.com`)).toHaveLength(254);
    for (const bad of [undefined, null, '', '   ', 'no-at-sign', 'two words@example.com', 'a@b', 5, {}, ['a@b.co'], `${'a'.repeat(243)}@example.com`]) {
      expect(signupEmail(bad), String(bad).slice(0, 40)).toBeUndefined();
    }
  });

  test('an ad tag is kept as short plain text or not at all', () => {
    expect(cleanTag('facebook')).toBe('facebook');
    expect(cleanTag('  spring sale  ')).toBe('spring sale');
    // Control characters are taken out, not turned into spaces.
    expect(cleanTag('spr\u0000ing\r\n\tsale\u007f')).toBe('springsale');
    expect(cleanTag('x'.repeat(500))).toHaveLength(200);
    for (const nothing of [undefined, null, '', '   ', '\u0000\n', 7, true, {}, ['facebook']]) {
      expect(cleanTag(nothing), String(nothing)).toBeNull();
    }
  });

  test('the tags the form sent are saved, cleaned', () => {
    expect(signupTags({ utm_source: ' facebook ', utm_medium: 'paid_social', utm_campaign: `spring\n${'x'.repeat(300)}` })).toEqual({
      utm_source: 'facebook',
      utm_medium: 'paid_social',
      utm_campaign: `spring${'x'.repeat(194)}`,
    });
    // Anything that is not text is dropped, not turned into text.
    expect(signupTags({ utm_source: ['a'], utm_medium: { toString: () => 'cpc' }, utm_campaign: 5 })).toEqual({
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
    });
  });

  test('with no tags from the form, they come from the arrival the signup is credited to', () => {
    const ad = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'brand', landing: '/', at: '2026-06-01T10:00:00.000Z' };
    expect(signupTags({}, ad)).toEqual({ utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'brand' });
    expect(signupTags({ utm_source: '', utm_medium: '  ', utm_campaign: 7 }, ad)).toEqual({
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'brand',
    });
    // An arrival with no tags (a search, a link on another site) leaves them empty.
    expect(signupTags({}, { referrer: 'https://www.google.com/', landing: '/' })).toEqual({ utm_source: null, utm_medium: null, utm_campaign: null });
    expect(signupTags({})).toEqual({ utm_source: null, utm_medium: null, utm_campaign: null });
  });

  test('tags from the form and from the arrival are never mixed', () => {
    const ad = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'brand' };
    expect(signupTags({ utm_source: 'instagram' }, ad)).toEqual({ utm_source: 'instagram', utm_medium: null, utm_campaign: null });
    expect(signupTags({ utm_campaign: 'mailer' }, ad)).toEqual({ utm_source: null, utm_medium: null, utm_campaign: 'mailer' });
  });

  test('the credited arrival is the latest ad or link, past a later direct visit and our own email', () => {
    const ctx = contextFrom({
      ...VISITOR,
      attribution: {
        path: [
          { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'brand', landing: '/', at: '2026-06-01T10:00:00.000Z' },
          { utm_source: 'busby', utm_medium: 'email', utm_campaign: 'reminder', landing: '/sleep-guide', at: '2026-06-03T10:00:00.000Z', owned: true },
        ],
      },
    });
    expect(signupTags({}, ctx.credited)).toEqual({ utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'brand' });
  });
});

// ── The quiz result behind a signup ─────────────────────────────────────────

test.describe('the quiz result a signup names', () => {
  const QUIZ_BEDS = ['nod', 'slumber', 'dream', 'studio-10', 'studio-12', 'studio-hybrid', 'studio-hybrid-firm'];

  test('every bed the quiz can recommend is accepted, with its name and line from our own product list', () => {
    for (const productSlug of QUIZ_BEDS) {
      const product = getProductBySlug(productSlug)!;
      for (const firmness of QUIZ_FIRMNESS) {
        expect(quizMatch({ productSlug, firmness }), `${productSlug} ${firmness}`).toEqual({
          productSlug,
          productName: product.name,
          firmness,
          headline: product.tagline,
        });
      }
    }
    expect(quizMatch({ productSlug: 'nod', firmness: 'Firm' })).toEqual({
      productSlug: 'nod',
      productName: 'Busby Nod',
      firmness: 'Firm',
      headline: 'Dependable comfort, night after night',
    });
  });

  test('wording sent with the request is never used', () => {
    const match = quizMatch({
      productSlug: 'dream',
      firmness: 'Soft',
      productName: 'Free money at http://evil.example',
      headline: 'Click here: http://evil.example',
      name: 'x',
      tagline: 'y',
    });
    expect(match).toEqual({
      productSlug: 'dream',
      productName: getProductBySlug('dream')!.name,
      firmness: 'Soft',
      headline: getProductBySlug('dream')!.tagline,
    });
    expect(JSON.stringify(match)).not.toContain('evil');
  });

  test('a bed the quiz cannot recommend is not a quiz result', () => {
    const NOT_QUIZ_BEDS = [
      // Real products, but never a quiz result.
      'mattress-topper',
      'mattress-encasement',
      'bedtech-btx4-adjustable-base',
      'studio-go',
      'insatiable',
      'doze',
      'nest',
      // Not products.
      '',
      'NOD',
      ' nod',
      'nod ',
      'nod?firmness=Firm',
      '../admin',
      'http://evil.example',
      'constructor',
      'toString',
      '__proto__',
    ];
    for (const productSlug of NOT_QUIZ_BEDS) {
      expect(quizMatch({ productSlug, firmness: 'Medium' }), productSlug).toBeUndefined();
    }
  });

  test('a firmness outside Soft, Medium and Firm is not a quiz result', () => {
    for (const firmness of ['', 'soft', 'FIRM', 'Plush', 'Extra Firm', ' Firm', 'Firm\n', 'Medium&x=1', 'constructor', 0, null, undefined, ['Firm']]) {
      expect(quizMatch({ productSlug: 'nod', firmness }), String(firmness)).toBeUndefined();
    }
  });

  test('anything that is not a bed and a firmness is not a quiz result', () => {
    for (const raw of [undefined, null, '', 'nod', 7, true, [], ['nod', 'Firm'], {}, { productSlug: 'nod' }, { firmness: 'Firm' }, { productSlug: ['nod'], firmness: 'Firm' }, { productSlug: { toString: () => 'nod' }, firmness: 'Firm' }]) {
      expect(quizMatch(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });
});

// ── Telling Meta about a signup ─────────────────────────────────────────────

test.describe('the "Lead" sent to Meta for a signup', () => {
  const on = { switchedOn: true, metaReady: true, method: 'sleep_guide' as const };

  test('is sent for a visitor who may be tracked, from the sleep guide and the footer', () => {
    const ctx = contextFrom(VISITOR);
    expect(ctx.sendable).toBe(true);
    expect(leadDecision({ ...on, ctx })).toEqual({ action: 'send' });
    expect(leadDecision({ ...on, method: 'newsletter', ctx })).toEqual({ action: 'send' });
  });

  test('is off until the owner switches it on, and needs Meta set up', () => {
    const ctx = contextFrom(VISITOR);
    expect(leadDecision({ ...on, switchedOn: false, ctx })).toEqual({ action: 'none' });
    expect(leadDecision({ ...on, metaReady: false, ctx })).toEqual({ action: 'none' });
  });

  test('is never sent for a quiz signup, or for a signup from none of our forms', () => {
    const ctx = contextFrom(VISITOR);
    expect(leadDecision({ ...on, method: 'quiz_result', ctx })).toEqual({ action: 'none' });
    expect(leadDecision({ ...on, method: signupMethod('quiz-result'), ctx })).toEqual({ action: 'none' });
    expect(leadDecision({ ...on, method: signupMethod('not-one-of-ours'), ctx })).toEqual({ action: 'none' });
    expect(leadDecision({ ...on, method: undefined, ctx })).toEqual({ action: 'none' });
  });

  test('is written down as skipped, with the reason, for a visitor who must not be reported', () => {
    const gpc = contextFrom({ ...VISITOR, secGpc: '1' });
    const optOutCookie = contextFrom({ ...VISITOR, cookie: 'bb_optout=1' });
    const europe = contextFrom({ ...VISITOR, country: 'DE', region: 'BE' });
    for (const ctx of [gpc, optOutCookie, europe]) {
      expect(leadDecision({ ...on, ctx })).toEqual({ action: 'skip', reason: 'opted_out' });
    }
    expect(leadDecision({ ...on, ctx: contextFrom({ ...VISITOR, cookie: 'bb_internal=1' }) })).toEqual({ action: 'skip', reason: 'internal' });
    expect(leadDecision({ ...on, ctx: contextFrom({ ...VISITOR, userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)' }) })).toEqual({ action: 'skip', reason: 'bot' });
    expect(leadDecision({ ...on, ctx: contextFrom({ ...VISITOR, userAgent: null }) })).toEqual({ action: 'skip', reason: 'bot' });
    // Posted by another site's page, or by a script that says so.
    expect(leadDecision({ ...on, ctx: contextFrom({ ...VISITOR, secFetchSite: 'cross-site', origin: 'https://evil.example' }) })).toEqual({
      action: 'skip',
      reason: 'cross_site',
    });
    // Opting out comes first: it is the visitor's own choice, and the one worth counting.
    expect(leadDecision({ ...on, ctx: contextFrom({ ...VISITOR, secGpc: '1', cookie: 'bb_internal=1', userAgent: null }) })).toEqual({
      action: 'skip',
      reason: 'opted_out',
    });
    // Each reason is one plain word, which is all the log of sends keeps.
    for (const reason of ['opted_out', 'internal', 'bot', 'cross_site']) expect(reason).toMatch(/^[A-Za-z0-9_-]{1,60}$/);
  });

  test('does nothing at all off the live site: no send, and nothing written down', () => {
    const preview = contextFrom({ ...VISITOR, production: false });
    const vercelAddress = contextFrom({ ...VISITOR, host: 'busby-abc123.vercel.app', ownOrigin: 'https://busby-abc123.vercel.app' });
    for (const ctx of [preview, vercelAddress]) {
      expect(ctx.live).toBe(false);
      expect(leadDecision({ ...on, ctx })).toEqual({ action: 'none' });
      // Even for a visitor who would otherwise be written down as skipped.
      expect(leadDecision({ ...on, ctx: { ...ctx, optedOut: true, internal: true, bot: true, sameOrigin: false } })).toEqual({ action: 'none' });
    }
  });

  test('only ever sends when the context says the visitor is sendable', () => {
    const ctx = contextFrom(VISITOR);
    expect(leadDecision({ ...on, ctx: { ...ctx, sendable: false } })).toEqual({ action: 'none' });
  });

  test('carries the address as a hash, the page without its query, and which form: nothing else', () => {
    const ctx = contextFrom(VISITOR);
    const event = leadEvent({ id: 41, email: 'new.person@example.com', method: 'sleep_guide', ctx });
    expect(leadRef(41)).toBe('signup-41');
    expect(event).toEqual({
      name: 'Lead',
      eventId: 'signup-41',
      sourceUrl: 'https://www.mybusby.com/sleep-guide',
      visitor: ctx.meta,
      contact: { em: [sha256('new.person@example.com')] },
      customData: { content_name: 'sleep_guide' },
    });

    // As it goes to Meta.
    const body = metaEventBody(event, VISITOR.nowMs) as { data: Array<Record<string, unknown>> };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toEqual({
      event_name: 'Lead',
      event_time: VISITOR.nowMs! / 1000,
      event_id: 'signup-41',
      action_source: 'website',
      event_source_url: 'https://www.mybusby.com/sleep-guide',
      user_data: {
        em: [sha256('new.person@example.com')],
        fbp: 'fb.1.1767000000000.1234567890',
        client_ip_address: '203.0.113.9',
        client_user_agent: VISITOR.userAgent,
      },
      custom_data: { content_name: 'sleep_guide' },
    });
    const raw = JSON.stringify(body);
    expect(raw).not.toContain('new.person');
    expect(raw).not.toContain('@');
    expect(raw).not.toContain('utm_');
    expect(raw).not.toContain('typed');
  });

  test('hashes the address the way Meta matches it: trimmed and lower case', () => {
    const ctx = contextFrom(VISITOR);
    const event = leadEvent({ id: 7, email: '  New.Person@Example.com ', method: 'newsletter', ctx });
    expect(event.contact).toEqual({ em: [sha256('new.person@example.com')] });
    expect(event.customData).toEqual({ content_name: 'newsletter' });
    expect(event.eventId).toBe('signup-7');
  });
});
