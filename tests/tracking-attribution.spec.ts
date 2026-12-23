import type { Page } from '@playwright/test';
import { clickIds, CLICK_ID_KEYS, sanitizeAttribution, type Attribution, type Touch } from '../lib/attribution';
import { describeAttribution } from '../lib/attribution-describe';
import { channelGroup, channelLabel } from '../lib/channels';
import { test, expect, LIVE, LOCAL, withGpc } from './helpers';

/**
 * Where a visitor came from, as the browser remembers it (lib/attribution.ts).
 *
 * Each test arrives the way a real visitor would (a tagged link, a referrer, a
 * return from a payment page) and reads what the browser stored: the first
 * arrival, the latest one, and the path between them.
 *
 * Run with: npm run build && npm run test:tracking
 */

test.use({ timezoneId: 'America/Chicago' });

const DAY = 24 * 60 * 60 * 1000;

const stored = (page: Page) =>
  page.evaluate(() => {
    const read = (key: string) => JSON.parse(localStorage.getItem(key) ?? 'null');
    return {
      first: read('bb_first_touch') as Record<string, unknown> | null,
      last: read('bb_last_touch') as Record<string, unknown> | null,
      path: (read('bb_touches') ?? []) as Record<string, unknown>[],
    };
  });

/**
 * Open a page and wait until its own code has started, which is when the arrival
 * is looked at. Next adds this element to the page at that moment.
 */
async function arrive(page: Page, url: string, referer?: string) {
  await page.goto(url, referer ? { referer } : undefined);
  await page.locator('next-route-announcer').waitFor({ state: 'attached' });
  return stored(page);
}

/** The last POST to /api/track on the live site: what a product view tells the server about the visitor. */
function watchTrack(page: Page): { attribution: () => Attribution | undefined; count: () => number } {
  const bodies: Array<{ attribution?: Attribution }> = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/track') bodies.push(r.postDataJSON());
  });
  return { attribution: () => bodies[0]?.attribution, count: () => bodies.length };
}

const PAID = '/terms?utm_source=google&utm_medium=cpc&utm_campaign=spring&gclid=GoogleClick1';

test('every ad tag and click id in the address is remembered', async ({ page }) => {
  const tags: Record<string, string> = {
    utm_source: 'facebook',
    utm_medium: 'paid_social',
    utm_campaign: 'spring-sale',
    utm_content: 'video-a',
    utm_term: 'firm mattress',
    utm_id: '120212345',
    utm_source_platform: 'meta',
    utm_creative_format: 'video',
    utm_marketing_tactic: 'prospecting',
    gad_source: '1',
    gad_campaignid: '2233',
    gclsrc: 'aw.ds',
    campaign_id: '111',
    adset_id: '222',
    ad_id: '333',
    placement: 'Instagram_Reels',
    site_source_name: 'ig',
  };
  for (const key of CLICK_ID_KEYS) tags[key] = `${key}-Value_1`;

  // Snapchat writes its click id as "ScCid".
  const { sccid, ...inAddress } = tags;
  const query = new URLSearchParams({ ...inAddress, ScCid: sccid, session_id: 'cs_live_secret', q: 'private' });
  const { first, last, path } = await arrive(page, `/terms?${query}`, 'https://l.instagram.com/?u=https%3A%2F%2Fmybusby.com&e=secret');

  expect(last).toMatchObject(tags);
  // Origin and path only: a referrer's query can hold what the visitor searched for.
  expect(last).toMatchObject({ referrer: 'https://l.instagram.com/', landing: '/terms' });
  expect(Date.now() - Date.parse(last!.at as string)).toBeLessThan(60_000);
  // Nothing else from the address is kept.
  expect(Object.keys(last!).sort()).toEqual([...Object.keys(tags), 'at', 'landing', 'referrer'].sort());
  expect(JSON.stringify(last)).not.toMatch(/secret|private/);

  // A first visit is the first arrival, the latest one, and the whole path.
  expect(first).toEqual(last);
  expect(path).toEqual([last]);

  // The server accepts every key the browser stores, unchanged.
  const cleaned = sanitizeAttribution({ first, last, path })!;
  expect(cleaned.last).toEqual(last);
  expect(Object.keys(clickIds(cleaned)).sort()).toEqual([...CLICK_ID_KEYS].sort());
});

test('a click id that is too long is dropped, never cut', async ({ page }) => {
  const whole = 'A'.repeat(500);
  const { last } = await arrive(page, `/terms?gclid=${'B'.repeat(501)}&fbclid=${whole}&utm_campaign=${'c'.repeat(300)}`);
  expect(last).not.toHaveProperty('gclid');
  expect(last!.fbclid).toBe(whole);
  // An ordinary tag is only a label, so a long one is shortened.
  expect(last!.utm_campaign).toBe('c'.repeat(200));
});

test('the path grows with each arrival and keeps the latest 20', async ({ page }) => {
  for (let i = 1; i <= 22; i++) {
    const now = await arrive(page, `/terms?utm_source=newsletter&utm_medium=email&utm_campaign=issue-${i}`);
    expect(now.last).toMatchObject({ utm_campaign: `issue-${i}` });
    expect(now.path).toHaveLength(Math.min(i, 20));
  }
  const { first, last, path } = await stored(page);
  expect(path.map((t) => t.utm_campaign)).toEqual(Array.from({ length: 20 }, (_, i) => `issue-${i + 3}`));
  // The first arrival is kept apart, so it survives the oldest ones dropping off.
  expect(first).toMatchObject({ utm_campaign: 'issue-1' });
  expect(last).toEqual(path[19]);
});

test('a visit with no tags and no referrer changes nothing', async ({ page }) => {
  const before = await arrive(page, PAID);
  expect(before.path).toHaveLength(1);
  expect(await arrive(page, '/faq')).toEqual(before);
});

test('arriving twice is two arrivals, but a reload or the back button is not', async ({ page }) => {
  await arrive(page, PAID);
  expect((await arrive(page, PAID)).path).toHaveLength(2);

  await page.reload();
  await page.locator('next-route-announcer').waitFor({ state: 'attached' });
  expect((await stored(page)).path).toHaveLength(2);

  await arrive(page, '/faq');
  await page.goBack();
  await expect(page).toHaveURL(/utm_campaign=spring/);
  await page.locator('next-route-announcer').waitFor({ state: 'attached' });
  expect((await stored(page)).path).toHaveLength(2);
});

for (const referer of [
  'https://checkout.stripe.com/c/pay/cs_live_abc',
  'https://www.klarna.com/us/payments/',
  'https://portal.afterpay.com/en-US/checkout',
  'https://www.paypal.com/checkoutnow',
  'https://cash.app/pay',
]) {
  test(`coming back from ${new URL(referer).hostname} is not an arrival`, async ({ page }) => {
    const before = await arrive(page, PAID);
    expect(await arrive(page, '/checkout/cancel', referer)).toEqual(before);
  });
}

test('a referrer from another site is an arrival', async ({ page }) => {
  await arrive(page, PAID);
  const { first, last, path } = await arrive(page, '/faq', 'https://www.google.com/search?q=mattress+for+back+pain');
  expect(path).toHaveLength(2);
  expect(last).toEqual({ referrer: 'https://www.google.com/search', landing: '/faq', at: expect.any(String) });
  expect(path[1]).toEqual(last);
  expect(first).toMatchObject({ gclid: 'GoogleClick1' });
});

test('a tagged link on our own pages does not replace the ad that brought the visitor', async ({ page }) => {
  const before = await arrive(page, PAID);
  // The Instagram bio page tags its buttons; the visitor is already on the site.
  const after = await arrive(page, '/appointment?utm_source=instagram&utm_medium=social&utm_campaign=bio', LOCAL + '/linkinbio');
  expect(after).toEqual(before);
});

test('a tagged link on our own pages names the source of a visit that had none', async ({ page }) => {
  // Arrived with nothing to go on: an app that sends no referrer.
  const direct = await arrive(page, '/linkinbio');
  expect(direct.last).toBeNull();
  expect(direct.path).toEqual([]);
  expect(direct.first).toEqual({ landing: '/linkinbio', at: expect.any(String) });

  const { last, path } = await arrive(page, '/appointment?utm_source=instagram&utm_medium=social&utm_campaign=bio', LOCAL + '/linkinbio');
  expect(last).toMatchObject({ utm_source: 'instagram', utm_campaign: 'bio', landing: '/appointment' });
  // Our own page is not a referrer.
  expect(last).not.toHaveProperty('referrer');
  expect(path).toEqual([last]);
});

test('a tagged link on our own pages fills in an arrival that only half says where it came from', async ({ page }) => {
  await arrive(page, '/terms');
  const at = new Date(Date.now() - 2 * DAY).toISOString();
  await page.evaluate((touch) => {
    localStorage.setItem('bb_last_touch', JSON.stringify(touch));
    localStorage.setItem('bb_touches', JSON.stringify([touch]));
  }, { utm_campaign: 'spring', landing: '/studio', at });

  const after = await arrive(page, '/appointment?utm_source=instagram&utm_medium=social&utm_campaign=bio&fbclid=NotKept', LOCAL + '/linkinbio');
  // The tags are added to the arrival that was there. It keeps its own page and time.
  const filled = { utm_source: 'instagram', utm_medium: 'social', utm_campaign: 'bio', landing: '/studio', at };
  expect(after.last).toEqual(filled);
  expect(after.path).toEqual([filled]);
});

test('a tagged link on our own pages does not rename a Google ad that an opted-out browser kept without its click id', async ({ page, context }) => {
  await withGpc(context);
  // Google's own tagging and nothing of ours, from an app that sends no referrer.
  // The click id is not kept. The two marks Google Ads adds, and the kind of id it was, say "an ad".
  const ad = await arrive(page, '/terms?gad_source=1&gad_campaignid=2233&gclid=GoogleClick1');
  expect(ad.last).toEqual({ gad_source: '1', gad_campaignid: '2233', click_kinds: 'gclid', landing: '/terms', at: expect.any(String) });
  expect(ad.path).toEqual([ad.last]);

  const after = await arrive(page, '/appointment?utm_source=instagram&utm_medium=social&utm_campaign=bio', LOCAL + '/linkinbio');
  expect(after).toEqual(ad);
});

test('an ad known only by its click id is still an ad in an opted-out browser', async ({ page, context }) => {
  await withGpc(context);
  // A TikTok ad whose link carries no tags, opened in an app that sends no
  // referrer: the click id is all the address says. The id itself is not kept.
  // That it was TikTok's kind of id is, or this would be no arrival at all and
  // the booking would be put down to a typed address.
  const ad = await arrive(page, '/terms?ttclid=TikTokClick9');
  const kept = { click_kinds: 'ttclid', landing: '/terms', at: expect.any(String) };
  expect(ad.last).toEqual(kept);
  expect(ad.first).toEqual(kept);
  expect(ad.path).toEqual([kept]);
  expect(JSON.stringify(ad)).not.toContain('TikTokClick9');

  // It is an ad, so a tagged link on our own pages does not get to rename it.
  const after = await arrive(page, '/appointment?utm_source=instagram&utm_medium=social&utm_campaign=bio', LOCAL + '/linkinbio');
  expect(after).toEqual(ad);

  // The server takes what this browser sends, and reads an ad from it without any id to pass on.
  const cleaned = sanitizeAttribution(after)!;
  expect(cleaned.last).toEqual({ click_kinds: 'ttclid', landing: '/terms', at: after.last!.at });
  expect(clickIds(cleaned)).toEqual({});
});

// Instagram adds Meta's click id to the link in our profile, as it does to an
// ad's. That link lands on the bio page, whose buttons are tagged.
const BIO_BUTTON = '/appointment?utm_source=instagram&utm_medium=social&utm_campaign=bio';

for (const [who, optedOut] of [['a visitor', false], ['an opted-out visitor', true]] as const) {
  test(`${who} from the link in our Instagram profile is named by the bio page's own button, not left as an untagged link`, async ({ page, context }) => {
    if (optedOut) await withGpc(context);
    const before = await arrive(page, '/linkinbio?fbclid=BioLinkClick1', 'https://l.instagram.com/');
    // The click id, or for an opted-out visitor only its kind, the app it came from, and nothing else.
    const metaId = optedOut ? { click_kinds: 'fbclid' } : { fbclid: 'BioLinkClick1' };
    const arrival = { ...metaId, referrer: 'https://l.instagram.com/', landing: '/linkinbio', at: expect.any(String) };
    expect(before.last).toEqual(arrival);
    expect(before.path).toEqual([arrival]);

    // The button says what the click id cannot: this was our own profile, not an ad.
    const after = await arrive(page, BIO_BUTTON, LOCAL + '/linkinbio');
    const named = { ...before.last, utm_source: 'instagram', utm_medium: 'social', utm_campaign: 'bio' };
    expect(after.last).toEqual(named);
    // Still one arrival, with its own page and time. Our own page is not a new one.
    expect(after.path).toEqual([named]);
    expect(after.first).toEqual(before.first);
    if (optedOut) expect(JSON.stringify(after)).not.toContain('BioLinkClick1');

    // What a booking form then sends: the team email and the saved note name the visit as the saved record does,
    // although the first arrival still says nothing of the button.
    const sent = sanitizeAttribution(after)!;
    expect([channelLabel(sent.last!), channelGroup(sent.last!)]).toEqual(['Instagram (not an ad)', 'Organic Social']);
    expect(describeAttribution(sent)!.oneLine).toMatch(/^Instagram \(not an ad\) \(campaign "bio", landed on \/linkinbio, [A-Z][a-z]{2} \d+\)$/);
  });
}

test('a tagged link on our own pages does not rename a Meta ad, tagged or known by the ids of the ad', async ({ page }) => {
  // The same click id on a link that says it is an ad. Each is opened in a
  // browser that remembers nothing yet, so it is the latest arrival.
  const ads = [
    '/terms?fbclid=MetaAdClick1&utm_medium=paid_social',
    '/terms?fbclid=MetaAdClick2&campaign_id=120212345&adset_id=120298765&ad_id=120255555',
    '/terms?fbclid=MetaAdClick3&utm_id=120212345',
  ];
  for (const address of ads) {
    await arrive(page, '/terms');
    await page.evaluate(() => localStorage.clear());
    const ad = await arrive(page, address, 'https://l.instagram.com/');
    expect(ad.last, address).toMatchObject({ fbclid: expect.stringContaining('MetaAdClick'), landing: '/terms' });
    const after = await arrive(page, BIO_BUTTON, LOCAL + '/linkinbio');
    expect(after, address).toEqual(ad);
  }
  // Nor a link that some other tag or click id already names.
  for (const address of ['/terms?fbclid=Shared1&utm_source=newsletter&utm_medium=email', '/terms?fbclid=Shared2&gclid=GoogleClick2', '/terms?fbclid=Shared3&gad_source=1']) {
    await arrive(page, '/terms');
    await page.evaluate(() => localStorage.clear());
    const linked = await arrive(page, address);
    const after = await arrive(page, BIO_BUTTON, LOCAL + '/linkinbio');
    expect(after, address).toEqual(linked);
  }
});

test('our own emails and printed pieces join the path but never take the credit', async ({ page }) => {
  const before = await arrive(page, PAID);
  const { first, last, path } = await arrive(page, '/appointment?utm_source=busby&utm_medium=email&utm_campaign=booking-reminder');
  expect(path).toHaveLength(2);
  expect(last).toEqual(before.last);
  expect(first).toEqual(before.first);
  expect(path[1]).toEqual({
    utm_source: 'busby',
    utm_medium: 'email',
    utm_campaign: 'booking-reminder',
    landing: '/appointment',
    at: expect.any(String),
    owned: true,
  });

  // A later ad still becomes the latest arrival.
  const later = await arrive(page, '/terms?utm_source=facebook&utm_medium=paid_social&fbclid=MetaClick2');
  expect(later.last).toMatchObject({ fbclid: 'MetaClick2' });
  const all = sanitizeAttribution(later)!;
  expect(all.path!.map((t: Touch) => Boolean(t.owned))).toEqual([false, true, false]);
  // The latest click id of each platform, across the whole path.
  expect(clickIds(all)).toEqual({ gclid: 'GoogleClick1', fbclid: 'MetaClick2' });
});

test('an arrival older than 90 days is forgotten and never sent', async ({ page }) => {
  const old = new Date(Date.now() - 91 * DAY).toISOString();
  const recent = new Date(Date.now() - 89 * DAY).toISOString();
  await page.addInitScript(
    ({ old, recent }) => {
      const stale = { utm_source: 'google', utm_medium: 'cpc', gclid: 'OldClick', landing: '/', at: old };
      const kept = { utm_source: 'bing', utm_medium: 'cpc', msclkid: 'RecentClick', landing: '/studio', at: recent };
      localStorage.setItem('bb_first_touch', JSON.stringify(stale));
      localStorage.setItem('bb_last_touch', JSON.stringify(stale));
      localStorage.setItem('bb_touches', JSON.stringify([stale, kept]));
    },
    { old, recent }
  );
  const track = watchTrack(page);
  await page.goto(LIVE + '/products/dream');
  await expect.poll(track.count).toBe(1);

  // What the server is told: no stale "last", a fresh "first", and a path without the old arrival.
  const sent = track.attribution()!;
  expect(sent).not.toHaveProperty('last');
  expect(sent.first).toEqual({ landing: '/products/dream', at: expect.any(String) });
  expect(sent.path).toEqual([expect.objectContaining({ msclkid: 'RecentClick' })]);
  expect(JSON.stringify(sent)).not.toContain('OldClick');
});

test('an arrival older than 90 days is removed from the browser', async ({ page }) => {
  await arrive(page, '/terms');
  const old = new Date(Date.now() - 91 * DAY).toISOString();
  await page.evaluate((at) => {
    const stale = { utm_source: 'google', gclid: 'OldClick', landing: '/', at };
    for (const key of ['bb_first_touch', 'bb_last_touch']) localStorage.setItem(key, JSON.stringify(stale));
    localStorage.setItem('bb_touches', JSON.stringify([stale]));
  }, old);
  const { first, last, path } = await arrive(page, '/faq');
  expect(last).toBeNull();
  expect(first).toEqual({ landing: '/faq', at: expect.any(String) });
  expect(path).toEqual([]);
});

test('an arrival dated in the future is not trusted', async ({ page }) => {
  await arrive(page, '/terms');
  // Stored while the device's clock was set far ahead. Trusted, it would be kept until that date and 90 days more.
  const farAhead = { utm_source: 'google', gclid: 'FutureClick', landing: '/', at: new Date(Date.now() + 400 * DAY).toISOString() };
  // A clock that is a few hours off (a wrong time zone) is ordinary, and is not thrown away.
  const hoursAhead = { utm_source: 'bing', msclkid: 'RecentClick', landing: '/studio', at: new Date(Date.now() + DAY / 2).toISOString() };
  await page.evaluate(
    ({ farAhead, hoursAhead }) => {
      for (const key of ['bb_first_touch', 'bb_last_touch']) localStorage.setItem(key, JSON.stringify(farAhead));
      localStorage.setItem('bb_touches', JSON.stringify([farAhead, hoursAhead]));
    },
    { farAhead, hoursAhead }
  );
  const { first, last, path } = await arrive(page, '/faq');
  expect(last).toBeNull();
  expect(first).toEqual({ landing: '/faq', at: expect.any(String) });
  expect(path).toEqual([hoursAhead]);
});

test('a browser that was here before the path was kept starts it from what it has', async ({ page }) => {
  await arrive(page, '/terms');
  const first = { utm_source: 'google', utm_medium: 'cpc', gclid: 'G1', landing: '/', at: new Date(Date.now() - 10 * DAY).toISOString() };
  const last = { utm_source: 'facebook', fbclid: 'F1', landing: '/studio', at: new Date(Date.now() - 3 * DAY).toISOString() };
  await page.evaluate(
    ({ first, last }) => {
      localStorage.setItem('bb_first_touch', JSON.stringify(first));
      localStorage.setItem('bb_last_touch', JSON.stringify(last));
      localStorage.removeItem('bb_touches');
    },
    { first, last }
  );
  expect((await arrive(page, '/faq')).path).toEqual([first, last]);
});

test('a product view on the landing page already carries the ad that brought the visitor', async ({ page }) => {
  // The page reports its view as it starts. The arrival must be recorded before that, not after.
  const track = watchTrack(page);
  await page.goto(LIVE + '/products/dream?utm_source=instagram&utm_medium=paid_social&fbclid=LandingClick');
  await expect.poll(track.count).toBe(1);
  const expected = { utm_source: 'instagram', fbclid: 'LandingClick', landing: '/products/dream' };
  expect(track.attribution()).toMatchObject({ first: expected, last: expected, path: [expected] });
});

test('opting out forgets the click ids in every stored arrival', async ({ page }) => {
  await arrive(page, PAID);
  expect((await arrive(page, '/terms?utm_source=facebook&utm_medium=paid_social&fbclid=MetaClick2&ScCid=SnapClick3')).path).toHaveLength(2);

  const reloaded = page.waitForEvent('load');
  await page.getByRole('contentinfo').getByRole('button', { name: 'Your privacy choices' }).click();
  await page.getByRole('switch', { name: 'Share my activity with Google and Meta' }).click();
  await reloaded;
  // The page comes back on the same tagged address. That must not bring the click ids back.
  await page.locator('next-route-announcer').waitFor({ state: 'attached' });

  const { first, last, path } = await stored(page);
  const everything = JSON.stringify([first, last, path]);
  expect(everything).not.toMatch(/GoogleClick1|MetaClick2|SnapClick3/);
  // Where the visitor came from is still known, just not which click it was.
  expect(first).toMatchObject({ utm_source: 'google', utm_campaign: 'spring' });
  expect(last).toMatchObject({ utm_source: 'facebook' });
  expect(path).toHaveLength(2);
  // Each arrival says which kinds of click id it had. A name, never a value.
  expect([first!.click_kinds, last!.click_kinds]).toEqual(['gclid', 'fbclid sccid']);
  expect(path.map((t) => t.click_kinds)).toEqual(['gclid', 'fbclid sccid']);
  for (const touch of [first!, last!, ...path]) for (const key of CLICK_ID_KEYS) expect(touch).not.toHaveProperty(key);
});

for (const who of ['sends Global Privacy Control', 'used the switch'] as const) {
  test(`a browser that ${who} keeps which ad it was, but never which click`, async ({ page, context }) => {
    if (who === 'used the switch') await context.addCookies([{ name: 'bb_optout', value: '1', url: LOCAL }]);
    else await withGpc(context);

    const tagged = await arrive(
      page,
      '/terms?utm_source=google&utm_medium=cpc&utm_campaign=spring&gad_source=1&gad_campaignid=2233&gclid=GoogleClick1&fbclid=MetaClick2&ScCid=SnapClick3',
      'https://www.google.com/search?q=mattress'
    );
    expect(await page.evaluate(() => window.__bb?.optedOut)).toBe(true);
    const kept = {
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'spring',
      gad_source: '1',
      gad_campaignid: '2233',
      // Which kinds of click id the address carried, in place of the ids.
      click_kinds: 'gclid fbclid sccid',
      referrer: 'https://www.google.com/search',
      landing: '/terms',
      at: expect.any(String),
    };
    // toEqual, not toMatchObject: no click id may be there under any name.
    expect(tagged.last).toEqual(kept);
    expect(tagged.first).toEqual(kept);
    expect(tagged.path).toEqual([kept]);

    // A click id and nothing else is still an ad that brought the visitor. Its
    // kind is all that is kept of it.
    const after = await arrive(page, '/faq?gclid=GoogleClick4');
    const adOnly = { click_kinds: 'gclid', landing: '/faq', at: expect.any(String) };
    expect(after.first).toEqual(tagged.first);
    expect(after.last).toEqual(adOnly);
    expect(after.path).toEqual([kept, adOnly]);
    expect(JSON.stringify(after)).not.toMatch(/Click\d/);
  });
}
