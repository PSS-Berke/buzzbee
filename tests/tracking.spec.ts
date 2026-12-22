import { createHash } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { gaPurchaseParams, gaRefundParams, metaItemsData, type TrackedOrder } from '../lib/event-shapes';
import { googleContact, metaContact, newOrderNumber } from '../lib/order-events';

/**
 * Walks a shopper from a product to a paid order in a real browser and checks
 * every event Google and Meta would get. Nothing is sent anywhere: off
 * mybusby.com the site writes each event to the console (lib/track.ts), the tag
 * scripts are blocked, and Stripe is replaced by a canned paid order.
 *
 * Run with: npm run build && npm run test:tracking
 */

type Sent = { to: string; name: string; params: Record<string, unknown> };

const ORDER: TrackedOrder = {
  id: 'BB-261222-7KQ2MX',
  value: 599,
  tax: 59.9,
  shipping: 0,
  currency: 'USD',
  fulfillment: 'pickup',
  items: [{ id: 'offer-grab-and-go', name: 'Studio Go', variant: 'Queen', price: 599, quantity: 1 }],
};

async function watch(page: Page): Promise<Sent[]> {
  const sent: Sent[] = [];
  page.on('console', (msg) => {
    const m = /^\[tracking preview\] (\w+) (\w+) (.*)$/.exec(msg.text());
    if (m) sent.push({ to: m[1], name: m[2], params: JSON.parse(m[3]) });
  });
  await page.route(/googletagmanager\.com|google-analytics\.com|facebook\.(com|net)|vercel-scripts/, (r) => r.abort());
  return sent;
}

const names = (sent: Sent[]) => sent.map((e) => `${e.to}:${e.name}`);
const find = (sent: Sent[], name: string) => sent.find((e) => `${e.to}:${e.name}` === name)!;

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

  // The ad this visitor clicked.
  await page.goto('/products/dream?utm_source=instagram&utm_medium=paid&utm_campaign=buy&fbclid=AbC123');
  await expect.poll(() => names(sent)).toEqual(['google:view_item', 'meta:ViewContent']);

  await page.getByRole('button', { name: 'Add to Cart' }).click();
  await expect.poll(() => names(sent).slice(2)).toEqual(['google:add_to_cart', 'meta:AddToCart']);
  const added = find(sent, 'google:add_to_cart').params as { value: number; items: { item_id: string }[] };
  expect(added.value).toBeGreaterThan(0);
  expect(find(sent, 'meta:AddToCart').params).toMatchObject({
    value: added.value,
    currency: 'USD',
    content_type: 'product',
    content_ids: [added.items[0].item_id],
  });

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

  await expect.poll(() => names(sent)).toContain('meta:Purchase');
  expect(find(sent, 'google:purchase').params).toEqual(gaPurchaseParams(ORDER));
  expect(find(sent, 'meta:Purchase').params).toMatchObject({
    eventID: 'purchase-BB-261222-7KQ2MX',
    value: 599,
    currency: 'USD',
    order_id: 'BB-261222-7KQ2MX',
  });

  // Reopening the page is not another sale.
  const confirmed = page.waitForResponse('**/api/checkout/confirm');
  await page.reload();
  await confirmed;
  await page.waitForTimeout(500);
  const all = names(sent);
  for (const step of ['begin_checkout', 'purchase', 'add_to_cart', 'view_cart']) {
    expect(all.filter((n) => n === `google:${step}`), step).toHaveLength(1);
  }
});

test('Studio Go buy box reports the view and the checkout', async ({ page }) => {
  const sent = await watch(page);
  await page.route('**/api/checkout', (r) => r.fulfill({ json: { url: '/studio-go?checkout=cancelled' } }));
  await page.goto('/studio-go');
  await expect.poll(() => names(sent)).toEqual(['google:view_item', 'meta:ViewContent']);
  await page.getByRole('button', { name: /Buy now for/ }).click();
  await expect.poll(() => names(sent)).toContain('meta:InitiateCheckout');
  expect(find(sent, 'google:begin_checkout').params).toMatchObject({ fulfillment: 'pickup', currency: 'USD' });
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
