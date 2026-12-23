import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { sanitizeAttribution, sanitizeTouch, withoutClickIds, type Attribution, type Touch } from '../lib/attribution';
import { describeAttribution } from '../lib/attribution-describe';
import { creditPath } from '../lib/attribution-models';
import {
  CHANNEL_GROUPS,
  cameWithClickId,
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
  isSameOrigin,
  originAndPath,
  pagePath,
  parseCookies,
  regionFrom,
  type RequestFacts,
} from '../lib/request-shapes';
import { linkChannel } from '../lib/link-shapes';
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
import { isDirect as isDirectInBrowser, isPaymentReferrer as isPaymentReferrerInBrowser, isUntaggedMetaLink } from '../lib/touch-checks';
import {
  BOT_UA_RE,
  CLICK_ID_KEYS,
  CLICK_KINDS_KEY,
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
  // The browsers inside apps on an Android phone. Instagram, Threads, Pinterest
  // and Snapchat write "Android" a second time, after the word "Mobile".
  instagramOnAndroid:
    'Mozilla/5.0 (Linux; Android 13; SM-S908U Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.163 Mobile Safari/537.36 Instagram 309.1.0.41.113 Android (33/13; 450dpi; 1080x2115; samsung; SM-S908U; b0q; qcom; en_US; 541635890)',
  threadsOnAndroid:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A.240305.019; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.71 Mobile Safari/537.36 Barcelona 338.0.0.0.83 Android (34/14; 420dpi; 1080x2400; Google/google; Pixel 8; shiba; shiba; en_US; 0)',
  pinterestOnAndroid:
    'Mozilla/5.0 (Linux; Android 13; SM-G991U Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.71 Mobile Safari/537.36 [Pinterest/Android]',
  snapchatOnAndroid:
    'Mozilla/5.0 (Linux; Android 13; SM-G991U Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.71 Mobile Safari/537.36 Snapchat/12.90.0.46 (SM-G991U; Android 13#G991USQS9EWJ1#33; gzip; )',
  facebookOnAndroid:
    'Mozilla/5.0 (Linux; Android 14; SM-S918U Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.134 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/470.0.0.37.106;IABMV/1;]',
  tiktokOnAndroid:
    'Mozilla/5.0 (Linux; Android 13; SM-A536U Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.6099.230 Mobile Safari/537.36 trill_2023205030 JsSdk/1.0 NetType/WIFI Channel/googleplay AppName/musical_ly app_version/32.5.3 ByteLocale/en Region/US BytedanceWebview/d8a21c6',
  // The same app on a tablet says "Android" twice as well, and never "Mobile".
  instagramOnAndroidTablet:
    'Mozilla/5.0 (Linux; Android 13; SM-X710 Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.163 Safari/537.36 Instagram 309.1.0.41.113 Android (33/13; 240dpi; 2560x1600; samsung; SM-X710; gts9; qcom; en_US; 541635890)',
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
      // Most ad clicks open inside one of these apps. Each of the first four was a "tablet".
      ['instagramOnAndroid', 'phone'],
      ['threadsOnAndroid', 'phone'],
      ['pinterestOnAndroid', 'phone'],
      ['snapchatOnAndroid', 'phone'],
      ['facebookOnAndroid', 'phone'],
      ['tiktokOnAndroid', 'phone'],
      ['instagramOnAndroidTablet', 'tablet'],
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
    // The four that went wrong do say "Android" again after "Mobile": the table above holds the case it is there for.
    for (const name of ['instagramOnAndroid', 'threadsOnAndroid', 'pinterestOnAndroid', 'snapchatOnAndroid'] as const) {
      expect(UA[name], name).toMatch(/Mobile.*Android/);
    }
    // It is what gets saved with a booking, a checkout and a signup, and what the Device view reads.
    expect(contextFrom(facts({ userAgent: UA.instagramOnAndroid })).device).toBe('phone');
    expect(contextRowFrom('booking', '1', contextFrom(facts({ userAgent: UA.instagramOnAndroid }))).device).toBe('phone');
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
    // Asked the way every route asks: through the one reading of a request. The
    // rule itself is lib/privacy.ts `optedOutFromRequest`. This file used to keep
    // a second copy of it that nothing but this test called.
    const optedOut = (country: string | null) => contextFrom(facts({ country })).optedOut;
    for (const code of CONSENT_COUNTRIES) expect(optedOut(code), code).toBe(true);
    for (const code of ['de', ' FR ', 'gb', 'Ch']) expect(optedOut(code), code).toBe(true);
    for (const code of ['US', 'CA', 'MX', 'AU', 'JP', 'BR', 'XX', '', null]) {
      expect(optedOut(code), String(code)).toBe(false);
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

  test('programs that are plainly not browsers are robots too', () => {
    // What each of these calls itself when nobody tells it otherwise.
    const programs = [
      'curl/8.5.0',
      'Wget/1.21.4',
      'HTTPie/3.2.2',
      'python-requests/2.31.0',
      'Python-urllib/3.12',
      'python-httpx/0.27.0',
      'Python/3.12 aiohttp/3.9.5',
      'Scrapy/2.11.2 (+https://scrapy.org)',
      'Go-http-client/1.1',
      'Go-http-client/2.0',
      'node-fetch/1.0 (+https://github.com/bitinn/node-fetch)',
      'node-fetch',
      'node',
      'undici',
      'axios/1.7.2',
      'got (https://github.com/sindresorhus/got)',
      'Deno/1.44.0',
      'Bun/1.1.12',
      'okhttp/4.12.0',
      'Dalvik/2.1.0 (Linux; U; Android 14; Pixel 8 Build/AP2A.240805.005)',
      'Java/17.0.9',
      'Java-http-client/21.0.1',
      'Apache-HttpClient/4.5.14 (Java/17.0.9)',
      'libwww-perl/6.72',
      'lwp-request/6.72 libwww-perl/6.72',
      'Ruby',
      'Faraday v2.9.0',
      'PHP/8.3.6',
      'GuzzleHttp/7',
      'Dart/3.4 (dart:io)',
      'RestSharp/110.2.0.0',
      'reqwest/0.11.23',
      'PycURL/7.45.2 libcurl/8.5.0 OpenSSL/3.0.13',
      'libcurl/8.5.0',
      'http.rb/5.1.1',
      'rest-client/2.1.0 (linux x86_64) ruby/3.2.2p53',
      'PostmanRuntime/7.39.0',
      'insomnia/9.2.0',
      'k6/0.51.0 (https://k6.io/)',
      // The same programs under the other names they go by.
      'python3-requests',
      'python-urllib3/2.2.1',
      'nodejs',
      // Windows' command line. The older one starts its name like a browser does.
      'PowerShell/7.4.1',
      'Mozilla/5.0 (Windows NT 10.0; Microsoft Windows 10.0.19045; en-US) PowerShell/7.4.1',
      'Mozilla/5.0 (Windows NT; Windows NT 10.0; en-US) WindowsPowerShell/5.1.19041.3031',
      // An iPhone or Mac app fetching an address by itself, with no page around it.
      'MyApp/1.0 CFNetwork/1410.0.3 Darwin/22.6.0',
      'MobileSafari/604.1 CFNetwork/1568.200.51 Darwin/24.1.0',
      // Browsers driven by a program, with nobody looking.
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Unknown; Linux x86_64) AppleWebKit/538.1 (KHTML, like Gecko) PhantomJS/2.1.1 Safari/538.1',
      // Any case, and a stray space in front.
      'CURL/8.5.0',
      ' python-requests/2.31.0',
    ];
    for (const ua of programs) {
      expect(isBotUserAgent(ua), ua).toBe(true);
      expect(contextFrom(facts({ userAgent: ua })), ua).toMatchObject({ bot: true, sendable: false, live: true });
    }
    // Each of these names is caught by itself, not by luck of another word beside it.
    const words = ['curl', 'Wget', 'python-requests', 'python-urllib', 'Go-http-client', 'node-fetch', 'axios', 'okhttp', 'Java', 'libwww-perl', 'PostmanRuntime', 'HeadlessChrome'];
    for (const word of [...words, 'reqwest', 'PycURL', 'libcurl', 'http.rb', 'rest-client', 'PowerShell', 'CFNetwork']) {
      expect(BOT_UA_RE.test(`${word}/1.0`), word).toBe(true);
    }
    // A program's name counts as a whole word, or with a number behind it. A longer word that only begins like one is something else.
    for (const name of ['python3', 'Java17', 'node_fetch/2']) expect(BOT_UA_RE.test(name), name).toBe(true);
    for (const name of ['Nodes/1.0', 'Gotham/2.0', 'Curling/3', 'JavaScript-Reader/1', 'httpxrb/1', 'Rubymine/2']) expect(BOT_UA_RE.test(name), name).toBe(false);
  });

  test('a phone whose name ends in "bot" is a person, and every robot named "bot" is still a robot', () => {
    // Cubot makes Android phones. Chrome on one of them puts the maker's name in its own.
    const phones = [
      'Mozilla/5.0 (Linux; Android 11; CUBOT KINGKONG 5 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (Linux; Android 13; CUBOT NOTE 21) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (Linux; Android 9; CUBOT_X19) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (Linux; Android 12; Cubot P60 Build/SP1A.210812.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.81 Mobile Safari/537.36 Instagram 359.0.0.59.89 Android',
    ];
    for (const ua of phones) {
      expect(isBotUserAgent(ua), ua).toBe(false);
      expect(contextFrom(facts({ userAgent: ua })), ua).toMatchObject({ bot: false, sendable: true });
    }
    const robots = [
      UA.googlebot,
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'Mozilla/5.0 (compatible; YouBot/1.0; +https://about.you.com/youbot/)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
      'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)',
      'UptimeRobot/2.0',
      'bot',
      'Bot/1.0',
      'ubot/1.0',
      'my-robot',
      // A crawler that borrows that phone's name is still a crawler.
      `${phones[0]} (compatible; Googlebot/2.1; +http://www.google.com/bot.html)`,
    ];
    for (const ua of robots) {
      expect(isBotUserAgent(ua), ua).toBe(true);
      expect(contextFrom(facts({ userAgent: ua })), ua).toMatchObject({ bot: true, sendable: false });
    }
  });

  test("a person's browser is never taken for a robot", () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
    const android = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.81 Mobile Safari/537.36';
    const browsers = [
      // Computers.
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0',
      'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      // Safari on iOS, and the other browsers on an iPhone or iPad.
      `${iphone} Version/18.1 Mobile/15E148 Safari/604.1`,
      'Mozilla/5.0 (iPad; CPU OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.7 Mobile/15E148 Safari/604.1',
      `${iphone} CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1`,
      `${iphone} FxiOS/133.0 Mobile/15E148 Safari/605.1.15`,
      `${iphone} Version/18.0 EdgiOS/131.0.2903.68 Mobile/15E148 Safari/605.1.15`,
      `${iphone} GSA/345.0.698284041 Mobile/15E148 Safari/604.1`,
      // Chrome on Android, Samsung Internet, and the other browsers on Android.
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918U) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (Linux; Android 13; SAMSUNG SM-A536U) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0',
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0',
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 OPR/86.0.0.0',
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile DuckDuckGo/5 Safari/537.36',
      android,
      UA.kindle,
      'Opera/9.80 (Android; Opera Mini/7.5.33361/191.273; U; en) Presto/2.12.423 Version/12.16',
      // The browsers inside the apps most ad clicks come from.
      `${iphone} Mobile/22B83 Instagram 359.0.0.29.89 (iPhone15,3; iOS 18_1; en_US; en; scale=3.00; 1290x2796; 668221923)`,
      `${android} Instagram 359.0.0.59.89 Android (34/14; 480dpi; 1080x2316; samsung; SM-S918U; dm3q; qcom; en_US; 669826120)`,
      `${iphone} Mobile/22B83 [FBAN/FBIOS;FBAV/491.0.0.48.107;FBBV/668030421;FBDV/iPhone15,3;FBMD/iPhone;FBSN/iOS;FBSV/18.1;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5;FBRV/671145567]`,
      `${android} [FB_IAB/FB4A;FBAV/491.0.0.57.75;]`,
      `${iphone} Mobile/22B83 [FBAN/MessengerLiteForiOS;FBAV/485.0.0.31.107;FBBV/664286114;FBDV/iPhone15,3;FBMD/iPhone;FBSN/iOS;FBSV/18.1;FBSS/3;FBID/phone;FBLC/en_US;FBOP/0]`,
      `${iphone} Mobile/15E148 musical_ly_37.5.0 JsSdk/2.0 NetType/WIFI Channel/App Store ByteLocale/en Region/US isDarkMode/0 WKWebView/1 RevealType/Dialog BytedanceWebview/d8a21c6 FalconTag/`,
      `${android} trill_370504 JsSdk/1.0 NetType/WIFI Channel/googleplay AppName/trill app_version/37.5.4 ByteLocale/en ByteFullLocale/en Region/US AppId/1180 BytedanceWebview/d8a21c6`,
      `${iphone} Version/18.1 Mobile/15E148 Snapchat/13.20.0.39 (like Safari/8619.2.8.10.6, panda)`,
      `${iphone} Mobile/15E148 [Pinterest/iOS]`,
      `${iphone} Mobile/15E148 [LinkedInApp]/9.30.5568`,
      // A program's name further along in a browser's own name proves nothing:
      // an app can add the library it was built with after the browser's part.
      `${android} okhttp/4.12.0`,
      `${android} MyShopApp/3.1 (Java/17; node; python)`,
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 curl/8.5.0',
    ];
    expect(browsers.length).toBeGreaterThanOrEqual(30);
    expect(new Set(browsers).size).toBe(browsers.length);
    for (const ua of browsers) {
      expect(isBotUserAgent(ua), ua).toBe(false);
      expect(contextFrom(facts({ userAgent: ua })), ua).toMatchObject({ bot: false, sendable: true });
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
      ["the showroom's video page, whoever has it open", { referer: 'https://www.mybusby.com/showroom/videos' }, 'internal'],
      ['robot', { userAgent: UA.googlebot }, 'bot'],
      ['test browser', { userAgent: UA.testBrowser }, 'bot'],
      ['a command-line tool', { userAgent: 'curl/8.5.0' }, 'bot'],
      ['a script', { userAgent: 'python-requests/2.31.0' }, 'bot'],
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
    for (const over of [{ cookie: 'bb_internal=0; bb_optout=0' }, { cookie: 'bb_internal=yes; xbb_optout=1' }, { secGpc: '0' }, { country: 'CA' }, { referer: 'https://www.mybusby.com/showroom' }, { referer: 'https://www.mybusby.com/showroom/videos-2' }]) {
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
      expect(ctx.meta).toEqual({});
      expect(ctx.clickIds).toEqual({});
      // Our own reading of where they came from stays: it names an ad, not a person.
      expect(ctx.channel).toBe('Instagram ad');
      expect(ctx.channelGroup).toBe('Paid Social');

      // The arrivals handed on to the routes hold no click id either, so nothing
      // a route does with them later can store or send one. Each keeps the kind
      // of id it had, and nothing of its value.
      const googleAd = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'sale', utm_term: 'mattress store', gad_campaignid: '2201', click_kinds: 'gclid', landing: '/sale-booking', at: '2026-12-01T10:00:00.000Z' };
      const metaAd = { campaign_id: '120212345', adset_id: '120298765', ad_id: '120255555', click_kinds: 'fbclid', referrer: 'https://l.instagram.com/', landing: '/', at: '2026-12-10T10:00:00.000Z' };
      expect(ctx.credited).toEqual(metaAd);
      expect(ctx.attribution).toEqual({ first: googleAd, last: metaAd, path: [googleAd, metaAd, DIRECT, OWN_EMAIL] });
      // So what is handed on still reads as the ad it was. Without the kind, this
      // arrival is a link from instagram.com: "Instagram (not an ad)", Organic Social.
      expect([channelLabel(ctx.credited!), channelGroup(ctx.credited)]).toEqual(['Instagram ad', 'Paid Social']);
      expect(ctx.attribution!.path!.map((t) => channelLabel(t))).toEqual(JOURNEY.path!.map((t) => channelLabel(t)));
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
      // The arrivals are kept, each without its click id and with the kind of id it had.
      expect(row.touches).toEqual([googleAd, metaAd, DIRECT, OWN_EMAIL]);
      // A report made from the saved row shares the credit as one made from the arrivals as sent.
      for (const model of ['first', 'last', 'linear'] as const) expect(creditPath(row.touches, model), model).toEqual(creditPath(JOURNEY.path!, model));
    }
  });

  test('an arrival known only by its click id is still what it was for an opted-out visitor', () => {
    // Opened in an app that sends no referrer, from a link with no tags: the click id is all there is.
    // [the id it came with, the name of its kind, the name and the bucket it has with the id and without]
    const cases: Array<[Partial<Touch>, string, string, ChannelGroup]> = [
      // A TikTok ad: only an ad click carries TikTok's id.
      [{ ttclid: 'E.C.P.Only_This' }, 'ttclid', 'TikTok ad', 'Paid Social'],
      // A Meta ad nobody tagged, known as one by the ad's own ids beside the click id.
      [{ fbclid: 'IwAR-Only_This', campaign_id: '120212345', ad_id: '120255555' }, 'fbclid', 'Facebook or Instagram ad', 'Paid Social'],
      // Meta's click id and nothing else: a post, the link in a profile, or an ad nobody tagged.
      // Not an ad for certain, so it is counted with the posts. Never as a typed address.
      [{ fbclid: 'IwAR-Only_This' }, 'fbclid', 'Facebook or Instagram (untagged link)', 'Organic Social'],
    ];
    for (const [id, kind, channel, group] of cases) {
      const arrival: Touch = { ...id, landing: '/sale-booking', at: '2026-12-10T10:00:00.000Z' };
      const search: Touch = { referrer: 'https://www.google.com/', landing: '/', at: '2026-12-05T10:00:00.000Z' };
      const attribution: Attribution = { first: search, last: arrival, path: [search, arrival, DIRECT] };
      const asked = contextFrom(facts({ attribution }));
      const optedOut = contextFrom(facts({ attribution, secGpc: '1' }));

      const kept = withoutClickIds(arrival);
      expect(kept.click_kinds, channel).toBe(kind);
      expect(optedOut, channel).toMatchObject({ optedOut: true, credited: kept, channel, channelGroup: group, clickIds: {} });
      expect(asked, channel).toMatchObject({ credited: arrival, channel, channelGroup: group });

      const row = contextRowFrom('booking', '4103', optedOut);
      expect(row.touches, channel).toEqual([search, kept, DIRECT]);
      expect(JSON.stringify(row), channel).not.toContain('Only_This');
      // Without the kind, the saved arrival is a landing page and a time (and
      // for the Meta ad the ad's ids, which say nothing without the click id).
      // It read as a typed address, stood back, and "First visit" and "Shared"
      // gave the booking to the search alone.
      const bare = { ...kept };
      delete bare.click_kinds;
      expect([isDirect(kept), isDirect(bare)], channel).toEqual([false, true]);
      for (const model of ['first', 'last', 'linear'] as const) {
        expect(creditPath(row.touches, model), `${channel}, ${model}`).toEqual(creditPath(attribution.path!, model));
      }
      expect(creditPath(row.touches, 'linear').map((s) => channelGroup(row.touches[s.index])), channel).toEqual(['Organic Search', group]);
    }
  });

  test("a visitor from the link in our Instagram profile is counted with the posts, never as an ad", () => {
    // Instagram adds Meta's click id to the link in a profile as it does to an
    // ad's. The bio page (/linkinbio) is where that link lands.
    const at = '2026-12-10T10:00:00.000Z';
    const fromBio: Touch = { fbclid: 'IwAR-Bio_Link', referrer: 'https://l.instagram.com/', landing: '/linkinbio', at };
    const plain = contextFrom(facts({ attribution: { first: fromBio, last: fromBio, path: [fromBio] } }));
    expect(plain).toMatchObject({ credited: fromBio, channel: 'Instagram (untagged link)', channelGroup: 'Organic Social' });
    // It was "Instagram ad" in Paid Social, where it lowered the cost of a booking from the real ads.
    expect(nameBefore(fromBio)).toBe('Instagram ad');
    // The same visit without the click id (an app that adds none) lands in the same bucket.
    expect(channelGroup({ referrer: fromBio.referrer, landing: fromBio.landing, at })).toBe('Organic Social');

    // Once the visitor presses one of that page's tagged buttons, the browser
    // fills the tags in (lib/attribution.ts, tests/tracking-attribution.spec.ts).
    // The click id is still there, and the arrival is named as the post it is.
    const named: Touch = { ...fromBio, utm_source: 'instagram', utm_medium: 'social', utm_campaign: 'bio' };
    const filled = contextFrom(facts({ attribution: { first: fromBio, last: named, path: [named] } }));
    expect(filled).toMatchObject({ credited: named, channel: 'Instagram (not an ad)', channelGroup: 'Organic Social' });
    const row = contextRowFrom('booking', '4104', filled);
    expect(row).toMatchObject({ channel: 'Instagram (not an ad)', channel_group: 'Organic Social', utm_source: 'instagram', utm_campaign: 'bio', landing: '/linkinbio' });
    // An opted-out visitor's arrival holds only the kind of the id, and reads the same.
    for (const arrival of [fromBio, named]) {
      const quiet = contextFrom(facts({ secGpc: '1', attribution: { last: arrival, path: [arrival] } }));
      expect(quiet.credited).toEqual(withoutClickIds(arrival));
      expect([quiet.channel, quiet.channelGroup]).toEqual([channelLabel(arrival), 'Organic Social']);
    }
    // A real ad from the same place is still an ad: tagged, or with the ad's own ids.
    for (const ad of [{ ...fromBio, utm_medium: 'paid_social' }, { ...fromBio, campaign_id: '120212345' }] as Touch[]) {
      expect([channelLabel(ad), channelGroup(ad)], JSON.stringify(ad)).toEqual(['Instagram ad', 'Paid Social']);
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
      // Known, and sent with the booking's own event, but not kept: nothing reads it back.
      ga_session_id: null,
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

test.describe('the first visit, saved with a conversion for its date', () => {
  // Typed the address on Nov 20. The browser remembers that as the first visit,
  // and lists only the arrivals that came from somewhere after it.
  const TYPED: Touch = { landing: '/', at: '2026-11-20T10:00:00.000Z' };
  const LISTED = [GOOGLE_AD, META_AD, DIRECT, OWN_EMAIL];
  const saved = (attribution: Attribution, over: Partial<RequestFacts> = {}) => contextRowFrom('booking', '4201', contextFrom(facts({ attribution, ...over })));

  test('a first visit made by typing the address is saved in front of the arrivals', () => {
    const attribution: Attribution = { first: TYPED, last: META_AD, path: LISTED };
    const row = saved(attribution);
    expect(row.touches).toEqual([{ ...TYPED, date_only: true }, ...LISTED]);
    // Nothing else about the row or the visitor changes: the ad still has the booking.
    const without = contextFrom(facts({ attribution: { last: META_AD, path: LISTED } }));
    const ctx = contextFrom(facts({ attribution }));
    expect({ credited: ctx.credited, channel: ctx.channel, channelGroup: ctx.channelGroup }).toEqual({ credited: META_AD, channel: 'Instagram ad', channelGroup: 'Paid Social' });
    expect({ credited: ctx.credited, channel: ctx.channel, channelGroup: ctx.channelGroup }).toEqual({ credited: without.credited, channel: without.channel, channelGroup: without.channelGroup });
    expect({ ...row, touches: [] }).toEqual({ ...contextRowFrom('booking', '4201', without), touches: [] });
    // The sent arrivals themselves are handed on as they came.
    expect(ctx.attribution).toEqual(attribution);
  });

  test('only a first visit that is missing from the list and came before all of it', () => {
    // It is one of the listed arrivals already.
    expect(saved({ first: GOOGLE_AD, last: META_AD, path: LISTED }).touches).toEqual(LISTED);
    expect(saved({ first: META_AD, path: LISTED }).touches).toEqual(LISTED);
    // After 90 days the browser starts its first visit afresh. That one is newer
    // than what is listed, and says nothing about when the visitor first came.
    const afresh: Touch = { landing: '/', at: '2026-12-12T10:00:00.000Z' };
    expect(saved({ first: afresh, last: META_AD, path: LISTED }).touches).toEqual(LISTED);
    expect(saved({ first: { landing: '/', at: GOOGLE_AD.at }, path: LISTED }).touches).toEqual(LISTED);
    // A time that cannot be read cannot be shown to be the earliest.
    for (const at of [undefined, 'last tuesday', '']) expect(saved({ first: { landing: '/first', at }, path: LISTED }).touches, String(at)).toEqual(LISTED);
    expect(saved({ first: TYPED, path: [{ utm_source: 'partner', landing: '/' }] }).touches).toEqual([{ utm_source: 'partner', landing: '/' }]);
    // With no list at all, the first and the latest arrival are the list, as before.
    expect(saved({ first: TYPED, last: META_AD }).touches).toEqual([TYPED, META_AD]);
    expect(saved({ first: TYPED }).touches).toEqual([TYPED]);
    // The earliest listed arrival is what it is compared with, wherever it sits.
    const early: Touch = { utm_source: 'partner', utm_medium: 'referral', landing: '/', at: '2026-11-10T10:00:00.000Z' };
    expect(saved({ first: TYPED, path: [GOOGLE_AD, early] }).touches).toEqual([GOOGLE_AD, early]);
  });

  test('a first visit that was an ad and has dropped off the end of a long list is saved the same way', () => {
    const firstAd: Touch = { gclid: 'Cj0-very_first', utm_source: 'google', utm_medium: 'cpc', landing: '/sale-booking', at: '2026-10-01T10:00:00.000Z' };
    const many = Array.from({ length: 20 }, (_, i): Touch => ({ utm_source: 'partner', utm_campaign: `c${i}`, landing: '/', at: `2026-12-${String(i + 1).padStart(2, '0')}T10:00:00.000Z` }));
    const row = saved({ first: firstAd, last: many[19], path: many });
    expect(row.touches).toHaveLength(21);
    expect(row.touches[0]).toEqual({ ...firstAd, date_only: true });
    expect(row.touches.slice(1)).toEqual(many);
    // It is there for its date. The credit is shared over the 20 listed arrivals, as it always was.
    for (const model of ['first', 'last', 'linear'] as const) {
      expect(creditPath(row.touches, model).map((s) => [row.touches[s.index], s.weight]), model).toEqual(creditPath(many, model).map((s) => [many[s.index], s.weight]));
    }
    expect(row).toMatchObject({ channel: 'partner', utm_campaign: 'c19' });

    // For an opted-out visitor it loses its click id like every other arrival.
    const quiet = saved({ first: firstAd, last: many[19], path: many }, { secGpc: '1' });
    expect(quiet.touches[0]).toEqual({ utm_source: 'google', utm_medium: 'cpc', landing: '/sale-booking', at: '2026-10-01T10:00:00.000Z', click_kinds: 'gclid', date_only: true });
    expect(JSON.stringify(quiet)).not.toContain('Cj0-very_first');
  });

  test('only the server marks an entry as there for its date', () => {
    // A browser that sends the mark on its own arrivals does not get them left out of the credit.
    const marked = { ...GOOGLE_AD, date_only: true };
    const sent = sanitizeAttribution({ first: marked, last: marked, path: [marked, { ...META_AD, date_only: 'yes' }] });
    expect(sent).toEqual({ first: GOOGLE_AD, last: GOOGLE_AD, path: [GOOGLE_AD, META_AD] });
    expect(saved({ first: marked, path: [marked, META_AD] }).touches).toEqual([GOOGLE_AD, META_AD]);
    // Read back from our own records, the mark is kept: that is where the reports find it.
    expect(sanitizeTouch({ ...TYPED, date_only: true })).toEqual({ ...TYPED, date_only: true });
    expect(sanitizeTouch({ ...TYPED, date_only: 'true' })).toEqual(TYPED);
    expect(sanitizeTouch({ date_only: true })).toBeUndefined();
  });

  test('whatever the arrivals, saving the first visit changes nothing about who gets the credit', () => {
    // Every kind of arrival the credit rules tell apart.
    const kinds: Touch[] = [
      { gclid: 'g', utm_source: 'google', utm_medium: 'cpc', landing: '/sale-booking' },
      { fbclid: 'f', landing: '/' },
      { click_kinds: 'ttclid', landing: '/' },
      { referrer: 'https://www.google.com/', landing: '/blog' },
      { landing: '/appointment' },
      { utm_campaign: 'half-tagged', landing: '/studio' },
      { utm_source: 'busby', utm_medium: 'email', landing: '/appointment', owned: true },
      { referrer: 'https://www.paypal.com/checkoutnow', landing: '/checkout/success' },
    ];
    const day = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 86_400_000).toISOString();
    // As the server holds it after its own cleaning, so two of them can be compared letter for letter.
    const arrival = (kind: Touch, over: Partial<Touch>): Touch => sanitizeTouch({ ...kind, ...over })!;
    // Every list of one to four of them, oldest first, a day apart from Nov 11.
    let lists: Touch[][] = [[]];
    const paths: Touch[][] = [];
    for (let length = 1; length <= 4; length++) {
      lists = lists.flatMap((list) => kinds.map((kind) => [...list, arrival(kind, { at: day(10 + list.length) })]));
      paths.push(...lists);
    }
    expect(paths).toHaveLength(8 + 64 + 512 + 4096);
    // The first visit the browser remembers beside the list: none, one of each
    // kind from before the list began, one from after it began, or the list's own first arrival.
    const firsts = (path: Touch[]): Array<Touch | undefined> => [
      undefined,
      ...kinds.map((kind) => arrival(kind, { landing: '/first', at: day(1) })),
      arrival({}, { landing: '/first', at: day(12) }),
      path[0],
    ];

    const view = (list: Touch[], shares: Array<{ index: number; weight: number }>) => shares.map((s) => [list[s.index], s.weight]);
    const broken: string[] = [];
    let headed = 0;
    let checked = 0;
    for (const path of paths) {
      // How it was before the first visit was saved: the list alone decided everything.
      const before = {
        credited: creditedArrival({ path }),
        first: view(path, creditPath(path, 'first')),
        last: view(path, creditPath(path, 'last')),
        linear: view(path, creditPath(path, 'linear')),
      };
      for (const first of firsts(path)) {
        const ctx = contextFrom(facts({ attribution: { first, last: path[path.length - 1], path } }));
        const row = contextRowFrom('booking', '4202', ctx);
        const head = row.touches[0]?.date_only ? row.touches[0] : undefined;
        const expectHead = Boolean(first && first !== path[0] && first.at === day(1));
        const after = {
          credited: ctx.credited,
          first: view(row.touches, creditPath(row.touches, 'first')),
          last: view(row.touches, creditPath(row.touches, 'last')),
          linear: view(row.touches, creditPath(row.touches, 'linear')),
        };
        const same =
          JSON.stringify(after) === JSON.stringify(before) &&
          ctx.channel === channelLabel(before.credited!) &&
          ctx.channelGroup === channelGroup(before.credited) &&
          row.channel === ctx.channel &&
          row.channel_group === ctx.channelGroup &&
          // The saved credit and the report by "the last ad or link" still name the same arrival.
          JSON.stringify(after.last) === JSON.stringify([[ctx.credited, 1]]) &&
          JSON.stringify(row.touches.slice(head ? 1 : 0)) === JSON.stringify(path) &&
          Boolean(head) === expectHead &&
          (!head || JSON.stringify(head) === JSON.stringify(sanitizeTouch({ ...first, date_only: true }))) &&
          row.touches.filter((t) => t.date_only).length === (head ? 1 : 0);
        if (!same) broken.push(JSON.stringify({ first, path }));
        if (head) headed += 1;
        checked += 1;
      }
    }
    expect(broken.slice(0, 5)).toEqual([]);
    expect(checked).toBe(paths.length * 11);
    // Eight of the eleven first visits are saved in front of every list.
    expect(headed).toBe(paths.length * 8);

    // The cases the rule about standing back does not settle by itself: a first
    // visit by typed address before a list of nothing but our own emails.
    const typed: Touch = { landing: '/', at: day(1) };
    const ownEmail: Touch = { utm_source: 'busby', utm_medium: 'email', landing: '/appointment', owned: true, at: day(11) };
    const headedList = contextRowFrom('booking', '4203', contextFrom(facts({ attribution: { first: typed, path: [ownEmail] } }))).touches;
    expect(headedList).toEqual([{ ...typed, date_only: true }, ownEmail]);
    for (const model of ['first', 'last', 'linear'] as const) expect(creditPath(headedList, model), model).toEqual([{ index: 1, weight: 1 }]);
    // The same typed visit as an ordinary entry of a list (a page opened before
    // the list was kept sends it that way) is shared with, as it always was.
    expect(creditPath([typed, ownEmail], 'first')).toEqual([{ index: 0, weight: 1 }]);
    expect(creditPath([typed, ownEmail], 'linear').map((s) => s.index)).toEqual([0, 1]);
    // An entry kept for its date gets the credit only when it is all there is. The site never saves such a list.
    expect(creditPath([{ ...typed, date_only: true }], 'last')).toEqual([{ index: 0, weight: 1 }]);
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
  // Meta adds its click id to every link clicked in Facebook or Instagram, ads
  // and posts alike. It proves an ad only on a link that says it is a Meta ad:
  // a paid or banner medium with a source that is empty or Meta's...
  ['Meta click id on a tagged ad', { fbclid: 'x', utm_source: 'ig', utm_medium: 'paid' }, 'Paid Social'],
  ['Meta click id, paid medium, no source', { fbclid: 'x', utm_medium: 'cpc' }, 'Paid Social'],
  ['Meta click id on a Meta banner', { fbclid: 'x', utm_source: 'facebook', utm_medium: 'display' }, 'Paid Social'],
  ['Meta click id, source written as an address', { fbclid: 'x', utm_source: 'l.instagram.com', utm_medium: 'paid_social' }, 'Paid Social'],
  // The source may name Meta's site in somebody's own words. Each of these was in "Paid Other", so a Meta ad
  // tagged by hand left Paid Social although it said more about itself than the same link without its medium.
  ['Meta click id, "facebook_ads" as the source, with ad ids', { fbclid: 'x', utm_source: 'facebook_ads', utm_medium: 'cpc', campaign_id: '120212345', ad_id: '120255555' }, 'Paid Social'],
  ['Meta click id, "meta_ads" as the source', { fbclid: 'x', utm_source: 'meta_ads', utm_medium: 'paid' }, 'Paid Social'],
  ['Meta click id, "FacebookAds" as the source', { fbclid: 'x', utm_source: 'FacebookAds', utm_medium: 'cpc' }, 'Paid Social'],
  ['Meta click id, a source only its author knows, with ad ids', { fbclid: 'x', utm_source: 'spring-push', utm_medium: 'cpc', ad_id: '120255555' }, 'Paid Social'],
  // ...or no medium and the ids a tagged Meta ad adds.
  ['Meta click id with the ad\'s own ids', { fbclid: 'x', campaign_id: '120212345', adset_id: '120298765', ad_id: '120255555', referrer: 'https://l.instagram.com/' }, 'Paid Social'],
  ['Meta click id with utm_id alone', { fbclid: 'x', utm_id: '120212345' }, 'Paid Social'],
  ['Meta click id with ad ids, source facebook', { fbclid: 'x', utm_source: 'facebook', ad_id: '120255555' }, 'Paid Social'],
  ['Meta click id with ad ids, source in somebody\'s own words', { fbclid: 'x', utm_source: 'FacebookAds', ad_id: '120255555' }, 'Paid Social'],
  ['the kind of a Meta click id that was taken out, with ad ids', { click_kinds: 'fbclid', ad_id: '120255555', landing: '/' }, 'Paid Social'],
  // With no tags and no ad ids it cannot be told from a post. Counted with the
  // posts, and never as a direct visit, also when the app sent no referring site.
  ['Meta click id, no tags', { fbclid: 'x' }, 'Organic Social'],
  ['Meta click id, no tags, from Instagram', { fbclid: 'x', referrer: 'https://l.instagram.com/' }, 'Organic Social'],
  ['Meta click id, no tags, on our Instagram bio page', { fbclid: 'x', referrer: 'https://l.instagram.com/', landing: '/linkinbio' }, 'Organic Social'],
  ['Meta click id, no tags, from Facebook', { fbclid: 'x', referrer: 'https://l.facebook.com/l.php' }, 'Organic Social'],
  ['only the kind of a Meta click id', { click_kinds: 'fbclid', landing: '/' }, 'Organic Social'],
  ['Meta click id and only a campaign name', { fbclid: 'x', utm_campaign: 'spring' }, 'Organic Social'],
  // A product's address copied from a free listing on Google still carries the listing's id. Shared on Facebook it is
  // a link clicked there like any other. These were in "Organic Shopping", named for Facebook or for Google.
  ['a product address copied from Google and shared on Facebook', { fbclid: 'x', srsltid: 'y' }, 'Organic Social'],
  ['the same, from Facebook', { fbclid: 'x', srsltid: 'y', referrer: 'https://l.facebook.com/l.php' }, 'Organic Social'],
  ['the same, with only the kinds of the ids left', { click_kinds: 'fbclid srsltid', referrer: 'https://l.instagram.com/' }, 'Organic Social'],
  ['the same, tagged as a post', { fbclid: 'x', srsltid: 'y', utm_source: 'facebook', utm_medium: 'social' }, 'Organic Social'],
  ['the same, tagged as a partner\'s link', { fbclid: 'x', srsltid: 'y', utm_source: 'partner', utm_medium: 'referral' }, 'Referral'],
  ['Meta click id on a visit that came through a payment page', { fbclid: 'x', referrer: 'https://www.paypal.com/checkoutnow' }, 'Organic Social'],
  // With tags that name another platform, the tags decide. The id only says the link was passed on there.
  ['a Google ad passed on in Facebook', { fbclid: 'x', utm_source: 'google', utm_medium: 'cpc' }, 'Paid Search'],
  ['a Bing ad passed on in Facebook', { fbclid: 'x', utm_source: 'bing', utm_medium: 'cpc' }, 'Paid Search'],
  ['a Google banner passed on in Facebook', { fbclid: 'x', utm_source: 'google', utm_medium: 'display' }, 'Display'],
  ['a TikTok ad passed on in Instagram', { fbclid: 'x', utm_source: 'tiktok', utm_medium: 'paid_social' }, 'Paid Social'],
  ['a partner\'s ad passed on in Facebook', { fbclid: 'x', utm_source: 'partner', utm_medium: 'cpc' }, 'Paid Other'],
  ['a partner\'s banner passed on in Facebook', { fbclid: 'x', utm_source: 'partner', utm_medium: 'display' }, 'Display'],
  ['ad ids on a link that names another platform', { fbclid: 'x', utm_source: 'tiktok', campaign_id: '7' }, 'Organic Social'],
  ['ad ids on a link that names a search engine', { fbclid: 'x', utm_source: 'google', utm_id: '7' }, 'Organic Search'],
  ['ad ids on a link that names a partner', { fbclid: 'x', utm_source: 'partner', utm_id: '7' }, 'Referral'],
  ['a source only its author knows, and no ad ids', { fbclid: 'x', utm_source: 'spring-push', utm_medium: 'cpc' }, 'Paid Other'],
  ['a Google ad in somebody\'s own words, passed on in Facebook', { fbclid: 'x', utm_source: 'google_ads', utm_medium: 'cpc', utm_id: '7' }, 'Paid Other'],
  ['Meta click id, source google, no medium', { fbclid: 'x', utm_source: 'google' }, 'Organic Search'],
  // With a medium that is not an ad's, the tags decide as well.
  ['Meta click id on an ordinary post', { fbclid: 'x', utm_source: 'facebook', utm_medium: 'social' }, 'Organic Social'],
  ['Meta click id on a shared email link', { fbclid: 'x', utm_source: 'newsletter', utm_medium: 'email' }, 'Email'],
  ['Meta click id on a partner\'s link', { fbclid: 'x', utm_source: 'partner', utm_medium: 'referral' }, 'Referral'],
  ['Meta click id, medium social, no source', { fbclid: 'x', utm_medium: 'social' }, 'Organic Social'],
  ['Meta click id, source facebook, no medium, no ad ids', { fbclid: 'x', utm_source: 'facebook' }, 'Organic Social'],
  // Next to a click id only an ad carries, or Google's own marks, that one decides.
  ['Meta click id next to a TikTok click id', { fbclid: 'x', ttclid: 'y' }, 'Paid Social'],
  ['Meta click id next to a Google click id', { fbclid: 'x', gclid: 'y' }, 'Paid Search'],
  ['Meta click id next to a Google ad mark', { fbclid: 'x', gad_source: '1' }, 'Paid Search'],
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
  // Ours: a banner on one of Meta's sites is a social ad before anybody has clicked it, as it is with Meta's click id.
  // Google calls it a banner ad, and so did these.
  ['facebook / display', { utm_source: 'facebook', utm_medium: 'display' }, 'Paid Social'],
  ['ig / banner', { utm_source: 'ig', utm_medium: 'banner' }, 'Paid Social'],
  ['facebook_ads / cpm', { utm_source: 'facebook_ads', utm_medium: 'cpm' }, 'Paid Social'],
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
  // A search made in the Google app on an Android phone arrives under the app's name, not google.com.
  ['came from the Google app on Android', { referrer: 'android-app://com.google.android.googlequicksearchbox/' }, 'Organic Search'],
  ['came from the Gmail app on Android', { referrer: 'android-app://com.google.android.gm/' }, 'Referral'],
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
      print_ad: 'other',
    };
    const BY_KIND: Record<string, Record<'search' | 'social' | 'other', ChannelGroup>> = {
      cpc: { search: 'Paid Search', social: 'Paid Social', other: 'Paid Other' },
      referral: { search: 'Organic Search', social: 'Organic Social', other: 'Referral' },
    };
    const offline: readonly string[] = UTM_VOCAB.offlineMediums;

    const expected = (source: string, medium: string): ChannelGroup => {
      if (source === UTM_VOCAB.ownedSource) return 'Own';
      if (offline.includes(medium)) return 'Offline';
      // A banner on one of Meta's sites is a social ad, clicked there or not.
      if (medium === 'display' && (source === 'facebook' || source === 'instagram')) return 'Paid Social';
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

const META_NAMES_BEFORE = new Map([
  ['ig', 'Instagram'],
  ['instagram', 'Instagram'],
  ['fb', 'Facebook'],
  ['facebook', 'Facebook'],
  ['meta', 'Meta'],
  ['an', 'Meta Audience Network'],
  ['msg', 'Messenger'],
  ['messenger', 'Messenger'],
]);
/** The names a Meta site gives a visit now: the same, and Threads by the short form Meta's own ad links write. */
const META_NAMES_NOW = new Map([...META_NAMES_BEFORE, ['th', 'Threads']]);
const PAID_MEDIUMS_BEFORE = new Set(['paid', 'cpc', 'ppc', 'paidsocial', 'paid_social', 'paid-social', 'ads', 'ad', 'display']);

/**
 * `channelLabel` as it stood before this upgrade (lib/attribution.ts at commit
 * a1223b3), copied line for line. It named every booking and order saved until
 * now, so the new rules are run beside it further down, and every difference
 * between the two has to be one that was meant.
 */
function nameBefore(t: Touch): string {
  const source = t.utm_source?.toLowerCase();
  const medium = t.utm_medium?.toLowerCase();
  const paid = medium ? PAID_MEDIUMS_BEFORE.has(medium) : false;
  let ref: string | undefined;
  try {
    ref = t.referrer ? new URL(t.referrer).hostname.replace(/^www\./, '').toLowerCase() : undefined;
  } catch {
    ref = undefined;
  }
  const metaName = source ? META_NAMES_BEFORE.get(source) : undefined;

  if (t.gclid || t.gbraid || t.wbraid || (source === 'google' && paid)) return 'Google ad';
  if (metaName) return paid || t.fbclid ? `${metaName} ad` : `${metaName} (not an ad)`;
  if (t.fbclid) {
    if (ref?.includes('instagram')) return 'Instagram ad';
    if (ref?.includes('facebook') || ref === 'fb.me' || ref === 'm.facebook.com') return 'Facebook ad';
    return 'Facebook or Instagram ad';
  }
  if ((source === 'bing' || source === 'microsoft') && paid) return 'Microsoft (Bing) ad';
  if (source) return `${t.utm_source}${t.utm_medium ? ` / ${t.utm_medium}` : ''}`;
  if (ref) {
    if (/(^|\.)google\./.test(ref)) return 'Google search (not an ad)';
    if (ref.includes('bing.com')) return 'Bing search (not an ad)';
    if (ref.includes('duckduckgo') || ref.includes('yahoo.')) return 'Web search (not an ad)';
    if (ref.includes('instagram.com')) return 'Instagram (not an ad)';
    if (ref.includes('facebook.com')) return 'Facebook (not an ad)';
    if (ref.includes('yelp.')) return 'Yelp';
    return `Link on ${ref}`;
  }
  return 'Direct visit, typed the address or a bookmark';
}

/**
 * What `channelLabel` answered before this change, for touches made of the keys
 * the site stored then. Taken by running the old function (lib/attribution.ts
 * at commit a1223b3, `nameBefore` above) on each touch. These names are saved
 * with every order and booking; if one changed, the same source would show as
 * two rows in a report.
 * Some were changed all the same, on purpose, and each of those rows says what
 * it used to be. The test that runs the old rules beside the new ones lists
 * them all again with their old names, so a row cannot change unnoticed.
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
  // Changed on purpose. Meta adds its click id to every link clicked in
  // Facebook, so on a link that names no ad it proves none. Was "Facebook ad".
  [{ utm_source: 'facebook', fbclid: 'xyz' }, 'Facebook (not an ad)'],
  // The same link with a paid medium, or with a Meta ad's own ids, is the ad it always was.
  [{ utm_source: 'facebook', utm_medium: 'cpc', fbclid: 'xyz' }, 'Facebook ad'],
  [{ utm_source: 'facebook', utm_id: '120212345', fbclid: 'xyz' }, 'Facebook ad'],
  [{ utm_source: 'facebook', utm_medium: 'social' }, 'Facebook (not an ad)'],
  // Changed on purpose. It used to read "Facebook (not an ad)" while the same
  // link sat in the Email bucket (the medium decides the bucket). A name must
  // not deny its own bucket, so the medium now names the link as well. Hardly
  // any link is tagged this way.
  [{ utm_source: 'facebook', utm_medium: 'email' }, 'Email'],
  [{ utm_source: 'meta', utm_medium: 'ads' }, 'Meta ad'],
  [{ utm_source: 'an', utm_medium: 'paid' }, 'Meta Audience Network ad'],
  [{ utm_source: 'msg' }, 'Messenger (not an ad)'],
  [{ utm_source: 'messenger', utm_medium: 'ad' }, 'Messenger ad'],
  // Changed on purpose, both. "th" is what Meta's ad links write for Threads. They were
  // "th / paid_social" and "Facebook or Instagram ad", beside a proper name for every other place Meta shows an ad.
  [{ utm_source: 'th', utm_medium: 'paid_social' }, 'Threads ad'],
  [{ utm_source: 'th', utm_medium: 'paid_social', utm_id: '120212345', fbclid: 'xyz' }, 'Threads ad'],
  // Changed on purpose, all six. Meta's click id with no tags and no ad ids
  // cannot be told from a post or a profile link. Each of these was a
  // "Facebook or Instagram ad", an "Instagram ad" or a "Facebook ad".
  [{ fbclid: 'xyz' }, 'Facebook or Instagram (untagged link)'],
  [{ fbclid: 'xyz', referrer: 'https://l.instagram.com/' }, 'Instagram (untagged link)'],
  [{ fbclid: 'xyz', referrer: 'https://m.facebook.com/' }, 'Facebook (untagged link)'],
  [{ fbclid: 'xyz', referrer: 'https://l.facebook.com/l.php' }, 'Facebook (untagged link)'],
  [{ fbclid: 'xyz', referrer: 'https://fb.me/' }, 'Facebook (untagged link)'],
  [{ fbclid: 'xyz', referrer: 'https://www.google.com/' }, 'Facebook or Instagram (untagged link)'],
  // With the ad's own ids, or a paid medium, they are the ads they always were.
  [{ fbclid: 'xyz', utm_id: '120212345' }, 'Facebook or Instagram ad'],
  [{ fbclid: 'xyz', utm_id: '120212345', referrer: 'https://l.instagram.com/' }, 'Instagram ad'],
  [{ fbclid: 'xyz', utm_medium: 'cpc', referrer: 'https://m.facebook.com/' }, 'Facebook ad'],
  [{ utm_source: 'bing', utm_medium: 'cpc' }, 'Microsoft (Bing) ad'],
  [{ utm_source: 'microsoft', utm_medium: 'ppc' }, 'Microsoft (Bing) ad'],
  [{ utm_source: 'bing' }, 'bing'],
  [{ utm_source: 'bing', utm_medium: 'organic' }, 'bing / organic'],
  // Changed on purpose, the next four. No pair of source and medium the link
  // builder offers shows its raw tags any more. They were "tiktok / cpc",
  // "TikTok / Paid_Social", "yelp / referral" and "nextdoor / social".
  [{ utm_source: 'tiktok', utm_medium: 'cpc' }, 'TikTok ad'],
  [{ utm_source: 'TikTok', utm_medium: 'Paid_Social', utm_campaign: 'x' }, 'TikTok ad'],
  [{ utm_source: 'yelp', utm_medium: 'referral' }, 'Yelp'],
  [{ utm_source: 'newsletter' }, 'newsletter'],
  [{ utm_source: 'partner', utm_medium: 'banner' }, 'partner / banner'],
  [{ utm_source: 'nextdoor', utm_medium: 'social', referrer: 'https://nextdoor.com/' }, 'Nextdoor (not an ad)'],
  // A source alone, and a medium the builder does not offer, show as typed, as before.
  [{ utm_source: 'tiktok' }, 'tiktok'],
  [{ utm_source: 'tiktok', utm_medium: 'organic' }, 'tiktok / organic'],
  [{ referrer: 'https://www.google.com/' }, 'Google search (not an ad)'],
  [{ referrer: 'https://www.google.co.uk/search' }, 'Google search (not an ad)'],
  // Changed on purpose. Gmail is not a search, and the bucket never took it
  // for one: it sat under "Link on another site" with the name "Google search
  // (not an ad)" below it. The name asks the bucket's question now.
  [{ referrer: 'https://mail.google.com/mail/u/0/' }, 'Link on mail.google.com'],
  // Changed on purpose. Gemini's address used to read "Google search (not an
  // ad)", only because it ends in google.com. It is an AI assistant, as its
  // bucket (above) always said, and too few bookings carry the old name for
  // two rows in a report to matter.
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
  [{ utm_medium: 'email', referrer: 'https://www.google.com/' }, 'Google search (not an ad)'],
  // Changed on purpose, with Gmail above: Gmail has no name of its own any
  // more, so the medium names the visit. Was "Google search (not an ad)".
  [{ utm_medium: 'email', referrer: 'https://mail.google.com/' }, 'Email'],
];

/** The rows of the table above that were changed on purpose, each with the name the old rules gave it. */
const OLD_LABELS_CHANGED: Array<[Touch, string]> = [
  [{ utm_source: 'facebook', fbclid: 'xyz' }, 'Facebook ad'],
  [{ utm_source: 'facebook', utm_medium: 'email' }, 'Facebook (not an ad)'],
  [{ utm_source: 'th', utm_medium: 'paid_social' }, 'th / paid_social'],
  [{ utm_source: 'th', utm_medium: 'paid_social', utm_id: '120212345', fbclid: 'xyz' }, 'Facebook or Instagram ad'],
  [{ fbclid: 'xyz' }, 'Facebook or Instagram ad'],
  [{ fbclid: 'xyz', referrer: 'https://l.instagram.com/' }, 'Instagram ad'],
  [{ fbclid: 'xyz', referrer: 'https://m.facebook.com/' }, 'Facebook ad'],
  [{ fbclid: 'xyz', referrer: 'https://l.facebook.com/l.php' }, 'Facebook ad'],
  [{ fbclid: 'xyz', referrer: 'https://fb.me/' }, 'Facebook ad'],
  [{ fbclid: 'xyz', referrer: 'https://www.google.com/' }, 'Facebook or Instagram ad'],
  [{ utm_source: 'tiktok', utm_medium: 'cpc' }, 'tiktok / cpc'],
  [{ utm_source: 'TikTok', utm_medium: 'Paid_Social', utm_campaign: 'x' }, 'TikTok / Paid_Social'],
  [{ utm_source: 'yelp', utm_medium: 'referral' }, 'yelp / referral'],
  [{ utm_source: 'nextdoor', utm_medium: 'social', referrer: 'https://nextdoor.com/' }, 'nextdoor / social'],
  [{ referrer: 'https://mail.google.com/mail/u/0/' }, 'Google search (not an ad)'],
  [{ referrer: 'https://gemini.google.com/app' }, 'Google search (not an ad)'],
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
  // A Google click id still comes first, as before.
  [{ gclid: 'x', msclkid: 'y' }, 'Google ad'],
  [{ gclid: 'x', fbclid: 'y' }, 'Google ad'],
  // A click id only an ad carries names the arrival before Meta's does: Meta's
  // is on every link clicked in Facebook or Instagram. This read "Facebook or
  // Instagram ad".
  [{ fbclid: 'x', ttclid: 'y' }, 'TikTok ad'],
  // The marks Google Ads adds to every ad's landing address, with no click id
  // beside them: all an opted-out browser keeps of an ad click.
  [{ gad_source: '1' }, 'Google ad'],
  [{ gad_campaignid: '2201', landing: '/sale-booking' }, 'Google ad'],
  [{ gad_source: '1', gad_campaignid: '2201', referrer: 'https://www.google.com/' }, 'Google ad'],
  [{ gad_source: '1', utm_source: 'newsletter', utm_medium: 'email' }, 'Google ad'],
  [{ gad_source: '1', ttclid: 'x' }, 'TikTok ad'],
  // Meta's click id beside them proves no other ad, so the marks still say whose ad it was.
  // With a Meta ad's own ids it does. The first of these read "Facebook or Instagram ad".
  [{ gad_source: '1', fbclid: 'x' }, 'Google ad'],
  [{ gad_source: '1', fbclid: 'x', ad_id: '120255555' }, 'Facebook or Instagram ad'],
  // Known by nothing but Google's display click id, or its free-listing id.
  // Both used to read "Direct visit, typed the address or a bookmark".
  [{ dclid: 'x' }, 'Google display ad'],
  [{ dclid: 'x', landing: '/', at: '2026-06-01T12:00:00.000Z' }, 'Google display ad'],
  [{ srsltid: 'x' }, 'Google free listing'],
  [{ srsltid: 'x', utm_campaign: 'spring' }, 'Google free listing'],
  // Tags, or the site the visit came from, still name it first. Next to one of
  // these two ids the link builder's words are shown as typed: the bucket goes
  // by the id, and raw tags claim nothing.
  [{ dclid: 'x', utm_source: 'partner', utm_medium: 'banner' }, 'partner / banner'],
  [{ dclid: 'x', utm_source: 'tiktok', utm_medium: 'social' }, 'tiktok / social'],
  [{ srsltid: 'x', utm_source: 'partner', utm_medium: 'referral' }, 'partner / referral'],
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
  // The link builder's own words, however they are typed. Each showed its raw tags.
  [{ utm_source: 'tiktok', utm_medium: 'paid_social' }, 'TikTok ad'],
  [{ utm_source: 'YouTube', utm_medium: 'CPC' }, 'YouTube ad'],
  [{ utm_source: 'pinterest', utm_medium: 'display' }, 'Pinterest ad'],
  [{ utm_source: 'nextdoor', utm_medium: 'paid_social', utm_campaign: 'elmhurst' }, 'Nextdoor ad'],
  [{ utm_source: 'yelp', utm_medium: 'ppc' }, 'Yelp ad'],
  [{ utm_source: 'youtube', utm_medium: 'social' }, 'YouTube (not an ad)'],
  [{ utm_source: 'partner', utm_medium: 'referral' }, 'Partner link'],
  [{ utm_source: 'busby', utm_medium: 'social' }, 'Our own link'],
  // The same links clicked in Facebook or Instagram: Meta's click id changes nothing about them.
  [{ utm_source: 'tiktok', utm_medium: 'paid_social', fbclid: 'x' }, 'TikTok ad'],
  [{ utm_source: 'partner', utm_medium: 'referral', fbclid: 'x', referrer: 'https://l.facebook.com/l.php' }, 'Partner link'],
  // A visit from a search engine's other services, or from the Gmail app. The first three read
  // "Google search (not an ad)" and "Web search (not an ad)" under "Link on another site".
  [{ referrer: 'https://docs.google.com/document/d/1' }, 'Link on docs.google.com'],
  [{ referrer: 'https://mail.yahoo.com/d/folders/1' }, 'Link on mail.yahoo.com'],
  [{ referrer: 'android-app://com.google.android.gm/' }, 'Link on com.google.android.gm'],
  // A search made in the Google app keeps the name it had. Its bucket was "Link on another site"; it is a search now.
  [{ referrer: 'android-app://com.google.android.googlequicksearchbox/' }, 'Google search (not an ad)'],
];

/**
 * Links whose name used to deny the bucket they were counted in, with the name
 * and the bucket each has now. The bucket of every one is as it was: only the
 * name moved, to where the bucket already stood.
 */
const AGREED_LABELS: Array<[Touch, string, ChannelGroup]> = [
  // A medium that names its channel outright names the link, before the site in its source does.
  // Each of these read "Facebook (not an ad)" or "Instagram (not an ad)".
  [{ utm_source: 'facebook', utm_medium: 'qr' }, 'QR code', 'Offline'],
  [{ utm_source: 'instagram', utm_medium: 'email' }, 'Email', 'Email'],
  [{ utm_source: 'facebook', utm_medium: 'email' }, 'Email', 'Email'],
  [{ utm_source: 'Instagram', utm_medium: 'SMS' }, 'Text message', 'SMS'],
  [{ utm_source: 'ig', utm_medium: 'direct_mail' }, 'Mailer', 'Offline'],
  [{ utm_source: 'fb', utm_medium: 'flyer' }, 'Flyer', 'Offline'],
  [{ utm_source: 'facebook', utm_medium: 'tv' }, 'TV', 'Offline'],
  [{ utm_source: 'meta', utm_medium: 'offline' }, 'Offline ad or printed piece', 'Offline'],
  [{ utm_source: 'messenger', utm_medium: 'ai-assistant' }, 'AI assistant', 'AI Assistant'],
  // Facebook adds its click id to every link shared there. Next to such a
  // medium it proves no ad. These read "Facebook ad" and "Facebook or Instagram ad".
  [{ utm_source: 'facebook', utm_medium: 'email', fbclid: 'x' }, 'Email', 'Email'],
  [{ utm_source: 'newsletter', utm_medium: 'email', fbclid: 'x' }, 'Email', 'Email'],
  [{ utm_source: 'klaviyo', utm_medium: 'sms', fbclid: 'x', referrer: 'https://l.facebook.com/l.php' }, 'Text message', 'SMS'],
  [{ utm_medium: 'qr', fbclid: 'x' }, 'QR code', 'Offline'],
  // A social ad in so many words is never a search ad. These read "Google ad"
  // and "Microsoft (Bing) ad"; now they say what the bucket says. A source
  // written "microsoft" is not one of the link builder's words and shows its tags.
  [{ utm_source: 'google', utm_medium: 'paid_social' }, 'Google social ad', 'Paid Social'],
  [{ utm_source: 'Google', utm_medium: 'paid-social' }, 'Google social ad', 'Paid Social'],
  [{ utm_source: 'bing', utm_medium: 'paidsocial' }, 'Microsoft (Bing) social ad', 'Paid Social'],
  [{ utm_source: 'microsoft', utm_medium: 'paid_social' }, 'microsoft / paid_social', 'Paid Social'],
  // "paid social" with a space was a social ad to the bucket and "not an ad" to the name.
  [{ utm_source: 'instagram', utm_medium: 'paid social' }, 'Instagram ad', 'Paid Social'],
  [{ utm_source: 'facebook', utm_medium: 'paid social' }, 'Facebook ad', 'Paid Social'],
  // The same medium with no source, passed on in Facebook or Instagram: it comes from there with
  // Meta's click id. These read "Instagram ad", "Facebook ad" and "Facebook or Instagram ad".
  [{ utm_medium: 'email', fbclid: 'x', referrer: 'https://l.instagram.com/' }, 'Email', 'Email'],
  [{ utm_medium: 'qr', fbclid: 'x', referrer: 'https://l.facebook.com/' }, 'QR code', 'Offline'],
  [{ utm_medium: 'sms', fbclid: 'x', referrer: 'https://www.google.com/' }, 'Text message', 'SMS'],
  // An assistant's address is a site like any other: the medium names the link before it does.
  // These read "ChatGPT (AI assistant)" and "Gemini (AI assistant)" in the Email and Offline buckets.
  [{ utm_source: 'chatgpt.com', utm_medium: 'email' }, 'Email', 'Email'],
  [{ utm_medium: 'email', referrer: 'https://chatgpt.com/' }, 'Email', 'Email'],
  [{ utm_medium: 'qr', referrer: 'https://gemini.google.com/app' }, 'QR code', 'Offline'],
  // Only the medium "ai-assistant" leaves the assistant its own name, which says more.
  [{ utm_source: 'chatgpt.com', utm_medium: 'ai-assistant', fbclid: 'x' }, 'ChatGPT (AI assistant)', 'AI Assistant'],
  [{ utm_medium: 'ai-assistant', referrer: 'https://www.perplexity.ai/search' }, 'Perplexity (AI assistant)', 'AI Assistant'],
  // A link that is not an ad, clicked in Facebook or Instagram. Meta's click id made each of these
  // a "Facebook ad", an "Instagram ad" or a "Facebook or Instagram ad" in a bucket that is not for ads.
  [{ utm_source: 'facebook', utm_medium: 'social', fbclid: 'x' }, 'Facebook (not an ad)', 'Organic Social'],
  [{ utm_source: 'instagram', utm_medium: 'social', fbclid: 'x' }, 'Instagram (not an ad)', 'Organic Social'],
  [{ utm_source: 'instagram', utm_medium: 'referral', fbclid: 'x' }, 'Instagram (not an ad)', 'Organic Social'],
  [{ utm_source: 'partner', utm_medium: 'referral', fbclid: 'x' }, 'Partner link', 'Referral'],
  [{ utm_source: 'yelp', utm_medium: 'social', fbclid: 'x' }, 'Yelp', 'Organic Social'],
  [{ utm_medium: 'social', fbclid: 'x', referrer: 'https://l.instagram.com/' }, 'Instagram (not an ad)', 'Organic Social'],
  // A medium and nothing else to go by: no source, no site it came from. It carries a tag, so it is not one of
  // the untagged links the health screen counts, and it can sit in a bucket those never do.
  [{ utm_medium: 'social', fbclid: 'x' }, 'Link on Facebook or Instagram', 'Organic Social'],
  [{ utm_medium: 'referral', fbclid: 'x' }, 'Link on Facebook or Instagram', 'Referral'],
  [{ utm_medium: 'organic', click_kinds: 'fbclid' }, 'Link on Facebook or Instagram', 'Organic Search'],
  // A product's address copied from a free listing on Google and shared on Facebook or Instagram: the listing's id
  // is still in it. Named, and counted, as the same link without it.
  [{ fbclid: 'x', srsltid: 'y' }, 'Facebook or Instagram (untagged link)', 'Organic Social'],
  [{ fbclid: 'x', srsltid: 'y', referrer: 'https://l.facebook.com/l.php' }, 'Facebook (untagged link)', 'Organic Social'],
  [{ fbclid: 'x', srsltid: 'y', referrer: 'https://l.instagram.com/' }, 'Instagram (untagged link)', 'Organic Social'],
  [{ click_kinds: 'fbclid srsltid', referrer: 'https://l.facebook.com/l.php' }, 'Facebook (untagged link)', 'Organic Social'],
  [{ fbclid: 'x', srsltid: 'y', utm_source: 'instagram', utm_medium: 'social' }, 'Instagram (not an ad)', 'Organic Social'],
  [{ fbclid: 'x', srsltid: 'y', utm_medium: 'email' }, 'Email', 'Email'],
  // An untagged visit from a search engine's mail, documents or help pages, and with a medium beside it.
  // These read "Google search (not an ad)" and "Web search (not an ad)" in Referral and Email.
  [{ referrer: 'https://mail.google.com/mail/u/0/' }, 'Link on mail.google.com', 'Referral'],
  [{ referrer: 'https://mail.yahoo.com/d/folders/1' }, 'Link on mail.yahoo.com', 'Referral'],
  [{ utm_medium: 'email', referrer: 'https://mail.google.com/mail/u/0/' }, 'Email', 'Email'],
];

/** What stays as it was: where a click id or a paid medium proves the ad, the ad's own name stands. */
const STILL_NAMED_BY_THE_AD: Array<[Touch, string, ChannelGroup]> = [
  [{ utm_source: 'instagram', utm_medium: 'paid_social' }, 'Instagram ad', 'Paid Social'],
  [{ utm_source: 'facebook', utm_medium: 'cpc', fbclid: 'x' }, 'Facebook ad', 'Paid Social'],
  // Meta's click id proves the ad with the ad's own ids beside it, also on a link with no medium or no tags at all.
  [{ utm_source: 'facebook', fbclid: 'x', campaign_id: '120212345' }, 'Facebook ad', 'Paid Social'],
  [{ fbclid: 'x', ad_id: '120255555', referrer: 'https://l.instagram.com/' }, 'Instagram ad', 'Paid Social'],
  [{ fbclid: 'x', utm_medium: 'paid_social', referrer: 'https://l.instagram.com/' }, 'Instagram ad', 'Paid Social'],
  [{ click_kinds: 'fbclid', utm_id: '120212345' }, 'Facebook or Instagram ad', 'Paid Social'],
  // A source in somebody's own words does not take that away, with a paid medium or without one. These keep the
  // names they had before the upgrade.
  [{ fbclid: 'x', utm_source: 'FacebookAds', ad_id: '120255555', referrer: 'https://m.facebook.com/' }, 'Facebook ad', 'Paid Social'],
  [{ fbclid: 'x', utm_source: 'facebook_ads', utm_medium: 'cpc', campaign_id: '120212345', ad_id: '120255555' }, 'Facebook or Instagram ad', 'Paid Social'],
  [{ fbclid: 'x', utm_source: 'meta_ads', utm_medium: 'paid' }, 'Facebook or Instagram ad', 'Paid Social'],
  [{ fbclid: 'x', utm_source: 'facebook-ads', utm_medium: 'paid_social', referrer: 'https://l.instagram.com/' }, 'Instagram ad', 'Paid Social'],
  [{ click_kinds: 'fbclid', utm_source: 'spring-push', utm_medium: 'cpc', campaign_id: '120212345' }, 'Facebook or Instagram ad', 'Paid Social'],
  // The free listing's id in the same address changes nothing about an ad.
  [{ fbclid: 'x', srsltid: 'y', campaign_id: '120212345' }, 'Facebook or Instagram ad', 'Paid Social'],
  [{ utm_source: 'google', utm_medium: 'cpc' }, 'Google ad', 'Paid Search'],
  [{ utm_source: 'google', utm_medium: 'display' }, 'Google ad', 'Display'],
  [{ utm_source: 'bing', utm_medium: 'cpc' }, 'Microsoft (Bing) ad', 'Paid Search'],
  // An ad for another platform that somebody passed on in Facebook is still that ad, in that bucket.
  // With Meta's click id these sat in Paid Social, away from their own campaign's spend.
  [{ utm_source: 'google', utm_medium: 'cpc', fbclid: 'x' }, 'Google ad', 'Paid Search'],
  [{ utm_source: 'bing', utm_medium: 'cpc', fbclid: 'x' }, 'Microsoft (Bing) ad', 'Paid Search'],
  [{ utm_source: 'google', utm_medium: 'display', fbclid: 'x' }, 'Google ad', 'Display'],
  [{ utm_source: 'tiktok', utm_medium: 'paid_social', fbclid: 'x' }, 'TikTok ad', 'Paid Social'],
  [{ utm_source: 'partner', utm_medium: 'cpc', fbclid: 'x' }, 'Partner ad', 'Paid Other'],
  // Google's own click id outranks any tag, for the name and for the bucket alike.
  [{ utm_source: 'facebook', utm_medium: 'qr', gclid: 'x' }, 'Google ad', 'Paid Search'],
  [{ utm_source: 'google', utm_medium: 'paid_social', gclid: 'x' }, 'Google ad', 'Paid Search'],
  [{ utm_source: 'newsletter', utm_medium: 'email', ttclid: 'x' }, 'TikTok ad', 'Paid Social'],
  // Our own email is an email. Its bucket says whose.
  [{ utm_source: 'busby', utm_medium: 'email', fbclid: 'x' }, 'Email', 'Own'],
  // Any other platform's click id is only ever on an ad (Meta's is on every link shared there).
  // The bucket goes by it before it reads a tag, and so does the name. The first of these read
  // "Email" in Paid Search, the next two "Facebook (not an ad)" and "Facebook or Instagram ad" there.
  [{ utm_source: 'instagram', utm_medium: 'email', msclkid: 'x' }, 'Microsoft (Bing) ad', 'Paid Search'],
  [{ utm_source: 'facebook', msclkid: 'x' }, 'Microsoft (Bing) ad', 'Paid Search'],
  [{ fbclid: 'x', msclkid: 'y' }, 'Microsoft (Bing) ad', 'Paid Search'],
  [{ utm_source: 'facebook', utm_medium: 'qr', ttclid: 'x' }, 'TikTok ad', 'Paid Social'],
  [{ utm_source: 'instagram', ttclid: 'x' }, 'TikTok ad', 'Paid Social'],
  // This one read "Instagram ad": Meta's click id beside an emailed link's tags proved nothing, and TikTok's proves its ad.
  [{ utm_source: 'instagram', utm_medium: 'email', fbclid: 'x', ttclid: 'y' }, 'TikTok ad', 'Paid Social'],
  [{ utm_medium: 'email', dclid: 'x' }, 'Google display ad', 'Display'],
  [{ utm_medium: 'qr', srsltid: 'x' }, 'Google free listing', 'Organic Shopping'],
];

/**
 * Names kept from before the upgrade although they sit oddly in their bucket.
 * Each is what the old rules said, and bookings are saved under it: renaming
 * one would split a row in every report, so that is the owner's call, not a
 * side effect.
 *
 * The ones that mattered are gone from this list: a tagged post clicked on
 * Facebook, which adds its click id to every link, was a "Facebook ad" in
 * Organic Social. Those are named as the posts they are now (the table of
 * agreed names above).
 */
const KEPT_FROM_BEFORE: Array<[Touch, string, ChannelGroup]> = [
  // A medium with no source, on a visit from a site that had a name of its own.
  [{ utm_medium: 'email', referrer: 'https://www.google.com/' }, 'Google search (not an ad)', 'Email'],
  [{ utm_medium: 'qr', referrer: 'https://www.instagram.com/' }, 'Instagram (not an ad)', 'Offline'],
  // A medium that names no channel, and nothing beside it.
  [{ utm_medium: 'social' }, 'Direct visit, typed the address or a bookmark', 'Organic Social'],
  // A paid medium the old rules did not know as one.
  [{ utm_source: 'instagram', utm_medium: 'cpm' }, 'Instagram (not an ad)', 'Paid Social'],
  [{ utm_source: 'facebook', utm_medium: 'banner' }, 'Facebook (not an ad)', 'Paid Social'],
  // A bare return from a payment page. It stands back for every other arrival,
  // so it is credited, and shown, only when it is all a browser remembers.
  [{ referrer: 'https://checkout.stripe.com/c/pay' }, 'Link on checkout.stripe.com', 'Direct'],
];

/**
 * The plain name of a link made with the link builder's own words, for the
 * sources that had no name of their own before: [tagged as an ad, as a social
 * post, as a link on another site]. Written out here on purpose, apart from the
 * rules: these names are saved with bookings.
 *
 * "As an ad" is any medium the names have always read as paid. For Google and
 * Bing only "social ad" is left for this table: with every other paid medium
 * they are a "Google ad" or a "Microsoft (Bing) ad", as before.
 */
const BUILDER_NAMES: Record<string, [string, string, string]> = {
  google: ['Google social ad', 'Google (not an ad)', 'Google search (not an ad)'],
  bing: ['Microsoft (Bing) social ad', 'Bing (not an ad)', 'Bing search (not an ad)'],
  tiktok: ['TikTok ad', 'TikTok (not an ad)', 'TikTok (not an ad)'],
  youtube: ['YouTube ad', 'YouTube (not an ad)', 'YouTube (not an ad)'],
  pinterest: ['Pinterest ad', 'Pinterest (not an ad)', 'Pinterest (not an ad)'],
  nextdoor: ['Nextdoor ad', 'Nextdoor (not an ad)', 'Nextdoor (not an ad)'],
  yelp: ['Yelp ad', 'Yelp', 'Yelp'],
  partner: ['Partner ad', 'Partner (not an ad)', 'Partner link'],
  showroom: ['Showroom ad', 'Showroom (not an ad)', 'Showroom link'],
  print_ad: ['Print ad', 'Print (not an ad)', 'Print link'],
  busby: ['Our own link', 'Our own link', 'Our own link'],
};

/** The name that table gives a link, or undefined where it has none to give. Lower-case tags. */
function builderNameFor(source: string | undefined, medium: string | undefined): string | undefined {
  const names = source ? BUILDER_NAMES[source] : undefined;
  if (!names || !medium) return undefined;
  if (PAID_MEDIUMS_BEFORE.has(medium) || medium === 'paid social') return names[0];
  return medium === 'social' ? names[1] : medium === 'referral' ? names[2] : undefined;
}

const META_AD_NAMES = ['Facebook or Instagram ad', 'Instagram ad', 'Facebook ad'];
const UNTAGGED_NAMES = ['Facebook or Instagram (untagged link)', 'Instagram (untagged link)', 'Facebook (untagged link)'];

/** The same arrival with no Meta click id, and no word of one having been there. */
function withoutMetaId(t: Touch): Touch {
  const out = { ...t };
  delete out.fbclid;
  const kinds = (out.click_kinds ?? '').split(' ').filter((kind) => kind && kind !== 'fbclid').join(' ');
  if (kinds) out.click_kinds = kinds;
  else delete out.click_kinds;
  return out;
}

/**
 * The buckets a plain name can sit in without saying something the bucket
 * denies. A name that is only the link's own tags ("newsletter / cpc") claims
 * nothing, so it fits anywhere: undefined.
 */
function bucketsFor(name: string): ChannelGroup[] | undefined {
  const paid: ChannelGroup[] = ['Paid Search', 'Paid Social', 'Paid Shopping', 'Display', 'Paid Other'];
  const offlineNames = new Set(UTM_VOCAB.offlineMediums.map((medium) => channelLabel({ utm_source: 'partner', utm_medium: medium })));
  // An ad on a search engine can be a search ad, a banner or a shopping ad. It is never a social ad.
  if (name === 'Google ad' || name === 'Microsoft (Bing) ad') return ['Paid Search', 'Display', 'Paid Shopping'];
  // Unless it says so itself.
  if (name.endsWith(' social ad')) return ['Paid Social'];
  // An ad on a social network can be a social ad or a banner. It is never a search ad.
  if (/^(Facebook|Instagram|Meta|Messenger|Threads|Meta Audience Network|Facebook or Instagram|TikTok|X|LinkedIn|Pinterest|Snapchat|Reddit|YouTube|Nextdoor|Yelp) ad$/.test(name)) return ['Paid Social', 'Display'];
  if (name.endsWith(' ad')) return paid;
  if (name.endsWith('search (not an ad)')) return ['Organic Search'];
  if (name.endsWith('(not an ad)')) return ['Organic Social'];
  // Clicked in Facebook or Instagram, and nothing says it was an ad: counted with the posts.
  if (name.endsWith('(untagged link)')) return ['Organic Social'];
  // Ours or somebody else's: the bucket "Own" says whose email it was, not that it was none.
  if (name === 'Email') return ['Email', 'Own'];
  if (name === 'Text message') return ['SMS', 'Own'];
  if (name.endsWith('(AI assistant)') || name === 'AI assistant') return ['AI Assistant', 'Own'];
  if (offlineNames.has(name)) return ['Offline', 'Own'];
  if (name === 'Our own link') return ['Own'];
  if (name === 'Google free listing') return ['Organic Shopping'];
  if (name.startsWith('Direct visit')) return ['Direct'];
  if (name.startsWith('Link on ') || name === 'Yelp') return ['Referral', 'Organic Social', 'Organic Search', 'Organic Shopping'];
  // Somebody else's link, tagged as one: "Partner link".
  if (name.endsWith(' link')) return ['Referral'];
  return undefined;
}

test.describe('the plain name of a visit', () => {
  test('names given before this change are unchanged, but for the rows changed on purpose', () => {
    for (const [touch, label] of OLD_LABELS) expect(channelLabel(touch), JSON.stringify(touch)).toBe(label);
    // The copy of the old rules is the function the table was taken from: it
    // gives every name in the table, but for the rows changed on purpose.
    const notAsBefore = OLD_LABELS.filter(([touch, label]) => nameBefore(touch) !== label).map(([touch]) => [touch, nameBefore(touch)]);
    expect(notAsBefore).toEqual(OLD_LABELS_CHANGED);
  });

  test('a medium that names its channel names the visit before the site does, so the name agrees with the bucket', () => {
    for (const [touch, label, group] of [...AGREED_LABELS, ...STILL_NAMED_BY_THE_AD]) {
      expect(channelLabel(touch), JSON.stringify(touch)).toBe(label);
      expect(channelGroup(touch), JSON.stringify(touch)).toBe(group);
      expect(bucketsFor(label) ?? [group], `${label} in ${group}`).toContain(group);
    }
    // What some of them used to say, to show the check would have caught them.
    expect(bucketsFor('Facebook (not an ad)')).not.toContain('Offline');
    expect(bucketsFor('Instagram (not an ad)')).not.toContain('Email');
    expect(bucketsFor('Google ad')).not.toContain('Paid Social');
    expect(bucketsFor('Facebook ad')).not.toContain('Organic Social');
    expect(bucketsFor('Facebook or Instagram ad')).not.toContain('Referral');
    expect(bucketsFor('Google search (not an ad)')).not.toContain('Referral');
  });

  test('run beside the old rules over thousands of visits, every name that differs is a change that was meant', () => {
    const sources = [undefined, ...UTM_VOCAB.sources.map((s) => s.value), 'ig', 'fb', 'meta', 'an', 'msg', 'messenger', 'th', 'microsoft', 'newsletter', 'klaviyo', 'chatgpt.com', 'Google', 'Facebook', 'facebook_ads', 'google_ads'];
    const offered: readonly string[] = UTM_VOCAB.mediums.map((m) => m.value);
    const mediums = [undefined, ...new Set([...offered, ...UTM_VOCAB.offlineMediums]), 'text', 'e-mail', 'ai-assistant', 'paid-social', 'paid social', 'paidsocial', 'ppc', 'paid', 'ads', 'ad', 'organic', 'banner', 'cpm', 'video', 'affiliate', 'Email', 'CPC'];
    const referrers = [
      undefined,
      'https://www.google.com/',
      'https://mail.google.com/mail/u/0/',
      'https://gemini.google.com/app',
      'https://www.bing.com/search',
      'https://duckduckgo.com/',
      'https://mail.yahoo.com/d/folders/1',
      'https://l.instagram.com/',
      'https://l.facebook.com/l.php',
      'https://fb.me/',
      'https://www.yelp.com/biz/busby',
      'https://chatgpt.com/',
      'https://example.org/blog',
      'https://www.paypal.com/checkoutnow',
    ];
    // The click ids the site stored then, and the one ad id it stored (utm_id).
    const ids: Array<Partial<Touch>> = [{}, { gclid: 'g' }, { gbraid: 'g' }, { wbraid: 'g' }, { fbclid: 'f' }, { gclid: 'g', fbclid: 'f' }, { fbclid: 'f', utm_id: '120212345' }];

    const socialAdWords = ['paid_social', 'paid-social', 'paidsocial'];
    /** Which of the changes listed in lib/channels.ts `channelLabel` this one is. Undefined: none of them. */
    const kindOfChange = (t: Touch, was: string, now: string): string | undefined => {
      const source = t.utm_source?.toLowerCase();
      const medium = t.utm_medium?.toLowerCase();
      // The name a medium gives when it names its channel outright ("Email", "QR code").
      const named = medium ? channelLabel({ utm_source: 'newsletter', utm_medium: medium }) : undefined;
      const byMedium = named && !named.startsWith('newsletter') ? named : undefined;
      const anAssistant = now.endsWith('(AI assistant)');
      const rawTags = `${t.utm_source}${t.utm_medium ? ` / ${t.utm_medium}` : ''}`;
      const metaSource = source ? META_NAMES_BEFORE.get(source) : undefined;
      const wasAMetaAd = META_AD_NAMES.includes(was) || (metaSource !== undefined && was === `${metaSource} ad`);
      const referrerHost = t.referrer ? new URL(t.referrer).hostname.replace(/^www\./, '') : undefined;

      const hadNoName = (t.utm_source !== undefined && was === rawTags) || was.startsWith('Link on ') || was.startsWith('Direct visit');
      if (hadNoName && (now === byMedium || anAssistant)) return 'a name where there was none';
      if (t.utm_source !== undefined && was === rawTags && now === builderNameFor(source, medium)) return "a plain name for the link builder's own words";
      if (was === 'Google search (not an ad)' && t.referrer?.includes('//gemini.google.com/') && (now === 'Gemini (AI assistant)' || now === byMedium)) return 'Gemini';
      if (byMedium && metaSource && (was === `${metaSource} ad` || was === `${metaSource} (not an ad)`) && now === byMedium) return 'a medium that names its channel, on a Meta source';
      if (byMedium && t.fbclid && META_AD_NAMES.includes(was) && (now === byMedium || anAssistant)) return 'a medium that names its channel, with a Meta click id';
      if (medium && socialAdWords.includes(medium) && (was === 'Google ad' || was === 'Microsoft (Bing) ad') && now === (builderNameFor(source, medium) ?? rawTags)) return 'a search engine tagged as a social ad';
      if (medium === 'paid social' && metaSource && was === `${metaSource} (not an ad)` && now === `${metaSource} ad`) return '"paid social" with a space';
      if (source === 'th' && (was === rawTags || META_AD_NAMES.includes(was)) && (now === 'Threads ad' || now === 'Threads (not an ad)')) return '"th" for Threads';
      // Meta's click id no longer makes an ad by itself.
      if (t.fbclid && wasAMetaAd && !t.utm_source && !t.utm_medium && now === was.replace(/ ad$/, ' (untagged link)')) return "Meta's click id on a link with no tags";
      if (t.fbclid && wasAMetaAd && !t.utm_source && t.utm_medium && !t.referrer && now === 'Link on Facebook or Instagram') return "Meta's click id on a link that is not a Meta ad";
      if (t.fbclid && wasAMetaAd && now === channelLabel(withoutMetaId(t)) && channelGroup(t) === channelGroup(withoutMetaId(t))) return "Meta's click id on a link that is not a Meta ad";
      // A search engine's mail and documents are not its search page.
      const noSearch = (was === 'Google search (not an ad)' && referrerHost === 'mail.google.com') || (was === 'Web search (not an ad)' && referrerHost === 'mail.yahoo.com');
      if (!t.utm_source && noSearch && (now === `Link on ${referrerHost}` || now === byMedium)) return "a search engine's other services";
      return undefined;
    };

    const found = new Map<string, number>();
    const notMeant: string[] = [];
    let asBefore = 0;
    for (const utm_source of sources) {
      for (const utm_medium of mediums) {
        for (const referrer of referrers) {
          for (const id of ids) {
            const visit: Touch = { ...id, ...(utm_source ? { utm_source } : {}), ...(utm_medium ? { utm_medium } : {}), ...(referrer ? { referrer } : {}) };
            const was = nameBefore(visit);
            const now = channelLabel(visit);
            if (was === now) {
              asBefore += 1;
              continue;
            }
            const kind = kindOfChange(visit, was, now);
            if (kind) found.set(kind, (found.get(kind) ?? 0) + 1);
            else notMeant.push(`${JSON.stringify(visit)}: "${was}" is now "${now}"`);
          }
        }
      }
    }
    expect(notMeant.slice(0, 20)).toEqual([]);
    // Every kind of change in the list does happen, so the list holds nothing that is not so.
    expect([...found.keys()].sort()).toEqual([
      '"paid social" with a space',
      '"th" for Threads',
      'Gemini',
      "Meta's click id on a link that is not a Meta ad",
      "Meta's click id on a link with no tags",
      'a medium that names its channel, on a Meta source',
      'a medium that names its channel, with a Meta click id',
      'a name where there was none',
      "a plain name for the link builder's own words",
      'a search engine tagged as a social ad',
      "a search engine's other services",
    ]);
    expect(asBefore).toBeGreaterThan(50_000);
  });

  test("Meta's click id proves an ad only on a link that says it is a Meta ad", () => {
    // The rule, written out again here so the code is held to it and not to itself.
    const metaSites = new Set(['facebook', 'instagram', 'ig', 'fb', 'meta', 'an', 'msg', 'messenger', 'th', 'threads', 'facebook.com', 'l.instagram.com']);
    const adMediums = new Set(['cpc', 'ppc', 'paid', 'paid_social', 'paid-social', 'paid social', 'paidsocial', 'ads', 'ad', 'display', 'banner', 'cpm', 'retargeting']);
    // The same sites as people write them by hand.
    const metaByHand = ['facebook_ads', 'FacebookAds', 'facebookad', 'meta ads', 'meta-elmhurst', 'fb_ads', 'ig-ads', 'instagram+ads', 'threads_ads', 'messenger ads'];
    for (const name of metaByHand) metaSites.add(name.toLowerCase());
    // Sources that name a place that is not Meta's. A word nobody knows is not one of them.
    const otherByHand = ['google_ads', 'GoogleAds', 'gads', 'adwords', 'bing ads', 'microsoft-ads', 'tiktokads', 'youtube_ads', 'linkedin_ads', 'reddit-ads', 'snap_ads'];
    // Words that only look like one of Meta's: somebody else's site, or a word that begins with the same letters.
    const nobodyKnows = ['newsletter', 'spring-push', 'metabolic-health', 'ignite', 'ads', 'threadsy'];
    const otherPlaces = new Set([...otherByHand.map((name) => name.toLowerCase()), 'meta.ai', 'google', 'bing', 'microsoft', 'tiktok', 'youtube', 'pinterest', 'nextdoor', 'yelp', 'partner', 'showroom', 'print_ad', 'busby', 'chatgpt.com', 'email', 'sms', 'reddit.com']);
    for (const { value } of UTM_VOCAB.sources) expect(metaSites.has(value) || otherPlaces.has(value), `source "${value}" is on neither list in this test`).toBe(true);
    const saysMetaAd = (t: Touch): boolean => {
      const source = t.utm_source?.toLowerCase();
      const medium = t.utm_medium?.toLowerCase();
      const ids = Boolean(t.campaign_id || t.adset_id || t.ad_id || t.utm_id);
      if (medium ? !adMediums.has(medium) : !ids) return false;
      if (!source || metaSites.has(source)) return true;
      return ids && !otherPlaces.has(source);
    };
    const placeOf = (referrer: string | undefined) => (referrer?.includes('instagram') ? 'Instagram' : referrer?.includes('facebook') || referrer?.includes('fb.me') ? 'Facebook' : 'Facebook or Instagram');

    const sources = [undefined, ...UTM_VOCAB.sources.map((s) => s.value), ...metaSites, ...otherPlaces, 'Facebook', ...metaByHand, ...otherByHand, ...nobodyKnows];
    const mediums = [undefined, ...UTM_VOCAB.mediums.map((m) => m.value), ...adMediums, 'CPC', 'organic', 'video', 'affiliate', 'text', 'ai-assistant'];
    const referrers = [undefined, 'https://l.instagram.com/', 'https://l.facebook.com/l.php', 'https://m.facebook.com/', 'https://fb.me/', 'https://www.google.com/', 'https://example.org/blog', 'https://www.paypal.com/checkoutnow'];
    const adIds: Array<Partial<Touch>> = [{}, { campaign_id: '120212345' }, { adset_id: '120298765' }, { ad_id: '120255555' }, { utm_id: '120212345' }, { utm_campaign: 'spring', utm_content: 'reel-2' }];
    // The id itself, and what is left of it for an opted-out visitor or after 100 days.
    const metaIds: Array<Partial<Touch>> = [{ fbclid: 'IwAR-x' }, { click_kinds: 'fbclid' }];
    // The same two on an address copied from a free listing on Google, which leaves the listing's id in it.
    const copied: Array<Partial<Touch>> = [{ fbclid: 'IwAR-x', srsltid: 'AfmB-y' }, { click_kinds: 'fbclid srsltid' }];

    const wrong: string[] = [];
    const seen = { ads: 0, untagged: 0, byTheTags: 0 };
    for (const utm_source of new Set(sources)) {
      for (const utm_medium of new Set(mediums)) {
        for (const referrer of referrers) {
          for (const ids of adIds) {
            for (const [n, metaId] of metaIds.entries()) {
              const visit: Touch = { ...ids, ...metaId, ...(utm_source ? { utm_source } : {}), ...(utm_medium ? { utm_medium } : {}), ...(referrer ? { referrer } : {}), landing: '/' };
              const without = withoutMetaId(visit);
              const got = `"${channelLabel(visit)}" in ${channelGroup(visit)}`;
              const metaName = utm_source ? META_NAMES_NOW.get(utm_source.toLowerCase()) : undefined;
              let want: string;
              if (utm_source?.toLowerCase() === UTM_VOCAB.ownedSource) {
                // Our own link first, whatever else its address carries.
                want = `"${channelLabel(without)}" in Own`;
              } else if (saysMetaAd(visit)) {
                want = `"${metaName ?? placeOf(referrer)} ad" in Paid Social`;
                seen.ads += 1;
              } else if (!utm_source && !utm_medium) {
                // No tags and no ad ids: it cannot be told from a post.
                want = `"${placeOf(referrer)} (untagged link)" in Organic Social`;
                seen.untagged += 1;
              } else {
                // The tags decide, as they do on the same link without the id.
                let name = channelLabel(without);
                // Two things the id still says, both about a medium with no source. A medium that names its channel
                // is believed before the site the link came through, and a visit with nothing else to name it was
                // not a typed address.
                const byMedium = utm_medium ? channelLabel({ utm_source: 'newsletter', utm_medium }) : '';
                if (!utm_source && byMedium && !byMedium.startsWith('newsletter')) name = byMedium;
                if (name.startsWith('Direct visit')) name = 'Link on Facebook or Instagram';
                want = `"${name}" in ${channelGroup(without)}`;
                seen.byTheTags += 1;
              }
              if (got !== want) wrong.push(`${JSON.stringify(visit)}: ${got}, not ${want}`);
              // Whatever it is, somebody's link brought this visitor. It is never a direct visit and never stands back
              // (but for our own links), and the browser's own question about it agrees with the name.
              if (isDirect(visit) || channelGroup(visit) === 'Direct') wrong.push(`${JSON.stringify(visit)}: direct`);
              if (standsBack(visit) !== isOwned(visit)) wrong.push(`${JSON.stringify(visit)}: stands back`);
              const untagged = !utm_source && !utm_medium && !saysMetaAd(visit);
              if (isUntaggedMetaLink(visit) !== untagged) wrong.push(`${JSON.stringify(visit)}: isUntaggedMetaLink is ${!untagged}`);
              // The three names the health screen counts are given to exactly those links, and to no link with a tag.
              if (UNTAGGED_NAMES.includes(channelLabel(visit)) !== untagged) wrong.push(`${JSON.stringify(visit)}: ${got}`);
              // The free listing's id beside Meta's changes nothing: the link was clicked in Facebook or Instagram, not on Google.
              const listed: Touch = { ...visit, ...copied[n] };
              const same = channelLabel(listed) === channelLabel(visit) && channelGroup(listed) === channelGroup(visit);
              if (!same || isUntaggedMetaLink(listed) !== untagged) wrong.push(`${JSON.stringify(listed)}: "${channelLabel(listed)}" in ${channelGroup(listed)}, not ${got}`);
              // A paid medium says more about a link, never less: what is a Meta ad without one is a Meta ad with it.
              if (!utm_medium && saysMetaAd(visit) && channelGroup({ ...visit, utm_medium: 'cpc' }) !== channelGroup(visit)) wrong.push(`${JSON.stringify(visit)}: no longer a Meta ad with a paid medium`);
            }
          }
        }
      }
    }
    expect(wrong.slice(0, 20)).toEqual([]);
    expect(seen.ads).toBeGreaterThan(2_000);
    expect(seen.untagged).toBe(2 * referrers.length * 2);
    expect(seen.byTheTags).toBeGreaterThan(20_000);

    // A click id only an ad carries, or Google's own marks, beside Meta's: that one decides, as it does alone.
    for (const other of [{ gclid: 'g' }, { msclkid: 'm' }, { ttclid: 't' }, { dclid: 'd' }, { gad_source: '1' }] as Touch[]) {
      for (const tags of [{}, { utm_source: 'google', utm_medium: 'cpc' }, { utm_source: 'facebook', utm_medium: 'social' }, { utm_medium: 'email' }] as Touch[]) {
        const visit: Touch = { ...tags, ...other, fbclid: 'IwAR-x' };
        expect([channelLabel(visit), channelGroup(visit)], JSON.stringify(visit)).toEqual([channelLabel({ ...tags, ...other }), channelGroup({ ...tags, ...other })]);
        expect(isUntaggedMetaLink(visit), JSON.stringify(visit)).toBe(false);
      }
    }
    // The health screen counts bookings saved under these three names, letter for letter.
    expect([undefined, 'https://l.instagram.com/', 'https://l.facebook.com/l.php'].map((referrer) => channelLabel({ fbclid: 'x', ...(referrer ? { referrer } : {}) }))).toEqual(UNTAGGED_NAMES);
    for (const name of UNTAGGED_NAMES) expect(name.endsWith('(untagged link)'), name).toBe(true);
    expect(isUntaggedMetaLink(undefined)).toBe(false);
    expect(isUntaggedMetaLink({ landing: '/' })).toBe(false);
    // The listing's id without Meta's: a visit from the listing itself, as before.
    expect(isUntaggedMetaLink({ srsltid: 'AfmB-y' })).toBe(false);
    expect([channelLabel({ srsltid: 'AfmB-y' }), channelGroup({ srsltid: 'AfmB-y' })]).toEqual(['Google free listing', 'Organic Shopping']);
  });

  test('a medium that names its channel names the visit whatever its source, and only another platform\'s click id is believed before it', () => {
    const outright = [...UTM_VOCAB.offlineMediums, 'email', 'e-mail', 'sms', 'text'];
    const sources = [undefined, ...UTM_VOCAB.sources.map((s) => s.value), 'ig', 'fb', 'meta', 'messenger', 'microsoft', 'newsletter', 'chatgpt.com', 'perplexity.ai'];
    const referrers = [
      undefined,
      'https://www.google.com/',
      'https://www.bing.com/search',
      'https://l.instagram.com/',
      'https://l.facebook.com/l.php',
      'https://www.yelp.com/biz/busby',
      'https://chatgpt.com/',
      'https://gemini.google.com/app',
      'https://example.org/blog',
    ];
    // The ad platforms known by a click id of their own, and the bucket that id puts a visit in.
    const ads: Array<[keyof Touch, string, ChannelGroup]> = [
      ['msclkid', 'Microsoft (Bing) ad', 'Paid Search'],
      ['ttclid', 'TikTok ad', 'Paid Social'],
      ['twclid', 'X ad', 'Paid Social'],
      ['li_fat_id', 'LinkedIn ad', 'Paid Social'],
      ['epik', 'Pinterest ad', 'Paid Social'],
      ['sccid', 'Snapchat ad', 'Paid Social'],
      ['rdt_cid', 'Reddit ad', 'Paid Social'],
    ];
    const wrong: string[] = [];
    const judge = (visit: Touch, name: string, bucket: ChannelGroup) => {
      const got = { name: channelLabel(visit), bucket: channelGroup(visit) };
      if (got.name !== name || got.bucket !== bucket) wrong.push(`${JSON.stringify(visit)}: "${got.name}" in ${got.bucket}, not "${name}" in ${bucket}`);
    };
    let checked = 0;
    for (const medium of outright) {
      const byMedium = channelLabel({ utm_source: 'partner', utm_medium: medium });
      const itsBucket = channelGroup({ utm_source: 'partner', utm_medium: medium });
      expect(bucketsFor(byMedium), medium).toContain(itsBucket);
      for (const source of sources) {
        // Our own emails and printed pieces are named the same way. Their bucket says whose they are.
        const own = source === UTM_VOCAB.ownedSource;
        for (const referrer of referrers) {
          const tagged: Touch = { utm_medium: medium, ...(source ? { utm_source: source } : {}), ...(referrer ? { referrer } : {}) };
          // As it is, and passed on in Facebook or Instagram, which add Meta's click id to every link.
          for (const visit of [tagged, { ...tagged, fbclid: 'x' }]) {
            let name = byMedium;
            // The one thing kept from before the upgrade: with no source and no Meta click id, a
            // site that had a name of its own then (a search engine, Instagram, Facebook, Yelp) still names the visit.
            if (!source && !visit.fbclid && referrer && !nameBefore({ referrer }).startsWith('Link on ') && !referrer.includes('gemini')) {
              name = nameBefore({ referrer });
            }
            judge(visit, name, own ? 'Own' : itsBucket);
            checked += 1;
          }
          // The same link under an ad of another platform: the ad brought them, and it says so in name and bucket.
          for (const [key, adName, adBucket] of ads) {
            judge({ ...tagged, [key]: 'x' }, adName, own ? 'Own' : adBucket);
            checked += 1;
          }
          // Google's banner ads and its free listings have a click id too. Next to one, the medium names nothing.
          for (const key of ['dclid', 'srsltid'] as const) {
            const visit: Touch = { ...tagged, [key]: 'x' };
            if (channelLabel(visit) === byMedium) wrong.push(`${JSON.stringify(visit)}: "${byMedium}" next to ${key}`);
            checked += 1;
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(20_000);
  });

  test('names kept from before the upgrade, also where they sit oddly in their bucket', () => {
    for (const [touch, label, group] of KEPT_FROM_BEFORE) {
      expect(nameBefore(touch), JSON.stringify(touch)).toBe(label);
      expect(channelLabel(touch), JSON.stringify(touch)).toBe(label);
      expect(channelGroup(touch), JSON.stringify(touch)).toBe(group);
      // Odd they are: whoever makes one of these agree must take its row out of the list, knowingly.
      expect(bucketsFor(label), `${label} in ${group}`).not.toContain(group);
    }
  });

  test('for every source and medium the link builder offers, clicked in Facebook or not, the name and the bucket do not contradict each other and no name is raw tags', () => {
    const sources = UTM_VOCAB.sources.map((s) => s.value);
    // The builder's own words, then the words a hand-made link uses for the same things, then no medium at all.
    const offered: readonly string[] = UTM_VOCAB.mediums.map((m) => m.value);
    const mediums = [...new Set([...offered, ...UTM_VOCAB.offlineMediums, 'text', 'e-mail', 'ai-assistant', 'paid-social', 'paid social', 'paidsocial', 'ppc', 'organic']), undefined];
    const contradictions: string[] = [];
    const judge = (what: string, source: string, shown: { name: string; group: ChannelGroup }, mayShowTags: boolean) => {
      const fits = bucketsFor(shown.name);
      if (fits && !fits.includes(shown.group)) contradictions.push(`${what}: "${shown.name}" in ${shown.group}`);
      // Only a name made of the link's own tags may go unjudged: it claims nothing.
      if (!fits && !shown.name.toLowerCase().startsWith(source)) contradictions.push(`${what}: "${shown.name}" is not judged`);
      // And a link made with the builder's own words never shows them ("tiktok / paid_social").
      if (!mayShowTags && (!fits || shown.name.includes('/'))) contradictions.push(`${what}: "${shown.name}" is raw tags`);
    };
    let checked = 0;
    let pairs = 0;
    for (const source of sources) {
      // A new source in the builder's list must be given its names first.
      expect(source in BUILDER_NAMES || source === 'facebook' || source === 'instagram', `source "${source}" has no names in this test`).toBe(true);
      for (const medium of mediums) {
        const what = `${source} / ${medium}`;
        const isOffered = medium !== undefined && offered.includes(medium);
        const tags = { utm_source: source, ...(medium ? { utm_medium: medium } : {}) };
        // What the link builder shows next to the link it makes.
        const shown = linkChannel(tags);
        judge(what, source, shown, !isOffered);
        // A word the builder offers is saved as written, so a visit through the
        // link is named and counted exactly as the builder showed.
        if (!medium || isOffered) expect({ group: channelGroup(tags), name: channelLabel(tags) }, what).toEqual(shown);
        if (isOffered) pairs += 1;
        // What a visit is saved as, however the link was typed.
        for (const typed of [tags, { utm_source: source.toUpperCase(), ...(medium ? { utm_medium: medium.toUpperCase() } : {}) }]) {
          const saved = { name: channelLabel(typed), group: channelGroup(typed) };
          judge(what, source, saved, !isOffered);
          // The same link clicked in Facebook or Instagram, which add Meta's click id to every link,
          // and what is left of that id for an opted-out visitor.
          for (const metaId of [{ fbclid: 'x' }, { click_kinds: 'fbclid' }] as Touch[]) {
            const clicked = { name: channelLabel({ ...typed, ...metaId }), group: channelGroup({ ...typed, ...metaId }) };
            judge(`${what} with a Meta click id`, source, clicked, !isOffered);
            // The id changes nothing about a link that says what it is, so the visit is saved under what the builder
            // showed. (A banner on Facebook or Instagram was "Display" in the builder and "Paid Social" once clicked.)
            if (clicked.name !== saved.name || clicked.group !== saved.group) {
              contradictions.push(`${what} with a Meta click id: "${clicked.name}" in ${clicked.group}, not "${saved.name}" in ${saved.group}`);
            }
          }
          checked += 1;
        }
      }
    }
    expect(contradictions).toEqual([]);
    expect(pairs).toBe(UTM_VOCAB.sources.length * UTM_VOCAB.mediums.length);
    expect(checked).toBeGreaterThan(2 * UTM_VOCAB.sources.length * UTM_VOCAB.mediums.length);

    // The names themselves, for the pairs that showed their raw tags before.
    for (const [source, [ad, post, link]] of Object.entries(BUILDER_NAMES)) {
      const name = (medium: string) => channelLabel({ utm_source: source, utm_medium: medium });
      expect([name('paid_social'), name('social'), name('referral')], source).toEqual([ad, post, link]);
      if (source !== 'google' && source !== 'bing') expect([name('cpc'), name('display')], source).toEqual([ad, ad]);
    }
    // 51 of the builder's 208 pairs did: "tiktok / paid_social" in the box that says where a link counts.
    const alreadyNamed = (source: string, medium: string) => (source === 'google' || source === 'bing') && (medium === 'cpc' || medium === 'display');
    const wereRawTags = sources.flatMap((source) => offered.filter((medium) => builderNameFor(source, medium) && !alreadyNamed(source, medium)).map((medium) => `${source} / ${medium}`));
    expect(wereRawTags).toHaveLength(51);
  });

  test('a visit known only by the site it came from is named by the same question that sorts it', () => {
    // [the site, its name, its bucket]. No tags and no click id.
    const visits: Array<[string, string, ChannelGroup]> = [
      // A search engine's other services. Each of these was "Google search (not an ad)" or "Web search (not an ad)"
      // under "Link on another site".
      ['https://mail.google.com/mail/u/0/', 'Link on mail.google.com', 'Referral'],
      ['https://docs.google.com/document/d/1', 'Link on docs.google.com', 'Referral'],
      ['https://chat.google.com/room/AAAA', 'Link on chat.google.com', 'Referral'],
      ['https://calendar.google.com/calendar/u/0/r', 'Link on calendar.google.com', 'Referral'],
      ['https://classroom.google.com/c/1', 'Link on classroom.google.com', 'Referral'],
      ['https://support.google.com/business/answer/1', 'Link on support.google.com', 'Referral'],
      ['https://drive.google.com/file/d/1', 'Link on drive.google.com', 'Referral'],
      ['https://meet.google.com/abc-defg-hij', 'Link on meet.google.com', 'Referral'],
      ['https://accounts.google.com/', 'Link on accounts.google.com', 'Referral'],
      ['https://photos.google.com/share/1', 'Link on photos.google.com', 'Referral'],
      ['https://mail.google.co.uk/', 'Link on mail.google.co.uk', 'Referral'],
      ['https://mail.yahoo.com/d/folders/1', 'Link on mail.yahoo.com', 'Referral'],
      ['https://mg.mail.yahoo.com/neo/launch', 'Link on mg.mail.yahoo.com', 'Referral'],
      ['android-app://com.google.android.gm/', 'Link on com.google.android.gm', 'Referral'],
      // Google's own list files Google Sites and Google Groups under social. They were a "Google search" in Organic Social.
      ['https://sites.google.com/view/sleep-tips', 'Link on sites.google.com', 'Organic Social'],
      ['https://groups.google.com/g/sleep', 'Link on groups.google.com', 'Organic Social'],
      // An address that only looks like a search engine's or a social site's was named as one in Referral.
      ['https://google.com.example.net/', 'Link on google.com.example.net', 'Referral'],
      ['https://bing.com.example.net/', 'Link on bing.com.example.net', 'Referral'],
      ['https://instagram.com.example.net/', 'Link on instagram.com.example.net', 'Referral'],
      ['https://facebook.com.example.net/', 'Link on facebook.com.example.net', 'Referral'],
      // Where people do search, the name says so and the bucket agrees.
      ['https://www.google.com/', 'Google search (not an ad)', 'Organic Search'],
      ['https://www.google.co.uk/search', 'Google search (not an ad)', 'Organic Search'],
      ['https://news.google.com/', 'Google search (not an ad)', 'Organic Search'],
      ['https://maps.google.com/maps', 'Google search (not an ad)', 'Organic Search'],
      ['https://images.google.de/', 'Google search (not an ad)', 'Organic Search'],
      ['android-app://com.google.android.googlequicksearchbox/', 'Google search (not an ad)', 'Organic Search'],
      ['https://www.bing.com/search', 'Bing search (not an ad)', 'Organic Search'],
      ['https://cn.bing.com/search', 'Bing search (not an ad)', 'Organic Search'],
      ['https://duckduckgo.com/', 'Web search (not an ad)', 'Organic Search'],
      ['https://search.yahoo.com/search', 'Web search (not an ad)', 'Organic Search'],
      ['https://uk.search.yahoo.com/search', 'Web search (not an ad)', 'Organic Search'],
      ['https://search.brave.com/search', 'Link on search.brave.com', 'Organic Search'],
      // The social sites that had a name of their own keep it, by every address they come from.
      ['https://www.instagram.com/', 'Instagram (not an ad)', 'Organic Social'],
      ['https://l.instagram.com/', 'Instagram (not an ad)', 'Organic Social'],
      ['https://www.facebook.com/', 'Facebook (not an ad)', 'Organic Social'],
      ['https://m.facebook.com/', 'Facebook (not an ad)', 'Organic Social'],
      ['https://l.facebook.com/l.php', 'Facebook (not an ad)', 'Organic Social'],
      ['https://lm.facebook.com/l.php', 'Facebook (not an ad)', 'Organic Social'],
      ['https://business.facebook.com/', 'Facebook (not an ad)', 'Organic Social'],
      ['https://www.yelp.com/biz/busby', 'Yelp', 'Organic Social'],
      ['https://m.yelp.com/biz/busby', 'Yelp', 'Organic Social'],
      ['https://www.tiktok.com/', 'Link on tiktok.com', 'Organic Social'],
      ['https://www.amazon.com/dp/1', 'Link on amazon.com', 'Organic Shopping'],
      ['https://gemini.google.com/app', 'Gemini (AI assistant)', 'AI Assistant'],
      ['https://chatgpt.com/', 'ChatGPT (AI assistant)', 'AI Assistant'],
      ['https://example.org/blog/best-mattress', 'Link on example.org', 'Referral'],
    ];
    for (const [referrer, name, group] of visits) {
      const visit: Touch = { referrer, landing: '/' };
      expect([channelLabel(visit), channelGroup(visit)], referrer).toEqual([name, group]);
      expect(bucketsFor(name), `${name} in ${group}`).toContain(group);
    }
    // Every site named in the buckets' own table further up, with no tags: the name never denies the bucket.
    // (Coming back from a payment page is the one kept oddity, in the list of names kept from before.)
    let checked = 0;
    for (const [what, touch, group] of GROUP_CASES) {
      if (!touch?.referrer || Object.keys(touch).some((key) => key !== 'referrer' && key !== 'landing')) continue;
      if (group === 'Direct') continue;
      expect(bucketsFor(channelLabel(touch)), `${what}: "${channelLabel(touch)}" in ${group}`).toContain(group);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(60);
    // The check has teeth: what Gmail used to be called does not fit where Gmail is counted.
    expect(nameBefore({ referrer: 'https://mail.google.com/mail/u/0/' })).toBe('Google search (not an ad)');
    expect(bucketsFor('Google search (not an ad)')).not.toContain(channelGroup({ referrer: 'https://mail.google.com/mail/u/0/' }));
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

  test('the "Came from" line of the team email and the saved note use the same names', () => {
    const at = '2026-12-10T16:00:00.000Z';
    const ad: Touch = { utm_source: 'tiktok', utm_medium: 'paid_social', utm_campaign: 'winter-sale', utm_content: 'reel-2', landing: '/sale-booking', at: '2026-12-01T16:00:00.000Z' };
    const bio: Touch = { fbclid: 'IwAR-Bio_Link', referrer: 'https://l.instagram.com/', landing: '/linkinbio', at };
    expect(describeAttribution({ first: ad, last: bio })).toEqual({
      lines: ['Latest visit: Instagram (untagged link) (landed on /linkinbio, Dec 10)', 'First visit: TikTok ad (campaign "winter-sale", ad "reel-2", landed on /sale-booking, Dec 1)'],
      oneLine: 'Latest visit: Instagram (untagged link) (landed on /linkinbio, Dec 10); First visit: TikTok ad (campaign "winter-sale", ad "reel-2", landed on /sale-booking, Dec 1)',
    });
    // One arrival is one line, and the click id is never in it.
    expect(describeAttribution({ first: bio, last: bio })).toEqual({ lines: ['Instagram (untagged link) (landed on /linkinbio, Dec 10)'], oneLine: 'Instagram (untagged link) (landed on /linkinbio, Dec 10)' });

    // They pressed a button on the bio page. The browser adds the button's tags to the latest arrival and to the path,
    // never to the first (tests/tracking-attribution.spec.ts), and the email and the note say what the saved record
    // says. They said "Instagram (untagged link)" beside a record that said "Instagram (not an ad)".
    const named: Touch = { ...bio, utm_source: 'instagram', utm_medium: 'social', utm_campaign: 'bio' };
    const line = 'Instagram (not an ad) (campaign "bio", landed on /linkinbio, Dec 10)';
    const pressed: Attribution = { first: bio, last: named, path: [named] };
    expect(describeAttribution(pressed)).toEqual({ lines: [line], oneLine: line });
    expect(line.startsWith(`${contextFrom(facts({ attribution: pressed })).channel} (`)).toBe(true);
    // An opted-out visitor's arrivals hold only the kind of the click id. The words are the same.
    const quiet: Attribution = { first: withoutClickIds(bio), last: withoutClickIds(named), path: [withoutClickIds(named)] };
    expect(describeAttribution(quiet)?.oneLine).toBe(line);
    // With no list of arrivals beside them as well (a page opened before the list was kept).
    expect(describeAttribution({ first: bio, last: named })?.oneLine).toBe(line);
    // Days later an ad brings them back. The first visit is still named as the record names it.
    const later: Touch = { gclid: 'Cj0-Later', utm_campaign: 'sale', landing: '/', at: '2026-12-18T16:00:00.000Z' };
    expect(describeAttribution({ first: bio, last: later, path: [named, later] })?.lines).toEqual(['Latest visit: Google ad (campaign "sale", landed on /, Dec 18)', `First visit: ${line}`]);
    // A first visit that is not in the list is described from its own copy.
    const typed: Touch = { landing: '/', at: '2026-12-02T16:00:00.000Z' };
    expect(describeAttribution({ first: typed, last: named, path: [named] })?.lines).toEqual([`Latest visit: ${line}`, 'First visit: Direct visit, typed the address or a bookmark (landed on /, Dec 2)']);
    expect(describeAttribution({ last: { utm_medium: 'email', referrer: 'https://mail.google.com/mail/u/0/' } })?.oneLine).toBe('Latest visit: Email');
    expect(describeAttribution(undefined)).toBeUndefined();
    expect(describeAttribution({ path: [ad] })).toBeUndefined();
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

// ── What is left when a click id is taken out ───────────────────────────────

test.describe('an arrival whose click ids were taken out', () => {
  test('keeps the names of the kinds it had, and never a value', () => {
    const ad: Touch = { gclid: 'Cj0-Secret_1', fbclid: 'IwAR-Secret_2', utm_campaign: 'sale', landing: '/', at: '2026-12-01T10:00:00.000Z' };
    expect(withoutClickIds(ad)).toEqual({ click_kinds: 'gclid fbclid', utm_campaign: 'sale', landing: '/', at: '2026-12-01T10:00:00.000Z' });
    expect(CLICK_KINDS_KEY).toBe('click_kinds');
    // The arrival handed in is left as it was.
    expect(ad.gclid).toBe('Cj0-Secret_1');
    // Every kind, always in the order of the one list, whatever order they came in.
    const all: Touch = {};
    for (const key of [...CLICK_ID_KEYS].reverse()) all[key] = `v-${key}`;
    expect(withoutClickIds(all)).toEqual({ click_kinds: CLICK_ID_KEYS.join(' ') });
    // Taking them out twice changes nothing more, and kinds noted earlier are kept when a new id goes.
    expect(withoutClickIds(withoutClickIds(ad))).toEqual(withoutClickIds(ad));
    expect(withoutClickIds({ click_kinds: 'fbclid', gclid: 'x', landing: '/' })).toEqual({ click_kinds: 'gclid fbclid', landing: '/' });
    // Nothing to take out, nothing noted.
    expect(withoutClickIds({ utm_source: 'google', landing: '/' })).toEqual({ utm_source: 'google', landing: '/' });
    expect(withoutClickIds({})).toEqual({});
  });

  test('a browser can send the names, and only the names', () => {
    const kinds = (value: unknown) => sanitizeTouch({ landing: '/', click_kinds: value })?.click_kinds;
    expect(kinds('gclid')).toBe('gclid');
    expect(kinds('fbclid gclid')).toBe('gclid fbclid');
    expect(kinds('  gclid   gclid\tfbclid\n')).toBe('gclid fbclid');
    expect(kinds(CLICK_ID_KEYS.join(' '))).toBe(CLICK_ID_KEYS.join(' '));
    // A click id put where a name belongs, or anything else that is not a name from the list, is dropped.
    expect(kinds('Cj0KCQiA-abc_123')).toBeUndefined();
    expect(kinds('gclid Cj0KCQiA-abc_123 fbclid=IwAR2F4 <script> utm_source')).toBe('gclid');
    expect(kinds('GCLID')).toBeUndefined();
    expect(kinds('gclid,fbclid')).toBeUndefined();
    for (const junk of [7, true, null, ['gclid'], { gclid: 1 }, '']) expect(kinds(junk), JSON.stringify(junk)).toBeUndefined();
    // Names alone are an arrival: an ad brought this visitor, and that is all that is known.
    expect(sanitizeTouch({ click_kinds: 'fbclid' })).toEqual({ click_kinds: 'fbclid' });
    expect(sanitizeTouch({ click_kinds: 'nothing we know' })).toBeUndefined();
    // They are never taken for a click id to send.
    const ctx = contextFrom(facts({ attribution: { first: { click_kinds: 'gclid fbclid', landing: '/' }, path: [{ click_kinds: 'gclid fbclid', landing: '/' }] } }));
    expect(ctx.clickIds).toEqual({});
    expect(ctx.meta.fbc).toBeUndefined();
    expect(ctx).toMatchObject({ channel: 'Google ad', channelGroup: 'Paid Search', sendable: true });
  });

  test('has the same name, the same bucket and the same standing as it had with them, over thousands of arrivals', () => {
    const sources = [undefined, 'google', 'Google', 'bing', 'facebook', 'ig', 'instagram', 'tiktok', 'partner', 'newsletter', 'busby', 'chatgpt.com'];
    const mediums = [undefined, 'cpc', 'paid_social', 'display', 'shopping', 'social', 'email', 'sms', 'qr', 'referral', 'organic'];
    const referrers = [undefined, 'https://www.google.com/', 'https://l.instagram.com/', 'https://m.facebook.com/', 'https://www.paypal.com/checkoutnow', 'https://example.org/blog', 'https://chatgpt.com/'];
    // The last two are a Meta ad's own ids: beside them Meta's click id proves the ad, and so must its kind.
    const extras: Array<Partial<Touch>> = [{}, { gad_source: '1' }, { owned: true }, { utm_campaign: 'spring' }, { campaign_id: '120212345', ad_id: '120255555' }, { utm_id: '120212345' }];
    // No id, each kind alone, and some that come together.
    const ids: Array<Partial<Touch>> = [
      {},
      ...CLICK_ID_KEYS.map((key) => ({ [key]: `id-${key}` })),
      { gclid: 'g', fbclid: 'f' },
      { fbclid: 'f', ttclid: 't' },
      { fbclid: 'f', srsltid: 's' },
      { srsltid: 's', gclid: 'g' },
      { msclkid: 'm', dclid: 'd', srsltid: 's' },
    ];
    const differences: string[] = [];
    let checked = 0;
    for (const utm_source of sources) {
      for (const utm_medium of mediums) {
        for (const referrer of referrers) {
          for (const extra of extras) {
            for (const id of ids) {
              const before: Touch = { ...extra, ...id, landing: '/sale-booking', at: '2026-12-01T10:00:00.000Z' };
              if (utm_source) before.utm_source = utm_source;
              if (utm_medium) before.utm_medium = utm_medium;
              if (referrer) before.referrer = referrer;
              const after = withoutClickIds(before);
              checked += 1;
              const same =
                channelLabel(after) === channelLabel(before) &&
                channelGroup(after) === channelGroup(before) &&
                isDirect(after) === isDirect(before) &&
                standsBack(after) === standsBack(before) &&
                isUntaggedMetaLink(after) === isUntaggedMetaLink(before) &&
                CLICK_ID_KEYS.every((key) => !(key in after) && cameWithClickId(after, key) === Boolean(before[key]));
              if (!same) differences.push(JSON.stringify(before));
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(50_000);
    expect(differences).toEqual([]);

    // The check has teeth: with the names gone as well (how it was before), these are no longer what they were.
    const stripped = (t: Touch): Touch => {
      const out = withoutClickIds(t);
      delete out.click_kinds;
      return out;
    };
    const metaAd: Touch = { fbclid: 'x', campaign_id: '120212345', referrer: 'https://l.instagram.com/', landing: '/' };
    expect([channelLabel(metaAd), channelGroup(metaAd)]).toEqual(['Instagram ad', 'Paid Social']);
    expect([channelLabel(stripped(metaAd)), channelGroup(stripped(metaAd))]).toEqual(['Instagram (not an ad)', 'Organic Social']);
    expect([channelLabel(withoutClickIds(metaAd)), channelGroup(withoutClickIds(metaAd))]).toEqual(['Instagram ad', 'Paid Social']);
    // A link clicked in Instagram that says nothing else keeps its own name too, and stays out of the direct visits.
    const untagged: Touch = { fbclid: 'x', landing: '/' };
    expect([channelLabel(untagged), channelGroup(untagged), isUntaggedMetaLink(untagged)]).toEqual(['Facebook or Instagram (untagged link)', 'Organic Social', true]);
    expect([channelLabel(stripped(untagged)), channelGroup(stripped(untagged)), isUntaggedMetaLink(stripped(untagged))]).toEqual(['Direct visit, typed the address or a bookmark', 'Direct', false]);
    expect([channelLabel(withoutClickIds(untagged)), channelGroup(withoutClickIds(untagged)), isUntaggedMetaLink(withoutClickIds(untagged))]).toEqual(['Facebook or Instagram (untagged link)', 'Organic Social', true]);
    const bareAd: Touch = { ttclid: 'x', landing: '/' };
    expect([isDirect(bareAd), isDirect(stripped(bareAd)), isDirect(withoutClickIds(bareAd))]).toEqual([false, true, false]);
    expect([standsBack(bareAd), standsBack(stripped(bareAd)), standsBack(withoutClickIds(bareAd))]).toEqual([false, true, false]);

    // And the credit for a booking goes to the same arrivals, under every rule.
    const paths: Touch[][] = [
      [{ referrer: 'https://www.google.com/', landing: '/' }, bareAd, { landing: '/appointment' }],
      [metaAd, { gclid: 'g', landing: '/' }, { utm_source: 'busby', utm_medium: 'email' }],
      [{ landing: '/' }, { fbclid: 'f', landing: '/' }, { referrer: 'https://www.paypal.com/checkoutnow' }],
      [{ srsltid: 's' }, { dclid: 'd' }],
    ];
    for (const path of paths) {
      const cleaned = path.map(withoutClickIds);
      for (const model of ['first', 'last', 'linear'] as const) expect(creditPath(cleaned, model), model).toEqual(creditPath(path, model));
      expect(creditedArrival({ path: cleaned })).toEqual(withoutClickIds(creditedArrival({ path })!));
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

// ── What a public page has to download ──────────────────────────────────────

const ROOT = path.join(__dirname, '..');

/** Every source file under a folder of the site, by its path from the top. */
function sourceFiles(folder: string): string[] {
  return readdirSync(path.join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
    const at = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(at);
    return /\.(ts|tsx|mjs)$/.test(entry.name) ? [at] : [];
  });
}

const sourceText = new Map<string, string>();
function readSource(file: string): string {
  if (!sourceText.has(file)) sourceText.set(file, readFileSync(path.join(ROOT, file), 'utf8'));
  return sourceText.get(file)!;
}

/** One of the site's own files, from the words of an import. Undefined for a package. */
function ownFile(from: string, spec: string): string | undefined {
  const base = spec.startsWith('@/') ? spec.slice(2) : spec.startsWith('.') ? path.posix.join(path.posix.dirname(from), spec) : undefined;
  if (!base) return undefined;
  for (const ending of ['', '.ts', '.tsx', '.mjs', '/index.ts', '/index.tsx']) {
    try {
      readSource(base + ending);
      return base + ending;
    } catch {
      // Not under this name. Try the next ending.
    }
  }
  return undefined;
}

/** The site's own files a file loads when it runs. An import that only names types loads nothing. */
function loadedBy(file: string): string[] {
  const found: string[] = [];
  const imports = /(?:^|\n)[ \t]*(?:import|export)\s+(type\s+)?([^;]*?)\s+from\s+['"]([^'"]+)['"]|(?:^|\n)[ \t]*import\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of readSource(file).matchAll(imports)) {
    if (m[1]) continue;
    const names = m[2]?.trim() ?? '';
    const onlyTypes = /^\{[^}]*\}$/.test(names) && names.slice(1, -1).split(',').map((name) => name.trim()).filter(Boolean).every((name) => name.startsWith('type '));
    if (onlyTypes) continue;
    const loaded = ownFile(file, m[3] ?? m[4] ?? m[5]);
    if (loaded) found.push(loaded);
  }
  return found;
}

/** Every file reached from `start`, each with the file that led to it. */
function reachedFrom(start: string): Map<string, string | undefined> {
  const via = new Map<string, string | undefined>([[start, undefined]]);
  const queue = [start];
  for (let file = queue.shift(); file; file = queue.shift()) {
    for (const next of loadedBy(file)) {
      if (via.has(next)) continue;
      via.set(next, file);
      queue.push(next);
    }
  }
  return via;
}

function chainTo(via: Map<string, string | undefined>, file: string): string {
  const chain: string[] = [];
  for (let at: string | undefined = file; at; at = via.get(at)) chain.unshift(at);
  return chain.join(' -> ');
}

test.describe('what a public page has to download', () => {
  // The naming rules and Google's lists of search, social, shopping and video
  // sites: some 25 kB of script that only the server and the admin screens use.
  const SERVER_ONLY_FILES = ['lib/channels.ts', 'lib/source-categories.ts', 'lib/attribution-describe.ts'];
  // Words that are in those files and in no other script the site ships.
  const THEIR_WORDS = ['duckduckgo', 'Paid Search', 'Organic Shopping', '(untagged link)'];

  test("nothing a visitor's browser runs loads the naming rules or Google's lists of sites", () => {
    // What a browser runs: every file marked 'use client' outside the admin
    // screens, and everything those load. A page that is not marked runs on the
    // server and may load what it likes.
    const marked = (file: string) => /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*['"]use client['"]/.test(readSource(file));
    const inBrowser = ['app', 'components', 'hooks', 'contexts'].flatMap(sourceFiles).filter((file) => !file.startsWith('app/admin/') && marked(file));
    expect(inBrowser.length).toBeGreaterThan(30);
    // The two files this rests on, named outright as well.
    const starts = [...inBrowser, 'lib/attribution.ts', 'lib/touch-checks.ts', 'lib/tracker.ts', 'lib/track.ts', 'lib/privacy.ts', 'lib/booking-client.ts'];
    const loaded: string[] = [];
    let reachAttribution = 0;
    for (const start of starts) {
      const via = reachedFrom(start);
      if (via.has('lib/attribution.ts')) reachAttribution += 1;
      for (const file of SERVER_ONLY_FILES) if (via.has(file)) loaded.push(chainTo(via, file));
    }
    expect(loaded).toEqual([]);
    // The walk does follow the pages to the file that used to load the rules: most of them record where a visitor came from.
    expect(reachAttribution).toBeGreaterThan(20);
    // And it sees the rules where they are loaded: the link builder, an admin screen, shows a link's name and bucket.
    const builder = reachedFrom('app/admin/marketing/links/LinkBuilder.tsx');
    expect(chainTo(builder, 'lib/source-categories.ts')).toBe('app/admin/marketing/links/LinkBuilder.tsx -> lib/link-shapes.ts -> lib/channels.ts -> lib/source-categories.ts');
    // The small checks are one set of functions, asked for under either file's name.
    expect(reachedFrom('lib/channels.ts').has('lib/touch-checks.ts')).toBe(true);
    expect(isDirect).toBe(isDirectInBrowser);
    expect(isPaymentReferrer).toBe(isPaymentReferrerInBrowser);
  });

  test('no script a public page loads holds them', async ({ request }) => {
    test.setTimeout(180_000);
    const scriptsOf = async (address: string, headers: Record<string, string> = {}) => {
      const res = await request.get(LOCAL + address, { headers });
      expect(res.status(), address).toBe(200);
      // Every script the page names, in its own tags and in the notes Next leaves for the scripts to load next.
      return [...new Set([...(await res.text()).matchAll(/\/_next\/static\/[^"'\\\s<>)]+?\.js/g)].map((m) => m[0]))];
    };
    const scriptText = new Map<string, string>();
    const wordsIn = async (src: string) => {
      if (!scriptText.has(src)) scriptText.set(src, await (await request.get(LOCAL + src)).text());
      return THEIR_WORDS.filter((word) => scriptText.get(src)!.includes(word));
    };

    // Plain pages, the booking pages, the shop, the pages that record an arrival in the most ways.
    const pages = ['/', '/about', '/faq', '/book-a-fitting', '/sale-booking', '/appointment', '/virtual-consultation', '/locations/elmhurst', '/shop/mattresses', '/products/dream', '/shop-by-feel', '/quiz', '/cart', '/checkout', '/compare', '/linkinbio', '/privacy-choices', '/studio-go'];
    const held: string[] = [];
    for (const page of pages) {
      const scripts = await scriptsOf(page);
      expect(scripts.length, page).toBeGreaterThan(5);
      for (const src of scripts) {
        const words = await wordsIn(src);
        if (words.length) held.push(`${page} loads ${src}, which holds ${words.join(', ')}`);
      }
    }
    expect(held).toEqual([]);

    // The search can find them: the link builder's page still loads them, behind the admin sign-in.
    const user = process.env.ADMIN_USER;
    const password = process.env.ADMIN_PASSWORD;
    if (user && password) {
      const authorization = `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
      const found = new Set<string>();
      for (const src of await scriptsOf('/admin/marketing/links', { authorization })) for (const word of await wordsIn(src)) found.add(word);
      expect([...found].sort()).toEqual([...THEIR_WORDS].sort());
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

  test('the press of a button that runs on the server does not renew the mark, and is still behind the password', async ({ request }) => {
    test.skip(!configured, 'needs ADMIN_USER and ADMIN_PASSWORD');
    const authorization = basic(user!, password!);
    const path = '/admin/no-such-page';
    // How Next sends such a press: a POST that names the action in this header.
    const press = { 'next-action': '0'.repeat(40) };

    const pressed = await request.post(LOCAL + path, { headers: { authorization, ...press }, maxRedirects: 0 });
    expect(pressed.status()).not.toBe(401);
    expect(pressed.headers()['set-cookie'] ?? '').not.toContain('bb_internal');

    // The header alone opens nothing: without the password the answer is the sign-in box.
    for (const wrong of [undefined, basic(user!, `${password}x`)]) {
      const headers: Record<string, string> = wrong ? { authorization: wrong, ...press } : press;
      const refused = await request.post(LOCAL + path, { headers, maxRedirects: 0 });
      expect(refused.status()).toBe(401);
      expect(refused.headers()['set-cookie']).toBeUndefined();
    }

    // Anything else still renews it: an ordinary post, and a page load that merely carries the header.
    const plainPost = await request.post(LOCAL + path, { headers: { authorization }, maxRedirects: 0 });
    expect(plainPost.headers()['set-cookie']).toContain('bb_internal=1');
    const load = await request.get(LOCAL + path, { headers: { authorization, ...press }, maxRedirects: 0 });
    expect(load.headers()['set-cookie']).toContain('bb_internal=1');
  });
});
