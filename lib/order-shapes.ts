// What the server writes onto a Stripe checkout when it opens, and what it
// decides once that checkout is paid or refunded: which order is reported to
// Google and Meta, under which ids, and when the order counts as dealt with.
//
// Kept apart from lib/order-tracking.ts, which hands these functions the live
// senders and the live log of sends, so tests can run every decision with plain
// values and made-up senders: no network, no passwords, no Stripe.

import type Stripe from 'stripe';
import { itemFacts } from '../data/products';
import { describeAttribution } from './attribution';
import { gaPurchaseParams, gaRefundParams, metaItemsData, purchaseEventId, type TrackedOrder } from './event-shapes';
import { metaContact, type OrderContact } from './order-events';
// Types only, so nothing from the server-only modules is loaded here.
import type { RequestContext } from './request-context';
import type { SendKey, SendOutcome, SendResult } from './send-once';
import { syntheticClientId, type GaEventInput, type MetaEventInput } from './server-event-shapes';
import { SITE_URL } from './site';

const HOUR_MS = 60 * 60 * 1000;

// ── What a checkout carries to Stripe ───────────────────────────────────────

/** Stripe's limit on one metadata value. */
const METADATA_MAX = 500;
/** Stripe refuses a checkout that carries more than this many metadata keys. */
export const METADATA_MAX_KEYS = 50;

/** The part of lib/request-context.ts `RequestContext` a checkout keeps. */
export type CheckoutVisitor = Pick<
  RequestContext,
  'live' | 'internal' | 'optedOut' | 'ga' | 'meta' | 'clickIds' | 'attribution' | 'credited' | 'channel' | 'channelGroup'
>;

/**
 * Everything a paid order needs to find its way back to the ad that brought it,
 * as the notes Stripe keeps on the Checkout Session.
 *
 * Payment can finish hours later and with no browser present (the webhook, the
 * nightly check), so three things are frozen here, as they were when the buyer
 * pressed the button:
 * - `ads_opt_out`: the buyer said no to sharing with Google and Meta
 * - `bb_internal`: a staff browser
 * - `bb_not_live`: a preview or a local run, not the real site
 * Any one of them means the paid order is never reported. Each is only ever
 * written as "1", so an order opened before these notes existed still counts.
 *
 * For a buyer who opted out, none of their ids is written at all: no Google or
 * Meta browser id, no ad click id, no IP address and no browser name. Stripe
 * keeps these notes for as long as it keeps the payment.
 */
export function checkoutMetadata(
  orderNumber: string,
  ctx: CheckoutVisitor,
  fulfillment?: 'pickup' | 'delivery'
): Record<string, string> {
  const from = ctx.credited;
  // Checked here as well as where the request is read: this is the last step
  // before the ids leave for Stripe, where they cannot be taken back.
  const ids: Record<string, string | undefined> = ctx.optedOut
    ? {}
    : {
        ga_client_id: ctx.ga.clientId,
        ga_session_id: ctx.ga.sessionId,
        meta_fbp: ctx.meta.fbp,
        meta_fbc: ctx.meta.fbc,
        gclid: ctx.clickIds.gclid,
        gbraid: ctx.clickIds.gbraid,
        wbraid: ctx.clickIds.wbraid,
        msclkid: ctx.clickIds.msclkid,
        visitor_ip: ctx.meta.ip,
        visitor_browser: ctx.meta.userAgent?.slice(0, METADATA_MAX),
      };
  const candidates: Record<string, string | undefined> = {
    order_number: orderNumber,
    came_from: describeAttribution(ctx.attribution)?.oneLine.slice(0, METADATA_MAX),
    channel: ctx.channel,
    channel_group: ctx.channelGroup,
    utm_source: from?.utm_source,
    utm_medium: from?.utm_medium,
    utm_campaign: from?.utm_campaign,
    utm_content: from?.utm_content,
    ...ids,
    ads_opt_out: ctx.optedOut ? '1' : undefined,
    bb_internal: ctx.internal ? '1' : undefined,
    bb_not_live: ctx.live ? undefined : '1',
    fulfillment,
  };
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidates)) {
    // A cut-off id is worse than none: it would point at nobody.
    if (value && value.length <= METADATA_MAX) metadata[key] = value;
  }
  return metadata;
}

// ── A paid order, as Google and Meta are told about it ──────────────────────

const dollars = (cents: number | null | undefined) => (cents ?? 0) / 100;

/** Needs the session retrieved with `line_items.data.price.product` expanded. */
export function toTrackedOrder(session: Stripe.Checkout.Session): TrackedOrder {
  const paymentIntentId =
    typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  const discount = session.total_details?.amount_discount ?? 0;
  return {
    // Orders opened before order numbers existed fall back to Stripe's payment id.
    id: session.metadata?.order_number ?? paymentIntentId ?? session.id.slice(-24),
    value: dollars((session.amount_subtotal ?? 0) - discount),
    tax: dollars(session.total_details?.amount_tax),
    shipping: dollars(session.total_details?.amount_shipping),
    currency: (session.currency ?? 'usd').toUpperCase(),
    fulfillment: session.metadata?.fulfillment,
    items: (session.line_items?.data ?? []).map((li) => {
      const product = li.price?.product;
      const tags = product && typeof product === 'object' && !product.deleted ? product.metadata : undefined;
      const quantity = li.quantity ?? 1;
      const paid = Math.round((li.amount_subtotal - li.amount_discount) / quantity) / 100;
      // The maker and the line were noted on the product when the checkout
      // opened. An order opened before that is described from today's catalog.
      const known = tags?.product_id ? itemFacts(tags.product_id) : undefined;
      const brand = tags?.brand ?? known?.brand;
      const category = tags?.category ?? known?.category;
      // What the buyer saved on each one: the regular price noted at checkout
      // (else the price charged) less what was paid after any promo code.
      const regular = Number(tags?.regular_price);
      const full = Number.isFinite(regular) && regular > 0 ? regular : li.amount_subtotal / quantity / 100;
      const saved = Math.round((full - paid) * 100) / 100;
      return {
        id: tags?.product_id ?? li.description ?? 'unknown',
        name: tags?.product_name ?? li.description ?? 'Item',
        variant: tags?.size,
        price: paid,
        quantity,
        ...(brand ? { brand } : {}),
        ...(category ? { category } : {}),
        ...(saved > 0 ? { discount: saved } : {}),
      };
    }),
  };
}

export function contactOf(session: Stripe.Checkout.Session): OrderContact {
  const customer = session.customer_details;
  const ship = session.collected_information?.shipping_details;
  return {
    email: customer?.email,
    phone: customer?.phone,
    name: customer?.name ?? ship?.name,
    address: ship?.address ?? customer?.address,
  };
}

/** Why a paid order is not reported to Google or Meta. One word, as the log of sends stores it. */
export type PurchaseSkip = 'test_order' | 'not_live' | 'internal' | 'opted_out';

/**
 * The reason this order must not be reported, or undefined when it may be.
 * Read from the notes frozen on the checkout (see `checkoutMetadata`), because
 * whoever finishes the order later knows nothing about the buyer's browser.
 */
export function purchaseSkipReason(session: {
  livemode: boolean;
  metadata?: Record<string, string> | null;
}): PurchaseSkip | undefined {
  // A Stripe test order is not a sale.
  if (!session.livemode) return 'test_order';
  const m = session.metadata ?? {};
  if (m.bb_not_live === '1') return 'not_live';
  if (m.bb_internal === '1') return 'internal';
  if (m.ads_opt_out === '1') return 'opted_out';
  return undefined;
}

/**
 * Google Analytics' id for the buyer: the one their browser had when the
 * checkout opened. A buyer whose browser blocked Google has none, and gets a
 * stand-in made from the order itself, so a second send of this order, or its
 * refund months later, carries the same id and Google sees one visitor.
 */
function gaClientId(session: Stripe.Checkout.Session, order: TrackedOrder): string {
  return session.metadata?.ga_client_id || syntheticClientId(order.id, session.created);
}

/** How one platform's share of an order ended. `in_flight`: another request is sending it at this moment. */
export type PlatformResult = SendOutcome['state'] | 'in_flight';

/**
 * What "duplicate" from lib/send-once.ts means for an order, once the log of
 * sends has been read. "Duplicate" covers two cases that must not be mixed up:
 * the platform has the order, or another request is still sending it. Only the
 * first is finished. If the second were taken for finished too, the order would
 * be marked as counted while its one send can still fail, and nobody would try
 * again. `state` is the row's state, or null when the log could not be read.
 */
export function afterDuplicate(state: string | null | undefined): PlatformResult {
  if (state === 'ok' || state === 'skipped') return 'duplicate';
  if (state === 'failed' || state === 'unknown') return state;
  return 'in_flight';
}

/**
 * Is the order dealt with, so that the note on the Stripe payment may say so and
 * later callers skip it? Yes when every platform took it, had it already, or
 * was deliberately not told (opted out, switched off, not the live site). No
 * when a send failed, timed out or is still on its way: then the order is left
 * for the next caller to try.
 */
export function purchaseDone(results: PlatformResult[]): boolean {
  return results.every((r) => r === 'ok' || r === 'skipped' || r === 'duplicate' || r === 'off');
}

type SendRef = Pick<SendKey, 'platform' | 'event' | 'ref'>;

/** The senders and the log of sends, handed in so tests can swap them. lib/order-tracking.ts supplies the live ones. */
export interface OrderSenders {
  sendOnce(key: SendKey, send: () => Promise<SendResult>): Promise<SendOutcome>;
  recordSkip(key: SendRef, reason: string): Promise<void>;
  sendGa(opts: GaEventInput): Promise<SendResult>;
  sendMeta(opts: MetaEventInput): Promise<SendResult>;
  /** The state of a conversion's row in the log of sends, or null when there is none or it cannot be read. */
  sendState(key: SendRef): Promise<string | null>;
}

async function sendAndSettle(
  deps: OrderSenders,
  key: SendKey,
  send: () => Promise<SendResult>
): Promise<PlatformResult> {
  const { state } = await deps.sendOnce(key, send);
  return state === 'duplicate' ? afterDuplicate(await deps.sendState(key)) : state;
}

/**
 * Report a paid order to Google Analytics and to Meta, each exactly once.
 * Returns whether the order is dealt with (`purchaseDone`). Never throws, as
 * long as the senders do not.
 *
 * Three callers reach this for one order, often in the same second (the
 * order-confirmed page, the Stripe webhook, the nightly check). The log of
 * sends lets one of them send to each platform; the others are told
 * "duplicate". Both platforms also drop a repeat by themselves (Google by
 * order number for one visitor, Meta by event id), which is why a send that
 * timed out may be tried again.
 */
export async function reportPurchase(
  deps: OrderSenders,
  session: Stripe.Checkout.Session,
  paidAt: Date
): Promise<boolean> {
  const order = toTrackedOrder(session);
  const google: SendKey = { platform: 'ga4', event: 'purchase', ref: order.id, dedupeSafe: true };
  const metaKey: SendKey = { platform: 'meta', event: 'Purchase', ref: order.id, dedupeSafe: true };

  const skip = purchaseSkipReason(session);
  if (skip) {
    console.log(`[order-tracking] order ${order.id} not sent: ${skip}`);
    await Promise.all([deps.recordSkip(google, skip), deps.recordSkip(metaKey, skip)]);
    return true;
  }

  const m = session.metadata ?? {};
  const keys = [google, metaKey];
  const results = await Promise.all([
    sendAndSettle(deps, google, () =>
      deps.sendGa({
        clientId: gaClientId(session, order),
        sessionId: m.ga_session_id,
        at: paidAt,
        // Always false here, since an opted-out order was skipped above. It
        // stays so the buyer's choice still travels if that rule ever changes.
        adsOptOut: m.ads_opt_out === '1',
        events: [{ name: 'purchase', params: gaPurchaseParams(order) }],
      })
    ),
    sendAndSettle(deps, metaKey, () =>
      deps.sendMeta({
        name: 'Purchase',
        eventId: purchaseEventId(order.id),
        at: paidAt,
        sourceUrl: `${SITE_URL}/checkout/success`,
        visitor: { fbp: m.meta_fbp, fbc: m.meta_fbc, ip: m.visitor_ip, userAgent: m.visitor_browser },
        contact: metaContact(contactOf(session)),
        customData: { ...metaItemsData(order.items, order.currency, order.value), order_id: order.id },
      })
    ),
  ]);
  // Two callers at once can each win one platform. By the time this one has
  // finished its own send, the other has usually finished too, so a platform
  // that was still being sent to gets one more look. Without it, an order both
  // platforms have would stay unmarked until the nightly check.
  const settled = await Promise.all(
    results.map(async (result, i) => (result === 'in_flight' ? afterDuplicate(await deps.sendState(keys[i])) : result))
  );
  return purchaseDone(settled);
}

// ── Refunds ─────────────────────────────────────────────────────────────────

/**
 * The name one refund goes by in the log of sends: the payment, and the total
 * refunded on it after this refund. Stripe sends the same notice again when it
 * is unsure we got it, with the same total, so the second one finds the first
 * and nothing is taken off twice. A later refund on the same payment has a
 * higher total and is a send of its own.
 */
export function refundRef(paymentId: string, totalRefundedCents: number): string {
  return `${paymentId}:${Math.round(totalRefundedCents)}`;
}

/**
 * Take a refund off Google Analytics' revenue, once. Meta has no refund event.
 * `newCents` is what this refund gave back, `totalCents` everything refunded on
 * the payment so far.
 *
 * Returns false when it could not be sent and trying again may work, so the
 * webhook can ask Stripe to send the notice again. Google cannot tell a repeat
 * of a refund from a second refund, so unlike an order a refund is never sent
 * on the off chance: when the log of sends cannot be reached it waits.
 */
export async function reportRefund(
  deps: OrderSenders,
  session: Stripe.Checkout.Session,
  refund: { newCents: number; totalCents: number }
): Promise<boolean> {
  const m = session.metadata ?? {};
  // An order from before this tracking existed was never counted, so there is nothing to take off.
  if (!m.order_number) return true;
  const order = toTrackedOrder(session);
  const paymentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  const key: SendKey = {
    platform: 'ga4',
    event: 'refund',
    ref: refundRef(paymentId ?? order.id, refund.totalCents),
    onClaimError: 'skip',
  };

  // An order that was never reported has nothing to take off either.
  const skip = purchaseSkipReason(session);
  if (skip) {
    console.log(`[order-tracking] refund on order ${order.id} not sent: ${skip}`);
    await deps.recordSkip(key, skip);
    return true;
  }
  if (!(refund.newCents > 0)) return true;

  let answer: SendResult | undefined;
  const { state } = await deps.sendOnce(key, async () => {
    answer = await deps.sendGa({
      clientId: gaClientId(session, order),
      adsOptOut: m.ads_opt_out === '1',
      events: [{ name: 'refund', params: gaRefundParams(order, refund.newCents, session.amount_total ?? 0) }],
    });
    return answer;
  });
  if (state !== 'failed') return true;
  // Not sent. Worth another try, unless Google itself refused it: the same
  // refund sent again would be refused again.
  const refusedByGoogle = answer?.status !== undefined && answer.status >= 400 && answer.status < 500;
  return refusedByGoogle;
}

// ── What the order-confirmed page is handed ─────────────────────────────────

/**
 * The order-confirmed page counts the order from the browser only this long
 * after payment. Its address holds the session id and ends up in browser
 * history; opened days later, or on another device, it would count the sale
 * again as a new visitor, and Meta would no longer match it to the first copy.
 */
export const BROWSER_COUNT_MS = 24 * HOUR_MS;

export function browserMayCount(paidAt: Date, nowMs: number = Date.now()): boolean {
  const age = nowMs - paidAt.getTime();
  return Number.isFinite(age) && age < BROWSER_COUNT_MS;
}

/**
 * May the buyer's hashed contact details be handed to the order-confirmed page
 * for Google Ads? Only in the first hour after payment, and never for a buyer
 * who opted out or an order placed from a staff browser.
 */
export function adsContactAllowed(
  session: { metadata?: Record<string, string> | null },
  paidAt: Date,
  nowMs: number = Date.now()
): boolean {
  const m = session.metadata ?? {};
  if (m.ads_opt_out === '1' || m.bb_internal === '1') return false;
  const age = nowMs - paidAt.getTime();
  return Number.isFinite(age) && age < HOUR_MS;
}
