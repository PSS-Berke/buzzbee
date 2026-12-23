import { readdirSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { create as createQr } from 'qrcode';
import sitemap from '../app/sitemap';
import { AD_PLATFORMS, isOtherPlatform } from '../lib/ad-platforms';
import type { Touch } from '../lib/attribution';
import { channelGroup, channelLabel, isOwned, standsBack } from '../lib/channels';
import { NOT_LISTED, PAGES_OFF_THE_SITEMAP, isListedPage, linkPages, pageOf } from '../lib/link-pages';
import {
  archiveShortLink,
  changeShortLinkPage,
  countClick,
  createShortLink,
  getShortLink,
  listShortLinks,
  restoreShortLink,
} from '../lib/link-queries';
import { SAMPLE_LINKS } from '../lib/link-samples';
import {
  CARRIED_PARAMS,
  DESTINATION_MAX,
  OTHER,
  QR_MARGIN,
  SLUG_MAX,
  buildTaggedUrl,
  decodeCsvBytes,
  firstWithin,
  formText,
  groupSkips,
  isSlug,
  linkChannel,
  linkLocation,
  parseLinkForm,
  parseSpendCsv,
  qrPath,
  qrSvg,
  randomSlug,
  reportDay,
  savedSpendReport,
  shortUrl,
  shouldCountClick,
  siteOrigin,
  slugify,
  spendCents,
  spendDay,
  spendPeriod,
  spendPlatform,
  spendReport,
  tagValue,
  validateDestination,
  type LinkForm,
  type NewShortLink,
  type SpendRow,
} from '../lib/link-shapes';
import type { TrackingContextInput } from '../lib/marketing-db';
import { insertContext } from '../lib/marketing-queries';
import { groupLabel, groupRows, platformLabel, platformName, toConversions, unmatchedSpend } from '../lib/marketing-report-math';
import { conversionRows, spendRows, type BookingReportRow } from '../lib/marketing-report-queries';
import { spendByMonth, spendCoverage, upsertSpend } from '../lib/spend-queries';
import { CLICK_ID_KEYS, UTM_VOCAB } from '../lib/tracking-config';
import { ADMIN, LOCAL, expect, expectNoSevereViolations, hydrated, pressAndWait, test } from './helpers';
import { makeTestDb, type TestDb } from './pg';

/**
 * Links, QR codes and ad spend (lib/link-shapes.ts, lib/link-queries.ts,
 * lib/spend-queries.ts, app/go/[slug]/route.ts and the two admin pages).
 *
 * Four parts:
 * - the rules, with plain values: what a short link may point at, how tags are
 *   added, which clicks count, and reading the ad platforms' spend files
 * - the SQL, run on a real Postgres inside the test
 * - the short link and QR addresses, asked of the test server (which has no
 *   database, as on a machine with nothing set up)
 * - the two admin pages in a browser, with sample data and without a database
 *
 * Run with: npm run build && npm run test:tracking
 */

const SITE = siteOrigin();

// ── Short names ─────────────────────────────────────────────────────────────

test.describe('short names', () => {
  test('what is typed becomes lower-case letters, digits and hyphens', () => {
    expect(slugify('Spring Sale 2026!')).toBe('spring-sale-2026');
    expect(slugify('  --Café  Müller__QR--  ')).toBe('cafe-muller-qr');
    expect(slugify('WINTER/sale\\now')).toBe('winter-sale-now');
    expect(slugify('a.b.c')).toBe('a-b-c');
  });

  test('3 to 40 characters, or nothing', () => {
    expect(slugify('ab')).toBeUndefined();
    expect(slugify('!!!')).toBeUndefined();
    expect(slugify('')).toBeUndefined();
    expect(slugify('abc')).toBe('abc');
    const long = slugify('x'.repeat(39) + ' yz and more words after that');
    expect(long).toBe('x'.repeat(39));
    expect(long!.length).toBeLessThanOrEqual(SLUG_MAX);
    // Cut at 40, it must not end on a hyphen.
    expect(slugify('a'.repeat(39) + '-bcd')).toBe('a'.repeat(39));
  });

  test('only a finished name passes as one', () => {
    for (const good of ['abc', 'winter-sale', 'k7m2xq9', 'a1-b2-c3', 'x'.repeat(40)]) expect(isSlug(good), good).toBe(true);
    for (const bad of ['', 'ab', 'x'.repeat(41), 'Winter', 'a--b', '-abc', 'abc-', 'a b c', 'a/b', 'a.b', '../admin', 'abc\n', 'ábc']) {
      expect(isSlug(bad), JSON.stringify(bad)).toBe(false);
    }
    for (const notText of [undefined, null, 42, ['abc'], { slug: 'abc' }]) expect(isSlug(notText)).toBe(false);
  });

  test('a random name is a valid one, and two are not the same', () => {
    const made = new Set(Array.from({ length: 200 }, () => randomSlug()));
    expect(made.size).toBe(200);
    for (const slug of made) {
      expect(isSlug(slug), slug).toBe(true);
      expect(slug).toMatch(/^[a-hj-km-np-z2-9]{7}$/);
    }
  });

  test('the short link is built from the site name, never from a request', () => {
    expect(shortUrl('winter-sale')).toBe(`${SITE}/go/winter-sale`);
    expect(SITE).toMatch(/^https?:\/\/[a-z0-9.:-]+$/);
  });
});

// ── Where a link may point ──────────────────────────────────────────────────

test.describe('where a short link may point', () => {
  test('pages of our own site', () => {
    for (const path of [
      '/',
      '/sale-booking',
      '/products/studio-hybrid',
      '/shop/mattresses?sort=price',
      '/faq#returns',
      '/locations/elmhurst?from=flyer&next=%2Fcart',
      '/goodnight',
      '/api-docs',
      '/administrator',
      // Only the tablet's screen itself is closed, not every address that starts with the same letters.
      '/tv-spot',
      '/showroom',
      '/showroom/videos-and-more',
    ]) {
      expect(validateDestination(path), path).toEqual({ ok: true, path });
    }
  });

  test('never another site, however it is dressed up', () => {
    const hostile = [
      '//evil.com',
      '///evil.com',
      '/\\evil.com',
      '/\\/evil.com',
      '\\\\evil.com',
      '/%2F%2Fevil.com',
      '/%2f%2fevil.com',
      '/%5Cevil.com',
      '/%5c%5cevil.com',
      '/x/..//evil.com',
      '/x\\..\\evil.com',
      '/\t/evil.com',
      '/\n/evil.com',
      '/\r/evil.com',
      ' //evil.com',
      '/ /evil.com',
      'https://evil.com',
      'http://evil.com/sale-booking',
      'https://www.mybusby.com.evil.com/',
      'https://www.mybusby.com@evil.com/',
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'mailto:someone@example.com',
      'evil.com',
      'sale-booking',
      '?next=//evil.com',
      '#//evil.com',
      '/sale-booking\u0000',
      '/sale\u0007booking',
      '/sale-booking\u007f',
      '/sale booking',
      '/sale-booking\u00a0',
      '/sale-booking\u202e',
      '/säle',
      '/%',
      '/%zz',
    ];
    for (const value of hostile) {
      const checked = validateDestination(value);
      expect(checked.ok, JSON.stringify(value)).toBe(false);
      // And whatever the check said, a link built from it goes to the home page.
      expect(buildTaggedUrl({ path: value, utm_source: 'google' }), JSON.stringify(value)).toBe('/');
    }
  });

  test('the reason is one the form can show', () => {
    expect(validateDestination('')).toEqual({ ok: false, problem: 'empty' });
    expect(validateDestination(undefined)).toEqual({ ok: false, problem: 'empty' });
    expect(validateDestination(42)).toEqual({ ok: false, problem: 'empty' });
    expect(validateDestination(['/sale-booking'])).toEqual({ ok: false, problem: 'empty' });
    expect(validateDestination('//evil.com')).toEqual({ ok: false, problem: 'not_a_path' });
    expect(validateDestination('/\\evil.com')).toEqual({ ok: false, problem: 'not_a_path' });
    expect(validateDestination('javascript:alert(1)')).toEqual({ ok: false, problem: 'not_a_path' });
    expect(validateDestination('/%2F%2Fevil.com')).toEqual({ ok: false, problem: 'characters' });
    expect(validateDestination('/a\tb')).toEqual({ ok: false, problem: 'characters' });
    expect(validateDestination('/x/..//evil.com')).toEqual({ ok: false, problem: 'off_site' });
    expect(validateDestination('/' + 'a'.repeat(DESTINATION_MAX))).toEqual({ ok: false, problem: 'too_long' });
    expect(validateDestination('/' + 'a'.repeat(DESTINATION_MAX - 1)).ok).toBe(true);
  });

  test('not staff pages, data routes or other short links, however they are spelled', () => {
    for (const path of [
      '/admin',
      '/admin/',
      '/admin/marketing/links',
      '/Admin',
      '/ADMIN/emails',
      '/%61dmin',
      '/%41DMIN/x',
      '/x/../admin',
      '/./admin',
      '/admin?x=1',
      '/admin#top',
      '/api',
      '/api/reserve',
      '/api/admin/export?type=orders',
      '/go',
      '/go/winter-sale',
      '/GO/winter-sale',
      '/sale-booking/../go/loop',
    ]) {
      expect(validateDestination(path), path).toEqual({ ok: false, problem: 'closed' });
    }
  });

  test('not the showroom tablet\'s screen: a code printed for customers must not open a staff screen', () => {
    for (const path of [
      '/tv',
      '/tv/',
      '/TV',
      '/tv?bb_debug=1',
      '/tv#top',
      '/%74v',
      '/x/../tv',
      '/showroom/videos',
      '/showroom/videos/',
      '/Showroom/Videos',
      '/showroom/videos?bb_debug=1',
      '/showroom/%76ideos',
      '/showroom/./videos',
      '/showroom//videos',
      '/x/../showroom///videos',
      '/sale-booking/../showroom/videos',
    ]) {
      expect(validateDestination(path), path).toEqual({ ok: false, problem: 'closed' });
      // Neither the builder's form nor a link made from it gets there.
      expect(buildTaggedUrl({ path, utm_source: 'showroom', utm_medium: 'qr' }), path).toBe('/');
    }
    expect(parseLinkForm({ path: '/tv', source: 'showroom', sourceOther: '', medium: 'qr', mediumOther: '', campaign: 'bed-tags', content: '', label: '', slug: '' })).toEqual({
      ok: false,
      field: 'path',
      problem: 'closed',
    });
  });
});

test.describe('where a followed short link leads', () => {
  const link = { path: '/sale-booking', utm_source: 'busby', utm_medium: 'direct_mail', utm_campaign: 'winter-sale-2026', utm_content: null, utm_term: null, archived_at: null };

  test('to its page on our own site, with its tags', () => {
    expect(linkLocation(link)).toBe(`${SITE}/sale-booking?utm_source=busby&utm_medium=direct_mail&utm_campaign=winter-sale-2026`);
    expect(linkLocation(link, new URLSearchParams('fbclid=IwAR0xYz&utm_source=evil'))).toBe(
      `${SITE}/sale-booking?utm_source=busby&utm_medium=direct_mail&utm_campaign=winter-sale-2026&fbclid=IwAR0xYz`
    );
  });

  test('to the home page when there is no such link, or it was archived', () => {
    expect(linkLocation(null)).toBeNull();
    expect(linkLocation(undefined)).toBeNull();
    expect(linkLocation({ ...link, archived_at: new Date('2026-10-31T21:00:00Z') })).toBeNull();
    expect(linkLocation({ ...link, archived_at: '2026-10-31T21:00:00Z' })).toBeNull();
  });

  test('to the home page when a saved row points somewhere it must not', () => {
    for (const path of ['//evil.com', 'https://evil.com/', '/\\evil.com', '/%2F%2Fevil.com', '/admin', '/go/loop', '/api/reserve', 'javascript:alert(1)', '', '/a b']) {
      expect(linkLocation({ ...link, path }), JSON.stringify(path)).toBeNull();
    }
  });

  test('to the home page when a link saved earlier points at the showroom tablet\'s screen', () => {
    // A row written before this rule, or by anything other than the admin page.
    for (const path of ['/tv', '/tv?utm_source=old', '/showroom/videos', '/showroom/videos?bb_debug=1', '/TV', '/showroom/videos/', '/showroom//videos']) {
      expect(linkLocation({ ...link, path }), path).toBeNull();
      expect(linkLocation({ ...link, path }, new URLSearchParams('gclid=abc')), path).toBeNull();
    }
    // The pages next to it are still pages.
    expect(linkLocation({ ...link, path: '/showroom' })).toBe(`${SITE}/showroom?utm_source=busby&utm_medium=direct_mail&utm_campaign=winter-sale-2026`);
  });

  test('whatever passes the check stays on our site: every mix of the usual tricks', () => {
    const pieces = ['/', '//', '\\', '%2f', '%5C', '%2e', '..', '.', 'admin', 'api', 'go', 'tv', 'showroom', 'videos', 'evil.com', 'x', '@', ':', '?', '#', ';', '%09', '\t', ' ', '%00', 'https:', 'javascript:'];
    const closedParts = ['/admin', '/api', '/go', '/tv', '/showroom/videos'];
    let passed = 0;
    let tried = 0;
    // Each address that passes is held against the five conditions below, and
    // the ones that break a condition are gathered here and looked at once, at
    // the end. Tens of thousands of single checks, one after the other, kept
    // this test busy for longer than its own time limit, and a test that never
    // pauses cannot be stopped by that limit.
    const wrong: string[] = [];
    const check = (path: string) => {
      tried += 1;
      const location = linkLocation({ ...link, path }, new URLSearchParams('gclid=abc'));
      if (location === null) return;
      passed += 1;
      const url = new URL(location);
      // The page as the site will answer it, which takes "//" inside an address for "/".
      const page = decodeURIComponent(url.pathname).toLowerCase().replace(/\/{2,}/g, '/');
      const stays =
        url.origin === SITE &&
        location.startsWith(`${SITE}/`) &&
        // Not a second "/" after the site's name, which a careless server could read as another site.
        !location.startsWith(`${SITE}//`) &&
        !closedParts.some((closed) => page === closed || page.startsWith(`${closed}/`)) &&
        !/[\\\s]/.test(location);
      if (!stays) wrong.push(`${JSON.stringify(path)} leads to ${location}`);
    };
    for (const a of pieces) {
      check(a);
      for (const b of pieces) {
        check(a + b);
        for (const c of pieces) {
          check(a + b + c);
          // Four pieces only behind a leading slash: nothing else can pass at all.
          if (a === '/') for (const d of pieces) check(a + b + c + d);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(25_000);
    // The check is not simply refusing everything.
    expect(passed).toBeGreaterThan(500);
  });

  test('the lookup gets its time and no more', async () => {
    const after = <T,>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
    expect(await firstWithin(after(5, 'found'), 500)).toBe('found');
    expect(await firstWithin(Promise.resolve(null), 500)).toBeNull();

    const started = Date.now();
    expect(await firstWithin(after(2_000, 'too late'), 60)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
    // A lookup that fails is not a reason to keep the visitor waiting or to show an error.
    expect(await firstWithin(Promise.reject(new Error('database down')), 500)).toBeNull();
    expect(await firstWithin(after(5, 1).then(() => Promise.reject(new Error('late failure'))), 500)).toBeNull();
  });
});

// ── Adding the tags ─────────────────────────────────────────────────────────

test.describe('the link with its tags', () => {
  test('tags are added in lower case with no spaces', () => {
    expect(
      buildTaggedUrl({
        path: '/sale-booking',
        utm_source: 'Instagram',
        utm_medium: 'paid_social',
        utm_campaign: 'Winter Sale 2026!',
        utm_content: 'Reel #2',
      })
    ).toBe('/sale-booking?utm_source=instagram&utm_medium=paid_social&utm_campaign=winter-sale-2026&utm_content=reel-2');
    expect(tagValue('  Winter  Sale / 2026 ')).toBe('winter-sale-2026');
    expect(tagValue('nextdoor.com')).toBe('nextdoor.com');
    expect(tagValue('direct_mail')).toBe('direct_mail');
    expect(tagValue('Été_25')).toBe('ete_25');
    expect(tagValue('?&=#')).toBeUndefined();
    expect(tagValue('x'.repeat(100))).toHaveLength(64);
  });

  test('empty tags are left out', () => {
    expect(buildTaggedUrl({ path: '/quiz', utm_source: 'showroom', utm_medium: 'qr', utm_campaign: '', utm_content: null })).toBe(
      '/quiz?utm_source=showroom&utm_medium=qr'
    );
    expect(buildTaggedUrl({ path: '/quiz' })).toBe('/quiz');
    expect(buildTaggedUrl({ path: '/' })).toBe('/');
  });

  test('a query already in the address is kept, and no tag is ever there twice', () => {
    const built = buildTaggedUrl({
      path: '/shop/mattresses?sort=price&utm_source=old&utm_source=older&utm_term=kept&utm_term=dropped',
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'winter',
    });
    const query = new URLSearchParams(built.split('?')[1]);
    expect(built.split('?')[0]).toBe('/shop/mattresses');
    expect(query.getAll('sort')).toEqual(['price']);
    expect(query.getAll('utm_source')).toEqual(['google']);
    expect(query.getAll('utm_medium')).toEqual(['cpc']);
    expect(query.getAll('utm_campaign')).toEqual(['winter']);
    // The builder set no term: the one in the address stays, once.
    expect(query.getAll('utm_term')).toEqual(['kept']);
    for (const key of new Set(query.keys())) expect(query.getAll(key), key).toHaveLength(1);
  });

  test('the "#part" of an address stays at the end', () => {
    expect(buildTaggedUrl({ path: '/faq?tab=care#returns', utm_source: 'busby', utm_medium: 'email' })).toBe(
      '/faq?tab=care&utm_source=busby&utm_medium=email#returns'
    );
  });

  test('a value can never break out of its tag', () => {
    const built = buildTaggedUrl({
      path: '/sale-booking',
      utm_source: 'x&utm_medium=cpc#frag',
      utm_campaign: '"><script>alert(1)</script>',
      utm_content: 'a\r\nLocation: https://evil.com',
    });
    expect(built).toMatch(/^\/sale-booking\?[a-z0-9_=&.-]+$/);
    const query = new URLSearchParams(built.split('?')[1]);
    expect(query.get('utm_source')).toBe('x-utm_medium-cpc-frag');
    expect(query.has('utm_medium')).toBe(false);
    expect(query.get('utm_campaign')).toBe('script-alert-1-script');
    expect(query.get('utm_content')).toBe('a-location-https-evil.com');
  });

  test('what an ad platform added to the short link travels on to the page', () => {
    const link = { path: '/sale-booking', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'winter' };
    const arriving = new URLSearchParams(
      'gclid=Cj0KCQiA-AbC_dEf.123&gad_source=1&gad_campaignid=21500000001&fbclid=IwAR0xYz&ScCid=snap-1&utm_term=king+mattress' +
        '&utm_source=evil&utm_campaign=evil&next=//evil.com&redirect=https://evil.com&email=someone@example.com&gclid=second'
    );
    const built = buildTaggedUrl(link, arriving);
    const query = new URLSearchParams(built.split('?')[1]);
    expect(built.startsWith('/sale-booking?')).toBe(true);
    // The click id is passed on letter for letter: the platform matches it exactly.
    expect(query.get('gclid')).toBe('Cj0KCQiA-AbC_dEf.123');
    expect(query.get('gad_source')).toBe('1');
    expect(query.get('gad_campaignid')).toBe('21500000001');
    expect(query.get('fbclid')).toBe('IwAR0xYz');
    expect(query.get('ScCid')).toBe('snap-1');
    expect(query.get('utm_term')).toBe('king mattress');
    // The link's own tags win, and nothing else gets through.
    expect(query.get('utm_source')).toBe('google');
    expect(query.get('utm_campaign')).toBe('winter');
    for (const key of ['next', 'redirect', 'email']) expect(query.has(key), key).toBe(false);
    for (const key of new Set(query.keys())) expect(query.getAll(key), key).toHaveLength(1);
  });

  test('every click id the site knows is carried, a cut-off or odd one is not', () => {
    for (const key of CLICK_ID_KEYS) expect(CARRIED_PARAMS, key).toContain(key);
    const link = { path: '/quiz', utm_source: 'tiktok', utm_medium: 'paid_social', utm_campaign: 'quiz' };
    const tooLong = buildTaggedUrl(link, new URLSearchParams({ ttclid: 'x'.repeat(501), msclkid: 'ok-1' }));
    expect(new URLSearchParams(tooLong.split('?')[1]).has('ttclid')).toBe(false);
    expect(new URLSearchParams(tooLong.split('?')[1]).get('msclkid')).toBe('ok-1');
    const hidden = buildTaggedUrl(link, new URLSearchParams({ gclid: 'abc\r\nSet-Cookie: x=1' }));
    expect(hidden).not.toContain('gclid');
    expect(hidden).not.toMatch(/[\r\n]/);
  });

  test('the channel a link will be counted under', () => {
    expect(linkChannel({ utm_source: 'instagram', utm_medium: 'paid_social', utm_campaign: 'winter' })).toEqual({
      group: 'Paid Social',
      name: 'Instagram ad',
    });
    expect(linkChannel({ utm_source: 'Google', utm_medium: 'CPC' })).toEqual({ group: 'Paid Search', name: 'Google ad' });
    expect(linkChannel({ utm_source: 'partner', utm_medium: 'qr' })).toEqual({ group: 'Offline', name: 'QR code' });
    expect(linkChannel({ utm_source: 'partner', utm_medium: 'referral' }).group).toBe('Referral');
    expect(linkChannel({ utm_source: 'yelp', utm_medium: 'social' }).group).toBe('Organic Social');
    // What we send to our own list never takes the credit from the ad that came first.
    expect(linkChannel({ utm_source: 'busby', utm_medium: 'email' }).group).toBe('Own');
    expect(linkChannel({ utm_source: 'busby', utm_medium: 'sms' }).group).toBe('Own');
    expect(linkChannel({}).group).toBe('Direct');
  });

  test('paid print, mail, TV and radio have a source of their own, counted as advertising and not as our own list', () => {
    const label = (value: string) => UTM_VOCAB.sources.find((s) => s.value === value)?.label;
    expect(label('print_ad')).toBe('Paid print, mail, TV or radio');
    // "Busby" is now plainly the list we write to, so a paid mailer is not filed under it.
    expect(label('busby')).toBe('Busby: emails and texts to our list');
    expect(UTM_VOCAB.sources.filter((s) => /print|mailer|materials/i.test(s.label)).map((s) => s.value)).toEqual(['print_ad']);

    // Every medium off the internet the builder offers: counted with "QR codes,
    // mailers, TV" under the medium's own name, and able to take the credit.
    const offline: readonly string[] = UTM_VOCAB.offlineMediums;
    const offered = UTM_VOCAB.mediums.filter((m) => offline.includes(m.value));
    expect(offered.map((m) => m.value)).toEqual(['qr', 'print', 'direct_mail', 'flyer', 'billboard', 'tv', 'radio', 'in_store', 'event']);
    for (const medium of offered) {
      const paid = { utm_source: 'print_ad', utm_medium: medium.value };
      expect(linkChannel(paid), medium.value).toEqual({ group: 'Offline', name: medium.label });
      expect(groupLabel(linkChannel(paid).group), medium.value).toBe('QR codes, mailers, TV');
      expect([isOwned(paid), standsBack(paid)], medium.value).toEqual([false, false]);
      // The same piece under our own name stands back behind the ad that came first.
      const own = { utm_source: 'busby', utm_medium: medium.value };
      expect([linkChannel(own).group, standsBack(own)], medium.value).toEqual(['Own', true]);
    }

    // The builder's form takes the new word like any other on its list.
    const made = parseLinkForm({ path: '/sale-booking', source: 'print_ad', sourceOther: '', medium: 'direct_mail', mediumOther: '', campaign: 'Winter Sale 2026', content: '', label: '', slug: '' });
    expect(made.ok && [made.link.utm_source, made.link.utm_medium]).toEqual(['print_ad', 'direct_mail']);
    expect(buildTaggedUrl({ path: '/sale-booking', utm_source: 'print_ad', utm_medium: 'direct_mail', utm_campaign: 'winter-sale-2026' })).toBe(
      '/sale-booking?utm_source=print_ad&utm_medium=direct_mail&utm_campaign=winter-sale-2026'
    );
    // The mailer in the sample is filed as what it is.
    const mailer = SAMPLE_LINKS.find((l) => l.utm_medium === 'direct_mail')!;
    expect(mailer.utm_source).toBe('print_ad');
    expect(SAMPLE_LINKS.filter((l) => l.utm_source === 'busby').map((l) => l.utm_medium)).toEqual(['sms']);
  });

  test('every word the builder offers lands in a named channel', () => {
    for (const source of UTM_VOCAB.sources) {
      for (const medium of UTM_VOCAB.mediums) {
        const { group, name } = linkChannel({ utm_source: source.value, utm_medium: medium.value });
        expect(group, `${source.value} / ${medium.value}`).not.toBe('Direct');
        expect(name.length, `${source.value} / ${medium.value}`).toBeGreaterThan(0);
      }
    }
  });
});

// ── The builder form ────────────────────────────────────────────────────────

test.describe('the builder form', () => {
  const filled: LinkForm = {
    path: ' /sale-booking ',
    source: 'instagram',
    sourceOther: '',
    medium: 'paid_social',
    mediumOther: '',
    campaign: 'Winter Sale 2026',
    content: 'Reel 2',
    label: '  Winter   reel\n',
    slug: '',
  };

  test('a filled form becomes a link ready to save', () => {
    expect(parseLinkForm(filled)).toEqual({
      ok: true,
      slug: null,
      link: {
        path: '/sale-booking',
        label: 'Winter reel',
        utm_source: 'instagram',
        utm_medium: 'paid_social',
        utm_campaign: 'winter-sale-2026',
        utm_content: 'reel-2',
        utm_term: null,
      },
    });
  });

  test('"Other" takes a typed word, and a word not on the list is refused', () => {
    const other = parseLinkForm({ ...filled, source: OTHER, sourceOther: 'Local Paper', medium: OTHER, mediumOther: 'Ad Insert' });
    expect(other.ok && [other.link.utm_source, other.link.utm_medium]).toEqual(['local-paper', 'ad-insert']);
    expect(parseLinkForm({ ...filled, source: OTHER, sourceOther: '  ' })).toEqual({ ok: false, field: 'source', problem: 'missing' });
    expect(parseLinkForm({ ...filled, source: 'made-up' })).toEqual({ ok: false, field: 'source', problem: 'missing' });
    expect(parseLinkForm({ ...filled, source: '' })).toEqual({ ok: false, field: 'source', problem: 'missing' });
    expect(parseLinkForm({ ...filled, medium: '__proto__' })).toEqual({ ok: false, field: 'medium', problem: 'missing' });
    expect(parseLinkForm({ ...filled, campaign: ' !! ' })).toEqual({ ok: false, field: 'campaign', problem: 'missing' });
  });

  test('the page is checked first, the short name last', () => {
    expect(parseLinkForm({ ...filled, path: '//evil.com', source: '' })).toEqual({ ok: false, field: 'path', problem: 'not_a_path' });
    expect(parseLinkForm({ ...filled, path: '/admin' })).toEqual({ ok: false, field: 'path', problem: 'closed' });
    expect(parseLinkForm({ ...filled, slug: 'x!' })).toEqual({ ok: false, field: 'slug', problem: 'slug' });
    const named = parseLinkForm({ ...filled, slug: ' Winter Sale ' });
    expect(named.ok && named.slug).toBe('winter-sale');
  });

  test('a name for the list is plain text of at most 80 characters, and optional', () => {
    const long = parseLinkForm({ ...filled, label: 'x'.repeat(300) });
    expect(long.ok && long.link.label).toHaveLength(80);
    const none = parseLinkForm({ ...filled, label: ' \t ', content: '' });
    expect(none.ok && [none.link.label, none.link.utm_content]).toEqual([null, null]);
  });

  test('a posted field is short text or it is refused', () => {
    const form = new FormData();
    form.set('path', '/sale-booking');
    form.set('long', 'x'.repeat(50));
    form.set('file', new Blob(['hello']), 'hello.txt');
    expect(formText(form, 'path', 40)).toBe('/sale-booking');
    expect(formText(form, 'missing', 40)).toBe('');
    expect(formText(form, 'long', 40)).toBeNull();
    expect(formText(form, 'file', 40)).toBeNull();
  });
});

// ── The pages a link can be picked for ──────────────────────────────────────

// The sitemap's own list, as full addresses.
const SITEMAP_URLS = sitemap().map((entry) => entry.url);
// What the "Links and QR" page offers under its page field.
const LINK_PAGES = linkPages(SITEMAP_URLS);

test.describe('the pages a link can be picked for', () => {
  test('the sitemap\'s pages and the landing pages it leaves out, each once, in order', () => {
    expect(linkPages([])).toEqual([...PAGES_OFF_THE_SITEMAP].sort());
    const pages = linkPages([
      'https://www.mybusby.com',
      'https://www.mybusby.com/',
      'https://www.mybusby.com/faq',
      'https://www.mybusby.com/faq/',
      'https://www.mybusby.com/products/dream?size=queen#specs',
      'https://www.mybusby.com/sale-booking',
      'not an address',
      '',
    ]);
    expect(pages).toEqual([...new Set(['/', '/faq', '/products/dream', ...PAGES_OFF_THE_SITEMAP])].sort());
    expect(pages[0]).toBe('/');
    expect(pages.filter((p) => p === '/sale-booking')).toHaveLength(1);

    // The real list: the ad landing pages are on it, and so is every page the sitemap names.
    for (const page of ['/', '/sale-booking', '/senior-booking', '/studio-go', '/appointment', '/quiz', '/locations/elmhurst', '/shop/mattresses']) {
      expect(LINK_PAGES, page).toContain(page);
    }
    expect(SITEMAP_URLS.length).toBeGreaterThan(15);
    for (const url of SITEMAP_URLS) expect(LINK_PAGES, url).toContain(pageOf(new URL(url).pathname));
    expect(new Set(LINK_PAGES).size).toBe(LINK_PAGES.length);
    // Each one is a page a short link may point at, and every sample link but the one with the slip is on it.
    for (const page of LINK_PAGES) expect(validateDestination(page), page).toEqual({ ok: true, path: page });
    expect(SAMPLE_LINKS.filter((link) => !isListedPage(link.path, LINK_PAGES)).map((link) => link.path)).toEqual(['/sale-bookng']);
  });

  test('an address is looked up by its page: what follows "?" or "#" and a last slash do not matter', () => {
    expect(pageOf('/faq')).toBe('/faq');
    expect(pageOf('/faq/')).toBe('/faq');
    expect(pageOf('/faq?tab=care#returns')).toBe('/faq');
    expect(pageOf('/faq/?tab=care')).toBe('/faq');
    expect(pageOf('/#top')).toBe('/');
    expect(pageOf('/')).toBe('/');
    expect(pageOf('?x=1')).toBe('/');

    for (const listed of ['/sale-booking', ' /sale-booking ', '/sale-booking/', '/sale-booking?from=flyer', '/sale-booking#book', '/', '/?utm_term=x', '/products/dream']) {
      expect(isListedPage(listed, LINK_PAGES), listed).toBe(true);
    }
    // A slip of the finger, a page that was never there, and capitals: the site tells "/FAQ" from "/faq".
    for (const slip of ['/sale-bookng', '/sale-booking-2', '/sale', '/no-such-page-anywhere', '/FAQ', '/Sale-Booking', '/products/no-such-bed']) {
      expect(isListedPage(slip, LINK_PAGES), slip).toBe(false);
    }
    expect(isListedPage('/sale-booking', [])).toBe(false);
  });

  test('every page of the site is offered, or left out on purpose', () => {
    // Pages no link is made for. A new page must be put in the sitemap, in
    // lib/link-pages.ts, or here, or the builder would flag a real page in amber.
    const NOT_FOR_LINKS = [
      // Steps of a purchase, a booking or a signup, reached from the step before.
      '/cart',
      '/checkout',
      '/checkout/success',
      '/checkout/cancel',
      '/appointment/confirmed',
      '/sleep-guide/thanks',
      // Sends its visitors on to /shop/mattresses (next.config.ts).
      '/home-line',
    ];
    const appDir = path.join(__dirname, '..', 'app');
    const routes = readdirSync(appDir, { recursive: true, encoding: 'utf8' })
      .map((file) => file.split(path.sep).join('/'))
      .filter((file) => file === 'page.tsx' || file.endsWith('/page.tsx'))
      .map((file) => `/${file.replace(/\/?page\.tsx$/, '')}`)
      // A page for each product or email template: the sitemap names the products one by one.
      .filter((route) => !route.includes('['))
      // Staff screens and the tablet's screen are closed to short links altogether.
      .filter((route) => validateDestination(route).ok);
    expect(routes.length).toBeGreaterThan(30);
    expect(routes).toContain('/');
    expect(routes).toContain('/sale-booking');
    expect(routes.filter((route) => /^\/(admin|api|go|showroom\/videos)(\/|$)/.test(route))).toEqual([]);

    const unaccounted = routes.filter((route) => !isListedPage(route, LINK_PAGES) && !NOT_FOR_LINKS.includes(route));
    expect(unaccounted).toEqual([]);
    // And nothing is both offered and left out, or left out without being a page.
    expect(NOT_FOR_LINKS.filter((route) => isListedPage(route, LINK_PAGES) || !routes.includes(route))).toEqual([]);
  });

  test('every page offered opens', async ({ request }) => {
    const answers: string[] = [];
    for (const page of LINK_PAGES) {
      const res = await request.get(LOCAL + page, { maxRedirects: 0 });
      if (res.status() !== 200) answers.push(`${page} answered ${res.status()}`);
    }
    expect(answers).toEqual([]);
    // The slip in the sample is a page that is not there.
    expect((await request.get(`${LOCAL}/sale-bookng`, { maxRedirects: 0 })).status()).toBe(404);
  });
});

// ── Which clicks count ──────────────────────────────────────────────────────

test.describe('which clicks on a short link count', () => {
  const IPHONE =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const person = {
    production: true,
    host: 'www.mybusby.com',
    userAgent: IPHONE,
    purposes: [null, null, null, null],
    cookie: '_ga=GA1.1.1.2; bb_optout=1',
  };

  test('a person on the live site counts, opted out or not: the count holds nothing about them', () => {
    expect(shouldCountClick(person)).toBe(true);
    expect(shouldCountClick({ ...person, host: 'mybusby.com', cookie: null })).toBe(true);
  });

  test('previews, local runs and the vercel.app address never count', () => {
    expect(shouldCountClick({ ...person, production: false })).toBe(false);
    for (const host of ['busby-git-main.vercel.app', 'localhost:3000', 'www.mybusby.com.evil.com', '', null, undefined]) {
      expect(shouldCountClick({ ...person, host }), String(host)).toBe(false);
    }
  });

  test('robots, and apps drawing a preview card, do not count', () => {
    const notPeople = [
      null,
      '',
      '   ',
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'WhatsApp/2.23.20.0 A',
      'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
      'Twitterbot/1.0',
      'LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)',
      'TelegramBot (like TwitterBot)',
      'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
      'Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0',
    ];
    for (const userAgent of notPeople) expect(shouldCountClick({ ...person, userAgent }), String(userAgent)).toBe(false);
  });

  test('a program that fetches the address without being a browser does not count', () => {
    // Uptime checks, link checkers and scripts. Every browser people use starts with "Mozilla/".
    for (const userAgent of [
      'curl/8.4.0',
      'python-requests/2.31',
      'Go-http-client/2.0',
      'Wget/1.21.4',
      'okhttp/4.12.0',
      'axios/1.6.8',
      'node',
      'Java/17.0.9',
      'PostmanRuntime/7.36.1',
      'not Mozilla/5.0 at the start',
    ]) {
      expect(shouldCountClick({ ...person, userAgent }), userAgent).toBe(false);
    }
    // Phones, computers and the browsers inside apps all count.
    for (const userAgent of [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22B83 Instagram 359.0.0.59.89',
      `  ${IPHONE}  `,
    ]) {
      expect(shouldCountClick({ ...person, userAgent }), userAgent).toBe(true);
    }
  });

  test('a browser loading the page ahead of a click does not count', () => {
    for (const purposes of [
      ['prefetch', null, null, null],
      [null, 'prefetch;prerender', null, null],
      [null, 'Prefetch', null, null],
      [null, 'prerender', null, null],
      [null, null, 'preview', null],
      [null, null, null, 'prefetch'],
    ]) {
      expect(shouldCountClick({ ...person, purposes }), purposes.join()).toBe(false);
    }
    expect(shouldCountClick({ ...person, purposes: ['', 'navigate', undefined] })).toBe(true);
  });

  test('a staff browser does not count', () => {
    expect(shouldCountClick({ ...person, cookie: 'bb_internal=1' })).toBe(false);
    expect(shouldCountClick({ ...person, cookie: '_ga=GA1.1.1.2; bb_internal=1; x=y' })).toBe(false);
    expect(shouldCountClick({ ...person, cookie: 'bb_internal=0; not_bb_internal=1' })).toBe(true);
  });

  test('a click belongs to the showroom day it happened on', () => {
    // 11:30 PM in Chicago on December 21 is already the 22nd by the server's clock.
    expect(reportDay(new Date('2026-12-22T05:30:00Z'))).toBe('2026-12-21');
    expect(reportDay(new Date('2026-12-22T06:30:00Z'))).toBe('2026-12-22');
    // In summer Chicago is five hours behind, not six.
    expect(reportDay(new Date('2026-07-04T04:30:00Z'))).toBe('2026-07-03');
    expect(reportDay(new Date('2026-07-04T05:30:00Z'))).toBe('2026-07-04');
    expect(reportDay()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

// ── The QR code ─────────────────────────────────────────────────────────────

test.describe('the QR code', () => {
  /** Read a drawn path back into squares, to compare with the code it was drawn from. */
  function squares(path: string, size: number): boolean[][] {
    const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
    const bar = /M(\d+) (\d+)h(\d+)v1h-(\d+)z/g;
    for (const [, x, y, width, back] of path.matchAll(bar)) {
      expect(back).toBe(width);
      for (let i = 0; i < Number(width); i++) grid[Number(y) - QR_MARGIN][Number(x) - QR_MARGIN + i] = true;
    }
    // Nothing in the path but bars.
    expect(path.replace(bar, '')).toBe('');
    return grid;
  }

  test('the drawing has exactly the dark squares of the code', () => {
    for (const slug of ['abc', 'winter-sale', 'x'.repeat(40)]) {
      const { modules } = createQr(shortUrl(slug), { errorCorrectionLevel: 'M' });
      const path = qrPath(modules.size, (row, column) => Boolean(modules.get(row, column)));
      const drawn = squares(path, modules.size);
      for (let row = 0; row < modules.size; row++) {
        for (let column = 0; column < modules.size; column++) {
          expect(drawn[row][column], `${slug} ${row},${column}`).toBe(Boolean(modules.get(row, column)));
        }
      }
      expect(path).toMatch(/^[Mhvz0-9 -]+$/);
    }
  });

  test('the file is a plain picture with white space around the code', () => {
    const path = qrPath(3, (row, column) => row === column);
    expect(path).toBe('M4 4h1v1h-1zM5 5h1v1h-1zM6 6h1v1h-1z');
    expect(qrSvg(3, path, 300)).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 11 11" shape-rendering="crispEdges">' +
        '<rect width="11" height="11" fill="#fff"/><path d="M4 4h1v1h-1zM5 5h1v1h-1zM6 6h1v1h-1z" fill="#000"/></svg>'
    );
    // A row of dark squares is one bar.
    expect(qrPath(4, (row) => row === 1)).toBe('M4 5h4v1h-4z');
    expect(qrPath(2, () => false)).toBe('');
  });

  test('nothing but a drawn path goes into the file', () => {
    expect(qrSvg(3, '"/><script>alert(1)</script>')).toBe('');
    expect(qrSvg(3, 'M4 4h1v1h-1z" onload="alert(1)')).toBe('');
    expect(qrSvg(0, 'M4 4h1v1h-1z')).toBe('');
    expect(qrSvg(2.5, 'M4 4h1v1h-1z')).toBe('');
  });
});

// ── Reading ad spend files ──────────────────────────────────────────────────

const GOOGLE_EXPORT = [
  'Campaign report',
  '"December 1, 2026 - December 3, 2026"',
  'Day,Campaign,Campaign ID,Campaign type,Currency code,Cost,Clicks,Impr.,Avg. CPC',
  '2026-12-01,"Search | Mattress, Elmhurst",21500000001,Search,USD,45.12,31,"1,204",1.46',
  '2026-12-01,Performance Max | Showroom,21500000002,Performance Max,USD,"1,204.50",212,"18,330",5.68',
  '2026-12-02,"Search | Mattress, Elmhurst",21500000001,Search,USD,38.00,27,"1,019",1.41',
  '2026-12-02,Performance Max | Showroom,21500000002,Performance Max,USD,0.00,0,0, --',
  '2026-12-03,"Search | Mattress, Elmhurst",21500000001,Search,USD, --, --, --, --',
  'Total: Campaigns,--,--,--,USD,"1,287.62",270,"20,553",4.77',
  'Total: Account,--,--,--,USD,"1,287.62",270,"20,553",4.77',
  '',
].join('\r\n');

const GOOGLE_ROWS: SpendRow[] = [
  { day: '2026-12-01', platform: 'google', campaign_key: '21500000001', campaign: 'Search | Mattress, Elmhurst', cost_cents: 4512, clicks: 31, impressions: 1204 },
  { day: '2026-12-01', platform: 'google', campaign_key: '21500000002', campaign: 'Performance Max | Showroom', cost_cents: 120450, clicks: 212, impressions: 18330 },
  { day: '2026-12-02', platform: 'google', campaign_key: '21500000001', campaign: 'Search | Mattress, Elmhurst', cost_cents: 3800, clicks: 27, impressions: 1019 },
  { day: '2026-12-02', platform: 'google', campaign_key: '21500000002', campaign: 'Performance Max | Showroom', cost_cents: 0, clicks: 0, impressions: 0 },
];

const META_EXPORT = [
  '"Reporting starts","Reporting ends","Campaign name","Day","Campaign delivery","Results","Amount spent (USD)","Impressions","Link clicks","Campaign ID"',
  '"2026-12-01","2026-12-03","Sale Booking | Prospecting, IL","2026-12-01","active","4","35.20","4120","38","120215550000010001"',
  '"2026-12-01","2026-12-03","Sale Booking | Prospecting, IL","2026-12-02","active","2","41.75","4610","44","120215550000010001"',
  '"2026-12-01","2026-12-03","Quiz ""Find your feel"" | Retargeting","2026-12-02","active","","12.00","980","","120215550000010002"',
  '"2026-12-01","2026-12-03","Quiz ""Find your feel"" | Retargeting","2026-12-03","inactive","","","","","120215550000010002"',
].join('\n');

test.describe('reading ad spend files', () => {
  test('a Google Ads export, as downloaded: title lines, quoted commas, totals', () => {
    const parsed = parseSpendCsv(GOOGLE_EXPORT);
    expect(parsed.shape).toBe('google');
    expect(parsed.rows).toEqual(GOOGLE_ROWS);
    expect(parsed.skipped).toEqual([
      { line: 8, reason: 'no_cost' },
      { line: 9, reason: 'total' },
      { line: 10, reason: 'total' },
    ]);
    // The rows add up to the export's own total line, and the totals were not counted on top.
    expect(parsed.rows.reduce((sum, r) => sum + r.cost_cents, 0)).toBe(128762);
    expect(spendPeriod(parsed.rows)).toEqual({ from: '2026-12-01', to: '2026-12-02' });
  });

  test('a Meta export by day: the row\'s own day, not the report\'s first day', () => {
    const parsed = parseSpendCsv(META_EXPORT);
    expect(parsed.shape).toBe('meta');
    expect(parsed.rows).toEqual([
      { day: '2026-12-01', platform: 'meta', campaign_key: '120215550000010001', campaign: 'Sale Booking | Prospecting, IL', cost_cents: 3520, clicks: 38, impressions: 4120 },
      { day: '2026-12-02', platform: 'meta', campaign_key: '120215550000010001', campaign: 'Sale Booking | Prospecting, IL', cost_cents: 4175, clicks: 44, impressions: 4610 },
      { day: '2026-12-02', platform: 'meta', campaign_key: '120215550000010002', campaign: 'Quiz "Find your feel" | Retargeting', cost_cents: 1200, clicks: null, impressions: 980 },
    ]);
    expect(parsed.skipped).toEqual([{ line: 5, reason: 'no_cost' }]);
  });

  test('a Meta export that is not split by day: only a row covering one day is used', () => {
    const parsed = parseSpendCsv(
      [
        'Reporting starts,Reporting ends,Campaign name,Amount spent (USD),Impressions,Link clicks,Campaign ID',
        '2026-12-01,2026-12-31,Sale Booking,900.00,90000,800,120215550000010001',
        '2026-12-05,2026-12-05,One day only,10.00,100,8,120215550000010009',
        '2026-12-01,2026-12-31,,910.00,90100,808,',
      ].join('\n')
    );
    expect(parsed.shape).toBe('meta');
    expect(parsed.rows).toEqual([
      { day: '2026-12-05', platform: 'meta', campaign_key: '120215550000010009', campaign: 'One day only', cost_cents: 1000, clicks: 8, impressions: 100 },
    ]);
    expect(parsed.skipped).toEqual([
      { line: 2, reason: 'several_days' },
      { line: 4, reason: 'several_days' },
    ]);
  });

  test('a Meta export split by ad set: the ad sets of one campaign and day are added up', () => {
    const parsed = parseSpendCsv(
      [
        'Day,Campaign name,Ad set name,Amount spent (USD),Impressions,Link clicks,Campaign ID',
        '2026-12-01,Sale Booking,Women 35-54,10.10,1000,10,120215550000010001',
        '2026-12-01,Sale Booking,Men 35-54,20.20,2000,,120215550000010001',
        '2026-12-01,Sale Booking,Lookalike,0.05,30,1,120215550000010001',
      ].join('\n')
    );
    expect(parsed.rows).toEqual([
      { day: '2026-12-01', platform: 'meta', campaign_key: '120215550000010001', campaign: 'Sale Booking', cost_cents: 3035, clicks: 11, impressions: 3030 },
    ]);
    expect(parsed.skipped).toEqual([]);
  });

  test('the simple list: any platform word, US dates, "$" and thousands separators', () => {
    const parsed = parseSpendCsv(
      [
        '\ufeffdate,platform,campaign,cost',
        '12/1/2026,Google Ads,winter-sale-2026,$45.12',
        '12/1/2026,facebook,Winter Sale 2026,"$1,200.00"',
        '2026-12-02,Bing,winter-sale-2026,12',
        '"Dec 3, 2026",Mailer,Winter Mailer,500.5',
        '',
        '12/4/2026,,winter-sale-2026,10',
        '13/45/2026,google,winter-sale-2026,10',
        '12/5/2026,google,,10',
        '12/6/2026,google,winter-sale-2026,-5',
        '12/1/2026,Google Ads,winter-sale-2026,$45.12',
        'Total,,,"1,757.62"',
      ].join('\n')
    );
    expect(parsed.shape).toBe('simple');
    expect(parsed.rows).toEqual([
      { day: '2026-12-01', platform: 'google', campaign_key: 'winter-sale-2026', campaign: 'winter-sale-2026', cost_cents: 4512, clicks: null, impressions: null },
      { day: '2026-12-01', platform: 'meta', campaign_key: 'winter sale 2026', campaign: 'Winter Sale 2026', cost_cents: 120000, clicks: null, impressions: null },
      { day: '2026-12-02', platform: 'microsoft', campaign_key: 'winter-sale-2026', campaign: 'winter-sale-2026', cost_cents: 1200, clicks: null, impressions: null },
      { day: '2026-12-03', platform: 'other:mailer', campaign_key: 'winter mailer', campaign: 'Winter Mailer', cost_cents: 50050, clicks: null, impressions: null },
    ]);
    expect(parsed.skipped).toEqual([
      { line: 7, reason: 'no_platform' },
      { line: 8, reason: 'no_date' },
      { line: 9, reason: 'no_campaign' },
      { line: 10, reason: 'no_cost' },
      { line: 11, reason: 'repeat' },
      { line: 12, reason: 'total' },
    ]);
    expect(groupSkips([...parsed.skipped, { line: 20, reason: 'total' }, { line: 21, reason: 'total' }], 2)).toEqual([
      { reason: 'total', count: 3, lines: [12, 20] },
      { reason: 'no_platform', count: 1, lines: [7] },
      { reason: 'no_date', count: 1, lines: [8] },
      { reason: 'no_campaign', count: 1, lines: [9] },
      { reason: 'no_cost', count: 1, lines: [10] },
      { reason: 'repeat', count: 1, lines: [11] },
    ]);
  });

  test('the campaign id is the key when there is one, else the name, lower case', () => {
    const parsed = parseSpendCsv(
      ['date,platform,campaign,campaign id,cost,clicks,impressions', '2026-12-01,google,Brand Search,ABC-123,5,7,"1,000"', '2026-12-01,google,  Brand   Search  ,,6,,'].join('\n')
    );
    expect(parsed.rows.map((r) => [r.campaign_key, r.campaign, r.cost_cents, r.clicks, r.impressions])).toEqual([
      ['abc-123', 'Brand Search', 500, 7, 1000],
      ['brand search', 'Brand Search', 600, null, null],
    ]);
  });

  test('Google\'s "Excel .csv" download: tabs, two bytes per letter', () => {
    const tabbed = GOOGLE_EXPORT.split('\r\n')
      .map((line) => (line.startsWith('2026') || line.startsWith('Day') || line.startsWith('Total') ? line.replace(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/g, '\t') : line))
      .join('\r\n');
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(tabbed, 'utf16le')]);
    const text = decodeCsvBytes(new Uint8Array(bytes));
    expect(text.startsWith('Campaign report')).toBe(true);
    const parsed = parseSpendCsv(text);
    expect(parsed.shape).toBe('google');
    expect(parsed.rows).toEqual(GOOGLE_ROWS);
    // And a plain file with the mark some programs put in front.
    const plain = decodeCsvBytes(new Uint8Array(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(GOOGLE_EXPORT, 'utf8')])));
    expect(parseSpendCsv(plain).rows).toEqual(GOOGLE_ROWS);
  });

  test('a file in another currency is refused, row by row', () => {
    const euros = parseSpendCsv(['Day,Campaign name,Amount spent (EUR),Campaign ID', '2026-12-01,Sale,10.00,1'].join('\n'));
    expect(euros.rows).toEqual([]);
    expect(euros.skipped).toEqual([{ line: 2, reason: 'currency' }]);
    const mixed = parseSpendCsv(['Day,Campaign,Campaign ID,Currency code,Cost', '2026-12-01,A,1,CAD,10.00', '2026-12-01,B,2,usd,10.00'].join('\n'));
    expect(mixed.rows.map((r) => r.campaign_key)).toEqual(['2']);
    expect(mixed.skipped).toEqual([{ line: 2, reason: 'currency' }]);
  });

  test('text that is not a spend file reads as nothing, without failing', () => {
    for (const text of ['', '\n\n', 'hello', 'date,platform\n2026-12-01,google', 'Day,Cost\n2026-12-01,5', '"unclosed, quote\nDay,Campaign,Cost', '\u0000\u0001\u0002', 'a,b,c\n'.repeat(500)]) {
      expect(parseSpendCsv(text), JSON.stringify(text.slice(0, 30))).toEqual({ shape: null, rows: [], lines: [], skipped: [], notes: [] });
    }
    // A list with no platform column is recognised, and says what is missing on every row.
    const noPlatform = parseSpendCsv('date,campaign,cost\n2026-12-01,winter,5\n2026-12-02,winter,6');
    expect(noPlatform).toEqual({
      shape: 'simple',
      rows: [],
      lines: [],
      skipped: [{ line: 2, reason: 'no_platform' }, { line: 3, reason: 'no_platform' }],
      notes: [],
    });
  });

  test('an amount typed with a thousands comma and no quotes is never read as its first part', () => {
    // "12,000" without quotes is two cells, "12" and "000". Read as it stands, a $12,000 mailer would be saved as $12.
    const typed = parseSpendCsv(
      [
        'date,platform,campaign,cost',
        '2026-12-01,mailer,Winter Mailer,12,000',
        '2026-12-01,google,winter-sale-2026,1,204.50',
        '2026-12-01,google,winter-sale-2026,$1,204.50',
        '2026-12-02,google,"Search | Mattress, Elmhurst","1,204.50"',
        '2026-12-03,google,Search | Mattress, Elmhurst,45.12',
        // Empty cells at the end are what a spreadsheet adds, not a fifth column.
        '2026-12-04,google,winter-sale-2026,45.12,,',
        'Total,,,13,254.12',
      ].join('\n')
    );
    expect(typed.rows).toEqual([
      { day: '2026-12-02', platform: 'google', campaign_key: 'search | mattress, elmhurst', campaign: 'Search | Mattress, Elmhurst', cost_cents: 120450, clicks: null, impressions: null },
      { day: '2026-12-04', platform: 'google', campaign_key: 'winter-sale-2026', campaign: 'winter-sale-2026', cost_cents: 4512, clicks: null, impressions: null },
    ]);
    expect(typed.lines).toEqual([5, 7]);
    expect(typed.skipped).toEqual([
      { line: 2, reason: 'too_many_columns' },
      { line: 3, reason: 'too_many_columns' },
      { line: 4, reason: 'too_many_columns' },
      { line: 6, reason: 'too_many_columns' },
      { line: 8, reason: 'total' },
    ]);

    // With more columns after the cost, the split amount would also have pushed its second half into "clicks".
    const wider = parseSpendCsv('Day,Campaign,Campaign ID,Cost,Clicks\n2026-12-01,Brand,215001,1,204.50,31\n2026-12-02,Brand,215001,"1,204.50",31');
    expect(wider.rows).toEqual([
      { day: '2026-12-02', platform: 'google', campaign_key: '215001', campaign: 'Brand', cost_cents: 120450, clicks: 31, impressions: null },
    ]);
    expect(wider.skipped).toEqual([{ line: 2, reason: 'too_many_columns' }]);
    // A heading line with empty cells at its end does not make room for a split amount.
    const padded = parseSpendCsv('date,platform,campaign,cost,,\n2026-12-01,mailer,Winter Mailer,12,000');
    expect(padded.rows).toEqual([]);
    expect(padded.skipped).toEqual([{ line: 2, reason: 'too_many_columns' }]);
  });

  test('a Meta export split by platform is all Meta spend, added up per campaign and day', () => {
    const parsed = parseSpendCsv(
      [
        'Day,Campaign name,Platform,Amount spent (USD),Impressions,Link clicks,Campaign ID',
        '2026-12-05,Sale Booking,facebook,100.00,1000,10,120215550000010001',
        '2026-12-05,Sale Booking,instagram,60.00,600,6,120215550000010001',
        '2026-12-05,Sale Booking,audience_network,40.00,400,4,120215550000010001',
        '2026-12-05,Sale Booking,messenger,0.50,5,,120215550000010001',
      ].join('\n')
    );
    expect(parsed.shape).toBe('meta');
    // Nothing is filed under "other", where a later export without the split would not replace it.
    expect(parsed.rows).toEqual([
      { day: '2026-12-05', platform: 'meta', campaign_key: '120215550000010001', campaign: 'Sale Booking', cost_cents: 20050, clicks: 20, impressions: 2005 },
    ]);
    expect(parsed.skipped).toEqual([]);
    // Every word Meta writes in that column, and an empty cell, is Meta. Only another ad platform named outright is not.
    const mixed = parseSpendCsv(
      [
        'Day,Campaign name,Platform,Amount spent (USD)',
        ...['facebook', 'instagram', 'audience_network', 'messenger', 'threads', 'whatsapp', 'unknown', ''].map((p, i) => `2026-12-05,Campaign ${i},${p},1.00`),
        '2026-12-05,Brand Search,Google Ads,2.00',
        '2026-12-05,Brand Search,Bing,3.00',
      ].join('\n')
    );
    expect(mixed.rows.map((r) => r.platform)).toEqual(['meta', 'meta', 'meta', 'meta', 'meta', 'meta', 'meta', 'meta', 'google', 'microsoft']);
  });

  test('a file is Google\'s only with a heading Google writes; a bare list must name the platform', () => {
    // Typed by hand: this could be anybody's spend.
    const bare = parseSpendCsv('day,campaign,cost\n2026-12-01,Winter Mailer,1200');
    expect(bare.shape).toBe('simple');
    expect(bare.rows).toEqual([]);
    expect(bare.skipped).toEqual([{ line: 2, reason: 'no_platform' }]);
    // Google's own download with the columns it shows by default: no "Campaign ID", so the name is the key.
    const google = parseSpendCsv('Day,Campaign,Currency code,Cost,Clicks,Impr.\n2026-12-05,Brand Search,USD,45.12,31,"1,204"');
    expect(google.shape).toBe('google');
    expect(google.rows).toEqual([
      { day: '2026-12-05', platform: 'google', campaign_key: 'brand search', campaign: 'Brand Search', cost_cents: 4512, clicks: 31, impressions: 1204 },
    ]);
    for (const heading of ['Day,Campaign,Cost,Impr.', 'Day,Campaign,Campaign ID,Cost', 'Day,Campaign,Currency code,Cost']) {
      expect(parseSpendCsv(`${heading}\n`).shape, heading).toBe('google');
    }
    // With a platform column, each row says whose spend it is.
    expect(parseSpendCsv('Day,Platform,Campaign,Campaign ID,Cost\n2026-12-01,Bing,Brand,77,5').rows[0]).toMatchObject({ platform: 'microsoft', campaign_key: '77' });
  });

  test('a campaign id a spreadsheet has rounded is not used: the name is the key, and the report says so', () => {
    const parsed = parseSpendCsv(
      [
        'Day,Campaign name,Amount spent (USD),Impressions,Link clicks,Campaign ID',
        '2026-12-05,Sale Booking,100.00,1000,10,1.20216E+17',
        '2026-12-05,Holiday Reels,50.00,500,5,1.20216E+17',
        '2026-12-06,Sale Booking,30.00,300,3,1.20216e17',
        '2026-12-06,,20.00,200,2,1.20216E+17',
        '2026-12-06,Quiz,10.00,100,1,120215550000010002',
      ].join('\n')
    );
    // Two campaigns that came back with the same rounded id stay two campaigns.
    expect(parsed.rows.map((r) => [r.day, r.campaign_key, r.cost_cents])).toEqual([
      ['2026-12-05', 'sale booking', 10000],
      ['2026-12-05', 'holiday reels', 5000],
      ['2026-12-06', 'sale booking', 3000],
      ['2026-12-06', '120215550000010002', 1000],
    ]);
    expect(parsed.notes).toEqual([
      { line: 2, reason: 'rounded_id' },
      { line: 3, reason: 'rounded_id' },
      { line: 4, reason: 'rounded_id' },
    ]);
    // With no name either, nothing is left to tell the campaign by.
    expect(parsed.skipped).toEqual([{ line: 5, reason: 'no_campaign' }]);
    expect(groupSkips(parsed.notes, 2)).toEqual([{ reason: 'rounded_id', count: 3, lines: [2, 3] }]);
    // Real ids, short or long, are left alone.
    expect(parseSpendCsv(GOOGLE_EXPORT).notes).toEqual([]);
    expect(parseSpendCsv(META_EXPORT).notes).toEqual([]);
  });

  test('the report of an import: rows the database left out move from read to skipped, with their lines', () => {
    const parsed = parseSpendCsv(
      [
        'Day,Campaign,Currency code,Cost,Clicks,Impr.',
        '2026-12-05,Brand Search,USD,45.12,31,"1,204"',
        '2026-12-06,Brand Search,USD,30.00,20,900',
        '2026-12-07,Brand Search,USD,10.00,5,100',
        'Total: Account,--,USD,85.12,56,"2,204"',
      ].join('\n')
    );
    const before = spendReport(parsed);
    expect(before).toEqual({
      shape: 'google',
      read: 3,
      written: null,
      period: { from: '2026-12-05', to: '2026-12-07' },
      skipped: [{ reason: 'total', count: 1, lines: [5] }],
      noted: [],
    });
    // Everything saved.
    expect(savedSpendReport(parsed, { written: 3, held: [], changed: [] })).toEqual({ ...before, status: 'saved', written: 3 });
    // Two days already hold this campaign under its id: those rows were not saved, and the report names their lines.
    const held = [
      { day: '2026-12-05', platform: 'google', campaign_key: 'brand search' },
      { day: '2026-12-06', platform: 'google', campaign_key: 'brand search' },
    ];
    expect(savedSpendReport(parsed, { written: 1, held, changed: [] })).toEqual({
      ...before,
      status: 'saved',
      read: 1,
      written: 1,
      skipped: [
        { reason: 'has_ids', count: 2, lines: [2, 3] },
        { reason: 'total', count: 1, lines: [5] },
      ],
    });
    // Every row left out: nothing was imported, and the report does not say "saved".
    const all = [...held, { day: '2026-12-07', platform: 'google', campaign_key: 'brand search' }];
    expect(savedSpendReport(parsed, { written: 0, held: all, changed: [] })).toMatchObject({ status: 'no_rows', read: 0, written: 0 });
  });

  test('the report of an import: rows that replaced a different amount are saved like any other, and noted with their lines', () => {
    const parsed = parseSpendCsv(
      [
        'Day,Campaign name,Amount spent (USD),Impressions,Link clicks,Campaign ID',
        '2026-12-05,Sale Booking,100.00,1000,10,1.20216E+17',
        '2026-12-06,Sale Booking,30.00,300,3,120215550000010001',
        '2026-12-07,Sale Booking,20.00,200,2,120215550000010001',
      ].join('\n')
    );
    // In the order of the file, whatever order the database names them in.
    const changed = parsed.rows.slice(1).reverse().map(({ day, platform, campaign_key }) => ({ day, platform, campaign_key }));
    const report = savedSpendReport(parsed, { written: 3, held: [], changed });
    expect(report).toMatchObject({ status: 'saved', read: 3, written: 3, skipped: [] });
    expect(report.noted).toEqual([
      { reason: 'new_amount', count: 2, lines: [3, 4] },
      // What was noted when the file was read is still there.
      { reason: 'rounded_id', count: 1, lines: [2] },
    ]);
  });

  test('line ends of any kind, old Mac files included', () => {
    const rows = [
      { day: '2026-12-01', platform: 'google', campaign_key: 'x', campaign: 'x', cost_cents: 100, clicks: null, impressions: null },
      { day: '2026-12-02', platform: 'meta', campaign_key: 'two lines', campaign: 'Two lines', cost_cents: 200, clicks: null, impressions: null },
    ];
    for (const end of ['\n', '\r\n', '\r']) {
      const parsed = parseSpendCsv(['date,platform,campaign,cost', '2026-12-01,google,x,1', `2026-12-02,facebook,"Two${end}lines",2`, 'oops,google,x,1', ''].join(end));
      expect(parsed.shape, JSON.stringify(end)).toBe('simple');
      expect(parsed.rows, JSON.stringify(end)).toEqual(rows);
      // The line number counts the break inside the quoted cell once, whatever kind it is.
      expect(parsed.skipped, JSON.stringify(end)).toEqual([{ line: 5, reason: 'no_date' }]);
    }
  });

  test('a cell can hold a line break, and line numbers still match the file', () => {
    const parsed = parseSpendCsv('date,platform,campaign,cost\n2026-12-01,google,"Two\nlines",5\nnot a date,google,x,5\n');
    expect(parsed.rows.map((r) => r.campaign)).toEqual(['Two lines']);
    expect(parsed.skipped).toEqual([{ line: 4, reason: 'no_date' }]);
  });

  test('dates', () => {
    expect(spendDay('2026-12-01')).toBe('2026-12-01');
    expect(spendDay('2026-2-9')).toBe('2026-02-09');
    expect(spendDay('12/1/2026')).toBe('2026-12-01');
    expect(spendDay('02/29/2028')).toBe('2028-02-29');
    expect(spendDay('Dec 1, 2026')).toBe('2026-12-01');
    expect(spendDay('December 21, 2026')).toBe('2026-12-21');
    expect(spendDay('Sept 3, 2026')).toBe('2026-09-03');
    for (const bad of ['', '2026-02-30', '02/29/2026', '13/01/2026', '2026-13-01', '12/1/26', '1/12', 'yesterday', '2026-12-01T00:00:00Z', '0000-00-00', 'Foo 1, 2026', '1899-12-31']) {
      expect(spendDay(bad), bad).toBeUndefined();
    }
  });

  test('amounts, to the cent', () => {
    const cents: Array<[string, number]> = [
      ['45.12', 4512],
      ['$45.12', 4512],
      ['"1,204.50"'.replace(/"/g, ''), 120450],
      ['1204', 120400],
      ['0', 0],
      ['0.00', 0],
      ['12.5', 1250],
      ['1.15', 115],
      ['19.999', 2000],
      ['19.994', 1999],
      ['USD 12.00', 1200],
      ['12.00 USD', 1200],
      ['US$1,000', 100000],
      ['1,234,567.89', 123456789],
      ['1.204,50', 120450],
      ['12,5', 1250],
      ['.5'.padStart(3, '0'), 50],
    ];
    for (const [text, expected] of cents) expect(spendCents(text), text).toBe(expected);
    for (const bad of ['', '--', ' -- ', '-5', '(5.00)', 'free', '1,2,3', '12,', '5e3', '1 000', '99999999999', '$', 'NaN', '0x10']) {
      expect(spendCents(bad), bad).toBeUndefined();
    }
  });

  test('platform words', () => {
    expect(['Google Ads', 'adwords', 'GOOGLE'].map(spendPlatform)).toEqual(['google', 'google', 'google']);
    // YouTube keeps its own name. The report looks for its campaigns under Google too, where its ads are bought.
    expect(['YouTube', 'You Tube', 'YouTube Ads'].map(spendPlatform)).toEqual(['youtube', 'youtube', 'youtube']);
    expect(['Meta', 'facebook', 'Instagram', 'fb', 'IG'].map(spendPlatform)).toEqual(['meta', 'meta', 'meta', 'meta', 'meta']);
    // Two more of Meta's own places. A cost typed under them was filed apart from the visits its ads brought.
    const metaPlaces = ['Threads', 'threads', 'Threads Ads', 'ThreadsAds', 'Threads ad', 'Meta Threads', 'Messenger', 'Facebook Messenger', 'messenger_ads', 'MESSENGER '];
    expect(metaPlaces.map(spendPlatform)).toEqual(metaPlaces.map(() => 'meta'));
    expect(['Microsoft Advertising', 'bing', 'MSN'].map(spendPlatform)).toEqual(['microsoft', 'microsoft', 'microsoft']);
    // Every other platform the report looks spend up under keeps its own name. All of these
    // used to be filed as "other", where the report never found them.
    expect(['tiktok', 'TikTok Ads', 'Tik Tok', 'Pinterest', 'Snapchat', 'Snap', 'LinkedIn', 'Linked In', 'Reddit', 'Nextdoor', 'Next Door', 'Yelp', 'Yelp Ads'].map(spendPlatform)).toEqual([
      'tiktok', 'tiktok', 'tiktok', 'pinterest', 'snapchat', 'snapchat', 'linkedin', 'linkedin', 'reddit', 'nextdoor', 'nextdoor', 'yelp', 'yelp',
    ]);
    expect(['X', 'x', 'X Ads', 'x.com', 'Twitter', 'X (Twitter)'].map(spendPlatform)).toEqual(['x', 'x', 'x', 'x', 'x', 'x']);
    // What names no platform is "other" and keeps its own name: a mailer, a radio spot, a platform nobody
    // listed. All of these used to be plain "other", and two of them on one day were one row.
    expect(['Mailer', 'radio', 'figs', 'Billboard', 'Spotify'].map(spendPlatform)).toEqual(['other:mailer', 'other:radio', 'other:figs', 'other:billboard', 'other:spotify']);
    // The same name written another way is the same name, so a corrected file still replaces its row.
    expect(['Direct mail', 'direct_mail', ' DIRECT-MAIL ', 'direct  mail.'].map(spendPlatform)).toEqual(new Array(4).fill('other:direct mail'));
    // A cell that says nothing but "other", or holds no word, is plain "other".
    expect(['', 'Other', 'OTHER ', '--', '?!'].map(spendPlatform)).toEqual(['other', 'other', 'other', 'other', 'other']);
    expect(['Other: Valpak', 'other:valpak'].map(spendPlatform)).toEqual(['other:valpak', 'other:valpak']);
    expect(spendPlatform('\u0000Caf\u00e9 K\u00f6ln\u0007')).toBe('other:caf\u00e9 k\u00f6ln');
    expect(spendPlatform('w'.repeat(5000))).toBe(`other:${'w'.repeat(100)}`);
    // Whole words only, however they are joined.
    expect(['google_ads', 'Google-Ads', 'GoogleAds', 'google / cpc', 'FB/IG', 'facebook.com', 'Bing Ads', 'BingAds'].map(spendPlatform)).toEqual([
      'google', 'google', 'google', 'google', 'meta', 'meta', 'microsoft', 'microsoft',
    ]);
    const onNoList = (cells: string[]) => expect(cells.map(spendPlatform)).toEqual(cells.map((cell) => `other:${cell.toLowerCase().replace(/_/g, ' ')}`));
    onNoList(['Metal signs', 'metadata', 'Bingo night', 'figure', 'big sign', 'Ads', 'pads', 'constructor', 'toString']);
    onNoList(['Yelping', 'Snapper', 'Xfinity', 'Redditors', 'pin']);
    // A single letter names a platform only at the start of the cell.
    onNoList(['Brand X', 'Radio X', 'Option X mailer']);
    // Meta's short words for where an ad ran belong to its ad links. In a file they are parts of ordinary words.
    onNoList(['an', 'msg', 'th', 'audience_network', 'Threadless']);
    // "Messenger" and "Threads" are ordinary words too: a local paper and a shop are not Meta. (Both were for a while.)
    onNoList(['City Messenger', 'Elmhurst Messenger', 'Suburban Messenger News', 'Golden Threads Embroidery', 'messenger bag flyer', 'Threads and Ads']);
  });

  test('spend that names no platform on the list is shown under its own name', () => {
    expect(['Valpak', 'local_radio', 'Chamber of Commerce', 'TV', 'WGN radio'].map((cell) => platformLabel(spendPlatform(cell)))).toEqual([
      'Valpak', 'Local Radio', 'Chamber Of Commerce', 'TV', 'WGN Radio',
    ]);
    expect(platformLabel(spendPlatform('Other'))).toBe('Other');
    expect(['other', 'other:valpak'].map(isOtherPlatform)).toEqual([true, true]);
    expect(['google', 'otherworld', ''].map(isOtherPlatform)).toEqual([false, false, false]);
  });

  test('the import and the report file a platform under the same name: one list for both', () => {
    for (const platform of AD_PLATFORMS) {
      for (const word of platform.words) {
        // What the import saves a row under is what the report looks a visit's campaign up under.
        expect(spendPlatform(word), word).toBe(platform.key);
        expect(platformName(word), word).toBe(platform.key);
      }
      for (const word of 'aloneWords' in platform ? platform.aloneWords : []) {
        expect([spendPlatform(word), spendPlatform(`${word} ads`), platformName(word)], word).toEqual([platform.key, platform.key, platform.key]);
      }
      expect(platformLabel(platform.key)).toBe(platform.label);
    }
    expect(AD_PLATFORMS.map((p) => p.key)).toEqual(['google', 'meta', 'microsoft', 'tiktok', 'x', 'linkedin', 'pinterest', 'snapchat', 'reddit', 'nextdoor', 'yelp', 'youtube']);
    expect(platformLabel('youtube')).toBe('YouTube');
    expect(platformLabel('other')).toBe('Other');
  });

  test('spend imported for any source the link builder offers meets the bookings of links tagged with that source', () => {
    const booked = (touch: Touch, id: number): BookingReportRow => ({
      tracked: true,
      internal: false,
      channel_group: channelGroup(touch),
      channel: channelLabel(touch),
      utm_source: touch.utm_source ?? null,
      utm_medium: touch.utm_medium ?? null,
      utm_campaign: touch.utm_campaign ?? null,
      utm_content: null,
      utm_term: null,
      utm_id: null,
      campaign_id: null,
      ad_id: null,
      referrer: null,
      landing: '/sale-booking',
      page: '/sale-booking',
      device: 'phone',
      region: 'US-IL',
      touches: [{ ...touch, landing: '/sale-booking' }],
      id,
      day: '2026-12-05',
      at: '2026-12-05T18:00:00Z',
      outcome: null,
      sale_cents: null,
      paid_via: null,
    });
    // Our own links are never an ad, so "busby" is left to the mailer below.
    for (const source of UTM_VOCAB.sources.filter((s) => s.value !== UTM_VOCAB.ownedSource)) {
      for (const medium of ['cpc', 'paid_social', 'display']) {
        // The platform is typed into the simple list the way the link builder names the source.
        const { rows: spend, skipped } = parseSpendCsv(['date,platform,campaign,cost', `2026-12-05,"${source.label}",Winter,80.00`].join('\n'));
        expect(skipped).toEqual([]);
        const touch: Touch = { utm_source: source.value, utm_medium: medium, utm_campaign: 'winter' };
        const convs = toConversions({ bookings: [booked(touch, 1), booked(touch, 2)] });
        const where = `${source.value} / ${medium}, saved as ${spend[0].platform}`;
        // One row holds the two bookings and the $80. For TikTok, Pinterest, Nextdoor and Yelp it
        // used to be two rows: the bookings with no spend, and "Other ads" with $80 and nobody.
        for (const by of ['channel', 'campaign'] as const) {
          const rows = groupRows(convs, spend, { credit: 'last', by });
          expect(rows.map((r) => [r.bookings, r.spend, r.cost]), `${where}, by ${by}`).toEqual([[2, 8_000, 4_000]]);
        }
        expect(unmatchedSpend(convs, spend), where).toEqual([]);
      }
    }
    // Meta's other places, typed by name. Under "Threads" the $80 sat on a row of its own, with nobody.
    for (const [name, source] of [['Threads', 'threads'], ['Threads', 'th'], ['Messenger', 'messenger'], ['Messenger', 'msg']]) {
      const { rows: spend } = parseSpendCsv(['date,platform,campaign,cost', `2026-12-05,${name},Winter,80.00`].join('\n'));
      const convs = toConversions({ bookings: [booked({ utm_source: source, utm_medium: 'paid_social', utm_campaign: 'winter' }, 1)] });
      const rows = groupRows(convs, spend, { credit: 'last', by: 'campaign' });
      expect(rows.map((r) => [r.detail, r.bookings, r.spend, r.cost]), `${name}, tagged ${source}`).toEqual([['Meta', 1, 8_000, 8_000]]);
      expect(unmatchedSpend(convs, spend), name).toEqual([]);
    }
    // The link builder's printed and broadcast pieces: their cost is typed in under a word that
    // names no platform, and meets the bookings of the piece's own link. The word may be a name
    // that says no kind of piece ("Valpak"), or the piece as a link has it or the builder shows
    // it. (A bill for another kind of piece does not: tests/tracking-reports.spec.ts.)
    const printAd = UTM_VOCAB.sources.find((s) => s.value === 'print_ad')!;
    for (const medium of UTM_VOCAB.offlineMediums) {
      const label = UTM_VOCAB.mediums.find((m) => m.value === medium)?.label ?? medium;
      for (const source of [UTM_VOCAB.ownedSource, 'showroom', 'partner', printAd.value]) {
        // The name the builder has for paid print, mail, TV and radio says several kinds of piece, and its own source.
        for (const name of ['Valpak', medium, label, ...(source === printAd.value ? [printAd.label] : [])]) {
          const { rows: spend } = parseSpendCsv(['date,platform,campaign,cost', `2026-12-05,"${name}",Winter,500.00`].join('\n'));
          expect(isOtherPlatform(spend[0].platform), name).toBe(true);
          const touch: Touch = { utm_source: source, utm_medium: medium, utm_campaign: 'winter' };
          const convs = toConversions({ bookings: [booked(touch, 1)] });
          for (const by of ['channel', 'campaign'] as const) {
            const rows = groupRows(convs, spend, { credit: 'last', by });
            expect(rows.map((r) => [r.bookings, r.spend, r.cost]), `${source} / ${medium}, billed as ${name}, by ${by}`).toEqual([[1, 50_000, 50_000]]);
          }
        }
      }
    }
  });
});

// ── The SQL, on a real Postgres ─────────────────────────────────────────────

test.describe('links and spend in the database', () => {
  let db: TestDb;

  // One database for these tests, and the tests in order: each uses its own rows.
  test.describe.configure({ mode: 'default' });
  test.beforeAll(async () => {
    db = await makeTestDb();
  });
  test.afterAll(async () => {
    await db.close();
  });

  const link = (slug: string, more: Partial<NewShortLink> = {}): NewShortLink => ({
    slug,
    path: '/sale-booking',
    label: null,
    utm_source: 'busby',
    utm_medium: 'direct_mail',
    utm_campaign: 'winter-sale-2026',
    utm_content: null,
    utm_term: null,
    ...more,
  });

  test('a short link is saved once, and its name cannot be taken again', async () => {
    const first = link('winter-sale', { label: "Winter mailer; drop table short_links; --", utm_content: 'postcard-a' });
    expect(await createShortLink(db.q, first)).toBe('created');
    expect(await createShortLink(db.q, link('winter-sale', { path: '/somewhere-else' }))).toBe('taken');

    const saved = await getShortLink(db.q, 'winter-sale');
    expect(saved).toMatchObject({ ...first, archived_at: null });
    expect(saved!.created_at).toBeInstanceOf(Date);
    expect(await getShortLink(db.q, 'no-such-link')).toBeNull();
    // A name is matched exactly: nothing typed into the address can widen the lookup.
    expect(await getShortLink(db.q, "winter-sale' or '1'='1")).toBeNull();
    expect(await getShortLink(db.q, 'winter-sal%')).toBeNull();
  });

  test('of several saves of one name arriving together, exactly one wins', async () => {
    const answers = await Promise.all(Array.from({ length: 5 }, (_, i) => createShortLink(db.q, link('race-name', { path: `/p${i}` }))));
    expect(answers.filter((a) => a === 'created')).toHaveLength(1);
    expect(answers.filter((a) => a === 'taken')).toHaveLength(4);
  });

  test('each click adds one to the day, in a single row per link per day', async () => {
    expect(await countClick(db.q, 'winter-sale', '2026-12-20')).toBe(1);
    expect(await countClick(db.q, 'winter-sale', '2026-12-20')).toBe(2);
    expect(await countClick(db.q, 'winter-sale', '2026-12-21')).toBe(1);
    // Ten at the same moment are ten clicks.
    await Promise.all(Array.from({ length: 10 }, () => countClick(db.q, 'winter-sale', '2026-12-21')));

    const rows = await db.q<{ day: string; clicks: number }>`
      select to_char(day, 'YYYY-MM-DD') as day, clicks from short_link_clicks where slug = ${'winter-sale'} order by day
    `;
    expect(rows).toEqual([
      { day: '2026-12-20', clicks: 2 },
      { day: '2026-12-21', clicks: 11 },
    ]);
  });

  test('a name nobody made is never counted', async () => {
    expect(await countClick(db.q, 'no-such-link', '2026-12-21')).toBeNull();
    expect(await countClick(db.q, "x'; delete from short_links; --", '2026-12-21')).toBeNull();
    const rows = await db.q<{ n: number }>`select count(*)::int as n from short_link_clicks where slug <> ${'winter-sale'}`;
    expect(rows[0].n).toBe(0);
    expect((await db.q<{ n: number }>`select count(*)::int as n from short_links`)[0].n).toBe(2);
  });

  test('an archived link counts nothing and keeps its name; restored, it counts again', async () => {
    expect(await createShortLink(db.q, link('open-house', { path: '/appointment' }))).toBe('created');
    expect(await countClick(db.q, 'open-house', '2026-12-01')).toBe(1);

    expect(await archiveShortLink(db.q, 'open-house')).toBe(true);
    expect(await archiveShortLink(db.q, 'open-house')).toBe(false);
    expect(await archiveShortLink(db.q, 'no-such-link')).toBe(false);
    expect((await getShortLink(db.q, 'open-house'))!.archived_at).toBeInstanceOf(Date);
    expect(await countClick(db.q, 'open-house', '2026-12-02')).toBeNull();
    expect(await createShortLink(db.q, link('open-house'))).toBe('taken');

    expect(await restoreShortLink(db.q, 'open-house')).toBe(true);
    expect(await restoreShortLink(db.q, 'open-house')).toBe(false);
    expect((await getShortLink(db.q, 'open-house'))!.archived_at).toBeNull();
    expect(await countClick(db.q, 'open-house', '2026-12-02')).toBe(1);
    expect(await archiveShortLink(db.q, 'open-house')).toBe(true);
  });

  test('the list shows every link with its clicks: the last 30 showroom days and all time', async () => {
    // Clicks from before the 30 days, on their edge, and (a wrong clock) after today.
    await db.q`
      insert into short_link_clicks (slug, day, clicks) values
        (${'winter-sale'}, ${'2026-11-22'}::date, 100),
        (${'winter-sale'}, ${'2026-11-23'}::date, 7),
        (${'winter-sale'}, ${'2026-12-23'}::date, 1000)
    `;
    const list = await listShortLinks(db.q, '2026-12-22');
    // Links in use first, newest first; the archived one last.
    expect(list.map((l) => l.slug)).toEqual(['race-name', 'winter-sale', 'open-house']);
    const bySlug = Object.fromEntries(list.map((l) => [l.slug, l]));
    // 2 + 11 from the clicks above, 7 from the first of the 30 days. Not the 100 before it or the 1000 after today.
    expect(bySlug['winter-sale'].clicks_30d).toBe(20);
    expect(bySlug['winter-sale'].clicks_all).toBe(1120);
    expect(bySlug['race-name']).toMatchObject({ clicks_30d: 0, clicks_all: 0, archived_at: null });
    expect(bySlug['open-house']).toMatchObject({ clicks_30d: 2, clicks_all: 2, path: '/appointment' });
    expect(bySlug['open-house'].archived_at).toBeInstanceOf(Date);
    // Plain numbers, as the page adds and formats them.
    for (const l of list) expect([typeof l.clicks_30d, typeof l.clicks_all]).toEqual(['number', 'number']);

    expect((await listShortLinks(db.q, '2026-12-22', 1)).map((l) => l.slug)).toEqual(['race-name']);
  });

  test("a saved link's page can be changed, and nothing else about the link changes with it", async () => {
    const before = (await getShortLink(db.q, 'winter-sale'))!;
    expect(before.path).toBe('/sale-booking');
    const clicksBefore = (await listShortLinks(db.q, '2026-12-22')).find((l) => l.slug === 'winter-sale')!;

    expect(await changeShortLinkPage(db.q, 'winter-sale', '/appointment?from=mailer#book')).toBe(true);
    const after = (await getShortLink(db.q, 'winter-sale'))!;
    expect(after).toEqual({ ...before, path: '/appointment?from=mailer#book' });
    // The printed name still counts its clicks, old and new, in the same rows.
    expect(await countClick(db.q, 'winter-sale', '2026-12-21')).toBe(12);
    const clicksAfter = (await listShortLinks(db.q, '2026-12-22')).find((l) => l.slug === 'winter-sale')!;
    expect([clicksAfter.clicks_30d, clicksAfter.clicks_all]).toEqual([clicksBefore.clicks_30d + 1, clicksBefore.clicks_all + 1]);
    // And the followed link leads to the new page, with the tags it always had.
    expect(linkLocation(after)).toBe(
      `${SITE}/appointment?from=mailer&utm_source=busby&utm_medium=direct_mail&utm_campaign=winter-sale-2026&utm_content=postcard-a#book`
    );

    // An archived link's page can be put right before it is switched back on. It stays archived.
    const archived = (await getShortLink(db.q, 'open-house'))!;
    expect(archived.archived_at).toBeInstanceOf(Date);
    expect(await changeShortLinkPage(db.q, 'open-house', '/sale-booking')).toBe(true);
    expect(await getShortLink(db.q, 'open-house')).toEqual({ ...archived, path: '/sale-booking' });

    // No such link: nothing is changed and nothing is made.
    expect(await changeShortLinkPage(db.q, 'no-such-link', '/quiz')).toBe(false);
    expect(await getShortLink(db.q, 'no-such-link')).toBeNull();
    // What is typed is only ever a value: it names one link exactly, and the page is stored as written.
    expect(await changeShortLinkPage(db.q, "winter-sale' or '1'='1", '/quiz')).toBe(false);
    expect(await changeShortLinkPage(db.q, 'winter-sal%', '/quiz')).toBe(false);
    const odd = "/faq?q='; drop table short_links; --";
    expect(await changeShortLinkPage(db.q, 'race-name', odd)).toBe(true);
    expect((await getShortLink(db.q, 'race-name'))!.path).toBe(odd);
    // One link was changed each time, never the others.
    const paths = await db.q<{ slug: string; path: string }>`select slug, path from short_links order by slug`;
    expect(paths).toEqual([
      { slug: 'open-house', path: '/sale-booking' },
      { slug: 'race-name', path: odd },
      { slug: 'winter-sale', path: '/appointment?from=mailer#book' },
    ]);
  });

  test('imported spend is saved, and importing the same file again changes nothing', async () => {
    const { rows } = parseSpendCsv(GOOGLE_EXPORT);
    expect(await upsertSpend(db.q, rows)).toEqual({ written: 4, replaced: 0, held: [], changed: [] });
    expect(await upsertSpend(db.q, rows)).toEqual({ written: 4, replaced: 0, held: [], changed: [] });
    expect(await upsertSpend(db.q, [])).toEqual({ written: 0, replaced: 0, held: [], changed: [] });

    const saved = await spendRows(db.q, '2026-12-01', '2026-12-31');
    expect(saved).toEqual([...GOOGLE_ROWS].sort((a, b) => b.day.localeCompare(a.day) || a.campaign_key.localeCompare(b.campaign_key)));
    const total = await db.q<{ cents: number; n: number }>`select sum(cost_cents)::int as cents, count(*)::int as n from ad_spend`;
    expect(total[0]).toEqual({ cents: 128762, n: 4 });
  });

  test('a corrected file replaces the days it holds and leaves the rest alone', async () => {
    const corrected: SpendRow[] = [
      // Google took invalid clicks off the bill, and the campaign was renamed.
      { ...GOOGLE_ROWS[0], cost_cents: 4000, clicks: 28, impressions: null, campaign: 'Search | Mattress (renamed)' },
      { day: '2026-12-03', platform: 'google', campaign_key: '21500000001', campaign: 'Search | Mattress (renamed)', cost_cents: 2500, clicks: 9, impressions: 400 },
    ];
    expect(await upsertSpend(db.q, corrected)).toEqual({
      written: 2,
      replaced: 0,
      held: [],
      // The corrected day held $45.12. The new day held nothing, so nothing was replaced there.
      changed: [{ day: '2026-12-01', platform: 'google', campaign_key: '21500000001' }],
    });
    // Once more: the amounts are the same now. A changed count of clicks is not a changed amount.
    expect((await upsertSpend(db.q, [{ ...corrected[0], clicks: 27 }, corrected[1]])).changed).toEqual([]);
    await upsertSpend(db.q, corrected);

    const saved = await spendRows(db.q, '2026-12-01', '2026-12-03');
    expect(saved).toHaveLength(5);
    expect(saved.find((r) => r.day === '2026-12-01' && r.campaign_key === '21500000001')).toEqual(corrected[0]);
    expect(saved.find((r) => r.day === '2026-12-01' && r.campaign_key === '21500000002')).toEqual(GOOGLE_ROWS[1]);
    // The range ends are included, and nothing outside comes back.
    expect((await spendRows(db.q, '2026-12-02', '2026-12-02')).map((r) => r.campaign_key)).toEqual(['21500000001', '21500000002']);
    expect(await spendRows(db.q, '2026-12-04', '2026-12-31')).toEqual([]);
  });

  test('the same campaign on two platforms, and a hostile campaign name, are just rows', async () => {
    const odd: SpendRow[] = [
      { day: '2026-12-01', platform: 'meta', campaign_key: '21500000001', campaign: null, cost_cents: 100, clicks: null, impressions: null },
      { day: '2026-12-01', platform: 'other', campaign_key: "x'); drop table ad_spend; --", campaign: '<script>alert(1)</script>', cost_cents: 1, clicks: null, impressions: null },
    ];
    expect((await upsertSpend(db.q, odd)).written).toBe(2);
    const back = await db.q<SpendRow>`
      select to_char(day, 'YYYY-MM-DD') as day, platform, campaign_key, campaign, cost_cents, clicks, impressions
        from ad_spend where platform in ('meta', 'other') order by platform
    `;
    expect(back).toEqual(odd);
    await db.q`delete from ad_spend where platform in ('meta', 'other')`;
  });

  test('a large import is saved whole, and a second run of it adds nothing', async () => {
    // More than one batch: 1,250 days of one campaign, on a platform of its own.
    const many: SpendRow[] = Array.from({ length: 1250 }, (_, i) => ({
      day: new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10),
      platform: 'microsoft',
      campaign_key: 'bulk',
      campaign: 'Bulk',
      cost_cents: 100 + i,
      clicks: i,
      impressions: null,
    }));
    expect(await upsertSpend(db.q, many)).toEqual({ written: 1250, replaced: 0, held: [], changed: [] });
    expect(await upsertSpend(db.q, many)).toEqual({ written: 1250, replaced: 0, held: [], changed: [] });
    const sum = await db.q<{ n: number; cents: number }>`
      select count(*)::int as n, sum(cost_cents)::int as cents from ad_spend where platform = 'microsoft'
    `;
    expect(sum[0]).toEqual({ n: 1250, cents: many.reduce((s, r) => s + r.cost_cents, 0) });
    await db.q`delete from ad_spend where platform = 'microsoft'`;
  });

  test('spend by month and platform, and how far each platform reaches', async () => {
    await upsertSpend(db.q, [
      { day: '2026-11-30', platform: 'google', campaign_key: '21500000001', campaign: 'Search', cost_cents: 999, clicks: null, impressions: null },
      { day: '2026-11-15', platform: 'meta', campaign_key: '120215550000010001', campaign: 'Sale Booking', cost_cents: 5000, clicks: 50, impressions: 6000 },
      { day: '2026-12-02', platform: 'meta', campaign_key: '120215550000010001', campaign: 'Sale Booking', cost_cents: 4175, clicks: 44, impressions: 4610 },
      { day: '2026-12-02', platform: 'meta', campaign_key: '120215550000010002', campaign: 'Quiz', cost_cents: 1200, clicks: null, impressions: 980 },
    ]);

    const months = await spendByMonth(db.q, '2026-11-01', '2026-12-31');
    expect(months).toEqual([
      // 4000 + 120450 + 3800 + 0 + 2500 after the correction above.
      { month: '2026-12', platform: 'google', cost_cents: 130750, clicks: 276, impressions: 19749, campaigns: 2 },
      { month: '2026-12', platform: 'meta', cost_cents: 5375, clicks: 44, impressions: 5590, campaigns: 2 },
      { month: '2026-11', platform: 'meta', cost_cents: 5000, clicks: 50, impressions: 6000, campaigns: 1 },
      // No row of this month says how many clicks: "not known", not zero.
      { month: '2026-11', platform: 'google', cost_cents: 999, clicks: null, impressions: null, campaigns: 1 },
    ]);
    for (const m of months) expect(typeof m.cost_cents, m.month).toBe('number');
    expect(await spendByMonth(db.q, '2026-12-01', '2026-12-01')).toEqual([
      { month: '2026-12', platform: 'google', cost_cents: 124450, clicks: 240, impressions: 18330, campaigns: 2 },
    ]);

    expect(await spendCoverage(db.q)).toEqual([
      { platform: 'google', first_day: '2026-11-30', last_day: '2026-12-03', before_last_day: '2026-12-02', file_from: '2026-11-30' },
      // Two campaigns on its last day are one day of spend. Its two days are weeks apart: two bills, and no file.
      { platform: 'meta', first_day: '2026-11-15', last_day: '2026-12-02', before_last_day: '2026-11-15', file_from: null },
    ]);
    // A single day has none before it.
    const yelp = (...days: string[]) =>
      upsertSpend(db.q, days.map((day) => ({ day, platform: 'yelp', campaign_key: 'local', campaign: 'Local', cost_cents: 300, clicks: null, impressions: null })));
    const yelpReach = async () => (await spendCoverage(db.q)).at(-1);
    await yelp('2026-11-20');
    expect(await yelpReach()).toEqual({ platform: 'yelp', first_day: '2026-11-20', last_day: '2026-11-20', before_last_day: null, file_from: null });
    // Where its file begins: the first day with another one less than a week behind it. The bills before it are no part of it.
    await yelp('2026-09-20', '2026-10-20', '2026-11-27');
    expect(await yelpReach()).toEqual({ platform: 'yelp', first_day: '2026-09-20', last_day: '2026-11-27', before_last_day: '2026-11-20', file_from: null });
    await yelp('2026-12-03', '2026-12-04');
    expect(await yelpReach()).toEqual({ platform: 'yelp', first_day: '2026-09-20', last_day: '2026-12-04', before_last_day: '2026-12-03', file_from: '2026-11-27' });
    await db.q`delete from ad_spend where platform = 'yelp'`;
  });

  // Which campaigns brought nobody is decided by the overview's own rule
  // (lib/marketing-report-math.ts `unmatchedSpend`), from the rows the overview
  // reads: real bookings, paid orders and signups. The Ad spend screen once had
  // a query of its own for this, matching a campaign's key against every saved
  // tracking record on any platform. Each of these cases is from that query's
  // tests, now on real rows.

  /** What the site saves beside a booking, an order or a signup that came through `credited`. */
  const origin = (credited: Touch, path: Touch[] = [credited], more: Partial<TrackingContextInput> = {}) => ({
    channel_group: channelGroup(credited),
    channel: channelLabel(credited),
    utm_source: credited.utm_source ?? null,
    utm_medium: credited.utm_medium ?? null,
    utm_campaign: credited.utm_campaign ?? null,
    utm_id: credited.utm_id ?? null,
    campaign_id: credited.campaign_id ?? null,
    referrer: credited.referrer ?? null,
    landing: credited.landing ?? null,
    touches: path,
    ...more,
  });

  const context = (kind: TrackingContextInput['kind'], ref: string, more: Partial<TrackingContextInput>): TrackingContextInput => ({
    kind,
    ref,
    event_id: null,
    opted_out: false,
    internal: false,
    ga_client_id: null,
    ga_session_id: null,
    fbp: null,
    fbc: null,
    click_ids: {},
    channel_group: null,
    channel: null,
    utm_source: null,
    utm_medium: null,
    utm_campaign: null,
    utm_content: null,
    utm_term: null,
    utm_id: null,
    campaign_id: null,
    adset_id: null,
    ad_id: null,
    referrer: null,
    landing: null,
    touches: [],
    page: '/sale-booking',
    device: 'phone',
    region: 'US-IL',
    value_cents: null,
    ...more,
  });

  async function addBooking(at: string, more: Partial<TrackingContextInput>): Promise<void> {
    const [{ id }] = await db.q<{ id: number }>`
      insert into reservations (name, email, location, created_at)
      values ('Test Customer', 'customer@example.com', 'elmhurst', ${at}::timestamptz)
      returning id::int as id
    `;
    expect(await insertContext(db.q, context('booking', String(id), more))).toBe(true);
  }

  async function addPaidOrder(number: string, at: string, more: Partial<TrackingContextInput>): Promise<void> {
    await db.q`
      insert into web_orders
        (stripe_session_id, order_number, paid_at, fulfillment, currency, subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents)
      values (${`cs_test_${number}`}, ${number}, ${at}::timestamptz, 'ship', 'USD', 50000, 0, 0, 5000, 55000)
    `;
    expect(await insertContext(db.q, context('checkout', number, more))).toBe(true);
  }

  async function addSignup(email: string, at: string, more: Partial<TrackingContextInput>): Promise<void> {
    const [{ id }] = await db.q<{ id: number }>`
      insert into subscribes (email, source, created_at) values (${email}, 'footer-newsletter', ${at}::timestamptz) returning id::int as id
    `;
    expect(await insertContext(db.q, context('signup', String(id), more))).toBe(true);
  }

  /** The list as the Ad spend screen gets it, for showroom days `from` to `to`. */
  async function broughtNobody(from: string, to: string) {
    return unmatchedSpend(toConversions(await conversionRows(db.q, from, to)), await spendRows(db.q, from, to));
  }

  test('campaigns with spend that brought no booking, paid order or signup', async () => {
    await db.q`delete from ad_spend`;
    const spend = (platform: SpendRow['platform'], key: string, campaign: string, cents: number, day = '2026-12-05'): SpendRow => ({
      day, platform, campaign_key: key, campaign, cost_cents: cents, clicks: null, impressions: null,
    });
    await upsertSpend(db.q, [
      spend('google', '21500000001', 'Search | Mattress', 5000),
      spend('google', '21500000001', 'Search | Mattress', 2500, '2026-12-06'),
      spend('google', '21500000002', 'Performance Max', 90000),
      spend('meta', '120215550000010001', 'Sale Booking', 4000),
      spend('meta', '120215550000010002', 'Quiz Retargeting', 3000),
      spend('meta', '120215550000010003', 'Holiday Reels', 7000),
      spend('other', 'winter mailer', 'Winter Mailer', 120000),
      spend('other', 'winter-sale-2026', 'Winter Sale 2026', 800),
      spend('microsoft', 'bing brand', 'Bing Brand', 600),
      spend('microsoft', 'staff only', 'Staff Only', 500),
      spend('microsoft', 'late booking', 'Late Booking', 400),
      spend('microsoft', 'edge of day', 'Edge Of Day', 300),
      spend('microsoft', 'paused', 'Paused', 0),
      // Outside the days asked for.
      spend('google', 'november only', 'November Only', 9999, '2026-11-30'),
    ]);

    const noon = '2026-12-06T18:00:00Z';
    // A booking through a Google ad, known by Google's campaign id on the arrival.
    await addBooking(noon, origin({ gclid: 'abc', gad_campaignid: '21500000001', at: '2026-12-05T18:00:00.000Z' }));
    // A paid order through a Meta ad, by the campaign id our Meta ad links carry.
    await addPaidOrder('BB-261206-AAAAAA', noon, origin({ fbclid: 'def', utm_source: 'facebook', utm_medium: 'paid_social', campaign_id: '120215550000010001' }));
    // A signup through a Meta ad, by utm_id.
    await addSignup('quiz@example.com', noon, origin({ utm_source: 'ig', utm_medium: 'paid', utm_id: '120215550000010002' }));
    // By the campaign name in the link, on an earlier arrival: the mailer first, then a typed address.
    const mailer: Touch = { utm_source: 'busby', utm_medium: 'direct_mail', utm_campaign: 'Winter-Sale-2026', owned: true, at: '2026-12-01T18:00:00.000Z' };
    const typed: Touch = { landing: '/', at: '2026-12-05T18:00:00.000Z' };
    await addBooking(noon, origin(typed, [mailer, typed]));
    // A Bing ad whose link only names its campaign.
    const bing = (campaign: string): Touch => ({ msclkid: 'ghi', utm_source: 'bing', utm_medium: 'cpc', utm_campaign: campaign });
    await addBooking(noon, origin(bing('Bing Brand')));
    // A staff test booking is not a customer the campaign brought.
    await addBooking(noon, origin(bing('staff only'), undefined, { internal: true }));
    // Made half an hour after the last day ended in Chicago, and one made half an hour before.
    await addBooking('2026-12-11T06:30:00Z', origin(bing('late booking')));
    await addBooking('2026-12-11T05:30:00Z', origin(bing('Edge of Day')));
    // A checkout opened from the "Holiday Reels" ad and never paid: its record is saved, no order is.
    expect(
      await insertContext(db.q, context('checkout', 'BB-261206-UNPAID', origin({ fbclid: 'jkl', utm_source: 'facebook', utm_medium: 'paid_social', campaign_id: '120215550000010003' })))
    ).toBe(true);
    // An email that carries the mailer's campaign name is not the mailer.
    await addSignup('news@example.com', noon, origin({ utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'Winter Mailer' }));
    // Arrivals that are not what they should be must not break the reading.
    await addBooking(noon, { touches: ['oops', null, 7, { utm_campaign: null }] as unknown as TrackingContextInput['touches'] });

    const unmatched = await broughtNobody('2026-12-01', '2026-12-10');
    expect(unmatched).toEqual([
      { platform: 'other', campaign_key: 'winter mailer', campaign: 'Winter Mailer', cost_cents: 120000, first_day: '2026-12-05', last_day: '2026-12-05' },
      { platform: 'google', campaign_key: '21500000002', campaign: 'Performance Max', cost_cents: 90000, first_day: '2026-12-05', last_day: '2026-12-05' },
      { platform: 'meta', campaign_key: '120215550000010003', campaign: 'Holiday Reels', cost_cents: 7000, first_day: '2026-12-05', last_day: '2026-12-05' },
      { platform: 'microsoft', campaign_key: 'staff only', campaign: 'Staff Only', cost_cents: 500, first_day: '2026-12-05', last_day: '2026-12-05' },
      { platform: 'microsoft', campaign_key: 'late booking', campaign: 'Late Booking', cost_cents: 400, first_day: '2026-12-05', last_day: '2026-12-05' },
    ]);
    for (const row of unmatched) expect(typeof row.cost_cents).toBe('number');

    // A day later the late booking is inside, and its campaign is matched.
    const wider = await broughtNobody('2026-12-01', '2026-12-11');
    expect(wider.map((r) => r.campaign_key)).not.toContain('late booking');
    expect(wider).toHaveLength(4);
    // November's spend is judged against November's bookings: none.
    expect((await broughtNobody('2026-11-01', '2026-11-30')).map((r) => r.campaign_key)).toEqual(['november only']);
    // The booking made at 11:30 PM in Chicago on the 10th is inside: the showroom's time zone decides the day.
    expect(unmatched.map((r) => r.campaign_key)).not.toContain('edge of day');
    // And the same campaigns are the ones the overview's table by campaign shows with spend and nobody.
    const table = groupRows(toConversions(await conversionRows(db.q, '2026-12-01', '2026-12-10')), await spendRows(db.q, '2026-12-01', '2026-12-10'), {
      credit: 'linear',
      by: 'campaign',
    });
    expect(
      table
        .filter((r) => (r.spend ?? 0) > 0 && r.bookings === 0 && r.orders === 0 && r.signups === 0)
        .map((r) => r.key)
        .sort()
    ).toEqual(unmatched.map((r) => `c:${r.platform}|${r.campaign_key}`).sort());
  });

  test('a campaign that matched on one day of its spend is matched for all of them', async () => {
    const rows = await broughtNobody('2026-12-01', '2026-12-10');
    expect(rows.find((r) => r.campaign_key === '21500000001')).toBeUndefined();
    // With no bookings, orders or signups at all, its two days come back as one line.
    await db.q`delete from tracking_context`;
    await db.q`delete from reservations`;
    await db.q`delete from web_orders`;
    await db.q`delete from subscribes`;
    const all = await broughtNobody('2026-12-01', '2026-12-10');
    expect(all.find((r) => r.campaign_key === '21500000001')).toEqual({
      platform: 'google', campaign_key: '21500000001', campaign: 'Search | Mattress', cost_cents: 7500, first_day: '2026-12-05', last_day: '2026-12-06',
    });
    // The campaign that cost nothing is never listed.
    expect(all.map((r) => r.campaign_key)).not.toContain('paused');
    expect(all).toHaveLength(11);
  });

  // The same days, exported twice with different columns, must still be counted once.

  /** What the table holds for a range of days, as [day, platform, key, cents]. */
  async function inTable(from: string, to: string): Promise<Array<[string, string, string, number]>> {
    const rows = await spendRows(db.q, from, to);
    return rows.map((r): [string, string, string, number] => [r.day, r.platform, r.campaign_key, r.cost_cents]).sort();
  }

  // Google's download with the columns it shows by default, and the same days with "Campaign ID" added.
  const googleByName = (days: string[]) =>
    parseSpendCsv(['Day,Campaign,Currency code,Cost,Clicks,Impr.', ...days.map((d) => `${d},Brand Search,USD,45.12,31,"1,204"`)].join('\n')).rows;
  const googleById = (days: string[]) =>
    parseSpendCsv(['Day,Campaign,Campaign ID,Currency code,Cost,Clicks,Impr.', ...days.map((d) => `${d},Brand Search,215001,USD,45.12,31,"1,204"`)].join('\n')).rows;

  test('two platforms that share a campaign name on one day are two rows, whichever file comes first', async () => {
    const day = '2026-12-05';
    const file = (platform: string, cost: string) => parseSpendCsv(['date,platform,campaign,cost', `${day},${platform},Spring,${cost}`].join('\n')).rows;
    for (const order of [['TikTok', 'Pinterest'], ['Pinterest', 'TikTok']]) {
      await db.q`delete from ad_spend`;
      for (const platform of order) {
        expect(await upsertSpend(db.q, file(platform, platform === 'TikTok' ? '100.00' : '50.00'))).toEqual({ written: 1, replaced: 0, held: [], changed: [] });
      }
      // Both were saved as "other" once, and the second file wrote over the first: $100 of spend was gone.
      expect(await inTable(day, day)).toEqual([
        [day, 'pinterest', 'spring', 5000],
        [day, 'tiktok', 'spring', 10000],
      ]);
    }
    const total = await db.q<{ cents: number }>`select sum(cost_cents)::int as cents from ad_spend`;
    expect(total[0].cents).toBe(15000);
  });

  test('two bills nobody listed, for campaigns of one name on one day, are two rows: in two files, in either order, or in one', async () => {
    const day = '2026-12-01';
    const costs: Record<string, string> = { Valpak: '300', Radio: '450' };
    const file = (...sources: string[]) =>
      parseSpendCsv(['date,platform,campaign,cost', ...sources.map((source) => `${day},${source},Spring sale,${costs[source]}`)].join('\n')).rows;
    const apart: Array<[string, string, string, number]> = [
      [day, 'other:radio', 'spring sale', 45000],
      [day, 'other:valpak', 'spring sale', 30000],
    ];
    // The second import used to write over the first and say so nowhere: $300 of spend was gone.
    for (const imports of [[file('Valpak'), file('Radio')], [file('Radio'), file('Valpak')], [file('Valpak', 'Radio')]]) {
      await db.q`delete from ad_spend`;
      for (const rows of imports) expect(await upsertSpend(db.q, rows)).toEqual({ written: rows.length, replaced: 0, held: [], changed: [] });
      expect(await inTable(day, day)).toEqual(apart);
    }
    // A corrected amount for one of them replaces that one, however its name is written this time.
    const corrected = parseSpendCsv(['date,platform,campaign,cost', `${day}, VALPAK ,Spring Sale,320`].join('\n')).rows;
    expect((await upsertSpend(db.q, corrected)).written).toBe(1);
    expect(await inTable(day, day)).toEqual([apart[0], [day, 'other:valpak', 'spring sale', 32000]]);

    // Both screens tell them apart: how far each reaches, the months, and which of them brought nobody.
    expect((await spendCoverage(db.q)).map((r) => r.platform)).toEqual(['other:radio', 'other:valpak']);
    expect((await spendByMonth(db.q, day, day)).map((r) => [platformLabel(r.platform), r.cost_cents])).toEqual([['Radio', 45000], ['Valpak', 32000]]);
    await addBooking('2026-12-03T18:00:00Z', origin({ utm_source: 'busby', utm_medium: 'radio', utm_campaign: 'spring sale', owned: true, at: '2026-12-03T17:00:00.000Z' }));
    expect((await broughtNobody('2026-12-01', '2026-12-10')).map((r) => [r.platform, r.cost_cents])).toEqual([['other:valpak', 32000]]);
    await db.q`delete from tracking_context`;
    await db.q`delete from reservations`;
  });

  test('one campaign typed once as Facebook and once as Instagram, both Meta: the import says that the second amount replaced the first', async () => {
    const day = '2026-12-01';
    const list = (...lines: string[]) => parseSpendCsv(['date,platform,campaign,cost', ...lines].join('\n'));
    const facebook = list(`${day},Facebook,Summer,100`);
    const instagram = list('2026-11-30,Instagram,Summer,50', `${day},Instagram,Summer,50`);
    const spot = { day, platform: 'meta', campaign_key: 'summer' };

    await db.q`delete from ad_spend`;
    expect(await upsertSpend(db.q, facebook.rows)).toEqual({ written: 1, replaced: 0, held: [], changed: [] });
    // $100 is gone. It used to be gone without a word: "Imported 2 rows", and nothing else.
    const saved = await upsertSpend(db.q, instagram.rows);
    expect(saved).toEqual({ written: 2, replaced: 0, held: [], changed: [spot] });
    expect(savedSpendReport(instagram, saved).noted).toEqual([{ reason: 'new_amount', count: 1, lines: [3] }]);
    expect(await inTable(day, day)).toEqual([[day, 'meta', 'summer', 5000]]);
    // In one file they are added up, and nothing is replaced but that sum.
    const both = list(`${day},Facebook,Summer,100`, `${day},Instagram,Summer,50`);
    expect((await upsertSpend(db.q, both.rows)).changed).toEqual([spot]);
    expect((await upsertSpend(db.q, both.rows)).changed).toEqual([]);

    // The same for a day that was filed under the campaign's name and now comes with its id.
    const withIds = (...costs: number[]): SpendRow[] =>
      costs.map((cost_cents, i) => ({ day, platform: 'meta', campaign_key: `12021555000001000${i + 1}`, campaign: 'Summer', cost_cents, clicks: null, impressions: null }));
    expect(await upsertSpend(db.q, withIds(18000))).toEqual({
      written: 1,
      replaced: 1,
      held: [],
      changed: [{ ...spot, campaign_key: '120215550000010001' }],
    });
    // Two campaigns of that name that come to the amount filed under it changed nothing.
    await db.q`delete from ad_spend`;
    await upsertSpend(db.q, both.rows);
    expect(await upsertSpend(db.q, withIds(9000, 6000))).toEqual({ written: 2, replaced: 1, held: [], changed: [] });
    // A row that is left out replaces nothing, whatever amount it names.
    expect(await upsertSpend(db.q, facebook.rows)).toEqual({ written: 0, replaced: 0, held: [spot], changed: [] });
  });

  test('a Google export without campaign ids, then the same days with them: each day is counted once', async () => {
    await db.q`delete from ad_spend`;
    const days = ['2026-12-05', '2026-12-06'];
    // The same campaign name on another platform is somebody else's spend and stays.
    await upsertSpend(db.q, [{ day: '2026-12-05', platform: 'meta', campaign_key: 'brand search', campaign: 'Brand Search', cost_cents: 700, clicks: null, impressions: null }]);

    expect(googleByName(days).map((r) => r.campaign_key)).toEqual(['brand search', 'brand search']);
    expect(await upsertSpend(db.q, googleByName(days))).toEqual({ written: 2, replaced: 0, held: [], changed: [] });
    // The rows filed under the name give way to the same campaign under its id.
    expect(await upsertSpend(db.q, googleById(days))).toEqual({ written: 2, replaced: 2, held: [], changed: [] });
    const once: Array<[string, string, string, number]> = [
      ['2026-12-05', 'google', '215001', 4512],
      ['2026-12-05', 'meta', 'brand search', 700],
      ['2026-12-06', 'google', '215001', 4512],
    ];
    expect(await inTable('2026-12-01', '2026-12-31')).toEqual(once);

    // Importing either file again, in any order, changes nothing.
    expect(await upsertSpend(db.q, googleById(days))).toEqual({ written: 2, replaced: 0, held: [], changed: [] });
    expect(await upsertSpend(db.q, googleByName(days))).toEqual({
      written: 0,
      replaced: 0,
      held: [
        { day: '2026-12-05', platform: 'google', campaign_key: 'brand search' },
        { day: '2026-12-06', platform: 'google', campaign_key: 'brand search' },
      ],
      changed: [],
    });
    expect(await inTable('2026-12-01', '2026-12-31')).toEqual(once);
  });

  test('the other way round: with ids first, a later file without them adds only the days that are new', async () => {
    await db.q`delete from ad_spend`;
    expect(await upsertSpend(db.q, googleById(['2026-12-05', '2026-12-06']))).toEqual({ written: 2, replaced: 0, held: [], changed: [] });
    // The campaign's name in other capitals is still the same campaign.
    const later = googleByName(['2026-12-05', '2026-12-06', '2026-12-07']).map((r) => ({ ...r, campaign: 'BRAND SEARCH' }));
    expect(await upsertSpend(db.q, later)).toEqual({
      written: 1,
      replaced: 0,
      held: [
        { day: '2026-12-05', platform: 'google', campaign_key: 'brand search' },
        { day: '2026-12-06', platform: 'google', campaign_key: 'brand search' },
      ],
      changed: [],
    });
    expect(await inTable('2026-12-01', '2026-12-31')).toEqual([
      ['2026-12-05', 'google', '215001', 4512],
      ['2026-12-06', 'google', '215001', 4512],
      ['2026-12-07', 'google', 'brand search', 4512],
    ]);
    const total = await db.q<{ cents: number }>`select sum(cost_cents)::int as cents from ad_spend`;
    expect(total[0].cents).toBe(3 * 4512);
  });

  test('two campaigns that share a name replace the one row their name was filed under', async () => {
    await db.q`delete from ad_spend`;
    const day = '2026-12-05';
    // Without ids the two could not be told apart and were added up.
    await upsertSpend(db.q, [{ day, platform: 'google', campaign_key: 'brand search', campaign: 'Brand Search', cost_cents: 7000, clicks: null, impressions: null }]);
    const apart: SpendRow[] = [
      { day, platform: 'google', campaign_key: '215001', campaign: 'Brand Search', cost_cents: 4500, clicks: null, impressions: null },
      { day, platform: 'google', campaign_key: '215002', campaign: 'Brand Search', cost_cents: 2500, clicks: null, impressions: null },
      // No name: nothing to look for, nothing removed.
      { day, platform: 'google', campaign_key: '215003', campaign: null, cost_cents: 100, clicks: null, impressions: null },
    ];
    expect(await upsertSpend(db.q, apart)).toEqual({ written: 3, replaced: 1, held: [], changed: [] });
    expect(await inTable(day, day)).toEqual([
      [day, 'google', '215001', 4500],
      [day, 'google', '215002', 2500],
      [day, 'google', '215003', 100],
    ]);
  });

  test('a Meta export split by platform and the plain one of the same days, in either order, are one day of spend', async () => {
    const split = parseSpendCsv(
      [
        'Day,Campaign name,Platform,Amount spent (USD),Impressions,Link clicks,Campaign ID',
        '2026-12-05,Sale Booking,facebook,100.00,1000,10,120215550000010001',
        '2026-12-05,Sale Booking,audience_network,40.00,400,4,120215550000010001',
      ].join('\n')
    ).rows;
    const plain = parseSpendCsv(
      ['Day,Campaign name,Amount spent (USD),Impressions,Link clicks,Campaign ID', '2026-12-05,Sale Booking,140.00,1400,14,120215550000010001'].join('\n')
    ).rows;
    for (const order of [[split, plain], [plain, split]]) {
      await db.q`delete from ad_spend`;
      for (const rows of order) expect(await upsertSpend(db.q, rows)).toEqual({ written: 1, replaced: 0, held: [], changed: [] });
      expect(await inTable('2026-12-01', '2026-12-31')).toEqual([['2026-12-05', 'meta', '120215550000010001', 14000]]);
    }
  });

  test('a file that holds a campaign with an id and one of the same name without is saved as it stands, every time', async () => {
    await db.q`delete from ad_spend`;
    const day = '2026-12-05';
    const withId: SpendRow = { day, platform: 'meta', campaign_key: '120215550000010001', campaign: 'Sale Booking', cost_cents: 100, clicks: null, impressions: null };
    const noId: SpendRow = { day, platform: 'meta', campaign_key: 'sale booking', campaign: 'Sale Booking', cost_cents: 50, clicks: null, impressions: null };
    // Enough other rows to put the two in different parts of a large import, in both orders.
    const filler = (n: number): SpendRow[] =>
      Array.from({ length: n }, (_, i) => ({
        day: new Date(Date.UTC(2021, 0, 1 + i)).toISOString().slice(0, 10),
        platform: 'meta',
        campaign_key: '120215550000010009',
        campaign: 'Filler',
        cost_cents: 1,
        clicks: null,
        impressions: null,
      }));
    const both: Array<[string, string, string, number]> = [
      [day, 'meta', '120215550000010001', 100],
      [day, 'meta', 'sale booking', 50],
    ];
    for (const rows of [[withId, noId], [noId, ...filler(1000), withId], [withId, ...filler(1000), noId]]) {
      // Twice: the second run must not let one push the other out either.
      for (let run = 0; run < 2; run++) {
        expect(await upsertSpend(db.q, rows), `${rows.length} rows, run ${run}`).toEqual({ written: rows.length, replaced: 0, held: [], changed: [] });
        expect(await inTable(day, day), `${rows.length} rows, run ${run}`).toEqual(both);
      }
    }
    await db.q`delete from ad_spend`;
  });
});

// ── The addresses, on the test server ───────────────────────────────────────

test.describe('the short link address', () => {
  test('with no database, any short link leads to the home page and is never kept', async ({ request }) => {
    for (const path of ['/go/anything', '/go/winter-sale', '/go/WINTER-SALE', '/go/k7m2xq9?gclid=abc&utm_source=x']) {
      const res = await request.get(LOCAL + path, { maxRedirects: 0 });
      expect(res.status(), path).toBe(302);
      expect(res.headers()['location'], path).toBe('/');
      expect(res.headers()['cache-control'], path).toBe('no-store');
      expect(res.headers()['x-robots-tag'], path).toBe('noindex');
      expect(res.headers()['set-cookie'], path).toBeUndefined();
    }
  });

  test('a name that could not be a short link is answered the same way, without a lookup', async ({ request }) => {
    for (const path of ['/go/a', '/go/a--b', '/go/..%2F..%2Fadmin', '/go/%2F%2Fevil.com', '/go/x%0d%0aSet-Cookie:%20a=b', `/go/${'x'.repeat(500)}`, '/go/%E0%A4%A']) {
      const res = await request.get(LOCAL + path, { maxRedirects: 0 });
      // An address that is not valid at all is refused by the server before it reaches the route.
      // Whatever the answer, it must never be a redirect to anywhere but the home page.
      if (res.status() === 302) {
        expect(res.headers()['location'], path).toBe('/');
        expect(res.headers()['cache-control'], path).toBe('no-store');
      } else {
        expect(res.status(), path).toBeGreaterThanOrEqual(400);
        expect(res.headers()['location'], path).toBeUndefined();
      }
      expect(res.headers()['set-cookie'], path).toBeUndefined();
    }
  });

  test('asking for the headers only gets the same answer', async ({ request }) => {
    const res = await request.head(`${LOCAL}/go/winter-sale`, { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(res.headers()['location']).toBe('/');
    expect(res.headers()['cache-control']).toBe('no-store');
    expect(res.headers()['x-robots-tag']).toBe('noindex');
  });

  test('a short link can only be followed, not posted to', async ({ request }) => {
    for (const method of ['post', 'put', 'delete', 'patch'] as const) {
      const res = await request[method](`${LOCAL}/go/winter-sale`, { maxRedirects: 0, data: { x: 1 } });
      expect(res.status(), method).toBe(405);
    }
  });

  test('search engines are told to stay out of /go/', async ({ request }) => {
    const res = await request.get(`${LOCAL}/robots.txt`);
    expect(res.status()).toBe(200);
    const lines = (await res.text()).split('\n').map((l) => l.trim());
    expect(lines).toContain('Disallow: /go/');
    // The rules that were there before still are.
    for (const kept of ['Disallow: /cart', 'Disallow: /checkout', 'Disallow: /api/', 'Allow: /']) expect(lines, kept).toContain(kept);
  });
});

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;

test.describe('the QR code file', () => {
  const authorization = basic(ADMIN.username, ADMIN.password);

  test('staff only', async ({ request }) => {
    const res = await request.get(`${LOCAL}/api/admin/marketing/qr?slug=winter-sale`, { maxRedirects: 0 });
    expect(res.status()).toBe(401);
    expect(await res.text()).not.toContain('<svg');
  });

  test('a picture to download, holding the short link and nothing else', async ({ request }) => {
    const res = await request.get(`${LOCAL}/api/admin/marketing/qr?slug=winter-sale`, { headers: { authorization } });
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toBe('image/svg+xml; charset=utf-8');
    expect(res.headers()['content-disposition']).toBe('attachment; filename="busby-qr-winter-sale.svg"');
    expect(res.headers()['cache-control']).toBe('no-store');
    expect(res.headers()['x-content-type-options']).toBe('nosniff');

    // It is the code for the short link, drawn square for square.
    const { modules } = createQr(shortUrl('winter-sale'), { errorCorrectionLevel: 'M' });
    const path = qrPath(modules.size, (row, column) => Boolean(modules.get(row, column)));
    expect(await res.text()).toBe(qrSvg(modules.size, path));
  });

  test('anything that is not a short link name is refused, and none of it comes back', async ({ request }) => {
    const hostile = ['', 'a', 'UPPER', '../x', '"><script>alert(1)</script>', 'a b', 'x'.repeat(41), 'abc%0d%0aX-Injected: 1'];
    for (const slug of hostile) {
      const res = await request.get(`${LOCAL}/api/admin/marketing/qr?slug=${encodeURIComponent(slug)}`, { headers: { authorization } });
      expect(res.status(), slug).toBe(400);
      expect(res.headers()['content-type'], slug).toBe('text/plain; charset=utf-8');
      expect(res.headers()['content-disposition'], slug).toBeUndefined();
      expect(await res.text(), slug).toBe('No such short link name.');
    }
    const none = await request.get(`${LOCAL}/api/admin/marketing/qr`, { headers: { authorization } });
    expect(none.status()).toBe(400);
  });
});

// ── The two admin pages, in a browser ───────────────────────────────────────

// Every scan and every press of a button that runs on the server goes through
// tests/helpers.ts (`expectNoSevereViolations`, `pressAndWait`), which says why.

const LINKS_TITLE = 'Links and QR · Admin · Busby';
const SPEND_TITLE = 'Ad spend · Admin · Busby';

/** How far the page reaches past the right edge of the screen, in pixels. Zero on a page that fits. */
const sidewaysOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

const PHONE = { width: 390, height: 844 };

const NOT_LIVE = 'Not saved: this is not the live site';
const PASTE_BOX = 'Paste a Google Ads or Meta export, by day';

test.describe('the Links and QR page', () => {
  test.use({ httpCredentials: ADMIN });

  test('with sample data: every link with its short link, QR code, clicks and channel', async ({ page }) => {
    await page.goto('/admin/marketing/links?demo=1');
    await expect(page.getByRole('heading', { level: 1, name: 'Links and QR' })).toBeVisible();
    await expect(page.getByText('Sample data', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Links and QR' })).toHaveAttribute('aria-current', 'page');

    const table = page.getByRole('region', { name: 'Links table' });
    const rows = table.locator('tbody tr');
    await expect(rows).toHaveCount(6);
    const first = rows.nth(0);
    await expect(first).toContainText('Winter sale mailer, 60126 and 60181');
    await expect(first).toContainText('/sale-booking');
    await expect(first).toContainText('print_ad / direct_mail / winter-sale-2026 / postcard-a');
    await expect(first).toContainText(`${SITE.replace(/^https?:\/\//, '')}/go/winter-sale`);
    await expect(first.getByRole('cell').nth(4)).toHaveText('184');
    await expect(rows.nth(2).getByRole('cell').nth(5)).toHaveText('1,438');
    await expect(rows.nth(2)).toContainText('Paid Social');
    await expect(rows.nth(2)).toContainText('Instagram ad');

    // "Counts as" names each channel the way the overview does, never by the bucket's short name.
    const countsAs = rows.locator('td:nth-child(2) > div:first-child');
    await expect(countsAs).toHaveText(SAMPLE_LINKS.map((link) => groupLabel(linkChannel(link).group)));
    // The paid mailer is advertising. Only the text to our own list stands back.
    await expect(countsAs.nth(0)).toHaveText('QR codes, mailers, TV');
    await expect(rows.nth(0).locator('td:nth-child(2)')).toContainText('Mailer');
    await expect(countsAs.nth(1)).toHaveText('QR codes, mailers, TV');
    await expect(countsAs.nth(3)).toHaveText('Link on another site');
    await expect(countsAs.nth(5)).toHaveText('Our own emails and print');
    await expect(countsAs.filter({ hasText: /^(Direct|Own|Offline|Referral|Display|Paid Other)$/ })).toHaveCount(0);

    // One QR code per link, each drawn as a picture with a name, and a file to download.
    await expect(table.getByRole('img')).toHaveCount(6);
    await expect(first.getByRole('img')).toHaveAttribute('aria-label', `QR code for ${SITE}/go/winter-sale`);
    await expect(first.getByRole('link', { name: 'Download QR code for winter-sale' })).toHaveAttribute(
      'href',
      '/api/admin/marketing/qr?slug=winter-sale'
    );
    // The drawing on the page is the same one the file holds.
    const { modules } = createQr(shortUrl('winter-sale'), { errorCorrectionLevel: 'M' });
    await expect(first.locator('svg[role="img"] path')).toHaveAttribute(
      'd',
      qrPath(modules.size, (row, column) => Boolean(modules.get(row, column)))
    );

    // Links in use can be archived; the archived one can be restored.
    await expect(table.getByRole('button', { name: /^Archive short link/ })).toHaveCount(5);
    await expect(rows.nth(5)).toContainText('Archived Oct 31, 2026');
    await expect(rows.nth(5).getByRole('button', { name: 'Restore short link fall-open-house' })).toBeVisible();

    // Each link has two things to copy: the short link, and the long address with its tags for an ad.
    await expect(table.getByRole('button', { name: /^Copy short link / })).toHaveCount(6);
    await expect(table.getByRole('button', { name: /^Copy link with tags / })).toHaveCount(6);
    await expect(first.getByRole('button', { name: 'Copy link with tags winter-sale' })).toHaveText('Copy link with tags winter-sale');

    // The one link whose page is on no list is flagged in amber, in its own row and nowhere else.
    const slip = rows.nth(4);
    await expect(slip).toContainText('Labor Day flyer');
    await expect(slip).toContainText('/sale-bookng');
    await expect(table.getByText(NOT_LISTED)).toHaveCount(1);
    await expect(slip.getByText(NOT_LISTED)).toBeVisible();
    expect(await slip.getByText(NOT_LISTED).evaluate((el) => getComputedStyle(el).color)).toBe(
      await page.getByText('Sample data', { exact: true }).evaluate((el) => getComputedStyle(el).color)
    );

    // Every link's page can be changed, also the archived one's. The box is closed until asked for.
    await expect(table.locator('details')).toHaveCount(6);
    await expect(table.locator('details[open]')).toHaveCount(0);
    // A box with a list of suggestions is announced as a "combobox".
    const box = slip.getByRole('combobox', { name: 'Page for short link labor-day' });
    await expect(box).toBeHidden();
    await slip.locator('summary').click();
    await expect(slip.locator('summary')).toHaveText('Change page of short link labor-day');
    await expect(box).toBeVisible();
    await expect(box).toHaveValue('/sale-bookng');
    await expect(slip.getByRole('button', { name: 'Save page of short link labor-day' })).toBeVisible();
    // It offers the same pages as the form above.
    const listId = await box.getAttribute('list');
    expect(await page.locator(`datalist[id="${listId}"] option`).evaluateAll((options) => options.map((o) => o.getAttribute('value')))).toEqual(LINK_PAGES);

    await expectNoSevereViolations(page, LINKS_TITLE);
  });

  test('on a phone the page is no wider than the screen; the table scrolls inside its own box', async ({ page }) => {
    await page.setViewportSize(PHONE);
    for (const address of ['/admin/marketing/links?demo=1', '/admin/marketing/links', '/admin/marketing/links?done=archived&demo=1']) {
      await page.goto(address);
      await expect(page.getByRole('heading', { level: 1, name: 'Links and QR' })).toBeVisible();
      expect(await sidewaysOverflow(page), address).toBe(0);
    }
    // The wide table is still all there, reached by scrolling its own box.
    const table = page.getByRole('region', { name: 'Links table' });
    expect(await table.evaluate((box) => box.scrollWidth > box.clientWidth)).toBe(true);
    await expectNoSevereViolations(page, LINKS_TITLE);
  });

  test('sample data only when asked for', async ({ page }) => {
    for (const address of ['/admin/marketing/links', '/admin/marketing/links?demo=0', '/admin/marketing/links?demo=1&demo=1', '/admin/marketing/links?demo=true']) {
      await page.goto(address);
      await expect(page.getByRole('heading', { level: 1, name: 'Links and QR' })).toBeVisible();
      await expect(page.getByText('Sample data', { exact: true }), address).toHaveCount(0);
      await expect(page.getByText('Winter sale mailer'), address).toHaveCount(0);
    }
  });

  test('without a database: the list says so and the form is still there', async ({ page }) => {
    await page.goto('/admin/marketing/links');
    await expect(page.getByText('The links could not be loaded. Try again in a minute.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Links (not loaded)' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Make short link and QR code' })).toBeEnabled();
    await expectNoSevereViolations(page, LINKS_TITLE);
  });

  test('the form shows the finished link and its channel as it is filled in, without asking the server', async ({ page }) => {
    await page.goto('/admin/marketing/links');
    await hydrated(page);
    // What the form could send from here on: anything that is not a plain
    // "get", and any request to an admin or data address. The site's own
    // background loading (the pages behind the links in view, its scripts) is
    // not the form's doing and carries nothing that was typed.
    const asked: string[] = [];
    page.on('request', (r) => {
      const url = new URL(r.url());
      const readyingAPage = Boolean(r.headers()['next-router-prefetch']) || url.searchParams.has('_rsc');
      const ours = /^\/(admin|api|go)(\/|$)/.test(url.pathname);
      if (r.method() !== 'GET' || (ours && !readyingAPage)) asked.push(`${r.method()} ${r.url()}`);
    });

    const tagged = page.getByTestId('tagged-link');
    const countsAs = page.getByTestId('counts-as');
    await expect(tagged).toHaveText('Shown once the page is filled in');
    await expect(countsAs).toHaveText('Shown once source and medium are chosen');
    await expect(page.getByRole('button', { name: 'Copy link with tags', exact: true })).toBeDisabled();

    await page.getByLabel('Page on this site').fill('/sale-booking');
    await expect(tagged).toHaveText(`${SITE}/sale-booking`);
    await page.getByLabel('Source', { exact: true }).selectOption({ label: 'Instagram' });
    await page.getByLabel('Medium', { exact: true }).selectOption({ label: 'Social ad' });
    await page.getByLabel('Campaign').fill('Winter Sale 2026');
    await page.getByLabel('Content (optional)').fill('Reel #2');
    await expect(tagged).toHaveText(
      `${SITE}/sale-booking?utm_source=instagram&utm_medium=paid_social&utm_campaign=winter-sale-2026&utm_content=reel-2`
    );
    await expect(countsAs).toContainText('Paid Social');
    await expect(countsAs).toContainText('Instagram ad');

    // Every word on both lists is one the channel rules know.
    await expect(page.getByLabel('Source', { exact: true }).locator('option')).toHaveCount(UTM_VOCAB.sources.length + 2);
    await expect(page.getByLabel('Medium', { exact: true }).locator('option')).toHaveCount(UTM_VOCAB.mediums.length + 2);

    // "Other" opens a box for a word of one's own.
    await expect(page.getByLabel('Other source')).toHaveCount(0);
    await page.getByLabel('Source', { exact: true }).selectOption({ label: 'Other' });
    await page.getByLabel('Other source').fill('Daily Herald');
    await page.getByLabel('Medium', { exact: true }).selectOption({ label: 'Print' });
    await expect(tagged).toContainText('utm_source=daily-herald&utm_medium=print');
    // The channel is named as on the overview, not by the bucket's short name.
    await expect(countsAs.locator('span').first()).toHaveText('QR codes, mailers, TV');

    // What we send to our own list: the plain name, and the note that the ad that came first keeps the credit.
    await page.getByLabel('Source', { exact: true }).selectOption({ label: 'Busby: emails and texts to our list' });
    await page.getByLabel('Medium', { exact: true }).selectOption({ label: 'Text message' });
    await expect(countsAs.locator('span').first()).toHaveText('Our own emails and print');
    await expect(countsAs).toContainText('Credit stays with the ad that came first');
    // A paid mailer is advertising: it has a source of its own and takes the credit like any other ad.
    await page.getByLabel('Source', { exact: true }).selectOption({ label: 'Paid print, mail, TV or radio' });
    await page.getByLabel('Medium', { exact: true }).selectOption({ label: 'Mailer' });
    await expect(tagged).toContainText('utm_source=print_ad&utm_medium=direct_mail');
    await expect(countsAs.locator('span').first()).toHaveText('QR codes, mailers, TV');
    await expect(countsAs.locator('span').nth(1)).toHaveText('Mailer');
    await expect(countsAs).not.toContainText('Credit stays with the ad that came first');
    await page.getByLabel('Source', { exact: true }).selectOption({ label: 'Partner or referral' });
    await page.getByLabel('Medium', { exact: true }).selectOption({ label: 'Link on another site' });
    await expect(countsAs.locator('span').first()).toHaveText('Link on another site');
    await page.getByLabel('Medium', { exact: true }).selectOption({ label: 'Banner ad' });
    await expect(countsAs.locator('span').first()).toHaveText('Banner ads');

    // A page on another site is refused on the spot, and no link is shown for it.
    for (const elsewhere of ['//evil.com', 'https://evil.com', '/\\evil.com', '/admin']) {
      await page.getByLabel('Page on this site').fill(elsewhere);
      await expect(page.getByLabel('Page on this site'), elsewhere).toHaveAttribute('aria-invalid', 'true');
      await expect(tagged, elsewhere).toHaveText('Shown once the page is filled in');
    }
    await expect(page.getByText('Staff pages and short links cannot be used')).toBeVisible();
    await expectNoSevereViolations(page, LINKS_TITLE);

    expect(asked).toEqual([]);
  });

  test('saving happens on the live site only, and the form says so', async ({ page }) => {
    await page.goto('/admin/marketing/links');
    await hydrated(page);
    await page.getByLabel('Page on this site').fill('/sale-booking');
    await page.getByLabel('Source', { exact: true }).selectOption('showroom');
    await page.getByLabel('Medium', { exact: true }).selectOption('qr');
    await page.getByLabel('Campaign').fill('bed-tags');
    await page.getByLabel('Short name (optional)').fill('Bed Tags');
    await pressAndWait(page, page.getByRole('button', { name: 'Make short link and QR code' }));
    await expect(page.getByRole('status').filter({ hasText: NOT_LIVE })).toBeVisible();
    // What was typed and chosen is still there, to try again or change.
    await expect(page.getByLabel('Page on this site')).toHaveValue('/sale-booking');
    await expect(page.getByLabel('Source', { exact: true })).toHaveValue('showroom');
    await expect(page.getByLabel('Medium', { exact: true })).toHaveValue('qr');
    await expect(page.getByLabel('Campaign')).toHaveValue('bed-tags');
    await expect(page.getByLabel('Short name (optional)')).toHaveValue('Bed Tags');
    await expect(page.getByTestId('tagged-link')).toHaveText(
      `${SITE}/sale-booking?utm_source=showroom&utm_medium=qr&utm_campaign=bed-tags`
    );
    await expectNoSevereViolations(page, LINKS_TITLE);
  });

  test('the server checks the form again, whatever the browser let through', async ({ page }) => {
    await page.goto('/admin/marketing/links');
    await hydrated(page);
    await page.getByLabel('Page on this site').fill('/sale-booking');
    await page.getByLabel('Source', { exact: true }).selectOption('google');
    await page.getByLabel('Medium', { exact: true }).selectOption('cpc');
    await page.getByLabel('Campaign').fill('winter');
    await page.getByLabel('Short name (optional)').fill('x!');
    await pressAndWait(page, page.getByRole('button', { name: 'Make short link and QR code' }));
    await expect(page.getByRole('alert').filter({ hasText: 'Not saved: check the marked field' })).toBeVisible();
    await expect(page.getByLabel('Short name (optional)')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('3 to 40 letters, digits or hyphens')).toBeVisible();
    await expectNoSevereViolations(page, LINKS_TITLE);
  });

  test('a copy button puts the link on the clipboard and says so', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: LOCAL });
    await page.goto('/admin/marketing/links?demo=1');
    await hydrated(page);
    const copy = page.getByRole('button', { name: 'Copy short link winter-sale' });
    await copy.click();
    await expect(page.getByRole('button', { name: 'Copied short link winter-sale' })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Copied to the clipboard' })).toHaveCount(1);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${SITE}/go/winter-sale`);

    // The long address with its tags, for an ad that should lead straight to the page.
    await page.getByRole('button', { name: 'Copy link with tags winter-sale' }).click();
    await expect(page.getByRole('button', { name: 'Copied link with tags winter-sale' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      `${SITE}/sale-booking?utm_source=print_ad&utm_medium=direct_mail&utm_campaign=winter-sale-2026&utm_content=postcard-a`
    );
  });

  test('archive answers "not saved" off the live site, and sample mode stays on', async ({ page }) => {
    await page.goto('/admin/marketing/links?demo=1');
    await hydrated(page);
    await pressAndWait(page, page.getByRole('button', { name: 'Archive short link winter-sale' }));
    await expect(page.getByRole('status').filter({ hasText: NOT_LIVE })).toBeVisible();
    await expect(page).toHaveURL(/\/admin\/marketing\/links\?done=not_live&demo=1$/);
    await expect(page.getByText('Sample data', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Links table' }).locator('tbody tr')).toHaveCount(6);
    await expectNoSevereViolations(page, LINKS_TITLE);
  });

  test('the page field offers the site\'s own pages, and flags one that is not among them without refusing it', async ({ page }) => {
    await page.goto('/admin/marketing/links');
    await hydrated(page);
    const field = page.getByLabel('Page on this site');
    const flag = page.getByTestId('page-not-listed');
    const tagged = page.getByTestId('tagged-link');

    // The pick-list: the sitemap's pages and the landing pages ads lead to.
    const listId = await field.getAttribute('list');
    expect(listId).toBeTruthy();
    const offered = await page.locator(`datalist[id="${listId}"] option`).evaluateAll((options) => options.map((o) => o.getAttribute('value')));
    expect(offered).toEqual(LINK_PAGES);
    expect(offered).toContain('/sale-booking');

    // A real page, with or without something after it: no flag.
    await expect(flag).toHaveCount(0);
    for (const real of ['/sale-booking', '/faq#returns', '/shop/mattresses?sort=price', '/', '/products/dream/']) {
      await field.fill(real);
      await expect(tagged, real).toHaveText(`${SITE}${real}`);
      await expect(flag, real).toHaveCount(0);
    }

    // A slip of the finger: one amber line, the field is not marked wrong, and the link is still shown.
    await field.fill('/sale-bookng');
    await expect(flag).toHaveText(NOT_LISTED);
    await expect(flag).toBeVisible();
    await expect(field).not.toHaveAttribute('aria-invalid', 'true');
    await expect(field).toHaveAttribute('aria-describedby', (await flag.getAttribute('id'))!);
    await expect(tagged).toHaveText(`${SITE}/sale-bookng`);
    // Amber, as the "Sample data" and "not the live site" notes are. Not the red of a refused field.
    const amber = await flag.evaluate((el) => getComputedStyle(el).color);
    await field.fill('/admin');
    await expect(flag).toHaveCount(0);
    const red = await page.getByText('Staff pages and short links cannot be used').evaluate((el) => getComputedStyle(el).color);
    expect(amber).not.toBe(red);
    await expectNoSevereViolations(page, LINKS_TITLE);

    // Saving is still allowed: the press reaches the server, which answers as for any other link.
    await field.fill('/no-such-page-anywhere');
    await expect(flag).toBeVisible();
    await page.getByLabel('Source', { exact: true }).selectOption('print_ad');
    await page.getByLabel('Medium', { exact: true }).selectOption('flyer');
    await page.getByLabel('Campaign').fill('spring');
    await pressAndWait(page, page.getByRole('button', { name: 'Make short link and QR code' }));
    await expect(page.getByRole('status').filter({ hasText: NOT_LIVE })).toBeVisible();
    // No field was refused: the amber line is the only remark, and it is still there.
    await expect(page.locator('p[role="alert"]')).toHaveCount(0);
    await expect(field).not.toHaveAttribute('aria-invalid', 'true');
    await expect(flag).toBeVisible();
    await expectNoSevereViolations(page, LINKS_TITLE);
  });

  test('no choice on the two pick-lists is cut off, on a phone, a laptop or a wide screen', async ({ page }) => {
    for (const width of [390, 768, 1024, 1279, 1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/admin/marketing/links');
      await hydrated(page);
      for (const name of ['Source', 'Medium']) {
        const box = await page.getByLabel(name, { exact: true }).evaluate((select: HTMLSelectElement) => {
          // The same box left to choose its own width: the browser then makes it
          // just wide enough for its longest choice, its padding and its arrow.
          const free = select.cloneNode(true) as HTMLSelectElement;
          free.removeAttribute('id');
          free.style.width = 'auto';
          free.style.position = 'absolute';
          free.style.visibility = 'hidden';
          select.parentElement!.appendChild(free);
          const needs = free.getBoundingClientRect().width;
          free.remove();
          return { needs: Math.ceil(needs), has: Math.floor(select.getBoundingClientRect().width), choices: select.options.length };
        });
        expect(box.has, `${name} at ${width}px wide: the box has ${box.has}px and its longest choice needs ${box.needs}px`).toBeGreaterThanOrEqual(box.needs);
        // The measuring itself works: the choices are there and the longest needs real room.
        expect(box.choices, name).toBeGreaterThan(10);
        expect(box.needs, name).toBeGreaterThan(200);
      }
    }
  });

  test('a saved link\'s page can be changed from its row: off the live site it says so, and sample mode stays on', async ({ page }) => {
    await page.goto('/admin/marketing/links?demo=1');
    await hydrated(page);
    const slip = page.getByRole('region', { name: 'Links table' }).locator('tbody tr').nth(4);
    await slip.locator('summary').click();
    const box = slip.getByRole('combobox', { name: 'Page for short link labor-day' });
    await box.fill('/sale-booking');
    await pressAndWait(page, slip.getByRole('button', { name: 'Save page of short link labor-day' }));
    await expect(page.getByRole('status').filter({ hasText: NOT_LIVE })).toBeVisible();
    await expect(page).toHaveURL(/\/admin\/marketing\/links\?done=not_live&demo=1$/);
    await expect(page.getByText('Sample data', { exact: true })).toBeVisible();
    await expectNoSevereViolations(page, LINKS_TITLE);
  });

  test('the page typed for a saved link gets the same check as a new link\'s', async ({ page }) => {
    for (const refused of ['/admin', '//evil.com', 'https://evil.com/', '/tv', '/go/winter-sale', '/a b']) {
      await page.goto('/admin/marketing/links?demo=1');
      await hydrated(page);
      const first = page.getByRole('region', { name: 'Links table' }).locator('tbody tr').nth(0);
      await first.locator('summary').click();
      await first.getByRole('combobox', { name: 'Page for short link winter-sale' }).fill(refused);
      await pressAndWait(page, first.getByRole('button', { name: 'Save page of short link winter-sale' }));
      await expect(page.getByRole('alert').filter({ hasText: 'Page not changed: only a page on this site, and not a staff page' }), refused).toBeVisible();
      await expect(page, refused).toHaveURL(/\/admin\/marketing\/links\?done=page&demo=1$/);
    }
    await expectNoSevereViolations(page, LINKS_TITLE);
  });

  test('the word after a button press is one the page knows, or nothing is shown', async ({ page }) => {
    const box = page.locator('p[role="status"], p[role="alert"]');
    await page.goto('/admin/marketing/links?done=archived');
    await expect(box).toHaveText('Link archived. It now leads to the home page.');
    await page.goto('/admin/marketing/links?done=changed');
    await expect(box).toHaveText('Page changed.');
    await expect(box).toHaveAttribute('role', 'status');
    await page.goto('/admin/marketing/links?done=page');
    await expect(box).toHaveText('Page not changed: only a page on this site, and not a staff page');
    await expect(box).toHaveAttribute('role', 'alert');
    // Words every object answers to, and plain nonsense: no box at all, not an empty one.
    for (const word of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'nonsense', '']) {
      await page.goto(`/admin/marketing/links?done=${word}`);
      await expect(page.getByRole('heading', { level: 1, name: 'Links and QR' })).toBeVisible();
      await expect(box, word).toHaveCount(0);
    }
  });

  test('the page reports nothing to Google or Meta', async ({ page }) => {
    const lines: string[] = [];
    page.on('console', (msg) => {
      if (msg.text().startsWith('[tracking preview]')) lines.push(msg.text());
    });
    await page.goto('/admin/marketing/links?demo=1');
    await hydrated(page);
    await page.getByRole('button', { name: 'Copy short link winter-sale' }).click();
    await page.getByLabel('Page on this site').fill('/quiz');
    expect(lines.filter((l) => !l.startsWith('[tracking preview] skipped'))).toEqual([]);
  });
});

test.describe('the Ad spend page', () => {
  test.use({ httpCredentials: ADMIN });

  test('with sample data: how far spend reaches, spend by month, and campaigns that match nothing', async ({ page }) => {
    await page.goto('/admin/marketing/spend?demo=1');
    await expect(page.getByRole('heading', { level: 1, name: 'Ad spend' })).toBeVisible();
    await expect(page.getByText('Sample data', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Ad spend' })).toHaveAttribute('aria-current', 'page');

    // One card per platform: the last day imported, and whether an import is due.
    await expect(page.getByText('Through Dec 21, 2026')).toBeVisible();
    await expect(page.getByText('1 day behind')).toBeVisible();
    await expect(page.getByText('13 days behind')).toBeVisible();
    // "Other" is single bills, not a platform's file that runs up to a day: its last day is shown, and nothing is called behind.
    await expect(page.getByText('Through Dec 1, 2026')).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: /behind$/ })).toHaveCount(2);
    await expect(page.getByRole('listitem').filter({ hasText: /^Other/ })).toHaveText('OtherThrough Dec 1, 2026Since Dec 1, 2026');

    const months = page.getByRole('region', { name: 'Spend by month table' });
    await expect(months.locator('tbody tr')).toHaveCount(7);
    await expect(months.locator('tbody tr').nth(0)).toContainText('December 2026');
    await expect(months.locator('tbody tr').nth(0)).toContainText('Google Ads');
    await expect(months.locator('tbody tr').nth(0)).toContainText('$2,864.50');
    await expect(months.locator('tbody tr').nth(0)).toContainText('61,220');
    // A platform is named as the overview names it, from the one list both screens share.
    await expect(months.locator('tbody tr td:nth-child(2)')).toHaveText(['Google Ads', 'Meta', 'Other', 'Google Ads', 'Meta', 'Google Ads', 'Meta']);
    // Clicks nobody imported show as not known, not as zero.
    await expect(months.locator('tbody tr').nth(2).getByRole('cell').nth(2)).toHaveText('-');

    const unmatched = page.getByRole('region', { name: 'Campaigns with spend and no booking, order or signup table' });
    await expect(unmatched.locator('tbody tr')).toHaveCount(3);
    await expect(unmatched.locator('tbody tr').nth(0)).toContainText('Holiday Reels | Broad');
    await expect(unmatched.locator('tbody tr').nth(0)).toContainText('120215550000010003');
    await expect(unmatched.locator('tbody tr').nth(0)).toContainText('$482.10');
    await expect(unmatched.locator('tbody tr').nth(1)).toContainText('Dec 1, 2026');

    await expectNoSevereViolations(page, SPEND_TITLE);
  });

  test('sample data only when asked for', async ({ page }) => {
    await page.goto('/admin/marketing/spend?demo=yes');
    await expect(page.getByRole('heading', { level: 1, name: 'Ad spend' })).toBeVisible();
    await expect(page.getByText('Sample data', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Holiday Reels | Broad')).toHaveCount(0);
  });

  test('without a database: each part says it could not be loaded, and the import form is still there', async ({ page }) => {
    await page.goto('/admin/marketing/spend');
    await expect(page.getByText('The imported days could not be loaded. Try again in a minute.')).toBeVisible();
    await expect(page.getByText('Spend could not be loaded. Try again in a minute.')).toBeVisible();
    await expect(page.getByText('This could not be loaded. Try again in a minute.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Import' })).toBeEnabled();
    await expectNoSevereViolations(page, SPEND_TITLE);
  });

  test('a pasted Google Ads export: what was read, what was skipped and why, and the days covered', async ({ page }) => {
    await page.goto('/admin/marketing/spend');
    await hydrated(page);
    await page.getByLabel(PASTE_BOX).fill(GOOGLE_EXPORT);
    await pressAndWait(page, page.getByRole('button', { name: 'Import' }));

    const report = page.getByTestId('import-report');
    // The file is read and reported on; saving is for the live site.
    await expect(report.getByRole('status')).toHaveText(NOT_LIVE);
    await expect(report.locator('dl > div').nth(0)).toHaveText('Rows read4');
    await expect(report.locator('dl > div').nth(1)).toHaveText('Rows skipped3');
    await expect(report.locator('dl > div').nth(2)).toHaveText('Days coveredDec 1, 2026 to Dec 2, 2026');
    await expect(report.locator('dl > div').nth(3)).toHaveText('FileGoogle Ads export');
    // The pasted text stays in the box, to correct and import again.
    await expect(page.getByLabel(PASTE_BOX)).toHaveValue(GOOGLE_EXPORT.replace(/\r\n/g, '\n'));
    const skipped = report.locator('tbody tr');
    await expect(skipped).toHaveCount(2);
    await expect(skipped.nth(0)).toHaveText('Total line29, 10');
    await expect(skipped.nth(1)).toHaveText('No cost18');
    await expectNoSevereViolations(page, SPEND_TITLE);
  });

  test('a list typed by hand: a split amount, a missing platform and a rounded id are each named', async ({ page }) => {
    await page.goto('/admin/marketing/spend');
    await hydrated(page);
    await page.getByLabel(PASTE_BOX).fill(
      [
        'date,platform,campaign,campaign id,cost',
        '2026-12-01,mailer,Winter Mailer,,12,000',
        '2026-12-01,,Winter Sale,,10',
        '2026-12-02,facebook,Sale Booking,1.20216E+17,35.20',
        '2026-12-02,facebook,Holiday Reels,1.20216E+17,10.00',
        '2026-12-03,mailer,Winter Mailer,,"12,000"',
      ].join('\n')
    );
    await pressAndWait(page, page.getByRole('button', { name: 'Import' }));

    const report = page.getByTestId('import-report');
    await expect(report.getByRole('status')).toHaveText(NOT_LIVE);
    await expect(report.locator('dl > div').nth(0)).toHaveText('Rows read3');
    await expect(report.locator('dl > div').nth(1)).toHaveText('Rows skipped2');
    // The $12,000 mailer typed without quotes is refused with the way to fix it, never saved as $12.
    const skipped = report.getByRole('table', { name: 'Skipped rows, by reason' }).locator('tbody tr');
    await expect(skipped).toHaveText([
      'Too many columns: put quotes around a value with a comma12',
      'No platform: name it in a platform column13',
    ]);
    const noted = report.getByRole('table', { name: 'Rows read with a change, by reason' }).locator('tbody tr');
    await expect(noted).toHaveText(['Campaign id damaged by a spreadsheet: matched by campaign name instead24, 5']);
    await expectNoSevereViolations(page, SPEND_TITLE);
  });

  test('an import that replaced a different amount says so, in one line of the report', async ({ page }) => {
    await page.goto('/admin/marketing/spend');
    await hydrated(page);
    // Only the live site saves, so the test server's answer is made into that of an import that was saved:
    // two rows, the second in the place of another amount.
    await page.route('**/admin/marketing/spend', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      const body = (await response.text())
        .replace('"status":"not_live"', '"status":"saved"')
        .replace('"written":null', '"written":2')
        .replace('"noted":[]', '"noted":[{"reason":"new_amount","count":1,"lines":[3]}]');
      return route.fulfill({ response, body });
    });
    await page.getByLabel(PASTE_BOX).fill('date,platform,campaign,cost\n2026-11-30,Instagram,Summer,50\n2026-12-01,Instagram,Summer,50');
    await pressAndWait(page, page.getByRole('button', { name: 'Import' }));

    const report = page.getByTestId('import-report');
    await expect(report.getByRole('status')).toHaveText('Imported 2 rows');
    await expect(report.locator('tbody tr')).toHaveText(['Replaced a different amount already saved13']);
    await expectNoSevereViolations(page, SPEND_TITLE);
  });

  test('on a phone the page is no wider than the screen, with an import report on it too', async ({ page }) => {
    await page.setViewportSize(PHONE);
    for (const address of ['/admin/marketing/spend?demo=1', '/admin/marketing/spend']) {
      await page.goto(address);
      await expect(page.getByRole('heading', { level: 1, name: 'Ad spend' })).toBeVisible();
      expect(await sidewaysOverflow(page), address).toBe(0);
    }
    await hydrated(page);
    await page.getByLabel(PASTE_BOX).fill(GOOGLE_EXPORT);
    await pressAndWait(page, page.getByRole('button', { name: 'Import' }));
    await expect(page.getByTestId('import-report').locator('tbody tr')).toHaveCount(2);
    expect(await sidewaysOverflow(page)).toBe(0);
    await expectNoSevereViolations(page, SPEND_TITLE);
  });

  test('an uploaded Meta export is read the same way, and a chosen file wins over pasted text', async ({ page }) => {
    await page.goto('/admin/marketing/spend');
    await hydrated(page);
    await page.getByLabel(PASTE_BOX).fill('this is not a spend file');
    await page.getByLabel(/Or choose a CSV file/).setInputFiles({
      name: 'Busby-Campaigns-Dec-1-2026-Dec-3-2026.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('\ufeff' + META_EXPORT, 'utf8'),
    });
    await pressAndWait(page, page.getByRole('button', { name: 'Import' }));

    const report = page.getByTestId('import-report');
    await expect(report.getByRole('status')).toHaveText(NOT_LIVE);
    await expect(report.locator('dl > div').nth(0)).toHaveText('Rows read3');
    await expect(report.locator('dl > div').nth(2)).toHaveText('Days coveredDec 1, 2026 to Dec 2, 2026');
    await expect(report.locator('dl > div').nth(3)).toHaveText('FileMeta export');
    await expect(report.locator('tbody tr')).toHaveText(['No cost15']);
  });

  test('text that is not a spend file, and an empty form, each get a plain answer', async ({ page }) => {
    await page.goto('/admin/marketing/spend');
    await hydrated(page);
    const importButton = page.getByRole('button', { name: 'Import' });
    await pressAndWait(page, importButton);
    await expect(page.getByTestId('import-report').getByRole('alert')).toHaveText('Nothing to import: paste a file or choose one');

    await page.getByLabel(PASTE_BOX).fill('<script>alert(1)</script>\nhello,world');
    await pressAndWait(page, importButton);
    await expect(page.getByTestId('import-report').getByRole('alert')).toHaveText(
      'No heading line found. It needs a date, a campaign and a cost column.'
    );
    await expect(page.getByTestId('import-report').locator('dl')).toHaveCount(0);

    await page.getByLabel(PASTE_BOX).fill('date,platform,campaign,cost\nTotal,,,5\n');
    await pressAndWait(page, importButton);
    await expect(page.getByTestId('import-report').getByRole('alert')).toHaveText('No rows to import');
    await expect(page.getByTestId('import-report').locator('dl > div').nth(3)).toHaveText('FileSimple list');
    await expectNoSevereViolations(page, SPEND_TITLE);
  });

  test('a file over the size limit is stopped in the browser, with the reason', async ({ page }) => {
    await page.goto('/admin/marketing/spend');
    await hydrated(page);
    const posts: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST') posts.push(r.url());
    });
    await page.getByLabel(/Or choose a CSV file/).setInputFiles({
      name: 'too-big.csv',
      mimeType: 'text/csv',
      buffer: Buffer.alloc(950_000, 'a'),
    });
    await page.getByRole('button', { name: 'Import' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Too large: 900 KB at most.' })).toBeVisible();
    expect(posts).toEqual([]);
  });
});

test.describe('the buttons of both pages, asked directly', () => {
  test('without the admin password nothing is run', async ({ request }) => {
    for (const path of ['/admin/marketing/links', '/admin/marketing/spend', '/admin/marketing/links?demo=1']) {
      const res = await request.post(LOCAL + path, {
        maxRedirects: 0,
        headers: { 'next-action': '0'.repeat(40), origin: LOCAL },
        multipart: { slug: 'winter-sale', csv: GOOGLE_EXPORT },
      });
      expect(res.status(), path).toBe(401);
    }
  });
});
