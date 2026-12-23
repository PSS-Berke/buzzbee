import { after, NextRequest, NextResponse } from 'next/server';
import { openOrder } from '@/lib/order-alert';
import { orderForBrowser, type Asker } from '@/lib/order-shapes';
import { requestContext } from '@/lib/request-context';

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
// The order is handed back only when this browser's copy is wanted
// (lib/order-shapes.ts `orderForBrowser`): in the first 24 hours after payment,
// to the browser that opened the checkout where that can be told, and never for
// an order from a buyer who opted out or from a staff browser. The page's
// address stays in browser history and can be passed on; opened days later or
// in another browser it would otherwise count the sale again as a new visitor.
// Everyone else gets a bare "done".
//
// The reply never holds the customer's name, email, phone or street in readable
// form. In the first hour it can carry them hashed for Google Ads, with city,
// state and ZIP as Google asks for them (lib/order-tracking.ts
// `googleAdsPurchase`), and never for a buyer who opted out or a staff order.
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      opened.finished,
      new Promise<void>((resolve) => {
        if (carriesOn) timer = setTimeout(resolve, BROWSER_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);

    // The order is emailed, counted by the server and saved whoever asks. It is
    // only the browser's copy that is not always wanted.
    if (!orderForBrowser(opened.notes, opened.paidAt, askerOf(req))) {
      return NextResponse.json({ ok: true, result: 'done' });
    }
    const { livemode, order, ads } = opened;
    return NextResponse.json({ ok: true, result: 'done', livemode, order, ads });
  } catch (err) {
    console.error('[order-alert] confirm failed', sessionId, err);
    return NextResponse.json({ error: 'Could not confirm order' }, { status: 500 });
  }
}
