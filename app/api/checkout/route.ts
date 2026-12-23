import { after, NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import https from 'https';
import { resolveLineItem } from '@/data/products';
import { recordContext } from '@/lib/marketing-db';
import { checkoutTracking, untrackedCheckout, type CheckoutTracking } from '@/lib/order-tracking';
import { getClientIp, rateLimit } from '@/lib/rate-limit';
import { contextRow, requestContext, type RequestContext } from '@/lib/request-context';
import { isEventId, sendShopEvent } from '@/lib/shop-events';
import { saveShopStep } from '@/lib/shop-record';

export const runtime = 'nodejs';

const stripeAgent = new https.Agent({ keepAlive: false });

interface CheckoutItemInput {
  productId: string;
  size: string;
  quantity: number;
}

// How the order reaches the customer. Only the Studio Go page sends this
// today; the regular cart leaves it unset and always ships.
type Fulfillment = 'pickup' | 'delivery';

/** The limiter asks the database, which may be asleep. A shopper on the way to pay never waits on it for longer than this. */
const LIMIT_WAIT_MS = 2000;

/** False once this address has opened too many checkouts in a short time. A limiter that is slow or down lets everyone through. */
async function underLimit(ip: string): Promise<{ allowed: boolean; resetSec: number }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const decision = await Promise.race([
      rateLimit('checkout', ip),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), LIMIT_WAIT_MS);
      }),
    ]);
    return decision ?? { allowed: true, resetSec: 0 };
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(req: NextRequest) {
  // Only our own pages may open a payment. A browser says where a request came
  // from in this header; one that names another site is turned away before
  // anything is read. An older browser that does not send it is let through.
  const fetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin') {
    return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  }
  if (!process.env.STRIPE_SECRET_KEY) {
    return NextResponse.json({ error: 'Stripe key not configured' }, { status: 500 });
  }
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
    httpAgent: stripeAgent,
  });
  try {
    const body = ((await req.json()) ?? {}) as {
      items?: CheckoutItemInput[];
      email?: string;
      fulfillment?: string;
      attribution?: unknown;
      eventId?: unknown;
      /** The page's word that it told its visitor sharing is off (lib/track.ts). Read by requestContext, nowhere else. */
      optedOut?: unknown;
    };
    const { items, email, fulfillment: rawFulfillment, eventId } = body;

    if (rawFulfillment !== undefined && rawFulfillment !== 'pickup' && rawFulfillment !== 'delivery') {
      return NextResponse.json({ error: 'Invalid fulfillment option' }, { status: 400 });
    }
    const fulfillment = rawFulfillment as Fulfillment | undefined;

    if (!Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: 'Cart is empty' }, { status: 400 });
    }

    const origin = req.nextUrl.origin;

    // Resolve every line against server-trusted data. Price, name, and image
    // come from data/products.ts — never from the request body — so a tampered
    // request cannot change what the customer is charged.
    const resolved = items.map((item) =>
      resolveLineItem({
        productId: item?.productId,
        size: item?.size,
        quantity: item?.quantity,
      })
    );

    if (resolved.some((r) => r === null)) {
      return NextResponse.json(
        { error: 'One or more items are invalid or unavailable' },
        { status: 400 }
      );
    }

    const line_items = resolved.map((item) => ({
      price_data: {
        currency: 'usd',
        unit_amount: Math.round(item!.price * 100),
        // Tax is added on top of the listed price, not carved out of it.
        tax_behavior: 'exclusive' as const,
        product_data: {
          name: item!.name,
          // Lets a paid order name the exact product to Google and Meta, with
          // its maker, its line and the regular price it was marked down from.
          metadata: {
            product_id: item!.productId,
            product_name: item!.productName,
            size: item!.size,
            brand: item!.brand,
            category: item!.category,
            ...(item!.discount
              ? { regular_price: String(Math.round((item!.price + item!.discount) * 100) / 100) }
              : {}),
          },
          ...(item!.image && origin.startsWith('https')
            ? { images: [new URL(item!.image, origin).href] }
            : {}),
        },
      },
      quantity: item!.quantity,
    }));

    // Every press of the button opens a session at Stripe, so a script cannot
    // be left to press it without end. Checked before Stripe is called.
    const limit = await underLimit(getClientIp(req));
    if (!limit.allowed) {
      return NextResponse.json(
        { error: 'Too many tries in a short time. Please wait a few minutes and try again.' },
        { status: 429, headers: limit.resetSec > 0 ? { 'Retry-After': String(limit.resetSec) } : undefined }
      );
    }

    // Which visitor and ad this checkout came from, kept on the order itself.
    let ctx: RequestContext | undefined;
    let tracking: CheckoutTracking;
    try {
      // The whole of what the page sent is handed over. With it goes the
      // page's own word that the visitor is opted out, which the request does
      // not always show (a European clock on a connection from elsewhere). It
      // is read there by the same rule as for a booking or a signup. From here
      // on that visitor has no ids to store and is never reported.
      ctx = requestContext(req, body);
      tracking = checkoutTracking(ctx, fulfillment);
    } catch (err) {
      // Reading the visitor must never cost a sale. The order goes through, and
      // is kept out of what Google and Meta are told.
      console.error('[checkout] visitor not read, so this order will not be reported', err);
      ctx = undefined;
      tracking = untrackedCheckout(fulfillment);
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      client_reference_id: tracking.orderNumber,
      metadata: tracking.metadata,
      // Requires Stripe Tax to be activated in the Dashboard (Settings → Tax),
      // with an origin address and state registrations — session creation
      // fails otherwise.
      automatic_tax: { enabled: true },
      customer_email: email || undefined,
      line_items,
      // Store pickup needs no shipping address; everything else ships.
      ...(fulfillment === 'pickup'
        ? {}
        : { shipping_address_collection: { allowed_countries: ['US' as const] } }),
      ...(fulfillment
        ? {
            custom_text: {
              submit: {
                message:
                  fulfillment === 'pickup'
                    ? 'Store pickup at 665 W North Ave, Elmhurst. Ready in 72 hours. We will contact you to set a time.'
                    : 'Delivered to your door within 96 hours. We will contact you to set a delivery window.',
              },
            },
          }
        : {}),
      phone_number_collection: {
        enabled: true,
      },
      allow_promotion_codes: true,
      // {CHECKOUT_SESSION_ID} is filled in by Stripe; the success page hands it
      // to /api/checkout/confirm, which emails the order to the team.
      success_url: fulfillment
        ? `${origin}/checkout/success?fulfillment=${fulfillment}&session_id={CHECKOUT_SESSION_ID}`
        : `${origin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      // The Studio Go page is the only caller that sets fulfillment; send
      // shoppers who back out there instead of to the cart.
      cancel_url: fulfillment
        ? `${origin}/studio-go?checkout=cancelled`
        : `${origin}/checkout/cancel`,
    });

    // All after the reply, so counting never slows the trip to payment.
    if (ctx) {
      const visitor = ctx;
      const lines = resolved.map((item) => item!);
      const sharedId = isEventId(eventId) ? eventId : undefined;
      after(() =>
        Promise.all([
          // Where this checkout came from, kept under its order number for the
          // reports. Written by the live site under its real name only.
          visitor.live
            ? recordContext(
                contextRow('checkout', tracking.orderNumber, visitor, {
                  eventId: sharedId,
                  valueCents: lines.reduce((sum, i) => sum + Math.round(i.price * 100) * i.quantity, 0),
                })
              )
            : undefined,
          saveShopStep({
            eventId: `checkout-${tracking.orderNumber}`,
            event: 'checkout',
            items: lines,
            orderNumber: tracking.orderNumber,
            ctx: visitor,
          }),
          // Meta's server copy of the step, under the id the pixel used.
          sharedId
            ? sendShopEvent({
                name: 'InitiateCheckout',
                eventId: sharedId,
                items: lines,
                ctx: visitor,
                email: typeof email === 'string' ? email : undefined,
              })
            : undefined,
        ])
      );
    }

    return NextResponse.json({ url: session.url });
  } catch (error) {
    console.error('Stripe checkout error:', error);
    return NextResponse.json(
      { error: 'Failed to create checkout session' },
      { status: 500 }
    );
  }
}
