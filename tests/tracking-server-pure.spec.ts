import type { Attribution, Touch } from '../lib/attribution';
import { creditPath } from '../lib/attribution-models';
import {
  CHANNEL_GROUPS,
  channelGroup,
  channelLabel,
  isDirect,
  isOwned,
  isPaymentReferrer,
  standsBack,
  type ChannelGroup,
} from '../lib/channels';
import {
  contextFrom,
  contextRowFrom,
  creditedArrival,
  deviceClass,
  fbcFrom,
  gclidFromGclAw,
  hostIsLive,
  isBotUserAgent,
  isConsentCountry,
  isSameOrigin,
  originAndPath,
  pagePath,
  parseCookies,
  regionFrom,
  type RequestFacts,
} from '../lib/request-shapes';
import { machineWord, sendOutcome } from '../lib/send-shapes';
import {
  GA_MAX_AGE_MS,
  META_STORE_MAX_AGE_MS,
  gaEventBody,
  metaErrorCode,
  metaEventBody,
  metaEventTooOld,
  syntheticClientId,
} from '../lib/server-event-shapes';
import { SEARCH_SOURCES, SHOPPING_SOURCES, SOCIAL_SOURCES, VIDEO_SOURCES } from '../lib/source-categories';
import {
  CLICK_ID_KEYS,
  CONSENT_COUNTRIES,
  INTERNAL_MAX_AGE_SEC,
  PAYMENT_HOSTS,
  UTM_VOCAB,
} from '../lib/tracking-config';
import { test, expect, LOCAL } from './helpers';

/**
 * Checks the server's reading of a request and its naming of where a visitor
 * came from, with plain values: no browser page and no database. Then the admin
 * gate, through real requests to the test server.
 *
 * Run with: npm run build && npm run test:tracking
 */

// ── Reading a request (lib/request-shapes.ts) ───────────────────────────────

const UA = {
  iphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  instagramOnIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21F90 Instagram 338.0.0.31.103',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
  androidPhone:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  androidTablet:
    'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  firefoxAndroidPhone: 'Mozilla/5.0 (Android 14; Mobile; rv:127.0) Gecko/127.0 Firefox/127.0',
  firefoxAndroidTablet: 'Mozilla/5.0 (Android 13; Tablet; rv:127.0) Gecko/127.0 Firefox/127.0',
  kindle:
    'Mozilla/5.0 (Linux; Android 9; KFMAWI) AppleWebKit/537.36 (KHTML, like Gecko) Silk/108.4.1 like Chrome/108.0.5359.220 Safari/537.36',
  windows:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  googlebot: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  testBrowser:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/126.0.0.0 Safari/537.36',
};

test.describe('reading a request', () => {
  test('cookies', () => {
    expect(parseCookies('_ga=GA1.1.123.456; bb_optout=1;  _fbp = fb.1.1700000000000.42 ')).toEqual({
      _ga: 'GA1.1.123.456',
      bb_optout: '1',
      _fbp: 'fb.1.1700000000000.42',
    });
    // A value may hold "=" and percent-encoding. Broken encoding is kept as sent.
    expect(parseCookies('a=b=c; city=Elmhurst%2C%20IL; odd=100%')).toEqual({ a: 'b=c', city: 'Elmhurst, IL', odd: '100%' });
    // Sent twice: the first one counts.
    expect(parseCookies('bb_internal=1; bb_internal=0').bb_internal).toBe('1');
    // Parts that are not cookies are skipped.
    expect(parseCookies('junk; =nameless; ok=1;;')).toEqual({ ok: '1' });
    for (const none of [null, undefined, '']) expect(parseCookies(none)).toEqual({});
    // A cookie named like something built into every object is still just a cookie.
    const odd = parseCookies('__proto__=x; constructor=y');
    expect(odd.constructor).toBe('y');
    expect(parseCookies('a=1').constructor).toBeUndefined();
    expect(parseCookies('a=1').toString).toBeUndefined();
  });

  test('phone, tablet or desktop', () => {
    const cases: Array<[keyof typeof UA | 'empty', 'phone' | 'tablet' | 'desktop']> = [
      ['iphone', 'phone'],
      ['instagramOnIphone', 'phone'],
      ['ipad', 'tablet'],
      ['androidPhone', 'phone'],
      ['androidTablet', 'tablet'],
      ['firefoxAndroidPhone', 'phone'],
      ['firefoxAndroidTablet', 'tablet'],
      ['kindle', 'tablet'],
      ['windows', 'desktop'],
      ['mac', 'desktop'],
      ['empty', 'desktop'],
    ];
    for (const [name, device] of cases) expect(deviceClass(name === 'empty' ? '' : UA[name]), name).toBe(device);
    expect(deviceClass(null)).toBe('desktop');
    expect(deviceClass(undefined)).toBe('desktop');
  });

  test('the state, as "country-state"', () => {
    expect(regionFrom('US', 'IL')).toBe('US-IL');
    expect(regionFrom('us', ' il ')).toBe('US-IL');
    expect(regionFrom('GB', 'ENG')).toBe('GB-ENG');
    expect(regionFrom('FR', '75')).toBe('FR-75');
    // Both parts, and both shaped like codes, or nothing.
    const bad: Array<[string | null | undefined, string | null | undefined]> = [
      ['US', null],
      [null, 'IL'],
      ['', ''],
      ['USA', 'IL'],
      ['U1', 'IL'],
      ['US', 'ILLINOIS'],
      ['US', 'I-L'],
      ['US', "IL'; drop"],
      [undefined, undefined],
    ];
    for (const [country, region] of bad) expect(regionFrom(country, region), `${country}/${region}`).toBeUndefined();
  });

  test('countries where a visitor must be asked first', () => {
    for (const code of CONSENT_COUNTRIES) expect(isConsentCountry(code), code).toBe(true);
    for (const code of ['de', ' FR ', 'gb', 'Ch']) expect(isConsentCountry(code), code).toBe(true);
    for (const code of ['US', 'CA', 'MX', 'AU', 'JP', 'BR', 'XX', '', null, undefined]) {
      expect(isConsentCountry(code), String(code)).toBe(false);
    }
  });

  test('robots, and requests that name no browser', () => {
    for (const ua of [UA.googlebot, UA.testBrowser, 'curl/8 uptime-preview', 'AhrefsBot/7.0', 'Bytespider', '', '   ', null, undefined]) {
      expect(isBotUserAgent(ua), String(ua)).toBe(true);
    }
    for (const ua of [UA.iphone, UA.instagramOnIphone, UA.androidTablet, UA.windows, UA.mac]) {
      expect(isBotUserAgent(ua), ua).toBe(false);
    }
  });

  test('the page a request came from, never with its query string', () => {
    const referer = 'https://www.mybusby.com/sale-booking?utm_source=google&email=pat%40example.com#form';
    expect(pagePath(referer)).toBe('/sale-booking');
    expect(originAndPath(referer)).toBe('https://www.mybusby.com/sale-booking');
    expect(pagePath('https://www.mybusby.com')).toBe('/');
    expect(originAndPath('http://localhost:3000/cart?x=1')).toBe('http://localhost:3000/cart');

    // Only a page on this site counts as "the page".
    expect(pagePath(referer, 'www.mybusby.com')).toBe('/sale-booking');
    expect(pagePath(referer, 'WWW.MYBUSBY.COM')).toBe('/sale-booking');
    expect(pagePath('https://evil.example/appointment', 'www.mybusby.com')).toBeUndefined();
    expect(pagePath('http://localhost:3000/cart', 'localhost:3000')).toBe('/cart');
    expect(pagePath('http://localhost:3001/cart', 'localhost:3000')).toBeUndefined();

    for (const bad of [null, undefined, '', 'not a url', '/just/a/path', 'javascript:alert(1)', 'android-app://com.google.android.gm/']) {
      expect(pagePath(bad), String(bad)).toBeUndefined();
      expect(originAndPath(bad), String(bad)).toBeUndefined();
    }
    expect(pagePath(`https://www.mybusby.com/${'a'.repeat(500)}`)).toHaveLength(200);
  });

  test("Google's click id from its own cookie: the plain form or nothing", () => {
    expect(gclidFromGclAw('GCL.1733400000.Cj0KCQiA-abc_123')).toBe('Cj0KCQiA-abc_123');
    expect(gclidFromGclAw(' GCL.1733400000.EAIaIQobChMI ')).toBe('EAIaIQobChMI');
    // The id is handed back exactly as stored: its case matters.
    expect(gclidFromGclAw('GCL.1.aBcD')).toBe('aBcD');
    expect(gclidFromGclAw(`GCL.1733400000.${'a'.repeat(500)}`)).toHaveLength(500);

    const refused = [
      null,
      undefined,
      '',
      'GCL.1733400000',
      'GCL.1733400000.',
      'GCL..Cj0KCQiA',
      'GCL.soon.Cj0KCQiA',
      'gcl.1733400000.Cj0KCQiA',
      'GCL.1733400000.Cj0KCQiA.extra',
      'GCL.1733400000.Cj0 KCQiA',
      'GCL.1733400000.Cj0%2FKCQiA',
      'GCL.1733400000.Cj0KCQiA;x',
      // Other cookies and other forms of this one: never guessed at.
      '1.1.1234567890.1733400000',
      'GA1.1.1234567890.1733400000',
      'GCL.1733400000.Cj0KCQiA$1733500000',
      '2.1.k1$i1733400000$u12345',
      'Cj0KCQiA',
      `GCL.1733400000.${'a'.repeat(501)}`,
    ];
    for (const value of refused) expect(gclidFromGclAw(value), String(value)).toBeUndefined();
  });

  test("Meta's click cookie: passed on as it is, or rebuilt without touching the click id", () => {
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const clicked = '2026-12-10T10:00:00.000Z';
    const clickedMs = Date.parse(clicked);
    // Click ids are case sensitive and can carry any of these characters.
    const fbclids = [
      'IwAR2F4-dbP0l7Mn1IawQQGCINEz7PYXQvwjNwB_qa2ofrHyiLjcbCRxTDMgk',
      'IwZXh0bgNhZW0CMTAAAR0_aem_AbCdEf-GhIjKl',
      'PAAaZ.with.dots_and-dashes',
      'UPPERlowerMiXeD',
      ' leading-space-kept',
    ];
    for (const fbclid of fbclids) {
      const built = fbcFrom(undefined, fbclid, clicked, now);
      expect(built).toBe(`fb.1.${clickedMs}.${fbclid}`);
      // Whatever follows the third dot is the click id, letter for letter.
      expect(built!.split('.').slice(3).join('.')).toBe(fbclid);
    }

    // The pixel's own cookie wins and is not looked into: it can have more parts than four.
    for (const cookie of ['fb.1.1554763741205.IwAR2F4-dbP0l7Mn1', 'fb.2.1554763741205.AbCdEf.extra-part_Zz']) {
      expect(fbcFrom(cookie, 'other-click', clicked, now)).toBe(cookie);
      expect(fbcFrom(cookie, undefined, undefined, now)).toBe(cookie);
    }

    // No readable time for the click: now. A time in the future (a wrong clock): also now.
    expect(fbcFrom(undefined, 'AbC', undefined, now)).toBe(`fb.1.${now}.AbC`);
    expect(fbcFrom(undefined, 'AbC', 'yesterday-ish', now)).toBe(`fb.1.${now}.AbC`);
    expect(fbcFrom(undefined, 'AbC', '2031-01-01T00:00:00.000Z', now)).toBe(`fb.1.${now}.AbC`);

    // Something in the cookie's place that the pixel could not have written is not passed on.
    for (const junk of ['', 'hello', 'fb.1.1554763741205.has space', `fb.1.1.${'x'.repeat(700)}`]) {
      expect(fbcFrom(junk, 'AbC', clicked, now), junk.slice(0, 30)).toBe(`fb.1.${clickedMs}.AbC`);
      expect(fbcFrom(junk, undefined, clicked, now)).toBeUndefined();
    }
    expect(fbcFrom(null, null, null, now)).toBeUndefined();
    expect(fbcFrom(undefined, '', clicked, now)).toBeUndefined();
  });

  test('the real site, whatever the port', () => {
    for (const host of ['www.mybusby.com', 'mybusby.com', 'WWW.MyBusby.com', 'www.mybusby.com:443', 'www.mybusby.com:3121', ' mybusby.com ']) {
      expect(hostIsLive(host), host).toBe(true);
    }
    for (const host of [
      'busby-git-tracking-busby.vercel.app',
      'buzzbee.vercel.app',
      'localhost:3000',
      'staging.mybusby.com',
      'www.mybusby.com.evil.example',
      'evilmybusby.com',
      'mybusby.co',
      '',
      null,
      undefined,
    ]) {
      expect(hostIsLive(host), String(host)).toBe(false);
    }
  });

  test('whether one of our own pages sent the request', () => {
    const host = 'www.mybusby.com';
    expect(isSameOrigin({ secFetchSite: 'same-origin', host })).toBe(true);
    expect(isSameOrigin({ secFetchSite: 'Same-Origin', origin: 'https://www.mybusby.com', host })).toBe(true);
    for (const site of ['cross-site', 'same-site', 'none']) {
      // What the browser says outranks an Origin header.
      expect(isSameOrigin({ secFetchSite: site, origin: 'https://www.mybusby.com', host }), site).toBe(false);
    }
    // An older browser sends no Sec-Fetch-Site. It is believed, unless Origin names another site.
    expect(isSameOrigin({ host })).toBe(true);
    expect(isSameOrigin({ secFetchSite: null, origin: null, host })).toBe(true);
    expect(isSameOrigin({ origin: 'https://www.mybusby.com', host })).toBe(true);
    expect(isSameOrigin({ origin: 'http://localhost:3000', host: 'localhost:3000' })).toBe(true);
    expect(isSameOrigin({ origin: 'https://evil.example', host })).toBe(false);
    expect(isSameOrigin({ origin: 'https://mybusby.com', host })).toBe(false);
    expect(isSameOrigin({ origin: 'null', host })).toBe(false);
  });
});

// ── The visitor behind a request ────────────────────────────────────────────

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

const GOOGLE_AD: Touch = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'sale', utm_term: 'mattress store', gclid: 'Cj0-first_click', gad_campaignid: '2201', landing: '/sale-booking', at: '2026-12-01T10:00:00.000Z' };
const META_AD: Touch = { fbclid: 'IwAR-Mixed_Case', campaign_id: '120212345', adset_id: '120298765', ad_id: '120255555', referrer: 'https://l.instagram.com/', landing: '/', at: '2026-12-10T10:00:00.000Z' };
const DIRECT: Touch = { landing: '/appointment', at: '2026-12-15T10:00:00.000Z' };
const OWN_EMAIL: Touch = { utm_source: 'busby', utm_medium: 'email', utm_campaign: 'reminder', landing: '/appointment', at: '2026-12-16T10:00:00.000Z', owned: true };
const JOURNEY: Attribution = { first: GOOGLE_AD, last: META_AD, path: [GOOGLE_AD, META_AD, DIRECT, OWN_EMAIL] };

const IP = '203.0.113.77';

function facts(over: Partial<RequestFacts> = {}): RequestFacts {
  return {
    production: true,
    host: 'www.mybusby.com',
    ownOrigin: 'https://www.mybusby.com',
    cookie: '_ga=GA1.1.1234567890.1733400000; _fbp=fb.1.1766000000000.1116446470',
    userAgent: UA.iphone,
    secGpc: null,
    secFetchSite: 'same-origin',
    origin: 'https://www.mybusby.com',
    referer: 'https://www.mybusby.com/sale-booking?utm_source=google&gclid=Cj0-first_click',
    country: 'US',
    region: 'IL',
    ip: IP,
    ga: { clientId: '1234567890.1733400000', sessionId: '1766000000' },
    attribution: JOURNEY,
    nowMs: NOW,
    ...over,
  };
}

test.describe('the visitor behind a request', () => {
  test('a customer on the live site', () => {
    expect(contextFrom(facts())).toEqual({
      live: true,
      optedOut: false,
      internal: false,
      bot: false,
      sameOrigin: true,
      sendable: true,
      ga: { clientId: '1234567890.1733400000', sessionId: '1766000000' },
      meta: {
        fbp: 'fb.1.1766000000000.1116446470',
        // Rebuilt from the Meta click the site saw, with that click's own time.
        fbc: `fb.1.${Date.parse('2026-12-10T10:00:00.000Z')}.IwAR-Mixed_Case`,
        ip: IP,
        userAgent: UA.iphone,
      },
      device: 'phone',
      region: 'US-IL',
      page: '/sale-booking',
      pageUrl: 'https://www.mybusby.com/sale-booking',
      attribution: JOURNEY,
      // The Meta ad, not the bookmark visit or our own email that came after it.
      credited: META_AD,
      channel: 'Instagram ad',
      channelGroup: 'Paid Social',
      // The latest click id of each platform, across every arrival.
      clickIds: { gclid: 'Cj0-first_click', fbclid: 'IwAR-Mixed_Case' },
    });
  });

  test('only the live deployment under its real name is live', () => {
    const cases: Array<[Partial<RequestFacts>, boolean]> = [
      [{}, true],
      [{ host: 'mybusby.com' }, true],
      [{ host: 'WWW.MYBUSBY.COM:443' }, true],
      // A preview, even one opened under the real name (the tests do exactly that).
      [{ production: false }, false],
      [{ production: false, host: 'busby-git-x.vercel.app' }, false],
      // The live deployment, reached by its vercel.app address.
      [{ host: 'buzzbee.vercel.app' }, false],
      [{ host: 'localhost:3000' }, false],
    ];
    for (const [over, live] of cases) {
      const ctx = contextFrom(facts(over));
      expect(ctx.live, JSON.stringify(over)).toBe(live);
      expect(ctx.sendable, JSON.stringify(over)).toBe(live);
    }
  });

  test('staff, robots and opted-out visitors are never sendable', () => {
    const never: Array<[string, Partial<RequestFacts>, 'internal' | 'bot' | 'optedOut']> = [
      ['staff browser', { cookie: 'bb_internal=1; _ga=GA1.1.1.2' }, 'internal'],
      ['robot', { userAgent: UA.googlebot }, 'bot'],
      ['test browser', { userAgent: UA.testBrowser }, 'bot'],
      ['no browser name', { userAgent: null }, 'bot'],
      ['Global Privacy Control', { secGpc: '1' }, 'optedOut'],
      ['the opt-out cookie', { cookie: '_ga=GA1.1.1.2; bb_optout=1' }, 'optedOut'],
      ['a visitor in Germany', { country: 'DE', region: 'BE' }, 'optedOut'],
      ['a visitor in the UK', { country: 'GB', region: 'ENG' }, 'optedOut'],
    ];
    for (const [name, over, flag] of never) {
      const ctx = contextFrom(facts(over));
      expect(ctx[flag], name).toBe(true);
      expect(ctx.sendable, name).toBe(false);
      expect(ctx.live, name).toBe(true);
    }
    // Values that only look like the real thing change nothing.
    for (const over of [{ cookie: 'bb_internal=0; bb_optout=0' }, { cookie: 'bb_internal=yes; xbb_optout=1' }, { secGpc: '0' }, { country: 'CA' }]) {
      const ctx = contextFrom(facts(over));
      expect([ctx.internal, ctx.optedOut, ctx.sendable], JSON.stringify(over)).toEqual([false, false, true]);
    }
  });

  test('an opted-out visitor leaves no ids behind', () => {
    const cookie =
      '_ga=GA1.1.1234567890.1733400000; _fbp=fb.1.1766000000000.1116446470; _fbc=fb.1.1766000000001.IwAR-Mixed_Case; _gcl_aw=GCL.1733400000.Cj0-from_tag';
    // The last one is the page itself saying so: a device on a European time zone, connecting from elsewhere.
    for (const over of [{ secGpc: '1' }, { cookie: `${cookie}; bb_optout=1` }, { country: 'FR' }, { browserOptedOut: true }] as Array<Partial<RequestFacts>>) {
      const ctx = contextFrom(facts({ cookie, ...over }));
      expect(ctx.optedOut).toBe(true);
      expect(ctx.ga).toEqual({});
      expect(ctx.meta).toEqual({ optedOut: true });
      expect(ctx.clickIds).toEqual({});
      // Our own reading of where they came from stays: it names an ad, not a person.
      // It is read before the click ids are taken out, or this would say "(not an ad)".
      expect(ctx.channel).toBe('Instagram ad');
      expect(ctx.channelGroup).toBe('Paid Social');

      // The arrivals handed on to the routes hold no click id either, so nothing
      // a route does with them later can store or send one.
      const googleAd = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'sale', utm_term: 'mattress store', gad_campaignid: '2201', landing: '/sale-booking', at: '2026-12-01T10:00:00.000Z' };
      const metaAd = { campaign_id: '120212345', adset_id: '120298765', ad_id: '120255555', referrer: 'https://l.instagram.com/', landing: '/', at: '2026-12-10T10:00:00.000Z' };
      expect(ctx.credited).toEqual(metaAd);
      expect(ctx.attribution).toEqual({ first: googleAd, last: metaAd, path: [googleAd, metaAd, DIRECT, OWN_EMAIL] });
      const handedOn = JSON.stringify(ctx);
      for (const secret of ['Cj0-first_click', 'IwAR-Mixed_Case', 'Cj0-from_tag', '1234567890.1733400000', '1116446470', IP, 'iPhone']) {
        expect(handedOn, secret).not.toContain(secret);
      }

      const row = contextRowFrom('booking', '4101', ctx, { eventId: 'booking-1', valueCents: 15000 });
      expect(row).toMatchObject({ opted_out: true, ga_client_id: null, ga_session_id: null, fbp: null, fbc: null, click_ids: {} });
      const saved = JSON.stringify(row);
      for (const secret of ['Cj0-first_click', 'IwAR-Mixed_Case', 'Cj0-from_tag', '1234567890.1733400000', '1116446470', IP, 'iPhone']) {
        expect(saved, secret).not.toContain(secret);
      }
      // The arrivals are kept, each without its click id.
      expect(row.touches).toEqual([
        { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'sale', utm_term: 'mattress store', gad_campaignid: '2201', landing: '/sale-booking', at: '2026-12-01T10:00:00.000Z' },
        { campaign_id: '120212345', adset_id: '120298765', ad_id: '120255555', referrer: 'https://l.instagram.com/', landing: '/', at: '2026-12-10T10:00:00.000Z' },
        DIRECT,
        OWN_EMAIL,
      ]);
    }
  });

  test('the credited arrival is the latest that was not direct and not our own', () => {
    expect(creditedArrival(JOURNEY)).toEqual(META_AD);
    expect(creditedArrival({ first: GOOGLE_AD, last: GOOGLE_AD, path: [GOOGLE_AD, DIRECT, OWN_EMAIL, DIRECT] })).toEqual(GOOGLE_AD);
    // Nothing but direct visits and our own links: the last of them, which is
    // also where a report by "the last ad or link" puts the credit.
    expect(creditedArrival({ first: DIRECT, path: [DIRECT, OWN_EMAIL] })).toEqual(OWN_EMAIL);
    expect(creditedArrival({ path: [OWN_EMAIL, DIRECT] })).toEqual(DIRECT);
    expect(creditedArrival({ path: [DIRECT, OWN_EMAIL] })).toEqual(OWN_EMAIL);
    // The list is believed before the two arrivals sent beside it.
    expect(creditedArrival({ first: DIRECT, last: OWN_EMAIL, path: [DIRECT] })).toEqual(DIRECT);
    // A page opened before the list was kept sends only the first and the
    // latest arrival. The same rule, over those two.
    expect(creditedArrival({ first: GOOGLE_AD, last: META_AD })).toEqual(META_AD);
    expect(creditedArrival({ first: GOOGLE_AD })).toEqual(GOOGLE_AD);
    expect(creditedArrival({ first: GOOGLE_AD, last: DIRECT })).toEqual(GOOGLE_AD);
    expect(creditedArrival({ first: GOOGLE_AD, last: OWN_EMAIL })).toEqual(GOOGLE_AD);
    expect(creditedArrival({ first: DIRECT, last: META_AD })).toEqual(META_AD);
    expect(creditedArrival({ first: DIRECT, last: OWN_EMAIL })).toEqual(OWN_EMAIL);
    expect(creditedArrival({ first: OWN_EMAIL, last: DIRECT })).toEqual(DIRECT);
    expect(creditedArrival({ last: DIRECT })).toEqual(DIRECT);
    expect(creditedArrival(undefined)).toBeUndefined();
    expect(creditedArrival({})).toBeUndefined();

    const ctx = contextFrom(facts({ attribution: { first: DIRECT, path: [DIRECT] } }));
    expect(ctx).toMatchObject({ credited: DIRECT, channel: 'Direct visit, typed the address or a bookmark', channelGroup: 'Direct', clickIds: {} });
  });

  test('the saved credit and the report by "the last ad or link" name the same arrival', () => {
    const search: Touch = { referrer: 'https://www.google.com/', landing: '/', at: '2026-12-05T10:00:00.000Z' };
    const paypal: Touch = { referrer: 'https://www.paypal.com/checkoutnow', landing: '/checkout/success', at: '2026-12-17T10:00:00.000Z' };
    const adNoClickId: Touch = { gad_source: '1', gad_campaignid: '2201', landing: '/sale-booking', at: '2026-12-18T10:00:00.000Z' };
    const paths: Touch[][] = [
      [DIRECT, OWN_EMAIL],
      [OWN_EMAIL, DIRECT],
      [DIRECT],
      [OWN_EMAIL],
      [GOOGLE_AD, DIRECT, OWN_EMAIL],
      [DIRECT, GOOGLE_AD, META_AD, OWN_EMAIL, DIRECT],
      [GOOGLE_AD, paypal],
      [paypal, DIRECT],
      [OWN_EMAIL, paypal],
      [search, adNoClickId],
      [adNoClickId, DIRECT, OWN_EMAIL],
    ];
    for (const path of paths) {
      const [share] = creditPath(path, 'last');
      const name = JSON.stringify(path.map((t) => channelLabel(t)));
      // With the list alone, and with the first and latest arrival a browser sends beside it.
      expect(creditedArrival({ path }), name).toBe(path[share.index]);
      expect(creditedArrival({ first: path[0], path }), name).toBe(path[share.index]);
      expect(creditedArrival({ first: path[0], last: path[path.length - 1], path }), name).toBe(path[share.index]);
    }

    // The same with no list, as a page opened before the list was kept sends
    // it. The row then saves the first and the latest arrival, and a report
    // made from that row must find the credit where the row put it.
    const pairs: Array<[Touch | undefined, Touch | undefined]> = [
      [GOOGLE_AD, paypal],
      [GOOGLE_AD, DIRECT],
      [GOOGLE_AD, OWN_EMAIL],
      [GOOGLE_AD, META_AD],
      [GOOGLE_AD, GOOGLE_AD],
      [DIRECT, paypal],
      [paypal, DIRECT],
      [DIRECT, OWN_EMAIL],
      [search, adNoClickId],
      [adNoClickId, paypal],
      [GOOGLE_AD, undefined],
      [undefined, paypal],
    ];
    for (const [first, last] of pairs) {
      const ctx = contextFrom(facts({ attribution: { first, last } }));
      const row = contextRowFrom('checkout', 'BB-2', ctx);
      const name = JSON.stringify(row.touches.map((t) => channelLabel(t)));
      const [share] = creditPath(row.touches, 'last');
      const reported = row.touches[share.index];
      expect(ctx.credited, name).toEqual(reported);
      expect(row.channel, name).toBe(channelLabel(reported));
      expect(row.channel_group, name).toBe(channelGroup(reported));
      expect(row.landing, name).toBe(reported.landing);
    }
  });

  test('coming back from a payment page never takes the credit from the ad before it', () => {
    // A browser that was here before this release can have stored such a return
    // as an arrival. Today the browser no longer does (lib/attribution.ts).
    const back = (host: string): Touch => ({ referrer: `https://${host}/checkoutnow`, landing: '/checkout/success', at: '2026-12-02T10:00:00.000Z' });
    const paypal = back('www.paypal.com');
    const journey: Attribution = { first: GOOGLE_AD, last: paypal, path: [GOOGLE_AD, paypal] };

    expect(creditedArrival(journey)).toEqual(GOOGLE_AD);
    expect(creditPath(journey.path!, 'last')).toEqual([{ index: 0, weight: 1 }]);
    expect(creditPath(journey.path!, 'linear')).toEqual([{ index: 0, weight: 1 }]);
    expect(contextFrom(facts({ attribution: journey }))).toMatchObject({ credited: GOOGLE_AD, channel: 'Google ad', channelGroup: 'Paid Search' });

    for (const host of PAYMENT_HOSTS) {
      for (const from of [back(host), back(`pay.${host}`), back(`WWW.${host.toUpperCase()}`)]) {
        expect(standsBack(from), from.referrer).toBe(true);
        expect(creditPath([GOOGLE_AD, from, DIRECT], 'last'), from.referrer).toEqual([{ index: 0, weight: 1 }]);
        expect(creditPath([GOOGLE_AD, from], 'first'), from.referrer).toEqual([{ index: 0, weight: 1 }]);
        expect(creditedArrival({ first: GOOGLE_AD, last: from, path: [GOOGLE_AD, from] }), from.referrer).toEqual(GOOGLE_AD);
        // A page opened before this release sends no list, only the two arrivals.
        expect(creditedArrival({ first: GOOGLE_AD, last: from }), from.referrer).toEqual(GOOGLE_AD);
      }
    }
    // With nothing else in the path it is all there is to credit, and it reads as a direct visit.
    expect(creditedArrival({ last: paypal, path: [paypal] })).toEqual(paypal);
    expect(contextFrom(facts({ attribution: { last: paypal, path: [paypal] } })).channelGroup).toBe('Direct');

    // The same buyer on a page opened before this release: no list, only the
    // first and the latest arrival. The ad keeps the credit in the saved row,
    // and a report made from that row says the same.
    const noList = contextFrom(facts({ attribution: { first: GOOGLE_AD, last: paypal } }));
    expect(noList).toMatchObject({ credited: GOOGLE_AD, channel: 'Google ad', channelGroup: 'Paid Search' });
    const row = contextRowFrom('checkout', 'BB-3', noList);
    expect(row).toMatchObject({ channel: 'Google ad', channel_group: 'Paid Search', utm_campaign: 'sale', touches: [GOOGLE_AD, paypal] });
    expect(creditPath(row.touches, 'last')).toEqual([{ index: 0, weight: 1 }]);
    // A return that is all the browser remembers is still all there is to credit.
    expect(creditedArrival({ last: paypal })).toEqual(paypal);
    expect(creditedArrival({ first: paypal, last: paypal })).toEqual(paypal);
    expect(contextFrom(facts({ attribution: { first: paypal } })).channelGroup).toBe('Direct');

    // Only a bare return stands back. Anything else that says where the visit came from makes it an arrival.
    expect(standsBack({ ...paypal, utm_source: 'paypal', utm_medium: 'referral' })).toBe(false);
    expect(standsBack({ ...paypal, utm_medium: 'email' })).toBe(false);
    expect(standsBack({ ...paypal, fbclid: 'x' })).toBe(false);
    expect(standsBack({ ...paypal, gad_source: '1' })).toBe(false);
    // A look-alike name is another site, and so is an address that cannot be read.
    expect(standsBack({ referrer: 'https://notpaypal.com/checkoutnow' })).toBe(false);
    expect(standsBack({ referrer: 'https://paypal.com.evil.example/' })).toBe(false);
    expect(standsBack({ referrer: 'not a url' })).toBe(false);
    expect(creditPath([GOOGLE_AD, { referrer: 'https://notpaypal.com/' }], 'last')).toEqual([{ index: 1, weight: 1 }]);

    // The browser's own question is left as it was. It asks `isDirect` before it
    // lets a tagged link on our own pages name the latest arrival, and a return
    // from a payment page must not be renamed that way: the renamed arrival
    // would then take the credit from the ad after all.
    expect(isDirect(paypal)).toBe(false);
  });

  test('a Google ad keeps its name and its credit when the browser kept no click id', () => {
    // What an opted-out browser stores of an ad click whose address had no tags
    // of ours: only the two marks Google Ads adds to every ad's landing address.
    const ad: Touch = { gad_source: '1', gad_campaignid: '2201', landing: '/sale-booking', at: '2026-12-18T10:00:00.000Z' };
    const search: Touch = { referrer: 'https://www.google.com/', landing: '/', at: '2026-12-05T10:00:00.000Z' };
    for (const mark of [{ gad_source: '1' }, { gad_campaignid: '2201' }] as Touch[]) expect(isDirect(mark), JSON.stringify(mark)).toBe(false);

    const ctx = contextFrom(facts({ secGpc: '1', attribution: { first: search, last: ad, path: [search, ad, DIRECT] } }));
    expect(ctx).toMatchObject({ optedOut: true, credited: ad, channel: 'Google ad', channelGroup: 'Paid Search', clickIds: {} });
    expect(creditPath([search, ad, DIRECT], 'last')).toEqual([{ index: 1, weight: 1 }]);
    expect(contextRowFrom('booking', '4102', ctx)).toMatchObject({ channel: 'Google ad', channel_group: 'Paid Search', click_ids: {}, landing: '/sale-booking' });
  });

  test("Google's cookie fills in a click id only when the site saw none", () => {
    const tagCookie = '_gcl_aw=GCL.1733400000.Cj0-from_tag';
    expect(contextFrom(facts({ cookie: tagCookie })).clickIds.gclid).toBe('Cj0-first_click');
    expect(contextFrom(facts({ cookie: tagCookie, attribution: { first: DIRECT, path: [DIRECT] } })).clickIds).toEqual({ gclid: 'Cj0-from_tag' });
    expect(contextFrom(facts({ cookie: tagCookie, attribution: undefined })).clickIds).toEqual({ gclid: 'Cj0-from_tag' });
    // A form of the cookie we do not know is left alone.
    expect(contextFrom(facts({ cookie: '_gcl_aw=2.1.k1$i1733400000$u9', attribution: undefined })).clickIds).toEqual({});
  });

  test("Meta's click cookie wins; without it the newest Meta click is used, with its own time", () => {
    const older: Touch = { fbclid: 'older-CLICK', landing: '/', at: '2026-11-01T08:00:00.000Z' };
    const newer: Touch = { fbclid: 'newer-CLICK', landing: '/', at: '2026-12-12T08:00:00.000Z' };
    const fbc = (attribution: Attribution, cookie = '') => contextFrom(facts({ attribution, cookie })).meta.fbc;

    expect(fbc({ first: older, last: newer, path: [older, GOOGLE_AD, newer, DIRECT] })).toBe(`fb.1.${Date.parse(newer.at!)}.newer-CLICK`);
    // Whatever order the browser sent them in.
    expect(fbc({ first: newer, last: older, path: [newer, older] })).toBe(`fb.1.${Date.parse(newer.at!)}.newer-CLICK`);
    expect(fbc({ first: older })).toBe(`fb.1.${Date.parse(older.at!)}.older-CLICK`);
    expect(fbc({ first: GOOGLE_AD, path: [GOOGLE_AD, DIRECT] })).toBeUndefined();
    expect(fbc({ first: older, last: newer }, '_fbc=fb.1.1766000000001.from-the-pixel')).toBe('fb.1.1766000000001.from-the-pixel');
  });

  test('what the form sent is cleaned, whatever it is', () => {
    const hostile: unknown[] = [
      null,
      'a string',
      42,
      [],
      { path: 'not a list' },
      { first: { gclid: 'x'.repeat(600), utm_source: 7, __proto__: { polluted: true } }, path: [null, 5, { nope: 1 }] },
      { path: Array.from({ length: 500 }, (_, i) => ({ utm_source: `s${i}`, landing: '/' })) },
    ];
    for (const attribution of hostile) {
      const ctx = contextFrom(facts({ attribution }));
      expect(ctx.sendable).toBe(true);
      expect((ctx.attribution?.path ?? []).length).toBeLessThanOrEqual(20);
      expect(() => contextRowFrom('signup', '9', ctx)).not.toThrow();
    }
    // A click id that is too long is dropped whole, never cut.
    expect(contextFrom(facts({ attribution: { first: { gclid: 'x'.repeat(600), landing: '/' } } })).clickIds).toEqual({});
    // Ids that are not shaped like ids are not passed on.
    const odd = contextFrom(facts({ ga: { clientId: "1.2'; drop table", sessionId: 'abc' }, cookie: '_fbp=<script>; _fbc=nope', attribution: undefined }));
    expect(odd.ga).toEqual({});
    expect(odd.meta).toEqual({ ip: IP, userAgent: UA.iphone });
  });

  test('a request from somewhere else is not taken for one of our pages', () => {
    const ctx = contextFrom(facts({ secFetchSite: 'cross-site', origin: 'https://evil.example', referer: 'https://evil.example/fake-booking?x=1' }));
    expect(ctx.sameOrigin).toBe(false);
    expect(ctx.page).toBeUndefined();
    expect(ctx.pageUrl).toBe('https://www.mybusby.com');
    // No referer at all: the site's own address stands in.
    expect(contextFrom(facts({ referer: null })).pageUrl).toBe('https://www.mybusby.com');
    expect(contextFrom(facts({ ip: 'unknown' })).meta.ip).toBeUndefined();
    expect(contextFrom(facts({ ip: undefined })).meta.ip).toBeUndefined();
  });
});

test.describe('the row saved with a conversion', () => {
  test('holds where the visitor came from, and no IP address or browser name', () => {
    const ctx = contextFrom(facts());
    const row = contextRowFrom('booking', '4101', ctx, { eventId: 'booking-0b0c7d0e-1111-4222-8333-444455556666', valueCents: 15000 });
    expect(row).toEqual({
      kind: 'booking',
      ref: '4101',
      event_id: 'booking-0b0c7d0e-1111-4222-8333-444455556666',
      opted_out: false,
      internal: false,
      ga_client_id: '1234567890.1733400000',
      ga_session_id: '1766000000',
      fbp: 'fb.1.1766000000000.1116446470',
      fbc: `fb.1.${Date.parse('2026-12-10T10:00:00.000Z')}.IwAR-Mixed_Case`,
      click_ids: { gclid: 'Cj0-first_click', fbclid: 'IwAR-Mixed_Case' },
      channel_group: 'Paid Social',
      channel: 'Instagram ad',
      // The tags of the credited arrival (the Meta ad), not of the first one.
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      utm_content: null,
      utm_term: null,
      utm_id: null,
      campaign_id: '120212345',
      adset_id: '120298765',
      ad_id: '120255555',
      referrer: 'https://l.instagram.com/',
      landing: '/',
      touches: [GOOGLE_AD, META_AD, DIRECT, OWN_EMAIL],
      page: '/sale-booking',
      device: 'phone',
      region: 'US-IL',
      value_cents: 15000,
    });
    const saved = JSON.stringify(row);
    for (const never of [IP, 'iPhone', 'Mozilla', 'Safari']) expect(saved, never).not.toContain(never);
  });

  test('a staff booking is marked, and nothing is made up when little is known', () => {
    const staff = contextRowFrom('booking', '7', contextFrom(facts({ cookie: 'bb_internal=1' })));
    expect(staff).toMatchObject({ internal: true, opted_out: false, event_id: null, value_cents: null });

    const bare = contextRowFrom('signup', '8', contextFrom(facts({ cookie: null, attribution: undefined, referer: null, country: null, region: null, ga: {}, ip: undefined })));
    expect(bare).toMatchObject({
      kind: 'signup',
      ref: '8',
      ga_client_id: null,
      fbp: null,
      fbc: null,
      click_ids: {},
      channel_group: 'Direct',
      channel: null,
      utm_source: null,
      landing: null,
      touches: [],
      page: null,
      region: null,
    });
  });

  test('uses the first and latest arrival when the browser sent no list', () => {
    const row = (attribution: Attribution) => contextRowFrom('checkout', 'BB-1', contextFrom(facts({ attribution }))).touches;
    expect(row({ first: GOOGLE_AD, last: META_AD })).toEqual([GOOGLE_AD, META_AD]);
    expect(row({ first: GOOGLE_AD, last: GOOGLE_AD })).toEqual([GOOGLE_AD]);
    expect(row({ first: GOOGLE_AD })).toEqual([GOOGLE_AD]);
    expect(row({ last: META_AD })).toEqual([META_AD]);
  });

  test('keeps the list of arrivals and every value to a sane size', () => {
    const many = Array.from({ length: 30 }, (_, i): Touch => ({ utm_source: 'partner', utm_campaign: `c${i}`, landing: '/', at: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T10:00:00.000Z` }));
    const capped = contextRowFrom('booking', '1', contextFrom(facts({ attribution: { path: many } })));
    expect(capped.touches).toHaveLength(20);
    // The newest are the ones kept.
    expect(capped.touches[19].utm_campaign).toBe('c29');
    expect(capped.touches[0].utm_campaign).toBe('c10');

    // Every arrival padded as far as the cleaning allows: the oldest give way until the list fits.
    const fat = (i: number): Touch => {
      const t: Touch = { utm_source: 'partner', utm_content: `n${i}`, utm_campaign: 'x'.repeat(200), utm_term: 'y'.repeat(200), referrer: `https://example.org/${'z'.repeat(170)}`, landing: `/${'p'.repeat(190)}` };
      for (const key of CLICK_ID_KEYS) t[key] = 'k'.repeat(500);
      return t;
    };
    const heavy = contextRowFrom('booking', '1', contextFrom(facts({ attribution: { path: Array.from({ length: 20 }, (_, i) => fat(i)) } })));
    expect(JSON.stringify(heavy.touches).length).toBeLessThanOrEqual(16_000);
    expect(heavy.touches.length).toBeGreaterThanOrEqual(1);
    expect(heavy.touches.at(-1)?.utm_content).toBe('n19');
    expect(heavy.utm_campaign).toHaveLength(200);

    const ctx = contextFrom(facts());
    expect(contextRowFrom('booking', 'r'.repeat(300), ctx, { eventId: 'e'.repeat(300) })).toMatchObject({ ref: 'r'.repeat(100), event_id: 'e'.repeat(100) });
    // Money is whole cents, or nothing.
    const cents = (valueCents: number) => contextRowFrom('checkout', 'BB-1', ctx, { valueCents }).value_cents;
    expect(cents(59900)).toBe(59900);
    expect(cents(599.4)).toBe(599);
    expect(cents(0)).toBe(0);
    expect(cents(Number.NaN)).toBeNull();
    expect(cents(Number.POSITIVE_INFINITY)).toBeNull();
    expect(cents(1e12)).toBeNull();
  });
});

// ── Naming where a visitor came from (lib/channels.ts) ──────────────────────

/** [what it is, the touch, the bucket it belongs in] */
const GROUP_CASES: Array<[string, Touch | undefined, ChannelGroup]> = [
  // Nothing known.
  ['no touch at all', undefined, 'Direct'],
  ['only a landing page', { landing: '/', at: '2026-06-01T12:00:00.000Z' }, 'Direct'],
  ['only a campaign name', { utm_campaign: 'spring' }, 'Direct'],
  ['a referrer that is not an address', { referrer: 'not a url' }, 'Direct'],

  // An ad platform's click id settles it.
  ['Google click id', { gclid: 'x' }, 'Paid Search'],
  ['Google click id (iPhone, gbraid)', { gbraid: 'x' }, 'Paid Search'],
  ['Google click id (iPhone, wbraid)', { wbraid: 'x' }, 'Paid Search'],
  ['Microsoft click id', { msclkid: 'x' }, 'Paid Search'],
  ['Google click id outranks the tags', { gclid: 'x', utm_source: 'facebook', utm_medium: 'social' }, 'Paid Search'],
  ['Google click id outranks an email tag', { gclid: 'x', utm_source: 'newsletter', utm_medium: 'email' }, 'Paid Search'],
  ['Google click id on a banner', { gclid: 'x', utm_source: 'google', utm_medium: 'display' }, 'Display'],
  ['Google click id, medium banner', { gbraid: 'x', utm_medium: 'banner' }, 'Display'],
  ['Google click id on a shopping ad', { gclid: 'x', utm_source: 'google', utm_medium: 'shopping' }, 'Paid Shopping'],
  ['Microsoft click id on a shopping ad', { msclkid: 'x', utm_medium: 'paid_shopping' }, 'Paid Shopping'],
  ['Google display click id', { dclid: 'x' }, 'Display'],
  ['TikTok click id', { ttclid: 'x' }, 'Paid Social'],
  ['X click id', { twclid: 'x' }, 'Paid Social'],
  ['LinkedIn click id', { li_fat_id: 'x' }, 'Paid Social'],
  ['Pinterest click id', { epik: 'x' }, 'Paid Social'],
  ['Snapchat click id', { sccid: 'x' }, 'Paid Social'],
  ['Reddit click id', { rdt_cid: 'x' }, 'Paid Social'],
  ['Meta click id, no tags', { fbclid: 'x' }, 'Paid Social'],
  ['Meta click id, no tags, from Instagram', { fbclid: 'x', referrer: 'https://l.instagram.com/' }, 'Paid Social'],
  ['Meta click id on a tagged ad', { fbclid: 'x', utm_source: 'ig', utm_medium: 'paid' }, 'Paid Social'],
  // Facebook adds its id to ordinary posts and shared links too.
  ['Meta click id on an ordinary post', { fbclid: 'x', utm_source: 'facebook', utm_medium: 'social' }, 'Organic Social'],
  ['Meta click id on a shared email link', { fbclid: 'x', utm_source: 'newsletter', utm_medium: 'email' }, 'Email'],
  ["Google's free product listing", { srsltid: 'x', referrer: 'https://www.google.com/' }, 'Organic Shopping'],
  ['a free listing id next to an ad click id', { srsltid: 'x', gclid: 'y' }, 'Paid Search'],

  // Google Ads adds two marks of its own to every ad's landing address. With no
  // click id (an opted-out browser keeps none) they still prove a Google ad, and
  // the medium is read as it is for a Google click id.
  ['Google ad mark, no click id', { gad_source: '1' }, 'Paid Search'],
  ['Google campaign mark, no click id', { gad_campaignid: '2201', landing: '/' }, 'Paid Search'],
  ['Google ad mark, from a results page', { gad_source: '1', referrer: 'https://www.google.com/' }, 'Paid Search'],
  ['Google ad mark outranks an email tag', { gad_source: '1', utm_source: 'newsletter', utm_medium: 'email' }, 'Paid Search'],
  ['Google ad mark on a tagged search ad', { gad_source: '1', gad_campaignid: '2201', utm_source: 'google', utm_medium: 'cpc' }, 'Paid Search'],
  ['Google ad mark on a banner', { gad_source: '2', utm_source: 'google', utm_medium: 'display' }, 'Display'],
  ['Google ad mark on a shopping ad', { gad_campaignid: '2201', utm_medium: 'shopping' }, 'Paid Shopping'],
  // Next to another platform's click id, the click id decides.
  ['Google ad mark next to a TikTok click id', { gad_source: '1', ttclid: 'x' }, 'Paid Social'],
  ['Google ad mark on our own email', { gad_source: '1', utm_source: 'busby', utm_medium: 'email' }, 'Own'],

  // Tagged links: Google's rules, in Google's order.
  ['google / cpc', { utm_source: 'google', utm_medium: 'cpc' }, 'Paid Search'],
  ['Google / CPC, any case', { utm_source: 'Google', utm_medium: 'CPC' }, 'Paid Search'],
  ['bing / ppc', { utm_source: 'bing', utm_medium: 'ppc' }, 'Paid Search'],
  ['microsoft / cpc', { utm_source: 'microsoft', utm_medium: 'cpc' }, 'Paid Search'],
  ['google / ads', { utm_source: 'google', utm_medium: 'ads' }, 'Paid Search'],
  // Google checks the site before the medium: "cpm" from a search engine is a search ad.
  ['google / cpm', { utm_source: 'google', utm_medium: 'cpm' }, 'Paid Search'],
  ['partner / cpm', { utm_source: 'partner', utm_medium: 'cpm' }, 'Display'],
  ['facebook / cpc', { utm_source: 'facebook', utm_medium: 'cpc' }, 'Paid Social'],
  ['an (Meta Audience Network) / paid', { utm_source: 'an', utm_medium: 'paid' }, 'Paid Social'],
  // Google files TikTok and Yelp under social, not video or search.
  ['tiktok / cpc', { utm_source: 'tiktok', utm_medium: 'cpc' }, 'Paid Social'],
  ['yelp / paid', { utm_source: 'yelp', utm_medium: 'paid' }, 'Paid Social'],
  // We have no video group: a video site counts as a social one.
  ['youtube / cpc', { utm_source: 'youtube', utm_medium: 'cpc' }, 'Paid Social'],
  ['nextdoor / cpc (not in Google\'s list)', { utm_source: 'nextdoor', utm_medium: 'cpc' }, 'Paid Social'],
  ['amazon / cpc', { utm_source: 'amazon', utm_medium: 'cpc' }, 'Paid Shopping'],
  // Ours: a campaign's name never decides the bucket. Google would call these
  // shopping ads for the word "shop"; this business runs none. And the same
  // campaign lands in the same bucket with or without its click id.
  ['a campaign named for shopping', { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring-shopping' }, 'Paid Search'],
  ['the same campaign, with its click id', { gclid: 'x', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring-shopping' }, 'Paid Search'],
  ['a "shop" campaign on Facebook', { utm_source: 'facebook', utm_medium: 'cpc', utm_campaign: 'shop-the-sale' }, 'Paid Social'],
  ['a "shop" campaign on some other site', { utm_source: 'partner', utm_medium: 'cpc', utm_campaign: 'shop-the-sale' }, 'Paid Other'],
  ['partner / cpc', { utm_source: 'partner', utm_medium: 'cpc' }, 'Paid Other'],
  ['medium retargeting, no source', { utm_medium: 'retargeting' }, 'Paid Other'],
  ['an AI assistant, tagged as paid', { utm_source: 'chatgpt.com', utm_medium: 'cpc' }, 'Paid Other'],
  ['google / display', { utm_source: 'google', utm_medium: 'display' }, 'Display'],
  ['partner / banner', { utm_source: 'partner', utm_medium: 'banner' }, 'Display'],
  // Ours: a medium that says "social ad" is believed over the site it names.
  ['google / paid_social', { utm_source: 'google', utm_medium: 'paid_social' }, 'Paid Social'],
  ['partner / paid-social', { utm_source: 'partner', utm_medium: 'paid-social' }, 'Paid Social'],
  ['etsy / referral', { utm_source: 'etsy', utm_medium: 'referral' }, 'Organic Shopping'],
  ['a "shop" campaign that is not paid', { utm_source: 'google', utm_medium: 'organic', utm_campaign: 'shop-local' }, 'Organic Search'],
  ['a "shop" campaign on a partner\'s site', { utm_source: 'partner', utm_medium: 'referral', utm_campaign: 'shop-local' }, 'Referral'],
  ['facebook / social', { utm_source: 'facebook', utm_medium: 'social' }, 'Organic Social'],
  ['ig, no medium', { utm_source: 'ig' }, 'Organic Social'],
  ['partner / social', { utm_source: 'partner', utm_medium: 'social' }, 'Organic Social'],
  ['partner / video', { utm_source: 'partner', utm_medium: 'video' }, 'Organic Social'],
  ['youtube, no medium', { utm_source: 'youtube' }, 'Organic Social'],
  ['nextdoor, no medium', { utm_source: 'nextdoor' }, 'Organic Social'],
  ['x.com as the source', { utm_source: 'x.com', utm_medium: 'post' }, 'Organic Social'],
  ['google / organic', { utm_source: 'google', utm_medium: 'organic' }, 'Organic Search'],
  ['google, no medium', { utm_source: 'google' }, 'Organic Search'],
  ['medium organic, unknown source', { utm_source: 'somewhere', utm_medium: 'organic' }, 'Organic Search'],
  // Google checks the site before "referral": a link on Google is search.
  ['google / referral', { utm_source: 'google', utm_medium: 'referral' }, 'Organic Search'],
  ['yelp / referral', { utm_source: 'yelp', utm_medium: 'referral' }, 'Organic Social'],
  ['partner / referral', { utm_source: 'partner', utm_medium: 'referral' }, 'Referral'],
  ['partner / affiliate', { utm_source: 'partner', utm_medium: 'affiliate' }, 'Referral'],
  ['a source no rule knows', { utm_source: 'newsletter-footer' }, 'Referral'],
  ['klaviyo / email', { utm_source: 'klaviyo', utm_medium: 'email' }, 'Email'],
  ['medium e-mail', { utm_source: 'partner', utm_medium: 'E-Mail' }, 'Email'],
  ['source email', { utm_source: 'email' }, 'Email'],
  // Ours: a medium that names its channel is believed over the site. Google would say Organic Social.
  ['facebook / email', { utm_source: 'facebook', utm_medium: 'email' }, 'Email'],
  ['partner / sms', { utm_source: 'partner', utm_medium: 'sms' }, 'SMS'],
  ['partner / text', { utm_source: 'partner', utm_medium: 'text' }, 'SMS'],
  ['source sms', { utm_source: 'sms' }, 'SMS'],

  // AI assistants.
  ['medium ai-assistant', { utm_source: 'somewhere', utm_medium: 'ai-assistant' }, 'AI Assistant'],
  ['ChatGPT tags its links', { utm_source: 'chatgpt.com' }, 'AI Assistant'],
  ['chatgpt.com / referral', { utm_source: 'chatgpt.com', utm_medium: 'referral' }, 'AI Assistant'],
  ['came from ChatGPT', { referrer: 'https://chatgpt.com/' }, 'AI Assistant'],
  ['came from the old ChatGPT address', { referrer: 'https://chat.openai.com/c/abc' }, 'AI Assistant'],
  ['came from Perplexity', { referrer: 'https://www.perplexity.ai/search' }, 'AI Assistant'],
  // Gemini and Copilot live under search engines' names. They are not search.
  ['came from Gemini', { referrer: 'https://gemini.google.com/app' }, 'AI Assistant'],
  ['came from Copilot', { referrer: 'https://copilot.microsoft.com/' }, 'AI Assistant'],
  ['came from Claude', { referrer: 'https://claude.ai/chat/1' }, 'AI Assistant'],
  ['came from Grok', { referrer: 'https://grok.com/' }, 'AI Assistant'],
  ['came from DeepSeek', { referrer: 'https://chat.deepseek.com/' }, 'AI Assistant'],
  ['came from You.com', { referrer: 'https://you.com/search' }, 'AI Assistant'],
  ['came from Meta AI', { referrer: 'https://www.meta.ai/' }, 'AI Assistant'],
  // The companies' own sites are ordinary sites.
  ['came from openai.com', { referrer: 'https://openai.com/blog' }, 'Referral'],
  ['came from anthropic.com', { referrer: 'https://www.anthropic.com/' }, 'Referral'],

  // Our own emails and printed pieces.
  ['our own email', { utm_source: 'busby', utm_medium: 'email' }, 'Own'],
  ['our own QR code', { utm_source: 'Busby', utm_medium: 'qr' }, 'Own'],
  ['marked as ours by the browser', { owned: true, utm_source: 'anything', utm_medium: 'cpc' }, 'Own'],
  ['ours, whatever else the address carries', { utm_source: 'busby', utm_medium: 'email', gclid: 'x', fbclid: 'y' }, 'Own'],

  // Off the internet.
  ['showroom / qr', { utm_source: 'showroom', utm_medium: 'qr' }, 'Offline'],
  ['partner / print', { utm_source: 'partner', utm_medium: 'print' }, 'Offline'],
  ['a mailer', { utm_source: 'valpak', utm_medium: 'direct_mail' }, 'Offline'],
  ['a TV spot', { utm_source: 'wgn', utm_medium: 'TV' }, 'Offline'],
  ['a billboard (ooh)', { utm_source: 'i290', utm_medium: 'ooh' }, 'Offline'],
  ['an event, on a search engine\'s name', { utm_source: 'google', utm_medium: 'event' }, 'Offline'],

  // No tags: the site they came from.
  ['came from Google', { referrer: 'https://www.google.com/' }, 'Organic Search'],
  ['came from Google UK', { referrer: 'https://www.google.co.uk/search' }, 'Organic Search'],
  ['came from Bing', { referrer: 'https://www.bing.com/search' }, 'Organic Search'],
  ['came from DuckDuckGo', { referrer: 'https://duckduckgo.com/' }, 'Organic Search'],
  ['came from Yahoo search', { referrer: 'https://search.yahoo.com/search' }, 'Organic Search'],
  ['came from Brave search (not in Google\'s list)', { referrer: 'https://search.brave.com/search' }, 'Organic Search'],
  ['came from Google Images', { referrer: 'https://images.google.com/' }, 'Organic Search'],
  ['came from Google Images in Germany', { referrer: 'https://images.google.de/' }, 'Organic Search'],
  ['came from Yahoo search in the UK', { referrer: 'https://uk.search.yahoo.com/search' }, 'Organic Search'],
  // A search engine's mail, documents and sign-in pages are not its search
  // page. A link in an email or a shared document is a link somebody passed on.
  ['came from Gmail', { referrer: 'https://mail.google.com/mail/u/0/' }, 'Referral'],
  ['came from Yahoo Mail', { referrer: 'https://mail.yahoo.com/d/folders/1' }, 'Referral'],
  ['came from Yahoo Mail, by a longer address', { referrer: 'https://mg.mail.yahoo.com/neo/launch' }, 'Referral'],
  ['came from Google Docs', { referrer: 'https://docs.google.com/document/d/1' }, 'Referral'],
  ['came from Google Drive', { referrer: 'https://drive.google.com/file/d/1' }, 'Referral'],
  ['came from Google Classroom', { referrer: 'https://classroom.google.com/c/1' }, 'Referral'],
  ['came from a Google Business Profile', { referrer: 'https://business.google.com/' }, 'Referral'],
  ['came from the Google sign-in page', { referrer: 'https://accounts.google.com/' }, 'Referral'],
  ['came from the Google sign-in page in the UK', { referrer: 'https://accounts.google.co.uk/' }, 'Referral'],
  ['came from Google Calendar', { referrer: 'https://calendar.google.com/calendar/u/0/r' }, 'Referral'],
  ['came from Google Meet', { referrer: 'https://meet.google.com/abc-defg-hij' }, 'Referral'],
  ['came from Google Chat', { referrer: 'https://chat.google.com/room/AAAA' }, 'Referral'],
  ['came from Google Keep', { referrer: 'https://keep.google.com/' }, 'Referral'],
  ['came from a Google Form', { referrer: 'https://forms.google.com/' }, 'Referral'],
  ['came from a shared Google Photos album', { referrer: 'https://photos.google.com/share/1' }, 'Referral'],
  ['came from Google Contacts', { referrer: 'https://contacts.google.com/' }, 'Referral'],
  ['came from the Google account page', { referrer: 'https://myaccount.google.com/' }, 'Referral'],
  ["came from Google's help pages", { referrer: 'https://support.google.com/business/answer/1' }, 'Referral'],
  ['came from Yahoo Calendar', { referrer: 'https://calendar.yahoo.com/' }, 'Referral'],
  ['Gmail written into a link by hand', { utm_source: 'mail.google.com' }, 'Referral'],
  // Where people do search stays search. Google's own list names its news,
  // camera search and app store pages; maps and scholar go by Google's name.
  ['came from Google News', { referrer: 'https://news.google.com/' }, 'Organic Search'],
  ['came from Google Maps', { referrer: 'https://maps.google.com/maps' }, 'Organic Search'],
  ['came from Google Scholar', { referrer: 'https://scholar.google.com/' }, 'Organic Search'],
  ['came from Google Lens', { referrer: 'https://lens.google.com/' }, 'Organic Search'],
  ['came from the Google Play store', { referrer: 'https://play.google.com/store' }, 'Organic Search'],
  // Google's own list files Google Sites, by its full address, under social.
  ['came from a Google Sites page', { referrer: 'https://sites.google.com/view/sleep-tips' }, 'Organic Social'],
  ['came from Instagram', { referrer: 'https://l.instagram.com/' }, 'Organic Social'],
  ['came from Facebook', { referrer: 'https://m.facebook.com/' }, 'Organic Social'],
  ['came from X by its short link', { referrer: 'https://t.co/abc' }, 'Organic Social'],
  ['came from x.com (not in Google\'s list)', { referrer: 'https://x.com/busby/status/1' }, 'Organic Social'],
  ['came from Threads', { referrer: 'https://www.threads.net/@busby' }, 'Organic Social'],
  ['came from Bluesky', { referrer: 'https://bsky.app/profile/busby' }, 'Organic Social'],
  ['came from Nextdoor', { referrer: 'https://nextdoor.com/p/abc' }, 'Organic Social'],
  ['came from Reddit', { referrer: 'https://www.reddit.com/r/Mattress/' }, 'Organic Social'],
  ['came from Yelp', { referrer: 'https://www.yelp.com/biz/busby' }, 'Organic Social'],
  ['came from TikTok', { referrer: 'https://www.tiktok.com/' }, 'Organic Social'],
  ['came from YouTube', { referrer: 'https://www.youtube.com/watch' }, 'Organic Social'],
  ['came from a Pinterest country site', { referrer: 'https://uk.pinterest.com/pin/1' }, 'Organic Social'],
  ['came from Amazon', { referrer: 'https://www.amazon.com/dp/1' }, 'Organic Shopping'],
  ['came from Amazon Germany', { referrer: 'https://www.amazon.de/dp/1' }, 'Organic Shopping'],
  ['came from some blog', { referrer: 'https://example.org/blog/best-mattress' }, 'Referral'],
  // "ig" means Instagram in a tagged link. A site called ig.com is somebody else.
  ['came from a site with a short name', { referrer: 'https://www.ig.com/' }, 'Referral'],

  // Back from the payment page is not a visit from another site. Stripe is on
  // Google's shopping list, so without this rule an order would look like one.
  ['back from Stripe', { referrer: 'https://checkout.stripe.com/c/pay/cs_live_1' }, 'Direct'],
  ['back from Klarna', { referrer: 'https://pay.klarna.com/' }, 'Direct'],
  ['back from PayPal', { referrer: 'https://www.paypal.com/checkoutnow' }, 'Direct'],
  ['back from Cash App', { referrer: 'https://cash.app/pay' }, 'Direct'],
];

test.describe('the bucket a visit belongs in', () => {
  test(`${GROUP_CASES.length} kinds of visit land in the right bucket`, () => {
    expect(GROUP_CASES.length).toBeGreaterThanOrEqual(40);
    for (const [name, touch, group] of GROUP_CASES) expect(channelGroup(touch), name).toBe(group);
    // Every bucket the reports have is reached by at least one case above.
    const reached = new Set(GROUP_CASES.map(([, , group]) => group));
    for (const group of CHANNEL_GROUPS) expect(reached.has(group), group).toBe(true);
  });

  test('every source and medium the link builder offers lands where its name says', () => {
    // The mediums that name a channel outright, whatever site the link is on.
    const SAYS: Record<string, ChannelGroup> = {
      paid_social: 'Paid Social',
      display: 'Display',
      social: 'Organic Social',
      email: 'Email',
      sms: 'SMS',
    };
    // "Search ad" and "Link on another site" depend on what kind of site it is.
    const KIND: Record<string, 'search' | 'social' | 'other'> = {
      google: 'search',
      bing: 'search',
      facebook: 'social',
      instagram: 'social',
      tiktok: 'social',
      youtube: 'social',
      pinterest: 'social',
      nextdoor: 'social',
      yelp: 'social',
      partner: 'other',
      showroom: 'other',
    };
    const BY_KIND: Record<string, Record<'search' | 'social' | 'other', ChannelGroup>> = {
      cpc: { search: 'Paid Search', social: 'Paid Social', other: 'Paid Other' },
      referral: { search: 'Organic Search', social: 'Organic Social', other: 'Referral' },
    };
    const offline: readonly string[] = UTM_VOCAB.offlineMediums;

    const expected = (source: string, medium: string): ChannelGroup => {
      if (source === UTM_VOCAB.ownedSource) return 'Own';
      if (offline.includes(medium)) return 'Offline';
      if (SAYS[medium]) return SAYS[medium];
      return BY_KIND[medium][KIND[source]];
    };

    for (const { value: source } of UTM_VOCAB.sources) {
      // A new word in the builder's lists must be given a place here first.
      expect(source === UTM_VOCAB.ownedSource || source in KIND, `source "${source}" has no kind in this test`).toBe(true);
      for (const { value: medium } of UTM_VOCAB.mediums) {
        expect(offline.includes(medium) || medium in SAYS || medium in BY_KIND, `medium "${medium}" has no bucket in this test`).toBe(true);
        expect(channelGroup({ utm_source: source, utm_medium: medium }), `${source} / ${medium}`).toBe(expected(source, medium));
        // Capital letters and a landing page change nothing.
        expect(channelGroup({ utm_source: source.toUpperCase(), utm_medium: medium.toUpperCase(), landing: '/' }), `${source} / ${medium}`).toBe(expected(source, medium));
      }
    }
    // Every offline medium, offered by the builder or written by hand.
    for (const medium of offline) expect(channelGroup({ utm_source: 'partner', utm_medium: medium }), medium).toBe('Offline');
    // The source alone, as on a link with no medium.
    expect(channelGroup({ utm_source: UTM_VOCAB.ownedSource })).toBe('Own');
  });

  test("Google's lists are all there, lower case, and each name is on one list only", () => {
    const lists = { search: SEARCH_SOURCES, social: SOCIAL_SOURCES, shopping: SHOPPING_SOURCES, video: VIDEO_SOURCES };
    expect(Object.fromEntries(Object.entries(lists).map(([kind, list]) => [kind, list.length]))).toEqual({ search: 129, social: 592, shopping: 52, video: 46 });
    const seen = new Set<string>();
    for (const list of Object.values(lists)) {
      for (const name of list) {
        expect(name).toBe(name.trim().toLowerCase());
        expect(seen.has(name), name).toBe(false);
        seen.add(name);
      }
    }
    // Spot checks of what trips people up.
    expect(SOCIAL_SOURCES).toContain('tiktok');
    expect(SOCIAL_SOURCES).toContain('yelp');
    expect(SHOPPING_SOURCES).toContain('checkout.stripe.com');
    expect(SEARCH_SOURCES).toContain('duckduckgo');
    expect(VIDEO_SOURCES).toContain('youtube.com');
    for (const missing of ['x.com', 'threads.net', 'bsky.app', 'nextdoor.com']) expect(seen.has(missing), missing).toBe(false);

    // Every name on a list is sorted with its list when it tags a link.
    const want: Record<string, ChannelGroup> = { search: 'Organic Search', social: 'Organic Social', shopping: 'Organic Shopping', video: 'Organic Social' };
    for (const [kind, list] of Object.entries(lists)) {
      for (const name of list) expect(channelGroup({ utm_source: name }), `${kind}: ${name}`).toBe(want[kind]);
    }
  });

  test('payment pages, direct visits and our own links', () => {
    for (const host of PAYMENT_HOSTS) {
      expect(isPaymentReferrer(host), host).toBe(true);
      expect(isPaymentReferrer(`checkout.${host}`), host).toBe(true);
      expect(isPaymentReferrer(`WWW.${host.toUpperCase()}`), host).toBe(true);
      expect(channelGroup({ referrer: `https://pay.${host}/x` }), host).toBe('Direct');
    }
    for (const host of ['notstripe.com', 'stripe.com.evil.example', 'example.org', 'mybusby.com', 'link.community']) {
      expect(isPaymentReferrer(host), host).toBe(false);
    }

    expect(isDirect(undefined)).toBe(true);
    expect(isDirect({})).toBe(true);
    expect(isDirect({ landing: '/', at: '2026-06-01T12:00:00.000Z', utm_campaign: 'x' })).toBe(true);
    for (const key of CLICK_ID_KEYS) expect(isDirect({ [key]: 'x' }), key).toBe(false);
    for (const t of [{ utm_source: 'google' }, { utm_medium: 'email' }, { referrer: 'https://example.org/' }] as Touch[]) {
      expect(isDirect(t), JSON.stringify(t)).toBe(false);
    }

    expect(isOwned({ utm_source: 'busby' })).toBe(true);
    expect(isOwned({ utm_source: 'BUSBY', utm_medium: 'qr' })).toBe(true);
    expect(isOwned({ owned: true })).toBe(true);
    for (const t of [undefined, {}, { utm_source: 'busbyfans' }, { utm_campaign: 'busby' }, { referrer: 'https://www.mybusby.com/' }] as Array<Touch | undefined>) {
      expect(isOwned(t), JSON.stringify(t)).toBe(false);
    }

    // What stands back when the credit is shared: a direct visit, our own link, a return from a payment page.
    for (const t of [undefined, {}, { landing: '/' }, { utm_source: 'busby', utm_medium: 'email' }, { owned: true, gclid: 'x' }, { referrer: 'https://checkout.stripe.com/c/pay' }] as Array<Touch | undefined>) {
      expect(standsBack(t), JSON.stringify(t)).toBe(true);
    }
    for (const t of [{ gclid: 'x' }, { utm_source: 'google' }, { utm_medium: 'email' }, { referrer: 'https://example.org/' }, { gad_source: '1' }] as Touch[]) {
      expect(standsBack(t), JSON.stringify(t)).toBe(false);
    }
  });
});

/**
 * What `channelLabel` answered before this change, for touches made of the keys
 * the site stored then. Taken by running the old function (lib/attribution.ts
 * at commit a1223b3) on each touch. These names are saved with every order and
 * booking; if one changed, the same source would show as two rows in a report.
 * One was changed all the same, and its row says so: Gemini.
 */
const OLD_LABELS: Array<[Touch, string]> = [
  [{ gclid: 'abc' }, 'Google ad'],
  [{ gbraid: 'abc' }, 'Google ad'],
  [{ wbraid: 'abc', utm_source: 'facebook' }, 'Google ad'],
  [{ utm_source: 'google', utm_medium: 'cpc' }, 'Google ad'],
  [{ utm_source: 'Google', utm_medium: 'CPC', utm_campaign: 'sale' }, 'Google ad'],
  [{ utm_source: 'google', utm_medium: 'display' }, 'Google ad'],
  [{ utm_source: 'google', utm_medium: 'organic' }, 'google / organic'],
  [{ utm_source: 'google' }, 'google'],
  [{ utm_source: 'ig', utm_medium: 'paid' }, 'Instagram ad'],
  [{ utm_source: 'instagram', utm_medium: 'paid_social' }, 'Instagram ad'],
  [{ utm_source: 'instagram' }, 'Instagram (not an ad)'],
  [{ utm_source: 'instagram', utm_medium: 'social' }, 'Instagram (not an ad)'],
  [{ utm_source: 'fb', utm_medium: 'cpc' }, 'Facebook ad'],
  [{ utm_source: 'facebook', fbclid: 'xyz' }, 'Facebook ad'],
  [{ utm_source: 'facebook', utm_medium: 'social' }, 'Facebook (not an ad)'],
  [{ utm_source: 'facebook', utm_medium: 'email' }, 'Facebook (not an ad)'],
  [{ utm_source: 'meta', utm_medium: 'ads' }, 'Meta ad'],
  [{ utm_source: 'an', utm_medium: 'paid' }, 'Meta Audience Network ad'],
  [{ utm_source: 'msg' }, 'Messenger (not an ad)'],
  [{ utm_source: 'messenger', utm_medium: 'ad' }, 'Messenger ad'],
  [{ fbclid: 'xyz' }, 'Facebook or Instagram ad'],
  [{ fbclid: 'xyz', referrer: 'https://l.instagram.com/' }, 'Instagram ad'],
  [{ fbclid: 'xyz', referrer: 'https://m.facebook.com/' }, 'Facebook ad'],
  [{ fbclid: 'xyz', referrer: 'https://l.facebook.com/l.php' }, 'Facebook ad'],
  [{ fbclid: 'xyz', referrer: 'https://fb.me/' }, 'Facebook ad'],
  [{ fbclid: 'xyz', referrer: 'https://www.google.com/' }, 'Facebook or Instagram ad'],
  [{ utm_source: 'bing', utm_medium: 'cpc' }, 'Microsoft (Bing) ad'],
  [{ utm_source: 'microsoft', utm_medium: 'ppc' }, 'Microsoft (Bing) ad'],
  [{ utm_source: 'bing' }, 'bing'],
  [{ utm_source: 'bing', utm_medium: 'organic' }, 'bing / organic'],
  [{ utm_source: 'tiktok', utm_medium: 'cpc' }, 'tiktok / cpc'],
  [{ utm_source: 'TikTok', utm_medium: 'Paid_Social', utm_campaign: 'x' }, 'TikTok / Paid_Social'],
  [{ utm_source: 'yelp', utm_medium: 'referral' }, 'yelp / referral'],
  [{ utm_source: 'newsletter' }, 'newsletter'],
  [{ utm_source: 'partner', utm_medium: 'banner' }, 'partner / banner'],
  [{ utm_source: 'nextdoor', utm_medium: 'social', referrer: 'https://nextdoor.com/' }, 'nextdoor / social'],
  [{ referrer: 'https://www.google.com/' }, 'Google search (not an ad)'],
  [{ referrer: 'https://www.google.co.uk/search' }, 'Google search (not an ad)'],
  [{ referrer: 'https://mail.google.com/mail/u/0/' }, 'Google search (not an ad)'],
  // The one name in this table that was changed on purpose. Gemini's address
  // used to read "Google search (not an ad)", only because it ends in
  // google.com. It is an AI assistant, as its bucket (above) always said, and
  // too few bookings carry the old name for two rows in a report to matter.
  [{ referrer: 'https://gemini.google.com/app' }, 'Gemini (AI assistant)'],
  [{ referrer: 'https://www.bing.com/search' }, 'Bing search (not an ad)'],
  [{ referrer: 'https://duckduckgo.com/' }, 'Web search (not an ad)'],
  [{ referrer: 'https://search.yahoo.com/search' }, 'Web search (not an ad)'],
  [{ referrer: 'https://www.instagram.com/' }, 'Instagram (not an ad)'],
  [{ referrer: 'https://l.instagram.com/' }, 'Instagram (not an ad)'],
  [{ referrer: 'https://www.facebook.com/' }, 'Facebook (not an ad)'],
  [{ referrer: 'https://m.facebook.com/' }, 'Facebook (not an ad)'],
  [{ referrer: 'https://www.yelp.com/biz/busby' }, 'Yelp'],
  [{ referrer: 'https://www.reddit.com/r/Mattress/' }, 'Link on reddit.com'],
  [{ referrer: 'https://t.co/abc' }, 'Link on t.co'],
  [{ referrer: 'https://checkout.stripe.com/c/pay' }, 'Link on checkout.stripe.com'],
  [{ referrer: 'https://example.org/blog/best-mattress' }, 'Link on example.org'],
  [{ referrer: 'not a url' }, 'Direct visit, typed the address or a bookmark'],
  [{ utm_campaign: 'spring' }, 'Direct visit, typed the address or a bookmark'],
  [{ landing: '/', at: '2026-06-01T12:00:00.000Z' }, 'Direct visit, typed the address or a bookmark'],
  [{}, 'Direct visit, typed the address or a bookmark'],
  // A medium alone never renamed a visit that already had a name from its site.
  [{ utm_medium: 'email', referrer: 'https://mail.google.com/' }, 'Google search (not an ad)'],
];

/**
 * The plain names added by this change. Each of these used to show the raw
 * tags ("klaviyo / email"), "Link on <site>", or nothing.
 */
const NEW_LABELS: Array<[Touch, string]> = [
  [{ msclkid: 'x' }, 'Microsoft (Bing) ad'],
  [{ msclkid: 'x', utm_source: 'bing', utm_medium: 'cpc' }, 'Microsoft (Bing) ad'],
  [{ ttclid: 'x' }, 'TikTok ad'],
  [{ ttclid: 'x', utm_source: 'tiktok', utm_medium: 'cpc' }, 'TikTok ad'],
  [{ twclid: 'x' }, 'X ad'],
  [{ li_fat_id: 'x' }, 'LinkedIn ad'],
  [{ epik: 'x' }, 'Pinterest ad'],
  [{ sccid: 'x' }, 'Snapchat ad'],
  [{ rdt_cid: 'x', referrer: 'https://www.reddit.com/' }, 'Reddit ad'],
  // A Google or Meta click id still comes first, as before.
  [{ gclid: 'x', msclkid: 'y' }, 'Google ad'],
  [{ fbclid: 'x', ttclid: 'y' }, 'Facebook or Instagram ad'],
  // The marks Google Ads adds to every ad's landing address, with no click id
  // beside them: all an opted-out browser keeps of an ad click.
  [{ gad_source: '1' }, 'Google ad'],
  [{ gad_campaignid: '2201', landing: '/sale-booking' }, 'Google ad'],
  [{ gad_source: '1', gad_campaignid: '2201', referrer: 'https://www.google.com/' }, 'Google ad'],
  [{ gad_source: '1', utm_source: 'newsletter', utm_medium: 'email' }, 'Google ad'],
  [{ gad_source: '1', ttclid: 'x' }, 'TikTok ad'],
  [{ gad_source: '1', fbclid: 'x' }, 'Facebook or Instagram ad'],
  // Known by nothing but Google's display click id, or its free-listing id.
  // Both used to read "Direct visit, typed the address or a bookmark".
  [{ dclid: 'x' }, 'Google display ad'],
  [{ dclid: 'x', landing: '/', at: '2026-06-01T12:00:00.000Z' }, 'Google display ad'],
  [{ srsltid: 'x' }, 'Google free listing'],
  [{ srsltid: 'x', utm_campaign: 'spring' }, 'Google free listing'],
  // Tags, or the site the visit came from, still name it first.
  [{ dclid: 'x', utm_source: 'partner', utm_medium: 'banner' }, 'partner / banner'],
  [{ srsltid: 'x', referrer: 'https://www.google.com/' }, 'Google search (not an ad)'],
  [{ utm_source: 'chatgpt.com' }, 'ChatGPT (AI assistant)'],
  [{ utm_source: 'chatgpt.com', utm_medium: 'referral' }, 'ChatGPT (AI assistant)'],
  [{ referrer: 'https://chatgpt.com/' }, 'ChatGPT (AI assistant)'],
  [{ referrer: 'https://www.perplexity.ai/search' }, 'Perplexity (AI assistant)'],
  [{ referrer: 'https://copilot.microsoft.com/' }, 'Microsoft Copilot (AI assistant)'],
  [{ referrer: 'https://claude.ai/chat/1' }, 'Claude (AI assistant)'],
  [{ referrer: 'https://chat.deepseek.com/' }, 'DeepSeek (AI assistant)'],
  [{ utm_source: 'somewhere', utm_medium: 'ai-assistant' }, 'AI assistant'],
  [{ utm_source: 'klaviyo', utm_medium: 'email' }, 'Email'],
  [{ utm_source: 'busby', utm_medium: 'email', utm_campaign: 'reminder' }, 'Email'],
  [{ utm_source: 'partner', utm_medium: 'E-Mail' }, 'Email'],
  [{ utm_medium: 'email' }, 'Email'],
  [{ utm_medium: 'email', referrer: 'https://mail.example.com/' }, 'Email'],
  [{ utm_source: 'busby', utm_medium: 'sms' }, 'Text message'],
  [{ utm_source: 'partner', utm_medium: 'text' }, 'Text message'],
  [{ utm_source: 'busby', utm_medium: 'qr' }, 'QR code'],
  [{ utm_source: 'showroom', utm_medium: 'in_store' }, 'In the showroom'],
  [{ utm_source: 'partner', utm_medium: 'print' }, 'Print'],
  [{ utm_source: 'valpak', utm_medium: 'direct_mail' }, 'Mailer'],
  [{ utm_source: 'valpak', utm_medium: 'mail' }, 'Mailer'],
  [{ utm_source: 'partner', utm_medium: 'flyer' }, 'Flyer'],
  [{ utm_source: 'i290', utm_medium: 'billboard' }, 'Billboard'],
  [{ utm_source: 'i290', utm_medium: 'ooh' }, 'Billboard'],
  [{ utm_source: 'wgn', utm_medium: 'tv' }, 'TV'],
  [{ utm_source: 'wbbm', utm_medium: 'radio' }, 'Radio'],
  [{ utm_source: 'expo', utm_medium: 'event' }, 'Event'],
  [{ utm_source: 'partner', utm_medium: 'offline' }, 'Offline ad or printed piece'],
];

test.describe('the plain name of a visit', () => {
  test('names given before this change are unchanged', () => {
    for (const [touch, label] of OLD_LABELS) expect(channelLabel(touch), JSON.stringify(touch)).toBe(label);
  });

  test('new names: other ad platforms, AI assistants, email, text message, things off the internet', () => {
    for (const [touch, label] of NEW_LABELS) expect(channelLabel(touch), JSON.stringify(touch)).toBe(label);
    // Every offline medium has a plain name, with no raw tag left in it.
    for (const medium of UTM_VOCAB.offlineMediums) {
      const label = channelLabel({ utm_source: 'partner', utm_medium: medium });
      expect(label, medium).not.toContain('/');
      expect(label, medium).not.toContain('partner');
    }
  });

  test('a source named like something built into every object is shown as typed', () => {
    // The old function answered "function Object() { [native code] } (not an ad)" here.
    for (const source of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect(channelLabel({ utm_source: source }), source).toBe(source);
      expect(channelLabel({ utm_source: source, utm_medium: 'cpc' }), source).toBe(`${source} / cpc`);
      expect(channelGroup({ utm_source: source }), source).toBe('Referral');
    }
  });
});

// ── Sharing the credit (lib/attribution-models.ts) ──────────────────────────

test.describe('sharing the credit for a booking', () => {
  const ad: Touch = { gclid: 'x', landing: '/' };
  const social: Touch = { utm_source: 'facebook', utm_medium: 'social', landing: '/' };
  const search: Touch = { referrer: 'https://www.google.com/', landing: '/' };
  const direct: Touch = { landing: '/' };
  const own: Touch = { utm_source: 'busby', utm_medium: 'email', landing: '/' };
  const total = (shares: Array<{ weight: number }>) => shares.reduce((sum, s) => sum + s.weight, 0);

  test('an empty path gives nothing', () => {
    for (const model of ['first', 'last', 'linear'] as const) expect(creditPath([], model)).toEqual([]);
  });

  test('first, last and equal shares', () => {
    const path = [ad, social, search];
    expect(creditPath(path, 'first')).toEqual([{ index: 0, weight: 1 }]);
    expect(creditPath(path, 'last')).toEqual([{ index: 2, weight: 1 }]);
    const linear = creditPath(path, 'linear');
    expect(linear.map((s) => s.index)).toEqual([0, 1, 2]);
    for (const share of linear) expect(share.weight).toBeCloseTo(1 / 3, 12);
    expect(creditPath([ad], 'linear')).toEqual([{ index: 0, weight: 1 }]);
    expect(creditPath([ad, social], 'linear')).toEqual([
      { index: 0, weight: 0.5 },
      { index: 1, weight: 0.5 },
    ]);
  });

  test('direct visits and our own links stand back when anything else is in the path', () => {
    const path = [direct, ad, own, social, direct, own];
    expect(creditPath(path, 'first')).toEqual([{ index: 1, weight: 1 }]);
    expect(creditPath(path, 'last')).toEqual([{ index: 3, weight: 1 }]);
    expect(creditPath(path, 'linear')).toEqual([
      { index: 1, weight: 0.5 },
      { index: 3, weight: 0.5 },
    ]);
    // The browser's own mark counts as well as the tag.
    expect(creditPath([ad, { owned: true, utm_source: 'anything', utm_medium: 'cpc' }], 'last')).toEqual([{ index: 0, weight: 1 }]);
  });

  test('they share the credit only when they are all there is', () => {
    const path = [direct, own, direct];
    expect(creditPath(path, 'first')).toEqual([{ index: 0, weight: 1 }]);
    expect(creditPath(path, 'last')).toEqual([{ index: 2, weight: 1 }]);
    expect(creditPath(path, 'linear').map((s) => s.index)).toEqual([0, 1, 2]);
    expect(creditPath([direct], 'last')).toEqual([{ index: 0, weight: 1 }]);
    expect(creditPath([own], 'first')).toEqual([{ index: 0, weight: 1 }]);
  });

  test('the shares always add up to 1', () => {
    for (let n = 1; n <= 20; n++) {
      const path = Array.from({ length: n }, (_, i) => (i % 4 === 3 ? direct : ad));
      for (const model of ['first', 'last', 'linear'] as const) {
        const shares = creditPath(path, model);
        expect(total(shares), `${model} over ${n}`).toBeCloseTo(1, 12);
        for (const share of shares) {
          expect(share.weight).toBeGreaterThan(0);
          expect(isDirect(path[share.index]), `${model} over ${n}`).toBe(false);
        }
        // No visit is listed twice.
        expect(new Set(shares.map((s) => s.index)).size).toBe(shares.length);
      }
    }
  });
});

// ── What a send's answer means (lib/send-shapes.ts) ─────────────────────────

test.describe("what a platform's answer means for the log of sends", () => {
  test('ok, timed out, skipped on purpose, failed', () => {
    expect(sendOutcome({ ok: true, status: 204 })).toEqual({ state: 'ok' });
    expect(sendOutcome({ ok: true, status: 200, detail: 'ignored' })).toEqual({ state: 'ok' });

    // No answer in time: the platform may have it.
    expect(sendOutcome({ ok: false, timeout: true, detail: 'timeout' })).toEqual({ state: 'unknown', detail: 'timeout' });
    expect(sendOutcome({ ok: false, timeout: true })).toEqual({ state: 'unknown', detail: 'timeout' });

    // Decisions, not failures.
    for (const detail of ['no_secret', 'not_production', 'too_old']) {
      expect(sendOutcome({ ok: false, detail }), detail).toEqual({ state: 'skipped', detail });
    }

    // Everything else can be tried again.
    expect(sendOutcome({ ok: false, status: 503, detail: 'rejected' })).toEqual({ state: 'failed', detail: 'rejected' });
    expect(sendOutcome({ ok: false, detail: 'network' })).toEqual({ state: 'failed', detail: 'network' });
    expect(sendOutcome({ ok: false, status: 400, detail: 'OAuthException_190' })).toEqual({ state: 'failed', detail: 'OAuthException_190' });
    expect(sendOutcome({ ok: false, detail: 'no_source_url' })).toEqual({ state: 'failed', detail: 'no_source_url' });
    expect(sendOutcome({ ok: false })).toEqual({ state: 'failed' });
    // A word that only resembles a decision is not one.
    expect(sendOutcome({ ok: false, detail: 'no_secret_found' }).state).toBe('failed');
  });

  test('only a short machine word is ever kept as the reason', () => {
    for (const word of ['opted_out', 'internal', 'timeout', 'OAuthException_190_463', 'no-secret', 'a', 'x'.repeat(60)]) {
      expect(machineWord(word), word).toBe(word);
    }
    expect(machineWord(' OAuthException_190 ')).toBe('OAuthException_190');
    // An address, a token in an address, a sentence, an email: replaced whole, never tidied up and kept.
    const unsafe = [
      'https://graph.facebook.com/v24.0/1/events?access_token=EAAB12cd',
      'Malformed access token EAABsbCS1iHgBAK',
      'pat@example.com',
      '{"error":{"message":"x"}}',
      "'; drop table tracking_sends; --",
      'opted out',
      'x'.repeat(61),
      '!!!',
    ];
    for (const text of unsafe) expect(machineWord(text), text).toBe('other');
    for (const none of ['', '   ', null, undefined]) expect(machineWord(none)).toBeUndefined();
    expect(sendOutcome({ ok: false, detail: 'pat@example.com said no' })).toEqual({ state: 'failed', detail: 'other' });
    expect(sendOutcome({ ok: false, timeout: true, detail: 'timed out after 10 s' })).toEqual({ state: 'unknown', detail: 'other' });
  });
});

// ── The message sent to Google and Meta (lib/server-event-shapes.ts) ────────

test.describe('the message a server event carries', () => {
  const now = Date.UTC(2026, 6, 1, 12, 0, 0);

  test('a stand-in Google client id is the same every time for the same booking', () => {
    const id = syntheticClientId('booking-0b0c7d0e-1111-4222-8333-444455556666', 1_766_000_000);
    expect(id).toBe(syntheticClientId('booking-0b0c7d0e-1111-4222-8333-444455556666', 1_766_000_000.9));
    expect(id).toMatch(/^[1-9]\d{0,9}\.1766000000$/);
    expect(Number(id.split('.')[0])).toBeLessThan(2 ** 31);
    expect(syntheticClientId('BB-261222-7KQ2MX', 1_766_000_000)).not.toBe(id);
  });

  test('Google: time kept inside 71 hours, session only while it is a day old, consent when asked', () => {
    const event = { name: 'generate_lead', params: { lead_source: 'sale-booking', transaction_id: 'booking-1' } };
    const sessionStart = Math.floor(now / 1000) - 3600;

    const fresh = gaEventBody({ clientId: '1.2', sessionId: String(sessionStart), at: new Date(now - 60_000), events: [event] }, now);
    expect(fresh).toEqual({
      client_id: '1.2',
      timestamp_micros: (now - 60_000) * 1000,
      events: [
        {
          name: 'generate_lead',
          params: { lead_source: 'sale-booking', transaction_id: 'booking-1', sent_from: 'server', engagement_time_msec: 1, session_id: String(sessionStart) },
        },
      ],
    });

    // Older than Google takes: moved up to the limit, not sent with a time Google would rewrite.
    const old = gaEventBody({ clientId: '1.2', at: new Date(now - 5 * 24 * 3600_000), events: [event] }, now);
    expect(old.timestamp_micros).toBe((now - GA_MAX_AGE_MS) * 1000);
    // In the future: now.
    expect(gaEventBody({ clientId: '1.2', at: new Date(now + 60_000), events: [event] }, now).timestamp_micros).toBe(now * 1000);

    const params = (sessionId: string | undefined) =>
      (gaEventBody({ clientId: '1.2', sessionId, events: [event] }, now).events as Array<{ params: Record<string, unknown> }>)[0].params;
    // A session that began over a day ago, a made-up one, and none at all.
    expect(params(String(Math.floor(now / 1000) - 25 * 3600))).not.toHaveProperty('session_id');
    expect(params('not-a-session')).not.toHaveProperty('session_id');
    expect(params(String(Math.floor(now / 1000) + 7200))).not.toHaveProperty('session_id');
    expect(params(undefined)).not.toHaveProperty('session_id');

    expect(gaEventBody({ clientId: '1.2', adsOptOut: true, events: [event] }, now).consent).toEqual({ ad_user_data: 'DENIED', ad_personalization: 'DENIED' });
    expect(gaEventBody({ clientId: '1.2', events: [event] }, now)).not.toHaveProperty('consent');
  });

  test('Meta: a website event carries the page and the browser; a showroom sale carries neither', () => {
    const visitor = { fbp: 'fb.1.1.2', fbc: 'fb.1.1.AbC', ip: IP, userAgent: UA.iphone };
    const contact = { em: ['a'.repeat(64)], ph: ['b'.repeat(64)] };

    const website = metaEventBody(
      { name: 'Schedule', eventId: 'booking-1', sourceUrl: 'https://www.mybusby.com/sale-booking', visitor, contact, customData: { booking_type: 'in-person' } },
      now
    );
    expect(website).toEqual({
      data: [
        {
          event_name: 'Schedule',
          event_time: now / 1000,
          event_id: 'booking-1',
          action_source: 'website',
          event_source_url: 'https://www.mybusby.com/sale-booking',
          user_data: { ...contact, fbp: 'fb.1.1.2', fbc: 'fb.1.1.AbC', client_ip_address: IP, client_user_agent: UA.iphone },
          custom_data: { booking_type: 'in-person' },
        },
      ],
    });

    const sold = new Date(now - 3 * 24 * 3600_000);
    const store = metaEventBody(
      {
        name: 'Purchase',
        eventId: 'sale-4101',
        at: sold,
        actionSource: 'physical_store',
        sourceUrl: 'https://www.mybusby.com/ignored',
        visitor,
        contact,
        customData: { currency: 'USD', value: 2400, order_id: 'sale-4101' },
        originalEvent: { event_name: 'Schedule', event_id: 'booking-1', event_time: 1_766_000_000 },
      },
      now
    );
    expect(store).toEqual({
      data: [
        {
          event_name: 'Purchase',
          event_time: sold.getTime() / 1000,
          event_id: 'sale-4101',
          action_source: 'physical_store',
          user_data: { ...contact, fbp: 'fb.1.1.2', fbc: 'fb.1.1.AbC' },
          custom_data: { currency: 'USD', value: 2400, order_id: 'sale-4101' },
          original_event_data: { event_name: 'Schedule', event_id: 'booking-1', event_time: 1_766_000_000 },
        },
      ],
    });
    const sent = JSON.stringify(store);
    for (const never of [IP, 'iPhone', 'event_source_url', 'client_ip_address', 'client_user_agent']) expect(sent).not.toContain(never);

    // One event per message, and never a time in the future.
    expect((website.data as unknown[]).length).toBe(1);
    const ahead = metaEventBody({ name: 'Lead', eventId: 'signup-1', at: new Date(now + 3600_000), sourceUrl: 'https://www.mybusby.com/', customData: {} }, now);
    expect((ahead.data as Array<{ event_time: number }>)[0].event_time).toBe(now / 1000);
  });

  test('Meta: a showroom sale may be up to 62 days old, a website event under a week', () => {
    const daysAgo = (days: number) => new Date(now - days * 24 * 3600_000);
    expect(metaEventTooOld({ at: daysAgo(6), actionSource: 'website' }, now)).toBe(false);
    expect(metaEventTooOld({ at: daysAgo(7) }, now)).toBe(true);
    expect(metaEventTooOld({ at: daysAgo(61), actionSource: 'physical_store' }, now)).toBe(false);
    expect(metaEventTooOld({ at: new Date(now - META_STORE_MAX_AGE_MS - 1), actionSource: 'physical_store' }, now)).toBe(true);
    expect(metaEventTooOld({}, now)).toBe(false);
  });

  test("Meta's refusal is kept as a type and a code, never its words", () => {
    const body = JSON.stringify({
      error: { message: 'Malformed access token EAABsbCS1iHgBAK for pat@example.com', type: 'OAuthException', code: 190, error_subcode: 463, fbtrace_id: 'AbC' },
    });
    expect(metaErrorCode(body)).toBe('OAuthException_190_463');
    expect(metaErrorCode(JSON.stringify({ error: { type: 'Graph Method/Exception!', code: 100 } }))).toBe('GraphMethodException_100');
    for (const nothing of ['', 'Bad Gateway', '{}', '{"error":"plain text"}', 'null', '{"error":{"message":"only words"}}']) {
      expect(metaErrorCode(nothing), nothing).toBeUndefined();
    }
  });
});

// ── The admin gate (proxy.ts), through real requests ────────────────────────

test.describe('the admin gate', () => {
  // The server Playwright starts gets the same settings as this test run:
  // playwright.config.ts gives both a made-up admin name and password, so the
  // sign-in tests run everywhere. Start the run with PW_NO_ADMIN=1 (and neither
  // setting in the environment) for the first test, the server with no password.
  const user = process.env.ADMIN_USER;
  const password = process.env.ADMIN_PASSWORD;
  const configured = Boolean(user && password);
  const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`, 'utf8').toString('base64')}`;
  const GATED = ['/admin', '/admin/marketing', '/admin/marketing/health', '/api/admin/export?type=subscribes'];

  test('with no admin password set up, every admin address answers 500 and marks nobody as staff', async ({ request }) => {
    test.skip(configured, 'this server has an admin password; the tests below cover it');
    const attempts: Array<Record<string, string>> = [{}, { authorization: basic('admin', 'guess') }, { authorization: 'Basic' }];
    for (const path of GATED) {
      for (const headers of attempts) {
        const res = await request.get(LOCAL + path, { headers, maxRedirects: 0 });
        expect(res.status(), path).toBe(500);
        expect(await res.text(), path).toBe('Admin credentials not configured.');
        expect(res.headers()['set-cookie'], path).toBeUndefined();
        expect(res.headers()['www-authenticate'], path).toBeUndefined();
      }
    }
  });

  test('the gate stands in front of admin addresses only', async ({ request }) => {
    for (const path of ['/terms', '/administrator', '/robots.txt']) {
      const res = await request.get(LOCAL + path, { maxRedirects: 0 });
      expect(await res.text(), path).not.toBe('Admin credentials not configured.');
      expect(res.headers()['www-authenticate'], path).toBeUndefined();
      expect(res.headers()['set-cookie'] ?? '', path).not.toContain('bb_internal');
    }
  });

  test('without the password the browser is asked for it, and nobody is marked as staff', async ({ request }) => {
    test.skip(!configured, 'needs ADMIN_USER and ADMIN_PASSWORD');
    const wrong = [undefined, 'Basic', basic(user!, `${password}x`), basic(`${user}x`, password!), basic(user!, ''), `basic ${Buffer.from(`${user}:${password}`).toString('base64')}x`];
    for (const path of GATED) {
      for (const authorization of wrong) {
        const headers: Record<string, string> = authorization ? { authorization } : {};
        const res = await request.get(LOCAL + path, { headers, maxRedirects: 0 });
        expect(res.status(), path).toBe(401);
        expect(await res.text()).toBe('Authentication required.');
        expect(res.headers()['www-authenticate']).toBe('Basic realm="Busby Admin", charset="UTF-8"');
        expect(res.headers()['set-cookie']).toBeUndefined();
      }
    }
  });

  test('signing in marks the browser as staff for a year', async ({ request }) => {
    test.skip(!configured, 'needs ADMIN_USER and ADMIN_PASSWORD');
    const authorization = basic(user!, password!);
    // An address behind the gate that needs no database: the gate lets it through, then there is no such page.
    for (const path of ['/admin/no-such-page', '/api/admin/no-such-route']) {
      const plain = await request.get(LOCAL + path, { headers: { authorization }, maxRedirects: 0 });
      expect(plain.status(), path).toBe(404);
      const cookie = plain.headers()['set-cookie'];
      expect(cookie, path).toContain('bb_internal=1');
      expect(cookie).toContain('Path=/');
      expect(cookie).toContain(`Max-Age=${INTERNAL_MAX_AGE_SEC}`);
      expect(cookie.toLowerCase()).toContain('samesite=lax');
      // The page's own script reads it, so it must not be hidden from scripts.
      expect(cookie.toLowerCase()).not.toContain('httponly');
      // Plain http here. Behind Vercel the request says it came over https.
      expect(cookie.toLowerCase()).not.toContain('secure');

      const overHttps = await request.get(LOCAL + path, { headers: { authorization, 'x-forwarded-proto': 'https' }, maxRedirects: 0 });
      expect(overHttps.headers()['set-cookie'].toLowerCase(), path).toContain('secure');
    }
  });
});
