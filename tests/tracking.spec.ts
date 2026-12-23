import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type Stripe from 'stripe';
import { getProductBySlug, itemFacts, resolveLineItem } from '../data/products';
import {
  gaItems,
  gaPurchaseParams,
  gaRefundParams,
  metaItemsData,
  orderItemFromLine,
  type OrderItem,
  type TrackedOrder,
} from '../lib/event-shapes';
import { googleContact, metaContact, newOrderNumber } from '../lib/order-events';
import { refundsOfRefundedPayments, sendStateOf, sendStatesByRef, type SavedRefund } from '../lib/order-queries';
import {
  METADATA_MAX_KEYS,
  PURCHASE_MAX_AGE_MS,
  REFUND_SEND,
  adsContactAllowed,
  afterDuplicate,
  browserMayCount,
  checkoutMetadata,
  orderForBrowser,
  purchaseDone,
  purchaseSkipReason,
  purchaseTooOld,
  refundRef,
  refundSettled,
  refundsDue,
  reportMissedRefundsWith,
  reportPurchase,
  reportRefund,
  stepIsRecorded,
  toTrackedOrder,
  type Asker,
  type CheckoutVisitor,
  type MissedRefundDeps,
  type OrderSenders,
  type PlatformResult,
} from '../lib/order-shapes';
import { contextFrom, contextRowFrom, type RequestFacts } from '../lib/request-shapes';
import type { SendKey, SendResult } from '../lib/send-once';
import { sendOutcome } from '../lib/send-shapes';
import { recordSkipWith, sendOnceWith } from '../lib/send-steps';
import { syntheticClientId, type GaEventInput, type MetaEventInput } from '../lib/server-event-shapes';
import type { Q } from '../lib/sql-types';
import { test, expect, watch, names, find, shopNames, hydrated, LIVE, LOCAL } from './helpers';
import { makeTestDb, type TestDb } from './pg';

// The page counts a visitor on a European clock as opted out, and then prints
// every event as "skipped". These tests are about a visitor who may be counted,
// so the clock is fixed wherever the tests happen to run. The one test about a
// European visitor opens its own window.
test.use({ timezoneId: 'America/Chicago' });

/**
 * Walks a shopper from a product to a paid order in a real browser and checks
 * every event Google and Meta would get. Nothing is sent anywhere: off
 * mybusby.com the site writes each event to the console (lib/track.ts), every
 * request to another site is blocked (tests/helpers.ts), and Stripe is replaced
 * by a canned paid order.
 *
 * Then the server's side of an order, with plain values and made-up senders:
 * what a checkout writes onto the Stripe session, which paid orders are
 * reported, and the log of sends (a real Postgres inside the test) that lets
 * one of several callers report an order or a refund. The nightly check that
 * reports a refund the Stripe notice missed, against the same Postgres: which
 * refunds it finds, under which name, and that the two can never both send.
 * And the two places the page and the server must agree about one visitor: an
 * opt-out only the page can see, and which browser is handed a paid order to
 * count.
 *
 * Run with: npm run build && npm run test:tracking
 */

const ORDER: TrackedOrder = {
  id: 'BB-261222-7KQ2MX',
  value: 599,
  tax: 59.9,
  shipping: 0,
  currency: 'USD',
  fulfillment: 'pickup',
  items: [
    {
      id: 'offer-grab-and-go',
      name: 'Studio Go',
      variant: 'Queen',
      price: 599,
      quantity: 1,
      brand: 'Busby',
      category: 'Studio',
    },
  ],
};

type GaItem = Record<string, unknown>;

/** A Meta event as the page printed it, apart from its event id. */
function withoutEventId(params: Record<string, unknown>): Record<string, unknown> {
  const { eventID, ...rest } = params;
  expect(eventID).toEqual(expect.any(String));
  return rest;
}

test('cart purchase reports every step once, with products and value', async ({ page }) => {
  const sent = await watch(page);
  let checkoutBody: Record<string, unknown> = {};
  await page.route('**/api/checkout', async (r) => {
    checkoutBody = r.request().postDataJSON();
    await r.fulfill({ json: { url: '/checkout/success?session_id=cs_test_abc123' } });
  });
  await page.route('**/api/checkout/confirm', (r) =>
    r.fulfill({ json: { ok: true, result: 'done', livemode: false, order: ORDER } })
  );

  // The bed on the page, as the server looks it up for its own copy of each step.
  const dream = getProductBySlug('dream')!;
  const line = resolveLineItem({ productId: dream.id, size: 'Queen', quantity: 1 })!;
  const serverItem = orderItemFromLine(line);

  // The ad this visitor clicked.
  await page.goto('/products/dream?utm_source=instagram&utm_medium=paid&utm_campaign=buy&fbclid=AbC123');
  // Only the shopping steps are compared, in order: other events on the page
  // (a button, a video) are not this test's business.
  await expect.poll(() => shopNames(sent)).toEqual(['google:view_item', 'meta:ViewContent']);

  // The product view says who makes the bed, which line it is in and how far
  // below its regular price it is selling.
  const viewed = find(sent, 'google:view_item').params as { value: number; items: GaItem[] };
  expect(viewed.items).toEqual(gaItems([serverItem]));
  expect(viewed.items[0]).toMatchObject({
    item_id: dream.id,
    item_brand: 'Busby',
    item_category: 'Artisan',
    item_variant: 'Queen',
    price: line.price,
  });
  expect(viewed.items[0].discount).toBe(itemFacts(dream.id, 'Queen')!.discount);
  // Meta's pixel copy is, letter for letter, what the server sends for the same view.
  const pixelView = withoutEventId(find(sent, 'meta:ViewContent').params);
  expect(JSON.stringify(pixelView)).toBe(JSON.stringify(metaItemsData([serverItem])));
  expect(pixelView).toMatchObject({ content_name: 'Busby Dream', content_category: 'Artisan' });

  await page.getByRole('button', { name: 'Add to Cart' }).click();
  await expect.poll(() => shopNames(sent).slice(2)).toEqual(['google:add_to_cart', 'meta:AddToCart']);
  const added = find(sent, 'google:add_to_cart').params as { value: number; items: GaItem[] };
  expect(added.value).toBeGreaterThan(0);
  expect(added.items).toEqual(viewed.items);
  expect(find(sent, 'meta:AddToCart').params).toMatchObject({
    value: added.value,
    currency: 'USD',
    content_type: 'product',
    content_ids: [added.items[0].item_id],
  });
  const pixelAdd = withoutEventId(find(sent, 'meta:AddToCart').params);
  expect(JSON.stringify(pixelAdd)).toBe(JSON.stringify(metaItemsData([serverItem])));

  await page.goto('/cart');
  await expect.poll(() => names(sent)).toContain('google:view_cart');

  await page.goto('/checkout');
  await page.locator('input[type="email"]').first().fill('shopper@example.com');
  // One button for phones, one for desktop; press the one showing.
  await page.getByRole('button', { name: 'Proceed to Secure Payment' }).locator('visible=true').click();
  await page.waitForURL('**/checkout/success**');

  // The server gets what it needs to tie the paid order to the ad, and the same event id.
  expect(checkoutBody.eventId).toBe(find(sent, 'meta:InitiateCheckout').params.eventID);
  expect(checkoutBody.attribution).toMatchObject({ last: { fbclid: 'AbC123', utm_campaign: 'buy' } });
  // And nothing else: which product and size, never a price or a name.
  expect(Object.keys(checkoutBody).sort()).toEqual(['attribution', 'email', 'eventId', 'items']);
  expect(checkoutBody.items).toEqual([{ productId: dream.id, size: 'Queen', quantity: 1 }]);
  expect(checkoutBody.email).toBe('shopper@example.com');
  expect(Object.keys(checkoutBody.attribution as object).sort()).toEqual(['first', 'last', 'path']);
  expect(withoutEventId(find(sent, 'meta:InitiateCheckout').params)).toEqual(metaItemsData([serverItem]));

  await expect.poll(() => names(sent)).toContain('meta:Purchase');
  expect(find(sent, 'google:purchase').params).toEqual(gaPurchaseParams(ORDER));
  expect(find(sent, 'meta:Purchase').params).toMatchObject({
    eventID: 'purchase-BB-261222-7KQ2MX',
    value: 599,
    currency: 'USD',
    order_id: 'BB-261222-7KQ2MX',
  });
  // Studio Go's own count rides on the confirmed order, under its order number.
  await expect.poll(() => names(sent)).toContain('google:grab_and_go_purchase');
  expect(find(sent, 'google:grab_and_go_purchase').params).toEqual({
    fulfillment: 'pickup',
    transaction_id: 'BB-261222-7KQ2MX',
  });

  // Reopening the page is not another sale.
  const confirmed = page.waitForResponse('**/api/checkout/confirm');
  await page.reload();
  await confirmed;
  await page.waitForTimeout(500);
  const all = names(sent);
  for (const step of ['begin_checkout', 'purchase', 'add_to_cart', 'view_cart', 'grab_and_go_purchase']) {
    expect(all.filter((n) => n === `google:${step}`), step).toHaveLength(1);
  }
  expect(all.filter((n) => n === 'meta:Purchase')).toHaveLength(1);
});

test('an order page that is handed no order counts nothing, whatever its address says', async ({ page }) => {
  const sent = await watch(page);
  // What the server answers for a link opened more than a day after payment.
  await page.route('**/api/checkout/confirm', (r) => r.fulfill({ json: { ok: true, result: 'done' } }));
  const confirmed = page.waitForResponse('**/api/checkout/confirm');
  await page.goto('/checkout/success?fulfillment=pickup&session_id=cs_test_old123');
  await confirmed;
  // The page still reads as it should.
  await expect(page.getByText('Store pickup in 72 hours')).toBeVisible();
  await page.waitForTimeout(500);
  expect(names(sent).filter((n) => /purchase|conversion/i.test(n))).toEqual([]);
});

test('Studio Go buy box reports the view and the checkout', async ({ page }) => {
  const sent = await watch(page);
  await page.route('**/api/checkout', (r) => r.fulfill({ json: { url: '/studio-go?checkout=cancelled' } }));
  await page.goto('/studio-go');
  await expect.poll(() => shopNames(sent)).toEqual(['google:view_item', 'meta:ViewContent']);
  // Never on sale, so it carries no markdown.
  const viewed = find(sent, 'google:view_item').params as { items: GaItem[] };
  expect(viewed.items[0]).toMatchObject({ item_brand: 'Busby', item_category: 'Studio' });
  expect(viewed.items[0]).not.toHaveProperty('discount');
  await hydrated(page);
  await page.getByRole('button', { name: /Buy now for/ }).click();
  await expect.poll(() => names(sent)).toContain('meta:InitiateCheckout');
  expect(find(sent, 'google:begin_checkout').params).toMatchObject({ fulfillment: 'pickup', currency: 'USD' });
});

test('Studio Go reports the delivery choice, and one abandon when the buyer comes back unpaid', async ({ page }) => {
  const sent = await watch(page);
  let checkoutBody: Record<string, unknown> = {};
  await page.route('**/api/checkout', async (r) => {
    checkoutBody = r.request().postDataJSON();
    await r.fulfill({ json: { url: '/studio-go?checkout=cancelled' } });
  });
  await page.goto('/studio-go');
  await hydrated(page);

  await page.locator('label', { hasText: 'At your door in 96 hours' }).click();
  await expect.poll(() => names(sent)).toContain('google:grab_and_go_fulfillment_select');
  expect(find(sent, 'google:grab_and_go_fulfillment_select').params).toEqual({ fulfillment: 'delivery' });

  await page.getByRole('button', { name: /Buy now for/ }).click();
  // Back from Stripe without paying.
  await page.waitForURL((url) => url.searchParams.get('checkout') === 'cancelled');
  expect(checkoutBody.items).toEqual([{ productId: 'offer-grab-and-go', size: 'Queen', quantity: 1 }]);
  expect(Object.keys(checkoutBody).sort()).toEqual(['attribution', 'eventId', 'fulfillment', 'items']);
  expect(checkoutBody.fulfillment).toBe('delivery');
  expect(checkoutBody.eventId).toBe(find(sent, 'meta:InitiateCheckout').params.eventID);

  await expect(page.getByText(/wasn.t completed and nothing was charged/)).toBeVisible();
  await expect.poll(() => names(sent)).toContain('google:grab_and_go_checkout_abandon');
  await page.waitForTimeout(500);
  expect(names(sent).filter((n) => n === 'google:grab_and_go_checkout_abandon')).toHaveLength(1);
  // The address alone never counts a sale.
  expect(names(sent)).not.toContain('google:grab_and_go_purchase');
});

test('a visitor on a European clock is opted out for the server too, on the page\'s word', async ({ browser }) => {
  // The page places a visitor in Europe by the device's clock and tells them
  // sharing is off. The server cannot see a clock: from an American connection
  // this request looks like anyone's. So the page says it in the request.
  const context = await browser.newContext({ timezoneId: 'Europe/Berlin' });
  try {
    const page = await context.newPage();
    const sent = await watch(page);
    const serverCopies: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/track') serverCopies.push(r.url());
    });
    let checkoutBody: Record<string, unknown> = {};
    let checkoutHeaders: Record<string, string> = {};
    await page.route('**/api/checkout', async (r) => {
      checkoutBody = r.request().postDataJSON();
      checkoutHeaders = await r.request().allHeaders();
      await r.fulfill({ json: { url: '/studio-go?checkout=cancelled' } });
    });

    // On the live site's name, where it matters.
    await page.goto(LIVE + '/studio-go');
    await hydrated(page);
    expect(await page.evaluate(() => (window as unknown as { __bb: object }).__bb)).toMatchObject({
      live: true,
      consentRegion: true,
      optedOut: true,
      tags: false,
    });
    await page.getByRole('button', { name: /Buy now for/ }).click();
    await page.waitForURL((url) => url.searchParams.get('checkout') === 'cancelled');

    // Nothing in the request itself shows the opt-out...
    expect(checkoutHeaders['sec-gpc']).toBeUndefined();
    expect(checkoutHeaders.cookie ?? '').not.toContain('bb_optout');
    // ...so the page adds its word, and only that.
    expect(checkoutBody.optedOut).toBe(true);
    expect(Object.keys(checkoutBody).sort()).toEqual(['attribution', 'eventId', 'fulfillment', 'items', 'optedOut']);

    // In the browser nothing was sent to anyone, and the server was not told what they looked at.
    await expect.poll(() => names(sent)).toEqual(expect.arrayContaining(['skipped:view_item', 'skipped:begin_checkout']));
    expect(names(sent).filter((n) => !n.startsWith('skipped:'))).toEqual([]);
    expect(serverCopies).toEqual([]);
  } finally {
    await context.close();
  }
});

test('coming back from Stripe keeps the ad that brought the buyer', async ({ page }) => {
  await watch(page);
  await page.goto('/?utm_source=instagram&utm_medium=paid&utm_campaign=buy');
  const lastTouch = () => page.evaluate(() => JSON.parse(localStorage.getItem('bb_last_touch') ?? '{}').utm_campaign);
  await expect.poll(lastTouch).toBe('buy');
  await page.goto('/checkout/cancel', { referer: 'https://checkout.stripe.com/' });
  await page.waitForTimeout(500);
  expect(await lastTouch()).toBe('buy');
});

test('order events have the shape Google and Meta document', () => {
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');

  expect(gaRefundParams(ORDER, 65890, 65890)).toMatchObject({ value: 599, items: [{ item_id: 'offer-grab-and-go' }] });
  const half = gaRefundParams(ORDER, 32945, 65890);
  expect(half.value).toBe(299.5);
  expect(half).not.toHaveProperty('items');

  expect(metaItemsData(ORDER.items)).toEqual({
    currency: 'USD',
    value: 599,
    content_type: 'product',
    content_ids: ['offer-grab-and-go'],
    contents: [{ id: 'offer-grab-and-go', quantity: 1, item_price: 599 }],
    num_items: 1,
    content_name: 'Studio Go',
    content_category: 'Studio',
  });

  const contact = {
    email: ' Avery.Chen@Gmail.com ',
    phone: '(630) 555-0142',
    name: 'Avery J. Chen',
    address: { line1: '123 Main St.', city: 'Oak Park', state: 'IL', postal_code: '60301-1234', country: 'US' },
  };
  expect(metaContact(contact)).toEqual({
    em: [sha('avery.chen@gmail.com')],
    ph: [sha('16305550142')],
    fn: [sha('avery')],
    ln: [sha('chen')],
    ct: [sha('oakpark')],
    st: [sha('il')],
    zp: [sha('60301')],
    country: [sha('us')],
  });
  expect(googleContact(contact)).toMatchObject({
    sha256_email_address: sha('averychen@gmail.com'),
    sha256_phone_number: sha('+16305550142'),
    address: { sha256_first_name: sha('avery'), city: 'oak park', region: 'il', postal_code: '60301-1234', country: 'US' },
  });
  // Google cannot match on a phone number alone.
  expect(googleContact({ phone: '6305550142' })).toBeUndefined();

  let byte = 250;
  expect(newOrderNumber(new Date('2026-12-22T18:00:00Z'), () => byte++ % 256)).toMatch(/^BB-261222-[2-9A-HJKMNP-Z]{6}$/);
});

// ── Products, as Google and Meta are told about them ────────────────────────

test.describe('what a product is called in reports', () => {
  const bed: OrderItem = { id: 'hl-4', name: 'Busby Dream', variant: 'Queen', price: 1819, quantity: 1 };

  test('Google gets the maker, the line and the markdown; the maker is Busby unless said', () => {
    expect(gaItems([bed])).toEqual([
      { item_id: 'hl-4', item_name: 'Busby Dream', item_brand: 'Busby', item_variant: 'Queen', price: 1819, quantity: 1 },
    ]);
    expect(gaItems([{ ...bed, brand: 'BedTech', category: 'Adjustable Bases', discount: 780 }])).toEqual([
      {
        item_id: 'hl-4',
        item_name: 'Busby Dream',
        item_brand: 'BedTech',
        item_category: 'Adjustable Bases',
        item_variant: 'Queen',
        price: 1819,
        quantity: 1,
        discount: 780,
      },
    ]);
    // No markdown is not a markdown of nothing.
    expect(gaItems([{ ...bed, discount: 0 }])[0]).not.toHaveProperty('discount');
  });

  test('Meta gets one name and one line only when the whole event shares them', () => {
    const dream = { ...bed, category: 'Artisan' };
    const king = { ...dream, variant: 'King', price: 1911 };
    const studio: OrderItem = { id: 'hl-studio-1', name: 'Studio 10', variant: 'Queen', price: 1226, quantity: 1, category: 'Studio' };
    const nest: OrderItem = { id: 'hl-crib-1', name: 'Nest', price: 272, quantity: 1, category: 'Artisan' };

    expect(metaItemsData([dream])).toMatchObject({ content_name: 'Busby Dream', content_category: 'Artisan' });
    // The same bed in two sizes is still one bed.
    expect(metaItemsData([dream, king])).toMatchObject({ content_name: 'Busby Dream', content_category: 'Artisan', num_items: 2 });
    // Two beds of one line share the line, not a name.
    const sameLine = metaItemsData([dream, nest]);
    expect(sameLine).toMatchObject({ content_category: 'Artisan' });
    expect(sameLine).not.toHaveProperty('content_name');
    // Two lines share neither.
    const mixed = metaItemsData([dream, studio]);
    expect(mixed).not.toHaveProperty('content_name');
    expect(mixed).not.toHaveProperty('content_category');
    // An item with no line leaves the line out for the whole event.
    expect(metaItemsData([dream, bed])).not.toHaveProperty('content_category');
  });

  test('every product in the catalog has a maker and a shelf, and a markdown only below its regular price', () => {
    expect(itemFacts('hl-4', 'Queen')).toMatchObject({ brand: 'Busby', category: 'Artisan' });
    expect(itemFacts('hl-crib-1', 'Standard Crib')).toMatchObject({ brand: 'Busby', category: 'Artisan' });
    expect(itemFacts('hl-studio-3', 'King')).toMatchObject({ brand: 'Busby', category: 'Studio' });
    expect(itemFacts('offer-grab-and-go', 'Queen')).toEqual({ brand: 'Busby', category: 'Studio' });
    expect(itemFacts('acc-1', 'Queen')).toEqual({ brand: 'Busby', category: 'Sleep Accessories' });
    expect(itemFacts('acc-2', 'King')).toEqual({ brand: 'Busby', category: 'Sleep Accessories' });
    expect(itemFacts('base-btx4', 'Queen')).toEqual({ brand: 'BedTech', category: 'Adjustable Bases' });
    expect(itemFacts('no-such-product', 'Queen')).toBeUndefined();

    // The markdown is the regular price less the price charged, to the cent.
    const queen = getProductBySlug('dream')!.sizes.find((s) => s.name === 'Queen')!;
    const expected = queen.compareAtPrice === undefined ? undefined : Math.round((queen.compareAtPrice - queen.price) * 100) / 100;
    expect(itemFacts('hl-4', 'Queen')!.discount).toBe(expected);
    // The server's line and the item built from it carry the same facts.
    const line = resolveLineItem({ productId: 'hl-4', size: 'Queen', quantity: 2 })!;
    expect(orderItemFromLine(line)).toEqual({
      id: 'hl-4',
      name: 'Busby Dream',
      variant: 'Queen',
      price: queen.price,
      quantity: 2,
      brand: 'Busby',
      category: 'Artisan',
      ...(expected ? { discount: expected } : {}),
    });
  });
});

// ── What a checkout writes onto the Stripe session ──────────────────────────

const AD_CLICK = {
  utm_source: 'instagram',
  utm_medium: 'paid_social',
  utm_campaign: 'winter-sale',
  utm_content: 'carousel-2',
  fbclid: 'IwAR-meta-click',
  landing: '/products/dream',
  at: '2026-12-20T15:00:00.000Z',
};

/** An earlier visit, from a Google ad. */
const GOOGLE_CLICK = {
  utm_source: 'google',
  utm_medium: 'cpc',
  gclid: 'Cj0-google-click',
  landing: '/',
  at: '2026-12-10T15:00:00.000Z',
};

/** A buyer with every id a browser can carry. */
function buyer(over: Partial<CheckoutVisitor> = {}): CheckoutVisitor {
  return {
    live: true,
    internal: false,
    optedOut: false,
    ga: { clientId: '1234567890.1733400000', sessionId: '1766400000' },
    meta: {
      fbp: 'fb.1.1766000000000.1116446470',
      fbc: 'fb.1.1766240000000.IwAR-meta-click',
      ip: '203.0.113.7',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    },
    clickIds: {
      gclid: 'Cj0-google-click',
      gbraid: '0AAAAA-gbraid',
      wbraid: '0BBBBB-wbraid',
      msclkid: 'ms-click-77',
      fbclid: 'IwAR-meta-click',
    },
    attribution: { first: AD_CLICK, last: AD_CLICK, path: [AD_CLICK] },
    credited: AD_CLICK,
    channel: 'Instagram ad',
    channelGroup: 'Paid Social',
    ...over,
  };
}

/** The notes that point at one person or one click. */
const ID_KEYS = [
  'ga_client_id',
  'ga_session_id',
  'meta_fbp',
  'meta_fbc',
  'gclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'visitor_ip',
  'visitor_browser',
];

test.describe('what a checkout writes onto the Stripe session', () => {
  test('a buyer on the live site: where they came from, and the ids that tie the order to the ad', () => {
    const metadata = checkoutMetadata('BB-261222-7KQ2MX', buyer(), 'pickup');
    expect(metadata).toEqual({
      order_number: 'BB-261222-7KQ2MX',
      // A sentence for the team, built by lib/attribution.ts.
      came_from: expect.stringContaining('campaign "winter-sale"'),
      channel: 'Instagram ad',
      channel_group: 'Paid Social',
      utm_source: 'instagram',
      utm_medium: 'paid_social',
      utm_campaign: 'winter-sale',
      utm_content: 'carousel-2',
      ga_client_id: '1234567890.1733400000',
      ga_session_id: '1766400000',
      meta_fbp: 'fb.1.1766000000000.1116446470',
      meta_fbc: 'fb.1.1766240000000.IwAR-meta-click',
      gclid: 'Cj0-google-click',
      gbraid: '0AAAAA-gbraid',
      wbraid: '0BBBBB-wbraid',
      msclkid: 'ms-click-77',
      visitor_ip: '203.0.113.7',
      visitor_browser: expect.stringContaining('iPhone'),
      fulfillment: 'pickup',
    });
    // The three "do not report" notes are only ever written as "1".
    for (const flag of ['ads_opt_out', 'bb_internal', 'bb_not_live']) expect(metadata).not.toHaveProperty(flag);
    // The plain summary names the ad, never the click.
    expect(metadata.came_from).not.toContain('IwAR');
    expect(metadata.came_from).not.toContain('Cj0');
  });

  test('a buyer who opted out: none of their ids is written, even if one slipped through', () => {
    // Every id still present, as if the reading of the request had let them by.
    const metadata = checkoutMetadata('BB-261222-OPTOUT', buyer({ optedOut: true }), 'delivery');
    for (const key of ID_KEYS) expect(metadata, key).not.toHaveProperty(key);
    expect(metadata.ads_opt_out).toBe('1');
    // Which ad it was is still known. Which click, and whose, is not.
    expect(metadata).toMatchObject({ channel: 'Instagram ad', channel_group: 'Paid Social', utm_campaign: 'winter-sale' });
    const written = JSON.stringify(metadata);
    for (const id of ['IwAR-meta-click', 'Cj0-google-click', '0AAAAA', '0BBBBB', 'ms-click', '203.0.113.7', '1234567890', 'iPhone']) {
      expect(written, id).not.toContain(id);
    }
  });

  test('the same holds for a real request that carries Global Privacy Control', () => {
    const ctx = contextFrom({
      production: true,
      host: 'www.mybusby.com',
      ownOrigin: 'https://www.mybusby.com',
      cookie: '_ga=GA1.1.1234567890.1733400000; _fbp=fb.1.1766000000000.1116446470; _fbc=fb.1.1766240000000.IwAR-meta-click',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
      secGpc: '1',
      secFetchSite: 'same-origin',
      origin: 'https://www.mybusby.com',
      referer: 'https://www.mybusby.com/checkout',
      country: 'US',
      region: 'IL',
      ip: '203.0.113.7',
      ga: { clientId: '1234567890.1733400000', sessionId: '1766400000' },
      attribution: { first: GOOGLE_CLICK, last: AD_CLICK, path: [GOOGLE_CLICK, AD_CLICK] },
    });
    const metadata = checkoutMetadata('BB-261222-GPC001', ctx);
    expect(metadata.ads_opt_out).toBe('1');
    for (const key of ID_KEYS) expect(metadata, key).not.toHaveProperty(key);
    const written = JSON.stringify(metadata);
    for (const id of ['IwAR-meta-click', 'Cj0-google-click', '203.0.113.7', '1234567890']) expect(written, id).not.toContain(id);
  });

  test('staff browsers and previews are marked, so the paid order is never reported', () => {
    expect(checkoutMetadata('BB-1', buyer({ internal: true })).bb_internal).toBe('1');
    expect(checkoutMetadata('BB-1', buyer({ live: false })).bb_not_live).toBe('1');
    const both = checkoutMetadata('BB-1', buyer({ live: false, internal: true, optedOut: true }));
    expect(both).toMatchObject({ ads_opt_out: '1', bb_internal: '1', bb_not_live: '1' });
  });

  test('Stripe takes it: under 50 notes, none over 500 characters, a long id dropped whole', () => {
    const full = checkoutMetadata('BB-261222-7KQ2MX', buyer({ live: false, internal: true }), 'delivery');
    expect(Object.keys(full).length).toBeLessThan(METADATA_MAX_KEYS);
    expect(Object.keys(full).length).toBe(21);
    for (const [key, value] of Object.entries(full)) {
      expect(typeof value, key).toBe('string');
      expect(value.length, key).toBeGreaterThan(0);
      expect(value.length, key).toBeLessThanOrEqual(500);
    }

    const long = 'x'.repeat(501);
    const cut = checkoutMetadata(
      'BB-261222-7KQ2MX',
      buyer({
        clickIds: { gclid: long, gbraid: 'x'.repeat(500) },
        meta: { fbc: `fb.1.1.${long}`, userAgent: `Mozilla/5.0 ${long}` },
      })
    );
    // A cut-off click id would point at nobody, so it is left out.
    expect(cut).not.toHaveProperty('gclid');
    expect(cut).not.toHaveProperty('meta_fbc');
    expect(cut.gbraid).toHaveLength(500);
    // The browser's name is only a description, so it is shortened instead.
    expect(cut.visitor_browser).toHaveLength(500);
  });

  test('a visitor with nothing known still gets an order number and a channel group', () => {
    const bare: CheckoutVisitor = { live: true, internal: false, optedOut: false, ga: {}, meta: {}, clickIds: {}, channelGroup: 'Direct' };
    expect(checkoutMetadata('BB-261222-BARE01', bare)).toEqual({ order_number: 'BB-261222-BARE01', channel_group: 'Direct' });
  });
});

// ── An opt-out only the page can see ────────────────────────────────────────

test.describe('a visitor the page counts as opted out, on a request that does not show it', () => {
  /** A European clock on an American connection: no privacy header, no opt-out cookie, an American address. */
  const REQUEST: RequestFacts = {
    production: true,
    host: 'www.mybusby.com',
    ownOrigin: 'https://www.mybusby.com',
    cookie: '_ga=GA1.1.1234567890.1733400000; _fbp=fb.1.1766000000000.1116446470; _fbc=fb.1.1766240000000.IwAR-meta-click',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    secGpc: null,
    secFetchSite: 'same-origin',
    origin: 'https://www.mybusby.com',
    referer: 'https://www.mybusby.com/checkout',
    country: 'US',
    region: 'IL',
    ip: '203.0.113.7',
    ga: { clientId: '1234567890.1733400000', sessionId: '1766400000' },
    attribution: { first: GOOGLE_CLICK, last: AD_CLICK, path: [GOOGLE_CLICK, AD_CLICK] },
  };
  /**
   * The visitor behind a checkout, as app/api/checkout/route.ts reads them: all
   * of what the page sent is handed to the one reading of a request
   * (lib/request-context.ts), which passes these facts to `contextFrom`. The
   * request is the same every time. Only what the page said differs.
   *
   * The page's word is passed on here exactly as it came, whatever it is, so
   * the rule that reads it is the site's and not a copy written for the test.
   */
  const visitorBehind = (sent: { optedOut?: unknown }) =>
    contextFrom({ ...REQUEST, browserOptedOut: sent.optedOut as RequestFacts['browserOptedOut'] });
  /** Everything in that request that points at one person or one click. */
  const THEIR_IDS = ['IwAR-meta-click', 'Cj0-google-click', '203.0.113.7', '1234567890', '1766400000', 'fb.1.', 'iPhone'];
  const EVENT_ID = 'checkout-0f8fad5b-d9cb-469f-a165-70867728950e';

  /** The order of that checkout, paid, as Stripe hands it back with the notes written when it opened. */
  const paidWith = (metadata: Record<string, string>) => paidSession({ metadata, payment_intent: 'pi_3Traveller' });

  test('an ordinary checkout: their ids go to Stripe and into our record, and the paid order is reported with them', async () => {
    const ctx = visitorBehind({});
    expect(ctx).toMatchObject({ live: true, optedOut: false, sendable: true });

    const metadata = checkoutMetadata('BB-261223-TRAVEL', ctx, 'pickup');
    expect(metadata).toMatchObject({
      ga_client_id: '1234567890.1733400000',
      ga_session_id: '1766400000',
      meta_fbp: 'fb.1.1766000000000.1116446470',
      meta_fbc: 'fb.1.1766240000000.IwAR-meta-click',
      gclid: 'Cj0-google-click',
      visitor_ip: '203.0.113.7',
    });
    expect(metadata).not.toHaveProperty('ads_opt_out');

    const row = contextRowFrom('checkout', 'BB-261223-TRAVEL', ctx, { eventId: EVENT_ID, valueCents: 59900 });
    expect(row).toMatchObject({
      opted_out: false,
      ga_client_id: '1234567890.1733400000',
      fbp: 'fb.1.1766000000000.1116446470',
      click_ids: { gclid: 'Cj0-google-click', fbclid: 'IwAR-meta-click' },
    });
    expect(stepIsRecorded(ctx)).toBe(true);

    const f = fakes();
    expect(await reportPurchase(f, paidWith(metadata), PAID_AT, NOW)).toBe(true);
    expect(f.skips).toEqual([]);
    expect(f.ga).toHaveLength(1);
    expect(f.ga[0]).toMatchObject({ clientId: '1234567890.1733400000', sessionId: '1766400000' });
    expect(f.meta).toHaveLength(1);
    expect(f.meta[0].visitor).toMatchObject({ fbp: 'fb.1.1766000000000.1116446470', ip: '203.0.113.7' });
    const anyBrowser: Asker = { live: true, optedOut: false, internal: false, gaClientId: '1234567890.1733400000' };
    expect(orderForBrowser(metadata, PAID_AT, anyBrowser, NOW)).toBe(true);
  });

  test('the same checkout with the page\'s word: marked opted out, never to be reported, and none of their ids left to store', () => {
    const before = visitorBehind({});
    const ctx = visitorBehind({ optedOut: true });
    expect(ctx.optedOut).toBe(true);
    expect(ctx.sendable).toBe(false);
    expect(ctx.ga).toEqual({});
    expect(ctx.meta).toEqual({ optedOut: true });
    expect(ctx.clickIds).toEqual({});
    const held = JSON.stringify(ctx);
    for (const id of THEIR_IDS) expect(held, id).not.toContain(id);
    // Which ad brought them is still known, and the rest of the reading is untouched.
    expect(ctx).toMatchObject({
      live: true,
      internal: false,
      channel: before.channel,
      channelGroup: before.channelGroup,
      pageUrl: 'https://www.mybusby.com/checkout',
      credited: { utm_source: 'instagram', utm_campaign: 'winter-sale' },
    });
    expect(ctx.attribution?.path).toHaveLength(2);
  });

  test('so nothing of theirs goes to Stripe, the paid order is reported to nobody, and no browser is handed it', async () => {
    const ctx = visitorBehind({ optedOut: true });
    const metadata = checkoutMetadata('BB-261223-EUROPE', ctx, 'pickup');
    expect(metadata.ads_opt_out).toBe('1');
    for (const key of ID_KEYS) expect(metadata, key).not.toHaveProperty(key);
    const written = JSON.stringify(metadata);
    for (const id of THEIR_IDS) expect(written, id).not.toContain(id);
    expect(metadata).toMatchObject({ order_number: 'BB-261223-EUROPE', utm_campaign: 'winter-sale', fulfillment: 'pickup' });

    // Paid, hours later, with no browser present: the notes alone keep the promise.
    expect(purchaseSkipReason({ livemode: true, metadata })).toBe('opted_out');
    const f = fakes();
    expect(await quietly(() => reportPurchase(f, paidWith(metadata), PAID_AT, NOW))).toBe(true);
    expect([f.ga, f.meta]).toEqual([[], []]);
    expect(f.skips.map((s) => `${s.platform} ${s.reason}`)).toEqual(['ga4 opted_out', 'meta opted_out']);

    const anyBrowser: Asker = { live: true, optedOut: false, internal: false };
    expect(orderForBrowser(metadata, PAID_AT, anyBrowser, NOW)).toBe(false);
    expect(adsContactAllowed({ metadata }, PAID_AT, NOW)).toBe(false);
  });

  test('the row saved next to the checkout holds none of their ids, and they are not in the step counts', () => {
    const ctx = visitorBehind({ optedOut: true });
    const row = contextRowFrom('checkout', 'BB-261223-EUROPE', ctx, { eventId: EVENT_ID, valueCents: 59900 });
    expect(row).toMatchObject({
      kind: 'checkout',
      ref: 'BB-261223-EUROPE',
      opted_out: true,
      ga_client_id: null,
      ga_session_id: null,
      fbp: null,
      fbc: null,
      click_ids: {},
      utm_campaign: 'winter-sale',
      value_cents: 59900,
    });
    const saved = JSON.stringify(row);
    for (const id of THEIR_IDS) expect(saved, id).not.toContain(id);
    expect(stepIsRecorded(ctx)).toBe(false);
  });

  test('anything but a plain yes is not the page\'s word, and changes nothing', () => {
    const plain = visitorBehind({});
    const notes = checkoutMetadata('BB-261223-TRAVEL', plain);
    for (const notYes of [false, 'true', 1, 'yes', null, undefined, {}, []]) {
      const ctx = visitorBehind({ optedOut: notYes });
      expect(ctx, String(notYes)).toEqual(plain);
      expect(checkoutMetadata('BB-261223-TRAVEL', ctx), String(notYes)).toEqual(notes);
    }
    expect(notes).toMatchObject({ visitor_ip: '203.0.113.7', ga_client_id: '1234567890.1733400000' });
    expect(notes).not.toHaveProperty('ads_opt_out');
  });

  test('it can only ever add a "no": a visitor the server sees as opted out stays so', () => {
    for (const said of [false, undefined, 'no', true]) {
      const ctx = contextFrom({ ...REQUEST, secGpc: '1', browserOptedOut: said as RequestFacts['browserOptedOut'] });
      expect(ctx, String(said)).toMatchObject({ optedOut: true, sendable: false, clickIds: {} });
      expect(checkoutMetadata('BB-261223-GPC003', ctx).ads_opt_out, String(said)).toBe('1');
    }
  });

  test('the route hands the page\'s whole answer to that one reading, and the pages say it with the one helper', () => {
    // The route cannot be run here as far as an open checkout: that needs
    // Stripe. So the lines the tests above stand on are read as written.
    const source = (file: string) => readFileSync(path.join(__dirname, '..', file), 'utf8');

    const route = source('app/api/checkout/route.ts');
    expect(route).toContain('ctx = requestContext(req, body);');
    expect(route.match(/requestContext\(/g)).toHaveLength(1);

    // Both checkout buttons add what lib/track.ts `trackBeginCheckout` hands
    // them (the browser tests above read what each then sends), and that adds
    // the word with lib/privacy.ts `optOutNote`. It is not built by hand.
    const byHand = /optedOut\s*:\s*true/;
    expect(byHand.test('...(bbState().optedOut ? { optedOut: true as const } : {})')).toBe(true);
    expect(byHand.test(source('lib/track.ts'))).toBe(false);
    expect(source('lib/track.ts')).toContain('...optOutNote() };');
  });

  test('our own step counts take shoppers on the live site who are not staff and have not opted out', () => {
    expect(stepIsRecorded({ live: true, internal: false, optedOut: false })).toBe(true);
    // Opted-out browsers never post their product views, so their checkouts are left out with them.
    expect(stepIsRecorded({ live: true, internal: false, optedOut: true })).toBe(false);
    expect(stepIsRecorded({ live: true, internal: true, optedOut: false })).toBe(false);
    expect(stepIsRecorded({ live: false, internal: false, optedOut: false })).toBe(false);
  });
});

// ── A paid order, read back from Stripe ─────────────────────────────────────

const PAID_AT = new Date('2026-12-22T18:00:00Z');
const SESSION_CREATED = 1798048500;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The moment the server reports an order in these tests: five minutes after it
 * was paid. Fixed, because an order paid long ago is no longer reported, and
 * these tests must read the same next month as today.
 */
const NOW = PAID_AT.getTime() + 5 * 60 * 1000;

interface SessionOver {
  id?: string;
  livemode?: boolean;
  metadata?: Record<string, string>;
  payment_intent?: string | null;
  tags?: Record<string, string>;
  amount_discount?: number;
}

/** A paid Checkout Session for one Queen Dream at $1,819 (regular $2,599), as Stripe hands it back. */
function paidSession(over: SessionOver = {}): Stripe.Checkout.Session {
  const promo = over.amount_discount ?? 0;
  const session = {
    id: over.id ?? 'cs_live_a1B2c3D4e5F6g7H8i9J0k1L2m3N4',
    livemode: over.livemode ?? true,
    created: SESSION_CREATED,
    currency: 'usd',
    payment_status: 'paid',
    payment_intent: over.payment_intent === undefined ? 'pi_3Dream' : over.payment_intent,
    amount_subtotal: 181900,
    amount_total: 181900 - promo + 18190,
    total_details: { amount_discount: promo, amount_tax: 18190, amount_shipping: 0 },
    metadata: over.metadata ?? {
      order_number: 'BB-261222-DREAM1',
      ga_client_id: '1234567890.1733400000',
      ga_session_id: '1798048000',
      meta_fbp: 'fb.1.1766000000000.1116446470',
      meta_fbc: 'fb.1.1766240000000.IwAR-meta-click',
      visitor_ip: '203.0.113.7',
      visitor_browser: 'Mozilla/5.0 (iPhone)',
    },
    customer_details: { email: 'avery.chen@example.com', phone: '+16305550142', name: 'Avery Chen', address: null },
    collected_information: null,
    line_items: {
      data: [
        {
          description: 'Busby Dream - Queen',
          quantity: 1,
          amount_subtotal: 181900,
          amount_discount: promo,
          price: {
            product: {
              metadata: over.tags ?? {
                product_id: 'hl-4',
                product_name: 'Busby Dream',
                size: 'Queen',
                brand: 'Busby',
                category: 'Artisan',
                regular_price: '2599',
              },
            },
          },
        },
      ],
    },
  };
  return session as unknown as Stripe.Checkout.Session;
}

test.describe('a paid order, read back from Stripe', () => {
  test('carries the maker, the line and what the buyer saved, as noted at checkout', () => {
    expect(toTrackedOrder(paidSession())).toEqual({
      id: 'BB-261222-DREAM1',
      value: 1819,
      tax: 181.9,
      shipping: 0,
      currency: 'USD',
      fulfillment: undefined,
      items: [
        { id: 'hl-4', name: 'Busby Dream', variant: 'Queen', price: 1819, quantity: 1, brand: 'Busby', category: 'Artisan', discount: 780 },
      ],
    });
  });

  test('a promo code adds to what was saved', () => {
    // 10% off at Stripe: $181.90.
    const order = toTrackedOrder(paidSession({ amount_discount: 18190 }));
    expect(order.value).toBe(1637.1);
    expect(order.items[0]).toMatchObject({ price: 1637.1, discount: 961.9 });
  });

  test('an order opened before those notes existed is described from the catalog', () => {
    const old = toTrackedOrder(paidSession({ tags: { product_id: 'base-btx4', product_name: 'BedTech BTX4 Adjustable Base', size: 'Queen' } }));
    expect(old.items[0]).toMatchObject({ brand: 'BedTech', category: 'Adjustable Bases' });
    // The regular price of that day is not known, so no markdown is claimed.
    expect(old.items[0]).not.toHaveProperty('discount');

    // A product that has since left the catalog still counts, as a plain Busby item.
    const gone = toTrackedOrder(paidSession({ tags: { product_id: 'retired-bed', product_name: 'Retired Bed', size: 'Queen' } }));
    expect(gone.items[0]).not.toHaveProperty('brand');
    expect(gone.items[0]).not.toHaveProperty('category');
    expect(gaItems(gone.items)[0]).toMatchObject({ item_id: 'retired-bed', item_brand: 'Busby' });
  });
});

// ── Which paid orders are reported, and when an order is dealt with ─────────

const ACCEPTED: SendResult = { ok: true, status: 204 };
const REFUSED: SendResult = { ok: false, status: 400, detail: 'rejected' };
const UNREACHABLE: SendResult = { ok: false, detail: 'network' };
const TIMED_OUT: SendResult = { ok: false, timeout: true, detail: 'timeout' };
const SWITCHED_OFF: SendResult = { ok: false, detail: 'no_secret' };

interface Fakes extends OrderSenders {
  ga: GaEventInput[];
  meta: MetaEventInput[];
  skips: Array<{ platform: string; event: string; ref: string; reason: string }>;
}

/**
 * Made-up senders that answer what they are told to and remember what they were
 * given. `sendOnce` here has no log behind it: it only turns the sender's
 * answer into a state, with the site's own rule (lib/send-shapes.ts).
 */
function fakes(answers: { ga?: SendResult; meta?: SendResult } = {}, over: Partial<OrderSenders> = {}): Fakes {
  const f: Fakes = {
    ga: [],
    meta: [],
    skips: [],
    sendOnce: async (_key, send) => sendOutcome(await send()),
    recordSkip: async (key, reason) => void f.skips.push({ platform: key.platform, event: key.event, ref: key.ref, reason }),
    sendGa: async (opts) => {
      f.ga.push(opts);
      return answers.ga ?? ACCEPTED;
    },
    sendMeta: async (opts) => {
      f.meta.push(opts);
      return answers.meta ?? ACCEPTED;
    },
    sendState: async () => null,
    ...over,
  };
  return f;
}

/** Collects what would have gone to the server log, so expected failures do not clutter the test output. */
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const real = { error: console.error, log: console.log };
  console.error = () => {};
  console.log = () => {};
  try {
    return await run();
  } finally {
    console.error = real.error;
    console.log = real.log;
  }
}

test.describe('reporting a paid order from the server', () => {
  test('goes to Google and Meta under the order number, with the buyer\'s own ids', async () => {
    const f = fakes();
    const session = paidSession();
    expect(await reportPurchase(f, session, PAID_AT, NOW)).toBe(true);

    const order = toTrackedOrder(session);
    expect(f.ga).toEqual([
      {
        clientId: '1234567890.1733400000',
        sessionId: '1798048000',
        at: PAID_AT,
        adsOptOut: false,
        events: [{ name: 'purchase', params: gaPurchaseParams(order) }],
      },
    ]);
    expect(f.meta).toHaveLength(1);
    expect(f.meta[0]).toMatchObject({
      name: 'Purchase',
      eventId: 'purchase-BB-261222-DREAM1',
      at: PAID_AT,
      visitor: {
        fbp: 'fb.1.1766000000000.1116446470',
        fbc: 'fb.1.1766240000000.IwAR-meta-click',
        ip: '203.0.113.7',
        userAgent: 'Mozilla/5.0 (iPhone)',
      },
      customData: { ...metaItemsData(order.items, 'USD', 1819), order_id: 'BB-261222-DREAM1' },
    });
    // The page, never its query string (which holds the session id).
    expect(f.meta[0].sourceUrl).toMatch(/\/checkout\/success$/);
    expect(f.meta[0].contact).toEqual(metaContact({ email: 'avery.chen@example.com', phone: '+16305550142', name: 'Avery Chen' }));
    expect(f.skips).toEqual([]);
  });

  test('a buyer whose browser had no Google id gets one made from the order, the same every time', async () => {
    const session = paidSession({ metadata: { order_number: 'BB-261222-NOGA01' } });
    const first = fakes();
    const again = fakes();
    await reportPurchase(first, session, PAID_AT, NOW);
    await reportPurchase(again, session, new Date(PAID_AT.getTime() + 86_400_000), NOW);
    const id = syntheticClientId('BB-261222-NOGA01', SESSION_CREATED);
    expect(id).toMatch(/^\d{1,10}\.\d{10}$/);
    expect(first.ga[0].clientId).toBe(id);
    expect(again.ga[0].clientId).toBe(id);
    // Another order is another visitor.
    const other = fakes();
    await reportPurchase(other, paidSession({ metadata: { order_number: 'BB-261222-NOGA02' } }), PAID_AT, NOW);
    expect(other.ga[0].clientId).not.toBe(id);
  });

  test('never for a test order, a preview, a staff browser or a buyer who opted out', async () => {
    const cases: Array<[SessionOver, string]> = [
      [{ livemode: false }, 'test_order'],
      [{ metadata: { order_number: 'BB-1', bb_not_live: '1' } }, 'not_live'],
      [{ metadata: { order_number: 'BB-1', bb_internal: '1' } }, 'internal'],
      [{ metadata: { order_number: 'BB-1', ads_opt_out: '1' } }, 'opted_out'],
      // A test order placed on a preview by an opted-out member of staff: the first reason found is noted.
      [{ livemode: false, metadata: { order_number: 'BB-1', ads_opt_out: '1', bb_internal: '1', bb_not_live: '1' } }, 'test_order'],
    ];
    for (const [over, reason] of cases) {
      const session = paidSession(over);
      expect(purchaseSkipReason(session), reason).toBe(reason);
      const f = fakes();
      // Dealt with: there is nothing to try again later.
      expect(await quietly(() => reportPurchase(f, session, PAID_AT, NOW)), reason).toBe(true);
      expect(f.ga, reason).toEqual([]);
      expect(f.meta, reason).toEqual([]);
      const ref = toTrackedOrder(session).id;
      expect(f.skips, reason).toEqual([
        { platform: 'ga4', event: 'purchase', ref, reason },
        { platform: 'meta', event: 'Purchase', ref, reason },
      ]);
    }
    // An order opened before these notes existed has none of them, and counts.
    expect(purchaseSkipReason(paidSession({ metadata: { order_number: 'BB-OLD' } }))).toBeUndefined();
    expect(purchaseSkipReason({ livemode: true, metadata: null })).toBeUndefined();
    // Only "1" means yes.
    expect(purchaseSkipReason({ livemode: true, metadata: { ads_opt_out: '0', bb_internal: '', bb_not_live: 'no' } })).toBeUndefined();
  });

  test('the order is dealt with only when no send is left to try', async () => {
    const cases: Array<[{ ga?: SendResult; meta?: SendResult }, boolean, string]> = [
      [{}, true, 'both took it'],
      [{ meta: REFUSED }, false, 'Meta refused it'],
      [{ ga: UNREACHABLE }, false, 'Google could not be reached'],
      [{ ga: TIMED_OUT }, false, 'Google did not answer in time'],
      [{ ga: SWITCHED_OFF }, true, 'Google is switched off'],
      [{ ga: SWITCHED_OFF, meta: SWITCHED_OFF }, true, 'both are switched off'],
      [{ ga: SWITCHED_OFF, meta: UNREACHABLE }, false, 'Google off, Meta unreachable'],
      [{ meta: { ok: false, detail: 'too_old' } }, true, 'too old for Meta to take'],
    ];
    for (const [answers, done, why] of cases) {
      expect(await reportPurchase(fakes(answers), paidSession(), PAID_AT, NOW), why).toBe(done);
    }

    // Off the live site nothing is sent and nothing is left to do here.
    const off = fakes({}, { sendOnce: async () => ({ state: 'off' }) });
    expect(await reportPurchase(off, paidSession(), PAID_AT, NOW)).toBe(true);
    expect(off.ga).toEqual([]);
    expect(off.meta).toEqual([]);

    const table: Array<[PlatformResult[], boolean]> = [
      [['ok', 'ok'], true],
      [['ok', 'skipped'], true],
      [['duplicate', 'duplicate'], true],
      [['off', 'off'], true],
      [['ok', 'failed'], false],
      [['unknown', 'ok'], false],
      [['in_flight', 'ok'], false],
      [['duplicate', 'in_flight'], false],
    ];
    for (const [results, done] of table) expect(purchaseDone(results), results.join(' + ')).toBe(done);
  });

  test('an order paid long ago is no longer reported, whoever asks and whatever the log remembers', async () => {
    // A free order: no payment at Stripe to carry the note that it was counted.
    const session = paidSession({ metadata: { order_number: 'BB-261222-AGED01' }, payment_intent: null });

    // Thirteen days on is late, but a bank payment can take that long to clear.
    const late = fakes();
    expect(await reportPurchase(late, session, PAID_AT, PAID_AT.getTime() + 13 * DAY_MS)).toBe(true);
    expect(late.ga).toHaveLength(1);
    expect(late.meta).toHaveLength(1);
    expect(late.skips).toEqual([]);

    // A hundred days on, its confirmation link is opened again.
    const old = fakes();
    expect(await quietly(() => reportPurchase(old, session, PAID_AT, PAID_AT.getTime() + 100 * DAY_MS))).toBe(true);
    expect(old.ga).toEqual([]);
    expect(old.meta).toEqual([]);
    expect(old.skips).toEqual([
      { platform: 'ga4', event: 'purchase', ref: 'BB-261222-AGED01', reason: 'too_old' },
      { platform: 'meta', event: 'Purchase', ref: 'BB-261222-AGED01', reason: 'too_old' },
    ]);

    expect(PURCHASE_MAX_AGE_MS).toBe(14 * DAY_MS);
    expect(purchaseTooOld(PAID_AT, PAID_AT.getTime() + PURCHASE_MAX_AGE_MS)).toBe(false);
    expect(purchaseTooOld(PAID_AT, PAID_AT.getTime() + PURCHASE_MAX_AGE_MS + 1)).toBe(true);
    // A clock that runs behind does not make an order old.
    expect(purchaseTooOld(PAID_AT, PAID_AT.getTime() - DAY_MS)).toBe(false);
    // A time that cannot be read is sent as "now" by both senders, so it is not old either.
    expect(purchaseTooOld(new Date('not a date'), NOW)).toBe(false);
    // The reason an order must not be reported at all comes first.
    const optedOut = fakes();
    const never = paidSession({ metadata: { order_number: 'BB-261222-AGED02', ads_opt_out: '1' } });
    await quietly(() => reportPurchase(optedOut, never, PAID_AT, PAID_AT.getTime() + 100 * DAY_MS));
    expect(optedOut.skips.map((s) => s.reason)).toEqual(['opted_out', 'opted_out']);
  });

  test('"already claimed" is only finished once the log says the platform has it', async () => {
    expect(afterDuplicate('ok')).toBe('duplicate');
    expect(afterDuplicate('skipped')).toBe('duplicate');
    // Another request is sending it right now. It may still fail.
    expect(afterDuplicate('pending')).toBe('in_flight');
    expect(afterDuplicate('failed')).toBe('failed');
    expect(afterDuplicate('unknown')).toBe('unknown');
    // The log could not be read: not knowing is not "done".
    expect(afterDuplicate(null)).toBe('in_flight');
    expect(afterDuplicate(undefined)).toBe('in_flight');

    for (const [state, done] of [['ok', true], ['skipped', true], ['pending', false], ['failed', false], [null, false]] as const) {
      const f = fakes({}, { sendOnce: async () => ({ state: 'duplicate' }), sendState: async () => state });
      expect(await reportPurchase(f, paidSession(), PAID_AT, NOW), String(state)).toBe(done);
      expect(f.ga).toEqual([]);
      expect(f.meta).toEqual([]);
    }
  });
});

test('a refund another delivery has claimed is finished only once the log says how that one went', async () => {
  expect(refundSettled('ok')).toBe(true);
  expect(refundSettled('skipped')).toBe(true);
  // Timed out: Google may have it, and it is never sent a second time. Asking again would change nothing.
  expect(refundSettled('unknown')).toBe(true);
  // Still being sent by the other delivery, which can yet be cut off.
  expect(refundSettled('pending')).toBe(false);
  expect(refundSettled('failed')).toBe(false);
  // The log could not be read: not knowing is not "done".
  expect(refundSettled(null)).toBe(false);
  expect(refundSettled(undefined)).toBe(false);

  const session = paidSession({ metadata: { order_number: 'BB-261222-BACK00' }, payment_intent: 'pi_3Claimed' });
  const refund = { newCents: 10_000, totalCents: 10_000 };
  for (const [state, done] of [['ok', true], ['skipped', true], ['unknown', true], ['pending', false], ['failed', false], [null, false]] as const) {
    const asked: string[] = [];
    const f = fakes(
      {},
      {
        sendOnce: async () => ({ state: 'duplicate' }),
        sendState: async (key) => {
          asked.push(`${key.platform} ${key.event} ${key.ref}`);
          return state;
        },
      }
    );
    expect(await reportRefund(f, session, refund), String(state)).toBe(done);
    expect(f.ga, String(state)).toEqual([]);
    expect(asked).toEqual(['ga4 refund pi_3Claimed:10000']);
  }
});

// ── The same, against the real log of sends ─────────────────────────────────

test.describe('the log of sends keeps an order and a refund to one copy', () => {
  let db: TestDb;

  // One database for these tests, and the tests in order: each uses its own order.
  test.describe.configure({ mode: 'default' });
  test.beforeAll(async () => {
    db = await makeTestDb();
  });
  test.afterAll(async () => {
    await db.close();
  });

  /** Made-up senders in front of the real log: the claim, the note afterwards and the question are real SQL. */
  function logged(answers: { ga?: Array<SendResult | Promise<SendResult>>; meta?: Array<SendResult | Promise<SendResult>> } = {}, q: Q = db.q): Fakes {
    const f = fakes();
    const next = (queue: Array<SendResult | Promise<SendResult>> | undefined) => queue?.shift() ?? ACCEPTED;
    return Object.assign(f, {
      sendOnce: (key: SendKey, send: () => Promise<SendResult>) => sendOnceWith(q, key, send),
      recordSkip: (key: SendKey, reason: string) => recordSkipWith(q, key, reason),
      sendState: (key: SendKey) => sendStateOf(q, key).catch(() => null),
      sendGa: async (opts: GaEventInput) => {
        f.ga.push(opts);
        return next(answers.ga);
      },
      sendMeta: async (opts: MetaEventInput) => {
        f.meta.push(opts);
        return next(answers.meta);
      },
    });
  }

  const purchaseKeys = (ref: string) => ({
    google: { platform: 'ga4', event: 'purchase', ref } as const,
    meta: { platform: 'meta', event: 'Purchase', ref } as const,
  });

  test('a conversion nobody has claimed has no state', async () => {
    expect(await sendStateOf(db.q, { platform: 'ga4', event: 'purchase', ref: 'BB-NEVER' })).toBeNull();
  });

  test('the order page and the webhook arriving together: one sends, and only that one calls the order done', async () => {
    const session = paidSession({ metadata: { order_number: 'BB-261222-RACE02' } });
    const keys = purchaseKeys('BB-261222-RACE02');

    // The first caller's sends are held open, as a slow platform would hold them.
    let release!: (r: SendResult) => void;
    const slow = new Promise<SendResult>((resolve) => (release = resolve));
    const f = logged({ ga: [slow], meta: [slow] });

    const first = reportPurchase(f, session, PAID_AT, NOW);
    await expect.poll(() => sendStateOf(db.q, keys.google)).toBe('pending');
    await expect.poll(() => sendStateOf(db.q, keys.meta)).toBe('pending');

    // The second caller sends nothing, and does not claim the order is counted:
    // the first one's send can still fail.
    expect(await reportPurchase(f, session, PAID_AT, NOW)).toBe(false);
    expect(f.ga).toHaveLength(1);
    expect(f.meta).toHaveLength(1);

    release(ACCEPTED);
    expect(await first).toBe(true);
    expect(await sendStateOf(db.q, keys.google)).toBe('ok');
    expect(await sendStateOf(db.q, keys.meta)).toBe('ok');

    // A reload, or the nightly check: nothing more is sent, and now it is done.
    expect(await reportPurchase(f, session, PAID_AT, NOW)).toBe(true);
    expect(f.ga).toHaveLength(1);
    expect(f.meta).toHaveLength(1);
  });

  test('two callers that each win one platform: the one that sees both finished calls the order done', async () => {
    const session = paidSession({ metadata: { order_number: 'BB-261222-RACE03' } });
    const keys = purchaseKeys('BB-261222-RACE03');

    // The webhook has claimed Meta and is still sending to it.
    let metaAnswers!: (r: SendResult) => void;
    const webhookMeta = sendOnceWith(db.q, { ...keys.meta, dedupeSafe: true }, () => new Promise<SendResult>((resolve) => (metaAnswers = resolve)));
    await expect.poll(() => sendStateOf(db.q, keys.meta)).toBe('pending');

    // The order page wins Google, and its own send takes a moment.
    let googleAnswers!: (r: SendResult) => void;
    const f = logged({ ga: [new Promise<SendResult>((resolve) => (googleAnswers = resolve))] });
    const page = reportPurchase(f, session, PAID_AT, NOW);
    await expect.poll(() => sendStateOf(db.q, keys.google)).toBe('pending');

    // Meta takes the webhook's copy first, then Google answers the page.
    metaAnswers(ACCEPTED);
    expect(await webhookMeta).toEqual({ state: 'ok' });
    googleAnswers(ACCEPTED);

    // The page sent one of the two itself and found the other finished.
    expect(await page).toBe(true);
    expect(f.ga).toHaveLength(1);
    expect(f.meta).toEqual([]);
  });

  test('the platform that failed is tried again by the next caller, the other is left alone', async () => {
    const session = paidSession({ metadata: { order_number: 'BB-261222-HALF01' } });
    const keys = purchaseKeys('BB-261222-HALF01');
    const f = logged({ meta: [{ ok: false, status: 500, detail: 'rejected' }] });

    expect(await quietly(() => reportPurchase(f, session, PAID_AT, NOW))).toBe(false);
    expect(await sendStateOf(db.q, keys.google)).toBe('ok');
    expect(await sendStateOf(db.q, keys.meta)).toBe('failed');

    expect(await reportPurchase(f, session, PAID_AT, NOW)).toBe(true);
    expect(await sendStateOf(db.q, keys.meta)).toBe('ok');
    expect(f.ga).toHaveLength(1);
    expect(f.meta).toHaveLength(2);
    // Both tries carried the same event id, so Meta keeps one even if the first did arrive.
    expect(f.meta.map((m) => m.eventId)).toEqual(['purchase-BB-261222-HALF01', 'purchase-BB-261222-HALF01']);
  });

  test('a send that timed out is tried again: both platforms drop a repeat by themselves', async () => {
    const session = paidSession({ metadata: { order_number: 'BB-261222-SLOW01' } });
    const f = logged({ ga: [TIMED_OUT], meta: [TIMED_OUT] });
    expect(await reportPurchase(f, session, PAID_AT, NOW)).toBe(false);
    expect(await reportPurchase(f, session, PAID_AT, NOW)).toBe(true);
    expect(f.ga).toHaveLength(2);
    expect(f.ga[0].clientId).toBe(f.ga[1].clientId);
    expect(f.meta).toHaveLength(2);
  });

  test('an order that must not be reported is written down as skipped, with the reason', async () => {
    const session = paidSession({ metadata: { order_number: 'BB-261222-GPC002', ads_opt_out: '1' } });
    const keys = purchaseKeys('BB-261222-GPC002');
    const f = logged();
    expect(await quietly(() => reportPurchase(f, session, PAID_AT, NOW))).toBe(true);
    expect(f.ga).toEqual([]);
    expect(f.meta).toEqual([]);
    const rows = await db.q<{ platform: string; state: string; detail: string }>`
      select platform, state, detail from tracking_sends where ref = ${'BB-261222-GPC002'} order by platform
    `;
    expect(rows).toEqual([
      { platform: 'ga4', state: 'skipped', detail: 'opted_out' },
      { platform: 'meta', state: 'skipped', detail: 'opted_out' },
    ]);
    expect(await sendStateOf(db.q, keys.meta)).toBe('skipped');
  });

  test('a free order whose lines the nightly clean-up removed is not sent again when its link is reopened', async () => {
    // Free: no payment at Stripe, so the log of sends is all that remembers it was counted.
    const session = paidSession({ metadata: { order_number: 'BB-261222-FREE01' }, payment_intent: null });
    const f = logged();
    expect(await reportPurchase(f, session, PAID_AT, NOW)).toBe(true);
    expect(f.ga).toHaveLength(1);
    expect(f.meta).toHaveLength(1);

    // What the nightly clean-up does to lines over 90 days old.
    await db.q`delete from tracking_sends where ref = ${'BB-261222-FREE01'}`;
    expect(await sendStateOf(db.q, purchaseKeys('BB-261222-FREE01').google)).toBeNull();

    // The confirmation link, opened again a hundred days after payment.
    expect(await quietly(() => reportPurchase(f, session, PAID_AT, NOW + 100 * DAY_MS))).toBe(true);
    expect(f.ga).toHaveLength(1);
    expect(f.meta).toHaveLength(1);
    const rows = await db.q<{ platform: string; state: string; detail: string }>`
      select platform, state, detail from tracking_sends where ref = ${'BB-261222-FREE01'} order by platform
    `;
    expect(rows).toEqual([
      { platform: 'ga4', state: 'skipped', detail: 'too_old' },
      { platform: 'meta', state: 'skipped', detail: 'too_old' },
    ]);
  });

  test('an old order the log still holds keeps its line: "too old" never replaces "sent"', async () => {
    const session = paidSession({ metadata: { order_number: 'BB-261222-KEPT01' }, payment_intent: null });
    const f = logged();
    expect(await reportPurchase(f, session, PAID_AT, NOW)).toBe(true);
    expect(await quietly(() => reportPurchase(f, session, PAID_AT, NOW + 30 * DAY_MS))).toBe(true);
    expect(f.ga).toHaveLength(1);
    expect(await sendStateOf(db.q, purchaseKeys('BB-261222-KEPT01').google)).toBe('ok');
    expect(await sendStateOf(db.q, purchaseKeys('BB-261222-KEPT01').meta)).toBe('ok');
  });

  test('with the log of sends down, the order is still sent', async () => {
    const down: Q = async () => {
      throw new Error('fetch failed');
    };
    const session = paidSession({ metadata: { order_number: 'BB-261222-DOWN01' } });
    const f = logged({}, down);
    // A rare second copy is better than a lost sale, and both platforms drop it.
    expect(await quietly(() => reportPurchase(f, session, PAID_AT, NOW))).toBe(true);
    expect(f.ga).toHaveLength(1);
    expect(f.meta).toHaveLength(1);
  });

  test('a refund is taken off once, however often Stripe repeats the notice', async () => {
    const session = paidSession({ metadata: { order_number: 'BB-261222-BACK01' }, payment_intent: 'pi_3Back' });
    const f = logged();
    const order = toTrackedOrder(session);

    // $500 back of the $2,000.90 paid.
    const part = { newCents: 50_000, totalCents: 50_000 };
    expect(await reportRefund(f, session, part)).toBe(true);
    expect(await reportRefund(f, session, part)).toBe(true);
    expect(await reportRefund(f, session, part)).toBe(true);
    expect(f.ga).toHaveLength(1);
    expect(f.ga[0]).toEqual({
      // The order had no Google id, so the refund goes under the same stand-in the purchase used.
      clientId: syntheticClientId('BB-261222-BACK01', SESSION_CREATED),
      adsOptOut: false,
      events: [{ name: 'refund', params: gaRefundParams(order, 50_000, 200_090) }],
    });
    expect(await sendStateOf(db.q, { platform: 'ga4', event: 'refund', ref: 'pi_3Back:50000' })).toBe('ok');

    // The rest, later: a refund of its own, because the total has moved.
    const rest = { newCents: 150_090, totalCents: 200_090 };
    expect(await reportRefund(f, session, rest)).toBe(true);
    expect(await reportRefund(f, session, rest)).toBe(true);
    expect(f.ga).toHaveLength(2);
    expect(await sendStateOf(db.q, { platform: 'ga4', event: 'refund', ref: 'pi_3Back:200090' })).toBe('ok');
    expect(f.meta).toEqual([]);

    expect(refundRef('pi_3Back', 50_000)).toBe('pi_3Back:50000');
  });

  test('a refund that could not be sent asks to be told again, and is then sent once', async () => {
    const session = paidSession({ metadata: { order_number: 'BB-261222-BACK02' }, payment_intent: 'pi_3Again' });
    const refund = { newCents: 10_000, totalCents: 10_000 };

    // Google unreachable: Stripe is asked to repeat the notice.
    const f = logged({ ga: [UNREACHABLE] });
    expect(await quietly(() => reportRefund(f, session, refund))).toBe(false);
    expect(await reportRefund(f, session, refund)).toBe(true);
    expect(f.ga).toHaveLength(2);
    expect(await reportRefund(f, session, refund)).toBe(true);
    expect(f.ga).toHaveLength(2);
  });

  test('a repeat of a refund notice that lands while the first is still being sent asks to be told again', async () => {
    const session = paidSession({ metadata: { order_number: 'BB-261222-BACK06' }, payment_intent: 'pi_3Midway' });
    const refund = { newCents: 10_000, totalCents: 10_000 };
    const key = { platform: 'ga4', event: 'refund', ref: 'pi_3Midway:10000' } as const;

    // The first delivery's send is held open, as a slow Google would hold it.
    let answer!: (r: SendResult) => void;
    const f = logged({ ga: [new Promise<SendResult>((resolve) => (answer = resolve))] });
    const first = reportRefund(f, session, refund);
    await expect.poll(() => sendStateOf(db.q, key)).toBe('pending');

    // Stripe's second delivery sends nothing, and does not say "done": if the
    // first is cut off here, this refund has no other way to reach Google.
    expect(await reportRefund(f, session, refund)).toBe(false);
    expect(f.ga).toHaveLength(1);

    // The first one is cut short and fails. The repeat Stripe was asked for sends it.
    answer(UNREACHABLE);
    expect(await quietly(() => first)).toBe(false);
    expect(await sendStateOf(db.q, key)).toBe('failed');
    expect(await reportRefund(f, session, refund)).toBe(true);
    expect(f.ga).toHaveLength(2);
    expect(await sendStateOf(db.q, key)).toBe('ok');

    // From here on a repeat is finished, and nothing more is sent.
    expect(await reportRefund(f, session, refund)).toBe(true);
    expect(f.ga).toHaveLength(2);
  });

  test('a refund is never sent on the off chance: no log, no send; no answer in time, no second send', async () => {
    const down: Q = async () => {
      throw new Error('fetch failed');
    };
    const session = paidSession({ metadata: { order_number: 'BB-261222-BACK03' }, payment_intent: 'pi_3Wait' });
    const refund = { newCents: 10_000, totalCents: 10_000 };

    // Google cannot tell a repeated refund from a second one, so without the log it waits.
    const blind = logged({}, down);
    expect(await quietly(() => reportRefund(blind, session, refund))).toBe(false);
    expect(blind.ga).toEqual([]);

    // Timed out: Google may have it. It is not sent again, and Stripe is not asked to repeat.
    const slow = logged({ ga: [TIMED_OUT] });
    expect(await reportRefund(slow, session, refund)).toBe(true);
    expect(await reportRefund(slow, session, refund)).toBe(true);
    expect(slow.ga).toHaveLength(1);

    // Refused outright by Google: asking again would only be refused again.
    const other = paidSession({ metadata: { order_number: 'BB-261222-BACK04' }, payment_intent: 'pi_3Refused' });
    const refused = logged({ ga: [REFUSED] });
    expect(await quietly(() => reportRefund(refused, other, refund))).toBe(true);
  });

  test('nothing is taken off for an order that was never reported', async () => {
    const refund = { newCents: 10_000, totalCents: 10_000 };
    const f = logged();

    // Placed before order numbers existed.
    expect(await reportRefund(f, paidSession({ metadata: {} }), refund)).toBe(true);
    // A buyer who opted out, a staff order, a preview, a test order.
    const optedOut = paidSession({ metadata: { order_number: 'BB-261222-BACK05', ads_opt_out: '1' }, payment_intent: 'pi_3OptedOut' });
    expect(await quietly(() => reportRefund(f, optedOut, refund))).toBe(true);
    expect(await quietly(() => reportRefund(f, paidSession({ metadata: { order_number: 'BB-2', bb_internal: '1' } }), refund))).toBe(true);
    expect(await quietly(() => reportRefund(f, paidSession({ metadata: { order_number: 'BB-3', bb_not_live: '1' } }), refund))).toBe(true);
    expect(await quietly(() => reportRefund(f, paidSession({ livemode: false, metadata: { order_number: 'BB-4' } }), refund))).toBe(true);
    // A notice that gives nothing new back.
    expect(await reportRefund(f, paidSession({ metadata: { order_number: 'BB-5' } }), { newCents: 0, totalCents: 10_000 })).toBe(true);

    expect(f.ga).toEqual([]);
    const row = await db.q<{ state: string; detail: string }>`
      select state, detail from tracking_sends where platform = 'ga4' and event = 'refund' and ref = ${'pi_3OptedOut:10000'}
    `;
    expect(row).toEqual([{ state: 'skipped', detail: 'opted_out' }]);
  });
});

// ── A refund the Stripe notice never reported ───────────────────────────────

test.describe('a refund the Stripe notice never reported is taken off by the nightly check', () => {
  let db: TestDb;
  /** The paid order behind each payment, as Stripe hands it back to whoever reports its refund. */
  const sessions = new Map<string, Stripe.Checkout.Session>();

  // One database for these tests, and the tests in order. Each starts from empty tables.
  test.describe.configure({ mode: 'default' });
  test.beforeAll(async () => {
    db = await makeTestDb();
  });
  test.afterAll(async () => {
    await db.close();
  });
  test.beforeEach(async () => {
    await db.exec('truncate web_orders, web_order_items, web_order_refunds, tracking_sends cascade');
    sessions.clear();
  });

  const DAY_SEC = 86_400;
  const nowSec = () => Math.floor(Date.now() / 1000);

  /** A paid order in our own tables, and at Stripe. `notes` is what was frozen on its checkout. */
  async function order(number: string, paymentId: string | null, notes: Record<string, string> = {}, livemode = true) {
    await db.q`
      insert into web_orders (stripe_session_id, order_number, stripe_payment_intent_id, paid_at, fulfillment, currency,
                              subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents)
      values (${`cs_${number}`}, ${number}, ${paymentId}, now() - interval '50 days', 'ship', 'USD', 181900, 0, 0, 18190, 200090)
    `;
    if (paymentId) sessions.set(paymentId, paidSession({ metadata: { order_number: number, ...notes }, payment_intent: paymentId, livemode }));
  }

  /** A refund as lib/shop-record.ts saves it: made `daysAgo` days back, to the second, as Stripe keeps time. */
  async function refund(number: string, refundId: string, cents: number, daysAgo: number, status = 'succeeded'): Promise<number> {
    const madeAt = nowSec() - Math.round(daysAgo * DAY_SEC);
    await db.q`
      insert into web_order_refunds (stripe_refund_id, stripe_session_id, amount_cents, status, reason, refunded_at)
      values (${refundId}, ${`cs_${number}`}, ${cents}::int, ${status}, ${null}, to_timestamp(${madeAt}::bigint))
    `;
    return madeAt;
  }

  /** The log of sends got its first line `daysAgo` days back: some booking's lead, sent then. */
  async function logBegan(daysAgo: number) {
    await db.q`
      insert into tracking_sends (platform, event, ref, state, first_at, last_at)
      values ('ga4', 'generate_lead', 'booking-first-ever', 'ok', now() - make_interval(days => ${daysAgo}::int), now())
    `;
  }

  /** Made-up senders in front of the real log, as the webhook has them. */
  function onTheLog(answers: SendResult[] = []): Fakes {
    const f = fakes();
    return Object.assign(f, {
      sendOnce: (key: SendKey, send: () => Promise<SendResult>) => sendOnceWith(db.q, key, send),
      recordSkip: (key: SendKey, reason: string) => recordSkipWith(db.q, key, reason),
      sendState: (key: SendKey) => sendStateOf(db.q, key).catch(() => null),
      sendGa: async (opts: GaEventInput) => {
        f.ga.push(opts);
        return answers.shift() ?? ACCEPTED;
      },
    });
  }

  /**
   * The nightly check with its real parts: both questions are real SQL on the
   * test database, and each refund is reported the webhook's own way
   * (`reportRefund`), through the real log. Only Google and Stripe are made up.
   */
  function nightly(f: Fakes, over: Partial<MissedRefundDeps> = {}): MissedRefundDeps & { asked: string[] } {
    const asked: string[] = [];
    return {
      asked,
      savedRefunds: (days) => refundsOfRefundedPayments(db.q, days),
      sendStates: (refs) => sendStatesByRef(db.q, REFUND_SEND, refs),
      report: (paymentId, numbers) => {
        asked.push(`${paymentId} ${numbers.newCents} ${numbers.totalCents}`);
        return reportRefund(f, sessions.get(paymentId)!, numbers);
      },
      ...over,
    };
  }
  const LIMITS = { days: 30, atMost: 20, capMs: 15_000 };
  const NOTHING = { missed: 0, done: 0, notYet: 0, left: 0, waiting: 0, unsure: 0 };
  const refundLine = (ref: string) => sendStateOf(db.q, { ...REFUND_SEND, ref });

  test('our record is read whole: every refund of a payment refunded lately, as numbers, oldest first', async () => {
    await logBegan(60);
    // Refunded twice: long ago, and the day before yesterday.
    await order('BB-261101-TWICE1', 'pi_3Twice');
    const old = await refund('BB-261101-TWICE1', 're_old', 5000, 40);
    const late = await refund('BB-261101-TWICE1', 're_late', 2500, 2);
    // Refunded only long ago: nothing for tonight.
    await order('BB-261101-LONGAG', 'pi_3LongAgo');
    await refund('BB-261101-LONGAG', 're_longago', 9900, 45);
    // An order a promo code made free has no payment. One from before order
    // numbers existed is saved under its payment id, and was never reported.
    await order('BB-261101-FREE01', null);
    await refund('BB-261101-FREE01', 're_free', 100, 1);
    await order('pi_3BeforeNumbers', 'pi_3BeforeNumbers');
    await refund('pi_3BeforeNumbers', 're_before', 4200, 1);

    const saved = await refundsOfRefundedPayments(db.q, 30);
    expect(saved).toEqual([
      // The old one comes too: the total on the payment needs it. Only the late one is tonight's.
      { paymentId: 'pi_3Twice', refundId: 're_old', amountCents: 5000, status: 'succeeded', madeAtSec: old, recent: false },
      { paymentId: 'pi_3Twice', refundId: 're_late', amountCents: 2500, status: 'succeeded', madeAtSec: late, recent: true },
    ]);
    // Numbers, not the text the driver hands back for a sum or a time.
    for (const r of saved) expect([typeof r.amountCents, typeof r.madeAtSec, typeof r.recent]).toEqual(['number', 'number', 'boolean']);
    // A shorter look back finds less.
    expect(await refundsOfRefundedPayments(db.q, 1)).toEqual([]);
    expect((await refundsOfRefundedPayments(db.q, 60)).map((r) => [r.refundId, r.recent])).toEqual([
      ['re_longago', true],
      ['re_old', true],
      ['re_late', true],
    ]);

    // How the log has several refunds at once, by name. One with no line is simply not there.
    await sendOnceWith(db.q, { ...REFUND_SEND, ref: 'pi_3Twice:5000' }, async () => ACCEPTED);
    await recordSkipWith(db.q, { ...REFUND_SEND, ref: 'pi_3Twice:7500' }, 'opted_out');
    // The same name under another event is another line.
    await sendOnceWith(db.q, { platform: 'meta', event: 'Purchase', ref: 'pi_3LongAgo:9900' }, async () => ACCEPTED);
    expect(await sendStatesByRef(db.q, REFUND_SEND, ['pi_3Twice:5000', 'pi_3Twice:7500', 'pi_3LongAgo:9900', "x' or '1'='1"])).toEqual({
      'pi_3Twice:5000': 'ok',
      'pi_3Twice:7500': 'skipped',
    });
    expect(await sendStatesByRef(db.q, REFUND_SEND, [])).toEqual({});
  });

  test('a refund from before the log of sends began is never taken for one nobody reported', async () => {
    await order('BB-261201-EARLY1', 'pi_3Early');
    await refund('BB-261201-EARLY1', 're_early', 5000, 12);
    await refund('BB-261201-EARLY1', 're_after', 2500, 2);
    const recent = async () => (await refundsOfRefundedPayments(db.q, 30)).map((r) => [r.refundId, r.recent]);

    // No line at all: the log is new, or was lost. Nothing can be told from it.
    expect(await recent()).toEqual([['re_early', false], ['re_after', false]]);
    const f = onTheLog();
    expect(await reportMissedRefundsWith(nightly(f), LIMITS)).toEqual(NOTHING);
    expect(f.ga).toEqual([]);

    // Its first line was written ten days ago. The refund from before that was
    // reported, or not, by the site as it was then, which kept no line.
    await logBegan(10);
    expect(await recent()).toEqual([['re_early', false], ['re_after', true]]);
    const deps = nightly(f);
    expect(await reportMissedRefundsWith(deps, LIMITS)).toEqual({ ...NOTHING, missed: 1, done: 1 });
    // The later refund still goes by the whole total on the payment.
    expect(deps.asked).toEqual(['pi_3Early 2500 7500']);
  });

  test('the two numbers are the webhook\'s: what the refund gave back, and the total on the payment by then', () => {
    const made = (over: Partial<SavedRefund> & Pick<SavedRefund, 'refundId' | 'amountCents' | 'madeAtSec'>): SavedRefund => ({
      paymentId: 'pi_3A',
      status: 'succeeded',
      recent: true,
      ...over,
    });
    // What app/api/stripe/webhook/route.ts reads off Stripe's notice for each
    // refund: the charge's running total, and that total less the one before.
    const asTheWebhook = (amounts: number[]) =>
      amounts.map((cents, i) => {
        const before = amounts.slice(0, i).reduce((a, b) => a + b, 0);
        const total = before + cents;
        return { newCents: total - before, totalCents: total, ref: refundRef('pi_3A', total) };
      });

    // One refund, in full.
    expect(refundsDue([made({ refundId: 're_1', amountCents: 200_090, madeAtSec: 100 })])).toEqual({
      due: [{ paymentId: 'pi_3A', refundId: 're_1', newCents: 200_090, totalCents: 200_090, ref: 'pi_3A:200090' }],
      waiting: 0,
      unsure: 0,
    });

    // Three in turn, handed over in any order.
    const three = [
      made({ refundId: 're_c', amountCents: 1000, madeAtSec: 300 }),
      made({ refundId: 're_a', amountCents: 5000, madeAtSec: 100 }),
      made({ refundId: 're_b', amountCents: 2500, madeAtSec: 200 }),
    ];
    expect(refundsDue(three).due.map(({ newCents, totalCents, ref }) => ({ newCents, totalCents, ref }))).toEqual(asTheWebhook([5000, 2500, 1000]));

    // An older refund is not tonight's, and still counts in the totals after it.
    const [c, a, b] = three;
    expect(refundsDue([{ ...a, recent: false }, b, c]).due.map((r) => r.ref)).toEqual(['pi_3A:7500', 'pi_3A:8500']);

    // Still on its way at Stripe: it waits for another night, and counts in the totals after it.
    expect(refundsDue([a, { ...b, status: 'pending' }, c])).toMatchObject({ due: [{ ref: 'pi_3A:5000' }, { ref: 'pi_3A:8500' }], waiting: 1, unsure: 0 });

    // Failed or called off: it gave nothing back, so it is not reported. Whether
    // Stripe still counted it when the next refund was made cannot be known, so
    // every refund after it is left to the webhook.
    for (const status of ['failed', 'canceled']) {
      expect(refundsDue([a, { ...b, status }, c]), status).toEqual({ due: [expect.objectContaining({ ref: 'pi_3A:5000' })], waiting: 0, unsure: 1 });
    }
    // One that failed later takes nothing from the refunds before it.
    expect(refundsDue([a, b, { ...c, status: 'failed' }]).due.map((r) => r.ref)).toEqual(['pi_3A:5000', 'pi_3A:7500']);

    // Two in the same second: which came first is not known, so neither total
    // is. The one after them is certain again.
    const sameSecond = refundsDue([a, { ...b, madeAtSec: 100 }, c]);
    expect(sameSecond).toMatchObject({ due: [{ refundId: 're_c', newCents: 1000, totalCents: 8500 }], unsure: 2 });

    // Payments do not mix, and the oldest refund is first whichever payment it is on.
    const two = refundsDue([
      made({ refundId: 're_x2', amountCents: 300, madeAtSec: 500 }),
      made({ paymentId: 'pi_3B', refundId: 're_y1', amountCents: 700, madeAtSec: 400 }),
      made({ refundId: 're_x1', amountCents: 100, madeAtSec: 50 }),
    ]);
    expect(two.due.map((r) => r.ref)).toEqual(['pi_3A:100', 'pi_3B:700', 'pi_3A:400']);
    expect(refundsDue([])).toEqual({ due: [], waiting: 0, unsure: 0 });
  });

  test('the notice never came: each refund is taken off once, under the name the notice would have used', async () => {
    await logBegan(60);
    await order('BB-261220-MISSED', 'pi_3Missed');
    await refund('BB-261220-MISSED', 're_first', 50_000, 3);
    await refund('BB-261220-MISSED', 're_rest', 150_090, 1);
    const session = sessions.get('pi_3Missed')!;
    const f = onTheLog();

    const deps = nightly(f);
    expect(await reportMissedRefundsWith(deps, LIMITS)).toEqual({ ...NOTHING, missed: 2, done: 2 });
    expect(deps.asked).toEqual(['pi_3Missed 50000 50000', 'pi_3Missed 150090 200090']);
    // Google is sent what the webhook sends it for the same two refunds.
    const tracked = toTrackedOrder(session);
    expect(f.ga.map((sent) => sent.events)).toEqual([
      [{ name: 'refund', params: gaRefundParams(tracked, 50_000, 200_090) }],
      [{ name: 'refund', params: gaRefundParams(tracked, 150_090, 200_090) }],
    ]);
    expect(await refundLine('pi_3Missed:50000')).toBe('ok');
    expect(await refundLine('pi_3Missed:200090')).toBe('ok');

    // The next night finds both lines, and asks nobody anything.
    const again = nightly(f);
    expect(await reportMissedRefundsWith(again, LIMITS)).toEqual(NOTHING);
    expect(again.asked).toEqual([]);

    // Stripe's notices arrive after all, days late. The webhook works out its
    // two numbers from the charge (app/api/stripe/webhook/route.ts), finds each
    // refund already in the log under that name, and sends nothing.
    const notices = [
      { amount_refunded: 50_000, previous: 0 },
      { amount_refunded: 200_090, previous: 50_000 },
    ];
    for (const charge of notices) {
      const fromNotice = { newCents: charge.amount_refunded - charge.previous, totalCents: charge.amount_refunded };
      expect(await reportRefund(f, session, fromNotice)).toBe(true);
    }
    expect(f.ga).toHaveLength(2);
    const lines = await db.q<{ ref: string; state: string; attempts: number }>`
      select ref, state, attempts from tracking_sends where event = 'refund' order by ref
    `;
    expect(lines).toEqual([
      { ref: 'pi_3Missed:200090', state: 'ok', attempts: 1 },
      { ref: 'pi_3Missed:50000', state: 'ok', attempts: 1 },
    ]);
  });

  test('the notice did come: the nightly check finds its line, and only a send that failed is tried again', async () => {
    await logBegan(60);
    const f = onTheLog();
    const viaWebhook = (paymentId: string, cents: number, senders: OrderSenders = f) =>
      quietly(() => reportRefund(senders, sessions.get(paymentId)!, { newCents: cents, totalCents: cents }));

    // Reported by the webhook: Google has it.
    await order('BB-261221-SENT01', 'pi_3Sent');
    await refund('BB-261221-SENT01', 're_sent', 10_000, 2);
    expect(await viaWebhook('pi_3Sent', 10_000)).toBe(true);
    // The webhook's send timed out. Google may have it, so it is never sent again.
    await order('BB-261221-SLOW01', 'pi_3Slow');
    await refund('BB-261221-SLOW01', 're_slow', 20_000, 2);
    expect(await viaWebhook('pi_3Slow', 20_000, onTheLog([TIMED_OUT]))).toBe(true);
    // The webhook's send failed outright, and Stripe gave up repeating its notice.
    await order('BB-261221-FAIL01', 'pi_3Failed');
    await refund('BB-261221-FAIL01', 're_failed', 30_000, 2);
    expect(await viaWebhook('pi_3Failed', 30_000, onTheLog([UNREACHABLE]))).toBe(false);
    // Another delivery is sending this one right now.
    await order('BB-261221-BUSY01', 'pi_3Busy');
    await refund('BB-261221-BUSY01', 're_busy', 40_000, 1);
    let answer!: (r: SendResult) => void;
    const inFlight = sendOnceWith(db.q, { ...REFUND_SEND, ref: 'pi_3Busy:40000' }, () => new Promise<SendResult>((resolve) => (answer = resolve)));
    await expect.poll(() => refundLine('pi_3Busy:40000')).toBe('pending');
    expect([await refundLine('pi_3Sent:10000'), await refundLine('pi_3Slow:20000'), await refundLine('pi_3Failed:30000')]).toEqual(['ok', 'unknown', 'failed']);

    const deps = nightly(f);
    const result = await quietly(() => reportMissedRefundsWith(deps, LIMITS));
    // Only the two without a finished line are looked at. The failed one is
    // sent now. The one in flight is left to whoever is sending it.
    expect(deps.asked).toEqual(['pi_3Failed 30000 30000', 'pi_3Busy 40000 40000']);
    expect(result).toEqual({ ...NOTHING, missed: 2, done: 1, notYet: 1 });
    expect(f.ga).toHaveLength(2);
    expect(f.ga[1].events[0].params).toMatchObject({ transaction_id: 'BB-261221-FAIL01' });
    expect(await refundLine('pi_3Failed:30000')).toBe('ok');

    answer(ACCEPTED);
    expect(await inFlight).toEqual({ state: 'ok' });
    expect(await reportMissedRefundsWith(nightly(f), LIMITS)).toEqual(NOTHING);
    expect(f.ga).toHaveLength(2);
  });

  test('an order that is never reported has its refund skipped as the webhook skips it, and written down once', async () => {
    await logBegan(60);
    await order('BB-261222-OPTOUT', 'pi_3OptOut', { ads_opt_out: '1' });
    await order('BB-261222-STAFF1', 'pi_3Staff', { bb_internal: '1' });
    await order('BB-261222-PREVW1', 'pi_3Preview', { bb_not_live: '1' });
    await order('BB-261222-TEST01', 'pi_3Test', {}, false);
    for (const [i, number] of ['BB-261222-OPTOUT', 'BB-261222-STAFF1', 'BB-261222-PREVW1', 'BB-261222-TEST01'].entries()) {
      await refund(number, `re_never${i}`, 10_000, 4 - i);
    }

    const f = onTheLog();
    expect(await quietly(() => reportMissedRefundsWith(nightly(f), LIMITS))).toEqual({ ...NOTHING, missed: 4, done: 4 });
    expect(f.ga).toEqual([]);
    const lines = await db.q<{ ref: string; state: string; detail: string }>`
      select ref, state, detail from tracking_sends where event = 'refund' order by ref
    `;
    expect(lines).toEqual([
      { ref: 'pi_3OptOut:10000', state: 'skipped', detail: 'opted_out' },
      { ref: 'pi_3Preview:10000', state: 'skipped', detail: 'not_live' },
      { ref: 'pi_3Staff:10000', state: 'skipped', detail: 'internal' },
      { ref: 'pi_3Test:10000', state: 'skipped', detail: 'test_order' },
    ]);
    // Written down, so the next night has nothing to do.
    const again = nightly(f);
    expect(await reportMissedRefundsWith(again, LIMITS)).toEqual(NOTHING);
    expect(again.asked).toEqual([]);
  });

  test('a refund Stripe has not finished waits, and one whose total is not certain is left to the webhook', async () => {
    await logBegan(60);
    await order('BB-261223-WAIT01', 'pi_3Waiting');
    await refund('BB-261223-WAIT01', 're_waiting', 10_000, 1, 'pending');
    await order('BB-261223-FAIL02', 'pi_3AfterFailed');
    await refund('BB-261223-FAIL02', 're_gone', 5000, 3, 'failed');
    await refund('BB-261223-FAIL02', 're_then', 2500, 2);

    const f = onTheLog();
    const deps = nightly(f);
    expect(await reportMissedRefundsWith(deps, LIMITS)).toEqual({ ...NOTHING, waiting: 1, unsure: 1 });
    expect(deps.asked).toEqual([]);
    expect(f.ga).toEqual([]);

    // The next night's saving of refunds finds the first one gone through.
    await db.q`update web_order_refunds set status = 'succeeded' where stripe_refund_id = ${'re_waiting'}`;
    expect(await reportMissedRefundsWith(nightly(f), LIMITS)).toEqual({ ...NOTHING, missed: 1, done: 1, unsure: 1 });
    expect(await refundLine('pi_3Waiting:10000')).toBe('ok');
  });

  test('the work is bounded: so many a night, oldest first, none started after the cap, and the rest the next night', async () => {
    await logBegan(60);
    for (let i = 1; i <= 5; i++) {
      await order(`BB-261224-MANY0${i}`, `pi_3Many${i}`);
      // The first order was refunded longest ago.
      await refund(`BB-261224-MANY0${i}`, `re_many${i}`, 1000 * i, 6 - i);
    }
    const f = onTheLog();

    const first = nightly(f);
    expect(await reportMissedRefundsWith(first, { ...LIMITS, atMost: 3 })).toEqual({ ...NOTHING, missed: 5, done: 3, left: 2 });
    expect(first.asked).toEqual(['pi_3Many1 1000 1000', 'pi_3Many2 2000 2000', 'pi_3Many3 3000 3000']);

    // The second night: each report takes six seconds by this clock, and the cap is ten.
    let clock = 0;
    const second = nightly(f, { nowMs: () => clock });
    const report = second.report;
    second.report = async (...refund) => {
      clock += 6000;
      return report(...refund);
    };
    await order('BB-261224-MANY06', 'pi_3Many6');
    await refund('BB-261224-MANY06', 're_many6', 6000, 0.5);
    expect(await reportMissedRefundsWith(second, { ...LIMITS, capMs: 10_000 })).toEqual({ ...NOTHING, missed: 3, done: 2, left: 1 });
    expect(second.asked).toEqual(['pi_3Many4 4000 4000', 'pi_3Many5 5000 5000']);

    expect(await reportMissedRefundsWith(nightly(f), LIMITS)).toEqual({ ...NOTHING, missed: 1, done: 1 });
    expect(f.ga).toHaveLength(6);
    expect(await reportMissedRefundsWith(nightly(f), LIMITS)).toEqual(NOTHING);
  });

  test('nothing it meets can break the night\'s run: a report that fails or hangs, a database that cannot be read', async () => {
    await logBegan(60);
    for (const [i, name] of ['Throws', 'Fine', 'Hangs'].entries()) {
      await order(`BB-261225-${name.toUpperCase()}`, `pi_3${name}`);
      await refund(`BB-261225-${name.toUpperCase()}`, `re_${name}`, 10_000, 3 - i);
    }
    const f = onTheLog();
    const deps = nightly(f);
    const report = deps.report;
    deps.report = (paymentId, numbers) => {
      // Stripe unreachable for one, and never answering for another.
      if (paymentId === 'pi_3Throws') return Promise.reject(new Error('Stripe is down'));
      if (paymentId === 'pi_3Hangs') return new Promise<boolean>(() => {});
      return report(paymentId, numbers);
    };
    const started = Date.now();
    const result = await quietly(() => reportMissedRefundsWith(deps, { ...LIMITS, capMs: 1500 }));
    // The one that failed did not stop the one after it. The one that hung was given up on at the cap.
    expect(result).toEqual({ ...NOTHING, missed: 3, done: 1, notYet: 2 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(f.ga).toHaveLength(1);
    expect(await refundLine('pi_3Fine:10000')).toBe('ok');
    // Neither of the other two left a line, so tomorrow night tries them again.
    expect([await refundLine('pi_3Throws:10000'), await refundLine('pi_3Hangs:10000')]).toEqual([null, null]);

    // The database cannot be read at all: said in the answer, and nothing is thrown or sent.
    const down = nightly(f, { savedRefunds: () => Promise.reject(new Error('fetch failed')) });
    expect(await quietly(() => reportMissedRefundsWith(down, LIMITS))).toEqual({ ...NOTHING, failed: true });
    const logDown = nightly(f, { sendStates: () => Promise.reject(new Error('fetch failed')) });
    expect(await quietly(() => reportMissedRefundsWith(logDown, LIMITS))).toEqual({ ...NOTHING, failed: true });
    expect([down.asked, logDown.asked]).toEqual([[], []]);
    expect(f.ga).toHaveLength(1);
  });
});

// ── What the order-confirmed page is handed ─────────────────────────────────

test.describe('what the order-confirmed page is handed', () => {
  const HOUR = 60 * 60 * 1000;
  const now = PAID_AT.getTime();

  test('the order, for the browser to count, only in the first day after payment', () => {
    expect(browserMayCount(PAID_AT, now)).toBe(true);
    expect(browserMayCount(PAID_AT, now + 23 * HOUR)).toBe(true);
    expect(browserMayCount(PAID_AT, now + 24 * HOUR)).toBe(false);
    expect(browserMayCount(PAID_AT, now + 30 * 24 * HOUR)).toBe(false);
    // A time that cannot be read is not "fresh".
    expect(browserMayCount(new Date('not a date'), now)).toBe(false);
  });

  test('the order goes only to a browser whose own copy is wanted', () => {
    const buyers: Asker = { live: true, optedOut: false, internal: false, gaClientId: '1234567890.1733400000' };
    const notes = { order_number: 'BB-1', ga_client_id: '1234567890.1733400000' };
    expect(orderForBrowser(notes, PAID_AT, buyers, now)).toBe(true);

    // The same link in another browser: an in-app browser handing over to
    // Safari, a forwarded link. Google could not merge its copy with the first.
    expect(orderForBrowser(notes, PAID_AT, { ...buyers, gaClientId: '987654321.1766000000' }, now)).toBe(false);
    expect(orderForBrowser(notes, PAID_AT, { ...buyers, gaClientId: undefined }, now)).toBe(false);
    // The checkout noted no Google id (that browser blocked Google), so there is nothing to tell browsers apart by.
    expect(orderForBrowser({ order_number: 'BB-1' }, PAID_AT, { ...buyers, gaClientId: undefined }, now)).toBe(true);
    expect(orderForBrowser({ order_number: 'BB-1' }, PAID_AT, buyers, now)).toBe(true);
    expect(orderForBrowser(null, PAID_AT, buyers, now)).toBe(true);

    // An order the server deliberately told nobody about is not handed to any browser.
    expect(orderForBrowser({ ...notes, ads_opt_out: '1' }, PAID_AT, buyers, now)).toBe(false);
    expect(orderForBrowser({ ...notes, bb_internal: '1' }, PAID_AT, buyers, now)).toBe(false);
    // Nor is any order handed to a browser that is itself opted out or staff.
    expect(orderForBrowser({ order_number: 'BB-1' }, PAID_AT, { ...buyers, optedOut: true }, now)).toBe(false);
    expect(orderForBrowser({ order_number: 'BB-1' }, PAID_AT, { ...buyers, internal: true }, now)).toBe(false);

    // An order opened on a preview: the preview may print it, the live site must not count it.
    const preview = { order_number: 'BB-1', bb_not_live: '1' };
    expect(orderForBrowser(preview, PAID_AT, { live: false, optedOut: false, internal: false }, now)).toBe(true);
    expect(orderForBrowser(preview, PAID_AT, { live: true, optedOut: false, internal: false }, now)).toBe(false);

    // Only in the first day, and only when the asking browser could be read.
    expect(orderForBrowser(notes, PAID_AT, buyers, now + 23 * HOUR)).toBe(true);
    expect(orderForBrowser(notes, PAID_AT, buyers, now + 24 * HOUR)).toBe(false);
    expect(orderForBrowser(notes, PAID_AT, undefined, now)).toBe(false);
    // Only "1" means yes.
    expect(orderForBrowser({ ...notes, ads_opt_out: '0', bb_internal: '', bb_not_live: 'no' }, PAID_AT, buyers, now)).toBe(true);
  });

  test('the hashed contact for Google Ads, only in the first hour and never for an opted-out or staff order', () => {
    const plain = { metadata: { order_number: 'BB-1' } };
    expect(adsContactAllowed(plain, PAID_AT, now + 59 * 60 * 1000)).toBe(true);
    expect(adsContactAllowed(plain, PAID_AT, now + HOUR)).toBe(false);
    expect(adsContactAllowed({ metadata: { ads_opt_out: '1' } }, PAID_AT, now)).toBe(false);
    expect(adsContactAllowed({ metadata: { bb_internal: '1' } }, PAID_AT, now)).toBe(false);
    expect(adsContactAllowed({ metadata: null }, PAID_AT, now)).toBe(true);
    expect(adsContactAllowed(plain, new Date('not a date'), now)).toBe(false);
  });
});

// ── The routes themselves, asked directly ───────────────────────────────────

test.describe('the shop routes', () => {
  // An empty cart in every request: whatever the server is set up with, none of
  // these can open a payment.
  const EMPTY_CART = { items: [] };

  test('checkout turns away a request sent from another site, before anything else', async ({ request }) => {
    for (const site of ['cross-site', 'same-site', 'none']) {
      const res = await request.post(`${LOCAL}/api/checkout`, { headers: { 'sec-fetch-site': site }, data: EMPTY_CART });
      expect(res.status(), site).toBe(400);
      expect(await res.json(), site).toEqual({ error: 'Bad request' });
    }
    // Our own pages, and an older browser that does not say, get past that check.
    const fromOurPages: Array<Record<string, string>> = [{ 'sec-fetch-site': 'same-origin' }, {}];
    for (const headers of fromOurPages) {
      const res = await request.post(`${LOCAL}/api/checkout`, { headers, data: EMPTY_CART });
      expect((await res.json()).error).not.toBe('Bad request');
      expect(res.ok()).toBe(false);
    }
  });

  test('the server copy of a shopping step always answers "received", and nothing else', async ({ request }) => {
    const step = { event: 'ViewContent', eventId: 'view-0f8fad5b-d9cb-469f-a165-70867728950e', productId: 'hl-4', size: 'Queen' };
    for (const data of [step, { event: 'Nonsense' }, 'not json at all']) {
      const res = await request.post(`${LOCAL}/api/track`, { headers: { 'sec-fetch-site': 'same-origin' }, data });
      expect(res.status()).toBe(204);
      expect(await res.text()).toBe('');
    }
  });

  test('the order-confirmed route refuses anything that is not a Stripe session id', async ({ request }) => {
    for (const data of [{}, { sessionId: 'abc' }, { sessionId: 'cs_live_a1b2; drop' }, { sessionId: 42 }]) {
      const res = await request.post(`${LOCAL}/api/checkout/confirm`, { data });
      expect(res.status()).toBe(400);
    }
  });
});
