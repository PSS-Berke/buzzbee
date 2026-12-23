import type { Page } from '@playwright/test';
import {
  trackBookingStep,
  trackContactClick,
  trackCta,
  trackPageNotFound,
  trackQuiz,
  trackSignup,
  trackVideo,
} from '../lib/events';
import {
  firstTime,
  google,
  googleUserData,
  label,
  meta,
  newEventId,
  pathOnly,
  recentEvents,
  subscribe,
  uuid,
  type SentEvent,
} from '../lib/tracker';
import { EVENT_ID_RE, GA_RESERVED_EVENTS, type BbState } from '../lib/tracking-config';
import { test, expect, watch, names, LIVE, type Sent } from './helpers';

/**
 * The clicks the site counts without any code on the page (components/analytics/
 * SiteTracker.tsx), and the helpers every page reports through (lib/events.ts,
 * lib/tracker.ts).
 *
 * The browser tests press real links on real pages. Nothing is dialled, mailed
 * or opened: a test-only listener cancels each click after it has been seen.
 *
 * Run with: npm run build && npm run test:tracking
 */

test.use({ timezoneId: 'America/Chicago', viewport: { width: 1280, height: 900 } });

// Our own number, in each form a page could leak it.
const PHONE_OR_ADDRESS = /8448861640|886-1640|\d{7,}|@|http|mailto|tel:|sms:/i;

/** Every preview line as the page printed it, so a test can look for things that must never be in one. */
function rawLines(page: Page): string[] {
  const lines: string[] = [];
  page.on('console', (msg) => {
    if (msg.text().startsWith('[tracking preview]')) lines.push(msg.text());
  });
  return lines;
}

/** What the site says out loud when it refuses to send something (off the live site only). */
function refusals(page: Page): string[] {
  const lines: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && msg.text().startsWith('[tracking]')) lines.push(msg.text());
  });
  return lines;
}

/** Let the site see each click, then stop the browser from acting on it (dialling, opening a mail app, leaving the page). */
async function cancelClicks(page: Page) {
  await page.addInitScript(() => {
    window.addEventListener('click', (e) => e.preventDefault(), true);
  });
}

/**
 * Open a page and wait until its own code has started. Before that the site is
 * not listening yet, and anything a test adds to the page is thrown away as the
 * page starts. Next adds this element to the page at that moment.
 */
async function open(page: Page, url: string) {
  await page.goto(url);
  await page.locator('next-route-announcer').waitFor({ state: 'attached' });
}

/** Add test markup at the top of the page's main area. */
async function addToMain(page: Page, html: string) {
  await page.evaluate((markup) => {
    const box = document.createElement('div');
    box.innerHTML = markup;
    document.querySelector('main')!.prepend(box);
  }, html);
}

const only = (sent: Sent[], ...wanted: string[]) => sent.filter((e) => wanted.includes(e.name));

test.describe('clicks counted across the site', () => {
  test('a phone link is reported by the name of our number, wherever it is', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    const lines = rawLines(page);
    await open(page, '/');

    // The header writes the number as +1844..., the footer as 1844... with no plus.
    await page.getByRole('banner').locator('a[href^="tel:"]').first().click();
    await page.getByRole('contentinfo').locator('a[href^="tel:"]').click();
    await expect.poll(() => only(sent, 'contact_click')).toHaveLength(2);

    expect(only(sent, 'contact_click', 'Contact')).toEqual([
      { to: 'google', name: 'contact_click', params: { method: 'phone', target: 'showroom', placement: 'header' } },
      { to: 'meta', name: 'Contact', params: { method: 'phone', target: 'showroom', placement: 'header' } },
      { to: 'google', name: 'contact_click', params: { method: 'phone', target: 'showroom', placement: 'footer' } },
      { to: 'meta', name: 'Contact', params: { method: 'phone', target: 'showroom', placement: 'footer' } },
    ]);
    for (const line of lines.filter((l) => /contact_click|Contact/.test(l))) expect(line).not.toMatch(PHONE_OR_ADDRESS);
  });

  test('a text link is reported the same way', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    const lines = rawLines(page);
    await open(page, '/studio-go');
    await page.getByRole('main').locator('a[href^="sms:"]').first().click();
    await expect.poll(() => only(sent, 'contact_click', 'Contact')).toEqual([
      { to: 'google', name: 'contact_click', params: { method: 'sms', target: 'showroom', placement: 'main' } },
      { to: 'meta', name: 'Contact', params: { method: 'sms', target: 'showroom', placement: 'main' } },
    ]);
    for (const line of lines.filter((l) => /contact_click|Contact/.test(l))) expect(line).not.toMatch(PHONE_OR_ADDRESS);
  });

  test('an email link is reported by the name of our mailbox, and only customer mailboxes go to Meta', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    const lines = rawLines(page);
    await open(page, '/');
    const footer = page.getByRole('contentinfo');
    await footer.locator('a[href="mailto:press@mybusby.com"]').click();
    await footer.locator('a[href="mailto:support@mybusby.com"]').click();
    await expect.poll(() => only(sent, 'contact_click')).toHaveLength(2);

    expect(only(sent, 'contact_click', 'Contact')).toEqual([
      { to: 'google', name: 'contact_click', params: { method: 'email', target: 'press', placement: 'footer' } },
      { to: 'google', name: 'contact_click', params: { method: 'email', target: 'support', placement: 'footer' } },
      { to: 'meta', name: 'Contact', params: { method: 'email', target: 'support', placement: 'footer' } },
    ]);
    for (const line of lines.filter((l) => /contact_click|Contact/.test(l))) expect(line).not.toMatch(PHONE_OR_ADDRESS);
  });

  test('a number or address that is not ours is "other", and nothing after the "?" is read', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    const lines = rawLines(page);
    await open(page, '/terms');
    await addToMain(
      page,
      `<a href="tel:+1 (312) 555-0199">Call a customer</a>
       <a href="mailto:jane.doe@example.com?subject=Order%20BB-261222-7KQ2MX&body=secret">Mail a customer</a>
       <a href="MAILTO:Support@MyBusby.com?subject=My%20order%205551234567&body=my%20back%20hurts">Mail us</a>
       <a href="sms:8448861640&body=I%20am%20at%20the%20door">Text us</a>
       <a href="mailto:constructor">Not an address</a>`
    );
    for (const name of ['Call a customer', 'Mail a customer', 'Mail us', 'Text us', 'Not an address']) {
      await page.getByRole('link', { name, exact: true }).click();
    }
    await expect.poll(() => only(sent, 'contact_click')).toHaveLength(5);
    expect(only(sent, 'contact_click').map((e) => e.params)).toEqual([
      { method: 'phone', target: 'other', placement: 'main' },
      { method: 'email', target: 'other', placement: 'main' },
      { method: 'email', target: 'support', placement: 'main' },
      { method: 'sms', target: 'showroom', placement: 'main' },
      // A word that every list in JavaScript answers to must not be mistaken for one of ours.
      { method: 'email', target: 'other', placement: 'main' },
    ]);
    // Meta hears of the call, our own mailbox and the text. Not of mail to anyone else.
    expect(only(sent, 'Contact').map((e) => e.params.target)).toEqual(['other', 'support', 'showroom']);
    const all = lines.join('\n');
    expect(all).not.toMatch(/312|555|jane|example|secret|hurts|door|BB-26|Call|Mail|Text/);
    expect(all).not.toMatch(PHONE_OR_ADDRESS);
  });

  test('a directions link and a social link are reported, without where they go', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    const lines = rawLines(page);
    await open(page, '/');
    const footer = page.getByRole('contentinfo');
    await footer.locator('a[href*="google.com/maps"]').click();
    await footer.getByRole('link', { name: /Instagram/ }).click();
    await footer.getByRole('link', { name: /X \(Twitter\)/ }).click();
    await expect.poll(() => only(sent, 'social_click')).toHaveLength(2);

    expect(only(sent, 'get_directions', 'FindLocation', 'social_click')).toEqual([
      { to: 'google', name: 'get_directions', params: { placement: 'footer' } },
      { to: 'meta', name: 'FindLocation', params: { placement: 'footer' } },
      { to: 'google', name: 'social_click', params: { network: 'instagram', placement: 'footer' } },
      { to: 'google', name: 'social_click', params: { network: 'x', placement: 'footer' } },
    ]);
    for (const line of lines.filter((l) => /get_directions|FindLocation|social_click/.test(l))) {
      expect(line).not.toMatch(/http|google\.com|North Ave|665|Elmhurst|instagram\.com|my_busby/i);
    }
  });

  test('every kind of maps link counts as directions, and a look-alike does not', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    await open(page, '/terms');
    await addToMain(
      page,
      `<a href="https://maps.google.com/?q=Busby">m1</a>
       <a href="https://maps.app.goo.gl/AbC123">m2</a>
       <a href="https://goo.gl/maps/AbC123">m3</a>
       <a href="https://maps.apple.com/?daddr=665+W+North+Ave">m4</a>
       <a href="https://www.google.com/maps/search/?api=1&query=Busby">m5</a>
       <a href="https://www.google.com/search?q=maps">n1</a>
       <a href="https://google.com.evil.example/maps/">n2</a>
       <a href="/maps">n3</a>
       <a href="https://www.yelp.com/biz/busby-elmhurst">s1</a>
       <a href="https://facebook.com.evil.example/">n4</a>`
    );
    for (const name of ['m1', 'm2', 'm3', 'm4', 'm5', 'n1', 'n2', 'n3', 's1', 'n4']) {
      await page.getByRole('link', { name, exact: true }).click();
    }
    await expect.poll(() => names(sent).filter((n) => n === 'google:social_click')).toHaveLength(1);
    expect(names(sent).filter((n) => n === 'google:get_directions')).toHaveLength(5);
    expect(only(sent, 'social_click')[0].params).toEqual({ network: 'yelp', placement: 'main' });
  });

  test('a marked element is reported as a button press, with the zone it sits in', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    const lines = rawLines(page);
    const refused = refusals(page);
    await open(page, '/terms');
    await addToMain(
      page,
      `<section data-track-zone="hero">
         <a href="/appointment?utm_source=x" data-track="book_visit" title="Tooltip words" aria-label="Label words"><span>Book now</span></a>
         <div data-track="promo_card"><a href="tel:+18448861640">Call from the card</a><a href="/products">See beds</a></div>
       </section>
       <button data-track="no_zone" value="Field words">Plain</button>
       <button data-track="has a, comma">Bad name</button>
       <button data-track="">Empty name</button>
       <div data-track-off>
         <button data-track="hidden_button">Off button</button>
         <a href="tel:+18448861640">Off call</a>
       </div>`
    );
    await page.getByText('Book now').click();
    // A link we recognise wins over the marked element around it: one click, one event.
    await page.getByRole('link', { name: 'Call from the card' }).click();
    await page.getByRole('link', { name: 'See beds' }).click();
    await page.getByRole('button', { name: 'Plain' }).click();
    await page.getByRole('button', { name: 'Bad name' }).click();
    await page.getByRole('button', { name: 'Empty name' }).click();
    await page.getByRole('button', { name: 'Off button' }).click();
    await page.getByRole('link', { name: 'Off call' }).click();
    // Something unmarked reports nothing at all.
    await page.getByRole('heading', { level: 1 }).click();
    await page.waitForTimeout(300);

    expect(sent).toEqual([
      { to: 'google', name: 'cta_click', params: { cta: 'book_visit', placement: 'hero' } },
      { to: 'google', name: 'contact_click', params: { method: 'phone', target: 'showroom', placement: 'hero' } },
      { to: 'meta', name: 'Contact', params: { method: 'phone', target: 'showroom', placement: 'hero' } },
      { to: 'google', name: 'cta_click', params: { cta: 'promo_card', placement: 'hero' } },
      { to: 'google', name: 'cta_click', params: { cta: 'no_zone', placement: 'main' } },
    ]);
    // A name that is not a plain label, or no name at all, sends nothing: a press
    // with no name would only add to the count. Whoever wrote it is told why.
    expect(refused).toEqual([
      '[tracking] data-track="has a, comma" is not a short plain name, so nothing was sent',
      '[tracking] data-track="" is not a short plain name, so nothing was sent',
    ]);
    // Never the words on the button, its tooltip, its label, its value or its address.
    expect(lines.join('\n')).not.toMatch(/Book now|Tooltip|Label words|Field words|Plain|utm_source|appointment/);
  });

  test('nothing is counted on staff pages', async ({ page }) => {
    await cancelClicks(page);
    const sent = await watch(page);
    await open(page, '/terms');
    const phone = page.getByRole('contentinfo').locator('a[href^="tel:"]');

    // The admin pages show customers' numbers as links. Same page, admin address.
    await page.evaluate(() => history.pushState(null, '', '/admin/marketing'));
    await phone.click();
    await page.waitForTimeout(300);
    expect(sent).toEqual([]);

    await page.evaluate(() => history.pushState(null, '', '/terms'));
    await phone.click();
    await expect.poll(() => names(sent)).toEqual(['google:contact_click', 'meta:Contact']);
  });

  test('a video someone chose to watch is reported once; one that plays by itself is not', async ({ page }) => {
    const sent = await watch(page);
    const refused = refusals(page);
    await open(page, '/terms');
    await addToMain(
      page,
      `<video data-video-id="background_loop" muted loop></video>
       <video data-video-id="background_auto" muted autoplay></video>
       <video>no id</video>
       <div data-track-zone="compare_dialog"><video data-video-id="dream_tour"></video></div>
       <div data-track-off><video data-video-id="switched_off"></video></div>
       <video data-video-id="Dream tour (final)!"></video>`
    );
    await page.evaluate(() => {
      const videos = Array.from(document.querySelectorAll('main video')) as HTMLVideoElement[];
      // The property, not only the attribute: that is what a page's own code sets.
      videos[0].muted = true;
      videos[1].muted = true;
      for (const video of videos) {
        // Played, paused, played again, watched to the end, watched again.
        for (const kind of ['play', 'play', 'ended', 'play', 'ended']) video.dispatchEvent(new Event(kind));
      }
    });
    await page.waitForTimeout(300);
    expect(sent).toEqual([
      { to: 'google', name: 'video_start', params: { video_id: 'dream_tour', placement: 'compare_dialog' } },
      { to: 'google', name: 'video_complete', params: { video_id: 'dream_tour', placement: 'compare_dialog' } },
    ]);
    // A video whose name is not a plain label is not counted. Said once for its start and once for its end.
    const why = '[tracking] data-video-id="Dream tour (final)!" is not a short plain name, so nothing was sent';
    expect(refused).toEqual([why, why]);
  });

  test('a refused name is not said out loud to customers on the live site', async ({ page }) => {
    await cancelClicks(page);
    const said: string[] = [];
    page.on('console', (msg) => said.push(msg.text()));
    await open(page, LIVE + '/terms');
    await addToMain(page, `<button data-track="has a, comma">Bad name</button><button data-track="fine_name">Good name</button>`);
    await page.getByRole('button', { name: 'Bad name' }).click();
    await page.getByRole('button', { name: 'Good name' }).click();
    // The good press reached Google; the bad one went nowhere, quietly.
    const presses = () =>
      page.evaluate(() =>
        (window.dataLayer ?? []).map((entry) => Array.from(entry as ArrayLike<unknown>)).filter((e) => e[1] === 'cta_click')
      );
    await expect.poll(presses).toEqual([['event', 'cta_click', { cta: 'fine_name', placement: 'main' }]]);
    expect(said.filter((line) => line.includes('[tracking'))).toEqual([]);
  });
});

// ── The helpers, without a browser ──────────────────────────────────────────
// lib/tracker.ts only looks at `window`, so a stand-in is enough to see what it
// would send. Each check puts the stand-in up, runs, and takes it down again in
// one go, so no other test ever sees it.

interface Outcome {
  /** Console preview lines, as "dest name json". */
  printed: string[];
  errors: string[];
  /** Calls that reached the Google tag and the Meta pixel. */
  gtag: unknown[][];
  fbq: unknown[][];
}

function inBrowser(hostname: string, bb: Partial<BbState> | undefined, run: () => void): Outcome {
  const out: Outcome = { printed: [], errors: [], gtag: [], fbq: [] };
  const nothing = { live: false, internal: false, gpc: false, consentRegion: false, optedOut: false, tags: false };
  const info = console.info;
  const error = console.error;
  Reflect.set(globalThis, 'window', {
    location: { hostname, pathname: '/', search: '' },
    __bb: bb ? { ...nothing, ...bb } : undefined,
    gtag: (...args: unknown[]) => void out.gtag.push(args),
    fbq: (...args: unknown[]) => void out.fbq.push(args),
  });
  console.info = (line: unknown) => void out.printed.push(String(line).replace('[tracking preview] ', ''));
  console.error = (line: unknown) => void out.errors.push(String(line));
  try {
    run();
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
    console.info = info;
    console.error = error;
  }
  return out;
}

const preview = (run: () => void) => inBrowser('localhost', undefined, run).printed;
const LIVE_ON = { live: true, tags: true };

test.describe('the event helpers', () => {
  test('quiz, signup and page-not-found go to Google only', () => {
    expect(
      preview(() => {
        trackQuiz('start');
        trackQuiz('step', { step_number: 3 });
        trackQuiz('complete');
        trackQuiz('retake');
        trackSignup({ method: 'sleep_guide' });
        trackPageNotFound();
      })
    ).toEqual([
      'google quiz_start {}',
      'google quiz_step {"step_number":3}',
      'google quiz_complete {}',
      'google quiz_retake {}',
      'google sign_up {"method":"sleep_guide"}',
      'google page_not_found {}',
    ]);
  });

  test('a booking step names its form, and only an ad page tells Meta a form was started', () => {
    expect(
      preview(() => {
        trackBookingStep('view', { surface: 'appointment' });
        trackBookingStep('form_start', { surface: 'appointment', mode: 'in-person' });
        trackBookingStep('form_start', { surface: 'offer:sale', offer: 'sale', mode: 'virtual' });
        trackBookingStep('view', { surface: 'offer:sale', offer: 'sale' });
        trackBookingStep('error', { surface: 'home_popup', code: 'slot_taken' });
        trackBookingStep('popup_dismissed', { surface: 'home_popup' });
      })
    ).toEqual([
      'google booking_view {"booking_page":"appointment"}',
      'google booking_form_start {"booking_page":"appointment","booking_type":"in-person"}',
      'google booking_form_start {"booking_page":"offer:sale","offer":"sale","booking_type":"virtual"}',
      'meta BookingFormStart {"booking_page":"sale"}',
      'google booking_view {"booking_page":"offer:sale","offer":"sale"}',
      'google booking_error {"booking_page":"home_popup","error_code":"slot_taken"}',
      'google booking_popup_dismissed {"booking_page":"home_popup"}',
    ]);
  });

  test('anything that is not a short fixed label is left out', () => {
    expect(
      preview(() => {
        // What a visitor typed, a phone number written out, an address, a link, a message shown.
        trackContactClick({ method: 'phone', target: '(844) 886-1640', placement: 'header' });
        trackContactClick({ method: 'email', target: 'jane@example.com', placement: 'footer' });
        trackCta({ cta: 'https://www.mybusby.com/appointment?email=jane', placement: 'main' });
        trackBookingStep('error', { surface: 'appointment', code: 'That time was just taken, sorry!' });
        trackVideo('start', { video_id: 'x'.repeat(65), placement: 'main' });
        trackQuiz('step', { step_number: 2.5 });
        trackQuiz('step', { step_number: Number.NaN });
        trackSignup({ method: 'my back hurts & I cannot sleep' as never });
      })
    ).toEqual([
      'google contact_click {"method":"phone","placement":"header"}',
      'meta Contact {"method":"phone","placement":"header"}',
      'google contact_click {"method":"email","placement":"footer"}',
      'google cta_click {"placement":"main"}',
      'google booking_error {"booking_page":"appointment"}',
      'google video_start {"placement":"main"}',
      'google quiz_step {}',
      'google quiz_step {}',
      'google sign_up {}',
    ]);
    expect(label('showroom')).toBe('showroom');
    expect(label('offer:sale')).toBe('offer:sale');
    for (const bad of ['', 'a@b.co', 'what?', 'x'.repeat(65), 'line\nbreak', '<b>', 7, null, undefined, {}]) {
      expect(label(bad), String(bad)).toBeUndefined();
    }
  });
});

test.describe('the one sender', () => {
  test('sends to the tags only where the page head allowed them', () => {
    const sent = inBrowser('www.mybusby.com', LIVE_ON, () => {
      google('view_item', { value: 599 });
      meta('ViewContent', { value: 599 }, { eventId: 'view-1' });
      meta('Contact', { method: 'phone' });
      meta('BookingFormStart', { booking_page: 'sale' }, { custom: true });
      googleUserData({ sha256_email_address: 'abc' });
      googleUserData({});
      googleUserData(undefined);
    });
    expect(sent.gtag).toEqual([
      ['event', 'view_item', { value: 599 }],
      ['set', 'user_data', { sha256_email_address: 'abc' }],
    ]);
    // No fourth argument unless there is an id to put in it.
    expect(sent.fbq).toEqual([
      ['track', 'ViewContent', { value: 599 }, { eventID: 'view-1' }],
      ['track', 'Contact', { method: 'phone' }],
      ['trackCustom', 'BookingFormStart', { booking_page: 'sale' }],
    ]);
    expect(sent.printed).toEqual([]);
  });

  for (const [who, bb] of [
    ['a visitor who opted out', { live: true, optedOut: true }],
    ['a browser with Global Privacy Control', { live: true, gpc: true, optedOut: true }],
    ['a staff browser', { live: true, internal: true }],
    ['a staff browser on a preview', { internal: true }],
  ] as const) {
    test(`sends nothing for ${who}, and says what it skipped`, () => {
      const sent = inBrowser('www.mybusby.com', bb, () => {
        google('view_item', { value: 599 });
        meta('ViewContent', { value: 599 }, { eventId: 'view-1' });
        googleUserData({ sha256_email_address: 'abc' });
      });
      expect(sent.gtag).toEqual([]);
      expect(sent.fbq).toEqual([]);
      expect(sent.printed).toEqual(['skipped view_item {"value":599}', 'skipped ViewContent {"value":599,"eventID":"view-1"}']);
    });
  }

  test('prints instead of sending on a preview, and when the page head never ran', () => {
    for (const bb of [{}, undefined]) {
      // Even under the live name: without the head script nothing was allowed.
      const sent = inBrowser(bb ? 'busby-git-branch.vercel.app' : 'www.mybusby.com', bb, () => {
        google('view_item', { value: 599 });
        meta('ViewContent', { value: 599 }, { eventId: 'view-1' });
        meta('Contact', {});
      });
      expect(sent.gtag).toEqual([]);
      expect(sent.fbq).toEqual([]);
      expect(sent.printed).toEqual([
        'google view_item {"value":599}',
        'meta ViewContent {"value":599,"eventID":"view-1"}',
        'meta Contact {}',
      ]);
    }
  });

  test('refuses the events Google collects by itself', () => {
    const preview = inBrowser('localhost', undefined, () => {
      for (const name of GA_RESERVED_EVENTS) google(name, { page: '/x' });
    });
    expect(preview.printed).toEqual([]);
    // Said out loud where a developer will see it.
    expect(preview.errors).toHaveLength(GA_RESERVED_EVENTS.length);
    expect(preview.errors[0]).toContain('page_view');

    const live = inBrowser('www.mybusby.com', LIVE_ON, () => {
      for (const name of GA_RESERVED_EVENTS) google(name);
    });
    expect(live.gtag).toEqual([]);
    // And silently for customers.
    expect(live.errors).toEqual([]);
  });

  test('tells the debug list about every event, sent or skipped', () => {
    const heard: SentEvent[] = [];
    const stop = subscribe((e) => heard.push(e));
    // A listener that breaks must not stop an event.
    const stopBroken = subscribe(() => {
      throw new Error('broken listener');
    });
    try {
      inBrowser('www.mybusby.com', LIVE_ON, () => google('add_to_cart', { value: 1 }));
      inBrowser('www.mybusby.com', { live: true, optedOut: true }, () => meta('AddToCart', { value: 1 }, { eventId: 'cart-1' }));
      inBrowser('localhost', undefined, () => google('page_view'));
    } finally {
      stop();
      stopBroken();
    }
    inBrowser('localhost', undefined, () => google('view_cart'));
    expect(heard.map(({ dest, name, params }) => ({ dest, name, params }))).toEqual([
      { dest: 'google', name: 'add_to_cart', params: { value: 1 } },
      { dest: 'skipped', name: 'AddToCart', params: { value: 1, eventID: 'cart-1' } },
    ]);
    expect(Math.abs(Date.now() - heard[0].at)).toBeLessThan(5000);

    // The list keeps the latest 50 for a panel that opens late.
    inBrowser('localhost', undefined, () => {
      for (let i = 0; i < 60; i++) google('view_cart', { i });
    });
    const recent = recentEvents();
    expect(recent).toHaveLength(50);
    expect(recent[49].params).toEqual({ i: 59 });
    expect(recent[0].params).toEqual({ i: 10 });
  });

  test('does nothing where there is no browser', () => {
    expect(() => {
      google('view_item', {});
      meta('ViewContent', {});
      googleUserData({ a: 1 });
    }).not.toThrow();
  });

  test('makes ids the server accepts, with or without the browser\'s own generator', () => {
    const shape = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(uuid()).toMatch(shape);

    // Older phones, and pages not on https, have no randomUUID. Some have no crypto at all.
    const real = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    try {
      for (const stand of [{ getRandomValues: (b: Uint8Array) => b.fill(0xff) }, undefined]) {
        Object.defineProperty(globalThis, 'crypto', { configurable: true, value: stand });
        expect(uuid()).toMatch(shape);
        expect(newEventId('cart')).toMatch(EVENT_ID_RE);
      }
      expect(new Set(Array.from({ length: 200 }, uuid)).size).toBe(200);
    } finally {
      if (real) Object.defineProperty(globalThis, 'crypto', real);
    }
    expect(newEventId('view')).toMatch(/^view-[0-9a-f-]{36}$/);
  });

  test('keeps only the path of an address', () => {
    expect(pathOnly('https://www.mybusby.com/appointment/confirmed?eid=booking-1&email=a@b.co#top')).toBe('/appointment/confirmed');
    expect(pathOnly('/products/dream?size=queen')).toBe('/products/dream');
    expect(pathOnly('/' + 'a'.repeat(300))).toHaveLength(200);
    for (const bad of ['', undefined, 42, null]) expect(pathOnly(bad)).toBeUndefined();
  });

  test('counts a thing once per browser, and still counts when storage is blocked', () => {
    const store = new Map<string, string>();
    const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const stand = (get: () => unknown) => Object.defineProperty(globalThis, 'localStorage', { configurable: true, get });
    try {
      stand(() => ({ getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }));
      expect(firstTime('order-1')).toBe(true);
      expect(firstTime('order-1')).toBe(false);
      expect(firstTime('order-2')).toBe(true);
      expect([...store.keys()]).toEqual(['bb_done_order-1', 'bb_done_order-2']);

      // A browser that refuses storage: better to count twice than to lose the sale.
      stand(() => {
        throw new Error('blocked');
      });
      expect(firstTime('order-3')).toBe(true);
      expect(firstTime('order-3')).toBe(true);
    } finally {
      if (real) Object.defineProperty(globalThis, 'localStorage', real);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });
});
