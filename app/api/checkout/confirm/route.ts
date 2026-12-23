import { after, NextRequest, NextResponse } from 'next/server';
import { gaConfigured } from '@/lib/ga-server';
import { openOrder } from '@/lib/order-alert';
import { orderForBrowser, serverOwnsPurchase, type Asker } from '@/lib/order-shapes';
import { markedDoNotReport } from '@/lib/order-tracking';
import { getClientIp, underLimit } from '@/lib/rate-limit';
import { retryAfter } from '@/lib/rate-limit-steps';
import { isProduction, requestContext } from '@/lib/request-context';

export const runtime = 'nodejs';

// The server's own count of the order can take a while when Google, Meta or the
// database is slow: about half a minute at the very worst. This lets the work
// finish instead of being cut off at the host's short default. It is a ceiling,
// not a wait: the customer's page is answered long before.
export const maxDuration = 60;

/**
 * How long the customer's page waits for the email, the server's count and the
 * save before it is answered anyway. Nearly always they are done well inside
 * this. When they are not, they carry on behind the reply, and the page counts
 * its own copy now: a buyer who closes the tab ten seconds in is still counted
 * by the browser, and Google Ads only ever hears of the sale from the browser.
 */
const BROWSER_WAIT_MS = 3000;

/** The browser asking, or undefined when it cannot be read. Never throws. */
function askerOf(req: NextRequest): Asker | undefined {
  try {
    const ctx = requestContext(req);
    return { live: ctx.live, optedOut: ctx.optedOut, internal: ctx.internal, gaClientId: ctx.ga.clientId };
  } catch (err) {
    console.error('[order-alert] asking browser not read', err instanceof Error ? err.name : 'error');
    return undefined;
  }
}

// Called by /checkout/success with the Checkout Session id Stripe put in the
// redirect. Emails the team, counts the sale from the server, and hands the page
// the order so it can count the browser's copy. Only a real, paid session in our
// Stripe account does anything, and repeat calls for the same session are
// deduplicated, so this is safe to leave public.
//
// Every id of the right shape, real or made up, is a question to Stripe under
// the site's own key. So one address may ask thirty times in ten minutes, and
// is then turned away before Stripe is asked. A real buyer is never hurt by
// that: the page counts nothing when it is handed no order, and the Stripe
// webhook and the nightly check finish the order all the same.
//
// The order is handed back only when this browser's copy is wanted
// (lib/order-shapes.ts `orderForBrowser`): in the first 24 hours after payment,
// to the browser that opened the checkout where that can be told, and never for
// an order from a buyer who opted out or has since asked to be forgotten, or
// from a staff browser. The page's address stays in browser history and can be
// passed on; opened days later or in another browser it would otherwise count
// the sale again as a new visitor. Everyone else gets a bare "done".
//
// With the order goes `purchaseSent: true` when the server's own copy is the
// one Google Analytics should get (lib/order-shapes.ts `serverOwnsPurchase`):
// the checkout noted no Google Analytics id, so the server reports the order
// under a stand-in id, and the page's copy under the browser's own id would be
// a second sale to Google. The page then leaves that one event out and sends
// the rest as usual.
//
// The reply never holds the customer's name, email, phone or street in readable
// form. In the first hour it can carry them hashed for Google Ads, with city,
// state and ZIP as Google asks for them (lib/order-tracking.ts
// `googleAdsPurchase`), and never for an order that is not handed back.
export async function POST(req: NextRequest) {
  let sessionId: unknown;
  try {
    ({ sessionId } = (await req.json()) ?? {});
  } catch {
    return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  }
  if (typeof sessionId !== 'string' || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
    return NextResponse.json({ error: 'Invalid session' }, { status: 400 });
  }
  // Before Stripe is asked. A limiter that is slow or down lets everyone through.
  const limit = await underLimit('confirm', getClientIp(req));
  if (!limit.allowed) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429, headers: retryAfter(limit) });
  }
  try {
    const opened = await openOrder(sessionId);
    if (opened.status === 'unpaid') return NextResponse.json({ ok: true, result: 'unpaid' });

    // Keeps this request alive until the email, the count and the save are
    // done, however early the reply below goes out.
    let carriesOn = true;
    try {
      after(opened.finished);
    } catch {
      // Nowhere to carry on behind the reply, so the reply waits for all of it.
      carriesOn = false;
    }
    // Has the buyer asked to be forgotten since? Asked while the rest is under
    // way, so it does not add to the wait. It stays null when the database has
    // not said by the time the page is answered.
    let marked: boolean | null = null;
    const markerRead = markedDoNotReport(opened.order.id).then((answer) => {
      marked = answer;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([opened.finished, markerRead]),
      new Promise<void>((resolve) => {
        if (carriesOn) timer = setTimeout(resolve, BROWSER_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);

    // The order is emailed, counted by the server and saved whoever asks. It is
    // only the browser's copy that is not always wanted.
    if (!orderForBrowser(opened.notes, opened.paidAt, askerOf(req), marked)) {
      return NextResponse.json({ ok: true, result: 'done' });
    }
    const { livemode, order, ads } = opened;
    const purchaseSent = serverOwnsPurchase(opened.notes, livemode, { production: isProduction(), gaReady: gaConfigured() });
    return NextResponse.json({ ok: true, result: 'done', livemode, order, ads, ...(purchaseSent ? { purchaseSent: true } : {}) });
  } catch (err) {
    console.error('[order-alert] confirm failed', sessionId, err);
    return NextResponse.json({ error: 'Could not confirm order' }, { status: 500 });
  }
}
