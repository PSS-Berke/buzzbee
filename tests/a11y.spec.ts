import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { withGpc } from './helpers';

/**
 * Automated WCAG 2.1 A/AA scan (axe-core) over the public routes plus the
 * interactive dialog states. Fails on critical/serious violations only —
 * moderate/minor findings are surfaced during manual review cadences
 * (see ADA-REMEDIATION-PLAN.md, Phase 5).
 *
 * Run with: npm run build && npm run test:a11y
 */

const ROUTES = [
  '/',
  '/shop/mattresses',
  '/shop/sleep-accessories',
  '/shop-by-feel',
  '/studio',
  '/products',
  '/products/dream',
  '/products/studio-hybrid',
  '/compare',
  '/quiz',
  '/cart',
  '/checkout',
  '/appointment',
  '/appointment/confirmed?date=2026-07-24&slot=14:30',
  '/faq',
  '/about',
  '/locations',
  '/locations/elmhurst',
  '/press',
  '/sleep-guide',
  '/warranty',
  '/terms',
  '/privacy-policy',
  '/privacy-choices',
];

const SEVERE_IMPACTS = new Set(['critical', 'serious']);

async function severeViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  return results.violations.filter((v) => SEVERE_IMPACTS.has(v.impact ?? ''));
}

function report(violations: Awaited<ReturnType<typeof severeViolations>>) {
  return JSON.stringify(
    violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.slice(0, 5).map((n) => n.html),
    })),
    null,
    2
  );
}

for (const route of ROUTES) {
  test(`axe: ${route}`, async ({ page }) => {
    await page.goto(route);
    const violations = await severeViolations(page);
    expect(violations, report(violations)).toEqual([]);
  });
}

test('axe: appointment pop-up open', async ({ page }) => {
  // No entrance animation, so axe measures final colors rather than a dialog
  // that's still fading in.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  await page.goto('/');
  const dialog = page.getByRole('dialog', { name: /book a sleep guide/i });
  // Retried because the delay only starts counting once the page has hydrated.
  await expect(async () => {
    await page.clock.fastForward(60_000);
    await expect(dialog).toBeVisible({ timeout: 1_000 });
  }).toPass();
  const violations = await severeViolations(page);
  expect(violations, report(violations)).toEqual([]);
});

// Slides that aren't showing are inert, so the plain "/" scan only covers the first.
for (const slide of ['Studio 12', 'Busby Dream']) {
  test(`axe: home hero slide "${slide}"`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    const tab = page.getByRole('button', { name: slide, exact: true });
    await expect(async () => {
      await tab.click();
      await expect(tab).toHaveAttribute('aria-current', 'true', { timeout: 1_000 });
    }).toPass();
    const violations = await severeViolations(page);
    expect(violations, report(violations)).toEqual([]);
  });
}

test('axe: cart drawer open', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /shopping cart/i }).first().click();
  await page.getByRole('dialog', { name: /your cart/i }).waitFor();
  const violations = await severeViolations(page);
  expect(violations, report(violations)).toEqual([]);
});

// The privacy dialog is not the same for everyone. For a visitor whose sharing
// is already off for a reason the switch cannot change, the switch is locked
// and a line under it says why. On a phone the dialog takes most of the screen.
// Each of those is scanned, not only the one an ordinary visitor sees on a desk.
const PRIVACY_DIALOG_VISITORS: Array<{ who: string; says: string; prepare?: (context: BrowserContext) => Promise<void> }> = [
  { who: 'an ordinary visitor', says: '' },
  { who: 'a visitor with Global Privacy Control', says: "Your browser's Global Privacy Control is on", prepare: withGpc },
  {
    who: 'a browser that keeps no cookies',
    says: 'Off: this browser keeps no cookies',
    // What "Block all cookies" does to a page: nothing to read, and what is written is dropped.
    prepare: async (context) => {
      await context.addInitScript(() => {
        Object.defineProperty(Document.prototype, 'cookie', { configurable: true, get: () => '', set: () => {} });
      });
    },
  },
];

for (const { who, says, prepare } of PRIVACY_DIALOG_VISITORS) {
  for (const screen of ['a desk', 'a phone'] as const) {
    test(`axe: privacy choices dialog open, ${who}, on ${screen}`, async ({ page, context }) => {
      await prepare?.(context);
      if (screen === 'a phone') await page.setViewportSize({ width: 390, height: 844 });
      await page.goto('/');
      // With Global Privacy Control the footer line says so after the same first words.
      const link = page.getByRole('contentinfo').getByRole('button', { name: /^Your privacy choices/ });
      const dialog = page.getByRole('dialog', { name: 'Your privacy choices' });
      // Retried because the button only works once the page has hydrated.
      await expect(async () => {
        await link.click();
        await expect(dialog).toBeVisible({ timeout: 1_000 });
      }).toPass();
      // The scan must look at the dialog this visitor gets, reason and all.
      await expect(dialog.getByRole('status')).toHaveText(says);
      await expect(dialog.getByRole('switch')).toHaveAttribute('aria-checked', says ? 'false' : 'true');
      const violations = await severeViolations(page);
      expect(violations, report(violations)).toEqual([]);
    });
  }
}

test('axe: PDP image lightbox open', async ({ page }) => {
  await page.goto('/products/dream');
  const zoom = page.getByRole('button', { name: /view larger image/i });
  test.skip((await zoom.count()) === 0, 'Product has no gallery images yet');
  await zoom.click();
  await page.getByRole('dialog').waitFor();
  const violations = await severeViolations(page);
  expect(violations, report(violations)).toEqual([]);
});

test('axe: mobile menu open', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('navigation', { name: 'Mobile' }).waitFor();
  const violations = await severeViolations(page);
  expect(violations, report(violations)).toEqual([]);
});
