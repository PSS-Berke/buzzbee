import { createHash } from 'node:crypto';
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
import { sendStateOf } from '../lib/order-queries';
import {
  METADATA_MAX_KEYS,
  PURCHASE_MAX_AGE_MS,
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
  reportPurchase,
  reportRefund,
  stepIsRecorded,
  toTrackedOrder,
  withBrowserChoice,
  type Asker,
  type CheckoutVisitor,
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
 * one of several callers report an order or a refund. And the two places the
 * page and the server must agree about one visitor: an opt-out only the page
 * can see, and which browser is handed a paid order to count.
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
  const traveller = () => contextFrom(REQUEST);
  /** Everything in that request that points at one person or one click. */
  const THEIR_IDS = ['IwAR-meta-click', 'Cj0-google-click', '203.0.113.7', '1234567890', '1766400000', 'fb.1.', 'iPhone'];

  test('the request alone reads as a visitor who may be reported', () => {
    const ctx = traveller();
    expect(ctx).toMatchObject({ live: true, optedOut: false, sendable: true });
    expect(checkoutMetadata('BB-261223-TRAVEL', ctx)).toMatchObject({ visitor_ip: '203.0.113.7', ga_client_id: '1234567890.1733400000' });
  });

  test('a request that does not say "opted out" is left exactly as it was read', () => {
    const ctx = traveller();
    expect(withBrowserChoice(ctx, { items: [], eventId: 'checkout-1', attribution: {} })).toBe(ctx);
    // Only a plain yes counts. Anything else is not the page's word.
    for (const notYes of [false, 'true', 1, 'yes', null, undefined, {}, []]) {
      expect(withBrowserChoice(ctx, { optedOut: notYes }), String(notYes)).toBe(ctx);
    }
    for (const notABody of [null, undefined, 'optedOut', 42]) expect(withBrowserChoice(ctx, notABody)).toBe(ctx);
  });

  test('it can only ever add a "no": a visitor the server sees as opted out stays so', () => {
    const gpc = contextFrom({ ...REQUEST, secGpc: '1' });
    expect(gpc.optedOut).toBe(true);
    for (const body of [{ optedOut: false }, {}, { optedOut: true }]) {
      expect(withBrowserChoice(gpc, body)).toMatchObject({ optedOut: true, sendable: false });
    }
  });

  test('on the page\'s word: marked opted out, never to be reported, and none of their ids left to store', () => {
    const before = traveller();
    const ctx = withBrowserChoice(before, { optedOut: true });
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
    // The reading it was made from is not changed under anyone's feet.
    expect(before.clickIds).not.toEqual({});
    expect(before.optedOut).toBe(false);
  });

  test('so nothing of theirs goes to Stripe, the paid order is reported to nobody, and no browser is handed it', () => {
    const ctx = withBrowserChoice(traveller(), { optedOut: true });
    const metadata = checkoutMetadata('BB-261223-EUROPE', ctx, 'pickup');
    expect(metadata.ads_opt_out).toBe('1');
    for (const key of ID_KEYS) expect(metadata, key).not.toHaveProperty(key);
    const written = JSON.stringify(metadata);
    for (const id of THEIR_IDS) expect(written, id).not.toContain(id);
    expect(metadata).toMatchObject({ order_number: 'BB-261223-EUROPE', utm_campaign: 'winter-sale', fulfillment: 'pickup' });

    expect(purchaseSkipReason({ livemode: true, metadata })).toBe('opted_out');
    const anyBrowser: Asker = { live: true, optedOut: false, internal: false };
    expect(orderForBrowser(metadata, PAID_AT, anyBrowser, NOW)).toBe(false);
    expect(adsContactAllowed({ metadata }, PAID_AT, NOW)).toBe(false);
  });

  test('the row saved next to the checkout holds none of their ids, and they are not in the step counts', () => {
    const ctx = withBrowserChoice(traveller(), { optedOut: true });
    const row = contextRowFrom('checkout', 'BB-261223-EUROPE', ctx, { eventId: 'checkout-0f8fad5b-d9cb-469f-a165-70867728950e', valueCents: 59900 });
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
