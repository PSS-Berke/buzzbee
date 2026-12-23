import AxeBuilder from '@axe-core/playwright';
import type { Locator } from '@playwright/test';
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';

/**
 * Shared set-up for every tracking test.
 *
 * Import `test` and `expect` from here, not from '@playwright/test'. This `test`
 * seals every browser window a test opens, before the test can use it:
 *
 * - Nothing leaves the machine. A request to any host other than the local
 *   server is cut off, so no test can ever reach Google, Meta, Stripe or the
 *   real mybusby.com, even one that runs the site in "live" mode.
 * - Nothing is saved or emailed. A form post to /api/reserve, /api/subscribe,
 *   /api/checkout or /api/privacy gets a canned, harmless answer instead of
 *   reaching the server (which would need a database and would send email).
 *
 * That covers the `page` and `context` a test is handed, and also any it makes
 * for itself with `browser.newContext()` or `browser.newPage()`, for example to
 * play a second visitor or a visitor in another time zone. A spec cannot forget
 * the seal, because it does not have to ask for it.
 *
 * A test that needs a different answer registers its own with `page.route(...)`
 * or `context.route(...)` as usual. Its handler runs first: Playwright asks the
 * newest handler before an older one, and a page's before its context's.
 *
 * What is NOT sealed: calls made without a browser, through the `request`
 * fixture, `page.request` or `context.request`. They go straight from the test
 * to the address given and reach the real route there. Send them to LOCAL only,
 * never to LIVE: outside the browser that name is the real website.
 *
 * A second lock sits under this one. playwright.config.ts starts the browser so
 * that it cannot look up any outside name at all, whatever a spec does. A
 * redirect relies on that second lock: the seal sees the first request only,
 * not the address a 302 answer points to. To test a redirect, read its status
 * and Location header without following it.
 */

/** The port the site is served on for this run. Set PW_PORT so two runs on one machine never share a server. */
export const PORT = Number(process.env.PW_PORT ?? 3000);

/** The site as a preview or local run sees it: events are printed, never sent. */
export const LOCAL = `http://localhost:${PORT}`;

/**
 * The same local server reached under the live site's name (playwright.config.ts
 * points www.mybusby.com at this machine), so the site behaves as it does in
 * production: `await page.goto(LIVE + '/cart')`.
 */
export const LIVE = `http://www.mybusby.com:${PORT}`;

/**
 * The made-up admin name and password the test server runs with (set in
 * playwright.config.ts). A spec that opens an admin screen starts with
 * `test.use({ httpCredentials: ADMIN })`.
 */
export const ADMIN = {
  username: process.env.ADMIN_USER ?? '',
  password: process.env.ADMIN_PASSWORD ?? '',
};

/**
 * Resolves once the page's own code is running (Next adds this element when it
 * starts). Wait for it before pressing anything whose handler React attaches:
 * a press that lands earlier is simply lost.
 */
export const hydrated = (page: Page) => page.locator('next-route-announcer').waitFor({ state: 'attached' });

const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const LIVE_NAMES = new Set(['www.mybusby.com', 'mybusby.com']);

/** True only for the local test server, under either of its names. */
function isOurServer(requestUrl: string): boolean {
  try {
    const url = new URL(requestUrl);
    if (LOOPBACK.has(url.hostname)) return true;
    // The live names count only on the test port. Without that, a run started
    // with the wrong settings would send its test traffic to the real site.
    return LIVE_NAMES.has(url.hostname) && url.port === String(PORT);
  } catch {
    return false;
  }
}

/** What each form post gets when a test has not said otherwise: the answer for "received, nothing to count". */
const CANNED_POSTS: Record<string, { status: number; json?: unknown }> = {
  '/api/reserve': { status: 200, json: { ok: true } },
  '/api/subscribe': { status: 200, json: { ok: true, inserted: false } },
  '/api/checkout': { status: 200, json: { ok: false, error: 'Checkout is switched off in tests.' } },
  '/api/privacy': { status: 204 },
};

/** Contexts already sealed, so sealing one twice does not stack a second handler. */
const sealed = new WeakSet<BrowserContext>();

/**
 * Seal one browser context: outside requests are cut off and the form posts get
 * their canned answers. `test` below does this for every context by itself. Call
 * it by hand only for a context made some other way, such as a persistent one.
 */
export async function seal(context: BrowserContext): Promise<void> {
  if (sealed.has(context)) return;
  sealed.add(context);
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (!isOurServer(request.url())) return route.abort();
    const canned = request.method() === 'POST' ? CANNED_POSTS[new URL(request.url()).pathname] : undefined;
    if (!canned) return route.continue();
    if (canned.json === undefined) return route.fulfill({ status: canned.status });
    return route.fulfill({ status: canned.status, json: canned.json });
  });
}

export const test = base.extend({
  // One browser serves every test in a worker. Its `newContext` is wrapped here,
  // so a context is sealed before the test that asked for it ever sees it. That
  // catches the `context` and `page` Playwright hands out, `browser.newPage()`,
  // and any context a spec opens for itself.
  browser: [
    async ({ browser }, use) => {
      const open = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        const context = await open(options);
        await seal(context);
        return context;
      };
      await use(browser);
      browser.newContext = open;
    },
    { scope: 'worker' },
  ],
  // Playwright can also hand out a context it kept from an earlier test, which
  // does not come through `newContext`. Sealing here covers that case too.
  context: [
    async ({ context }, use) => {
      await seal(context);
      await use(context);
    },
    { scope: 'test' },
  ],
});

export { expect };

/** One event the site would have sent: `to` is "google", "meta" or "skipped". */
export type Sent = { to: string; name: string; params: Record<string, unknown> };

/**
 * Collects every event the page reports. Off the live site, and whenever tags
 * are off, each event is written to the console as
 * `[tracking preview] <dest> <name> <json>` (lib/track.ts, lib/tracker.ts); this reads
 * those lines.
 * Call it before the first `page.goto`.
 */
export async function watch(page: Page): Promise<Sent[]> {
  const sent: Sent[] = [];
  page.on('console', (msg) => {
    const m = /^\[tracking preview\] (\w+) (\w+) (.*)$/.exec(msg.text());
    if (m) sent.push({ to: m[1], name: m[2], params: JSON.parse(m[3]) });
  });
  return sent;
}

/** Every event as "dest:name", in the order sent. */
export const names = (sent: Sent[]) => sent.map((e) => `${e.to}:${e.name}`);

/** The first event called "dest:name", e.g. `find(sent, 'google:purchase')`. */
export const find = (sent: Sent[], name: string) => sent.find((e) => `${e.to}:${e.name}` === name)!;

/** The shopping steps (lib/track.ts), as Google and Meta name them. */
export const SHOP_STEPS: ReadonlySet<string> = new Set([
  'view_item',
  'add_to_cart',
  'remove_from_cart',
  'view_cart',
  'begin_checkout',
  'purchase',
  'conversion',
  'ViewContent',
  'AddToCart',
  'InitiateCheckout',
  'Purchase',
]);

/**
 * Only the shopping steps sent to Google and Meta, as "dest:name" in order.
 * For tests that check the exact sequence of a purchase: other events on the
 * same page (a button click, a video) must not break them.
 */
export const shopNames = (sent: Sent[]) =>
  names(sent.filter((e) => (e.to === 'google' || e.to === 'meta') && SHOP_STEPS.has(e.name)));

/**
 * Make this browser one that sends Global Privacy Control, the way Firefox,
 * Brave and DuckDuckGo do: the page sees `navigator.globalPrivacyControl` and
 * the server sees the `Sec-GPC: 1` header. Call it before the first `page.goto`.
 */
export async function withGpc(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true, configurable: true });
  });
  await context.setExtraHTTPHeaders({ 'Sec-GPC': '1' });
}

// ── Admin screens: scans and button presses ─────────────────────────────────

const SEVERE = new Set(['critical', 'serious']);

/**
 * The accessibility scan of tests/a11y.spec.ts, for a page that is already
 * open: fails on any critical or serious finding. Give the page's title and
 * that is checked as well.
 *
 * Use this for every scan of an admin screen, not a scan of your own. After a
 * button that runs on the server (a Server Action), Next fetches the page again
 * and draws it from the answer: whenever the press saved something or led to
 * another address, and today after every press, because proxy.ts renews the
 * staff cookie on the press itself and Next reads a cookie set there as
 * "something changed". The title is the last part of that answer to arrive.
 * If the page is drawn before it does, the old <title> is already out and the
 * new one is held back for about a third of a second, and for that long the
 * page has no <title> at all. A scan that lands in the gap reports
 * "document-title" for a page no visitor ever sees.
 *
 * So the scan waits for the title first, and when a missing title is the ONLY
 * thing it found, it looks again. Anything else it finds fails at once, and a
 * title that stays away fails too.
 */
export async function expectNoSevereViolations(page: Page, title?: string | RegExp): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await expect(page).toHaveTitle(title ?? /\S/);
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    const severe = results.violations.filter((v) => SEVERE.has(v.impact ?? ''));
    const titleBlinked = severe.length > 0 && severe.every((v) => v.id === 'document-title');
    if (titleBlinked && attempt < 5) continue;
    const report = severe.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.slice(0, 5).map((n) => n.html) }));
    expect(severe, JSON.stringify(report, null, 2)).toEqual([]);
    return;
  }
}

/**
 * Press a button that runs on the server (a Server Action), and come back once
 * the server has started to answer. What the page shows next is then the
 * answer, not the moment before it; each test goes on to wait for what it
 * expects to see.
 *
 * It does not wait for the answer to END. The server streams it, and one
 * browser build (the one the tests run in on GitHub) never reports such an
 * answer as finished, so waiting for that hung every one of these tests there.
 *
 * Use this for every such press on an admin screen. It knows the press by its
 * post: sent by the page's own code it names the action in a header, and sent
 * as a plain form, with scripts switched off, it is the page's own way to the
 * next address.
 */
export async function pressAndWait(page: Page, button: Locator): Promise<void> {
  const answer = page.waitForResponse((r) => {
    const request = r.request();
    return request.method() === 'POST' && (request.headers()['next-action'] !== undefined || request.isNavigationRequest());
  });
  await button.click();
  await answer;
}
