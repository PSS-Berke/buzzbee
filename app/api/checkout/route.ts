import { after, NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import https from 'https';
import { resolveLineItem } from '@/data/products';
import { sanitizeAttribution } from '@/lib/attribution';
import { checkoutTracking } from '@/lib/order-tracking';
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

export async function POST(req: NextRequest) {
  if (!process.env.STRIPE_SECRET_KEY) {
    return NextResponse.json({ error: 'Stripe key not configured' }, { status: 500 });
  }
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
    httpAgent: stripeAgent,
  });
  try {
    const {
      items,
      email,
      fulfillment: rawFulfillment,
      attribution,
      eventId,
    } = (await req.json()) as {
      items?: CheckoutItemInput[];
      email?: string;
      fulfillment?: string;
      attribution?: unknown;
      eventId?: unknown;
    };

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
          // Lets a paid order name the exact product to Google and Meta.
          metadata: { product_id: item!.productId, product_name: item!.productName, size: item!.size },
          ...(item!.image && origin.startsWith('https')
            ? { images: [new URL(item!.image, origin).href] }
            : {}),
        },
      },
      quantity: item!.quantity,
    }));

    // Which visitor and ad this checkout came from, kept on the order itself.
    const cameFrom = sanitizeAttribution(attribution);
    const tracking = checkoutTracking(req, cameFrom);

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      client_reference_id: tracking.orderNumber,
      metadata: { ...tracking.metadata, ...(fulfillment ? { fulfillment } : {}) },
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

    // Both after the reply, so counting never slows the trip to payment.
    after(() =>
      saveShopStep({
        eventId: `checkout-${tracking.orderNumber}`,
        event: 'checkout',
        items: resolved.map((item) => item!),
        orderNumber: tracking.orderNumber,
        attribution: cameFrom,
      })
    );
    if (isEventId(eventId)) {
      after(() =>
        sendShopEvent({
          name: 'InitiateCheckout',
          eventId,
          items: resolved.map((item) => item!),
          visitor: tracking.visitor,
          email,
          sourceUrl: req.headers.get('referer') ?? origin,
        })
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
