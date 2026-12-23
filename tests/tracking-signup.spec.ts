import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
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
  type SignupBody,
} from '../lib/lead-shapes';
import { insertContext, selectContext } from '../lib/marketing-queries';
import { sha256 } from '../lib/order-events';
import { isPlainEmail, tidyEmail } from '../lib/plain-email';
import { QUIZ_HEADLINES } from '../lib/quiz-headlines';
import { QUIZ_HEADLINES as QUIZ_HEADLINES_OF_THE_QUIZ, calculateResult, quizQuestions, type QuizAnswers } from '../lib/quiz-logic';
import { contextFrom, contextRowFrom, type RequestFacts } from '../lib/request-shapes';
import { recordSkipWith, sendOnceWith } from '../lib/send-steps';
import { metaEventBody, type MetaEventInput } from '../lib/server-event-shapes';
import { claimWelcome, insertSubscribe } from '../lib/signup-queries';
import { SIGNUP_SOURCES, signupMethod, signupSource } from '../lib/signup-shapes';
import { reportSignupWith, signupWith, type SignupSteps } from '../lib/signup-steps';
import { test, expect, watch, hydrated, withGpc, LOCAL, type Sent } from './helpers';
import { makeTestDb, type TestDb } from './pg';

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
 * - the server uses nothing from the request as it stands (lib/lead-shapes.ts);
 * - a signup that IS saved gets the right answer, the right email, its origin
 *   saved next to it and, if switched on, one report to Meta (lib/signup-steps.ts);
 * - nobody can have the site write to one inbox over and over: the guide goes
 *   out once per inbox, and the quiz's match at most three times a day.
 *
 * The browser tests answer the signup post themselves unless they say "real
 * route". The real route runs on the test server, which has no database, so it
 * can save nothing and email nobody. What happens when a signup is saved is
 * tested at the end of this file, where the route's own steps run against a
 * real database inside the test.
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

/**
 * One inbox, victim@gmail.com, written so that a check for "something@something"
 * is content and a count by address sees a new one each time.
 */
const WRAPPED_ADDRESSES = [
  'a1<victim@gmail.com>',
  'a2<victim@gmail.com>',
  '<victim@gmail.com>',
  '"victim"@gmail.com',
  '(a)victim@gmail.com',
  'victim(a)@gmail.com',
  'victim@gmail.com(a)',
  'victim@gmail.com.',
  'victim@[gmail.com]',
  'x@example.com,victim@gmail.com',
  'x@example.com;victim@gmail.com',
  'mailto:victim@gmail.com',
  'vic\\tim@gmail.com',
  // Double-width letters, a full stop from another alphabet, an invisible hyphen.
  'victim@\uff47mail.com',
  'victim@gmail.com\u3002',
  'victim@gm\u00adail.com',
  // "victim" in the form email uses for other alphabets.
  '=?utf-8?q?victim?=@gmail.com',
];

/**
 * One good address as it can arrive without its owner seeing anything wrong:
 * copied from a message or a contact card with an unseen mark at an end.
 */
const UNSEEN_AROUND = [
  '\u200bann@example.com',
  '\u202aann@example.com\u202c',
  'ann@example.com\u200e',
  '\ufeff\u2068 Ann@Example.com\u2069\u200b\n',
  '\u00a0ann@example.com\u00ad',
];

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
      // Tidied before it is sent, which includes lower case (lib/plain-email.ts).
      email: 'new.person@example.com',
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
    // An address holding an invisible or broken character: refused here, not at the save.
    for (const email of ['a@b.co\u0000', 'a\u0007b@example.invalid', 'a\ud83d@example.invalid']) {
      const res = await request.post(url, { data: { email } });
      expect(res.status(), JSON.stringify(email)).toBe(400);
      expect(await res.json(), JSON.stringify(email)).toEqual(BAD_EMAIL);
    }

    // An address with a name around it.
    const wrapped = await request.post(url, { data: { email: 'a1<victim@example.invalid>', source: 'quiz-result', quiz: { productSlug: 'nod', firmness: 'Firm' } } });
    expect(wrapped.status()).toBe(400);
    expect(await wrapped.json()).toEqual(BAD_EMAIL);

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
    // An address with a name around it.
    expect(await landing({ email: 'a1<victim@example.invalid>', source: 'sleep-guide-lp' })).toBe('/sleep-guide/thanks?error=email');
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

  test('an address with anything around it is not taken: each spelling would pass the limits per inbox as a new one', () => {
    for (const wrapped of WRAPPED_ADDRESSES) {
      expect(signupEmail(wrapped), wrapped).toBeUndefined();
      expect(isPlainEmail(wrapped), wrapped).toBe(false);
    }
    // Spaces at either end are only spaces, as before.
    expect(signupEmail(' victim@gmail.com ')).toBe('victim@gmail.com');
    // Every sign a real address uses still passes.
    for (const real of [
      'victim@gmail.com',
      'v.ictim+quiz@gmail.com',
      "sean.o'brien@example.com",
      'first_last-2@mail.sub-domain.example.co.uk',
      '6305550142@example.com',
      'sales&service/elmhurst=1@example.com',
      'x@y.co',
      // A name in another alphabet, the way a browser hands it over.
      'info@xn--mnchen-3ya.de',
      'a@1and1.com',
      `a@${'b'.repeat(63)}.com`,
    ]) {
      expect(signupEmail(real), real).toBe(real);
    }
    // Not a domain a mail server could be found under.
    for (const bad of ['a@b', 'a@.com', 'a@b..com', 'a@-b.com', 'a@b-.com', `a@${'b'.repeat(64)}.com`, 'a@b@c.com']) {
      expect(signupEmail(bad), bad).toBeUndefined();
    }
  });

  test('an address that looks right on the screen is taken, whatever came along with it unseen', () => {
    for (const sent of UNSEEN_AROUND) expect(signupEmail(sent), JSON.stringify(sent)).toBe('ann@example.com');
    // A phone turns a typed apostrophe into a curly one.
    expect(signupEmail('Mary.O\u2019Neil@example.com')).toBe("mary.o'neil@example.com");
    expect(signupEmail('mary.o\u2018neil@example.com')).toBe("mary.o'neil@example.com");
    // Only the ends are cleared. Inside, the same marks would be one more way to respell an inbox.
    for (const inside of ['an\u200bn@example.com', 'ann\u200b@example.com', 'ann@\u200eexample.com', 'ann@exam\u2060ple.com', 'ann@example\u00ad.com']) {
      expect(signupEmail(inside), JSON.stringify(inside)).toBeUndefined();
    }
    // Clearing the ends opens no way in for an address with text around it, and curly quotes are not plain letters.
    for (const wrapped of [...WRAPPED_ADDRESSES.map((a) => `\u200b${a}\u200b`), '\u2018ann@example.com\u2019', '\u201cann\u201d@example.com', 'ann@o\u2019neil.com']) {
      expect(signupEmail(wrapped), JSON.stringify(wrapped)).toBeUndefined();
    }
    // Nothing but unseen marks is no address, and a tidied address stays as it is.
    for (const nothing of ['\u200b', ' \u200e\u202c ', '']) expect(tidyEmail(nothing), JSON.stringify(nothing)).toBe('');
    expect(tidyEmail(tidyEmail(UNSEEN_AROUND[3]))).toBe('ann@example.com');
  });

  test('a request holding nothing but unseen marks does not keep the server busy', () => {
    const started = Date.now();
    expect(signupEmail(`a${'\u200b'.repeat(500_000)}a@example.com`)).toBeUndefined();
    expect(signupEmail(`${' '.repeat(500_000)}ann@example.com${'\u200b'.repeat(500_000)}`)).toBe('ann@example.com');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('an address holding an invisible or broken character is not an address', () => {
    // An invisible control character, anywhere. Only a script sends one.
    for (const bad of ['a@b.co\u0000', '\u0000a@b.co', 'a\u0000b@example.com', 'a\u0007@example.com', 'a@exa\u001bmple.com', 'a@b.co\u007f']) {
      expect(signupEmail(bad), JSON.stringify(bad)).toBeUndefined();
    }
    // Half of a two-part character, without its other half.
    for (const bad of ['a\ud83d@example.com', 'a@exam\ude00ple.com', 'a@example.com\ud83d']) {
      expect(signupEmail(bad), JSON.stringify(bad)).toBeUndefined();
    }
    // Asked twice, the answer is the same (the check keeps no memory between calls).
    expect(signupEmail('a@b.co\u0000')).toBeUndefined();
    expect(signupEmail('fine@example.com')).toBe('fine@example.com');
    expect(signupEmail('a@b.co\u0000')).toBeUndefined();
    // A line break at the end is only space around the address, as before.
    expect(signupEmail('fine@example.com\r\n')).toBe('fine@example.com');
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

  test('an ad tag never ends in, or holds, half a character', () => {
    const EMOJI = '\u{1F600}';
    expect(EMOJI).toHaveLength(2);
    // Half of a two-part character with no other half: the database refuses to store one.
    const hasHalf = (text: string | null) => /[\uD800-\uDFFF]/u.test(text ?? '');

    // The cut at 200 lands in the middle of the emoji: the half it would leave is dropped.
    const cutInside = cleanTag('x'.repeat(199) + EMOJI + 'tail');
    expect(cutInside).toBe('x'.repeat(199));
    // One place earlier the emoji fits, and is kept whole.
    const fits = cleanTag('x'.repeat(198) + EMOJI + 'tail');
    expect(fits).toBe('x'.repeat(198) + EMOJI);
    expect(fits).toHaveLength(200);
    // A space left at the end by that drop goes too.
    expect(cleanTag(`${'x'.repeat(198)} ${EMOJI}`)).toBe('x'.repeat(198));
    // A tag of nothing but emoji is cut between two of them.
    expect(cleanTag(EMOJI.repeat(150))).toBe(EMOJI.repeat(100));
    expect(cleanTag('y' + EMOJI.repeat(150))).toBe('y' + EMOJI.repeat(99));

    // A stray half sent on purpose is taken out wherever it is. Whole emoji stay.
    expect(cleanTag(`spring\ud83d sale ${EMOJI}\ude00`)).toBe(`spring sale ${EMOJI}`);
    expect(cleanTag('\ude00spring\ud83d')).toBe('spring');
    expect(cleanTag('\ud83d')).toBeNull();
    expect(cleanTag(' \ud83d\ud83d ')).toBeNull();

    for (const tag of [cutInside, fits, cleanTag(EMOJI.repeat(150)), cleanTag('y' + EMOJI.repeat(150)), cleanTag(`a\ud83db${EMOJI}`)]) {
      expect(hasHalf(tag), JSON.stringify(tag)).toBe(false);
    }
    // The same holds for tags taken from the arrival the signup is credited to.
    const tags = signupTags({}, { utm_source: 'facebook', utm_campaign: 'x'.repeat(199) + EMOJI + 'tail' });
    expect(tags).toEqual({ utm_source: 'facebook', utm_medium: null, utm_campaign: 'x'.repeat(199) });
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

  test('every bed the quiz can recommend is accepted, with its name from our product list and a line of our own', () => {
    const lines = new Set<string>();
    for (const productSlug of QUIZ_BEDS) {
      const product = getProductBySlug(productSlug)!;
      for (const firmness of QUIZ_FIRMNESS) {
        const match = quizMatch({ productSlug, firmness })!;
        expect(match, `${productSlug} ${firmness}`).toBeTruthy();
        expect({ ...match, headline: '' }, `${productSlug} ${firmness}`).toEqual({ productSlug, productName: product.name, firmness, headline: '' });
        // A short line of plain words: no address, no link.
        expect(match.headline, productSlug).toMatch(/^[A-Za-z][A-Za-z, ]{9,59}$/);
        lines.add(match.headline);
      }
    }
    // One line per bed, the same for each firmness.
    expect(lines.size).toBe(QUIZ_BEDS.length);
    expect(quizMatch({ productSlug: 'nod', firmness: 'Firm' })).toEqual({
      productSlug: 'nod',
      productName: 'Busby Nod',
      firmness: 'Firm',
      headline: 'Simple Comfort, Exceptional Value',
    });
    // The line goes with the bed, not with the shop's one-line description of
    // it, which names a feel of its own ("medium feel" under "Recommended firmness: Soft").
    expect(quizMatch({ productSlug: 'studio-hybrid', firmness: 'Soft' })!.headline).toBe('Balanced Hybrid Comfort');
  });

  test('the email says what the result screen said, whatever the answers were', () => {
    // Every way the quiz can be answered: one choice per question.
    let everyAnswerSet: QuizAnswers[] = [{}];
    for (const question of quizQuestions) {
      everyAnswerSet = everyAnswerSet.flatMap((soFar) => question.options.map((option) => ({ ...soFar, [question.id]: option.id })));
    }
    expect(everyAnswerSet.length).toBeGreaterThan(1000);
    // And the quiz left half done, or not answered at all.
    everyAnswerSet.push({}, { collection: 'studio' }, { 'firmness-pref': 'firm', collection: 'studio' });

    const differs: string[] = [];
    const bedsSeen = new Set<string>();
    for (const answers of everyAnswerSet) {
      const screen = calculateResult(answers);
      bedsSeen.add(screen.product);
      // What the form sends for this result, and what the server makes of it.
      const email = quizMatch({ productSlug: screen.product, firmness: screen.recommendedFirmness });
      if (!email || email.headline !== screen.headline || email.firmness !== screen.recommendedFirmness || email.productSlug !== screen.product) {
        differs.push(`${screen.product} ${screen.recommendedFirmness}: screen "${screen.headline}", email "${email?.headline}"`);
      }
    }
    expect([...new Set(differs)]).toEqual([]);
    // Every bed the quiz can recommend came up, so every line was compared.
    expect([...bedsSeen].sort()).toEqual([...QUIZ_BEDS].sort());
  });

  test('there is one copy of those lines, in a file that loads nothing: the quiz and the email both read it', () => {
    // A line for each bed the quiz can recommend, no more and no fewer.
    expect(Object.keys(QUIZ_HEADLINES).sort()).toEqual([...QUIZ_BEDS].sort());
    for (const [productSlug, line] of Object.entries(QUIZ_HEADLINES)) {
      expect(quizMatch({ productSlug, firmness: 'Medium' })!.headline, productSlug).toBe(line);
    }
    // The quiz passes on that very list, not one of its own.
    expect(QUIZ_HEADLINES_OF_THE_QUIZ).toBe(QUIZ_HEADLINES);

    // Each line is written down once, in the list's own file. The quiz's file
    // and the file that reads a signup hold none of them.
    const source = (file: string) => readFileSync(path.join(__dirname, '..', file), 'utf8');
    const list = source('lib/quiz-headlines.ts');
    const quiz = source('lib/quiz-logic.ts');
    const reader = source('lib/lead-shapes.ts');
    for (const line of Object.values(QUIZ_HEADLINES)) {
      expect(list.split(line), line).toHaveLength(2);
      expect(quiz, line).not.toContain(line);
      expect(reader, line).not.toContain(line);
    }

    // The route that takes a signup loads the lines and nothing of the quiz
    // (its questions, its scoring, the drawings on its answers): the list's
    // file brings in no other file when it runs, and the reader takes the list
    // from there and only a type from the quiz.
    const loaded = (text: string) => [...text.matchAll(/^import (?!type )[^;]*? from '([^']+)';/gm)].map((found) => found[1]);
    expect(loaded("import { a, type B } from './x';\nimport type { C } from './y';\nimport {\n  d,\n} from './z';")).toEqual(['./x', './z']);
    expect(loaded(list)).toEqual([]);
    expect(loaded(reader)).toContain('./quiz-headlines');
    expect(loaded(reader)).not.toContain('./quiz-logic');
    expect(loaded(quiz)).toContain('./quiz-headlines');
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
      headline: 'Cool, Comfortable Sleep Awaits',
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

  test('a signup made on the senior page reaches Meta with the front page as its address, never that page', () => {
    // The newsletter box in the footer is on /senior-booking too, a page for
    // guests 65 and older. A hashed email must never travel with that address.
    for (const page of ['/senior-booking', '/senior-booking/', '/Senior-Booking', '/SENIOR-BOOKING/']) {
      const ctx = contextFrom({ ...VISITOR, referer: `https://www.mybusby.com${page}?fbclid=IwAR0clickFromTheAd` });
      // The request really does say that page, and the signup really is sent.
      expect(ctx.pageUrl, page).toBe(`https://www.mybusby.com${page}`);
      expect(leadDecision({ ...on, method: 'newsletter', ctx }), page).toEqual({ action: 'send' });

      const event = leadEvent({ id: 65, email: 'guest@example.com', method: 'newsletter', ctx });
      const body = metaEventBody(event, VISITOR.nowMs) as { data: Array<Record<string, unknown>> };
      expect(body.data[0], page).toMatchObject({
        event_name: 'Lead',
        event_id: 'signup-65',
        event_source_url: 'https://www.mybusby.com',
        user_data: { em: [sha256('guest@example.com')], fbp: 'fb.1.1767000000000.1234567890' },
        custom_data: { content_name: 'newsletter' },
      });
      // Nowhere in what goes to Meta, in any spelling.
      expect(JSON.stringify(body), page).not.toMatch(/senior/i);
    }
  });

  test('hashes the address the way Meta matches it: trimmed and lower case', () => {
    const ctx = contextFrom(VISITOR);
    const event = leadEvent({ id: 7, email: '  New.Person@Example.com ', method: 'newsletter', ctx });
    expect(event.contact).toEqual({ em: [sha256('new.person@example.com')] });
    expect(event.customData).toEqual({ content_name: 'newsletter' });
    expect(event.eventId).toBe('signup-7');
  });
});

// ── A whole signup, run against a real database (lib/signup-steps.ts) ───────

test.describe('a signup that is saved', () => {
  // The steps below are the ones app/api/subscribe/route.ts runs. The route
  // hands them the live database, the email sender and Meta's sender. Here they
  // get a real Postgres inside the test, a list that stands in for the outbox,
  // and a list that stands in for Meta. Nothing leaves the test.
  //
  // One database for these tests, and the tests in order: each starts from empty tables.
  test.describe.configure({ mode: 'default' });

  let db: TestDb;
  test.beforeAll(async () => {
    db = await makeTestDb();
  });
  test.afterAll(async () => {
    await db.close();
  });
  test.beforeEach(async () => {
    await db.exec('truncate subscribes, welcomed_emails, tracking_context, tracking_sends restart identity');
  });

  /** How many "your match" emails one inbox may be sent in a day (lib/rate-limit.ts `quizEmail`). */
  const QUIZ_EMAILS_A_DAY = 3;

  type Email =
    | { to: string; kind: 'guide' }
    | { to: string; kind: 'match'; productSlug: string; productName: string; firmness: string; headline: string };

  /** The ad that brought the visitor, as the form sends it (lib/attribution.ts `readAttribution`). */
  const AD = {
    utm_source: 'facebook',
    utm_medium: 'paid_social',
    utm_campaign: 'spring_sale',
    fbclid: 'IwAR0clickFromTheAd',
    landing: '/sleep-guide',
    at: '2026-06-10T14:50:00.000Z',
  };
  const FROM_AD = { first: AD, last: AD, path: [AD] };

  /**
   * Everything a signup touches, for one test. `visitor` changes who is asking,
   * `switchedOn` is the owner's TRACK_SIGNUP_LEADS switch, and `broken` swaps a
   * step for one that fails.
   */
  function desk(o: { visitor?: Partial<RequestFacts>; switchedOn?: boolean; metaReady?: boolean; limit?: { allowed: boolean; resetSec: number }; broken?: Partial<SignupSteps> } = {}) {
    const outbox: Email[] = [];
    const toMeta: MetaEventInput[] = [];
    const waiting: Array<() => Promise<void>> = [];
    let limitChecks = 0;
    // Each inbox the quiz's email limit was asked about, in order, as it was named.
    const matchAsks: string[] = [];

    const steps: SignupSteps = {
      rateLimit: async () => {
        limitChecks += 1;
        return o.limit ?? { allowed: true, resetSec: 600 };
      },
      context: (body) => contextFrom({ ...VISITOR, ...o.visitor, attribution: body.attribution }),
      // The site's own two statements (lib/signup-queries.ts). lib/db.ts hands
      // them the live connection; here they get the database inside the test.
      insert: (row) => insertSubscribe(db.q, row),
      claimWelcome: (emailCanonical) => claimWelcome(db.q, emailCanonical),
      // The limit on the quiz's email, counted the way lib/rate-limit.ts counts
      // its `quizEmail` bucket: every asking adds one for the inbox named, and
      // the first three of a day are let through. One desk is one day.
      quizEmailAllowed: async (emailCanonical) => {
        matchAsks.push(emailCanonical);
        return matchAsks.filter((inbox) => inbox === emailCanonical).length <= QUIZ_EMAILS_A_DAY;
      },
      sendQuizMatch: async ({ email, ...match }) => {
        outbox.push({ to: email, kind: 'match', ...match });
      },
      sendGuide: async (email) => {
        outbox.push({ to: email, kind: 'guide' });
      },
      later: (work) => {
        waiting.push(work);
      },
      // The site's own row builder and its own insert, and its own log of
      // sends. (On the site these three also refuse to write anywhere but the
      // live site. That rule is theirs, and is tested with them.)
      saveContext: (kind, ref, ctx) => insertContext(db.q, contextRowFrom(kind, ref, ctx)),
      report: (signup) =>
        reportSignupWith(
          {
            switchedOn: () => o.switchedOn ?? true,
            metaReady: () => o.metaReady ?? true,
            recordSkip: (key, reason) => recordSkipWith(db.q, key, reason),
            sendOnce: (key, send) => sendOnceWith(db.q, key, send),
            sendMeta: async (event) => {
              toMeta.push(event);
              return { ok: true, status: 200 };
            },
          },
          signup
        ),
      ...o.broken,
    };

    return {
      steps,
      outbox,
      toMeta,
      matchAsks,
      limitChecks: () => limitChecks,
      waiting: () => waiting.length,
      /** Run what was lined up for after the answer, as the server does once the customer has theirs. */
      afterAnswer: async () => {
        for (const work of waiting.splice(0)) await work();
      },
    };
  }

  const json = (body: SignupBody) => ({ body, formPost: false });
  const NEW = { kind: 'json', status: 200, body: { ok: true, inserted: true } };
  const NOT_NEW = { kind: 'json', status: 200, body: { ok: true, inserted: false } };

  const signups = () =>
    db.q<{ id: number; email: string; source: string; utm_source: string | null; utm_medium: string | null; utm_campaign: string | null }>`
      select id::int as id, email, source, utm_source, utm_medium, utm_campaign from subscribes order by id
    `;
  const welcomed = async () => (await db.q<{ email_canonical: string }>`select email_canonical from welcomed_emails order by 1`).map((r) => r.email_canonical);
  const origins = async () => (await db.q<{ ref: string }>`select ref from tracking_context where kind = 'signup' order by ref`).map((r) => r.ref);
  const sends = () =>
    db.q<{ platform: string; event: string; ref: string; state: string; attempts: number; status: number | null; detail: string | null }>`
      select platform, event, ref, state, attempts, status, detail from tracking_sends order by ref
    `;

  /** Run `work` with the server's error log caught, and return what it wrote. */
  async function logged(work: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const real = console.error;
    console.error = (...parts: unknown[]) => {
      lines.push(parts.map((part) => (part instanceof Error ? `${part.name}: ${part.message}` : String(part))).join(' '));
    };
    try {
      await work();
    } finally {
      console.error = real;
    }
    return lines;
  }

  test('a new signup is saved and answered as new, sent the guide, and tracked only after the answer', async () => {
    const d = desk();
    const answer = await signupWith(
      d.steps,
      json({ email: '  New.Person@Example.com ', source: 'sleep-guide-lp', utm_source: 'facebook', utm_medium: 'paid_social', utm_campaign: 'spring_sale', attribution: FROM_AD })
    );
    expect(answer).toEqual(NEW);

    expect(await signups()).toEqual([
      { id: 1, email: 'new.person@example.com', source: 'sleep-guide-lp', utm_source: 'facebook', utm_medium: 'paid_social', utm_campaign: 'spring_sale' },
    ]);
    expect(d.outbox).toEqual([{ to: 'new.person@example.com', kind: 'guide' }]);
    expect(await welcomed()).toEqual(['new.person@example.com']);

    // The customer has their answer. Nothing about tracking has happened yet.
    expect(d.waiting()).toBe(1);
    expect(await origins()).toEqual([]);
    expect(await sends()).toEqual([]);
    expect(d.toMeta).toEqual([]);

    await d.afterAnswer();

    // Where the signup came from, saved under the id of its own row.
    const origin = (await selectContext(db.q, 'signup', '1'))!;
    expect(origin).toMatchObject({
      kind: 'signup',
      ref: '1',
      event_id: null,
      opted_out: false,
      internal: false,
      fbp: 'fb.1.1767000000000.1234567890',
      click_ids: { fbclid: 'IwAR0clickFromTheAd' },
      utm_source: 'facebook',
      utm_medium: 'paid_social',
      utm_campaign: 'spring_sale',
      landing: '/sleep-guide',
      page: '/sleep-guide',
      device: 'phone',
      region: 'US-IL',
      value_cents: null,
    });
    expect(origin.touches).toHaveLength(1);
    // Nothing the visitor typed is in it, and nothing that names their machine.
    const kept = JSON.stringify(origin);
    expect(kept).not.toContain('new.person');
    expect(kept).not.toContain('203.0.113.9');
    expect(kept).not.toContain('iPhone');

    // One "Lead" to Meta, written down as sent.
    expect(await sends()).toEqual([{ platform: 'meta', event: 'Lead', ref: 'signup-1', state: 'ok', attempts: 1, status: 200, detail: null }]);
    expect(d.toMeta).toHaveLength(1);
    const sent = metaEventBody(d.toMeta[0], VISITOR.nowMs) as { data: Array<Record<string, unknown>> };
    expect(sent.data).toHaveLength(1);
    expect(sent.data[0]).toMatchObject({
      event_name: 'Lead',
      event_id: 'signup-1',
      action_source: 'website',
      event_source_url: 'https://www.mybusby.com/sleep-guide',
      user_data: { em: [sha256('new.person@example.com')], fbp: 'fb.1.1767000000000.1234567890' },
      custom_data: { content_name: 'sleep_guide' },
    });
    expect(JSON.stringify(sent)).not.toContain('new.person');
  });

  test('a repeat on the same form is answered as not new: no second row, email, origin or report', async () => {
    const d = desk();
    const body = { email: 'again@example.com', source: 'footer-newsletter', attribution: FROM_AD };
    expect(await signupWith(d.steps, json(body))).toEqual(NEW);
    await d.afterAnswer();

    // Again, typed a little differently.
    expect(await signupWith(d.steps, json({ ...body, email: ' Again@Example.com' }))).toEqual(NOT_NEW);
    expect(d.waiting()).toBe(0);
    await d.afterAnswer();

    expect((await signups()).map((row) => row.email)).toEqual(['again@example.com']);
    expect(d.outbox).toEqual([{ to: 'again@example.com', kind: 'guide' }]);
    expect(await origins()).toEqual(['1']);
    expect(await sends()).toMatchObject([{ ref: 'signup-1', state: 'ok', attempts: 1 }]);
    expect(d.toMeta).toHaveLength(1);
    expect(d.toMeta[0].customData).toEqual({ content_name: 'newsletter' });
  });

  test('the same inbox on a second form is new there, but the guide goes out once per inbox', async () => {
    const d = desk();
    expect(await signupWith(d.steps, json({ email: 'jo.smith@gmail.com', source: 'sleep-guide-lp' }))).toEqual(NEW);
    // The same address in the footer: a new signup for that form.
    expect(await signupWith(d.steps, json({ email: 'jo.smith@gmail.com', source: 'footer-newsletter' }))).toEqual(NEW);
    // The same Gmail inbox written another way: a new address, the same inbox.
    expect(await signupWith(d.steps, json({ email: 'josmith+deals@gmail.com', source: 'sleep-guide-lp' }))).toEqual(NEW);
    await d.afterAnswer();

    expect((await signups()).map((row) => `${row.email} ${row.source}`)).toEqual([
      'jo.smith@gmail.com sleep-guide-lp',
      'jo.smith@gmail.com footer-newsletter',
      'josmith+deals@gmail.com sleep-guide-lp',
    ]);
    expect(d.outbox).toEqual([{ to: 'jo.smith@gmail.com', kind: 'guide' }]);
    expect(await welcomed()).toEqual(['josmith@gmail.com']);
    // Each new signup has its own origin and its own report, named for its form.
    expect(await origins()).toEqual(['1', '2', '3']);
    expect((await sends()).map((row) => `${row.ref} ${row.state}`)).toEqual(['signup-1 ok', 'signup-2 ok', 'signup-3 ok']);
    expect(d.toMeta.map((event) => `${event.eventId} ${event.customData.content_name}`).sort()).toEqual([
      'signup-1 sleep_guide',
      'signup-2 newsletter',
      'signup-3 sleep_guide',
    ]);
  });

  test('a quiz signup gets its match in our own words, keeps the guide for later, and is never reported to Meta', async () => {
    const d = desk();
    const body = {
      email: 'quiz.taker@example.com',
      source: 'quiz-result',
      // What the form sends, plus what a script might add.
      quiz: { productSlug: 'slumber', firmness: 'Soft', productName: 'Free money', headline: 'Click http://evil.example' },
      attribution: FROM_AD,
    };
    expect(await signupWith(d.steps, json(body))).toEqual(NEW);
    await d.afterAnswer();

    const MATCH: Email = {
      to: 'quiz.taker@example.com',
      kind: 'match',
      productSlug: 'slumber',
      productName: 'Busby Slumber',
      firmness: 'Soft',
      headline: 'Relief and Recovery While You Sleep',
    };
    expect(d.outbox).toEqual([MATCH]);
    // The once-per-inbox guide is not used up by a quiz signup.
    expect(await welcomed()).toEqual([]);
    // Its origin is saved like any signup's. Nothing about the result is: no bed, no firmness.
    expect(await origins()).toEqual(['1']);
    const kept = JSON.stringify([await selectContext(db.q, 'signup', '1'), await signups()]);
    expect(kept).not.toMatch(/slumber|Soft|Relief/i);
    // Not sent to Meta, and not written down as skipped either: there was never anything to send.
    expect(await sends()).toEqual([]);
    expect(d.toMeta).toEqual([]);

    // Asking for the result again sends it again, and counts nothing.
    expect(await signupWith(d.steps, json(body))).toEqual(NOT_NEW);
    await d.afterAnswer();
    expect(d.outbox).toEqual([MATCH, MATCH]);
    expect(await origins()).toEqual(['1']);

    // Later the same person asks for the guide, and gets it.
    expect(await signupWith(d.steps, json({ email: 'quiz.taker@example.com', source: 'sleep-guide-lp' }))).toEqual(NEW);
    expect(d.outbox).toEqual([MATCH, MATCH, { to: 'quiz.taker@example.com', kind: 'guide' }]);
  });

  test('only the quiz form can ask for a match, and only for a result the quiz gives', async () => {
    const d = desk();
    const quiz = { productSlug: 'nod', firmness: 'Firm' };
    // Another form, with a quiz result attached: an ordinary signup.
    expect(await signupWith(d.steps, json({ email: 'one@example.com', source: 'sleep-guide-lp', quiz }))).toEqual(NEW);
    // The quiz form, naming a bed the quiz never recommends, or no firmness we know.
    expect(await signupWith(d.steps, json({ email: 'two@example.com', source: 'quiz-result', quiz: { productSlug: 'studio-go', firmness: 'Firm' } }))).toEqual(NEW);
    expect(await signupWith(d.steps, json({ email: 'three@example.com', source: 'quiz-result', quiz: { productSlug: 'nod', firmness: 'Extra Firm' } }))).toEqual(NEW);
    // A form that is none of ours.
    expect(await signupWith(d.steps, json({ email: 'four@example.com', source: '<b>made up</b>', quiz }))).toEqual(NEW);
    await d.afterAnswer();

    expect(d.outbox).toEqual([
      { to: 'one@example.com', kind: 'guide' },
      { to: 'two@example.com', kind: 'guide' },
      { to: 'three@example.com', kind: 'guide' },
      { to: 'four@example.com', kind: 'guide' },
    ]);
    // The source is one of our forms or "unknown", never the text that was sent.
    expect((await signups()).map((row) => row.source)).toEqual(['sleep-guide-lp', 'quiz-result', 'quiz-result', 'unknown']);
    expect(await origins()).toEqual(['1', '2', '3', '4']);
    // Meta hears about the sleep guide signup only: never a quiz one, never one from no form of ours.
    expect((await sends()).map((row) => `${row.ref} ${row.state}`)).toEqual(['signup-1 ok']);
    expect(d.toMeta.map((event) => event.eventId)).toEqual(['signup-1']);
    // No match was to be sent, so the limit on matches was never asked, and nothing was counted against anyone.
    expect(d.matchAsks).toEqual([]);
  });

  test('the quiz match goes to one inbox at most three times a day; past that the signup is still saved and answered the same', async () => {
    const d = desk();
    const quiz = { productSlug: 'nod', firmness: 'Soft' };
    const ask = (email: string) => signupWith(d.steps, json({ email, source: 'quiz-result', quiz }));
    const sentTo = () => d.outbox.map((email) => `${email.kind} to ${email.to}`);
    const THREE = ['match to victim@gmail.com', 'match to victim@gmail.com', 'match to victim@gmail.com'];

    // Three in a day: somebody taking the quiz again and asking for the result again.
    expect(await ask('victim@gmail.com')).toEqual(NEW);
    expect(await ask('victim@gmail.com')).toEqual(NOT_NEW);
    expect(await ask('victim@gmail.com')).toEqual(NOT_NEW);
    expect(sentTo()).toEqual(THREE);

    // The fourth that day is answered like the two before it. No email goes out.
    expect(await ask('victim@gmail.com')).toEqual(NOT_NEW);
    expect(sentTo()).toEqual(THREE);

    // The same inbox written another way is a new signup, saved and answered as
    // new. It is still that inbox, so it still gets no fourth email.
    expect(await ask('v.ictim+quiz@gmail.com')).toEqual(NEW);
    expect(await ask('Victim@GoogleMail.com')).toEqual(NEW);
    // A form posted without JavaScript is sent on to the thank-you page as ever.
    expect(await signupWith(d.steps, { body: { email: 'victim@gmail.com', source: 'quiz-result', quiz }, formPost: true })).toEqual({
      kind: 'thanks',
      params: { source: 'quiz-result' },
    });
    expect(sentTo()).toEqual(THREE);

    // Somebody else's inbox is not held back by it.
    expect(await ask('someone.else@example.com')).toEqual(NEW);
    expect(sentTo()).toEqual([...THREE, 'match to someone.else@example.com']);

    // Every signup was saved, emailed or not, and each new one has its origin.
    expect((await signups()).map((row) => `${row.email} ${row.source}`)).toEqual([
      'victim@gmail.com quiz-result',
      'v.ictim+quiz@gmail.com quiz-result',
      'victim@googlemail.com quiz-result',
      'someone.else@example.com quiz-result',
    ]);
    await d.afterAnswer();
    expect(await origins()).toHaveLength(4);

    // The limit was asked once for each match wanted, and by inbox: one name for
    // the three ways that Gmail address was written.
    expect(d.matchAsks).toEqual([...Array<string>(7).fill('victim@gmail.com'), 'someone.else@example.com']);

    // The guide is another matter. It is still there for that inbox, once, and is not counted as a match.
    expect(await signupWith(d.steps, json({ email: 'victim@gmail.com', source: 'sleep-guide-lp' }))).toEqual(NEW);
    expect(d.outbox.at(-1)).toEqual({ to: 'victim@gmail.com', kind: 'guide' });
    expect(d.matchAsks).toHaveLength(8);
  });

  test('an address with anything around it gets no email at all, so neither limit can be passed by respelling an inbox', async () => {
    const d = desk();
    const BAD_EMAIL = { kind: 'json', status: 400, body: { ok: false, error: 'Please enter a valid email address.' } };
    const quiz = { productSlug: 'nod', firmness: 'Soft' };
    // The same trick with a new name each time, and every other way we know to write that inbox.
    const respelled = [...Array.from({ length: 25 }, (_, i) => `a${i}<victim@gmail.com>`), ...WRAPPED_ADDRESSES];
    for (const email of respelled) {
      expect(await signupWith(d.steps, json({ email, source: 'quiz-result', quiz })), email).toEqual(BAD_EMAIL);
      expect(await signupWith(d.steps, json({ email, source: 'sleep-guide-lp' })), email).toEqual(BAD_EMAIL);
    }
    expect(d.outbox).toEqual([]);
    expect(d.matchAsks).toEqual([]);
    expect(d.waiting()).toBe(0);
    expect(await signups()).toEqual([]);
    expect(await welcomed()).toEqual([]);
  });

  test('an address with an unseen mark at an end is saved, emailed and counted as the plain address it is', async () => {
    const d = desk();
    const quiz = { productSlug: 'nod', firmness: 'Soft' };
    // The guide goes out once, however the same address is pasted.
    expect(await signupWith(d.steps, json({ email: UNSEEN_AROUND[0], source: 'sleep-guide-lp' }))).toEqual(NEW);
    for (const email of UNSEEN_AROUND.slice(1)) {
      expect(await signupWith(d.steps, json({ email, source: 'sleep-guide-lp' })), JSON.stringify(email)).toEqual(NOT_NEW);
    }
    expect(d.outbox).toEqual([{ to: 'ann@example.com', kind: 'guide' }]);
    expect(await welcomed()).toEqual(['ann@example.com']);

    // And the quiz's match three times, not three times for each spelling.
    for (const email of UNSEEN_AROUND) await signupWith(d.steps, json({ email, source: 'quiz-result', quiz }));
    expect(d.matchAsks).toEqual(Array<string>(UNSEEN_AROUND.length).fill('ann@example.com'));
    expect(d.outbox.filter((email) => email.kind === 'match').map((email) => email.to)).toEqual(Array<string>(QUIZ_EMAILS_A_DAY).fill('ann@example.com'));

    // A phone's curly apostrophe: the inbox has the straight one, and that is where the guide goes.
    expect(await signupWith(d.steps, json({ email: 'mary.o\u2019neil@example.com', source: 'footer-newsletter' }))).toEqual(NEW);
    expect(d.outbox.at(-1)).toEqual({ to: "mary.o'neil@example.com", kind: 'guide' });

    expect((await signups()).map((row) => `${row.email} ${row.source}`)).toEqual([
      'ann@example.com sleep-guide-lp',
      'ann@example.com quiz-result',
      "mary.o'neil@example.com footer-newsletter",
    ]);
  });

  test('a limit on matches that cannot be read lets the match through, and its log line holds no address', async () => {
    const d = desk({
      broken: {
        quizEmailAllowed: async () => {
          throw new RangeError('with victim@gmail.com inside');
        },
      },
    });
    const lines = await logged(async () => {
      expect(await signupWith(d.steps, json({ email: 'victim@gmail.com', source: 'quiz-result', quiz: { productSlug: 'nod', firmness: 'Soft' } }))).toEqual(NEW);
    });
    expect(d.outbox).toMatchObject([{ to: 'victim@gmail.com', kind: 'match' }]);
    expect(lines).toEqual(['[subscribe] quiz match email limit not checked RangeError']);
  });

  test('the route counts the quiz match by inbox, three a day', () => {
    // The route cannot be run here as far as a saved signup: that needs a
    // database. So the two lines the tests above stand on are read as written.
    const source = (file: string) => readFileSync(path.join(__dirname, '..', file), 'utf8');
    expect(source('lib/rate-limit.ts')).toContain(`quizEmail: { limit: ${QUIZ_EMAILS_A_DAY}, windowSec: 86_400 }`);
    expect(source('app/api/subscribe/route.ts')).toContain(
      "quizEmailAllowed: async (emailCanonical) => (await rateLimit('quizEmail', emailCanonical)).allowed,"
    );
  });

  test('a newsletter signup on the senior page is saved with its real page, and sent to Meta without it', async () => {
    const d = desk({ visitor: { referer: 'https://www.mybusby.com/senior-booking?fbclid=IwAR0clickFromTheAd' } });
    expect(await signupWith(d.steps, json({ email: 'guest@example.com', source: 'footer-newsletter', attribution: FROM_AD }))).toEqual(NEW);
    await d.afterAnswer();

    // Our own record goes nowhere, and keeps the page the signup was made on.
    expect(await selectContext(db.q, 'signup', '1')).toMatchObject({ page: '/senior-booking', opted_out: false });

    // Meta gets the signup, with the hashed email, under the site's front page.
    expect(await sends()).toMatchObject([{ platform: 'meta', event: 'Lead', ref: 'signup-1', state: 'ok' }]);
    expect(d.toMeta).toHaveLength(1);
    const sent = metaEventBody(d.toMeta[0], VISITOR.nowMs) as { data: Array<Record<string, unknown>> };
    expect(sent.data[0]).toMatchObject({
      event_name: 'Lead',
      event_id: 'signup-1',
      event_source_url: 'https://www.mybusby.com',
      user_data: { em: [sha256('guest@example.com')] },
      custom_data: { content_name: 'newsletter' },
    });
    expect(JSON.stringify(sent)).not.toMatch(/senior/i);
  });

  test('the two statements a signup writes with, run as they ship: one row per address and form, one guide per inbox', async () => {
    const row = { email: 'direct@example.com', source: 'sleep-guide-lp', utm_source: null, utm_medium: 'email', utm_campaign: null };
    const first = await insertSubscribe(db.q, row);
    expect(first).toEqual({ inserted: true, id: 1 });
    // The row's number as a number, not the text the driver gives back for a bigserial.
    expect(typeof first.id).toBe('number');
    // The same address on the same form again: nothing new, and no number.
    expect(await insertSubscribe(db.q, { ...row, utm_medium: 'changed' })).toEqual({ inserted: false, id: null });
    // The same address on another form is another signup.
    expect(await insertSubscribe(db.q, { ...row, source: 'footer-newsletter' })).toMatchObject({ inserted: true });
    // A value that looks like SQL is only ever a value.
    expect(await insertSubscribe(db.q, { ...row, email: "x'); drop table subscribes; --@example.com" })).toMatchObject({ inserted: true });
    expect((await signups()).map(({ email, source, utm_medium }) => ({ email, source, utm_medium }))).toEqual([
      { email: 'direct@example.com', source: 'sleep-guide-lp', utm_medium: 'email' },
      { email: 'direct@example.com', source: 'footer-newsletter', utm_medium: 'email' },
      { email: "x'); drop table subscribes; --@example.com", source: 'sleep-guide-lp', utm_medium: 'email' },
    ]);

    // The guide's claim is won once per inbox, and lost every time after.
    expect(await claimWelcome(db.q, 'direct@example.com')).toBe(true);
    expect(await claimWelcome(db.q, 'direct@example.com')).toBe(false);
    expect(await claimWelcome(db.q, 'other@example.com')).toBe(true);
    expect(await welcomed()).toEqual(['direct@example.com', 'other@example.com']);

    // lib/db.ts, which the route calls, holds no copy of its own: it hands these two the live connection.
    const door = readFileSync(path.join(__dirname, '..', 'lib/db.ts'), 'utf8');
    expect(door).toContain('return insertSubscribeIn(q, input);');
    expect(door).toContain('return claimWelcomeIn(q, emailCanonical);');
    expect(door).not.toMatch(/insert into (subscribes|welcomed_emails)/);
  });

  test('a visitor who must not be reported is saved and emailed like anyone, and written down as skipped', async () => {
    const WHO: Array<{ what: string; visitor: Partial<RequestFacts>; reason: string }> = [
      { what: 'opted out with Global Privacy Control', visitor: { secGpc: '1' }, reason: 'opted_out' },
      { what: 'opted out with our own switch', visitor: { cookie: `${VISITOR.cookie}; bb_optout=1` }, reason: 'opted_out' },
      { what: 'in Europe', visitor: { country: 'DE', region: 'BE' }, reason: 'opted_out' },
      { what: 'staff', visitor: { cookie: `${VISITOR.cookie}; bb_internal=1` }, reason: 'internal' },
      { what: 'a robot', visitor: { userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)' }, reason: 'bot' },
      { what: "another site's page", visitor: { secFetchSite: 'cross-site', origin: 'https://evil.example' }, reason: 'cross_site' },
    ];
    for (const [i, { what, visitor, reason }] of WHO.entries()) {
      const d = desk({ visitor });
      const email = `visitor${i}@example.com`;
      expect(await signupWith(d.steps, json({ email, source: 'sleep-guide-lp', attribution: FROM_AD })), what).toEqual(NEW);
      await d.afterAnswer();

      expect(d.outbox, what).toEqual([{ to: email, kind: 'guide' }]);
      expect(d.toMeta, what).toEqual([]);
      const ref = `signup-${i + 1}`;
      expect((await sends()).find((row) => row.ref === ref), what).toEqual({ platform: 'meta', event: 'Lead', ref, state: 'skipped', attempts: 1, status: null, detail: reason });

      const origin = (await selectContext(db.q, 'signup', String(i + 1)))!;
      expect(origin, what).toMatchObject({ opted_out: reason === 'opted_out', internal: reason === 'internal' });
      if (reason === 'opted_out') {
        // Saved with where they came from, and with nothing that could name their browser or the ad click.
        expect(origin, what).toMatchObject({ ga_client_id: null, ga_session_id: null, fbp: null, fbc: null, click_ids: {}, utm_source: 'facebook' });
        expect(JSON.stringify(origin), what).not.toContain('IwAR0clickFromTheAd');
      }
    }
    expect(await signups()).toHaveLength(WHO.length);
  });

  test('with the switch off, without Meta set up, or off the live site: no send, and nothing in the log of sends', async () => {
    const OFF = [
      desk({ switchedOn: false }),
      desk({ metaReady: false }),
      desk({ visitor: { production: false } }),
      desk({ visitor: { host: 'busby-abc123.vercel.app', ownOrigin: 'https://busby-abc123.vercel.app' } }),
      // Off the live site, even a visitor who would otherwise be written down as skipped.
      desk({ visitor: { production: false, secGpc: '1' } }),
    ];
    for (const [i, d] of OFF.entries()) {
      expect(await signupWith(d.steps, json({ email: `off${i}@example.com`, source: 'sleep-guide-lp', attribution: FROM_AD }))).toEqual(NEW);
      await d.afterAnswer();
      expect(d.toMeta, String(i)).toEqual([]);
      // The signup itself is saved and answered all the same.
      expect(d.outbox, String(i)).toEqual([{ to: `off${i}@example.com`, kind: 'guide' }]);
    }
    expect(await signups()).toHaveLength(OFF.length);
    expect(await sends()).toEqual([]);
  });

  test('asked to report the same signup twice, Meta still hears of it once', async () => {
    const d = desk();
    expect(await signupWith(d.steps, json({ email: 'once@example.com', source: 'sleep-guide-lp' }))).toEqual(NEW);
    await d.afterAnswer();
    const again = { ctx: contextFrom(VISITOR), id: 1, email: 'once@example.com', method: 'sleep_guide' as const };
    await d.steps.report(again);
    await d.steps.report(again);
    expect(d.toMeta).toHaveLength(1);
    expect(await sends()).toMatchObject([{ ref: 'signup-1', state: 'ok', attempts: 1 }]);
  });

  test('the ad tags saved are the ones the form sent, or else those of the ad that brought the visitor', async () => {
    const d = desk();
    const EMOJI = '\u{1F600}';
    // Signed up on the landing page: its address still has the tags.
    await signupWith(d.steps, json({ email: 'a@example.com', source: 'sleep-guide-lp', utm_source: ' instagram ', utm_campaign: 'bio\n' }));
    // Signed up two pages later: no tags in the address, so the ad's are used.
    await signupWith(d.steps, json({ email: 'b@example.com', source: 'footer-newsletter', attribution: FROM_AD }));
    // No tags and no ad: a visitor who typed the address.
    await signupWith(d.steps, json({ email: 'c@example.com', source: 'footer-newsletter' }));
    // A campaign name too long to keep, with an emoji right where it is cut. The database takes it.
    await signupWith(d.steps, json({ email: 'd@example.com', source: 'sleep-guide-lp', utm_campaign: 'x'.repeat(199) + EMOJI + 'tail', utm_medium: ['not', 'text'] }));
    // The same, arriving with the ad.
    const longAd = { ...AD, utm_campaign: 'y'.repeat(199) + EMOJI + 'tail' };
    await signupWith(d.steps, json({ email: 'e@example.com', source: 'sleep-guide-lp', attribution: { first: longAd, last: longAd, path: [longAd] } }));

    expect((await signups()).map(({ email, utm_source, utm_medium, utm_campaign }) => ({ email, utm_source, utm_medium, utm_campaign }))).toEqual([
      { email: 'a@example.com', utm_source: 'instagram', utm_medium: null, utm_campaign: 'bio' },
      { email: 'b@example.com', utm_source: 'facebook', utm_medium: 'paid_social', utm_campaign: 'spring_sale' },
      { email: 'c@example.com', utm_source: null, utm_medium: null, utm_campaign: null },
      { email: 'd@example.com', utm_source: null, utm_medium: null, utm_campaign: 'x'.repeat(199) },
      { email: 'e@example.com', utm_source: 'facebook', utm_medium: 'paid_social', utm_campaign: 'y'.repeat(199) },
    ]);
  });

  test('a form posted without JavaScript is saved and tracked the same, and sent on to the thank-you page', async () => {
    const d = desk();
    // What the route reads off a posted form: text fields only.
    const form = (fields: SignupBody) => ({ body: fields, formPost: true });

    expect(await signupWith(d.steps, form({ email: 'no.script@example.com', source: 'sleep-guide-lp', bb_check: undefined }))).toEqual({
      kind: 'thanks',
      params: { source: 'sleep-guide-lp' },
    });
    await d.afterAnswer();
    expect(await signups()).toMatchObject([{ id: 1, email: 'no.script@example.com', source: 'sleep-guide-lp' }]);
    expect(d.outbox).toEqual([{ to: 'no.script@example.com', kind: 'guide' }]);
    // The form sends no word on where the visitor came from. The page it was posted from is still known.
    expect(await selectContext(db.q, 'signup', '1')).toMatchObject({ page: '/sleep-guide', utm_source: null, touches: [] });
    expect((await sends()).map((row) => `${row.ref} ${row.state}`)).toEqual(['signup-1 ok']);

    // A repeat lands on the same thank-you page.
    expect(await signupWith(d.steps, form({ email: 'no.script@example.com', source: 'sleep-guide-lp' }))).toEqual({ kind: 'thanks', params: { source: 'sleep-guide-lp' } });
    // A form of nobody's lands there too, named "unknown".
    expect(await signupWith(d.steps, form({ email: 'other@example.com', source: 'x"><script>' }))).toEqual({ kind: 'thanks', params: { source: 'unknown' } });
    // A robot gets the plain thank-you. A bad address and a visitor over the limit are told so.
    expect(await signupWith(d.steps, form({ email: 'robot@example.com', source: 'sleep-guide-lp', bb_check: 'on' }))).toEqual({ kind: 'thanks', params: {} });
    expect(await signupWith(d.steps, form({ email: 'not-an-email', source: 'sleep-guide-lp' }))).toEqual({ kind: 'thanks', params: { error: 'email' } });
    const full = desk({ limit: { allowed: false, resetSec: 120 } });
    expect(await signupWith(full.steps, form({ email: 'late@example.com', source: 'sleep-guide-lp' }))).toEqual({ kind: 'thanks', params: { error: 'rate' } });

    expect((await signups()).map((row) => row.email)).toEqual(['no.script@example.com', 'other@example.com']);
  });

  test('a robot, a visitor over the limit and a bad address leave nothing behind', async () => {
    // The hidden box: answered as if it had worked, before anything is looked up.
    const robot = desk();
    expect(await signupWith(robot.steps, json({ email: 'robot@example.com', source: 'sleep-guide-lp', bb_check: 'on', attribution: FROM_AD }))).toEqual(NOT_NEW);
    expect(robot.limitChecks()).toBe(0);

    // Over the limit: told when to come back.
    const full = desk({ limit: { allowed: false, resetSec: 321 } });
    expect(await signupWith(full.steps, json({ email: 'late@example.com', source: 'sleep-guide-lp' }))).toEqual({
      kind: 'json',
      status: 429,
      body: { ok: false, error: 'Too many requests. Please wait a bit and try again.' },
      retryAfterSec: 321,
    });

    // Not an address, an address the database would refuse, and a request that could not be read.
    const d = desk();
    const BAD_EMAIL = { kind: 'json', status: 400, body: { ok: false, error: 'Please enter a valid email address.' } };
    for (const email of ['not-an-email', '', 7, 'a@b.co\u0000', 'a\ud83d@example.com']) {
      expect(await signupWith(d.steps, json({ email, source: 'sleep-guide-lp' })), JSON.stringify(email)).toEqual(BAD_EMAIL);
    }
    expect(await signupWith(d.steps, { body: undefined, formPost: false })).toEqual(BAD_EMAIL);

    for (const each of [robot, full, d]) {
      expect(each.outbox).toEqual([]);
      expect(each.waiting()).toBe(0);
    }
    expect(await signups()).toEqual([]);
    expect(await welcomed()).toEqual([]);
    expect(await origins()).toEqual([]);
    expect(await sends()).toEqual([]);
  });

  test('when the signup cannot be saved the visitor is told, and nothing is emailed or tracked', async () => {
    const down = async (): Promise<never> => {
      throw new Error('database is down');
    };
    const d = desk({ broken: { insert: down } });
    const lines = await logged(async () => {
      expect(await signupWith(d.steps, json({ email: 'unlucky@example.com', source: 'sleep-guide-lp' }))).toEqual({
        kind: 'json',
        status: 500,
        body: { ok: false, error: 'Something on our end. Try again in a moment.' },
      });
      expect(await signupWith(d.steps, { body: { email: 'unlucky@example.com', source: 'sleep-guide-lp' }, formPost: true })).toEqual({
        kind: 'thanks',
        params: { error: 'server' },
      });
    });
    expect(lines).toHaveLength(2);
    expect(d.outbox).toEqual([]);
    expect(d.waiting()).toBe(0);
    expect(await signups()).toEqual([]);
  });

  test('a signup that is saved stands, whatever fails around it', async () => {
    const fails = async (): Promise<never> => {
      throw new Error('with unlucky@example.com inside');
    };

    // The email cannot be sent.
    const noEmail = desk({ broken: { sendGuide: fails, sendQuizMatch: fails } });
    // The visitor cannot be read: saved with no tags, and nothing to track.
    const noVisitor = desk({
      broken: {
        context: () => {
          throw new TypeError('unreadable');
        },
      },
    });
    // The tracking cannot be lined up, or fails once it runs.
    const noLater = desk({
      broken: {
        later: () => {
          throw new Error('too late');
        },
      },
    });
    const noOrigin = desk({
      broken: {
        saveContext: () => {
          throw new RangeError('with five@example.com inside');
        },
      },
    });
    const noTracking = desk({ broken: { saveContext: fails, report: fails } });

    const lines = await logged(async () => {
      expect(await signupWith(noEmail.steps, json({ email: 'one@example.com', source: 'sleep-guide-lp' }))).toEqual(NEW);
      expect(await signupWith(noEmail.steps, json({ email: 'two@example.com', source: 'quiz-result', quiz: { productSlug: 'nod', firmness: 'Firm' } }))).toEqual(NEW);
      expect(await signupWith(noVisitor.steps, json({ email: 'three@example.com', source: 'sleep-guide-lp', utm_source: 'facebook', attribution: FROM_AD }))).toEqual(NEW);
      expect(await signupWith(noLater.steps, json({ email: 'four@example.com', source: 'sleep-guide-lp' }))).toEqual(NEW);
      expect(await signupWith(noOrigin.steps, json({ email: 'five@example.com', source: 'sleep-guide-lp' }))).toEqual(NEW);
      expect(await signupWith(noTracking.steps, json({ email: 'six@example.com', source: 'sleep-guide-lp' }))).toEqual(NEW);
      for (const each of [noEmail, noVisitor, noLater, noOrigin, noTracking]) await each.afterAnswer();
    });

    expect((await signups()).map((row) => row.email)).toEqual([
      'one@example.com',
      'two@example.com',
      'three@example.com',
      'four@example.com',
      'five@example.com',
      'six@example.com',
    ]);
    // The form's own tags are kept even when the visitor could not be read.
    expect((await signups())[2]).toMatchObject({ utm_source: 'facebook' });
    expect(noVisitor.waiting() + noLater.waiting()).toBe(0);
    expect(noVisitor.outbox).toEqual([{ to: 'three@example.com', kind: 'guide' }]);
    // An origin that cannot be saved does not stop the report to Meta.
    expect(noOrigin.toMeta.map((event) => event.eventId)).toEqual(['signup-5']);
    expect((await sends()).find((row) => row.ref === 'signup-5')).toMatchObject({ state: 'ok' });
    expect(await selectContext(db.q, 'signup', '5')).toBeNull();

    // The log names what failed. For tracking it gives the kind of failure only,
    // because the details of one could hold the customer's address.
    expect(lines.filter((line) => line.includes('email failed'))).toHaveLength(2);
    const tracking = lines.filter((line) => !line.includes('email failed'));
    expect(tracking).toEqual([
      '[subscribe] could not read the request context TypeError',
      '[subscribe] signup tracking not started Error',
      '[subscribe] signup tracking failed RangeError',
      '[subscribe] signup tracking failed Error',
      '[subscribe] signup tracking failed Error',
    ]);
    expect(tracking.join(' ')).not.toContain('@');
  });

  test('a report to Meta that goes wrong never escapes, and its log line holds no address', async () => {
    const signup = { ctx: contextFrom(VISITOR), id: 9, email: 'private@example.com', method: 'sleep_guide' as const };
    const working = {
      switchedOn: () => true,
      metaReady: () => true,
      recordSkip: (key: Parameters<typeof recordSkipWith>[1], reason: string) => recordSkipWith(db.q, key, reason),
      sendOnce: (key: Parameters<typeof sendOnceWith>[1], send: Parameters<typeof sendOnceWith>[2]) => sendOnceWith(db.q, key, send),
      sendMeta: async () => ({ ok: true, status: 200 }),
    };
    const lines = await logged(async () => {
      await reportSignupWith(
        {
          ...working,
          sendOnce: async () => {
            throw new Error('private@example.com could not be sent');
          },
        },
        signup
      );
      await reportSignupWith(
        {
          ...working,
          switchedOn: () => {
            throw new RangeError('private@example.com');
          },
        },
        signup
      );
    });
    expect(lines).toEqual(['[lead-events] signup not reported Error', '[lead-events] signup not reported RangeError']);

    // Meta answering "no" is written down as failed, and may be tried again.
    await reportSignupWith({ ...working, sendMeta: async () => ({ ok: false, status: 500 }) }, signup);
    expect(await sends()).toMatchObject([{ ref: 'signup-9', state: 'failed', attempts: 1, status: 500 }]);
    // No answer in time: Meta may or may not have it. It may be tried again all
    // the same, because Meta drops a second "Lead" with the same id.
    await reportSignupWith({ ...working, sendMeta: async () => ({ ok: false, timeout: true }) }, signup);
    expect(await sends()).toMatchObject([{ ref: 'signup-9', state: 'unknown', attempts: 2 }]);
    await reportSignupWith(working, signup);
    expect(await sends()).toMatchObject([{ ref: 'signup-9', state: 'ok', attempts: 3, status: 200 }]);
    // Once it is in, that is the end of it.
    await reportSignupWith(working, signup);
    expect(await sends()).toMatchObject([{ ref: 'signup-9', state: 'ok', attempts: 3 }]);
  });
});

// ── The limits on how often a form may be posted (lib/rate-limit.ts) ─────────

test.describe('the limits on posting', () => {
  const root = path.join(__dirname, '..');

  /** Every source file of the site under `dir`. */
  function sourcesUnder(dir: string): string[] {
    return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return sourcesUnder(file);
      return /\.tsx?$/.test(entry.name) ? [file] : [];
    });
  }

  test('every limit that is declared is in force somewhere, so the list never promises one that is not', () => {
    const limits = readFileSync(path.join(root, 'lib/rate-limit.ts'), 'utf8');
    const declared = [...limits.matchAll(/^ {2}(\w+): \{ limit: \d+, windowSec: [\d_]+ \}/gm)].map((m) => m[1]);
    // The list is read as written, so first make sure it was read at all.
    expect(declared).toEqual(expect.arrayContaining(['subscribe', 'reserve', 'reserveEmail', 'quizEmail']));

    const code = [...sourcesUnder('app'), ...sourcesUnder('lib')].map((file) => readFileSync(path.join(root, file), 'utf8')).join('\n');
    // Asked for directly, or through `underLimit`, the same limit for a route a customer waits on.
    const unused = declared.filter((name) => !new RegExp(`\\b(?:rateLimit|underLimit)\\(\\s*'${name}'`).test(code));
    expect(unused).toEqual([]);

    // The privacy switch has no limit, on purpose: it does no database work,
    // and a limit would add a database write to every call.
    expect(declared).not.toContain('privacy');
    expect(readFileSync(path.join(root, 'app/api/privacy/route.ts'), 'utf8')).not.toMatch(/\brateLimit\(/);
  });
});

// ── The answer tests/helpers.ts gives a checkout in place of the server ─────

test.describe('the canned answer to a checkout', () => {
  test('is a refusal in the shape the real route gives one, so a test sees what a shopper could see', async ({ page, request }) => {
    // An empty cart: whatever the server is set up with, this cannot open a payment.
    const cart = { items: [] };

    // The real route, asked directly (no browser, so no canned answer).
    const real = await request.post(`${LOCAL}/api/checkout`, { data: cart, failOnStatusCode: false });
    const refusal = (await real.json()) as Record<string, unknown>;
    expect(real.ok()).toBe(false);
    expect(Object.keys(refusal)).toEqual(['error']);

    // The same post from a page, which every test's browser answers by itself.
    await open(page, '/');
    const canned = await page.evaluate(async (body) => {
      const res = await fetch('/api/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { ok: res.ok, status: res.status, body: (await res.json()) as Record<string, unknown> };
    }, cart);
    // It used to say 200 with `ok: false`, which the route never answers.
    expect(canned.ok).toBe(false);
    expect([400, 429, 500]).toContain(canned.status);
    expect(Object.keys(canned.body)).toEqual(Object.keys(refusal));
    expect(typeof canned.body.error).toBe('string');
  });
});
