import type { BrowserContext, Page } from '@playwright/test';
import { takeBookingHandoff, writeBookingHandoff } from '../lib/handoff';
import { headSnippet } from '../lib/head-snippet';
import { bbState, forgetAdIdentifiers, optedOutFromRequest } from '../lib/privacy';
import { GA_MEASUREMENT_ID, GOOGLE_ADS_ID, META_PIXEL_ID, OPT_OUT_MAX_AGE_SEC, PAYMENT_HOSTS } from '../lib/tracking-config';
import { test, expect, watch, names, ADMIN, LIVE, LOCAL, withGpc } from './helpers';

/**
 * Who gets tracked, and who does not.
 *
 * The page head decides as each page loads (lib/head-snippet.ts), and the page
 * asks again while it stays open (lib/privacy.ts `recheckChoice`). These tests
 * open the site as each kind of visitor and check what the page would do: which
 * tags it asks for, what it tells Google about consent, whether the site's own
 * switch really sticks, and whether a page that was already open obeys a "no"
 * given somewhere else. The live site is the local server under its real name;
 * nothing leaves this machine (tests/helpers.ts), so "the tag loaded" means
 * "the page asked for it".
 *
 * Run with: npm run build && npm run test:tracking
 */

// The machine's own clock must not decide the result: Europe counts as opted out.
test.use({ timezoneId: 'America/Chicago' });

const GRANTED = {
  ad_storage: 'granted',
  ad_user_data: 'granted',
  ad_personalization: 'granted',
  personalization_storage: 'granted',
  analytics_storage: 'granted',
  functionality_storage: 'granted',
  security_storage: 'granted',
};
const DENIED = {
  ...GRANTED,
  ad_storage: 'denied',
  ad_user_data: 'denied',
  ad_personalization: 'denied',
  personalization_storage: 'denied',
};

/**
 * What Google is told when a page that has its tag must stop: every kind of
 * storage refused, Google Analytics' own included.
 */
const STOPPED = {
  ad_storage: 'denied',
  ad_user_data: 'denied',
  ad_personalization: 'denied',
  personalization_storage: 'denied',
  analytics_storage: 'denied',
};

const state = (page: Page) => page.evaluate(() => window.__bb);

/** Google Analytics' own off switch for this site's stream. Undefined until something sets it. */
const analyticsOff = (page: Page) =>
  page.evaluate((id) => (window as unknown as Record<string, unknown>)[`ga-disable-${id}`], GA_MEASUREMENT_ID);

/**
 * Wait until the page's own code has started. Before that a press on a button
 * does nothing. Next adds this element to the page at that moment.
 */
const started = (page: Page) => page.locator('next-route-announcer').waitFor({ state: 'attached' });

/** What was queued for Google, as plain lists. The entries themselves are `arguments` objects. */
const googleQueue = (page: Page) =>
  page.evaluate(() =>
    (window.dataLayer ?? []).map((entry) =>
      Array.from(entry as ArrayLike<unknown>, (v) => (v instanceof Date ? 'a date' : v))
    )
  );

/** What was queued for the Meta pixel. Undefined when the pixel was never set up. */
const metaQueue = (page: Page) =>
  page.evaluate(() => {
    const fbq = (window as unknown as { fbq?: { queue: ArrayLike<unknown>[] } }).fbq;
    return fbq ? fbq.queue.map((entry) => Array.from(entry)) : undefined;
  });

/** The Google and Meta files the page asked for. */
const vendorScripts = (page: Page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll('script[src]'), (s) => s.getAttribute('src') ?? '').filter((src) =>
      /googletagmanager\.com|connect\.facebook\.net/.test(src)
    )
  );

/**
 * Both tags on this page were told to stop, and that was the last thing either
 * was told: Google Analytics by its own off switch (the one thing that ends the
 * hits it sends by itself), Google by a refusal of every kind of storage, the
 * pixel by a revoked consent.
 */
async function expectTagsStopped(page: Page) {
  expect(await analyticsOff(page)).toBe(true);
  expect((await googleQueue(page)).slice(-3)).toEqual([
    ['consent', 'update', STOPPED],
    ['set', 'ads_data_redaction', true],
    ['set', 'allow_ad_personalization_signals', false],
  ]);
  expect((await metaQueue(page))!.at(-1)).toEqual(['consent', 'revoke']);
}

/** A video the visitor starts: an event of ours that needs no page of its own. */
const playVideo = (page: Page, id: string) =>
  page.evaluate((videoId) => {
    const video = document.createElement('video');
    video.setAttribute('data-video-id', videoId);
    document.querySelector('main')!.prepend(video);
    video.dispatchEvent(new Event('play'));
  }, id);

/** Every POST the page makes to /api/track, the server's copy of a product view. */
function trackPosts(page: Page): string[] {
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/track') posts.push(r.postData() ?? '');
  });
  return posts;
}

test.describe('a preview or a local run', () => {
  test('loads no tag and says so in the switches', async ({ page }) => {
    await page.goto('/terms');
    expect(await state(page)).toEqual({
      live: false,
      internal: false,
      gpc: false,
      consentRegion: false,
      optedOut: false,
      tags: false,
    });
    // Consent is still declared, so a tag could never start without it.
    expect(await googleQueue(page)).toEqual([['consent', 'default', GRANTED]]);
    // The Google tag only runs entries that are `arguments` objects, not lists.
    expect(await page.evaluate(() => Object.prototype.toString.call(window.dataLayer?.[0]))).toBe('[object Arguments]');
    expect(await vendorScripts(page)).toEqual([]);
    expect(await metaQueue(page)).toBeUndefined();
  });

  test('prints what it would send, under "skipped" for a browser with Global Privacy Control', async ({ page, context }) => {
    await withGpc(context);
    const sent = await watch(page);
    const posts = trackPosts(page);
    await page.goto('/products/dream');
    await expect.poll(() => names(sent)).toEqual(expect.arrayContaining(['skipped:view_item', 'skipped:ViewContent']));
    expect(await state(page)).toMatchObject({ gpc: true, optedOut: true, tags: false });
    expect(names(sent).filter((n) => !n.startsWith('skipped:'))).toEqual([]);
    expect((await googleQueue(page))[0]).toEqual(['consent', 'default', DENIED]);
    expect(posts).toEqual([]);
  });

  for (const zone of ['Europe/Berlin', 'Europe/London', 'Asia/Nicosia', 'Atlantic/Canary']) {
    test(`treats a visitor on ${zone} time as opted out`, async ({ browser }) => {
      const context = await browser.newContext({ timezoneId: zone });
      try {
        const page = await context.newPage();
        const sent = await watch(page);
        await page.goto(LOCAL + '/products/dream');
        expect(await state(page)).toMatchObject({ gpc: false, consentRegion: true, optedOut: true, tags: false });
        expect((await googleQueue(page)).slice(0, 3)).toEqual([
          ['consent', 'default', DENIED],
          ['set', 'ads_data_redaction', true],
          ['set', 'allow_ad_personalization_signals', false],
        ]);
        await expect.poll(() => names(sent)).toContain('skipped:view_item');
      } finally {
        await context.close();
      }
    });
  }

  // This used to read "the showroom tablet marks itself as staff for a year".
  // The page is public and has a short address (/tv), so that mark could be
  // put on any customer's browser with one link. The page itself is still
  // never counted. It no longer marks anyone.
  test('the showroom video page is never counted, and opening it marks nobody as staff', async ({ page, context }) => {
    await page.goto('/showroom/videos');
    expect(await state(page)).toMatchObject({ internal: true, tags: false });
    expect((await context.cookies()).map((c) => c.name)).not.toContain('bb_internal');

    // So the showroom tablet's visits to other pages are counted like anyone's,
    // from the first page it loads afresh.
    const sent = await watch(page);
    await page.goto('/products/dream');
    expect(await state(page)).toMatchObject({ internal: false, optedOut: false });
    await expect.poll(() => names(sent)).toEqual(expect.arrayContaining(['google:view_item', 'meta:ViewContent']));
    expect(names(sent).filter((n) => n.startsWith('skipped:'))).toEqual([]);
  });
});

test.describe('the live site', () => {
  test('loads both tags for an ordinary visitor, consent first', async ({ page }) => {
    const posts = trackPosts(page);
    await page.goto(LIVE + '/products/dream');
    expect(await state(page)).toEqual({
      live: true,
      internal: false,
      gpc: false,
      consentRegion: false,
      optedOut: false,
      tags: true,
    });

    const google = await googleQueue(page);
    expect(google.slice(0, 4)).toEqual([
      ['consent', 'default', GRANTED],
      ['js', 'a date'],
      ['config', GA_MEASUREMENT_ID, {}],
      ['config', GOOGLE_ADS_ID],
    ]);
    const meta = await metaQueue(page);
    expect(meta!.slice(0, 3)).toEqual([
      ['set', 'autoConfig', false, META_PIXEL_ID],
      ['init', META_PIXEL_ID],
      ['track', 'PageView'],
    ]);
    expect(await vendorScripts(page)).toEqual(
      expect.arrayContaining([
        `https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`,
        'https://connect.facebook.net/en_US/fbevents.js',
      ])
    );

    // A product view goes to both, and to the server, under one id.
    await expect.poll(async () => (await googleQueue(page)).some((e) => e[0] === 'event' && e[1] === 'view_item')).toBe(true);
    const view = (await metaQueue(page))!.find((e) => e[0] === 'track' && e[1] === 'ViewContent')!;
    expect(view).toHaveLength(4);
    const eventId = (view[3] as { eventID: string }).eventID;
    expect(eventId).toMatch(/^view-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    await expect.poll(() => posts.length).toBe(1);
    expect(JSON.parse(posts[0])).toMatchObject({ event: 'ViewContent', eventId });

    // The page view is counted once, by the head script, and nowhere else.
    expect((await metaQueue(page))!.filter((e) => e[1] === 'PageView')).toHaveLength(1);
    expect((await googleQueue(page)).filter((e) => e[1] === 'page_view')).toEqual([]);
  });

  test('prints nothing to the console when the tags are on', async ({ page }) => {
    const sent = await watch(page);
    await page.goto(LIVE + '/products/dream');
    await expect.poll(async () => (await googleQueue(page)).some((e) => e[1] === 'view_item')).toBe(true);
    expect(sent).toEqual([]);
  });

  for (const host of PAYMENT_HOSTS) {
    test(`keeps the visit's source when the buyer comes back from ${host}`, async ({ page }) => {
      await page.goto(LIVE + '/checkout/cancel', { referer: `https://pay.${host}/c/session` });
      expect((await googleQueue(page))[2]).toEqual(['config', GA_MEASUREMENT_ID, { ignore_referrer: 'true' }]);
      // A look-alike name is not a payment page.
      await page.goto(LIVE + '/checkout/cancel', { referer: `https://not${host}/` });
      expect((await googleQueue(page))[2]).toEqual(['config', GA_MEASUREMENT_ID, {}]);
    });
  }

  test('with Global Privacy Control: no tag is asked for and nothing is sent', async ({ page, context }) => {
    await withGpc(context);
    const sent = await watch(page);
    const posts = trackPosts(page);
    const asked: string[] = [];
    page.on('request', (r) => {
      if (/googletagmanager|google-analytics|facebook/.test(r.url())) asked.push(r.url());
    });

    await page.goto(LIVE + '/products/dream');
    expect(await state(page)).toMatchObject({ live: true, gpc: true, optedOut: true, tags: false });
    expect(await googleQueue(page)).toEqual([
      ['consent', 'default', DENIED],
      ['set', 'ads_data_redaction', true],
      ['set', 'allow_ad_personalization_signals', false],
    ]);
    expect(await metaQueue(page)).toBeUndefined();
    expect(await vendorScripts(page)).toEqual([]);

    await expect.poll(() => names(sent)).toEqual(expect.arrayContaining(['skipped:view_item', 'skipped:ViewContent']));
    await page.waitForTimeout(500);
    expect(posts).toEqual([]);
    expect(asked).toEqual([]);
    // No pixel image for browsers without scripts either: it could not obey the opt-out.
    expect(await page.content()).not.toContain('facebook.com/tr');
  });

  test('a staff browser is never counted', async ({ page, context }) => {
    await context.addCookies([{ name: 'bb_internal', value: '1', url: LIVE }]);
    const sent = await watch(page);
    const posts = trackPosts(page);
    await page.goto(LIVE + '/products/dream');
    expect(await state(page)).toMatchObject({ live: true, internal: true, optedOut: false, tags: false });
    expect(await vendorScripts(page)).toEqual([]);
    expect(await metaQueue(page)).toBeUndefined();
    await expect.poll(() => names(sent)).toEqual(expect.arrayContaining(['skipped:view_item', 'skipped:ViewContent']));
    await page.waitForTimeout(300);
    expect(posts).toEqual([]);
  });

  for (const address of ['/showroom/videos?bb_debug=1', '/tv?bb_debug=1']) {
    test(`a link to ${address} cannot mark a customer as staff or put the event list on their screen`, async ({ page, context }) => {
      const events = page.getByRole('region', { name: 'Tracking events' });
      await page.goto(LIVE + address);
      // The short address leads to the video page and keeps what was added to it.
      expect(page.url()).toBe(LIVE + '/showroom/videos?bb_debug=1');
      // The page itself is not counted, for anyone.
      expect(await state(page)).toMatchObject({ live: true, internal: true, tags: false });
      expect(await vendorScripts(page)).toEqual([]);
      // But the browser is not marked, and the list was not asked for by staff.
      expect((await context.cookies()).map((c) => c.name)).not.toContain('bb_internal');
      expect(await page.evaluate(() => sessionStorage.getItem('bb_debug'))).toBeNull();
      await started(page);
      await expect(events).toHaveCount(0);

      // On the next page this is the customer it always was: counted, with both tags and no list.
      await page.goto(LIVE + '/sale-booking?bb_debug=1');
      expect(await state(page)).toMatchObject({ live: true, internal: false, optedOut: false, tags: true });
      expect(await vendorScripts(page)).toHaveLength(2);
      expect(await page.evaluate(() => sessionStorage.getItem('bb_debug'))).toBeNull();
      await started(page);
      await expect(events).toHaveCount(0);
    });
  }

  test('gives the pixel a booking\'s hashed contact details on the confirmation page only', async ({ page }) => {
    const em = 'a'.repeat(64);
    const fn = '0123456789abcdef'.repeat(4);
    await page.addInitScript(
      (note) => sessionStorage.setItem('bb_booked', JSON.stringify(note)),
      // `ph` is not a hash and `ln` is the wrong length: neither may be passed on.
      { eid: 'booking-x', at: Date.now(), match: { em, fn, ph: '+16305550142', ln: 'abc', gem: 'b'.repeat(64) } }
    );
    await page.goto(LIVE + '/appointment/confirmed?date=2026-07-24&slot=14:30');
    expect((await metaQueue(page))!.slice(0, 3)).toEqual([
      ['set', 'autoConfig', false, META_PIXEL_ID],
      ['init', META_PIXEL_ID, { em, fn }],
      ['track', 'PageView'],
    ]);

    // Any other page starts the pixel with nothing.
    await page.goto(LIVE + '/terms');
    expect((await metaQueue(page))![1]).toEqual(['init', META_PIXEL_ID]);
  });

  test('ignores booking details that are more than 30 minutes old', async ({ page }) => {
    await page.addInitScript(
      (note) => sessionStorage.setItem('bb_booked', JSON.stringify(note)),
      { eid: 'booking-x', at: Date.now() - 31 * 60 * 1000, match: { em: 'a'.repeat(64) } }
    );
    await page.goto(LIVE + '/appointment/confirmed?date=2026-07-24&slot=14:30');
    expect((await metaQueue(page))![1]).toEqual(['init', META_PIXEL_ID]);
  });
});

test.describe('the switch', () => {
  const lastTouch = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('bb_last_touch') ?? 'null'));

  test('turning it off sets a lasting cookie from the server, and turning it on clears it', async ({ page, context }) => {
    // The real route answers, not the canned reply every other test gets.
    await page.route('**/api/privacy', (route) => route.continue());
    await page.goto('/terms?utm_source=google&utm_medium=cpc&gclid=Click123');
    await expect.poll(() => lastTouch(page)).toMatchObject({ gclid: 'Click123' });
    await page.evaluate(() => sessionStorage.setItem('bb_booked', '{"eid":"booking-x"}'));

    await page.getByRole('contentinfo').getByRole('button', { name: 'Your privacy choices' }).click();
    const dialog = page.getByRole('dialog', { name: 'Your privacy choices' });
    const toggle = dialog.getByRole('switch', { name: 'Share my activity with Google and Meta' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByRole('link', { name: 'Privacy policy' })).toHaveAttribute('href', '/privacy-policy');

    let answer = page.waitForResponse('**/api/privacy');
    let reloaded = page.waitForEvent('load');
    await toggle.click();
    const setCookie = (await (await answer).headerValue('set-cookie')) ?? '';
    expect(setCookie).toMatch(/^bb_optout=1;/);
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain(`Max-Age=${OPT_OUT_MAX_AGE_SEC}`);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    // The page head has to read it, and a local run is plain http.
    expect(setCookie).not.toMatch(/HttpOnly|Secure/i);
    await reloaded;
    await started(page);

    // The page came back opted out, with the cookie good for about 395 days.
    expect(await state(page)).toMatchObject({ optedOut: true, gpc: false, tags: false });
    const cookie = (await context.cookies()).find((c) => c.name === 'bb_optout');
    expect(cookie).toMatchObject({ value: '1', path: '/', httpOnly: false });
    expect((cookie!.expires - Date.now() / 1000) / 86400).toBeGreaterThan(390);
    expect((await googleQueue(page))[0]).toEqual(['consent', 'default', DENIED]);
    // What this browser remembered about ad clicks and the last booking is gone.
    const touch = await lastTouch(page);
    expect(touch).toMatchObject({ utm_source: 'google', utm_medium: 'cpc' });
    expect(touch).not.toHaveProperty('gclid');
    expect(await page.evaluate(() => sessionStorage.getItem('bb_booked'))).toBeNull();

    // And back on.
    await page.getByRole('contentinfo').getByRole('button', { name: 'Your privacy choices' }).click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    answer = page.waitForResponse('**/api/privacy');
    reloaded = page.waitForEvent('load');
    await toggle.click();
    expect(await (await answer).headerValue('set-cookie')).toMatch(/^bb_optout=1;.*Max-Age=0/);
    await reloaded;
    await started(page);
    expect(await state(page)).toMatchObject({ optedOut: false });
    expect((await context.cookies()).find((c) => c.name === 'bb_optout')).toBeUndefined();
  });

  test('the dialog closes with Escape and gives the focus back', async ({ page }) => {
    await page.goto('/terms');
    await started(page);
    const link = page.getByRole('contentinfo').getByRole('button', { name: 'Your privacy choices' });
    await link.click();
    const dialog = page.getByRole('dialog', { name: 'Your privacy choices' });
    await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(link).toBeFocused();
  });

  test('the policy link in the dialog closes it, so the policy can be read', async ({ page, context }) => {
    await page.goto('/terms');
    await started(page);
    const link = page.getByRole('contentinfo').getByRole('button', { name: 'Your privacy choices' });
    const dialog = page.getByRole('dialog', { name: 'Your privacy choices' });
    const policy = dialog.getByRole('link', { name: 'Privacy policy' });
    /** Nothing is left locked, blurred or unable to scroll, and the keyboard is on the page, where it started. */
    const pageIsUsable = async () => {
      await expect(dialog).toBeHidden();
      await expect(page.locator('[inert]')).toHaveCount(0);
      expect(await page.evaluate(() => document.body.style.overflow)).toBe('');
      await expect(link).toBeFocused();
    };

    // The footer and its dialog stay in place while the page above them changes.
    await link.click();
    await policy.click();
    await expect(page).toHaveURL(LOCAL + '/privacy-policy');
    await expect(page.getByRole('heading', { level: 1, name: 'Privacy Policy' })).toBeVisible();
    await pageIsUsable();

    // Opened on the policy page itself, the link has nowhere to go. It still closes the dialog.
    await link.click();
    await expect(dialog).toBeVisible();
    await policy.click();
    await pageIsUsable();
    await expect(page).toHaveURL(LOCAL + '/privacy-policy');

    // A press that opens the policy in a new tab leaves this page, and the switch, as they were.
    await page.goto('/terms');
    await started(page);
    await link.click();
    const tab = context.waitForEvent('page');
    await policy.click({ modifiers: ['ControlOrMeta'] });
    await expect(await tab).toHaveURL(LOCAL + '/privacy-policy');
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(LOCAL + '/terms');
  });

  test('from the press on, nothing more is sent, even while the server is still answering', async ({ page }) => {
    // The server takes its time. The page reloads only once it has answered.
    let answer = () => {};
    const waiting = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/api/privacy', async (route) => {
      await waiting;
      await route.fulfill({ status: 204 });
    });
    const sent = await watch(page);
    const posts = trackPosts(page);
    await page.goto(LIVE + '/products/dream');
    await expect.poll(async () => (await googleQueue(page)).some((e) => e[1] === 'view_item')).toBe(true);
    await expect.poll(() => posts.length).toBe(1);
    expect(sent).toEqual([]);
    expect(await analyticsOff(page)).toBeUndefined();

    await page.getByRole('contentinfo').getByRole('button', { name: 'Your privacy choices' }).click();
    const dialog = page.getByRole('dialog', { name: 'Your privacy choices' });
    const toggle = dialog.getByRole('switch', { name: 'Share my activity with Google and Meta' });
    const reloaded = page.waitForEvent('load');
    await toggle.click();

    // The switch shows the new choice at once and cannot be pressed twice.
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(toggle).toBeDisabled();
    await expect(dialog.getByRole('status')).toHaveText('Saving');
    expect(await state(page)).toMatchObject({ live: true, optedOut: true, tags: false });

    // A video that happens to start in the wait is not reported to anyone.
    await playVideo(page, 'during_the_wait');
    await expect.poll(() => names(sent)).toEqual(['skipped:video_start']);
    expect((await googleQueue(page)).filter((e) => e[1] === 'video_start')).toEqual([]);
    // Both tags were told to stop, and that was the last thing they were told.
    // This used to refuse only the four ad kinds of storage and leave Google
    // Analytics running until the reload, which is itself a page being left:
    // Analytics would have sent its closing hit after the visitor said stop.
    await expectTagsStopped(page);
    expect(posts).toHaveLength(1);

    answer();
    await reloaded;
    expect(await state(page)).toMatchObject({ optedOut: true, tags: false });
    expect(await vendorScripts(page)).toEqual([]);
  });

  test('is off and locked when the browser sends Global Privacy Control', async ({ page, context }) => {
    await withGpc(context);
    await page.goto('/privacy-choices');
    const toggle = page.getByRole('switch', { name: 'Share my activity with Google and Meta' });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(toggle).toBeDisabled();
    await expect(page.getByRole('main').getByRole('status')).toHaveText("Your browser's Global Privacy Control is on");
    await expect(
      page.getByRole('contentinfo').getByRole('button', { name: 'Your privacy choices: opt-out signal honored' })
    ).toBeVisible();
  });

  test('is off and locked for a visitor in Europe', async ({ browser }) => {
    const context = await browser.newContext({ timezoneId: 'Europe/Paris' });
    try {
      const page = await context.newPage();
      await page.goto(LOCAL + '/privacy-choices');
      const toggle = page.getByRole('switch', { name: 'Share my activity with Google and Meta' });
      await expect(toggle).toHaveAttribute('aria-checked', 'false');
      await expect(toggle).toBeDisabled();
      await expect(page.getByRole('main').getByRole('status')).toHaveText('Off for visitors in Europe');
    } finally {
      await context.close();
    }
  });

  test('gives no answer before the page has started, and none to a browser that runs no script', async ({ browser }) => {
    // The page as the server sends it is the same for every visitor, opted out or not.
    const context = await browser.newContext({ javaScriptEnabled: false });
    try {
      const page = await context.newPage();
      await page.goto(LOCAL + '/privacy-choices');
      const toggle = page.getByRole('switch', { name: 'Share my activity with Google and Meta' });
      await expect(toggle).toBeDisabled();
      await expect(toggle).toHaveAttribute('aria-checked', 'false');
      await expect(page.getByRole('main').getByText(/^(On|Off)$/)).toHaveCount(0);
      await expect(page.getByRole('main').getByRole('status')).toHaveText('');
    } finally {
      await context.close();
    }
  });

  test('works from its own page, which no other site may put in a frame', async ({ page, request }) => {
    const res = await request.get(LOCAL + '/privacy-choices');
    expect(res.headers()['content-security-policy']).toBe("frame-ancestors 'self'");

    await page.goto('/privacy-choices');
    await started(page);
    const toggle = page.getByRole('switch', { name: 'Share my activity with Google and Meta' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    const reloaded = page.waitForEvent('load');
    await toggle.click();
    await reloaded;
    // The canned server reply sets no cookie; the page's own copy already holds.
    expect(await state(page)).toMatchObject({ optedOut: true });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(toggle).toBeEnabled();
  });

  test('the cookie is renewed once a day, and only for a visitor who has it', async ({ page, context }) => {
    const bodies: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).pathname === '/api/privacy') bodies.push(r.postData() ?? '');
    });
    await page.goto('/terms');
    await started(page);
    expect(bodies).toEqual([]);

    await context.addCookies([{ name: 'bb_optout', value: '1', url: LOCAL }]);
    await page.goto('/terms');
    await expect.poll(() => bodies).toEqual(['{"refresh":true}']);
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('bb_optout_refreshed')))
      .toBe(new Date().toISOString().slice(0, 10));
    await page.goto('/faq');
    await started(page);
    expect(bodies).toHaveLength(1);
  });
});

test.describe('a page that was already open when the visitor said no', () => {
  // The page head works the switches out once, as the page loads. Each test
  // here opens a page as an ordinary visitor on the live site, with both tags
  // running, and only then lets the "no" happen somewhere else. The page must
  // find out by itself and switch its tags off where it stands.

  /** An ordinary visitor's page on the live site: both tags loaded, nothing held back. */
  async function openWithTags(page: Page, path: string) {
    await page.goto(LIVE + path);
    await started(page);
    expect(await state(page)).toMatchObject({ live: true, internal: false, optedOut: false, tags: true });
    expect(await vendorScripts(page)).toHaveLength(2);
    expect(await analyticsOff(page)).toBeUndefined();
  }

  /** The opt-out cookie turns up in the browser without this page being told: set in another tab, or by the server. */
  const optOutElsewhere = (context: BrowserContext) => context.addCookies([{ name: 'bb_optout', value: '1', url: LIVE }]);

  test('the switch pressed in another tab stops this one before anybody touches it', async ({ page, context }) => {
    const sent = await watch(page);
    const posts = trackPosts(page);
    await openWithTags(page, '/products');

    const other = await context.newPage();
    await other.goto(LIVE + '/privacy-choices');
    await started(other);
    const reloaded = other.waitForEvent('load');
    await other.getByRole('main').getByRole('switch', { name: 'Share my activity with Google and Meta' }).click();
    await reloaded;

    // The first tab heard of it and stopped: nobody pressed anything there, and it had nothing to send.
    await expect.poll(() => state(page)).toMatchObject({ optedOut: true, tags: false });
    await expectTagsStopped(page);
    expect(names(sent)).toEqual([]);

    // What the visitor does there next goes to nobody: not to Google, not to Meta, not to our server.
    await page.locator('main a[href="/products/dream"]').first().click();
    await page.waitForURL(LIVE + '/products/dream');
    await expect.poll(() => names(sent)).toEqual(expect.arrayContaining(['skipped:view_item', 'skipped:ViewContent']));
    await page.getByRole('button', { name: 'Add to Cart' }).first().click();
    await expect.poll(() => names(sent)).toEqual(expect.arrayContaining(['skipped:add_to_cart', 'skipped:AddToCart']));
    expect(names(sent).filter((n) => !n.startsWith('skipped:'))).toEqual([]);
    const steps = ['view_item', 'add_to_cart', 'ViewContent', 'AddToCart'];
    expect((await googleQueue(page)).filter((e) => steps.includes(String(e[1])))).toEqual([]);
    expect((await metaQueue(page))!.filter((e) => steps.includes(String(e[1])))).toEqual([]);
    await page.waitForTimeout(300);
    expect(posts).toEqual([]);
    // Still the last thing either tag was told.
    await expectTagsStopped(page);
  });

  test('every send asks again first', async ({ page, context }) => {
    const sent = await watch(page);
    await openWithTags(page, '/terms');
    await optOutElsewhere(context);
    // Nothing has told the page yet.
    expect(await state(page)).toMatchObject({ optedOut: false, tags: true });

    await playVideo(page, 'after_the_choice');
    await expect.poll(() => names(sent)).toEqual(['skipped:video_start']);
    expect(await state(page)).toMatchObject({ optedOut: true, tags: false });
    expect((await googleQueue(page)).filter((e) => e[1] === 'video_start')).toEqual([]);
    await expectTagsStopped(page);
  });

  /** The ways a page is shown again with nothing of ours being sent. Each must ask again by itself. */
  const SHOWN_AGAIN: Array<{ how: string; show: (page: Page) => Promise<void> }> = [
    {
      // The browser kept the page as it was, tags and all, and the Back button brought it back.
      how: 'brought back by the Back button',
      show: (page) => page.evaluate(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))),
    },
    {
      how: 'looked at again after another tab',
      show: (page) => page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange'))),
    },
    {
      how: 'told that another tab changed what the site stores',
      show: (page) => page.evaluate(() => void window.dispatchEvent(new StorageEvent('storage', { key: 'bb_optout_refreshed' }))),
    },
    {
      // Moving inside the site does not load a page, so the page head does not run again.
      how: 'moved to another page of the site by a link',
      show: async (page) => {
        await page.getByRole('contentinfo').getByRole('link', { name: 'Privacy Policy' }).click();
        await page.waitForURL(LIVE + '/privacy-policy');
      },
    },
    {
      // No click and no Back button: only the new address itself can tell the page.
      how: 'moved to another page by the site itself',
      show: (page) => page.evaluate(() => history.pushState(null, '', '/privacy-policy')),
    },
  ];
  for (const { how, show } of SHOWN_AGAIN) {
    test(`a page ${how} asks again, with nothing to send`, async ({ page, context }) => {
      const sent = await watch(page);
      const loads: string[] = [];
      page.on('load', () => loads.push(page.url()));
      await openWithTags(page, '/terms');
      await optOutElsewhere(context);
      expect(await state(page)).toMatchObject({ optedOut: false, tags: true });

      await show(page);
      await expect.poll(() => state(page)).toMatchObject({ optedOut: true, gpc: false, consentRegion: false, internal: false, tags: false });
      await expectTagsStopped(page);
      // It found out by asking, not because an event of ours happened to come along,
      // and not because the page was loaded afresh.
      expect(names(sent)).toEqual([]);
      expect(loads).toEqual([LIVE + '/terms']);
    });
  }

  // Both tags watch the page's address and send a page view of their own the
  // moment it changes. A page that asked again only once it had changed would
  // let that one through, so the tags must be off already when it does.
  for (const how of ['a link', 'the Back button'] as const) {
    test(`moving to another page by ${how} stops the tags before the address changes`, async ({ page }) => {
      // Stands where the two tags stand: told of every new address as it appears.
      await page.addInitScript((id) => {
        const w = window as unknown as Record<string, unknown> & { addressChanges: string[] };
        w.addressChanges = [];
        const note = () => w.addressChanges.push(`${location.pathname}: Analytics ${w[`ga-disable-${id}`] === true ? 'off' : 'on'}, tags ${window.__bb?.tags}`);
        window.addEventListener('popstate', note);
        const move = history.pushState;
        history.pushState = function (...args: Parameters<History['pushState']>) {
          move.apply(this, args);
          note();
        };
      }, GA_MEASUREMENT_ID);
      const addressChanges = () => page.evaluate(() => (window as unknown as { addressChanges: string[] }).addressChanges);
      const signalOn = () =>
        page.evaluate(() => {
          Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true, configurable: true });
        });
      const toPolicy = async () => {
        await page.getByRole('contentinfo').getByRole('link', { name: 'Privacy Policy' }).click();
        await page.waitForURL(LIVE + '/privacy-policy');
      };
      await openWithTags(page, '/terms');

      if (how === 'a link') {
        await signalOn();
        await toPolicy();
        expect(await addressChanges()).toEqual(['/privacy-policy: Analytics off, tags false']);
      } else {
        await toPolicy();
        await signalOn();
        await page.evaluate(() => history.back());
        await page.waitForURL(LIVE + '/terms');
        // The first move was made by an ordinary visitor and is reported like anyone's.
        await expect.poll(addressChanges).toEqual(['/privacy-policy: Analytics on, tags true', '/terms: Analytics off, tags false']);
      }
      await expectTagsStopped(page);
    });
  }

  test('Global Privacy Control turned on during the visit counts from the next page of the site', async ({ page }) => {
    const sent = await watch(page);
    await openWithTags(page, '/terms');
    // The visitor switches it on in the browser's settings, with this page open.
    await page.evaluate(() => {
      Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true, configurable: true });
    });
    await page.getByRole('contentinfo').getByRole('link', { name: 'Privacy Policy' }).click();
    await page.waitForURL(LIVE + '/privacy-policy');

    await expect.poll(() => state(page)).toMatchObject({ gpc: true, optedOut: true, tags: false });
    await expectTagsStopped(page);
    expect(names(sent)).toEqual([]);
    // The footer says so, as it does on a page loaded with the signal on.
    await expect(
      page.getByRole('contentinfo').getByRole('button', { name: 'Your privacy choices: opt-out signal honored' })
    ).toBeVisible();
  });

  test('a device that moves onto European time during the visit counts from the next page of the site', async ({ browser }) => {
    // No time zone is forced on this browser to begin with, so it can be given one half way through.
    const context = await browser.newContext({ timezoneId: undefined });
    try {
      const page = await context.newPage();
      const sent = await watch(page);
      await openWithTags(page, '/terms');
      const clock = await context.newCDPSession(page);
      await clock.send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/Paris' });
      expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('Europe/Paris');

      await page.getByRole('contentinfo').getByRole('link', { name: 'Privacy Policy' }).click();
      await page.waitForURL(LIVE + '/privacy-policy');
      await expect.poll(() => state(page)).toMatchObject({ gpc: false, consentRegion: true, optedOut: true, tags: false });
      await expectTagsStopped(page);
      expect(names(sent)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('a form sent from such a page tells the server what the page now knows', async ({ browser }) => {
    // Only the page can see the time zone. The server sees a country, and an American one here.
    const context = await browser.newContext({ timezoneId: undefined });
    try {
      const page = await context.newPage();
      const bodies: Array<Record<string, unknown>> = [];
      page.on('request', (r) => {
        if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/subscribe') bodies.push(r.postDataJSON());
      });
      await openWithTags(page, '/terms');
      const clock = await context.newCDPSession(page);
      await clock.send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/Paris' });

      const form = page.getByRole('contentinfo').locator('form[action="/api/subscribe"]');
      await form.getByLabel('Email').fill('late.traveller@example.com');
      await form.locator('button[type="submit"]').click();
      await expect.poll(() => bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({ email: 'late.traveller@example.com', optedOut: true });
      expect(await state(page)).toMatchObject({ consentRegion: true, optedOut: true, tags: false });
    } finally {
      await context.close();
    }
  });

  test('the switch on a page that was already open shows the "no" given elsewhere', async ({ page, context }) => {
    await page.goto('/privacy-choices');
    await started(page);
    const toggle = page.getByRole('main').getByRole('switch', { name: 'Share my activity with Google and Meta' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');

    await context.addCookies([{ name: 'bb_optout', value: '1', url: LOCAL }]);
    await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
    // Off, by the visitor's own choice, so it can be turned back on here.
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(toggle).toBeEnabled();
    await expect(page.getByRole('main').getByRole('status')).toHaveText('');
    expect(await state(page)).toMatchObject({ optedOut: true, tags: false });
  });
});

test.describe('a browser that keeps no cookies', () => {
  // "Block all cookies" in Safari or Firefox, or a block for this one site. The
  // opt-out is remembered in a cookie, so in such a browser the switch seemed
  // to work and was forgotten on the next page, which shared again. The browser
  // is now treated as having said no.

  /**
   * What such a browser does to a page: there is never a cookie to read, and
   * one that is written is dropped without a word. (It still says cookies are
   * enabled, which is why the site tries the jar and does not ask.)
   */
  const keepNoCookies = (context: BrowserContext) =>
    context.addInitScript(() => {
      Object.defineProperty(Document.prototype, 'cookie', { configurable: true, get: () => '', set: () => {} });
    });

  /** Keep a list of every cookie the page's own code writes, and write it all the same. */
  const noteCookieWrites = (context: BrowserContext) =>
    context.addInitScript(() => {
      const real = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
      const written: string[] = [];
      (window as unknown as { cookiesWritten: string[] }).cookiesWritten = written;
      Object.defineProperty(Document.prototype, 'cookie', {
        configurable: true,
        get() {
          return real.get!.call(this);
        },
        set(value: string) {
          written.push(value);
          real.set!.call(this, value);
        },
      });
    });
  const cookiesWritten = (page: Page) => page.evaluate(() => (window as unknown as { cookiesWritten: string[] }).cookiesWritten);

  /**
   * Another tab of the site at the same cookies: it takes this page's first
   * try-out cookie away before the page can look for it. For real this needs
   * two pages at it within a fraction of a millisecond, so it is staged here.
   */
  const anotherTabTakesTheFirstTry = (context: BrowserContext) =>
    context.addInitScript(() => {
      const real = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
      let taken = false;
      Object.defineProperty(Document.prototype, 'cookie', {
        configurable: true,
        get() {
          return real.get!.call(this);
        },
        set(value: string) {
          real.set!.call(this, value);
          if (taken || !value.startsWith('bb_cookie_test=1;')) return;
          taken = true;
          real.set!.call(this, 'bb_cookie_test=; Path=/; Max-Age=0');
        },
      });
    });

  test('is treated as having said no: no tag, nothing sent, and its forms tell the server', async ({ page, context }) => {
    await keepNoCookies(context);
    const sent = await watch(page);
    const posts = trackPosts(page);
    const signups: Array<Record<string, unknown>> = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/subscribe') signups.push(r.postDataJSON());
    });

    await page.goto(LIVE + '/products/dream');
    expect(await page.evaluate(() => navigator.cookieEnabled)).toBe(true);
    expect(await state(page)).toEqual({ live: true, internal: false, gpc: false, consentRegion: false, optedOut: true, tags: false });
    expect(await googleQueue(page)).toEqual([
      ['consent', 'default', DENIED],
      ['set', 'ads_data_redaction', true],
      ['set', 'allow_ad_personalization_signals', false],
    ]);
    expect(await metaQueue(page)).toBeUndefined();
    expect(await vendorScripts(page)).toEqual([]);
    await expect.poll(() => names(sent)).toEqual(expect.arrayContaining(['skipped:view_item', 'skipped:ViewContent']));
    expect(names(sent).filter((n) => !n.startsWith('skipped:'))).toEqual([]);

    // The server cannot see that this browser keeps no cookies. The form says it.
    await started(page);
    const form = page.getByRole('contentinfo').locator('form[action="/api/subscribe"]');
    await form.getByLabel('Email').fill('no.cookies@example.com');
    await form.locator('button[type="submit"]').click();
    await expect.poll(() => signups).toHaveLength(1);
    expect(signups[0]).toMatchObject({ email: 'no.cookies@example.com', optedOut: true });
    expect(posts).toEqual([]);
  });

  test('the switch is off and locked, and says why', async ({ page, context }) => {
    await keepNoCookies(context);
    await page.goto('/privacy-choices');
    const toggle = page.getByRole('main').getByRole('switch', { name: 'Share my activity with Google and Meta' });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(toggle).toBeDisabled();
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Off: this browser keeps no cookies');
    await expect(page.getByRole('main').getByText('Off', { exact: true })).toBeVisible();

    // The same from the footer of any page.
    await page.goto('/terms');
    await started(page);
    await page.getByRole('contentinfo').getByRole('button', { name: 'Your privacy choices' }).click();
    const dialog = page.getByRole('dialog', { name: 'Your privacy choices' });
    await expect(dialog.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    await expect(dialog.getByRole('switch')).toBeDisabled();
    await expect(dialog.getByRole('status')).toHaveText('Off: this browser keeps no cookies');
  });

  test('a browser that will not show its cookies at all is treated the same', async ({ page, context }) => {
    await context.addInitScript(() => {
      const refuse = () => {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      };
      Object.defineProperty(Document.prototype, 'cookie', { configurable: true, get: refuse, set: refuse });
    });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.goto(LIVE + '/privacy-choices');
    expect(await state(page)).toMatchObject({ live: true, optedOut: true, tags: false });
    expect((await googleQueue(page))[0]).toEqual(['consent', 'default', DENIED]);
    expect(await vendorScripts(page)).toEqual([]);
    const toggle = page.getByRole('main').getByRole('switch', { name: 'Share my activity with Google and Meta' });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(toggle).toBeDisabled();
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Off: this browser keeps no cookies');
    expect(errors).toEqual([]);
  });

  test('an ordinary first visit is not taken for one, and the try-out cookie is gone again', async ({ page, context }) => {
    await noteCookieWrites(context);
    await page.goto(LIVE + '/privacy-choices');
    // No cookie yet, cookies allowed: an ordinary visitor, both tags, a switch that works.
    expect(await state(page)).toEqual({ live: true, internal: false, gpc: false, consentRegion: false, optedOut: false, tags: true });
    expect((await googleQueue(page))[0]).toEqual(['consent', 'default', GRANTED]);
    expect(await vendorScripts(page)).toHaveLength(2);
    const toggle = page.getByRole('main').getByRole('switch', { name: 'Share my activity with Google and Meta' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(toggle).toBeEnabled();
    await expect(page.getByRole('main').getByRole('status')).toHaveText('');

    // The jar was tried once, with a cookie that would not have lasted a minute, and it was taken out again at once.
    expect(await cookiesWritten(page)).toEqual([
      'bb_cookie_test=1; Path=/; Max-Age=60; SameSite=Lax',
      'bb_cookie_test=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax',
    ]);
    expect(await page.evaluate(() => document.cookie)).toBe('');
    expect(await context.cookies()).toEqual([]);

    // A browser that already shows a cookie has answered the question. Nothing is tried.
    await context.addCookies([{ name: 'theme', value: 'dark', url: LIVE }]);
    await page.goto(LIVE + '/terms');
    await started(page);
    expect(await state(page)).toMatchObject({ optedOut: false, tags: true });
    expect(await cookiesWritten(page)).toEqual([]);
    expect((await context.cookies()).map((c) => c.name)).toEqual(['theme']);
  });

  test('a first visit with several pages opening at once is not taken for one either', async ({ page, context }) => {
    await anotherTabTakesTheFirstTry(context);
    await page.goto(LIVE + '/terms?gclid=ClickFromAnAd123');
    // An ordinary visitor from an ad: both tags, and the click is remembered.
    // (One missed look used to leave the tags off and delete the click id for good.)
    expect(await state(page)).toEqual({ live: true, internal: false, gpc: false, consentRegion: false, optedOut: false, tags: true });
    expect(await vendorScripts(page)).toHaveLength(2);
    await started(page);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('bb_last_touch') ?? '')).toContain('"gclid":"ClickFromAnAd123"');
    expect(await page.evaluate(() => document.cookie)).toBe('');
  });

  test('sharing turned back on in another tab is not taken for one either', async ({ page, context }) => {
    // The visitor had said no, so this page opened with the choice in its jar and tried nothing.
    await context.addCookies([{ name: 'bb_optout', value: '1', url: LIVE }]);
    await anotherTabTakesTheFirstTry(context);
    await page.goto(LIVE + '/terms');
    await started(page);
    expect(await state(page)).toMatchObject({ optedOut: true, tags: false });

    // Then sharing is turned back on in another tab, which leaves the jar empty.
    // This page asks the jar why sharing is off, just as the other tab's page is trying it.
    await context.clearCookies();
    await page.getByRole('contentinfo').getByRole('button', { name: 'Your privacy choices' }).click();
    const dialog = page.getByRole('dialog', { name: 'Your privacy choices' });
    await expect(dialog.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    await expect(dialog.getByRole('switch')).toBeEnabled();
    await expect(dialog.getByRole('status')).toHaveText('');
    expect(await page.evaluate(() => document.cookie)).toBe('');
  });

  test('the switch still works in a browser with no cookie yet, and the jar is not tried a second time', async ({ page, context }) => {
    await noteCookieWrites(context);
    // The server takes its time, so the page that was open at the press is still there to look at.
    let answer = () => {};
    const waiting = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/api/privacy', async (route) => {
      await waiting;
      await route.fulfill({ status: 204 });
    });
    await page.goto(LIVE + '/privacy-choices');
    await started(page);
    const toggle = page.getByRole('main').getByRole('switch', { name: 'Share my activity with Google and Meta' });
    const reloaded = page.waitForEvent('load');
    await toggle.click();
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Saving');
    // Since the page head tried the jar, the page has written one cookie: the choice itself.
    const written = await cookiesWritten(page);
    expect(written.map((cookie) => cookie.split('=')[0])).toEqual(['bb_cookie_test', 'bb_cookie_test', 'bb_optout']);
    expect(written[2]).toBe(`bb_optout=1; Path=/; Max-Age=${OPT_OUT_MAX_AGE_SEC}; SameSite=Lax`);

    answer();
    await reloaded;
    await started(page);
    // Off by the visitor's own choice: unlocked, and with no word about cookies.
    expect(await state(page)).toMatchObject({ optedOut: true, gpc: false, consentRegion: false, tags: false });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(toggle).toBeEnabled();
    await expect(page.getByRole('main').getByRole('status')).toHaveText('');
    expect((await context.cookies()).map((c) => c.name)).toEqual(['bb_optout']);
    // The cookie is there to be read, so nothing needed trying on this page.
    expect(await cookiesWritten(page)).toEqual([]);
  });
});

test.describe('what an opted-out browser keeps from earlier visits', () => {
  /** What the Google and Meta tags left in this browser on visits when they were allowed to load. */
  const VENDOR = ['_ga', '_ga_QTPQJDTM2Z', '_gid', '_gcl_au', '_gcl_aw', '_fbp', '_fbc'];
  /** Nobody's ad identifier, though some are named almost like one. Never to be touched. */
  const OTHERS = ['theme', '__stripe_mid', '_gaming', '_fbpx', 'my_ga'];
  const DAY = 24 * 60 * 60 * 1000;

  /**
   * Every cookie above, twice over: one for this exact address, and one for
   * mybusby.com and everything under it, which is where the tags put theirs.
   */
  async function leaveCookies(context: BrowserContext) {
    const all = [...VENDOR, ...OTHERS];
    await context.addCookies([
      ...all.map((name) => ({ name, value: `here-${name}`, url: LIVE })),
      ...all.map((name) => ({ name, value: `wide-${name}`, domain: '.mybusby.com', path: '/' })),
    ]);
  }
  const both = (cookies: string[]) => cookies.flatMap((name) => [`${name}=here-${name}`, `${name}=wide-${name}`]).sort();
  const cookiesLeft = async (context: BrowserContext, cookies: string[]) =>
    (await context.cookies())
      .filter((c) => cookies.includes(c.name))
      .map((c) => `${c.name}=${c.value}`)
      .sort();

  type Stored = Record<string, string>;
  /** Two ad clicks this browser remembered while it was not opted out. */
  function earlierVisits(): { first: Stored; last: Stored; path: Stored[] } {
    const google = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring', gad_source: '1', gad_campaignid: '2233', gclid: 'GoogleClick1', referrer: 'https://www.google.com/', landing: '/sale-booking', at: new Date(Date.now() - 9 * DAY).toISOString() };
    const meta = { utm_source: 'instagram', utm_medium: 'paid_social', fbclid: 'MetaClick2', ttclid: 'TikTokClick3', landing: '/', at: new Date(Date.now() - 2 * DAY).toISOString() };
    return { first: google, last: meta, path: [google, meta] };
  }
  /**
   * The same arrivals with only the click ids gone: which ad it was stays, which
   * click does not. In place of its ids each arrival names the kinds it had
   * ("gclid" for the first, "fbclid ttclid" for the second), so it is still
   * known to have been an ad.
   */
  function withoutClickIds(visits: ReturnType<typeof earlierVisits>) {
    const ids = ['gclid', 'fbclid', 'ttclid'];
    const strip = (touch: Stored) => ({
      ...Object.fromEntries(Object.entries(touch).filter(([key]) => !ids.includes(key))),
      click_kinds: ids.filter((key) => key in touch).join(' '),
    });
    return { first: strip(visits.first), last: strip(visits.last), path: visits.path.map(strip) };
  }
  const store = (visits: ReturnType<typeof earlierVisits>) => {
    localStorage.setItem('bb_first_touch', JSON.stringify(visits.first));
    localStorage.setItem('bb_last_touch', JSON.stringify(visits.last));
    localStorage.setItem('bb_touches', JSON.stringify(visits.path));
  };
  const touchesLeft = (page: Page) =>
    page.evaluate(() => {
      const read = (key: string) => JSON.parse(localStorage.getItem(key) ?? 'null');
      return { first: read('bb_first_touch'), last: read('bb_last_touch'), path: read('bb_touches') };
    });

  /** Open `url` in a browser holding all of the above, and check that only what identifies the visitor is gone. */
  async function expectForgotten(context: BrowserContext, page: Page, url: string) {
    const visits = earlierVisits();
    await leaveCookies(context);
    // In place before the page's own code runs, as on a real return visit.
    await page.addInitScript(store, visits);
    await page.goto(url);
    expect(await state(page)).toMatchObject({ live: true, optedOut: true, tags: false });

    await expect.poll(() => cookiesLeft(context, VENDOR)).toEqual([]);
    expect(await cookiesLeft(context, OTHERS)).toEqual(both(OTHERS));
    await expect.poll(() => touchesLeft(page)).toEqual(withoutClickIds(visits));
    expect(JSON.stringify(await touchesLeft(page))).not.toMatch(/Click\d/);
  }

  /** Open `url` the same way in a browser that is not opted out: nothing may be missing afterwards. */
  async function expectKept(context: BrowserContext, page: Page, url: string) {
    const visits = earlierVisits();
    await leaveCookies(context);
    await page.addInitScript(store, visits);
    await page.goto(url);
    await started(page);
    expect(await state(page)).toMatchObject({ live: true, optedOut: false });
    await page.waitForTimeout(500);
    expect(await cookiesLeft(context, VENDOR)).toEqual(both(VENDOR));
    expect(await cookiesLeft(context, OTHERS)).toEqual(both(OTHERS));
    expect(await touchesLeft(page)).toEqual(visits);
  }

  test('a browser with Global Privacy Control ends up with no Google or Meta cookie and no click id', async ({ page, context }) => {
    await withGpc(context);
    await expectForgotten(context, page, LIVE + '/terms');
  });

  test('so does a browser that used the switch on an earlier visit, and its choice stays', async ({ page, context }) => {
    await context.addCookies([{ name: 'bb_optout', value: '1', url: LIVE }]);
    await expectForgotten(context, page, LIVE + '/faq');
    expect(await cookiesLeft(context, ['bb_optout'])).toEqual(['bb_optout=1']);
  });

  test('so does a browser on European time', async ({ browser }) => {
    const context = await browser.newContext({ timezoneId: 'Europe/Berlin' });
    try {
      await expectForgotten(context, await context.newPage(), LIVE + '/terms');
    } finally {
      await context.close();
    }
  });

  test('a staff page is no different: an opted-out browser signed in to the admin keeps none either', async ({ browser }) => {
    test.skip(!ADMIN.username, 'needs ADMIN_USER and ADMIN_PASSWORD');
    const context = await browser.newContext({ httpCredentials: ADMIN, timezoneId: 'America/Chicago' });
    try {
      await withGpc(context);
      const page = await context.newPage();
      // An address behind the sign-in that needs no database: the gate lets it through, then there is no such page.
      await expectForgotten(context, page, LIVE + '/admin/no-such-page');
      expect(await state(page)).toMatchObject({ internal: true });
    } finally {
      await context.close();
    }
  });

  test('a browser that is not opted out keeps everything', async ({ page, context }) => {
    await expectKept(context, page, LIVE + '/terms');
    expect(await state(page)).toMatchObject({ internal: false, tags: true });
  });

  test('a staff browser is not counted, but it is not opted out: it keeps everything too', async ({ page, context }) => {
    await context.addCookies([{ name: 'bb_internal', value: '1', url: LIVE }]);
    await expectKept(context, page, LIVE + '/terms');
    expect(await state(page)).toMatchObject({ internal: true, tags: false });
  });

  test('a page that was already open when the visitor said no elsewhere clears them where it stands', async ({ page, context }) => {
    const visits = earlierVisits();
    await leaveCookies(context);
    await page.addInitScript(store, visits);
    await page.goto(LIVE + '/terms');
    await started(page);
    await page.evaluate(() => sessionStorage.setItem('bb_booked', '{"eid":"booking-x"}'));
    expect(await state(page)).toMatchObject({ optedOut: false, tags: true });
    expect(await cookiesLeft(context, VENDOR)).toEqual(both(VENDOR));

    // The "no" is given in another tab. This one is looked at again, and nothing is loaded afresh.
    await context.addCookies([{ name: 'bb_optout', value: '1', url: LIVE }]);
    await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
    await expect.poll(() => cookiesLeft(context, VENDOR)).toEqual([]);
    expect(await state(page)).toMatchObject({ optedOut: true, tags: false });
    expect(await cookiesLeft(context, OTHERS)).toEqual(both(OTHERS));
    expect(await cookiesLeft(context, ['bb_optout'])).toEqual(['bb_optout=1']);
    expect(await touchesLeft(page)).toEqual(withoutClickIds(visits));
    // The booking details the pixel would have been given on the confirmation page go too.
    expect(await page.evaluate(() => sessionStorage.getItem('bb_booked'))).toBeNull();
  });

  test('a page that was already open when the browser signed in to the admin is switched off, and keeps everything', async ({ page, context }) => {
    const sent = await watch(page);
    const visits = earlierVisits();
    await leaveCookies(context);
    await page.addInitScript(store, visits);
    await page.goto(LIVE + '/terms');
    await started(page);
    await page.evaluate(() => sessionStorage.setItem('bb_booked', '{"eid":"booking-x"}'));
    expect(await state(page)).toMatchObject({ internal: false, tags: true });

    // The staff cookie arrives from the admin sign-in in another tab.
    await context.addCookies([{ name: 'bb_internal', value: '1', url: LIVE }]);
    await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
    // Staff, so nothing more is sent from here. Not opted out.
    await expect.poll(() => state(page)).toMatchObject({ internal: true, optedOut: false, tags: false });
    await expectTagsStopped(page);
    await playVideo(page, 'staff_now');
    await expect.poll(() => names(sent)).toEqual(['skipped:video_start']);
    expect((await googleQueue(page)).filter((e) => e[1] === 'video_start')).toEqual([]);

    // And so nothing of its is deleted, as on any page a staff browser loads.
    await page.waitForTimeout(500);
    expect(await cookiesLeft(context, VENDOR)).toEqual(both(VENDOR));
    expect(await cookiesLeft(context, OTHERS)).toEqual(both(OTHERS));
    expect(await touchesLeft(page)).toEqual(visits);
    expect(await page.evaluate(() => sessionStorage.getItem('bb_booked'))).toBe('{"eid":"booking-x"}');
  });

  test('pressing the switch clears them at once, before the page reloads', async ({ page, context }) => {
    // The server takes its time, so the page that was open when the switch was pressed is still there to look at.
    let answer = () => {};
    const waiting = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/api/privacy', async (route) => {
      await waiting;
      await route.fulfill({ status: 204 });
    });
    const visits = earlierVisits();
    await leaveCookies(context);
    await page.goto(LIVE + '/terms');
    await started(page);
    await page.evaluate(store, visits);
    await page.evaluate(() => {
      (window as unknown as { pageBeforeReload?: boolean }).pageBeforeReload = true;
    });
    // Not opted out yet, so nothing has been touched.
    expect(await cookiesLeft(context, VENDOR)).toEqual(both(VENDOR));

    await page.getByRole('contentinfo').getByRole('button', { name: 'Your privacy choices' }).click();
    const toggle = page.getByRole('dialog', { name: 'Your privacy choices' }).getByRole('switch', { name: 'Share my activity with Google and Meta' });
    const reloaded = page.waitForEvent('load');
    await toggle.click();
    await expect(toggle).toBeDisabled();

    await expect.poll(() => cookiesLeft(context, VENDOR)).toEqual([]);
    expect(await cookiesLeft(context, OTHERS)).toEqual(both(OTHERS));
    expect(await cookiesLeft(context, ['bb_optout'])).toEqual(['bb_optout=1']);
    expect(await touchesLeft(page)).toEqual(withoutClickIds(visits));
    // All of that on the page as it was: the reload is still waiting for the server.
    expect(await page.evaluate(() => 'pageBeforeReload' in window)).toBe(true);

    answer();
    await reloaded;
    await started(page);
    expect(await page.evaluate(() => 'pageBeforeReload' in window)).toBe(false);
    expect(await state(page)).toMatchObject({ optedOut: true, tags: false });
    expect(await cookiesLeft(context, VENDOR)).toEqual([]);
    expect(await cookiesLeft(context, OTHERS)).toEqual(both(OTHERS));
    expect(await touchesLeft(page)).toEqual(withoutClickIds(visits));
  });
});

test.describe('/api/privacy', () => {
  const url = LOCAL + '/api/privacy';
  const ours = { Origin: LOCAL };

  test('ignores a request from another site', async ({ request }) => {
    const crossSite = await request.post(url, {
      headers: { Origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      data: { optOut: true },
    });
    expect(crossSite.status()).toBe(204);
    expect(crossSite.headers()['set-cookie']).toBeUndefined();

    // A browser's own word on where the request came from beats a matching Origin.
    const sameSiteOnly = await request.post(url, { headers: { ...ours, 'sec-fetch-site': 'same-site' }, data: { optOut: true } });
    expect(sameSiteOnly.headers()['set-cookie']).toBeUndefined();

    // No word at all on where it came from is not proof either.
    const unknown = await request.post(url, { data: { optOut: false } });
    expect(unknown.status()).toBe(204);
    expect(unknown.headers()['set-cookie']).toBeUndefined();
  });

  test('sets and clears the cookie for our own pages', async ({ request }) => {
    const on = await request.post(url, { headers: ours, data: { optOut: true } });
    expect(on.status()).toBe(204);
    expect(on.headers()['set-cookie']).toMatch(new RegExp(`^bb_optout=1; Path=/; .*Max-Age=${OPT_OUT_MAX_AGE_SEC}; SameSite=lax$`, 'i'));

    const off = await request.post(url, { headers: { 'sec-fetch-site': 'same-origin' }, data: { optOut: false } });
    expect(off.headers()['set-cookie']).toMatch(/^bb_optout=1; Path=\/; Max-Age=0; SameSite=lax$/i);

    // Behind https the cookie is marked Secure.
    const secure = await request.post(url, { headers: { ...ours, 'x-forwarded-proto': 'https' }, data: { optOut: true } });
    expect(secure.headers()['set-cookie']).toMatch(/; Secure/i);
    expect(secure.headers()['set-cookie']).not.toMatch(/HttpOnly/i);
  });

  test('renews the cookie only for a browser that already has it', async ({ playwright }) => {
    // A fresh client each time: this one keeps no cookies between calls.
    const fresh = await playwright.request.newContext();
    try {
      const without = await fresh.post(url, { headers: ours, data: { refresh: true } });
      expect(without.status()).toBe(204);
      expect(without.headers()['set-cookie']).toBeUndefined();

      const withCookie = await fresh.post(url, { headers: { ...ours, Cookie: 'theme=dark; bb_optout=1' }, data: { refresh: true } });
      expect(withCookie.headers()['set-cookie']).toContain(`Max-Age=${OPT_OUT_MAX_AGE_SEC}`);
    } finally {
      await fresh.dispose();
    }
  });

  test('answers the same to anything it does not understand', async ({ request }) => {
    for (const data of ['not json', '[]', '{"optOut":"yes"}', '{}', JSON.stringify({ optOut: true, pad: 'x'.repeat(500) })]) {
      const res = await request.post(url, { headers: { ...ours, 'Content-Type': 'application/json' }, data });
      expect(res.status(), data.slice(0, 20)).toBe(204);
      expect(res.headers()['set-cookie'], data.slice(0, 20)).toBeUndefined();
    }
    expect((await request.get(url)).status()).toBe(405);
  });
});

test.describe('the on-page event list', () => {
  test('opens with ?bb_debug=1 off the live site, lists events, and closes', async ({ page }) => {
    await page.goto('/products/dream?bb_debug=1&utm_campaign=' + 'x'.repeat(90));
    // The switch is taken out of the address; the rest of it stays.
    expect(new URL(page.url()).search).toBe('?utm_campaign=' + 'x'.repeat(90));
    expect(await page.evaluate(() => sessionStorage.getItem('bb_debug'))).toBe('1');

    const panel = page.getByRole('region', { name: 'Tracking events' });
    await expect(panel).toBeVisible();
    // Events sent before the list had loaded are there too.
    const row = panel.getByRole('button', { name: /Google view_item/ });
    await expect(row).toBeVisible();
    await expect(row).toContainText('currency, value, items');
    await expect(panel).not.toContainText('USD');
    await row.click();
    await expect(panel).toContainText('USD');
    await expect(row).toHaveAttribute('aria-expanded', 'true');

    // It stays on while moving around the site, until it is closed.
    await page.goto('/terms');
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: 'Close tracking events' }).click();
    await expect(panel).toBeHidden();
    expect(await page.evaluate(() => sessionStorage.getItem('bb_debug'))).toBeNull();

    await page.goto('/terms?bb_debug=1');
    await expect(panel).toBeVisible();
    await page.goto('/terms?bb_debug=0');
    await expect(panel).toBeHidden();
    expect(page.url()).toBe(LOCAL + '/terms');
  });

  test('cuts long values short', async ({ page }) => {
    await page.goto('/terms?bb_debug=1');
    const panel = page.getByRole('region', { name: 'Tracking events' });
    await expect(panel).toContainText('No events yet');
    // A marked button whose name is as long as a label may be.
    const name = 'n'.repeat(64);
    await page.evaluate((cta) => {
      const button = document.createElement('button');
      button.setAttribute('data-track', cta);
      button.textContent = 'Test button';
      document.querySelector('main')!.prepend(button);
    }, name);
    await page.getByRole('button', { name: 'Test button' }).click();
    await panel.getByRole('button', { name: /cta_click/ }).click();
    await expect(panel).toContainText('n'.repeat(60) + '…');
    await expect(panel).not.toContainText('n'.repeat(61));
  });

  for (const [name, width, height] of [['a phone', 390, 780], ['a tablet', 768, 900]] as const) {
    test(`leaves the announcement at the bottom of ${name} screen in reach`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height }, timezoneId: 'America/Chicago' });
      try {
        const page = await context.newPage();
        await page.goto(LOCAL + '/products/dream?bb_debug=1');
        const panel = page.getByRole('region', { name: 'Tracking events' });
        const notice = page.getByRole('region', { name: 'Site announcement' }).getByRole('link');
        await expect(panel.getByRole('button', { name: /Google view_item/ })).toBeVisible();
        await expect(notice).toBeVisible();
        const list = (await panel.boundingBox())!;
        const link = (await notice.boundingBox())!;
        // The list ends above the notice, and stays on the screen.
        expect(list.y + list.height).toBeLessThanOrEqual(link.y);
        expect(list.y).toBeGreaterThan(0);
        // And the notice can be pressed.
        await notice.click({ trial: true });
      } finally {
        await context.close();
      }
    });
  }

  test('cannot be opened by a customer on the live site, only by staff', async ({ page, context }) => {
    await page.goto(LIVE + '/terms?bb_debug=1');
    expect(await page.evaluate(() => sessionStorage.getItem('bb_debug'))).toBeNull();
    expect(new URL(page.url()).search).toBe('?bb_debug=1');
    await started(page);
    await expect(page.getByRole('region', { name: 'Tracking events' })).toHaveCount(0);

    // A page that is never counted is no key to it either: the showroom's video page is public.
    await page.goto(LIVE + '/showroom/videos?bb_debug=1');
    expect(await state(page)).toMatchObject({ internal: true });
    expect(await page.evaluate(() => sessionStorage.getItem('bb_debug'))).toBeNull();
    expect(new URL(page.url()).search).toBe('?bb_debug=1');
    await started(page);
    await expect(page.getByRole('region', { name: 'Tracking events' })).toHaveCount(0);

    // Only the cookie a browser gets by signing in to the admin opens it.
    await context.addCookies([{ name: 'bb_internal', value: '1', url: LIVE }]);
    await page.goto(LIVE + '/terms?bb_debug=1');
    await expect(page.getByRole('region', { name: 'Tracking events' })).toBeVisible();
    expect(page.url()).toBe(LIVE + '/terms');
  });
});

test.describe('the pieces, by themselves', () => {
  test('the head script is plain text that cannot end its own script element', () => {
    const script = headSnippet();
    expect(script.toLowerCase()).not.toContain('</script');
    expect(script).not.toContain('<!--');
    // The same for every visitor, so every page stays static.
    expect(headSnippet()).toBe(script);
    // It must parse in a browser that knows nothing newer than 2009's JavaScript.
    expect(() => new Function(script)).not.toThrow();
    expect(script).not.toMatch(/=>|`|\b(let|const)\b/);
  });

  test('the head script never breaks the page, and treats a browser that cannot hold the choice as having said no', () => {
    const refuse = () => {
      throw new Error('blocked');
    };
    type Jar = { read: () => string; write?: (cookie: string) => void };
    /** A jar that keeps what it is given, as a browser does: "name=value" until a write with a life of zero takes it out. */
    function keepingJar(): Jar {
      const kept = new Map<string, string>();
      return {
        read: () => [...kept].map(([name, value]) => `${name}=${value}`).join('; '),
        write: (cookie) => {
          const [pair, ...rest] = cookie.split(';').map((part) => part.trim());
          const [name, value] = pair.split('=');
          if (rest.some((part) => /^max-age=0$/i.test(part))) kept.delete(name);
          else kept.set(name, value);
        },
      };
    }
    /** The same jar with other tabs of the site at it: the first `times` try-outs are taken away before they can be looked for. */
    function sharedJar(times: number): Jar {
      const jar = keepingJar();
      let left = times;
      return {
        read: jar.read,
        write: (cookie) => {
          jar.write!(cookie);
          if (cookie.startsWith('bb_cookie_test=1;') && left-- > 0) jar.write!('bb_cookie_test=; Max-Age=0');
        },
      };
    }
    /** A jar with these cookies in it from an earlier visit. Nothing is tried on it, so it need not keep anything. */
    const holding = (cookies: string): Jar => ({ read: () => cookies });

    /**
     * Run the script as the live site would, in a browser that refuses history
     * and the time zone. Storage is refused too, unless the test hands one in
     * to see what the script puts there.
     */
    function run(jar: Jar, at: { pathname?: string; protocol?: string; storage?: Map<string, string> } = {}) {
      const queue: unknown[] = [];
      const written: string[] = [];
      const store = at.storage;
      const fakeWindow = {
        dataLayer: queue,
        location: { hostname: 'www.mybusby.com', pathname: at.pathname ?? '/terms', search: '?bb_debug=1', hash: '', protocol: at.protocol ?? 'https:' },
        navigator: {},
        history: { state: null, replaceState: refuse },
        get sessionStorage() {
          if (!store) return refuse();
          return { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
        },
      };
      const asked: string[] = [];
      const fakeDocument = {
        get cookie() {
          return jar.read();
        },
        set cookie(value: string) {
          written.push(value);
          jar.write?.(value);
        },
        referrer: 'not a url',
        head: { appendChild: (el: { src: string }) => asked.push(el.src) },
        createElement: () => ({}),
        getElementsByTagName: () => [{ parentNode: { insertBefore: (el: { src: string }) => asked.push(el.src) } }],
      };
      const script = new Function('window', 'document', 'Intl', headSnippet());
      expect(() => script(fakeWindow, fakeDocument, { DateTimeFormat: refuse })).not.toThrow();
      const bb = (fakeWindow as unknown as { __bb: Record<string, boolean> }).__bb;
      const first = Array.from(queue[0] as ArrayLike<unknown>);
      return { bb, asked, first, written, adStorage: (first[2] as { ad_storage: string }).ad_storage };
    }

    // Cookies readable, everything else refused: an ordinary live visitor, both tags asked for.
    const open = run(holding('theme=dark'));
    expect(open.bb).toMatchObject({ live: true, internal: false, optedOut: false, tags: true });
    expect(open.first.slice(0, 2)).toEqual(['consent', 'default']);
    expect(open.adStorage).toBe('granted');
    expect(open.asked).toHaveLength(2);
    // The jar has shown that it keeps cookies, so it is not tried.
    expect(open.written).toEqual([]);

    // The opt-out cookie is read whatever else is in the jar.
    expect(run(holding('a=1; bb_optout=1; b=2')).bb).toMatchObject({ optedOut: true, tags: false });
    expect(run(holding('xbb_optout=1; bb_optout=10')).bb).toMatchObject({ optedOut: false, tags: true });
    expect(run(holding('bb_internal=1')).bb).toMatchObject({ internal: true, optedOut: false, tags: false });

    // A first visit: nothing in the jar yet. The jar is tried, it works, and the
    // visitor is an ordinary one. The try-out cookie is short-lived, marked
    // Secure on the live site, and gone again afterwards.
    const firstVisit = keepingJar();
    const fresh = run(firstVisit);
    expect(fresh.bb).toMatchObject({ live: true, internal: false, optedOut: false, tags: true });
    expect(fresh.adStorage).toBe('granted');
    expect(fresh.asked).toHaveLength(2);
    expect(fresh.written).toEqual([
      'bb_cookie_test=1; Path=/; Max-Age=60; SameSite=Lax; Secure',
      'bb_cookie_test=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax; Secure',
    ]);
    expect(firstVisit.read()).toBe('');
    // Plain http (a local run) cannot set a Secure cookie, so it is not asked for there.
    expect(run(keepingJar(), { protocol: 'http:' }).written[0]).toBe('bb_cookie_test=1; Path=/; Max-Age=60; SameSite=Lax');

    // Several of our pages opened at once, each trying the same jar: one can take
    // the try-out cookie away just before this one looks. That is an ordinary
    // visitor all the same, so the jar is tried again. (One miss used to be
    // enough: no tags, and the ad click id deleted.)
    for (const times of [1, 2]) {
      const shared = sharedJar(times);
      const crowded = run(shared);
      expect(crowded.bb, `${times} taken away`).toMatchObject({ live: true, optedOut: false, tags: true });
      expect(crowded.adStorage).toBe('granted');
      expect(crowded.asked).toHaveLength(2);
      expect(crowded.written.map((cookie) => cookie.split(';')[0])).toEqual([...Array(times + 1).fill('bb_cookie_test=1'), 'bb_cookie_test=']);
      expect(shared.read()).toBe('');
    }

    // A browser that keeps no cookies: what is written is dropped. It could not
    // remember the switch, so the visitor is opted out: consent refused, no tag.
    // (This used to count as an ordinary visitor, tags and all.)
    const dropped = run({ read: () => '' });
    expect(dropped.bb).toMatchObject({ live: true, gpc: false, consentRegion: false, optedOut: true, tags: false });
    expect(dropped.adStorage).toBe('denied');
    expect(dropped.asked).toEqual([]);
    // Three tries, one clean-up, and no more.
    expect(dropped.written).toHaveLength(4);
    // The same when the write is refused out loud, or the look afterwards is.
    expect(run({ read: () => '', write: refuse }).bb).toMatchObject({ optedOut: true, tags: false });
    let reads = 0;
    const lookRefused = run({ read: () => (reads++ ? refuse() : '') });
    expect(lookRefused.bb).toMatchObject({ optedOut: true, tags: false });
    expect(lookRefused.asked).toEqual([]);

    // Cookies refused altogether: there is no telling whether this visitor opted
    // out, so they are treated as having done so. (This used to leave the tags
    // off but call the visitor "not opted out", so the forms told the server nothing.)
    const closed = run({ read: refuse });
    expect(closed.bb).toMatchObject({ live: true, optedOut: true, tags: false });
    expect(closed.first.slice(0, 2)).toEqual(['consent', 'default']);
    expect(closed.adStorage).toBe('denied');
    expect(closed.asked).toEqual([]);
    expect(closed.written).toEqual([]);

    // The showroom's video page is never counted, but it marks nobody: no cookie
    // is written there, and ?bb_debug=1 in its address opens nothing. (It used
    // to write the staff cookie for a year and take the parameter.)
    const flags = new Map<string, string>();
    const videos = run(holding('theme=dark'), { pathname: '/showroom/videos', storage: flags });
    expect(videos.bb).toMatchObject({ live: true, internal: true, optedOut: false, tags: false });
    expect(videos.asked).toEqual([]);
    expect(videos.written).toEqual([]);
    expect([...flags]).toEqual([]);
    // Nor on any other page of the live site, for a browser without the staff cookie.
    run(holding('theme=dark'), { storage: flags });
    expect([...flags]).toEqual([]);
    // With the staff cookie the parameter is taken, on that page and on any other.
    run(holding('bb_internal=1'), { pathname: '/showroom/videos', storage: flags });
    expect([...flags]).toEqual([['bb_debug', '1']]);
    flags.clear();
    run(holding('bb_internal=1'), { storage: flags });
    expect([...flags]).toEqual([['bb_debug', '1']]);
  });

  test('with no page head, every switch reads as "nothing allowed"', () => {
    expect(bbState()).toEqual({ live: false, internal: false, gpc: false, consentRegion: false, optedOut: false, tags: false });
  });

  test('the server reads the same opt-out the browser does', () => {
    expect(optedOutFromRequest({})).toBe(false);
    expect(optedOutFromRequest({ cookie: 'a=1; bb_optout=1' })).toBe(true);
    expect(optedOutFromRequest({ cookie: 'bb_optout=0; xbb_optout=1' })).toBe(false);
    expect(optedOutFromRequest({ secGpc: '1' })).toBe(true);
    expect(optedOutFromRequest({ country: 'de' })).toBe(true);
    expect(optedOutFromRequest({ country: 'US' })).toBe(false);
  });

  test('forgetting ad identifiers ends the Google and Meta cookies wherever they were set, and no other cookie', () => {
    // A cookie jar with every kind of Google and Meta cookie in it, our own, Stripe's, and a few near misses.
    const jar =
      '_ga=GA1.1.1.2; theme=dark; _ga_QTPQJDTM2Z=GS1.1.3; bb_optout=1; _gid=GA1.1.4; _gat_gtag_UA_1_1=1; _gat=1; _gcl_au=1.1.5; ' +
      '_gcl_aw=GCL.6.click; _gac_UA-1-1=1.7.click; _fbp=fb.1.8.9; _fbc=fb.1.8.click; __stripe_mid=m; bb_internal=1; ' +
      // The same name twice (set for the address and for the whole site), a name with no value, and a value with no name.
      '_ga=GA1.2.1.2; _gid; =_fbp; _gaming=1; _gcl=1; _gac=1; _fbpx=1; my_ga=1; ga=1; _GA=1';
    const AD = ['_ga', '_ga_QTPQJDTM2Z', '_gid', '_gat_gtag_UA_1_1', '_gat', '_gcl_au', '_gcl_aw', '_gac_UA-1-1', '_fbp', '_fbc'];
    const refuse = () => {
      throw new Error('blocked');
    };

    /** Run it as a page on `hostname` would. Answers every cookie it asked the browser to end, and what was left in storage. */
    function forget(hostname: string, readCookies: () => string, blocked: { cookieWrites?: boolean; storage?: boolean } = {}) {
      const ended: string[] = [];
      const malformed: string[] = [];
      const kept = new Map<string, string>([
        ['bb_last_touch', JSON.stringify({ utm_source: 'google', gclid: 'Click1', landing: '/' })],
        ['_gcl_ls', '{"schema":"gcl","version":1,"gcl_ctr":{"value":{"value":"Click1"}}}'],
        ['theme', 'dark'],
      ]);
      const storage = () =>
        blocked.storage
          ? refuse()
          : { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
      const fakes: Record<string, () => unknown> = {
        window: () => ({
          location: { hostname },
          get localStorage() {
            return storage();
          },
        }),
        document: () => ({
          get cookie() {
            return readCookies();
          },
          set cookie(written: string) {
            if (blocked.cookieWrites) refuse();
            const [pair, ...rest] = written.split(';').map((part) => part.trim());
            const domain = rest.find((part) => /^domain=/i.test(part))?.slice('domain='.length) ?? '';
            // Ending a cookie means: no value, for every path, with a life of zero.
            const ends = /^[^=]+=$/.test(pair) && rest.some((part) => /^path=\/$/i.test(part)) && rest.some((part) => /^max-age=0$/i.test(part));
            (ends ? ended : malformed).push(`${pair.split('=')[0]} ${domain}`.trim());
          },
        }),
        localStorage: storage,
      };
      // The stand-ins are in place only while it runs, so nothing else in this test process sees a "browser".
      const real = Object.keys(fakes).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
      let threw = false;
      try {
        for (const [name, get] of Object.entries(fakes)) Object.defineProperty(globalThis, name, { configurable: true, get });
        forgetAdIdentifiers();
      } catch {
        threw = true;
      } finally {
        for (const [name, was] of real) {
          if (was) Object.defineProperty(globalThis, name, was);
          else Reflect.deleteProperty(globalThis, name);
        }
      }
      return { threw, ended: ended.sort(), malformed, touch: JSON.parse(kept.get('bb_last_touch')!) as Record<string, string>, stored: [...kept.keys()].sort() };
    }
    /** Each ad cookie, once with no domain (set for this exact address) and once for each domain given. */
    const each = (domains: string[]) => AD.flatMap((name) => [name, ...domains.map((d) => `${name} ${d}`)]).sort();

    // The tags set theirs on the site's main name, with a dot in front. Every form of that is tried.
    const www = forget('www.mybusby.com', () => jar);
    expect(www.threw).toBe(false);
    expect(www.malformed).toEqual([]);
    expect(www.ended).toEqual(each(['www.mybusby.com', '.www.mybusby.com', 'mybusby.com', '.mybusby.com']));
    // The click id this browser remembered goes with them. Which ad it was stays, and that it carried Google's kind of id.
    expect(www.touch).toEqual({ utm_source: 'google', landing: '/', click_kinds: 'gclid' });
    // So does the copy of its click ids the Google tag keeps outside its cookies. Nothing else stored is touched.
    expect(www.stored).toEqual(['bb_last_touch', 'theme']);

    expect(forget('mybusby.com', () => jar).ended).toEqual(each(['mybusby.com', '.mybusby.com']));
    // Never a name as wide as ".com".
    expect(forget('shop.eu.mybusby.com', () => jar).ended).toEqual(
      each(['shop.eu.mybusby.com', '.shop.eu.mybusby.com', 'eu.mybusby.com', '.eu.mybusby.com', 'mybusby.com', '.mybusby.com'])
    );
    // A local run: the address has one part, and the cookies set for it are still ended.
    const local = forget('localhost', () => jar);
    expect(local.threw).toBe(false);
    for (const name of AD) expect(local.ended, name).toContain(name);
    expect(local.ended.filter((entry) => !AD.includes(entry.split(' ')[0]))).toEqual([]);

    // Nothing to forget: nothing is written.
    expect(forget('www.mybusby.com', () => 'theme=dark; bb_optout=1; __stripe_mid=m').ended).toEqual([]);
    expect(forget('www.mybusby.com', () => '').ended).toEqual([]);

    // A browser that will not show its cookies, will not take a change to them, or refuses storage: nothing breaks,
    // and whatever can still be forgotten is.
    const unreadable = forget('www.mybusby.com', refuse);
    expect(unreadable).toMatchObject({ threw: false, ended: [], touch: { utm_source: 'google', landing: '/' } });
    expect(unreadable.touch).not.toHaveProperty('gclid');
    expect(forget('www.mybusby.com', () => jar, { cookieWrites: true })).toMatchObject({ threw: false, ended: [] });
    const noStorage = forget('www.mybusby.com', () => jar, { storage: true });
    expect(noStorage.threw).toBe(false);
    expect(noStorage.ended).toEqual(www.ended);
    expect(noStorage.stored).toEqual(['_gcl_ls', 'bb_last_touch', 'theme']);

    // On the server there is no browser to clean, and it does nothing.
    expect(() => forgetAdIdentifiers()).not.toThrow();
  });

  test('a booking is handed to the confirmation page once, and only while it is fresh', () => {
    const eid = 'booking-3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
    const other = 'booking-00000000-0000-4000-8000-000000000000';
    const store = new Map<string, string>();
    const real = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    const stand = (get: () => unknown) => Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get });
    stand(() => ({
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    }));
    try {
      const em = 'c'.repeat(64);
      const note = { eid, leadSent: true, mode: 'virtual' as const, offer: 'sale', duplicate: false, at: Date.now() };

      writeBookingHandoff({ ...note, match: { em, ph: 'not-a-hash' } });
      // Another booking's page, or an address that is not a booking id, finds nothing and takes nothing.
      expect(takeBookingHandoff(other)).toBeUndefined();
      expect(takeBookingHandoff('booking-1')).toBeUndefined();
      expect(store.size).toBe(1);
      // The right page gets it once. Only real hashes come through.
      expect(takeBookingHandoff(eid)).toEqual({ ...note, match: { em } });
      expect(takeBookingHandoff(eid)).toBeUndefined();
      expect(store.size).toBe(0);

      // Too old: nothing, and it is cleared away.
      writeBookingHandoff({ ...note, at: Date.now() - 31 * 60 * 1000 });
      expect(takeBookingHandoff(eid)).toBeUndefined();
      expect(store.size).toBe(0);

      // Unreadable: nothing.
      store.set('bb_booked', '{not json');
      expect(takeBookingHandoff(eid)).toBeUndefined();

      // A browser that refuses storage: nothing is written, nothing is found, nothing breaks.
      stand(() => {
        throw new Error('blocked');
      });
      expect(() => writeBookingHandoff({ ...note })).not.toThrow();
      expect(takeBookingHandoff(eid)).toBeUndefined();
    } finally {
      if (real) Object.defineProperty(globalThis, 'sessionStorage', real);
      else Reflect.deleteProperty(globalThis, 'sessionStorage');
    }
  });
});
