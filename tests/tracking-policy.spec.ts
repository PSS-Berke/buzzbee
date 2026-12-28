import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SAMPLE_ORDER,
  SAMPLE_PICKUP_ORDER,
  SAMPLE_RESERVATION,
  SAMPLE_SALE_RESERVATION,
  SAMPLE_SENIOR_RESERVATION,
  SAMPLE_SLEEP_GUIDE_TO,
  SAMPLE_VIDEO_RESERVATION,
} from '../lib/email-fixtures';
import { EMAIL_CAMPAIGNS, emailLink } from '../lib/email-links';
import {
  renderAdminOrderEmail,
  renderAdminReservationEmail,
  renderUserQuizMatchEmail,
  renderUserReminderEmail,
  renderUserReservationEmail,
  renderUserSleepGuideEmail,
  renderUserStartingSoonEmail,
} from '../lib/email-templates';
import { adsConversion, adsSendTo, parseBookingValue } from '../lib/booking-shapes';
import type { TrackedOrder } from '../lib/event-shapes';
import * as siteEvents from '../lib/events';
import { eraseOrigins, eraseTracking, findPerson } from '../lib/erase-person-queries.mjs';
import { ordersMarkedDoNotReport } from '../lib/order-queries';
import { checkoutMetadata, purchaseSkipReason, refundRef } from '../lib/order-shapes';
import {
  BOOKING_SEND_EVENTS,
  UNTAGGED_LINK_ENDING,
  failureReasons,
  identifierCoverage,
  lastOkByPlatform,
  recentBookingsWithoutSend,
  recentProblems,
  sendStats,
  skipReasons,
  type SendStat,
} from '../lib/health-queries';
import {
  ALERT,
  GA_CUSTOM_DIMENSIONS,
  GOOGLE_FINAL_URL_SUFFIX,
  HEALTH_SAMPLE,
  META_URL_PARAMETERS,
  SEND_ENDS,
  SWITCHES,
  UNTAGGED_LABEL,
  coverageRows,
  findingLine,
  ownerChecklist,
  percent,
  reasonName,
  reasonText,
  sendTable,
  switchStates,
  trackingAlert,
  trackingAlertEmail,
} from '../lib/health-shapes';
import type { TrackingContextInput } from '../lib/marketing-db';
import {
  NO_ANSWER,
  claimSend,
  finishSend,
  insertContext,
  insertSkip,
  scrubNotesClickIds,
  type SendRef,
} from '../lib/marketing-queries';
import { DEFAULT_CONVERSION_NAME, conversionName } from '../lib/offline-conversions';
import { conversionRows, type OriginColumns } from '../lib/marketing-report-queries';
import { contextFrom } from '../lib/request-shapes';
import { sampleMode } from '../lib/sample-mode';
import { SKIP_DETAILS } from '../lib/send-shapes';
import * as shopEvents from '../lib/track';
import { subscribe, type SentEvent } from '../lib/tracker';
import {
  CLICK_ID_KEYS,
  COOKIES,
  GA_MEASUREMENT_ID,
  GOOGLE_ADS_ID,
  INTERNAL_MAX_AGE_SEC,
  MAX_PATH_TOUCHES,
  OPT_OUT_MAX_AGE_SEC,
  RETENTION,
  STORAGE,
  TOUCH_MAX_AGE_DAYS,
} from '../lib/tracking-config';
import { HEAD_SCRIPT, eventWords, siteCode } from './event-words';
import { ADMIN, LIVE, LOCAL, expect, expectNoSevereViolations, hydrated, test, withGpc } from './helpers';
import { makeTestDb, type TestDb } from './pg';

/**
 * The promises around the tracking, and the tools that watch it:
 *
 * - the privacy policy says what the code does, with the code's own numbers;
 * - every link to the site in our emails is tagged as coming from that email,
 *   and none carries what the quiz recommended;
 * - the tracking health page, its queries (run on a real Postgres inside the
 *   test) and the daily "tracking needs a look" email;
 * - the script that removes one person's tracking on request.
 *
 * Run with: npm run build && npm run test:tracking
 */

// One database for the file, and the tests in order: the database tests clear
// the tables they use before they start.
test.describe.configure({ mode: 'default' });

// ── The privacy policy ──────────────────────────────────────────────────────

test.describe('the privacy policy', () => {
  const optOutDays = Math.round(OPT_OUT_MAX_AGE_SEC / 86_400);
  const optOutMonths = Math.round(optOutDays / 30.4);
  const staffDays = Math.round(INTERNAL_MAX_AGE_SEC / 86_400);

  test('shows the numbers the code enforces', async ({ page }) => {
    await page.goto('/privacy-policy');
    const ads = page.locator('#advertising-partners');

    // Taken from lib/tracking-config.ts here and on the page: change a number there and both follow.
    await expect(ads).toContainText(`up to ${MAX_PATH_TOUCHES} such arrivals`);
    await expect(ads).toContainText(`older than ${TOUCH_MAX_AGE_DAYS} days is no longer used`);
    await expect(ads).toContainText(`After ${RETENTION.contextIdsDays} days we remove the ad click ids`);
    await expect(ads).toContainText(`cleared after ${RETENTION.sendsDays} days`);
    await expect(ads).toContainText(`${RETENTION.contextIdsDays}-day removal described above does not reach Stripe`);
    await expect(ads).toContainText(`a cookie named ${COOKIES.optOut} that lasts about ${optOutMonths} months (${optOutDays} days)`);

    const collected = page.locator('#information-we-collect');
    await expect(collected).toContainText(`${COOKIES.optOut}, which remembers a choice not to share your activity for about ${optOutMonths} months`);
    await expect(collected).toContainText(`${COOKIES.internal}, which marks a browser used by our staff for ${staffDays} days`);
    // Every cookie our own code can set is named, the short-lived try-out included.
    await expect(collected).toContainText('Our own code sets three cookies');
    await expect(collected).toContainText(`${COOKIES.jarTest}, which is written and deleted again in the same moment to find out whether your browser keeps cookies at all`);
    expect(Object.keys(COOKIES)).toHaveLength(3);

    // The numbers are the real ones, not a constant that quietly became 0 or NaN.
    expect([MAX_PATH_TOUCHES, TOUCH_MAX_AGE_DAYS, RETENTION.contextIdsDays, RETENTION.sendsDays, optOutDays, optOutMonths, staffDays]).toEqual([
      20, 90, 100, 90, 395, 13, 365,
    ]);
  });

  test('names every tool and every company that handles the data', async ({ page }) => {
    await page.goto('/privacy-policy');
    const ads = page.locator('#advertising-partners');
    for (const name of ['Google Analytics', 'Google Ads', 'Meta Pixel', 'Vercel Analytics', 'Google Maps']) {
      await expect(ads, name).toContainText(name);
    }
    await expect(ads).toContainText('They load only on mybusby.com itself');
    for (const company of ['Stripe processes payments', 'Resend sends our emails', 'Vercel hosts this website', 'Neon stores our database', 'Microsoft provides the video call']) {
      await expect(ads, company).toContainText(company);
    }
    // What is sent, and that contact details are hashed first.
    for (const part of ['A booking.', 'Shopping steps.', 'An order.', 'An email signup.', 'A showroom visit or purchase after a booking.']) {
      await expect(ads, part).toContainText(part);
    }
    await expect(ads).toContainText('Hashed means the detail is scrambled before it leaves our website.');
  });

  test('says where the Meta ad click id goes, and that a visit without a purchase is reported too', async ({ page }) => {
    await page.goto('/privacy-policy');
    const sent = page.locator('#advertising-partners').getByRole('listitem');

    // The server sends Meta the click id our own code stored whenever Meta's
    // cookie is missing: with a booking, with each shopping step and with an order.
    // (Matched from the start of the line: the showroom item ends in "after a booking.")
    await expect(sent.filter({ hasText: /^\s*A booking\./ })).toContainText('the id of the Meta ad click that brought you if there was one');
    await expect(sent.filter({ hasText: /^\s*Shopping steps\./ })).toContainText('the id of the Meta ad click that brought you, if there was one');
    await expect(sent.filter({ hasText: /^\s*An order\./ })).toContainText('the id of the Meta ad click that brought you if there was one');

    // Showing up is reported to Google Analytics whether or not anything was bought.
    const showroom = sent.filter({ hasText: /^\s*A showroom visit or purchase after a booking\./ });
    await expect(showroom).toContainText('the fact that you visited and, if you bought, that you bought and the amount');
    await expect(showroom).toContainText('If you bought, Meta may receive the amount and date of the sale');
    await expect(showroom).toContainText('the Meta cookie ids and Meta ad click id saved with your booking');
  });

  test('says what opting out does, and links to the switch', async ({ page }) => {
    await page.goto('/privacy-policy');
    const ads = page.locator('#advertising-partners');
    for (const way of ['Global Privacy Control', 'Being in Europe', 'The switch on', 'A browser that keeps no cookies']) {
      await expect(ads, way).toContainText(way);
    }
    // A browser that cannot remember the switch is not left looking as if it had.
    await expect(ads).toContainText('The switch is remembered with a cookie, so such a browser could not hold it. We treat it as having said no.');
    await expect(ads).toContainText('Google Analytics, Google Ads and the Meta Pixel do not load.');
    // Only what a website can do is promised about cookies: the ones under its
    // own name. The line used to read "The Google and Meta cookies set on
    // earlier visits are deleted", which also covered the cookies Google and
    // Meta keep under their own addresses, and no site can delete those.
    await expect(ads).toContainText('The Google and Meta cookies stored under mybusby.com on earlier visits are deleted the next time a page loads.');
    await expect(ads).toContainText('Cookies that Google and Meta keep under their own addresses are not ours to delete: you can clear them in your browser.');
    await expect(ads).not.toContainText('cookies set on earlier visits are deleted');
    // True on every page, also one reached by a link inside the site: the
    // check is "counts from the next page of the site" in tests/tracking-consent.spec.ts.
    await expect(ads).toContainText('Global Privacy Control and a European time zone are read again on every page.');
    await expect(ads).toContainText('The choice counts from the moment it is made.');
    await expect(ads).toContainText('Google and Meta are sent none of the records described above for a booking, signup or shopping step you make, or for an order whose payment page you open.');
    await expect(ads).toContainText('The choice belongs to the browser it was made in');

    const link = ads.getByRole('link', { name: 'Your privacy choices' });
    await expect(link).toHaveAttribute('href', '/privacy-choices');
    await hydrated(page);
    await link.click();
    await expect(page).toHaveURL(/\/privacy-choices$/);
    await expect(page.getByRole('switch', { name: 'Share my activity with Google and Meta' })).toBeVisible();
  });

  test('says that an order follows the choice made before its payment page opened, as the code does', async ({ page }) => {
    // The page used to say this of "an order you make" after the choice. But a
    // buyer can open the payment page, opt out in another tab and then pay.
    await page.goto('/privacy-policy');
    await expect(page.locator('#advertising-partners')).toContainText(
      'The choice counts from the moment it is made. A booking you made before then, or an order whose payment page you had already opened, may still be reported as described above. So may a visit to our showroom or a purchase there that follows such a booking.'
    );

    // Why it says so: the choice is written onto the checkout as it opens, and
    // the paid order is judged by that note alone.
    const shopper = (cookie: string) =>
      contextFrom({
        production: true,
        host: 'www.mybusby.com',
        ownOrigin: 'https://www.mybusby.com',
        cookie,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
        secGpc: null,
        secFetchSite: 'same-origin',
        origin: 'https://www.mybusby.com',
        referer: 'https://www.mybusby.com/checkout',
        country: 'US',
        region: 'IL',
        ip: '203.0.113.9',
        ga: {},
        attribution: undefined,
      });
    const paid = (cookie: string) => ({ livemode: true, metadata: checkoutMetadata('BB-261223-TEST22', shopper(cookie)) });
    expect(purchaseSkipReason(paid(''))).toBeUndefined();
    expect(purchaseSkipReason(paid(`${COOKIES.optOut}=1`))).toBe('opted_out');
  });

  test('says that a product view and a cart add send the arrivals too, and what is kept of them', async ({ page }) => {
    await page.goto('/privacy-policy');
    const ads = page.locator('#advertising-partners');
    // lib/track.ts sends them, and not for a visitor who opted out. It was left out of the page.
    await expect(ads).toContainText('When you book, check out or sign up for our emails, those arrivals are sent to us with it');
    await expect(ads).toContainText('Unless you have opted out, those arrivals are also sent to us when you view a product or add one to your cart.');
    await expect(ads).toContainText('Then we keep the product, which campaign or site brought you and the page you landed on, but not the click id or any id of your browser.');
    await expect(ads).toContainText('Neon stores our database of bookings, orders, shopping steps and email signups.');

    // The table itself has nowhere to put such an id. A column added to it may
    // make the sentence above untrue: read the sentence again before changing
    // this list. (`event_id` is a new number for each step, not one of a browser.)
    const db = await makeTestDb();
    try {
      const columns = await db.q<{ name: string }>`
        select column_name::text as name from information_schema.columns where table_name = 'shop_events' order by 1
      `;
      expect(columns.map((c) => c.name)).toEqual([
        'channel', 'created_at', 'event', 'event_id', 'items', 'landing', 'order_number', 'referrer',
        'utm_campaign', 'utm_content', 'utm_medium', 'utm_source', 'utm_term', 'value_cents',
      ]);
    } finally {
      await db.close();
    }
  });

  test('is dated this year, and no longer promises what the site does not do', async ({ page }) => {
    await page.goto('/privacy-policy');
    const main = page.locator('main');
    const updated = (await main.getByText(/^Last Updated:/).innerText()).trim();
    expect(updated).toMatch(/^Last Updated: (January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, 20\d\d$/);
    expect(updated).not.toContain('2015');
    expect(Number(updated.slice(-4))).toBeGreaterThanOrEqual(2026);

    const text = await main.innerText();
    expect(text).not.toContain('Flash cookies');
    expect(text).not.toContain('not designed to respond');
    expect(text).toContain('does not act on the older “do not track” browser setting');
    // Nothing is said about things the site does not have.
    for (const absent of [/visitor id/i, /session recording/i, /fingerprint/i, /sell(s|ing)? (your )?(email )?lists?/i]) {
      expect(text, String(absent)).not.toMatch(absent);
    }
    // The sentences left for a lawyer are still there, word for word.
    expect(text).toContain('Sleep6, LLC does not sell, rent or trade your personal information to third parties.');
    expect(text).toContain('prior to the change becoming effective');
  });

  // The policy says, of a browser that has opted out: "No new ad click id is
  // stored, and the ones stored before are deleted" and "The Google and Meta
  // cookies stored under mybusby.com on earlier visits are deleted the next
  // time a page loads. Cookies that Google and Meta keep under their own
  // addresses are not ours to delete". The first two are promises about every
  // opted-out page load, whichever of the three ways the browser opted out.
  // The last is the limit of what a website can reach. This is the check of
  // all three.
  //
  // The clean-up itself is lib/privacy.ts `forgetAdIdentifiers`.
  for (const way of ['the switch', 'Global Privacy Control', 'a European time zone'] as const) {
    test(`an opted-out page load cleans up after earlier visits: ${way}`, async ({ browser }) => {
      const context = await browser.newContext({ timezoneId: way === 'a European time zone' ? 'Europe/Paris' : 'America/Chicago' });
      try {
        if (way === 'Global Privacy Control') await withGpc(context);
        if (way === 'the switch') await context.addCookies([{ name: COOKIES.optOut, value: '1', url: LIVE }]);

        // What Google's and Meta's tags left behind on an earlier visit, on the domain they set them on.
        const left = ['_ga', `_ga_${GA_MEASUREMENT_ID.replace(/^G-/, '')}`, '_gcl_au', '_gcl_aw', '_fbp', '_fbc'];
        await context.addCookies(left.map((name) => ({ name, value: 'earlier.visit.1', domain: '.mybusby.com', path: '/' })));
        // And what they keep under their own addresses, in a browser that lets them.
        const theirs = [
          { name: 'IDE', domain: '.doubleclick.net' },
          { name: 'fr', domain: '.facebook.com' },
        ];
        await context.addCookies(theirs.map((cookie) => ({ ...cookie, value: 'their.own.1', path: '/', secure: true, sameSite: 'None' as const })));
        const theirsLeft = async () => (await context.cookies(theirs.map((c) => `https://www${c.domain}/`))).map((c) => c.name).sort();
        expect(await theirsLeft()).toEqual(['IDE', 'fr']);
        // And an arrival from an ad, stored before the visitor opted out. Put
        // there once: a reload must not bring it back.
        await context.addInitScript(
          ({ keys, clickIdKeys }) => {
            if (sessionStorage.getItem('seeded')) return;
            sessionStorage.setItem('seeded', '1');
            const touch: Record<string, string> = {
              utm_source: 'google',
              utm_medium: 'cpc',
              landing: '/terms',
              at: new Date(Date.now() - 86_400_000).toISOString(),
            };
            for (const key of clickIdKeys) touch[key] = `${key}-earlier`;
            localStorage.setItem(keys.firstTouch, JSON.stringify(touch));
            localStorage.setItem(keys.lastTouch, JSON.stringify(touch));
            localStorage.setItem(keys.touches, JSON.stringify([touch]));
          },
          { keys: STORAGE, clickIdKeys: [...CLICK_ID_KEYS] }
        );

        const page = await context.newPage();
        const stillThere = async () => ({
          cookies: (await context.cookies(LIVE)).map((c) => c.name).filter((name) => left.includes(name)),
          clickIds: await page.evaluate(
            ({ keys, clickIdKeys }) => {
              const stored = [keys.firstTouch, keys.lastTouch, keys.touches].flatMap((key) => {
                const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
                return Array.isArray(value) ? value : value ? [value] : [];
              });
              return clickIdKeys.filter((id) => stored.some((touch) => touch && typeof touch === 'object' && id in touch));
            },
            { keys: STORAGE, clickIdKeys: [...CLICK_ID_KEYS] }
          ),
        });

        await page.goto(LIVE + '/terms');
        await hydrated(page);
        await expect.poll(stillThere).toEqual({ cookies: [], clickIds: [] });
        // And they stay gone on the next page.
        await page.goto(LIVE + '/privacy-policy');
        await hydrated(page);
        await expect.poll(stillThere).toEqual({ cookies: [], clickIds: [] });
        // Out of the site's reach, as the policy says: only the browser can clear these.
        expect(await theirsLeft()).toEqual(['IDE', 'fr']);
      } finally {
        await context.close();
      }
    });
  }
});

// ── Links in our emails ─────────────────────────────────────────────────────

const TAGS = 'utm_source=busby&utm_medium=email&utm_campaign=';

test.describe('the email link helper', () => {
  test('tags a link to the site', () => {
    expect(emailLink('https://mybusby.com/appointment', 'sleep_guide')).toBe(`https://mybusby.com/appointment?${TAGS}sleep_guide`);
    expect(emailLink('https://www.mybusby.com/products/dream', 'email')).toBe(`https://www.mybusby.com/products/dream?${TAGS}email`);
    // The bare site address, an http link and a host written in capitals are all the site.
    expect(emailLink('https://mybusby.com', 'email')).toBe(`https://mybusby.com?${TAGS}email`);
    expect(emailLink('http://WWW.MYBUSBY.COM/faq', 'email')).toBe(`http://WWW.MYBUSBY.COM/faq?${TAGS}email`);
  });

  test('keeps what the link already carries, exactly as written', () => {
    expect(emailLink('https://mybusby.com/products/dream?size=queen&note=a%20b+c#reviews', 'email')).toBe(
      `https://mybusby.com/products/dream?size=queen&note=a%20b+c&${TAGS}email#reviews`
    );
    expect(emailLink('https://mybusby.com/faq#returns', 'sleep_guide')).toBe(`https://mybusby.com/faq?${TAGS}sleep_guide#returns`);
    // A "?" inside the part after "#" belongs to that part.
    expect(emailLink('https://mybusby.com/faq#what?really', 'email')).toBe(`https://mybusby.com/faq?${TAGS}email#what?really`);
    expect(emailLink('https://mybusby.com/cart?', 'email')).toBe(`https://mybusby.com/cart?${TAGS}email`);
    // Other ad tags are not ours to touch.
    expect(emailLink('https://mybusby.com/?utm_content=button&utm_term=x', 'email')).toBe(`https://mybusby.com/?utm_content=button&utm_term=x&${TAGS}email`);
  });

  test('never tags twice', () => {
    for (const url of ['https://mybusby.com/appointment', 'https://mybusby.com/products/dream?size=queen#reviews', 'https://www.mybusby.com/?a=1&b=2']) {
      const once = emailLink(url, 'sleep_guide');
      expect(emailLink(once, 'sleep_guide'), url).toBe(once);
      expect(emailLink(emailLink(once, 'sleep_guide'), 'sleep_guide'), url).toBe(once);
      for (const key of ['utm_source', 'utm_medium', 'utm_campaign']) {
        expect(new URL(once).searchParams.getAll(key), `${url} ${key}`).toHaveLength(1);
      }
    }
    // Tags a link arrived with are replaced, not doubled.
    const retagged = emailLink('https://mybusby.com/sale?utm_source=newsletter&x=1&utm_campaign=old&utm_medium=cpc', 'sleep_guide');
    expect(retagged).toBe(`https://mybusby.com/sale?x=1&${TAGS}sleep_guide`);
    // The same link from another email takes that email's name.
    expect(emailLink(retagged, 'email')).toBe(`https://mybusby.com/sale?x=1&${TAGS}email`);
  });

  test('leaves every other kind of link alone', () => {
    const others = [
      'https://www.google.com/maps/dir/?api=1&destination=Busby+Mattress',
      'https://teams.microsoft.com/l/meetup-join/sample',
      'https://calendar.google.com/calendar/render?action=TEMPLATE&text=Busby',
      'https://dashboard.stripe.com/payments/pi_123',
      'mailto:showroom@mybusby.com?subject=Unsubscribe',
      'tel:+18448861640',
      'sms:+18448861640',
      // Look-alikes: the site's name somewhere other than the host.
      'https://mybusby.com.example.net/appointment',
      'https://notmybusby.com/appointment',
      'https://example.net/?next=https://mybusby.com/appointment',
      'https://mybusby.com@example.net/appointment',
      'https://shop.mybusby.com/appointment',
      // Not an address at all.
      '/appointment',
      'mybusby.com/appointment',
      'not a link',
      '',
    ];
    for (const url of others) expect(emailLink(url, 'sleep_guide'), url).toBe(url);
  });

  test('the quiz email is filed under a name that says nothing about the quiz', () => {
    expect(EMAIL_CAMPAIGNS.quizMatch).toBe('email');
    expect(EMAIL_CAMPAIGNS.sleepGuide).toBe('sleep_guide');
  });
});

test.describe('every email the site sends', () => {
  const SITE_HOST = /^(www\.)?mybusby\.com$/;

  const decode = (s: string) =>
    s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  /** Every link a reader can press in the HTML. */
  const htmlLinks = (html: string) => [...html.matchAll(/<a\b[^>]*?\bhref="([^"]*)"/g)].map((m) => decode(m[1]));
  /** Every address written out in the plain-text copy. */
  const textLinks = (text: string) => [...text.matchAll(/https?:\/\/[^\s<>"]+/g)].map((m) => m[0]);
  const toSite = (url: string) => {
    try {
      return SITE_HOST.test(new URL(url).hostname);
    } catch {
      return false;
    }
  };

  const QUIZ_MATCH = {
    email: 'sample@example.com',
    productName: 'Studio 10',
    productSlug: 'studio-10',
    firmness: 'Medium',
    headline: 'A balanced feel for side and back sleepers.',
  };

  /** Each email with the same sample data the admin previews draw it from, and the tag its site links must carry. */
  const emails = (): Array<{ name: string; campaign?: string; siteLinks: number; html: string; text: string }> => [
    { name: 'sleep guide welcome', campaign: 'sleep_guide', siteLinks: 1, ...renderUserSleepGuideEmail(SAMPLE_SLEEP_GUIDE_TO) },
    { name: 'quiz match', campaign: 'email', siteLinks: 2, ...renderUserQuizMatchEmail(QUIZ_MATCH) },
    { name: 'booking confirmation', siteLinks: 0, ...renderUserReservationEmail(SAMPLE_RESERVATION) },
    { name: 'booking confirmation, senior', siteLinks: 0, ...renderUserReservationEmail(SAMPLE_SENIOR_RESERVATION) },
    { name: 'booking confirmation, sale', siteLinks: 0, ...renderUserReservationEmail(SAMPLE_SALE_RESERVATION) },
    { name: 'booking confirmation, video', siteLinks: 0, ...renderUserReservationEmail(SAMPLE_VIDEO_RESERVATION) },
    { name: 'day-of reminder', siteLinks: 0, ...renderUserReminderEmail(SAMPLE_RESERVATION) },
    { name: 'day-of reminder, video', siteLinks: 0, ...renderUserReminderEmail(SAMPLE_VIDEO_RESERVATION) },
    { name: 'starting soon', siteLinks: 0, ...renderUserStartingSoonEmail(SAMPLE_RESERVATION) },
    { name: 'starting soon, video', siteLinks: 0, ...renderUserStartingSoonEmail(SAMPLE_VIDEO_RESERVATION) },
    { name: 'team: new booking', siteLinks: 0, ...renderAdminReservationEmail(SAMPLE_RESERVATION) },
    { name: 'team: new booking, sale', siteLinks: 0, ...renderAdminReservationEmail(SAMPLE_SALE_RESERVATION) },
    { name: 'team: new booking, senior', siteLinks: 0, ...renderAdminReservationEmail(SAMPLE_SENIOR_RESERVATION) },
    { name: 'team: new booking, video', siteLinks: 0, ...renderAdminReservationEmail(SAMPLE_VIDEO_RESERVATION) },
    { name: 'team: new order', siteLinks: 0, ...renderAdminOrderEmail(SAMPLE_ORDER) },
    { name: 'team: new pickup order', siteLinks: 0, ...renderAdminOrderEmail(SAMPLE_PICKUP_ORDER) },
  ];

  test.beforeAll(() => {
    // The templates read the unsubscribe mailbox from the server's settings.
    // Set here, inside the test, so it never reaches the server under test.
    process.env.LEADS_INBOX_EMAIL ||= 'leads@example.com';
  });

  test('tags every link to the site, in the HTML and in the plain text', () => {
    for (const email of emails()) {
      for (const [kind, links] of [
        ['html', htmlLinks(email.html)],
        ['text', textLinks(email.text)],
      ] as const) {
        const where = `${email.name} (${kind})`;
        const site = links.filter(toSite);
        // The count proves the scan sees the links: a scan that found nothing would pass everything.
        expect(site, where).toHaveLength(email.siteLinks);
        for (const link of site) {
          const url = new URL(link);
          expect(url.searchParams.getAll('utm_source'), `${where} ${link}`).toEqual(['busby']);
          expect(url.searchParams.getAll('utm_medium'), `${where} ${link}`).toEqual(['email']);
          expect(url.searchParams.getAll('utm_campaign'), `${where} ${link}`).toEqual([email.campaign]);
        }
        // Maps, calendars, video calls, phone numbers: never tagged as ours.
        for (const link of links.filter((l) => !toSite(l))) {
          expect(link, where).not.toContain('utm_source=busby');
        }
      }
    }
  });

  test('no link says what the quiz recommended', () => {
    for (const email of emails()) {
      for (const link of [...htmlLinks(email.html), ...textLinks(email.text)]) {
        expect(link.toLowerCase(), `${email.name} ${link}`).not.toContain('firmness');
      }
    }
    const quiz = renderUserQuizMatchEmail(QUIZ_MATCH);
    expect(htmlLinks(quiz.html).filter(toSite)).toEqual([
      `https://mybusby.com/products/studio-10?${TAGS}email`,
      `https://mybusby.com/book-a-fitting?${TAGS}email`,
    ]);
    expect(textLinks(quiz.text).filter(toSite)).toEqual(htmlLinks(quiz.html).filter(toSite));
    // The reader still sees the result. Only the link lost it.
    expect(quiz.text).toContain('Recommended firmness: Medium');
    expect(quiz.html).toContain('Recommended firmness: <strong>Medium</strong>');
  });

  test('the wording, the pictures and the other links are as they were', () => {
    const guide = renderUserSleepGuideEmail(SAMPLE_SLEEP_GUIDE_TO);
    expect(guide.subject).toBe('The Busby Sleep Guide.');
    expect(htmlLinks(guide.html).filter(toSite)).toEqual([`https://mybusby.com/appointment?${TAGS}sleep_guide`]);
    expect(guide.text).toContain(`at our Elmhurst showroom: https://mybusby.com/locations/elmhurst?${TAGS}sleep_guide\n`);
    // In the HTML the "&" between tags is written the way HTML requires.
    expect(guide.html).toContain(`href="https://mybusby.com/appointment?utm_source=busby&amp;utm_medium=email&amp;utm_campaign=sleep_guide"`);
    expect(guide.headers['List-Unsubscribe']).toMatch(/^<mailto:/);

    const booking = renderUserReservationEmail(SAMPLE_RESERVATION);
    expect(booking.subject).toBe('Your Busby showroom visit is booked.');
    // A picture is not a link: its address is left alone.
    expect(booking.html).toContain('src="https://mybusby.com/email/google-calendar.png"');
    expect(booking.html).not.toContain('utm_');
    expect(booking.text).not.toContain('utm_');

    const video = renderUserReservationEmail(SAMPLE_VIDEO_RESERVATION);
    expect(htmlLinks(video.html)).toContain('https://teams.microsoft.com/l/meetup-join/sample');
  });
});

// ── Tracking health: the queries, on a real database ────────────────────────

let db: TestDb;
test.beforeAll(async () => {
  db = await makeTestDb();
});
test.afterAll(async () => {
  await db.close();
});

/** Empty every table the tests below write to, so each starts from nothing. */
async function clear(): Promise<void> {
  await db.exec(
    'truncate reservations, subscribes, tracking_context, tracking_sends, booking_outcomes, web_orders, web_order_items, web_order_refunds restart identity cascade'
  );
}

/** A booking made `ago` before now (a Postgres interval, e.g. "1 hour"). Returns its id as the text other tables refer to it by. */
async function booking(email: string, ago: string = '1 hour'): Promise<string> {
  const rows = await db.q<{ id: string }>`
    insert into reservations (name, email, location, created_at)
    values (${'Pat Example'}, ${email}, ${'elmhurst'}, now() - ${ago}::interval)
    returning id::text as id
  `;
  return rows[0].id;
}

function contextRow(over: Partial<TrackingContextInput>): TrackingContextInput {
  return {
    kind: 'booking',
    ref: '1',
    event_id: null,
    opted_out: false,
    internal: false,
    ga_client_id: null,
    ga_session_id: null,
    fbp: null,
    fbc: null,
    click_ids: {},
    channel_group: 'Paid Search',
    channel: 'Google ad',
    utm_source: 'google',
    utm_medium: 'cpc',
    utm_campaign: 'sale',
    utm_content: null,
    utm_term: null,
    utm_id: null,
    campaign_id: null,
    adset_id: null,
    ad_id: null,
    referrer: null,
    landing: '/sale-booking',
    touches: [{ utm_source: 'google', utm_medium: 'cpc', landing: '/sale-booking', at: '2026-12-01T15:00:00.000Z' }],
    page: '/sale-booking',
    device: 'phone',
    region: 'US-IL',
    value_cents: null,
    ...over,
  };
}

/**
 * One line in the log of sends, ended the given way, last touched `ago` before
 * now. `why` is the one word the log keeps as the reason; a skip is a robot's
 * unless told otherwise, and a send that went wrong has none unless given one.
 */
async function logged(
  key: SendRef,
  state: 'ok' | 'failed' | 'unknown' | 'skipped' | 'pending',
  ago: string = '1 hour',
  why?: string
): Promise<void> {
  if (state === 'skipped') {
    expect(await insertSkip(db.q, key, why ?? 'bot')).toBe(true);
  } else {
    expect(await claimSend(db.q, key)).toBe(1);
    if (state !== 'pending') {
      // A send with no answer has no status either: nothing came back.
      const status = state === 'ok' ? 204 : state === 'unknown' ? undefined : 500;
      expect(await finishSend(db.q, key, { state, status, ...(why ? { detail: why } : {}) })).toBe(true);
    }
  }
  await db.q`
    update tracking_sends set last_at = now() - ${ago}::interval
     where platform = ${key.platform} and event = ${key.event} and ref = ${key.ref}
  `;
}

test.describe('tracking health: the queries', () => {
  test('an empty database reads as nothing sent and nothing booked, not as an error', async () => {
    await clear();
    expect(await sendStats(db.q, 30)).toEqual([]);
    expect(await lastOkByPlatform(db.q)).toEqual([]);
    expect(await recentProblems(db.q, 30)).toEqual([]);
    expect(await skipReasons(db.q, 30)).toEqual([]);
    expect(await failureReasons(db.q, 24)).toEqual([]);
    expect(await identifierCoverage(db.q, 30)).toEqual({
      bookings: 0, saved: 0, optedOut: 0, internal: 0, matchable: 0, gaClientId: 0, fbp: 0, fbc: 0, clickId: 0, untagged: 0,
    });
    expect(await recentBookingsWithoutSend(db.q, 48, ['ga4', 'meta'])).toEqual([
      { platform: 'ga4', bookings: 0, missing: 0 },
      { platform: 'meta', bookings: 0, missing: 0 },
    ]);
  });

  test('the log of sends is counted by platform, event and how each send ended', async () => {
    await clear();
    const lead = (ref: string): SendRef => ({ platform: 'ga4', event: 'generate_lead', ref });
    const schedule = (ref: string): SendRef => ({ platform: 'meta', event: 'Schedule', ref });
    await logged(lead('b1'), 'ok', '2 hours');
    await logged(lead('b2'), 'ok', '10 days');
    await logged(lead('b3'), 'failed', '3 days');
    await logged(lead('b4'), 'ok', '40 days');
    await logged(schedule('b1'), 'unknown', '1 day');
    await logged(schedule('b2'), 'skipped', '6 days');
    await logged(schedule('b3'), 'skipped', '20 days');
    // Being sent right now: not counted either way yet.
    await logged(schedule('b5'), 'pending', '2 minutes');
    // Left "pending" by a server that died: nobody knows if it arrived.
    await logged(schedule('b6'), 'pending', '25 minutes');
    await logged({ platform: 'meta', event: 'Purchase', ref: 'BB-261222-AAAAAA' }, 'ok', '5 hours');

    expect(await sendStats(db.q, 7)).toEqual([
      { platform: 'ga4', event: 'generate_lead', state: 'failed', n: 1 },
      { platform: 'ga4', event: 'generate_lead', state: 'ok', n: 1 },
      { platform: 'meta', event: 'Purchase', state: 'ok', n: 1 },
      { platform: 'meta', event: 'Schedule', state: 'skipped', n: 1 },
      { platform: 'meta', event: 'Schedule', state: 'unknown', n: 2 },
    ]);
    expect(await sendStats(db.q, 30)).toEqual([
      { platform: 'ga4', event: 'generate_lead', state: 'failed', n: 1 },
      { platform: 'ga4', event: 'generate_lead', state: 'ok', n: 2 },
      { platform: 'meta', event: 'Purchase', state: 'ok', n: 1 },
      { platform: 'meta', event: 'Schedule', state: 'skipped', n: 2 },
      { platform: 'meta', event: 'Schedule', state: 'unknown', n: 2 },
    ]);
    // The alert's window: the last 24 hours.
    expect(await sendStats(db.q, 1)).toEqual([
      { platform: 'ga4', event: 'generate_lead', state: 'ok', n: 1 },
      { platform: 'meta', event: 'Purchase', state: 'ok', n: 1 },
      { platform: 'meta', event: 'Schedule', state: 'unknown', n: 1 },
    ]);
    // A count comes back as a number, not as the text the driver gives a bare count(*).
    for (const row of await sendStats(db.q, 30)) expect(typeof row.n).toBe('number');
    // A window that makes no sense is one day; a huge one is all the log holds.
    expect(await sendStats(db.q, 0)).toEqual(await sendStats(db.q, 1));
    expect(await sendStats(db.q, Number.NaN)).toEqual(await sendStats(db.q, 1));
    expect((await sendStats(db.q, 100_000)).find((r) => r.event === 'generate_lead' && r.state === 'ok')?.n).toBe(3);
  });

  test('the last accepted send is found per platform', async () => {
    await clear();
    expect(await lastOkByPlatform(db.q)).toEqual([]);
    await logged({ platform: 'ga4', event: 'generate_lead', ref: 'old' }, 'ok', '9 days');
    await logged({ platform: 'ga4', event: 'purchase', ref: 'new' }, 'ok', '3 hours');
    await logged({ platform: 'ga4', event: 'purchase', ref: 'newer-but-failed' }, 'failed', '1 hour');
    await logged({ platform: 'meta', event: 'Schedule', ref: 'never' }, 'failed', '1 hour');

    const last = await lastOkByPlatform(db.q);
    // Meta has taken nothing, so it is absent: the page says "none".
    expect(last.map((r) => r.platform)).toEqual(['ga4']);
    expect(last[0].at).toBeInstanceOf(Date);
    const hoursAgo = (Date.now() - last[0].at.getTime()) / 3_600_000;
    expect(hoursAgo).toBeGreaterThan(2.9);
    expect(hoursAgo).toBeLessThan(3.1);
  });

  test('the sends that went wrong are listed with their reason, newest first, and never with the booking they belong to', async () => {
    await clear();
    const schedule = (ref: string): SendRef => ({ platform: 'meta', event: 'Schedule', ref });
    const lead = (ref: string): SendRef => ({ platform: 'ga4', event: 'generate_lead', ref });
    // The ref is what names a booking. None of these may come back out.
    const BOOKING = 'booking-0b0c7d0e-1111-4222-8333-000000000001';
    await logged(schedule(BOOKING), 'failed', '2 hours', 'OAuthException_190');
    await logged(lead(BOOKING), 'unknown', '3 hours', 'timeout');
    await logged({ platform: 'ga4', event: 'purchase', ref: 'BB-261222-AAAAAA' }, 'failed', '2 days', 'rejected');
    // Refused, and the log kept no word for why.
    await logged(schedule('no-reason'), 'failed', '4 days');
    // Left "pending" by a server that died: listed under the word the log itself uses for it.
    await logged(schedule('died'), 'pending', '25 minutes');
    // Not problems: accepted, skipped on purpose, being sent right now, and one from before the window.
    await logged(lead('fine'), 'ok', '1 hour');
    await logged(lead('robot'), 'skipped', '1 hour');
    await logged(schedule('in-flight'), 'pending', '2 minutes');
    await logged(schedule('long-ago'), 'failed', '40 days', 'network');

    const listed = await recentProblems(db.q, 30);
    expect(listed.map((p) => [p.platform, p.event, p.state, p.status, p.reason])).toEqual([
      ['meta', 'Schedule', 'unknown', null, 'no_answer'],
      ['meta', 'Schedule', 'failed', 500, 'OAuthException_190'],
      ['ga4', 'generate_lead', 'unknown', null, 'timeout'],
      ['ga4', 'purchase', 'failed', 500, 'rejected'],
      ['meta', 'Schedule', 'failed', 500, null],
    ]);
    for (const p of listed) {
      expect(p.at).toBeInstanceOf(Date);
      // When, where to, what, how it ended and why. Nothing that names a booking or an order.
      expect(Object.keys(p).sort()).toEqual(['at', 'event', 'platform', 'reason', 'state', 'status']);
    }
    expect(JSON.stringify(listed)).not.toContain(BOOKING);
    expect(JSON.stringify(listed)).not.toContain('BB-261222');
    // A wider look takes in the old one; a shorter one drops the rest.
    expect((await recentProblems(db.q, 60)).map((p) => p.reason)).toContain('network');
    expect((await recentProblems(db.q, 1)).map((p) => p.reason)).toEqual(['no_answer', 'OAuthException_190', 'timeout']);

    // Ten at most, the newest ten, however many went wrong.
    for (let i = 0; i < 12; i++) await logged(schedule(`burst-${i}`), 'failed', `${30 + i} minutes`, 'network');
    const ten = await recentProblems(db.q, 30);
    expect(ten).toHaveLength(10);
    expect(ten.map((p) => p.reason)).toEqual(['no_answer', ...Array.from({ length: 9 }, () => 'network')]);
    expect(await recentProblems(db.q, 30, 3)).toHaveLength(3);
    // A limit that makes no sense is one line, not an error and not the whole log.
    expect(await recentProblems(db.q, 30, 0)).toHaveLength(1);
    expect(await recentProblems(db.q, 30, Number.NaN)).toHaveLength(1);
  });

  test('skipped sends are counted by the reason they were skipped for', async () => {
    await clear();
    const lead = (ref: string): SendRef => ({ platform: 'ga4', event: 'generate_lead', ref });
    const schedule = (ref: string): SendRef => ({ platform: 'meta', event: 'Schedule', ref });
    // One opted-out booking is two lines in the log: one per platform.
    await logged(lead('b1'), 'skipped', '1 day', 'opted_out');
    await logged(schedule('b1'), 'skipped', '1 day', 'opted_out');
    await logged(lead('b2'), 'skipped', '8 days', 'opted_out');
    await logged(lead('b3'), 'skipped', '2 days', 'internal');
    await logged(schedule('b3'), 'skipped', '2 days', 'internal');
    await logged(lead('b4'), 'skipped', '3 days');
    // Not skips, and a skip from before the window.
    await logged(schedule('b5'), 'failed', '1 day', 'network');
    await logged(schedule('b6'), 'ok', '1 day');
    await logged(lead('b7'), 'skipped', '45 days', 'opted_out');
    // A skip saved with no reason at all.
    expect(await insertSkip(db.q, schedule('b8'), null)).toBe(true);

    const month = await skipReasons(db.q, 30);
    // Most common first, and the one with no reason last among equals.
    expect(month).toEqual([
      { reason: 'opted_out', n: 3 },
      { reason: 'internal', n: 2 },
      { reason: 'bot', n: 1 },
      { reason: null, n: 1 },
    ]);
    for (const row of month) expect(typeof row.n).toBe('number');
    // They add up to the "Skipped" column of the table over the same days.
    const skippedInTable = (await sendStats(db.q, 30)).filter((r) => r.state === 'skipped').reduce((sum, r) => sum + r.n, 0);
    expect(month.reduce((sum, r) => sum + r.n, 0)).toBe(skippedInTable);
    expect(await skipReasons(db.q, 7)).toEqual([
      { reason: 'internal', n: 2 },
      { reason: 'opted_out', n: 2 },
      { reason: 'bot', n: 1 },
      { reason: null, n: 1 },
    ]);
    expect((await skipReasons(db.q, 60))[0]).toEqual({ reason: 'opted_out', n: 4 });
  });

  test('the reasons behind a day of failures are counted per platform, the most common first', async () => {
    await clear();
    const schedule = (ref: string): SendRef => ({ platform: 'meta', event: 'Schedule', ref });
    const bought = (ref: string): SendRef => ({ platform: 'meta', event: 'Purchase', ref });
    const lead = (ref: string): SendRef => ({ platform: 'ga4', event: 'generate_lead', ref });
    await logged(schedule('m1'), 'failed', '1 hour', 'OAuthException_190');
    await logged(schedule('m2'), 'failed', '2 hours', 'OAuthException_190');
    // Counted across events: the token is as expired for an order as for a booking.
    await logged(bought('m3'), 'failed', '3 hours', 'OAuthException_190');
    await logged(schedule('m4'), 'unknown', '4 hours', 'timeout');
    await logged(schedule('m5'), 'pending', '30 minutes');
    await logged(lead('g1'), 'failed', '5 hours', 'rejected');
    await logged(lead('g2'), 'failed', '6 hours');
    // Outside the day, accepted, skipped, or still on its way: none of them a failure of today.
    await logged(schedule('m6'), 'failed', '30 hours', 'network');
    await logged(schedule('m7'), 'ok', '1 hour');
    await logged(schedule('m8'), 'skipped', '1 hour', 'opted_out');
    await logged(schedule('m9'), 'pending', '2 minutes');

    const day = await failureReasons(db.q, 24);
    expect(day).toEqual([
      { platform: 'ga4', reason: 'rejected', n: 1 },
      { platform: 'ga4', reason: null, n: 1 },
      { platform: 'meta', reason: 'OAuthException_190', n: 3 },
      { platform: 'meta', reason: 'no_answer', n: 1 },
      { platform: 'meta', reason: 'timeout', n: 1 },
    ]);
    for (const row of day) expect(typeof row.n).toBe('number');
    // The same sends the alert counts (`sendStats` over the same day), so the reason is theirs.
    const counted = (await sendStats(db.q, 1)).filter((r) => r.state === 'failed' || r.state === 'unknown').reduce((sum, r) => sum + r.n, 0);
    expect(day.reduce((sum, r) => sum + r.n, 0)).toBe(counted);
    expect((await failureReasons(db.q, 48)).find((r) => r.reason === 'network')).toEqual({ platform: 'meta', reason: 'network', n: 1 });
    // Straight into the alert: Meta's line names the expired token.
    const findings = trackingAlert({
      configured: ['ga4', 'meta'],
      recent: await sendStats(db.q, 1),
      bookings: [],
      reasons: day,
    });
    expect(findings).toEqual([{ kind: 'failures', platform: 'meta', failed: 3, noAnswer: 2, reason: 'OAuthException_190' }]);
  });

  test('bookings that came by a Facebook or Instagram link with no tags are counted', async () => {
    await clear();
    // The exact words lib/channels.ts ends such a name with. The count hangs on them.
    expect(UNTAGGED_LINK_ENDING).toBe('(untagged link)');
    const made = async (email: string, ago: string, channel: string | null, over: Partial<TrackingContextInput> = {}) => {
      const ref = await booking(email, ago);
      await insertContext(db.q, contextRow({ ref, channel, channel_group: 'Organic Social', ...over }));
      return ref;
    };
    await made('a@example.com', '1 day', 'Instagram (untagged link)');
    await made('b@example.com', '2 days', 'Facebook (untagged link)');
    await made('c@example.com', '3 days', 'Facebook or Instagram (untagged link)');
    // Counted whoever made the booking: the question is how often an ad could not be told from a post.
    await made('d@example.com', '4 days', 'Instagram (untagged link)', { opted_out: true });
    // Tagged, so each of these has a name that says what it was.
    await made('e@example.com', '5 days', 'Instagram ad', { channel_group: 'Paid Social' });
    await made('f@example.com', '6 days', 'Facebook (not an ad)');
    // The words somewhere else in a name, or in another case, are another name.
    await made('g@example.com', '7 days', '(untagged link) Instagram');
    await made('h@example.com', '8 days', 'Instagram (Untagged Link)');
    await made('i@example.com', '9 days', null);
    // No saved origin, so no name at all.
    await booking('j@example.com', '10 days');
    // Before the window.
    await made('k@example.com', '40 days', 'Instagram (untagged link)');
    // A signup with the same number as a booking is another thing altogether.
    await insertContext(db.q, contextRow({ kind: 'signup', ref: '999', channel: 'Instagram (untagged link)' }));

    const month = await identifierCoverage(db.q, 30);
    expect(month.bookings).toBe(10);
    expect(month.untagged).toBe(4);
    expect(typeof month.untagged).toBe('number');
    expect((await identifierCoverage(db.q, 60)).untagged).toBe(5);
    expect((await identifierCoverage(db.q, 2)).untagged).toBe(1);
  });

  test('bookings are counted by what they carry that a platform can match', async () => {
    await clear();
    const full = await booking('a@example.com', '2 days');
    const optedOut = await booking('b@example.com', '3 days');
    const staff = await booking('c@example.com', '4 days');
    await booking('nothing-saved@example.com', '5 days');
    const clickOnly = await booking('e@example.com', '6 days');
    const bare = await booking('f@example.com', '7 days');
    const tooOld = await booking('g@example.com', '40 days');

    await insertContext(db.q, contextRow({ ref: full, ga_client_id: '1234567890.1733400000', fbp: 'fb.1.1766000000000.111', fbc: 'fb.1.1766000000001.IwAR', click_ids: { gclid: 'Cj0', fbclid: 'IwAR' } }));
    // An opted-out visitor's row never holds ids (lib/request-shapes.ts), and is not one we could match anyway.
    await insertContext(db.q, contextRow({ ref: optedOut, opted_out: true }));
    await insertContext(db.q, contextRow({ ref: staff, internal: true, ga_client_id: '5.6' }));
    await insertContext(db.q, contextRow({ ref: clickOnly, click_ids: { msclkid: 'abc' } }));
    await insertContext(db.q, contextRow({ ref: bare }));
    await insertContext(db.q, contextRow({ ref: tooOld, ga_client_id: '7.8', fbp: 'fb.1.1.1' }));
    // A signup with the same number as a booking is another thing altogether.
    await insertContext(db.q, contextRow({ kind: 'signup', ref: bare, ga_client_id: '9.9', fbp: 'fb.1.2.2', fbc: 'fb.1.3.3', click_ids: { gclid: 'x' } }));

    const coverage = await identifierCoverage(db.q, 30);
    expect(coverage).toEqual({
      bookings: 6, saved: 5, optedOut: 1, internal: 1, matchable: 3, gaClientId: 1, fbp: 1, fbc: 1, clickId: 2, untagged: 0,
    });
    expect(coverageRows(coverage).map((r) => [r.name, r.count, r.of, r.percent])).toEqual([
      ['Google Analytics browser id', 1, 3, 33],
      ['Meta browser id', 1, 3, 33],
      // Meta puts its id on posts as well as ads, so neither name says "ad".
      ['Meta click id', 1, 3, 33],
      ['Click id, any platform', 2, 3, 67],
    ]);
    // A wider window takes in the older booking.
    expect((await identifierCoverage(db.q, 60)).bookings).toBe(7);
    expect((await identifierCoverage(db.q, 60)).gaClientId).toBe(2);
    expect((await identifierCoverage(db.q, 3)).bookings).toBe(1);
  });

  test('recent bookings that never reached a platform are found', async () => {
    await clear();
    const eid = (n: number) => `booking-0b0c7d0e-1111-4222-8333-${String(n).padStart(12, '0')}`;
    const lead = (n: number): SendRef => ({ platform: 'ga4', event: BOOKING_SEND_EVENTS.ga4, ref: eid(n) });
    const schedule = (n: number): SendRef => ({ platform: 'meta', event: BOOKING_SEND_EVENTS.meta, ref: eid(n) });
    /** A booking with its saved origin. */
    const made = async (n: number, ago: string, over: Partial<TrackingContextInput> = {}) => {
      const ref = await booking(`visitor${n}@example.com`, ago);
      await insertContext(db.q, contextRow({ ref, event_id: eid(n), ...over }));
    };

    // 1: reached both.
    await made(1, '1 hour');
    await logged(lead(1), 'ok');
    await logged(schedule(1), 'ok');
    // 2: Google has it, Meta refused it.
    await made(2, '5 hours');
    await logged(lead(2), 'ok');
    await logged(schedule(2), 'failed');
    // 3: nothing in the log at all.
    await made(3, '20 hours');
    // The same booking's id under another event does not count as its booking send.
    await logged({ platform: 'meta', event: 'Lead', ref: eid(3) }, 'ok');
    // 4 and 5: opted out, and staff. Nothing was meant to be sent.
    await made(4, '2 hours', { opted_out: true });
    await made(5, '2 hours', { internal: true });
    // 6: no saved origin. Nobody can say whether it was meant to be sent.
    await booking('visitor6@example.com', '2 hours');
    // 7: made two minutes ago. Its send may still be on its way.
    await made(7, '2 minutes');
    // 8: older than the two days looked at.
    await made(8, '60 hours');
    // 9: deliberately not sent (a robot). Accounted for.
    await made(9, '30 hours');
    await logged(lead(9), 'skipped');
    await logged(schedule(9), 'skipped');
    // 10: saved without an event id, so no line in the log could be its own.
    await made(10, '3 hours', { event_id: null });
    // 11: Meta gave no answer, and Google's send was left hanging.
    await made(11, '40 hours');
    await logged(schedule(11), 'unknown');
    await logged(lead(11), 'pending', '39 hours');

    expect(await recentBookingsWithoutSend(db.q, 48, ['ga4', 'meta'])).toEqual([
      { platform: 'ga4', bookings: 5, missing: 2 },
      { platform: 'meta', bookings: 5, missing: 3 },
    ]);
    // Only the platforms that are switched on are asked about.
    expect(await recentBookingsWithoutSend(db.q, 48, ['meta'])).toEqual([{ platform: 'meta', bookings: 5, missing: 3 }]);
    expect(await recentBookingsWithoutSend(db.q, 48, ['meta', 'meta'])).toEqual([{ platform: 'meta', bookings: 5, missing: 3 }]);
    expect(await recentBookingsWithoutSend(db.q, 48, [])).toEqual([]);
    // A shorter look back sees fewer bookings; a longer one takes in number 8.
    expect(await recentBookingsWithoutSend(db.q, 12, ['ga4', 'meta'])).toEqual([
      { platform: 'ga4', bookings: 2, missing: 0 },
      { platform: 'meta', bookings: 2, missing: 1 },
    ]);
    expect(await recentBookingsWithoutSend(db.q, 72, ['ga4'])).toEqual([{ platform: 'ga4', bookings: 6, missing: 3 }]);
  });
});

// ── Tracking health: what the page and the email make of the numbers ────────

test.describe('tracking health: the alert', () => {
  const stat = (platform: string, state: SendStat['state'], n: number, event = 'Schedule'): SendStat => ({ platform, event, state, n });

  test('nothing wrong means no email', () => {
    expect(trackingAlert({ configured: ['ga4', 'meta'], recent: [], bookings: [] })).toEqual([]);
    expect(
      trackingAlert({
        configured: ['ga4', 'meta'],
        recent: [stat('meta', 'ok', 40), stat('meta', 'skipped', 12), stat('meta', 'failed', 1), stat('meta', 'unknown', 1), stat('ga4', 'failed', 2)],
        bookings: [
          { platform: 'ga4', bookings: 9, missing: 0 },
          { platform: 'meta', bookings: 9, missing: 0 },
        ],
      })
    ).toEqual([]);
  });

  test('three sends that failed or got no answer in a day are worth an email', () => {
    expect(ALERT).toEqual({ failures: 3, failureHours: 24, bookingHours: 48 });
    // Counted across events, per platform: two refused bookings and one order with no answer.
    expect(
      trackingAlert({
        configured: ['ga4', 'meta'],
        recent: [stat('meta', 'failed', 2), stat('meta', 'unknown', 1, 'Purchase'), stat('ga4', 'failed', 2, 'generate_lead')],
        bookings: [],
      })
    ).toEqual([{ kind: 'failures', platform: 'meta', failed: 2, noAnswer: 1 }]);
    expect(trackingAlert({ configured: ['ga4'], recent: [stat('ga4', 'unknown', 3, 'purchase')], bookings: [] })).toEqual([
      { kind: 'failures', platform: 'ga4', failed: 0, noAnswer: 3 },
    ]);
    // Skipped sends are decisions, not failures, however many there are.
    expect(trackingAlert({ configured: ['meta'], recent: [stat('meta', 'skipped', 500), stat('meta', 'failed', 2)], bookings: [] })).toEqual([]);
  });

  test('a booking that never reached a platform that is switched on is worth an email', () => {
    expect(
      trackingAlert({
        configured: ['ga4', 'meta'],
        recent: [stat('meta', 'ok', 4)],
        bookings: [
          { platform: 'ga4', bookings: 5, missing: 0 },
          { platform: 'meta', bookings: 5, missing: 1 },
        ],
      })
    ).toEqual([{ kind: 'unsent', platform: 'meta', missing: 1, bookings: 5 }]);
  });

  test('a platform that is not switched on is never reported', () => {
    const everythingWrong = {
      recent: [stat('ga4', 'failed', 9, 'generate_lead'), stat('meta', 'failed', 9)],
      bookings: [
        { platform: 'ga4' as const, bookings: 5, missing: 5 },
        { platform: 'meta' as const, bookings: 5, missing: 5 },
      ],
    };
    expect(trackingAlert({ configured: [], ...everythingWrong })).toEqual([]);
    expect(trackingAlert({ configured: ['meta'], ...everythingWrong })).toEqual([
      { kind: 'failures', platform: 'meta', failed: 9, noAnswer: 0 },
      { kind: 'unsent', platform: 'meta', missing: 5, bookings: 5 },
    ]);
    // Both, each named once however the list was passed in.
    expect(trackingAlert({ configured: ['meta', 'ga4', 'meta'], ...everythingWrong }).map((f) => `${f.kind} ${f.platform}`)).toEqual([
      'failures ga4',
      'failures meta',
      'unsent ga4',
      'unsent meta',
    ]);
  });

  test('the email says what is wrong in one line each, with the link', () => {
    expect(findingLine({ kind: 'failures', platform: 'meta', failed: 2, noAnswer: 1 })).toBe('Meta: 2 sends failed and 1 got no answer in the last 24 hours.');
    expect(findingLine({ kind: 'failures', platform: 'ga4', failed: 0, noAnswer: 3 })).toBe('Google Analytics: 3 sends got no answer in the last 24 hours.');
    expect(findingLine({ kind: 'failures', platform: 'ga4', failed: 1, noAnswer: 0 })).toBe('Google Analytics: 1 send failed in the last 24 hours.');
    expect(findingLine({ kind: 'unsent', platform: 'meta', missing: 1, bookings: 1 })).toBe('Meta: 1 of 1 booking from the last 48 hours did not arrive.');
    expect(findingLine({ kind: 'unsent', platform: 'ga4', missing: 2, bookings: 5 })).toBe('Google Analytics: 2 of 5 bookings from the last 48 hours did not arrive.');

    const url = 'https://www.mybusby.com/admin/marketing/health';
    const email = trackingAlertEmail(
      [
        { kind: 'failures', platform: 'meta', failed: 4, noAnswer: 0 },
        { kind: 'unsent', platform: 'ga4', missing: 2, bookings: 5 },
        { kind: 'unsent', platform: 'meta', missing: 5, bookings: 5 },
      ],
      url
    );
    expect(email.subject).toBe('Tracking needs a look: Meta and Google Analytics');
    expect(email.text).toBe(
      [
        'Busby tracking needs a look.',
        '',
        'Meta: 4 sends failed in the last 24 hours.',
        'Google Analytics: 2 of 5 bookings from the last 48 hours did not arrive.',
        'Meta: 5 of 5 bookings from the last 48 hours did not arrive.',
        '',
        `Open tracking health: ${url}`,
      ].join('\n')
    );
    expect(email.html).toContain(`<a href="${url}"`);
    expect(email.html).toContain('Meta: 4 sends failed in the last 24 hours.');
    // A link for staff, to a page behind the password: not one of the tagged customer links.
    expect(email.html).not.toContain('utm_');
    // Whatever ends up in the link is written as text, never as markup.
    expect(trackingAlertEmail([{ kind: 'unsent', platform: 'meta', missing: 1, bookings: 1 }], 'https://x.test/"><script>').html).not.toContain('<script>');
  });

  test('a platform that failed is named with the reason the log kept most often', () => {
    const recent = [stat('meta', 'failed', 4), stat('ga4', 'unknown', 3, 'generate_lead')];
    const found = trackingAlert({
      configured: ['ga4', 'meta'],
      recent,
      bookings: [],
      reasons: [
        { platform: 'meta', reason: 'network', n: 1 },
        { platform: 'meta', reason: 'OAuthException_190', n: 3 },
        // No word kept: never the "reason", however many there are.
        { platform: 'meta', reason: null, n: 9 },
        { platform: 'ga4', reason: 'timeout', n: 2 },
        { platform: 'ga4', reason: 'no_answer', n: 2 },
      ],
    });
    expect(found).toEqual([
      // A tie goes to the first by the alphabet, so two runs say the same.
      { kind: 'failures', platform: 'ga4', failed: 0, noAnswer: 3, reason: 'no_answer' },
      { kind: 'failures', platform: 'meta', failed: 4, noAnswer: 0, reason: 'OAuthException_190' },
    ]);
    // In plain words where we have them, with the stored word beside it for looking up.
    expect(found.map(findingLine)).toEqual([
      'Google Analytics: 3 sends got no answer in the last 24 hours. Most often: Server stopped before the answer came (no_answer).',
      'Meta: 4 sends failed in the last 24 hours. Most often: Meta token expired or wrong (OAuthException_190).',
    ]);
    const email = trackingAlertEmail(found, 'https://www.mybusby.com/admin/marketing/health');
    expect(email.text).toContain('Most often: Meta token expired or wrong (OAuthException_190).');
    expect(email.html).toContain('Most often: Meta token expired or wrong (OAuthException_190).');

    // A word with no plain name is given as it is.
    expect(findingLine({ kind: 'failures', platform: 'meta', failed: 3, noAnswer: 0, reason: 'FacebookApiException_2' })).toBe(
      'Meta: 3 sends failed in the last 24 hours. Most often: FacebookApiException_2.'
    );
    // Another platform's reasons are not this one's, and with none the line is as it was.
    expect(trackingAlert({ configured: ['meta'], recent, bookings: [], reasons: [{ platform: 'ga4', reason: 'timeout', n: 5 }] })).toEqual([
      { kind: 'failures', platform: 'meta', failed: 4, noAnswer: 0 },
    ]);
    expect(trackingAlert({ configured: ['meta'], recent, bookings: [] })).toEqual([{ kind: 'failures', platform: 'meta', failed: 4, noAnswer: 0 }]);
    // Fewer than three failures is no finding, whatever the reasons say.
    expect(
      trackingAlert({ configured: ['meta'], recent: [stat('meta', 'failed', 2)], bookings: [], reasons: [{ platform: 'meta', reason: 'network', n: 2 }] })
    ).toEqual([]);
    // On the live site the reasons are read over the same hours as the counts and
    // handed over with them. lib/health-alert.ts is server code and cannot be
    // loaded here, so that is checked where it is written.
    const nightly = readFileSync(path.join(__dirname, '..', 'lib/health-alert.ts'), 'utf8');
    expect(nightly).toContain('failureReasons(ALERT.failureHours)');
    expect(nightly).toContain('reasons: reasons ?? []');
    // Whatever word the log holds is written as text, never as markup.
    const odd = trackingAlertEmail([{ kind: 'failures', platform: 'meta', failed: 3, noAnswer: 0, reason: '<script>x</script>' }], 'https://x.test/');
    expect(odd.html).not.toContain('<script>');
  });

  test('each reason the log keeps has a plain name, and a word without one is shown as it is', () => {
    expect(reasonName('opted_out')).toBe('Visitor opted out');
    expect(reasonName('internal')).toBe('Staff browser');
    expect(reasonName('bot')).toBe('Robot');
    expect(reasonName('timeout')).toBe('No answer in time');
    expect(reasonName('rejected')).toBe('Refused by the platform');
    // Meta's own numbers for the cases an owner can act on, with or without the extra number Meta adds.
    expect(reasonName('OAuthException_190')).toBe('Meta token expired or wrong');
    expect(reasonName('OAuthException_190_463')).toBe('Meta token expired or wrong');
    expect(reasonName('OAuthException_1900')).toBeUndefined();
    expect(reasonName('FacebookApiException_2')).toBeUndefined();
    for (const none of [null, undefined, '']) expect(reasonName(none)).toBeUndefined();
    // A word that happens to be the name of something every object has is still just a word.
    for (const word of ['constructor', 'toString', '__proto__']) expect(reasonName(word), word).toBeUndefined();
    expect(reasonText('opted_out')).toBe('Visitor opted out (opted_out)');
    expect(reasonText('FacebookApiException_2')).toBe('FacebookApiException_2');
    expect(reasonText(null)).toBe('');
    // Every word the site itself writes into the log, read from the code that
    // writes it: what each sender gives as the reason when a send does not go through...
    const written = new Set<string>();
    for (const file of ['lib/ga-server.ts', 'lib/meta-server.ts', 'lib/send-steps.ts']) {
      const found = [...readFileSync(path.join(__dirname, '..', file), 'utf8').matchAll(/detail: '([a-z_]+)'/g)].map((m) => m[1]);
      expect(found.length, file).toBeGreaterThan(0);
      for (const word of found) written.add(word);
    }
    // This one is given back when the log itself cannot be reached, so it is never in it.
    expect(written.delete('ledger_unavailable')).toBe(true);
    // ...and the reasons for not sending at all.
    for (const file of ['lib/booking-report.ts', 'lib/lead-shapes.ts', 'lib/order-shapes.ts', 'lib/outcome-shapes.ts']) {
      const code = readFileSync(path.join(__dirname, '..', file), 'utf8');
      const unions = [
        ...code.matchAll(/function skipReason\([^)]*\): ([^{]+)\{/g),
        ...code.matchAll(/type PurchaseSkip = ([^;]+);/g),
        ...code.matchAll(/action: 'skip'; reason: ([^}]+)\}/g),
        ...code.matchAll(/const refuse = \(reason: ([^)]+)\)/g),
        ...code.matchAll(/skips\.push\(\{ \.\.\.w, reason: ([^}]+)\}/g),
      ].map((m) => m[1]);
      expect(unions.length, file).toBeGreaterThan(0);
      for (const union of unions) for (const word of union.matchAll(/'([a-z_]+)'/g)) written.add(word[1]);
    }
    for (const word of [...SKIP_DETAILS, NO_ANSWER, 'other']) written.add(word);
    // The reading found what is known to be there, so it is not passing by seeing nothing.
    for (const word of ['opted_out', 'cross_site', 'test_order', 'no_context', 'no_client_id', 'timeout', 'no_source_url']) {
      expect([...written], word).toContain(word);
    }
    for (const word of written) expect(reasonName(word), word).toBeTruthy();
    // Every reason in the sample has something to show.
    for (const row of [...(HEALTH_SAMPLE.problems ?? []), ...(HEALTH_SAMPLE.skips ?? [])]) expect(reasonText(row.reason)).not.toBe('');
  });
});

test.describe('tracking health: the page’s own sums', () => {
  test('a setting shows as on, off or "check", and its value never leaves the server', () => {
    const secret = 'EAABsbCS1iHgBAK-super-secret-token';
    const states = switchStates({
      GA_MP_API_SECRET: secret,
      META_CAPI_TOKEN: '   ',
      NEXT_PUBLIC_BOOKING_VALUE_USD: '150',
      TRACK_SIGNUP_LEADS: 'on',
      TRACK_STORE_SALES: 'yes',
      CRON_SECRET: secret,
    });
    expect(states.map((s) => s.name)).toEqual([
      'GA_MP_API_SECRET',
      'META_CAPI_TOKEN',
      'NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO',
      'GOOGLE_ADS_PURCHASE_SEND_TO',
      'NEXT_PUBLIC_BOOKING_VALUE_USD',
      'TRACK_SIGNUP_LEADS=on',
      'TRACK_STORE_SALES=on',
      'GOOGLE_ADS_SALE_CONVERSION_NAME',
      'STRIPE_WEBHOOK_SECRET',
      'CRON_SECRET',
    ]);
    expect(Object.fromEntries(states.map((s) => [s.name, s.state]))).toEqual({
      GA_MP_API_SECRET: 'on',
      // Spaces are not a token.
      META_CAPI_TOKEN: 'off',
      NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO: 'off',
      GOOGLE_ADS_PURCHASE_SEND_TO: 'off',
      NEXT_PUBLIC_BOOKING_VALUE_USD: 'on',
      // Switched on, and Meta's token is not set: nothing can be sent.
      'TRACK_SIGNUP_LEADS=on': 'check',
      // Only the word "on" switches these two on.
      'TRACK_STORE_SALES=on': 'off',
      GOOGLE_ADS_SALE_CONVERSION_NAME: 'off',
      STRIPE_WEBHOOK_SECRET: 'off',
      CRON_SECRET: 'on',
    });
    expect(JSON.stringify(states)).not.toContain(secret);
    expect(JSON.stringify(states)).not.toContain('150');
    // A state, and for "check" a few fixed words. Nothing else.
    for (const s of states) {
      expect(Object.keys(s).sort()).toEqual(s.state === 'check' ? ['label', 'name', 'note', 'state'] : ['label', 'name', 'state']);
    }
    expect(switchStates({}).every((s) => s.state === 'off')).toBe(true);
    expect(SWITCHES).toHaveLength(10);
  });

  test('"On" means the site will use the setting, not that it holds something', () => {
    const one = (name: string, env: Record<string, string>) => {
      const found = switchStates(env).find((s) => s.name === name);
      expect(found, name).toBeDefined();
      return found!;
    };
    const OURS = `${GOOGLE_ADS_ID}/AbC-dEf_123`;

    // A Google Ads setting: the booking one and the purchase one are judged alike,
    // by the check the pages themselves ask before they send.
    for (const name of ['NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO', 'GOOGLE_ADS_PURCHASE_SEND_TO']) {
      expect(one(name, { [name]: OURS }).state, name).toBe('on');
      expect(one(name, { [name]: ` ${OURS}\n` }).state, name).toBe('on');
      for (const wrong of ['AW-123456789/AbCdEfGh', GOOGLE_ADS_ID, 'AbCdEfGh', 'booking-label-only', 'G-QTPQJDTM2Z', 'yes', `${GOOGLE_ADS_ID}/`]) {
        const got = one(name, { [name]: wrong });
        expect(got.state, `${name} ${wrong}`).toBe('check');
        expect(got.note).toBe(`Needs the form ${GOOGLE_ADS_ID}/label`);
        // The page and the site agree: what shows "check" is what the site will not send to.
        expect(adsSendTo(wrong), wrong).toBeUndefined();
        expect(adsConversion(wrong, 'booking-x', 150, undefined), wrong).toBeUndefined();
      }
      expect(one(name, { [name]: '  ' }).state, name).toBe('off');
    }

    // A booking value: judged by the code that reads it.
    for (const good of ['150', '149.50', '0.5', '99999.99']) {
      expect(one('NEXT_PUBLIC_BOOKING_VALUE_USD', { NEXT_PUBLIC_BOOKING_VALUE_USD: good }).state, good).toBe('on');
      expect(parseBookingValue(good), good).toBeGreaterThan(0);
    }
    for (const bad of ['150.999', '150.555', '100000', '200000', '1e3', '0x10', '150.', 'Infinity', '0.001', '0', '-5', 'abc', '$150']) {
      const got = one('NEXT_PUBLIC_BOOKING_VALUE_USD', { NEXT_PUBLIC_BOOKING_VALUE_USD: bad });
      expect(got.state, bad).toBe('check');
      expect(got.note).toBe('Needs an amount such as 150 or 149.50');
      expect(parseBookingValue(bad), bad).toBeUndefined();
    }
    expect(one('NEXT_PUBLIC_BOOKING_VALUE_USD', { NEXT_PUBLIC_BOOKING_VALUE_USD: '' }).state).toBe('off');

    // A conversion name the sale files would write their own default over.
    const NAME = 'GOOGLE_ADS_SALE_CONVERSION_NAME';
    expect(one(NAME, { [NAME]: 'Showroom purchase' }).state).toBe('on');
    for (const bad of ['x'.repeat(101), '=SUM(A1)', '+1', '-1', '@name', 'two\nlines']) {
      const got = one(NAME, { [NAME]: bad });
      expect(got.state, bad).toBe('check');
      expect(got.note).toBe(`Not usable as a name: the files say "${DEFAULT_CONVERSION_NAME}"`);
      expect(conversionName(bad), bad).toBe(DEFAULT_CONVERSION_NAME);
    }

    // Email signups go to Meta only, so the switch needs Meta's token.
    const LEADS = 'TRACK_SIGNUP_LEADS=on';
    expect(one(LEADS, { TRACK_SIGNUP_LEADS: 'on' })).toMatchObject({ state: 'check', note: 'Needs META_CAPI_TOKEN' });
    expect(one(LEADS, { TRACK_SIGNUP_LEADS: 'on', GA_MP_API_SECRET: 's' })).toMatchObject({ state: 'check', note: 'Needs META_CAPI_TOKEN' });
    expect(one(LEADS, { TRACK_SIGNUP_LEADS: 'on', META_CAPI_TOKEN: ' ' }).state).toBe('check');
    expect(one(LEADS, { TRACK_SIGNUP_LEADS: 'on', META_CAPI_TOKEN: 't' })).toEqual({
      name: LEADS,
      label: 'Email signups reach Meta as leads',
      state: 'on',
    });
    expect(one(LEADS, { TRACK_SIGNUP_LEADS: 'off', META_CAPI_TOKEN: 't' }).state).toBe('off');

    // Showroom sales go to either platform, so one password is enough and none is not.
    const SALES = 'TRACK_STORE_SALES=on';
    expect(one(SALES, { TRACK_STORE_SALES: 'on' })).toMatchObject({ state: 'check', note: 'Needs GA_MP_API_SECRET or META_CAPI_TOKEN' });
    expect(one(SALES, { TRACK_STORE_SALES: 'on', GA_MP_API_SECRET: 's' }).state).toBe('on');
    expect(one(SALES, { TRACK_STORE_SALES: 'on', META_CAPI_TOKEN: 't' }).state).toBe('on');
    expect(one(SALES, { TRACK_STORE_SALES: 'ON', META_CAPI_TOKEN: 't' }).state).toBe('off');

    // The words beside "check" are fixed. Nothing of the value is in them.
    const leaky = switchStates({
      NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO: 'AW-999999999/SeCrEt-LaBeL',
      GOOGLE_ADS_PURCHASE_SEND_TO: 'purchase-SeCrEt',
      NEXT_PUBLIC_BOOKING_VALUE_USD: '123456.789',
      GOOGLE_ADS_SALE_CONVERSION_NAME: '=SeCrEt()',
    });
    expect(leaky.filter((s) => s.state === 'check')).toHaveLength(4);
    expect(JSON.stringify(leaky)).not.toMatch(/SeCrEt|999999999|123456/);
  });

  test('a password the site uses exactly as typed shows "check" when a space or a line break came along with it', () => {
    // Pasted with a stray space, these two stop working: Stripe's messages are
    // refused, and so is the nightly call. The page used to trim the value
    // before looking, and said "On".
    const secret = 'whsec_SeCrEt123';
    for (const name of ['STRIPE_WEBHOOK_SECRET', 'CRON_SECRET']) {
      const one = (value: string) => switchStates({ [name]: value }).find((s) => s.name === name)!;
      expect(one(secret).state, name).toBe('on');
      for (const stray of [`${secret}\n`, ` ${secret}`, `${secret} `, `\t${secret}\r\n`]) {
        expect(one(stray), `${name} ${JSON.stringify(stray)}`).toMatchObject({ state: 'check', note: 'Has a space or line break around it' });
        expect(JSON.stringify(one(stray))).not.toContain('SeCrEt');
      }
      for (const none of ['', '  ', '\n']) expect(one(none).state, name).toBe('off');
    }
    // Everywhere else the site trims the value itself, so there a stray space does no harm.
    expect(switchStates({ GA_MP_API_SECRET: ` ${secret}\n`, META_CAPI_TOKEN: `${secret}\n` }).filter((s) => s.state === 'on')).toHaveLength(2);

    // The page looks past a stray space exactly where the site does. Read from
    // every place the site reads one of these settings, so if one of them starts
    // or stops trimming, this says which switch to change with it.
    const code = Object.entries(siteCode());
    for (const { env, needs } of SWITCHES) {
      const readings = code.flatMap(([file, text]) =>
        [...text.matchAll(new RegExp(`(\\w+\\()?process\\.env\\.${env}\\b(\\?\\.trim\\(\\))?`, 'g'))].map((m) => ({
          file,
          // `adsSendTo` trims what it is given.
          trims: Boolean(m[2]) || m[1] === 'adsSendTo(',
        }))
      );
      expect(readings.length, `${env} is read somewhere`).toBeGreaterThan(0);
      for (const { file, trims } of readings) expect(trims, `${env} in ${file}: "as_typed" only when it is not trimmed`).toBe(needs !== 'as_typed');
    }
  });

  test('the purchase setting is handed to the order page only when it passes the booking setting’s check', () => {
    const OURS = `${GOOGLE_ADS_ID}/AbC-dEf_123`;
    expect(adsSendTo(OURS)).toBe(OURS);
    expect(adsSendTo(`  ${OURS} `)).toBe(OURS);
    for (const wrong of [undefined, null, '', ' ', 7, 'AW-123456789/AbCdEfGh', GOOGLE_ADS_ID, `${GOOGLE_ADS_ID}/`, `${GOOGLE_ADS_ID}/a b`, `x${OURS}`, 'booking-label-only']) {
      expect(adsSendTo(wrong), String(wrong)).toBeUndefined();
    }
    // The booking conversion asks the same question, so the two cannot disagree.
    expect(adsConversion(OURS, 'booking-x', undefined, undefined)?.params.send_to).toBe(OURS);
    // lib/order-tracking.ts cannot be loaded here (it is server code), so its
    // one reading of the setting is checked where it is written.
    const orderTracking = readFileSync(path.join(__dirname, '..', 'lib/order-tracking.ts'), 'utf8');
    expect(orderTracking).toContain('const sendTo = adsSendTo(process.env.GOOGLE_ADS_PURCHASE_SEND_TO);');
    expect(orderTracking.match(/process\.env\.GOOGLE_ADS_PURCHASE_SEND_TO/g)).toHaveLength(1);
  });

  test('a send the platform took is called "Accepted", since Google says yes to anything', () => {
    expect(SEND_ENDS).toEqual([
      { state: 'ok', name: 'Accepted' },
      { state: 'failed', name: 'Failed' },
      { state: 'unknown', name: 'No answer' },
      { state: 'skipped', name: 'Skipped' },
    ]);
    // And the checklist has the one step that proves the password is right.
    const analytics = ownerChecklist().find((g) => g.account === 'Google Analytics')!;
    expect(analytics.items).toContainEqual({
      check: 'After setting GA_MP_API_SECRET: a test booking from a private window shows generate_lead',
      where: 'Reports › Realtime',
    });
    // Nothing the screen or the email says calls a send "delivered".
    const page = readFileSync(path.join(__dirname, '..', 'app/admin/marketing/health/page.tsx'), 'utf8');
    const shapes = readFileSync(path.join(__dirname, '..', 'lib/health-shapes.ts'), 'utf8');
    expect(page).toContain('last accepted');
    expect(page).not.toMatch(/delivered/i);
    expect(shapes).not.toMatch(/name: 'Delivered'/);
  });

  test('the table of sends puts the last 7 and the last 30 days side by side', () => {
    const table = sendTable(HEALTH_SAMPLE.week ?? [], HEALTH_SAMPLE.month ?? []);
    expect(table.map((r) => `${r.platform} ${r.event}`)).toEqual([
      'ga4 generate_lead',
      'ga4 purchase',
      'ga4 refund',
      'meta Lead',
      'meta Purchase',
      'meta Schedule',
      'meta store_purchase',
    ]);
    expect(table.find((r) => r.platform === 'meta' && r.event === 'Schedule')).toEqual({
      platform: 'meta',
      event: 'Schedule',
      week: { ok: 10, failed: 1, unknown: 0, skipped: 3 },
      month: { ok: 44, failed: 2, unknown: 1, skipped: 9 },
    });
    // In the month but not the week: the week reads zero, the row is still there.
    expect(table.find((r) => r.event === 'refund')?.week).toEqual({ ok: 0, failed: 0, unknown: 0, skipped: 0 });
    expect(sendTable([], [])).toEqual([]);
  });

  test('a share of nothing is no share, not zero and not an error', () => {
    expect(percent(0, 0)).toBeNull();
    expect(percent(5, 0)).toBeNull();
    expect(percent(0, 4)).toBe(0);
    expect(percent(1, 3)).toBe(33);
    expect(percent(39, 46)).toBe(85);
    expect(percent(9, 4)).toBe(100);
  });

  test('the owner checklist covers each account, one line and one place per item', () => {
    const checklist = ownerChecklist();
    expect(checklist.map((g) => g.account)).toEqual(['Google Ads', 'Google Analytics', 'Meta', 'Vercel']);
    for (const group of checklist) {
      expect(group.items.length, group.account).toBeGreaterThan(0);
      // Each line is its own, so the page can tell them apart.
      expect(new Set(group.items.map((item) => item.check)).size, group.account).toBe(group.items.length);
      for (const item of group.items) {
        expect(item.check.length, item.check).toBeLessThan(140);
        expect(item.where, item.check).toMatch(/›/);
        // A line, not a paragraph: one sentence at most.
        expect(item.check, item.check).not.toMatch(/\.\s/);
        // The house rule for anything staff read: no em dashes.
        expect(item.check + item.where + (item.copy?.text ?? '')).not.toContain('—');
        expect(Object.keys(item).sort(), item.check).toEqual(item.copy ? ['check', 'copy', 'where'] : ['check', 'where']);
        if (item.copy) {
          // Something to paste: no spaces, no line breaks, and a short name for its button.
          expect(item.copy.text, item.check).toMatch(/^\S(.*\S)?$/);
          expect(item.copy.what, item.check).toMatch(/^[A-Za-z ]{3,30}$/);
        }
      }
    }
    // The sample page shows the same list, with the name the files use by default.
    expect(HEALTH_SAMPLE.checklist).toEqual(checklist);
  });

  test('the owner is asked whether Meta’s pixel stays on the page for guests 65 and older', () => {
    // The site keeps that page apart from customers' details in what it sends,
    // but the pixel itself still loads there. Keeping it or not is the owner's call.
    const meta = ownerChecklist().find((g) => g.account === 'Meta')!;
    const asked = meta.items.filter((item) => item.check.includes('/senior-booking'));
    expect(asked).toHaveLength(1);
    // One short line, like the rest of the list: what is so, and the choice.
    expect(asked[0].check).toBe('Pixel still runs on /senior-booking (guests 65 and older): keep or remove');
    expect(asked[0].where).toMatch(/^Events Manager › Busby Website › /);
  });

  test('the checklist has the steps the dashboard needs to pay off', () => {
    const items = (account: string, env: Record<string, string | undefined> = {}) =>
      ownerChecklist(env).find((g) => g.account === account)!.items;
    const line = (account: string, start: string, env: Record<string, string | undefined> = {}) => {
      const found = items(account, env).filter((item) => item.check.startsWith(start));
      expect(found, start).toHaveLength(1);
      return found[0];
    };

    // Meta: every ad tagged, or it cannot be told from a post. The string is
    // what Ads Manager takes, with Meta's own words in double braces.
    expect(line('Meta', 'URL parameters on every ad')).toEqual({
      check: 'URL parameters on every ad: without them an ad cannot be told from a post',
      where: 'Ads Manager › Ad › Tracking › URL parameters',
      copy: {
        text:
          'utm_source={{site_source_name}}&utm_medium=paid_social&utm_campaign={{campaign.name}}&utm_content={{ad.name}}' +
          '&campaign_id={{campaign.id}}&adset_id={{adset.id}}&ad_id={{ad.id}}&placement={{placement}}',
        what: 'URL parameters',
      },
    });
    expect(items('Meta')[0].copy?.text).toBe(META_URL_PARAMETERS);
    // It carries what makes a Meta click an ad to the site: a paid medium, and the ids of the campaign, ad set and ad.
    const tags = new URLSearchParams(META_URL_PARAMETERS);
    expect(tags.get('utm_medium')).toBe('paid_social');
    expect([...tags.keys()]).toEqual(['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'campaign_id', 'adset_id', 'ad_id', 'placement']);

    // Google Ads: the click id, the keyword and the ad on every link.
    expect(line('Google Ads', 'Auto-tagging')).toEqual({ check: 'Auto-tagging: on', where: 'Admin › Account settings › Auto-tagging' });
    expect(line('Google Ads', 'Final URL suffix').copy).toEqual({ text: 'utm_term={keyword}&utm_content={creative}', what: 'final URL suffix' });
    expect(GOOGLE_FINAL_URL_SUFFIX).toBe('utm_term={keyword}&utm_content={creative}');

    // The conversion action's name: the one the sale files will really carry,
    // so the default shows when nothing is set, and when what is set will not be used.
    const NAMED = 'A conversion action named exactly';
    expect(line('Google Ads', NAMED)).toEqual({
      check: 'A conversion action named exactly as the showroom sale files name it',
      where: 'Goals › Conversions › Summary',
      copy: { text: 'Showroom sale', what: 'conversion name' },
    });
    expect(DEFAULT_CONVERSION_NAME).toBe('Showroom sale');
    expect(line('Google Ads', NAMED, { GOOGLE_ADS_SALE_CONVERSION_NAME: ' Mattress sold in store ' }).copy?.text).toBe('Mattress sold in store');
    for (const unusable of ['=SUM(A1)', 'x'.repeat(101), '   ']) {
      expect(line('Google Ads', NAMED, { GOOGLE_ADS_SALE_CONVERSION_NAME: unusable }).copy?.text, unusable).toBe('Showroom sale');
    }
    // No other setting finds its way into the list.
    const secret = 'EAABsbCS1iHgBAK-super-secret-token';
    const withSecrets = ownerChecklist({ GA_MP_API_SECRET: secret, META_CAPI_TOKEN: secret, ADMIN_PASSWORD: secret, CRON_SECRET: secret });
    expect(JSON.stringify(withSecrets)).not.toContain(secret);
    expect(withSecrets).toEqual(ownerChecklist());

    // Showroom sales: all three roads named, and one allowed.
    const oneWay = line('Google Ads', 'Showroom sales imported one way only');
    for (const road of ['the Google Ads file', 'the Data Manager file', 'the close_convert_lead key event']) expect(oneWay.check).toContain(road);
    expect(line('Google Ads', 'Google Ads file:').check).toBe('Google Ads file: enhanced conversions for leads off for that conversion action');
    expect(line('Google Ads', 'Data Manager file:').check).toBe(
      'Data Manager file: email and phone match only with the booking conversion setting on'
    );

    // Vercel: the owner's own browser counts as staff, and nothing limits guesses at the password.
    expect(line('Vercel', 'Test from a private window').check).toBe('Test from a private window: a browser that has opened /admin counts as staff');
    expect(line('Vercel', 'ADMIN_PASSWORD')).toEqual({
      check: 'ADMIN_PASSWORD long and random: nothing limits wrong guesses',
      where: 'Project › Settings › Environment Variables',
    });
  });

  // ── The words Google Analytics must be told about ──────────────────────────
  //
  // Google keeps an event's word out of its reports until it is registered as a
  // custom dimension. The checklist lists the words; these tests collect them
  // from the code that sends them, so a word added later cannot be left off.
  //
  // tests/event-words.ts reads the code, both sides of every condition, so a
  // word sent only now and then is found as surely as one that is always sent.
  // Then every helper of lib/events.ts and lib/track.ts is run as well, and
  // whatever is heard has to be among the words that were read: that is what
  // shows the reading is not passing by seeing nothing.

  /** What Google Analytics knows without being told: its own names for money, orders and visits, and its own settings. */
  const GOOGLE_OWN = [
    'currency', 'value', 'items', 'transaction_id', 'tax', 'shipping', 'send_to', 'engagement_time_msec', 'session_id',
    'user_data', 'ignore_referrer', 'ads_data_redaction', 'allow_ad_personalization_signals',
  ];

  const SAMPLE_ITEM = { id: 'studio-go', name: 'Studio Go', variant: 'Queen', price: 599, quantity: 1, brand: 'Busby', category: 'Studio', discount: 50 };
  const SAMPLE_ORDER: TrackedOrder = {
    id: 'BB-261223-ABCDEF',
    value: 599,
    tax: 41.93,
    shipping: 0,
    currency: 'USD',
    items: [SAMPLE_ITEM],
    fulfillment: 'pickup',
  };
  const SAMPLE_SEND_TO = `${GOOGLE_ADS_ID}/AbC-dEf_123`;

  /** The words found in a page that sends events, given the bus as lib/tracker.ts has it and any other files. */
  function wordsIn(page: string, more: Record<string, string> = {}): string[] {
    const bus = `export function google(name: string, params: Record<string, unknown> = {}) { window.gtag?.('event', name, params); }`;
    return [
      ...eventWords({
        'lib/tracker.ts': bus,
        'app/page.tsx': `import { google } from '@/lib/tracker';\nimport { built } from '@/lib/built';\n${page}`,
        ...more,
      }).keys(),
    ].sort();
  }

  test('the reading of events finds a word that is sent only under a condition', () => {
    // Each way of leaving a word out now and then: none of them hides it.
    expect(wordsIn(`google('x', { a: 1, ...(late ? { b: 2 } : {}) });`)).toEqual(['a', 'b']);
    expect(wordsIn(`google('x', { a: 1, ...(late ? {} : { b: 2 }) });`)).toEqual(['a', 'b']);
    expect(wordsIn(`google('x', { ...(late && { b: 2 }), ...(c ?? { d: 1 }) });\nconst c = undefined;`)).toEqual(['b', 'd']);
    expect(wordsIn(`if (late) google('x', { a });\nelse google('y', late ? { b } : { 'c': 1, ['d']: 2 });`)).toEqual(['a', 'b', 'c', 'd']);
    expect(wordsIn(`const p: P = { a: 1 };\nif (late) p.b = 2;\nif (later) p['c'] ??= 3;\nObject.assign(p, { d: 4 });\ngoogle('x', p);`)).toEqual(['a', 'b', 'c', 'd']);
    expect(wordsIn(`let p = { a: 1 };\nif (late) p = { ...p, b: 2 };\ngoogle('x', p);`)).toEqual(['a', 'b']);
    expect(wordsIn(`let e = { params: { a: 1 } };\nif (late) e = { ...e, params: { b: 2 } };\ngoogle('x', e.params);`)).toEqual(['a', 'b']);
    expect(wordsIn(`function mark(q: P) { const r = q; if (late) r.b = 2; }\nconst p = { a: 1 };\nmark(p);\ngoogle('x', p);`)).toEqual(['a', 'b']);
    // The same inside a function in another file, by each way out of it.
    const lib = (text: string) => ({ 'lib/built.ts': text });
    expect(wordsIn(`google('x', built(1));`, lib(`export function built(n: number) { if (n > 5) return { a: 1 };\n return { b: 2, ...(n < 0 ? { c: 3 } : {}) }; }`))).toEqual(['a', 'b', 'c']);
    expect(wordsIn(`const ads = built(1);\nif (ads) google('x', ads.params);`, lib(`export const built = (n: number) => (n ? { user: { no: 1 }, params: { a: 1, ...(n > 5 ? { b: 2 } : {}) } } : undefined);`))).toEqual(['a', 'b']);
    expect(wordsIn(`const { params } = built();\ngoogle('x', params);`, lib(`export const built = () => ({ params: { a: 1 }, other: { no: 1 } });`))).toEqual(['a']);
    // Words a caller hands to the function that sends the event, under whatever name it was imported.
    expect(
      wordsIn(`built([1]);\nbuilt([1], { b: 2, ...(late && { c: 3 }) });`, lib(`import { google as send } from './tracker';\nexport function built(items: number[], extra = {}) { send('x', { a: 1, ...extra }); }`))
    ).toEqual(['a', 'b', 'c']);
    // Added to every event, in the bus itself or by the page head.
    expect(wordsIn(`google('x', { a: 1 });`, { 'lib/tracker.ts': `export function google(name: string, params = {}) { window.gtag?.('event', name, { ...params, ...(late ? { b: 2 } : {}) }); }` })).toEqual(['a', 'b']);
    expect(wordsIn('', { 'head.js': `gtag('js',new Date());gtag('config',C.ga,pay?{a:'true'}:{});gtag('set','b',true);gtag('set',{c:1});gtag('consent','default',{no:1});` })).toEqual(['a', 'b', 'c']);
    // From the server.
    expect(
      wordsIn(`sendGa({ clientId, events: [{ name: 'x', params: { a, ...(late ? { b: 2 } : {}) } }, { name: 'y', params: late ? { c: 3 } : {} }] });`)
    ).toEqual(['a', 'b', 'c']);
    expect(
      wordsIn('', lib(`export const built = (o: O) => ({ client_id: o.clientId, events: o.events.map((e) => ({ name: e.name, params: { ...e.params, ...(late ? { a: 1 } : {}) } })) });`))
    ).toEqual(['a']);
    // Not an event: another function of the same name, a longer name, a function that is only written down.
    expect(wordsIn(`function maps() { const google = (o: object) => o; google({ no: 1 }); }\nnotgoogle('x', { no: 1 });\nfunction never() { return { no: 1 }; }`)).toEqual([]);
    expect(wordsIn('google(`${offer}_view`);\ngoogle("x", {});')).toEqual([]);
  });

  test('what the reading of events cannot follow stops it, so a word is never passed over', () => {
    expect(() => wordsIn(`google('x', JSON.parse(text));`)).toThrow(/app\/page\.tsx:3: .*not a function of the site/);
    expect(() => wordsIn(`google('x', { [word]: 1 });`)).toThrow(/worked out as it runs/);
    expect(() => wordsIn(`const p = {};\np[word] = 1;\ngoogle('x', p);`)).toThrow(/worked out as it runs/);
    expect(() => wordsIn(`google('x', { ...somewhere });`)).toThrow(/cannot be found/);
    expect(() => wordsIn(`google('x', ads.params);\nconst ads = { other: {} };`)).toThrow(/no "params" on it/);
    expect(() => wordsIn(`google(...all);`)).toThrow(/arguments are spread/);
    expect(() => wordsIn(`names.forEach(google);`)).toThrow(/handed on instead of called/);
    expect(() => wordsIn(`for (const p of all) google('x', p);`)).toThrow(/cannot be found/);
    expect(() => wordsIn(`const events = [lead];\nsendGa({ clientId, events });`)).toThrow(/not written out/);
    expect(() => wordsIn(`sendGa({ events: [{ name: 'x' }] });`)).toThrow(/no "params" on it/);
    expect(() => wordsIn(`window.gtag('get', 'G-1', 'session_id', () => {});`)).toThrow(/not a command this test knows/);
  });

  /** What the site's helpers send from a visitor's browser, heard on the bus they all go through (lib/tracker.ts). */
  function heard(run: () => void): SentEvent[] {
    const events: SentEvent[] = [];
    const stop = subscribe((e) => void events.push(e));
    const info = console.info;
    // The bus only looks at `window`, so a stand-in is enough: a visitor on a preview, not staff, not opted out.
    Reflect.set(globalThis, 'window', {
      location: { hostname: 'localhost', pathname: '/', search: '' },
      __bb: { live: false, internal: false, gpc: false, consentRegion: false, optedOut: false, tags: false },
    });
    console.info = () => {};
    try {
      run();
    } finally {
      stop();
      Reflect.deleteProperty(globalThis, 'window');
      console.info = info;
    }
    return events;
  }

  test('the checklist names every word of ours that Google Analytics must be told about', () => {
    const read = eventWords(siteCode());

    // Every helper, run, to hold the reading to what is really sent. `anything`
    // answers to whatever word a helper asks it for.
    const anything = new Proxy({}, { get: () => 'x' }) as never;
    const RUN: Record<string, () => void> = {
      trackContactClick: () => siteEvents.trackContactClick(anything),
      trackDirections: () => siteEvents.trackDirections(anything),
      trackSocialClick: () => siteEvents.trackSocialClick(anything),
      trackCta: () => siteEvents.trackCta(anything),
      trackVideo: () => siteEvents.trackVideo('start', anything),
      trackQuiz: () => siteEvents.trackQuiz('step', anything),
      trackSignup: () => siteEvents.trackSignup(anything),
      trackBookingStep: () => siteEvents.trackBookingStep('error', anything),
      trackPageNotFound: () => siteEvents.trackPageNotFound(),
      trackViewItem: () => shopEvents.trackViewItem(SAMPLE_ITEM),
      trackAddToCart: () => shopEvents.trackAddToCart(SAMPLE_ITEM),
      trackRemoveFromCart: () => shopEvents.trackRemoveFromCart([SAMPLE_ITEM]),
      trackViewCart: () => shopEvents.trackViewCart([SAMPLE_ITEM]),
      trackBeginCheckout: () => void shopEvents.trackBeginCheckout([SAMPLE_ITEM]),
      trackPurchase: () => shopEvents.trackPurchase({ livemode: true, order: SAMPLE_ORDER, ads: { sendTo: SAMPLE_SEND_TO } }),
      trackFulfillmentChoice: () => shopEvents.trackFulfillmentChoice('pickup'),
      // Counted once per page load, so it is heard the first time it is run and not again.
      trackCheckoutAbandon: () => shopEvents.trackCheckoutAbandon(),
    };
    // A helper added to either file has to be run here, or its words would go unheard.
    const helpers = [...Object.entries(siteEvents), ...Object.entries(shopEvents)]
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => name);
    expect(helpers.sort()).toEqual(Object.keys(RUN).sort());

    for (const [name, run] of Object.entries(RUN)) {
      const sent = heard(run).filter((e) => e.dest === 'google');
      // Each helper was heard from, so none of them was quietly doing nothing.
      expect(sent.length, name).toBeGreaterThan(0);
      for (const e of sent) for (const word of Object.keys(e.params)) expect([...read.keys()], `${name} sends "${word}"`).toContain(word);
    }

    // The reading reached every place that writes a word: the helpers, the
    // pages that send or add to an event themselves, the server, and the script
    // in the page head.
    const where = new Set([...read.values()].flatMap((files) => [...files]));
    for (const file of [
      'lib/events.ts', 'lib/track.ts', 'lib/event-shapes.ts', 'lib/booking-shapes.ts', 'lib/outcome-shapes.ts', 'lib/server-event-shapes.ts',
      'components/booking/BookingConfirmedTracker.tsx', 'components/studio-go/StudioGoBuy.tsx', HEAD_SCRIPT,
    ]) {
      expect([...where], file).toContain(file);
    }
    // Among them the word this list once left out, and Google's own.
    for (const word of ['fulfillment', 'sent_from', 'lead_source', ...GOOGLE_OWN]) expect([...read.keys()], word).toContain(word);

    const ours = [...read.keys()].filter((word) => !GOOGLE_OWN.includes(word)).sort();
    expect([...GA_CUSTOM_DIMENSIONS].sort()).toEqual(ours);
    expect(new Set(GA_CUSTOM_DIMENSIONS).size).toBe(GA_CUSTOM_DIMENSIONS.length);

    // The checklist's lines hold exactly those words.
    const lines = ownerChecklist()
      .find((g) => g.account === 'Google Analytics')!
      .items.filter((item) => /custom dimensions/i.test(item.check))
      .map((item) => item.check);
    expect(lines).toHaveLength(2);
    const listed = lines.flatMap((line) => line.slice(line.indexOf(':') + 1).split(',').map((word) => word.trim()));
    expect([...listed].sort()).toEqual(ours);
  });
});

// ── Tracking health and the admin home, in a browser ────────────────────────

// Every scan goes through tests/helpers.ts `expectNoSevereViolations`, which says why.
const HEALTH_TITLE = 'Tracking health · Admin · Busby';

test.describe('the admin screens', () => {
  test.use({ httpCredentials: ADMIN });

  test('tracking health opens with sample data', async ({ page }) => {
    await page.goto('/admin/marketing/health?demo=1');
    await expect(page.getByRole('heading', { level: 1, name: 'Tracking health' })).toBeVisible();
    await expect(page.getByText('Sample data', { exact: true })).toBeVisible();
    for (const section of ['Switched on', 'Sends', 'Bookings we could match', 'Account checklist']) {
      await expect(page.getByRole('heading', { level: 2, name: section })).toBeVisible();
    }

    // The on-page list of events is one press away, in a tab of its own.
    const watch = page.getByRole('link', { name: /^Watch events on the site/ });
    await expect(watch).toBeVisible();
    await expect(watch).toHaveAttribute('href', '/?bb_debug=1');
    await expect(watch).toHaveAttribute('target', '_blank');

    // Each setting is shown as On, Off or Check, by name, never by value.
    const switches = page.getByRole('region', { name: 'Switched on' }).getByRole('listitem');
    await expect(switches).toHaveCount(SWITCHES.length);
    await expect(switches.filter({ hasText: 'GA_MP_API_SECRET' })).toContainText('On');
    await expect(switches.filter({ hasText: 'TRACK_STORE_SALES=on' })).toContainText('Off');
    // Set, and of no use as it stands: neither On nor Off, and it says what is needed.
    const unusable = switches.filter({ hasText: 'NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO' });
    await expect(unusable).toHaveText(new RegExp(`^Check\\s*A booking counts as a Google Ads conversion.*Needs the form ${GOOGLE_ADS_ID}/label$`));
    await expect(switches.filter({ hasText: 'GOOGLE_ADS_PURCHASE_SEND_TO' })).toHaveText(/^On/);
    for (const [word, count] of [['On', 6], ['Check', 1], ['Off', 3]] as const) {
      await expect(switches.filter({ hasText: new RegExp(`^${word}(?![a-z])`) }), word).toHaveCount(count);
    }

    // The log of sends, in plain words. "Accepted": the platform said yes, which is all the log knows.
    const sends = page.getByRole('region', { name: 'Sends table' });
    for (const word of ['Accepted', 'Failed', 'No answer', 'Skipped']) {
      await expect(sends.getByRole('columnheader', { name: word })).toHaveCount(2);
    }
    await expect(sends.getByRole('columnheader', { name: 'Delivered' })).toHaveCount(0);
    const metaBookings = sends.getByRole('row').filter({ hasText: 'Schedule' });
    await expect(metaBookings.getByRole('rowheader')).toHaveText('Meta');
    await expect(metaBookings.getByRole('cell')).toHaveText([/^Booking\s*Schedule$/, '10', '1', '0', '3', '44', '2', '1', '9']);
    await expect(page.getByText('Google Analytics, last accepted')).toBeVisible();
    await expect(page.getByText('Meta, last accepted')).toBeVisible();

    // Why: the sends behind the red counts, each with its reason.
    await expect(page.getByRole('heading', { level: 3, name: 'Latest that failed or got no answer' })).toBeVisible();
    const failed = page.getByRole('region', { name: 'Latest failures table' });
    await expect(failed.getByRole('columnheader')).toHaveText(['When', 'Sent to', 'What', 'Outcome', 'Status', 'Reason']);
    const problems = failed.getByRole('row').filter({ has: page.getByRole('cell') });
    await expect(problems).toHaveCount(4);
    await expect(problems.nth(0).getByRole('cell')).toHaveText([
      /^Dec 21, 2026, 10:05\sAM$/,
      'Meta',
      /^Booking\s*Schedule$/,
      'Failed',
      '400',
      /^Meta token expired or wrong\s*OAuthException_190$/,
    ]);
    await expect(problems.nth(1).getByRole('cell')).toHaveText([/Dec 12, 2026/, 'Meta', /^Booking/, 'No answer', 'None', /^No answer in time\s*timeout$/]);
    // A reason with no plain name is shown as the log holds it.
    await expect(problems.nth(2).getByRole('cell').last()).toHaveText('FacebookApiException_2');
    await expect(problems.nth(3).getByRole('cell')).toHaveText([/Dec 3, 2026/, 'Google Analytics', /^Booking\s*generate_lead$/, 'No answer', 'None', /no_answer$/]);

    // And what the "Skipped" column is made of.
    await expect(page.getByRole('heading', { level: 3, name: 'Skipped in the last 30 days, by reason' })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Skipped sends by reason' }).getByRole('listitem')).toHaveText([
      /^Visitor opted out\s*opted_out\s*14$/,
      /^Staff browser\s*internal\s*4$/,
      /^Robot\s*bot\s*2$/,
      /^Sent from another site\s*cross_site\s*2$/,
    ]);

    // Coverage: a name, a bar and a figure per row.
    const carried = page.getByRole('list', { name: 'What bookings carry' }).getByRole('listitem');
    await expect(carried).toHaveText([
      /^Google Analytics browser id\s*85%\s*39 of 46$/,
      /^Meta browser id\s*78%\s*36 of 46$/,
      /^Meta click id\s*30%\s*14 of 46$/,
      /^Click id, any platform\s*46%\s*21 of 46$/,
    ]);
    // Beside them: the bookings where an ad could not be told from a post.
    const matched = page.getByRole('region', { name: 'Bookings we could match' });
    const untagged = matched.getByRole('term').filter({ hasText: UNTAGGED_LABEL });
    await expect(untagged).toHaveText(UNTAGGED_LABEL);
    await expect(matched.getByRole('definition').last()).toHaveText(/^5 of\s+58$/);

    // The checklist: four accounts, each item with where to click.
    const checklist = ownerChecklist();
    for (const account of checklist.map((g) => g.account)) {
      await expect(page.getByRole('heading', { level: 3, name: account, exact: true })).toBeVisible();
    }
    await expect(page.getByText('Automatic advanced matching: off')).toBeVisible();
    await expect(page.getByText(/^Pixel still runs on \/senior-booking/)).toBeVisible();
    const list = page.getByRole('region', { name: 'Account checklist' });
    await expect(list.getByRole('listitem')).toHaveCount(checklist.reduce((n, g) => n + g.items.length, 0));
    // Nothing in it looks like a box to tick: the page remembers no ticks.
    await expect(list.locator('svg.lucide-square, input, [role="checkbox"]')).toHaveCount(0);
    // What has to be pasted somewhere is shown whole, with a button that copies it.
    await expect(list.getByText(META_URL_PARAMETERS, { exact: true })).toBeVisible();
    await expect(list.getByText(GOOGLE_FINAL_URL_SUFFIX, { exact: true })).toBeVisible();
    await expect(list.getByText('Showroom sale', { exact: true })).toBeVisible();
    for (const what of ['URL parameters', 'final URL suffix', 'conversion name']) {
      await expect(list.getByRole('button', { name: `Copy ${what}`, exact: true })).toBeVisible();
    }
    await expect(list.getByRole('button')).toHaveCount(3);

    await expectNoSevereViolations(page, HEALTH_TITLE);

    // On a phone nothing runs off the side: the bar drops under its name, the
    // long values wrap, and the wide tables scroll inside their own frame.
    await page.setViewportSize({ width: 390, height: 844 });
    const row = carried.first();
    const figure = await row.getByText('85%').boundingBox();
    const outOf = await row.getByText('39 of 46').boundingBox();
    expect(figure && figure.x + figure.width).toBeLessThanOrEqual(390);
    expect(outOf && outOf.x + outOf.width).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    for (const part of [watch, unusable, untagged, list.getByText(META_URL_PARAMETERS, { exact: true })]) {
      const box = await part.boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= 390, await part.innerText()).toBe(true);
    }
    await expectNoSevereViolations(page, HEALTH_TITLE);
  });

  test('a press on "Copy" in the checklist puts the whole value on the clipboard', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: LOCAL });
    await page.goto('/admin/marketing/health?demo=1');
    await hydrated(page);
    const list = page.getByRole('region', { name: 'Account checklist' });
    await list.getByRole('button', { name: 'Copy URL parameters', exact: true }).click();
    await expect(list.getByRole('button', { name: 'Copied URL parameters', exact: true })).toBeVisible();
    // Meta's own words in double braces arrive untouched: Ads Manager fills them in.
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(META_URL_PARAMETERS);
  });

  test('tracking health opens without a database, and says what it could not load', async ({ page }) => {
    // The test server has no database at all, which is the worst case the page must survive.
    const response = await page.goto('/admin/marketing/health');
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1, name: 'Tracking health' })).toBeVisible();
    await expect(page.getByText('Sample data', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Not the live site. Nothing is sent to Google or Meta from here.')).toBeVisible();

    // What needs no database is all there.
    await expect(page.getByRole('region', { name: 'Switched on' }).getByRole('listitem')).toHaveCount(SWITCHES.length);
    await expect(page.getByRole('heading', { level: 3, name: 'Google Ads', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: /^Watch events on the site/ })).toBeVisible();
    // The conversion name is the one the server's own settings give: here, the default.
    await expect(page.getByRole('region', { name: 'Account checklist' }).getByText('Showroom sale', { exact: true })).toBeVisible();

    // What needs one says so, each in its own place.
    const sends = page.getByRole('region', { name: 'Sends', exact: true });
    await expect(page.getByRole('region', { name: 'Sends table' })).toContainText('This could not be loaded. Try again in a minute.');
    await expect(page.getByText('Could not be loaded', { exact: true })).toHaveCount(2);
    // The table, the list of failed sends and the list of skips: three reads, three notes.
    await expect(sends.getByText('This could not be loaded. Try again in a minute.')).toHaveCount(3);
    await expect(page.getByRole('region', { name: 'Bookings we could match' })).toContainText('This could not be loaded. Try again in a minute.');

    await expectNoSevereViolations(page, HEALTH_TITLE);
  });

  test('the sample cannot be asked for by any other spelling', async ({ page }) => {
    for (const query of ['?demo=0', '?demo=true', '?demo', '?Demo=1']) {
      await page.goto(`/admin/marketing/health${query}`);
      await expect(page.getByRole('heading', { level: 1, name: 'Tracking health' })).toBeVisible();
      await expect(page.getByText('Sample data', { exact: true }), query).toHaveCount(0);
    }
  });

  test('the admin home opens when no table can be read, and calls step counts what they are', async ({ page }) => {
    const response = await page.goto('/admin');
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1, name: 'Admin' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Step counts (events, not visitors)' })).toBeVisible();
    // The two halves of that table are not counted alike, and the Orders heading says so:
    // a step is saved only for a shopper who may be counted, an order always.
    await expect(
      page.getByRole('region', { name: 'Step counts table' }).getByRole('columnheader', { name: 'Orders', exact: true })
    ).toHaveAttribute('title', 'Every order, staff and opted-out shoppers included');
    await expect(page.getByRole('region', { name: 'Step counts table' })).toContainText('This could not be loaded. Try again in a minute.');
    await expect(page.getByRole('region', { name: 'Online orders table' })).toContainText('Orders could not be loaded. Try again in a minute.');
    await expect(page.getByRole('region', { name: 'Subscribes table' })).toContainText('Signups could not be loaded. Try again in a minute.');
    await expect(page.getByRole('region', { name: 'Reservations table' })).toContainText('Reservations could not be loaded. Try again in a minute.');
  });
});

// ── Sample data: one switch for every admin screen ──────────────────────────

test.describe('sample data on the admin screens', () => {
  test.use({ httpCredentials: ADMIN });

  /** Each screen that can show a sample, with its heading. */
  const SCREENS = [
    ['/admin/marketing', 'Marketing overview'],
    ['/admin/marketing/bookings', 'Bookings'],
    ['/admin/marketing/links', 'Links and QR'],
    ['/admin/marketing/spend', 'Ad spend'],
    ['/admin/marketing/health', 'Tracking health'],
  ] as const;
  const FILES = '/api/admin/marketing/offline-conversions?format=google-ads';

  test('the one switch: "demo=1", given once, and never on the live site', () => {
    const ASKED = ['1', true, ['1']] as const;
    const NOT_ASKED = [undefined, null, false, '', '0', 'true', 'yes', 'on', '01', '1 ', ' 1', [], ['1', '1'], ['0', '1'], ['true']] as const;

    // Anywhere but the live site: a preview, a laptop, a machine with nothing set.
    for (const env of [{}, { VERCEL_ENV: 'preview' }, { VERCEL_ENV: 'development' }, { VERCEL_ENV: '' }]) {
      for (const asked of ASKED) expect(sampleMode(asked, env), JSON.stringify({ asked, env })).toBe(true);
      for (const asked of NOT_ASKED) expect(sampleMode(asked, env), JSON.stringify({ asked, env })).toBe(false);
    }
    // The live site: only real numbers, whatever the address says.
    for (const env of [{ VERCEL_ENV: 'production' }, { VERCEL_ENV: ' production\n' }]) {
      for (const asked of [...ASKED, ...NOT_ASKED]) expect(sampleMode(asked, env), JSON.stringify({ asked, env })).toBe(false);
    }
    // With no settings handed over it reads the server's own. This test run is not the live site.
    expect(sampleMode('1')).toBe(true);
    expect(sampleMode('true')).toBe(false);
  });

  test('every screen and the download ask that one switch, and none keeps a rule of its own', () => {
    const askers = [
      'app/admin/marketing/page.tsx',
      'app/admin/marketing/bookings/page.tsx',
      'app/admin/marketing/links/page.tsx',
      'app/admin/marketing/spend/page.tsx',
      'app/admin/marketing/health/page.tsx',
      'app/api/admin/marketing/offline-conversions/route.ts',
      'lib/marketing-reports.ts',
    ];
    for (const file of askers) {
      const text = readFileSync(path.join(__dirname, '..', file), 'utf8');
      expect(text, file).toMatch(/import \{ sampleMode \} from '(@\/lib|\.)\/sample-mode';/);
      expect(text, file).toMatch(/\bsampleMode\(/);
      // No reading of its own of what the address says about the sample.
      expect(text, file).not.toMatch(/demo['"]?\)?\s*===\s*['"]1['"]/);
    }
    // The copy that used to sit with the made-up links is gone.
    expect(readFileSync(path.join(__dirname, '..', 'lib/link-samples.ts'), 'utf8')).not.toMatch(/VERCEL_ENV|function sampleMode/);
  });

  test('every screen shows its sample for "?demo=1" and for no other spelling', async ({ page }) => {
    for (const [screen, heading] of SCREENS) {
      const h1 = page.getByRole('heading', { level: 1, name: new RegExp(`^${heading}`) });
      const badge = page.getByText('Sample data', { exact: true });
      await page.goto(`${screen}?demo=1`);
      await expect(h1).toBeVisible();
      await expect(badge, screen).toBeVisible();
      for (const query of ['', '?demo=true', '?Demo=1', '?demo=1&demo=1']) {
        await page.goto(`${screen}${query}`);
        await expect(h1).toBeVisible();
        await expect(badge, `${screen}${query}`).toHaveCount(0);
      }
    }
  });

  test('the download of showroom sales offers its made-up file by the same rule', async ({ request }) => {
    const sample = await request.get(`${LOCAL}${FILES}&demo=1`, { maxRedirects: 0 });
    expect(sample.status()).toBe(200);
    expect(await sample.text()).toContain('SAMPLE-gclid-1');
    // The test server has showroom reporting off, so without the sample there is no file at all.
    for (const query of ['', '&demo=true', '&Demo=1', '&demo=1&demo=1', '&demo=0&demo=1']) {
      const res = await request.get(`${LOCAL}${FILES}${query}`, { maxRedirects: 0 });
      expect(res.status(), query).toBe(403);
      expect(await res.text(), query).not.toContain('SAMPLE');
    }
  });
});

// ── Removing one person's tracking (scripts/erase-person.mjs) ───────────────

test.describe('erasing one person’s tracking', () => {
  /** How many rows each table holds, to see what a run touched. */
  async function counts() {
    const rows = await db.q<{ t: string; n: number }>`
      select 'reservations' as t, count(*)::int as n from reservations
      union all select 'subscribes', count(*)::int from subscribes
      union all select 'web_orders', count(*)::int from web_orders
      union all select 'tracking_context', count(*)::int from tracking_context
      union all select 'booking_outcomes', count(*)::int from booking_outcomes
      union all select 'tracking_sends', count(*)::int from tracking_sends
    `;
    return Object.fromEntries(rows.map((r) => [r.t, r.n]));
  }

  /** A paid web order. `paymentId` is Stripe's id for its payment; null for an order a promo code made free. */
  async function order(email: string, number: string, paymentId: string | null = `pi_${number}`): Promise<void> {
    await db.q`
      insert into web_orders (stripe_session_id, order_number, stripe_payment_intent_id, paid_at, fulfillment, email, currency,
                              subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents)
      values (${`cs_${number}`}, ${number}, ${paymentId}, now() - interval '3 days', 'ship', ${email}, 'USD', 100000, 0, 0, 10000, 110000)
    `;
  }

  /** A refund's line in the log of sends, filed as the site files it (lib/order-shapes.ts `refundRef`). */
  const refundLine = (paymentId: string, totalCents: number, state: 'ok' | 'failed' | 'skipped' = 'ok') =>
    logged({ platform: 'ga4', event: 'refund', ref: refundRef(paymentId, totalCents) }, state);

  /** Write a booking's notes, as the booking form once did. */
  async function note(id: string, notes: string | null): Promise<void> {
    await db.q`update reservations set notes = ${notes} where id::text = ${id}`;
  }

  async function notesOf(id: string): Promise<string | null> {
    return (await db.q<{ notes: string | null }>`select notes from reservations where id::text = ${id}`)[0].notes;
  }

  const eid = (n: number) => `booking-0b0c7d0e-1111-4222-8333-${String(n).padStart(12, '0')}`;

  /** What the second step answers when the records say nothing (more) about where the person came from. */
  const NO_WORDS = { cameFrom: 0, signupTags: 0, orderSources: 0, stepSources: 0 };

  test('finds everything under an address and removes only the tracking, only for that person', async () => {
    await clear();

    // Pat: two bookings (one bought in the showroom), one signup, one order refunded in two goes.
    const first = await booking('pat@example.com', '20 days');
    const second = await booking('Pat@Example.com', '2 days');
    // The first was made before this release, when the Google click id was written into the notes.
    await note(first, 'firm please [gclid: Cj0OLDNOTE] [came from: Google ad]');
    const signup = (await db.q<{ id: string }>`insert into subscribes (email, source) values (${'pat@example.com'}, ${'sleep-guide-lp'}) returning id::text as id`)[0].id;
    await order('PAT@example.com', 'BB-261220-PAT001');
    await db.q`insert into web_order_refunds (stripe_refund_id, stripe_session_id, amount_cents, status, refunded_at) values (${'re_pat1'}, ${'cs_BB-261220-PAT001'}, 5000, 'succeeded', now())`;

    await insertContext(db.q, contextRow({ ref: first, event_id: eid(1), ga_client_id: '1.2', fbp: 'fb.1.1.1', click_ids: { gclid: 'Cj0' } }));
    await insertContext(db.q, contextRow({ ref: second, event_id: eid(2) }));
    await insertContext(db.q, contextRow({ kind: 'signup', ref: signup, event_id: null }));
    await insertContext(db.q, contextRow({ kind: 'checkout', ref: 'BB-261220-PAT001', event_id: 'checkout-BB-261220-PAT001' }));
    await db.q`insert into booking_outcomes (reservation_id, outcome, sale_cents, sold_on, paid_via) values (${first}::bigint, 'sold', 250000, current_date, 'showroom')`;
    await logged({ platform: 'ga4', event: 'generate_lead', ref: eid(1) }, 'ok');
    await logged({ platform: 'meta', event: 'Schedule', ref: eid(1) }, 'ok');
    await logged({ platform: 'meta', event: 'Schedule', ref: eid(2) }, 'failed');
    await logged({ platform: 'ga4', event: 'purchase', ref: 'BB-261220-PAT001' }, 'ok');
    await logged({ platform: 'meta', event: 'Purchase', ref: 'BB-261220-PAT001' }, 'ok');
    // $50 back, then the rest: each refund is filed under the payment and the total refunded by then.
    await refundLine('pi_BB-261220-PAT001', 5000);
    await refundLine('pi_BB-261220-PAT001', 110000, 'failed');
    await logged({ platform: 'meta', event: 'Lead', ref: `signup-${signup}` }, 'ok');
    await logged({ platform: 'meta', event: 'store_purchase', ref: first }, 'ok');
    await logged({ platform: 'ga4', event: 'close_convert_lead', ref: `sale-${first}` }, 'ok');

    // Sam: the same kinds of rows, which must all survive.
    const sams = await booking('sam@example.com', '5 days');
    await note(sams, 'soft [gclid: Cj0SAM]');
    const samSignup = (await db.q<{ id: string }>`insert into subscribes (email, source) values (${'sam@example.com'}, ${'footer-newsletter'}) returning id::text as id`)[0].id;
    await order('sam@example.com', 'BB-261221-SAM001');
    await insertContext(db.q, contextRow({ ref: sams, event_id: eid(3), ga_client_id: '3.4' }));
    await insertContext(db.q, contextRow({ kind: 'signup', ref: samSignup }));
    await insertContext(db.q, contextRow({ kind: 'checkout', ref: 'BB-261221-SAM001' }));
    await db.q`insert into booking_outcomes (reservation_id, outcome) values (${sams}::bigint, 'showed')`;
    await logged({ platform: 'meta', event: 'Schedule', ref: eid(3) }, 'ok');
    await logged({ platform: 'meta', event: 'Purchase', ref: 'BB-261221-SAM001' }, 'ok');
    await logged({ platform: 'meta', event: 'Lead', ref: `signup-${samSignup}` }, 'ok');
    await logged({ platform: 'meta', event: 'store_purchase', ref: sams }, 'ok');
    await refundLine('pi_BB-261221-SAM001', 2500);

    // Lines that only look like Pat's: filed under the same bare number as one
    // of Pat's bookings or signups, but for events that have nothing to do with
    // a showroom visit or a signup. They are not Pat's, and must survive.
    await logged({ platform: 'ga4', event: 'some_future_event', ref: second }, 'ok');
    await logged({ platform: 'meta', event: 'Purchase', ref: first }, 'ok');
    await logged({ platform: 'ga4', event: 'generate_lead', ref: `signup-${signup}` }, 'ok');
    // And refunds that only look like Pat's. Another payment whose id begins
    // with all of Pat's. One whose id differs just where Pat's has an
    // underscore, which a search pattern would read as "any letter". Pat's
    // payment id with no colon after it. And a line filed like Pat's refund,
    // but for some other event.
    const notPats = [
      { event: 'refund', ref: 'pi_BB-261220-PAT0019:5000' },
      { event: 'refund', ref: 'piXBB-261220-PAT001:5000' },
      { event: 'refund', ref: 'pi_BB-261220-PAT001' },
      { event: 'some_future_event', ref: 'pi_BB-261220-PAT001:5000' },
    ];
    for (const line of notPats) await logged({ platform: 'ga4', ...line }, 'ok');

    expect(await counts()).toEqual({ reservations: 3, subscribes: 2, web_orders: 2, tracking_context: 7, booking_outcomes: 2, tracking_sends: 22 });

    // Found whatever the capitals or the spaces around the address.
    const found = await findPerson(db.q, '  PAT@example.COM ');
    expect(found.email).toBe('pat@example.com');
    expect(found.reservations.map((r: { id: string }) => r.id)).toEqual([first, second]);
    expect(found.reservations[0].booked_on).toMatch(/^\d{4}-\d\d-\d\d$/);
    expect(found.subscribes).toHaveLength(1);
    expect(found.orders.map((o: { order_number: string }) => o.order_number)).toEqual(['BB-261220-PAT001']);
    expect(found.contexts).toHaveLength(4);
    expect(found.outcomes).toEqual([{ reservation_id: first, outcome: 'sold' }]);
    expect(found.sends).toHaveLength(10);
    expect(found.sends.map((s: { event: string }) => s.event)).not.toContain('some_future_event');
    // Both of Pat's refunds are among them, whatever became of the send, and nobody else's.
    expect(found.sends.filter((s: { event: string }) => s.event === 'refund')).toEqual([
      { platform: 'ga4', event: 'refund', ref: 'pi_BB-261220-PAT001:110000', state: 'failed' },
      { platform: 'ga4', event: 'refund', ref: 'pi_BB-261220-PAT001:5000', state: 'ok' },
    ]);
    // Only the first booking has a click id in its notes.
    expect(found.noteRefs).toEqual([first]);
    // Both bookings have a saved origin, which the marker will replace.
    expect(found.unmarked).toEqual([]);

    // Looking changes nothing (the script's --dry-run stops here).
    expect(await counts()).toEqual({ reservations: 3, subscribes: 2, web_orders: 2, tracking_context: 7, booking_outcomes: 2, tracking_sends: 22 });
    expect(await notesOf(first)).toBe('firm please [gclid: Cj0OLDNOTE] [came from: Google ad]');

    // Pat's order has a saved origin too, so it is not waiting for a marker of its own.
    expect(found.unmarkedOrders).toEqual([]);
    expect(await eraseTracking(db.q, found)).toEqual({ contexts: 4, outcomes: 1, sends: 10, notes: 1, markers: 2, orderMarkers: 1 });

    // The bookings, the signup and the order are still there: both people's.
    // Pat's four saved origins are gone; each of Pat's two bookings and Pat's order has its empty marker.
    expect(await counts()).toEqual({ reservations: 3, subscribes: 2, web_orders: 2, tracking_context: 6, booking_outcomes: 1, tracking_sends: 12 });

    // The click id is out of Pat's notes. What Pat wrote stays. The "came from"
    // line is the second step's to take (`eraseOrigins`, tested further down).
    expect(await notesOf(first)).toBe('firm please [came from: Google ad]');
    expect(await notesOf(second)).toBeNull();

    const pats = await db.q<Record<string, unknown>>`
      select ref, opted_out, internal, event_id, ga_client_id, ga_session_id, fbp, fbc, click_ids, touches,
             channel, channel_group, utm_source, utm_campaign, landing, page, device, region
        from tracking_context where kind = 'booking' and ref = any(${[first, second]}::text[]) order by ref::int
    `;
    expect(pats).toEqual(
      [first, second].map((ref) => ({
        ref, opted_out: true, internal: false, event_id: null, ga_client_id: null, ga_session_id: null, fbp: null, fbc: null,
        click_ids: {}, touches: [], channel: null, channel_group: null, utm_source: null, utm_campaign: null,
        landing: null, page: null, device: null, region: null,
      }))
    );

    // The order's marker is the same empty row, and it is what the site reads as "do not report".
    const patsOrder = await db.q<Record<string, unknown>>`
      select opted_out, internal, event_id, ga_client_id, fbp, click_ids, touches, channel, utm_source, page, value_cents
        from tracking_context where kind = 'checkout' and ref = ${'BB-261220-PAT001'}
    `;
    expect(patsOrder).toEqual([
      { opted_out: true, internal: false, event_id: null, ga_client_id: null, fbp: null, click_ids: {}, touches: [], channel: null, utm_source: null, page: null, value_cents: null },
    ]);
    // Sam's order is not marked: Sam's saved origin is still an origin.
    expect(await ordersMarkedDoNotReport(db.q, ['BB-261220-PAT001', 'BB-261221-SAM001'])).toEqual(['BB-261220-PAT001']);

    // Sam is untouched, notes and all.
    const samFound = await findPerson(db.q, 'sam@example.com');
    expect([samFound.contexts.length, samFound.outcomes.length, samFound.sends.length, samFound.noteRefs]).toEqual([3, 1, 5, [sams]]);
    expect(await notesOf(sams)).toBe('soft [gclid: Cj0SAM]');

    // So are the four refund lines that only looked like Pat's. Not one line is left under Pat's payment and a colon.
    const refundsLeft = await db.q<{ event: string; ref: string }>`
      select event, ref from tracking_sends where ref like ${'pi%PAT%'}
    `;
    const inOrder = (lines: Array<{ event: string; ref: string }>) => lines.map((l) => `${l.event} ${l.ref}`).sort();
    expect(inOrder(refundsLeft)).toEqual(inOrder(notPats));

    // So are the three lines that only looked like Pat's.
    const lookalikes = await db.q<{ event: string; ref: string }>`
      select event, ref from tracking_sends
       where ref = any(${[first, second, `signup-${signup}`]}::text[]) order by event
    `;
    expect(lookalikes).toEqual([
      { event: 'Purchase', ref: first },
      { event: 'generate_lead', ref: `signup-${signup}` },
      { event: 'some_future_event', ref: second },
    ]);

    // From now on the health page counts Pat's bookings as opted out, and the alert expects nothing for them.
    expect(await recentBookingsWithoutSend(db.q, 24 * 30, ['meta'])).toEqual([{ platform: 'meta', bookings: 1, missing: 0 }]);
    expect((await identifierCoverage(db.q, 30)).optedOut).toBe(2);

    // A second run finds nothing left to remove, and leaves the markers alone.
    const again = await findPerson(db.q, 'pat@example.com');
    expect([again.reservations.length, again.contexts.length, again.outcomes.length, again.sends.length, again.noteRefs.length, again.unmarked.length, again.unmarkedOrders.length]).toEqual([2, 0, 0, 0, 0, 0, 0]);
    expect(await eraseTracking(db.q, again)).toEqual({ contexts: 0, outcomes: 0, sends: 0, notes: 0, markers: 0, orderMarkers: 0 });
    expect(await counts()).toEqual({ reservations: 3, subscribes: 2, web_orders: 2, tracking_context: 6, booking_outcomes: 1, tracking_sends: 12 });
  });

  test('a refund is found by its payment, letter for letter, and an order with no payment finds none', async () => {
    await clear();
    // Robin's payment id is made up of the two characters a search pattern
    // reads as "anything". Used as a pattern it would match every refund in the log.
    await order('robin@example.com', 'BB-261222-ROB001', 'pi_%');
    // A second order, which a promo code made free: Stripe made no payment for it.
    await order('robin@example.com', 'BB-261222-ROB002', null);
    await order('sam@example.com', 'BB-261221-SAM001');
    await refundLine('pi_%', 700);
    await refundLine('pi_BB-261221-SAM001', 2500);
    await refundLine('pi_3OtherCustomer', 9900, 'skipped');
    // Filed under no payment at all.
    await logged({ platform: 'ga4', event: 'refund', ref: ':100' }, 'ok');

    const found = await findPerson(db.q, 'robin@example.com');
    expect(found.orders).toHaveLength(2);
    expect(found.refundPayments).toEqual(['pi_%']);
    expect(found.sends).toEqual([{ platform: 'ga4', event: 'refund', ref: 'pi_%:700', state: 'ok' }]);
    expect((await eraseTracking(db.q, found)).sends).toBe(1);

    const left = await db.q<{ ref: string }>`select ref from tracking_sends where event = 'refund' order by ref`;
    expect(left.map((r) => r.ref)).toEqual([':100', 'pi_3OtherCustomer:9900', 'pi_BB-261221-SAM001:2500']);
    expect((await findPerson(db.q, 'robin@example.com')).sends).toEqual([]);
  });

  test('a run that stops half way is finished by the next one', async () => {
    await clear();
    const id = await booking('kim@example.com', '3 days');
    await insertContext(db.q, contextRow({ ref: id, event_id: eid(7), ga_client_id: '7.7' }));
    await logged({ platform: 'ga4', event: 'generate_lead', ref: eid(7) }, 'ok');
    await logged({ platform: 'meta', event: 'Schedule', ref: eid(7) }, 'ok');
    await db.q`insert into booking_outcomes (reservation_id, outcome) values (${id}::bigint, 'showed')`;

    // The connection drops just as the saved origin is about to go.
    const dropsAtOrigins: typeof db.q = (strings, ...values) =>
      strings.join('?').includes('delete from tracking_context')
        ? Promise.reject(new Error('connection lost'))
        : db.q(strings, ...values);
    const found = await findPerson(db.q, 'kim@example.com');
    expect([found.contexts.length, found.sends.length, found.outcomes.length]).toEqual([1, 2, 1]);
    await expect(eraseTracking(dropsAtOrigins, found)).rejects.toThrow('connection lost');

    // The lines in the log of sends went first. They are filed under an id that
    // only the saved origin holds, so they had to go while it was still there.
    expect(await counts()).toMatchObject({ tracking_context: 1, tracking_sends: 0, booking_outcomes: 0 });

    // The next run sees what is left and finishes the job.
    const again = await findPerson(db.q, 'kim@example.com');
    expect([again.contexts.length, again.sends.length, again.outcomes.length]).toEqual([1, 0, 0]);
    expect(await eraseTracking(db.q, again)).toEqual({ contexts: 1, outcomes: 0, sends: 0, notes: 0, markers: 1, orderMarkers: 0 });
    const left = await db.q<{ opted_out: boolean; event_id: string | null; ga_client_id: string | null }>`
      select opted_out, event_id, ga_client_id from tracking_context where kind = 'booking' and ref = ${id}
    `;
    expect(left).toEqual([{ opted_out: true, event_id: null, ga_client_id: null }]);
  });

  test('an order is marked before its refund leaves the log, so a run that stops there leaves nothing for the nightly check to send', async () => {
    await clear();
    // Two orders. The first has its saved origin. The second has none: the
    // database was slow as its checkout opened.
    await order('lou@example.com', 'BB-261223-LOU001');
    await order('lou@example.com', 'BB-261223-LOU002');
    await insertContext(db.q, contextRow({ kind: 'checkout', ref: 'BB-261223-LOU001', ga_client_id: '9.9' }));
    await refundLine('pi_BB-261223-LOU001', 5000);
    await refundLine('pi_BB-261223-LOU002', 7000);

    const found = await findPerson(db.q, 'lou@example.com');
    expect([found.contexts.length, found.sends.length, found.unmarkedOrders]).toEqual([1, 2, ['BB-261223-LOU002']]);

    // The connection drops just as the log of sends is about to be cleared.
    const dropsAtLog: typeof db.q = (strings, ...values) =>
      strings.join('?').includes('delete from tracking_sends')
        ? Promise.reject(new Error('connection lost'))
        : db.q(strings, ...values);
    await expect(eraseTracking(dropsAtLog, found)).rejects.toThrow('connection lost');

    // Both refund lines are still there, and both orders are already marked.
    // At no point did an order have neither: that is the state in which the
    // nightly check would take its refund for one nobody reported.
    expect(await counts()).toMatchObject({ tracking_sends: 2, tracking_context: 2 });
    expect(await ordersMarkedDoNotReport(db.q, ['BB-261223-LOU001', 'BB-261223-LOU002'])).toEqual(['BB-261223-LOU001', 'BB-261223-LOU002']);

    // The next run removes the lines, and has no marker left to make.
    const again = await findPerson(db.q, 'lou@example.com');
    expect([again.contexts.length, again.sends.length, again.unmarkedOrders]).toEqual([0, 2, []]);
    expect(await eraseTracking(db.q, again)).toEqual({ contexts: 0, outcomes: 0, sends: 2, notes: 0, markers: 0, orderMarkers: 0 });
    expect(await counts()).toMatchObject({ tracking_sends: 0, tracking_context: 2 });
  });

  test('the site and the script read the same rows as an order\'s "do not report" marker', async () => {
    await clear();
    // One order per row: the marker as the script leaves it, and rows that
    // differ from it in one place each. Every one of those still holds
    // something about the order, so it is tracking, not a marker.
    const EMPTY: TrackingContextInput = {
      ...contextRow({ kind: 'checkout' }),
      opted_out: true,
      channel_group: null, channel: null, utm_source: null, utm_medium: null, utm_campaign: null,
      landing: null, touches: [], page: null, device: null, region: null,
    };
    const notMarkers: Array<Partial<TrackingContextInput>> = [
      { opted_out: false },
      { event_id: 'checkout-0b0c7d0e-1111-4222-8333-000000000009' },
      { ga_client_id: '1.2' },
      { ga_session_id: '1798048000' },
      { fbp: 'fb.1.1.1' },
      { fbc: 'fb.1.1.click' },
      { click_ids: { gclid: 'Cj0' } },
      { touches: [{ utm_source: 'google', at: '2026-12-01T00:00:00.000Z' }] as TrackingContextInput['touches'] },
      { channel: 'Direct visit' },
      { channel_group: 'Direct' },
      { utm_source: 'google' },
      { referrer: 'https://www.google.com/' },
      { landing: '/dream' },
      { page: '/checkout' },
      { device: 'phone' },
      { region: 'US-IL' },
    ];
    const number = (i: number) => `BB-261224-ROW${String(i).padStart(3, '0')}`;
    await order('rows@example.com', number(0));
    await db.q`insert into tracking_context (kind, ref, opted_out) values ('checkout', ${number(0)}, true)`;
    for (const [i, over] of notMarkers.entries()) {
      await order('rows@example.com', number(i + 1));
      await insertContext(db.q, { ...EMPTY, ref: number(i + 1), ...over });
    }
    // And one order with no row at all.
    await order('rows@example.com', number(99));

    const all = [number(0), ...notMarkers.map((_, i) => number(i + 1)), number(99)];
    // The site: only the first is marked.
    expect(await ordersMarkedDoNotReport(db.q, all)).toEqual([number(0)]);
    // The script: every other row is tracking to remove, and the order with no row is still to be marked.
    const found = await findPerson(db.q, 'rows@example.com');
    expect(found.contexts.map((c: { ref: string }) => c.ref)).toEqual(notMarkers.map((_, i) => number(i + 1)));
    expect(found.unmarkedOrders).toEqual([number(99)]);

    // After the script has run, the site reads every one of them as marked, and the script finds nothing more.
    expect(await eraseTracking(db.q, found)).toMatchObject({ contexts: notMarkers.length, orderMarkers: notMarkers.length + 1 });
    expect((await ordersMarkedDoNotReport(db.q, all)).sort()).toEqual([...all].sort());
    const again = await findPerson(db.q, 'rows@example.com');
    expect([again.contexts, again.unmarkedOrders]).toEqual([[], []]);
    // An order nobody asked about is not in the answer, and no orders asks nothing.
    expect(await ordersMarkedDoNotReport(db.q, ['BB-261224-NOBODY', "x' or '1'='1"])).toEqual([]);
    expect(await ordersMarkedDoNotReport(db.q, [])).toEqual([]);
  });

  test('the click id in old booking notes goes the way the nightly clean-up takes it', async () => {
    await clear();
    const written = [
      'firm please [gclid: Cj0_a-B.c] [came from: Google ad]',
      '[gclid: Cj0]',
      'two [gclid: one] of them [gclid: two]',
      'no tag here [came from: Instagram]',
      null,
    ];
    // The same notes on two people's bookings: one erased on request, one left for the nightly job.
    const asked: string[] = [];
    const nightly: string[] = [];
    for (const notes of written) {
      asked.push(await booking('ask@example.com'));
      nightly.push(await booking('wait@example.com'));
      await note(asked.at(-1)!, notes);
      await note(nightly.at(-1)!, notes);
    }

    const found = await findPerson(db.q, 'ask@example.com');
    expect(found.noteRefs).toEqual(asked.slice(0, 3));
    expect((await eraseTracking(db.q, found)).notes).toBe(3);
    const erased = await Promise.all(asked.map(notesOf));
    expect(erased).toEqual(['firm please [came from: Google ad]', null, 'two of them', 'no tag here [came from: Instagram]', null]);
    // The other person's notes were not touched by it.
    expect(await Promise.all(nightly.map(notesOf))).toEqual(written);

    // The nightly job, with its 100-day wait taken away, leaves the very same notes.
    expect(await scrubNotesClickIds(db.q, 0)).toBe(3);
    expect(await Promise.all(nightly.map(notesOf))).toEqual(erased);
  });

  test('after an erase nothing says where the person came from: not the notes, the signup, the order or its checkout step', async () => {
    await clear();
    await db.exec('truncate shop_events');
    // The campaign's name has square brackets in it, and so has the keyword.
    const CAMPAIGN = 'spring [sale] 2026';

    /** The ad tags of a signup, the source of an order and the source of a shopping step, as the tables hold them. */
    const signupTags = async (id: string) =>
      (await db.q<Record<string, unknown>>`select email, source, utm_source, utm_medium, utm_campaign from subscribes where id::text = ${id}`)[0];
    const orderSource = async (number: string) =>
      (
        await db.q<Record<string, unknown>>`
          select total_cents, channel, utm_source, utm_medium, utm_campaign, utm_content, came_from from web_orders where order_number = ${number}
        `
      )[0];
    const stepSource = async (id: string) =>
      (
        await db.q<Record<string, unknown>>`
          select event, value_cents, order_number, channel, utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer, landing
            from shop_events where event_id = ${id}
        `
      )[0];
    async function tagOrder(number: string): Promise<void> {
      await db.q`
        update web_orders
           set channel = ${'Google ad'}, utm_source = ${'google'}, utm_medium = ${'cpc'}, utm_campaign = ${CAMPAIGN}, utm_content = ${'video-a'},
               came_from = ${`Google ad (campaign "${CAMPAIGN}", landed on /senior-booking, Dec 3)`}
         where order_number = ${number}
      `;
    }
    async function step(id: string, event: string, orderNumber: string | null): Promise<void> {
      await db.q`
        insert into shop_events (event_id, event, items, value_cents, order_number, channel, utm_source, utm_medium, utm_campaign,
                                 utm_content, utm_term, referrer, landing)
        values (${id}, ${event}, '[]'::jsonb, 100000, ${orderNumber}, ${'Google ad'}, ${'google'}, ${'cpc'}, ${CAMPAIGN},
                ${'video-a'}, ${'firm [queen] mattress'}, ${'https://www.google.com/'}, ${'/senior-booking'})
      `;
    }
    async function signup(email: string): Promise<string> {
      const rows = await db.q<{ id: string }>`
        insert into subscribes (email, source, utm_source, utm_medium, utm_campaign)
        values (${email}, ${'sleep-guide-lp'}, ${'facebook'}, ${'paid_social'}, ${CAMPAIGN})
        returning id::text as id
      `;
      return rows[0].id;
    }

    // Pat's bookings. The "came from" line as the site writes it: last, after
    // a blank line. In notes from before this release the click id stands in
    // front of it.
    const cameFrom =
      `[came from: Latest visit: Google ad (campaign "${CAMPAIGN}", keyword "firm [queen] mattress", landed on /senior-booking, Dec 3); ` +
      'First visit: Instagram ad (campaign "a]b", Nov 30)]';
    const written = [
      `Prefers: mornings\n\nBad back, wants firm\n\n[gclid: Cj0OLD]\n\n${cameFrom}`,
      // Nothing but the line: the notes become empty.
      cameFrom,
      // A campaign name can hold anything, a line break and the tag itself included.
      'soft\n\n[came from: Google ad (campaign "two\nlines [came from: x] y")]',
      // No line: left as it is, to the letter.
      'no tag here ]',
      null,
    ];
    const pats: string[] = [];
    for (const notes of written) {
      pats.push(await booking('pat@example.com'));
      await note(pats.at(-1)!, notes);
    }
    const patsSignup = await signup('Pat@Example.com');
    // A second signup of Pat's, on a form that sent no tags.
    const plainSignup = (await db.q<{ id: string }>`insert into subscribes (email, source) values (${'pat@example.com'}, ${'footer-newsletter'}) returning id::text as id`)[0].id;
    await order('pat@example.com', 'BB-261220-PAT001');
    await tagOrder('BB-261220-PAT001');
    // A second order, which never had a source saved.
    await order('pat@example.com', 'BB-261220-PAT002');
    await step('checkout-pat', 'checkout', 'BB-261220-PAT001');
    await insertContext(db.q, contextRow({ ref: pats[0], event_id: eid(1), ga_client_id: '1.2', click_ids: { gclid: 'Cj0' } }));
    await insertContext(db.q, contextRow({ kind: 'signup', ref: patsSignup }));
    await insertContext(db.q, contextRow({ kind: 'checkout', ref: 'BB-261220-PAT001' }));

    // Sam: the same kinds of rows, from the same campaign. All must survive.
    const sams = await booking('sam@example.com');
    await note(sams, `soft\n\n${cameFrom}`);
    const samsSignup = await signup('sam@example.com');
    await order('sam@example.com', 'BB-261221-SAM001');
    await tagOrder('BB-261221-SAM001');
    await step('checkout-sam', 'checkout', 'BB-261221-SAM001');
    // A product view carries no order number: nothing says whose it was, so it is nobody's to erase.
    await step('view-anyone', 'view', null);
    const samBefore = [await notesOf(sams), await signupTags(samsSignup), await orderSource('BB-261221-SAM001'), await stepSource('checkout-sam'), await stepSource('view-anyone')];

    // Found, and listed for the person who runs the script.
    const found = await findPerson(db.q, 'pat@example.com');
    expect(found.noteRefs).toEqual([pats[0]]);
    expect(found.cameFromRefs).toEqual(pats.slice(0, 3));
    expect(found.taggedSignups).toEqual([patsSignup]);
    expect(found.sourcedOrders).toEqual(['cs_BB-261220-PAT001']);
    expect(found.sourcedSteps).toEqual(['checkout-pat']);
    // Looking changes nothing.
    expect(await Promise.all(pats.map(notesOf))).toEqual(written);

    // The script's two steps, in its order.
    expect(await eraseTracking(db.q, found)).toMatchObject({ contexts: 3, notes: 1, markers: 5, orderMarkers: 2 });
    expect(await eraseOrigins(db.q, found)).toEqual({ cameFrom: 3, signupTags: 1, orderSources: 1, stepSources: 1 });

    // The notes: what Pat wrote, and not a word after it. No bracket of the campaign's is left behind.
    expect(await Promise.all(pats.map(notesOf))).toEqual(['Prefers: mornings\n\nBad back, wants firm', null, 'soft', 'no tag here ]', null]);
    // The signups, the orders and the checkout step are all still there, and say nothing of where Pat came from.
    expect(await signupTags(patsSignup)).toEqual({ email: 'Pat@Example.com', source: 'sleep-guide-lp', utm_source: null, utm_medium: null, utm_campaign: null });
    expect(await signupTags(plainSignup)).toEqual({ email: 'pat@example.com', source: 'footer-newsletter', utm_source: null, utm_medium: null, utm_campaign: null });
    const noSource = { channel: null, utm_source: null, utm_medium: null, utm_campaign: null, utm_content: null };
    expect(await orderSource('BB-261220-PAT001')).toEqual({ total_cents: 110000, ...noSource, came_from: null });
    expect(await orderSource('BB-261220-PAT002')).toEqual({ total_cents: 110000, ...noSource, came_from: null });
    expect(await stepSource('checkout-pat')).toEqual({
      event: 'checkout', value_cents: 100000, order_number: 'BB-261220-PAT001', ...noSource, utm_term: null, referrer: null, landing: null,
    });
    expect(await counts()).toMatchObject({ reservations: 6, subscribes: 3, web_orders: 3 });

    // Nowhere in the tables the script knows of is the campaign still named next to Pat.
    const named = await db.q<{ n: number }>`
      select (select count(*) from reservations where lower(email) = 'pat@example.com' and notes like '%came from%')::int
           + (select count(*) from subscribes where lower(email) = 'pat@example.com' and utm_campaign is not null)::int
           + (select count(*) from web_orders where lower(email) = 'pat@example.com' and (utm_campaign is not null or came_from is not null))::int
           + (select count(*) from shop_events where order_number like '%PAT%' and utm_campaign is not null)::int
           + (select count(*) from tracking_context where utm_campaign is not null and ref = any(${[...pats, patsSignup, 'BB-261220-PAT001']}::text[]))::int as n
    `;
    expect(named[0].n).toBe(0);

    // The overview reads a booking, an order and a signup through the same
    // set of columns (lib/marketing-report-queries.ts). For Pat every one of
    // them comes back empty, and the three kinds of record alike: nothing is
    // left to sort one of them under the ad while the others read "unknown".
    const day = (offset: number) => new Date(Date.now() + offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const read = await conversionRows(db.q, day(-30), day(1));
    const origin = (r: OriginColumns) => [
      r.channel_group, r.channel, r.utm_source, r.utm_medium, r.utm_campaign, r.utm_content, r.utm_term, r.utm_id,
      r.campaign_id, r.ad_id, r.referrer, r.landing, r.page, r.device, r.region, ...r.touches,
    ];
    const patsRows = [
      ...read.bookings.filter((b) => pats.includes(String(b.id))),
      ...read.orders.filter((o) => o.order_number.includes('PAT')),
      ...read.signups.filter((signup) => [patsSignup, plainSignup].includes(String(signup.id))),
    ];
    expect(patsRows).toHaveLength(5 + 2 + 2);
    for (const row of patsRows) expect(origin(row).filter((value) => value !== null), JSON.stringify(row)).toEqual([]);
    // Sam's order and signup still say where Sam came from.
    expect(read.orders.find((o) => o.order_number === 'BB-261221-SAM001')).toMatchObject({ channel: 'Google ad', utm_campaign: CAMPAIGN });
    expect(read.signups.find((signup) => String(signup.id) === samsSignup)).toMatchObject({ utm_source: 'facebook', utm_campaign: CAMPAIGN });

    // Sam is untouched, and so is the view that is nobody's.
    expect([await notesOf(sams), await signupTags(samsSignup), await orderSource('BB-261221-SAM001'), await stepSource('checkout-sam'), await stepSource('view-anyone')]).toEqual(samBefore);
    expect(samBefore[0]).toContain(CAMPAIGN);

    // A second run finds nothing to do, and does nothing.
    const again = await findPerson(db.q, 'pat@example.com');
    expect([again.contexts, again.noteRefs, again.cameFromRefs, again.taggedSignups, again.sourcedOrders, again.sourcedSteps, again.unmarked, again.unmarkedOrders]).toEqual([[], [], [], [], [], [], [], []]);
    expect(await eraseTracking(db.q, again)).toEqual({ contexts: 0, outcomes: 0, sends: 0, notes: 0, markers: 0, orderMarkers: 0 });
    expect(await eraseOrigins(db.q, again)).toEqual(NO_WORDS);
    expect(await Promise.all(pats.map(notesOf))).toEqual(['Prefers: mornings\n\nBad back, wants firm', null, 'soft', 'no tag here ]', null]);
  });

  test('the second step alone, or stopped half way, is finished by the next run', async () => {
    await clear();
    await db.exec('truncate shop_events');
    const id = await booking('kim@example.com');
    await note(id, 'firm\n\n[came from: Google ad (campaign "a]b")]');
    await db.q`insert into subscribes (email, source, utm_source) values (${'kim@example.com'}, ${'sleep-guide-lp'}, ${'google'})`;
    await order('kim@example.com', 'BB-261225-KIM001');
    await db.q`update web_orders set channel = ${'Google ad'} where order_number = ${'BB-261225-KIM001'}`;
    await db.q`
      insert into shop_events (event_id, event, items, value_cents, order_number, landing)
      values (${'checkout-kim'}, ${'checkout'}, '[]'::jsonb, 100000, ${'BB-261225-KIM001'}, ${'/dream'})
    `;

    // The connection drops just as the order's source is about to go.
    const dropsAtOrders: typeof db.q = (strings, ...values) =>
      strings.join('?').includes('update web_orders') ? Promise.reject(new Error('connection lost')) : db.q(strings, ...values);
    const found = await findPerson(db.q, 'kim@example.com');
    await expect(eraseOrigins(dropsAtOrders, found)).rejects.toThrow('connection lost');
    expect(await notesOf(id)).toBe('firm');

    // The next run lists only what is left, and takes it.
    const again = await findPerson(db.q, 'kim@example.com');
    expect([again.cameFromRefs, again.taggedSignups, again.sourcedOrders, again.sourcedSteps]).toEqual([[], [], ['cs_BB-261225-KIM001'], ['checkout-kim']]);
    expect(await eraseOrigins(db.q, again)).toEqual({ cameFrom: 0, signupTags: 0, orderSources: 1, stepSources: 1 });
    const last = await findPerson(db.q, 'kim@example.com');
    expect([last.cameFromRefs, last.taggedSignups, last.sourcedOrders, last.sourcedSteps]).toEqual([[], [], [], []]);
  });

  test('a booking from before origins were saved still gets its marker', async () => {
    const old = await booking('lee@example.com', '300 days');
    const found = await findPerson(db.q, 'lee@example.com');
    expect([found.contexts, found.outcomes, found.sends, found.noteRefs, found.unmarked]).toEqual([[], [], [], [], [old]]);
    expect(await eraseTracking(db.q, found)).toEqual({ contexts: 0, outcomes: 0, sends: 0, notes: 0, markers: 1, orderMarkers: 0 });
    expect((await findPerson(db.q, 'lee@example.com')).unmarked).toEqual([]);
    const marker = await db.q<{ opted_out: boolean }>`select opted_out from tracking_context where kind = 'booking' and ref = ${old}`;
    expect(marker).toEqual([{ opted_out: true }]);
  });

  test('an address nobody used finds nothing and removes nothing', async () => {
    await booking('sam@example.com', '5 days');
    const before = await counts();
    const found = await findPerson(db.q, 'nobody@example.com');
    expect([found.reservations, found.subscribes, found.orders, found.contexts, found.outcomes, found.sends, found.noteRefs, found.unmarked, found.unmarkedOrders]).toEqual([[], [], [], [], [], [], [], [], []]);
    expect([found.cameFromRefs, found.taggedSignups, found.sourcedOrders, found.sourcedSteps]).toEqual([[], [], [], []]);
    expect(await eraseTracking(db.q, found)).toEqual({ contexts: 0, outcomes: 0, sends: 0, notes: 0, markers: 0, orderMarkers: 0 });
    expect(await eraseOrigins(db.q, found)).toEqual(NO_WORDS);
    expect(await counts()).toEqual(before);
    // An address is matched whole: a piece of one, or a pattern, matches nobody.
    expect((await findPerson(db.q, 'sam@example.com')).reservations).toHaveLength(1);
    for (const partial of ['sam', '%@example.com', 'sam@example.com%', "sam@example.com' or '1'='1"]) {
      expect((await findPerson(db.q, partial)).reservations, partial).toEqual([]);
    }
  });

  test('a database from before the tracking tables still answers', async () => {
    // Its own database, so taking tables away cannot spoil another test, and no
    // other test has to run first.
    const old = await makeTestDb();
    try {
      const [{ id }] = await old.q<{ id: string }>`
        insert into reservations (name, email, location, notes)
        values (${'Sam Example'}, ${'sam@example.com'}, ${'elmhurst'}, ${'soft [gclid: Cj0SAM]'})
        returning id::text as id
      `;
      await old.q`insert into subscribes (email, source, utm_source) values (${'sam@example.com'}, ${'footer-newsletter'}, ${'google'})`;
      await old.exec('drop table tracking_context, booking_outcomes, tracking_sends, web_order_refunds, web_order_items, web_orders, shop_events');

      const found = await findPerson(old.q, 'sam@example.com');
      expect(found.reservations).toHaveLength(1);
      expect(found.subscribes).toHaveLength(1);
      expect([found.orders, found.contexts, found.outcomes, found.sends]).toEqual([[], [], [], []]);
      // The one thing such a database can hold is the click id in the notes, and that still goes.
      expect(found.noteRefs).toEqual([id]);
      expect(await eraseTracking(old.q, found)).toEqual({ contexts: 0, outcomes: 0, sends: 0, notes: 1, markers: 0, orderMarkers: 0 });
      expect(await old.q`select notes from reservations`).toEqual([{ notes: 'soft' }]);
      // The second step works without the orders and the shopping record too:
      // the signup's ad tag is all there is, and it goes.
      expect([found.taggedSignups.length, found.sourcedOrders, found.sourcedSteps]).toEqual([1, [], []]);
      expect(await eraseOrigins(old.q, found)).toEqual({ ...NO_WORDS, signupTags: 1 });
      expect(await old.q`select email, source, utm_source from subscribes`).toEqual([{ email: 'sam@example.com', source: 'footer-newsletter', utm_source: null }]);
    } finally {
      await old.close();
    }
  });
});

// ── The script itself, run the way an operator runs it ──────────────────────

test.describe('scripts/erase-person.mjs at the keyboard', () => {
  const SCRIPT = path.join(__dirname, '..', 'scripts', 'erase-person.mjs');
  // Stands in for the live database: see the file. Without it the script is
  // given no database at all, so nothing a test types can reach a real one.
  const STAND_IN = pathToFileURL(path.join(__dirname, 'erase-person-db.mjs')).href;

  /**
   * Run the script, typing `typed` at it and then closing the input. `erased`
   * starts it on a customer who was erased once already, and `show` has the
   * stand-in print what the records still say when the script is done (see
   * the file).
   */
  function run(args: string[], opts: { typed?: string; database?: boolean; erased?: boolean; show?: boolean } = {}) {
    return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [...(opts.database ? ['--import', STAND_IN] : []), SCRIPT, ...args], {
        env: {
          ...process.env,
          DATABASE_URL: opts.database ? 'postgresql://test@erase-person.invalid/busby' : '',
          ERASE_PERSON_DB_STATE: opts.erased ? 'erased' : '',
          ERASE_PERSON_DB_SHOW: opts.show ? '1' : '',
        },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (err += chunk));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, err }));
      child.stdin.end(opts.typed ?? '');
    });
  }

  // Each run with the stand-in starts a whole database first, which takes
  // seconds on a busy machine. So: few runs, and room for them.
  test.describe.configure({ timeout: 180_000 });

  const QUESTION = 'Delete this tracking now? This cannot be undone. y/N';
  const ORDER_MARKER = 'Each web order is also left marked "do not report", so no refund on it is sent to Google from now on.';
  const USAGE = 'Usage: node --env-file=.env.local scripts/erase-person.mjs <email> [--dry-run]';

  test('a mistyped flag stops it before it looks at anything', async () => {
    for (const flag of ['--dryrun', '--dry_run', '-n', '--yes']) {
      const { code, out, err } = await run(['pat@example.com', flag], { typed: 'y\n' });
      expect(code, flag).toBe(1);
      expect(err, flag).toContain(`Not understood: ${flag}`);
      expect(err, flag).toContain(USAGE);
      expect(out, flag).toBe('');
    }
    // So do no address, two addresses and something that is not an address.
    for (const args of [[], ['--dry-run'], ['pat@example.com', 'sam@example.com'], ['pat']]) {
      const { code, err } = await run(args, { typed: 'y\n' });
      expect([code, err.trim()], args.join(' ')).toEqual([1, USAGE]);
    }
    // A well-formed call gets past this check, and stops at the missing database.
    const fine = await run(['pat@example.com', '--dry-run']);
    expect([fine.code, fine.err.trim()]).toEqual([1, 'DATABASE_URL is not set. Did you pass --env-file=.env.local?']);
  });

  test('--dry-run shows what is held and asks nothing', async () => {
    const { code, out, err } = await run(['PAT@example.com', '--dry-run'], { database: true, typed: 'y\n' });
    expect(err).toBe('');
    expect(code).toBe(0);
    expect(out).toContain('Records for pat@example.com:');
    expect(out).toContain('  2 bookings');
    expect(out).toContain('  1 email signup');
    expect(out).toContain('  1 web order');
    expect(out).toContain('  4 saved origins (ad click ids, Google and Meta browser ids)');
    expect(out).toContain('  1 showroom outcome (showed, bought, amount)');
    // Eight lines are Pat's, one of them a refund on Pat's order. Two more in the
    // log only look like Pat's: another event under Pat's booking number, and a
    // refund on a payment whose id begins like Pat's.
    expect(out).toContain('  8 lines in the log of sends to Google and Meta (1 of them for a refund)');
    expect(out).toContain('  1 Google click id written in booking notes (the rest of the notes stays)');
    // What the records themselves say of where Pat came from is listed as well, piece by piece.
    expect(out).toContain('Where they came from, written on the records themselves, which this script removes too:');
    expect(out).toContain('  1 "came from" line at the end of booking notes (what the customer wrote stays)');
    expect(out).toContain('  1 email signup with ad tags (source, medium, campaign)');
    expect(out).toContain('  1 web order with a source (channel, ad tags, "came from")');
    expect(out).toContain('  1 checkout step in the shopping record with a source (channel, ad tags, referring site, landing page)');
    // The markers it would leave are said here too.
    expect(out).toContain('Each booking is also left marked "do not report"');
    expect(out).toContain(ORDER_MARKER);
    expect(out).not.toContain(QUESTION);
    expect(out.trimEnd().endsWith('Dry run: nothing was deleted.')).toBe(true);
  });

  test('everything it will change is listed before the question, and no answer means no', async () => {
    // The input closes with nothing typed: run from another program, or the window shut.
    const { code, out, err } = await run(['pat@example.com'], { database: true });
    expect(err).toBe('');
    expect(code).toBe(0);
    // The "do not report" markers are a change too, so they are said before the
    // question: the one on each booking, and the one on each web order.
    const marker = out.indexOf('Each booking is also left marked "do not report"');
    const orderMarker = out.indexOf(ORDER_MARKER);
    const question = out.indexOf(QUESTION);
    // So are the changes to the bookings, signups and orders themselves: every one is named before the question.
    const words = ['"came from" line at the end of booking notes', 'email signup with ad tags', 'web order with a source', 'checkout step in the shopping record with a source'];
    for (const line of words) {
      expect(out.indexOf(`  1 ${line}`), line).toBeGreaterThan(-1);
      expect(out.indexOf(`  1 ${line}`), line).toBeLessThan(question);
    }
    expect(marker).toBeGreaterThan(-1);
    expect(orderMarker).toBeGreaterThan(marker);
    expect(question).toBeGreaterThan(orderMarker);
    expect(out.trimEnd().endsWith('Nothing was deleted.')).toBe(true);
    expect(out).not.toContain('→');

    // Anything typed that is not a yes is a no as well.
    const said = await run(['pat@example.com'], { database: true, typed: 'yy\n' });
    expect([said.code, said.err, said.out.trimEnd().endsWith('Nothing was deleted.')]).toEqual([0, '', true]);
    expect(said.out).not.toContain('→');
  });

  test('a yes removes it and says what was removed, what is left and what is still to do', async () => {
    const { code, out, err } = await run(['pat@example.com'], { database: true, typed: 'Y\n', show: true });
    expect(err).toBe('');
    expect(code).toBe(0);
    const done = out.slice(out.indexOf(QUESTION));
    expect(done).toContain('→ 4 saved origins deleted');
    expect(done).toContain('→ 1 showroom outcome deleted');
    expect(done).toContain('→ 8 lines deleted from the log of sends');
    expect(done).toContain('→ 1 Google click id removed from booking notes');
    expect(done).toContain('→ 1 "came from" line removed from booking notes');
    expect(done).toContain('→ 1 email signup cleared of ad tags');
    expect(done).toContain('→ 1 web order cleared of its source');
    expect(done).toContain('→ 1 checkout step in the shopping record cleared of its source');
    expect(done).toContain('→ 2 bookings marked "do not report"');
    expect(done).toContain('→ 1 web order marked "do not report", so no refund on it is sent to Google from now on');
    // "Left in place" names what is left, and only that: where Pat came from is not among it any more.
    const left = done.slice(done.indexOf('Left in place, on purpose:'), done.indexOf('Still to do by hand:'));
    expect(left).toContain(
      '2 bookings, 1 email signup and 1 web order: names and contact details, dates, which of our forms each was made on, the mattresses picked, what the customer wrote and what was ordered.'
    );
    expect(left).toContain('The checkout steps of those orders in the shopping record: what was in the cart, and when.');
    expect(left).toContain('Where the person came from is no longer on any of them.');
    expect(left).not.toContain('business records');
    expect(done).toContain('Stripe keeps its own copy of each order');
    expect(done).toContain('BB-261220-PAT001  pi_BB-261220-PAT001');
    // The one other place the source is still written, which no script of ours can reach.
    expect(done.slice(done.indexOf('Still to do by hand:'))).toContain('The emails the team got about each booking and order have a "Came from" line.');
    expect(done).toContain('What was already sent to Google and Meta is not recalled by this script.');

    // What the database holds once the script is done. The campaign that
    // brought Pat has square brackets in its name. The "came from" line is gone
    // to the last letter all the same, and what Pat wrote is still there.
    const records = JSON.parse(out.slice(out.lastIndexOf('LEFT ') + 5)) as {
      notes: Array<string | null>;
      signups: Array<Record<string, string | null>>;
      orders: Array<Record<string, string | null>>;
      steps: Array<Record<string, string | null>>;
    };
    expect(records.notes).toEqual(['firm please', null]);
    const nothing = (row: Record<string, string | null>) => Object.values(row).every((value) => value === null);
    expect(records.signups.map(nothing)).toEqual([true]);
    expect(records.orders.map(nothing)).toEqual([true]);
    const byId = Object.fromEntries(records.steps.map(({ event_id, ...source }) => [event_id, source]));
    expect(nothing(byId['checkout-pat'])).toBe(true);
    // Another customer's checkout, and a product view that is nobody's, keep theirs.
    expect(byId['checkout-sam']).toMatchObject({ channel: 'Email', utm_source: 'newsletter', landing: '/' });
    expect(byId['view-anyone']).toMatchObject({ channel: 'Google ad', utm_campaign: 'spring [sale] 2026', landing: '/senior-booking' });
  });

  test('a second run finds nothing left to do, and asks nothing', async () => {
    const { code, out, err } = await run(['pat@example.com'], { database: true, erased: true, typed: 'y\n' });
    expect(err).toBe('');
    expect(code).toBe(0);
    // The records are still listed, and every count of what there is to remove is nought.
    expect(out).toContain('  2 bookings');
    expect(out).toContain('  1 email signup');
    expect(out).toContain('  1 web order');
    for (const line of [
      '0 saved origins',
      '0 showroom outcomes',
      '0 lines in the log of sends',
      '0 Google click ids written in booking notes',
      '0 "came from" lines at the end of booking notes',
      '0 email signups with ad tags',
      '0 web orders with a source',
      '0 checkout steps in the shopping record with a source',
    ]) {
      expect(out, line).toContain(`  ${line}`);
    }
    expect(out).not.toContain(QUESTION);
    expect(out).not.toContain('→');
    expect(out.trimEnd().endsWith('Nothing left to remove: this tracking was erased before.')).toBe(true);
  });
});
