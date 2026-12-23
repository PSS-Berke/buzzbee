import type { Page } from '@playwright/test';
import { takeBookingHandoff, writeBookingHandoff } from '../lib/handoff';
import { headSnippet } from '../lib/head-snippet';
import { bbState, optedOutFromRequest } from '../lib/privacy';
import { GA_MEASUREMENT_ID, GOOGLE_ADS_ID, META_PIXEL_ID, OPT_OUT_MAX_AGE_SEC, PAYMENT_HOSTS } from '../lib/tracking-config';
import { test, expect, watch, names, LIVE, LOCAL, withGpc } from './helpers';

/**
 * Who gets tracked, and who does not.
 *
 * The page head decides once per page load (lib/head-snippet.ts). These tests
 * open the site as each kind of visitor and check what the page would do: which
 * tags it asks for, what it tells Google about consent, and whether the site's
 * own switch really sticks. The live site is the local server under its real
 * name; nothing leaves this machine (tests/helpers.ts), so "the tag loaded"
 * means "the page asked for it".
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

const state = (page: Page) => page.evaluate(() => window.__bb);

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

  test('the showroom tablet marks itself as staff for a year', async ({ page, context }) => {
    await page.goto('/showroom/videos');
    expect(await state(page)).toMatchObject({ internal: true, tags: false });
    const cookie = (await context.cookies()).find((c) => c.name === 'bb_internal');
    expect(cookie).toMatchObject({ value: '1', path: '/', sameSite: 'Lax', httpOnly: false });
    const days = (cookie!.expires - Date.now() / 1000) / 86400;
    expect(days).toBeGreaterThan(364);
    expect(days).toBeLessThan(366);

    // Its later visits to ordinary pages are staff visits too.
    const sent = await watch(page);
    await page.goto('/products/dream');
    expect(await state(page)).toMatchObject({ internal: true, optedOut: false, tags: false });
    await expect.poll(() => names(sent)).toContain('skipped:view_item');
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
    await page.evaluate(() => {
      const video = document.createElement('video');
      video.setAttribute('data-video-id', 'during_the_wait');
      document.querySelector('main')!.prepend(video);
      video.dispatchEvent(new Event('play'));
    });
    await expect.poll(() => names(sent)).toEqual(['skipped:video_start']);
    const queued = await googleQueue(page);
    expect(queued.filter((e) => e[1] === 'video_start')).toEqual([]);
    // Google was told to stop, and that was the last thing it was told.
    expect(queued.slice(-3)).toEqual([
      ['consent', 'update', { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', personalization_storage: 'denied' }],
      ['set', 'ads_data_redaction', true],
      ['set', 'allow_ad_personalization_signals', false],
    ]);
    expect((await metaQueue(page))!.at(-1)).toEqual(['consent', 'revoke']);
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

  test('the head script never breaks the page, and leaves the tags off when it cannot read the choice', () => {
    const refuse = () => {
      throw new Error('blocked');
    };
    /** Run the script as the live site would, in a browser that refuses storage, history and the time zone. */
    function run(cookie: () => string) {
      const queue: unknown[] = [];
      const fakeWindow = {
        dataLayer: queue,
        location: { hostname: 'www.mybusby.com', pathname: '/terms', search: '?bb_debug=1', hash: '', protocol: 'https:' },
        navigator: {},
        history: { state: null, replaceState: refuse },
        get sessionStorage() {
          return refuse();
        },
      };
      const asked: string[] = [];
      const fakeDocument = {
        get cookie() {
          return cookie();
        },
        referrer: 'not a url',
        head: { appendChild: (el: { src: string }) => asked.push(el.src) },
        createElement: () => ({}),
        getElementsByTagName: () => [{ parentNode: { insertBefore: (el: { src: string }) => asked.push(el.src) } }],
      };
      const script = new Function('window', 'document', 'Intl', headSnippet());
      expect(() => script(fakeWindow, fakeDocument, { DateTimeFormat: refuse })).not.toThrow();
      const bb = (fakeWindow as unknown as { __bb: Record<string, boolean> }).__bb;
      return { bb, asked, first: Array.from(queue[0] as ArrayLike<unknown>) };
    }

    // Cookies readable, everything else refused: an ordinary live visitor, both tags asked for.
    const open = run(() => 'theme=dark');
    expect(open.bb).toMatchObject({ live: true, internal: false, optedOut: false, tags: true });
    expect(open.first.slice(0, 2)).toEqual(['consent', 'default']);
    expect(open.asked).toHaveLength(2);

    // The opt-out cookie is read whatever else is in the jar.
    expect(run(() => 'a=1; bb_optout=1; b=2').bb).toMatchObject({ optedOut: true, tags: false });
    expect(run(() => 'xbb_optout=1; bb_optout=10').bb).toMatchObject({ optedOut: false, tags: true });
    expect(run(() => 'bb_internal=1').bb).toMatchObject({ internal: true, tags: false });

    // Cookies refused: there is no telling whether this visitor opted out, so nothing loads.
    const closed = run(refuse);
    expect(closed.bb).toMatchObject({ live: true, tags: false });
    expect(closed.first.slice(0, 2)).toEqual(['consent', 'default']);
    expect(closed.asked).toEqual([]);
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
