// What the server writes onto a Stripe checkout when it opens, and what it
// decides once that checkout is paid or refunded: which order is reported to
// Google and Meta, under which ids, and when the order counts as dealt with.
// Also which browser is handed a paid order to count, and which refunds the
// nightly check still has to report.
//
// Whether the buyer opted out is not decided here. It is read once, where the
// request is read (lib/request-context.ts), and that reading also takes the
// page's own word for it (lib/privacy.ts `optOutNote`). This file only keeps
// to the answer.
//
// Kept apart from lib/order-tracking.ts, which hands these functions the live
// senders and the live log of sends, so tests can run every decision with plain
// values and made-up senders: no network, no passwords, no Stripe.

import type Stripe from 'stripe';
import { itemFacts } from '../data/products';
import { describeAttribution } from './attribution-describe';
import { gaPurchaseParams, gaRefundParams, metaItemsData, purchaseEventId, type TrackedOrder } from './event-shapes';
import { metaContact, type OrderContact } from './order-events';
import type { RefundLine, SavedRefund } from './order-queries';
// Types only, so nothing from the server-only modules is loaded here.
import type { RefundInput } from './db';
import type { RequestContext } from './request-context';
import type { SendKey, SendOutcome, SendResult } from './send-once';
import { syntheticClientId, type GaEventInput, type MetaEventInput } from './server-event-shapes';
import { SITE_URL } from './site';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// ── Our own count of shopping steps ─────────────────────────────────────────

/**
 * Does a product view, a cart add or a checkout started go into our own count
 * of shopping steps (the `shop_events` table)? Only on the live site, never
 * from a staff browser, and not for a visitor who opted out.
 *
 * The last one is a choice. The table holds no id of anyone, so it could count
 * them. But an opted-out browser never posts its product views and cart adds
 * (lib/track.ts), so counting only their checkouts would show checkouts with
 * no views or carts before them. Leaving all three out keeps the steps
 * comparable with each other.
 */
export function stepIsRecorded(ctx: Pick<RequestContext, 'live' | 'internal' | 'optedOut'>): boolean {
  return ctx.live && !ctx.internal && !ctx.optedOut;
}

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
 * The server stops reporting a paid order this long after payment.
 *
 * What stops a second copy is the note on the Stripe payment and the log of
 * sends. An order a promo code made free has no payment to carry the note, and
 * the log is cleared after 90 days. Without an age limit, opening such an
 * order's confirmation link months later would report the sale again.
 *
 * Two weeks leaves room for a payment that clears days after checkout (a bank
 * debit) and for Stripe repeating its notice. Meta takes nothing older than a
 * week anyway, and Google files anything older than three days under "three
 * days ago".
 */
export const PURCHASE_MAX_AGE_MS = 14 * DAY_MS;

/** True when the order was paid too long ago to be reported. A time that cannot be read is sent as "now" by both senders, so it is not too old. */
export function purchaseTooOld(paidAt: Date, nowMs: number = Date.now()): boolean {
  return nowMs - paidAt.getTime() > PURCHASE_MAX_AGE_MS;
}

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
  /**
   * Is this order marked "do not report" (lib/order-queries.ts
   * `ordersMarkedDoNotReport`)? Null when that cannot be read.
   *
   * Both a paid order and a refund ask, before anything else, and the
   * order-confirmed page is not handed a marked order (`orderForBrowser`).
   * The erase script takes the buyer's lines out of the log of sends, and for
   * a refund the log is all that says it was sent. A paid order is also noted
   * as counted on its Stripe payment, but an order a promo code made free has
   * no payment to carry the note, and the note can fail to be written.
   */
  doNotReport(orderNumber: string): Promise<boolean | null>;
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
 * Meta drops a second copy of an event only within 48 hours of the first copy
 * it received (the pixel's, sent by the buyer's browser at payment). The
 * server stops trying an order again an hour before that runs out.
 */
export const META_REPEAT_MS = 47 * HOUR_MS;

/**
 * Report a paid order to Google Analytics and to Meta, each exactly once.
 * Returns whether the order is dealt with (`purchaseDone`). Never throws, as
 * long as the senders do not.
 *
 * Three callers reach this for one order, often in the same second (the
 * order-confirmed page, the Stripe webhook, the nightly check). The log of
 * sends lets one of them send to each platform; the others are told
 * "duplicate". Both platforms also drop a repeat by themselves, which is why
 * a send that timed out may be tried again: Google by order number for one
 * visitor, Meta by event id.
 *
 * Meta does so for 48 hours only, and an order that failed is tried again for
 * days (the nightly check, a confirmation page opened again). After two days
 * of Meta refusing everything, a late try would be kept as a second sale next
 * to the pixel's copy. So an order paid more than 47 hours ago that the log
 * already has a line for at Meta (an earlier try) is not sent there again.
 * Its line is finished as skipped, "too_old", and the order counts as dealt
 * with. An order with no line yet is still sent: nobody has tried it, and
 * that is a payment that cleared late (a bank debit), which no browser was
 * handed to count.
 *
 * Nothing at all is sent for an order marked "do not report": its buyer asked
 * to be forgotten (scripts/erase-person.mjs).
 *
 * `nowMs` is the time, passed in so tests can fix the clock.
 */
export async function reportPurchase(
  deps: OrderSenders,
  session: Stripe.Checkout.Session,
  paidAt: Date,
  nowMs: number = Date.now()
): Promise<boolean> {
  const order = toTrackedOrder(session);
  const google: SendKey = { platform: 'ga4', event: 'purchase', ref: order.id, dedupeSafe: true };
  const metaKey: SendKey = { platform: 'meta', event: 'Purchase', ref: order.id, dedupeSafe: true };

  // An order marked "do not report": the erase script took the buyer's lines
  // out of the log of sends, so the log can no longer say that this order was
  // counted. Without this question, a confirmation page opened again or a
  // repeat of Stripe's notice would send the order a second time, with the
  // buyer's ids and hashed contact details, wherever the note on the Stripe
  // payment is missing. Nothing is sent, and nothing is written down: a new
  // line under the order would be a line about the buyer again.
  const marked = await deps.doNotReport(order.id);
  // Not knowing is not a no. The order is left for the next caller.
  if (marked === null) return false;
  if (marked) {
    console.log(`[order-tracking] order ${order.id} not sent: marked do not report`);
    return true;
  }

  // Dealt with either way: there is nothing to try again later. An order the
  // log already holds keeps its line, since a skip never replaces one.
  const skip = purchaseSkipReason(session) ?? (purchaseTooOld(paidAt, nowMs) ? 'too_old' : undefined);
  if (skip) {
    console.log(`[order-tracking] order ${order.id} not sent: ${skip}`);
    await Promise.all([deps.recordSkip(google, skip), deps.recordSkip(metaKey, skip)]);
    return true;
  }

  const m = session.metadata ?? {};
  const keys = [google, metaKey];
  // Asked only for an order past the two days. When the log cannot be read
  // the answer is "no line", and the order is sent as before: not knowing
  // must not lose a sale.
  const tooLateForMeta = nowMs - paidAt.getTime() > META_REPEAT_MS && (await deps.sendState(metaKey)) !== null;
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
    sendAndSettle(deps, metaKey, async () => {
      // Answered inside the claim, so the line of the earlier try is taken
      // over and finished as skipped. Written as a skip beside it, it would
      // change nothing: a skip never replaces a line.
      if (tooLateForMeta) return { ok: false, detail: 'too_old' };
      return deps.sendMeta({
        name: 'Purchase',
        eventId: purchaseEventId(order.id),
        at: paidAt,
        sourceUrl: `${SITE_URL}/checkout/success`,
        visitor: { fbp: m.meta_fbp, fbc: m.meta_fbc, ip: m.visitor_ip, userAgent: m.visitor_browser },
        contact: metaContact(contactOf(session)),
        customData: { ...metaItemsData(order.items, order.currency, order.value), order_id: order.id },
      });
    }),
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

/** Where every refund is filed in the log of sends: Google Analytics, under "refund". */
export const REFUND_SEND = { platform: 'ga4', event: 'refund' } as const;

/** How one try at reporting a refund ended (`refundOutcome`). */
export type RefundOutcome =
  /** Dealt with for good: Google has it, or it is a refund that is never sent. */
  | 'done'
  /**
   * Nobody knows whether Google has it: a send timed out, or the server that
   * was sending it stopped before it wrote down how that went. It is never
   * sent again, because a second copy would take the money off twice. The log
   * of sends says "unknown" for it, and so does this.
   */
  | 'unknown'
  /** Google itself refused it. The same refund sent again would be refused again. */
  | 'refused'
  /** Not sent, and another try may work. */
  | 'not_yet';

/**
 * Take a refund off Google Analytics' revenue, once. Meta has no refund event.
 * `newCents` is what this refund gave back, `totalCents` everything refunded on
 * the payment so far.
 *
 * Google cannot tell a repeat of a refund from a second refund, so unlike an
 * order a refund is never sent on the off chance: when the log of sends cannot
 * be reached it waits ("not_yet").
 */
export async function refundOutcome(
  deps: OrderSenders,
  session: Stripe.Checkout.Session,
  refund: { newCents: number; totalCents: number }
): Promise<RefundOutcome> {
  const m = session.metadata ?? {};
  // An order from before this tracking existed was never counted, so there is nothing to take off.
  if (!m.order_number) return 'done';

  // An order marked "do not report": its buyer asked to be forgotten, and the
  // erase script took their lines out of the log of sends. The log can no
  // longer say that this refund was sent, so a repeat of Stripe's notice would
  // send it a second time, with the buyer's Google id from the order's notes.
  // Nothing is sent. Nothing is written down either: a new line under the
  // buyer's payment would be a line about them again.
  const marked = await deps.doNotReport(m.order_number);
  // Not knowing waits, like everything else about a refund.
  if (marked === null) return 'not_yet';
  if (marked) {
    console.log(`[order-tracking] refund on order ${m.order_number} not sent: marked do not report`);
    return 'done';
  }

  const order = toTrackedOrder(session);
  const paymentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  const key: SendKey = {
    ...REFUND_SEND,
    ref: refundRef(paymentId ?? order.id, refund.totalCents),
    onClaimError: 'skip',
  };

  // An order that was never reported has nothing to take off either.
  const skip = purchaseSkipReason(session);
  if (skip) {
    console.log(`[order-tracking] refund on order ${order.id} not sent: ${skip}`);
    await deps.recordSkip(key, skip);
    return 'done';
  }
  if (!(refund.newCents > 0)) return 'done';

  let answer: SendResult | undefined;
  const { state } = await deps.sendOnce(key, async () => {
    answer = await deps.sendGa({
      clientId: gaClientId(session, order),
      adsOptOut: m.ads_opt_out === '1',
      events: [{ name: 'refund', params: gaRefundParams(order, refund.newCents, session.amount_total ?? 0) }],
    });
    return answer;
  });
  // Another delivery of this notice claimed the refund first. Whether that is
  // the end of it depends on how the other one fared, so the log is asked.
  if (state === 'duplicate') {
    const line = await deps.sendState(key);
    if (!refundSettled(line)) return 'not_yet';
    return line === 'unknown' ? 'unknown' : 'done';
  }
  // This try timed out: Google may have it.
  if (state === 'unknown') return 'unknown';
  if (state !== 'failed') return 'done';
  // Not sent. Worth another try, unless Google itself refused it.
  const refusedByGoogle = answer?.status !== undefined && answer.status >= 400 && answer.status < 500;
  return refusedByGoogle ? 'refused' : 'not_yet';
}

/**
 * What the webhook answers Stripe after a try at a refund (`refundOutcome`):
 * true when Stripe can stop repeating its notice, false when the refund could
 * not be sent and another try may work. True for a refund Google refused, and
 * for one nobody knows the fate of: Stripe repeating its notice would only
 * have the first refused again, and the second is never sent again.
 */
export function refundNoticeDone(outcome: RefundOutcome): boolean {
  return outcome !== 'not_yet';
}

/**
 * A refund that was "already claimed": is it finished, so Stripe can stop
 * repeating its notice? `state` is the refund's line in the log of sends, or
 * null when the log could not be read.
 *
 * Finished when Google has it ("ok"), when it was deliberately not sent
 * ("skipped"), and when a send timed out ("unknown": Google may have it, and a
 * second copy would take the money off twice, so it is never sent again).
 *
 * Not finished while another delivery is still sending it ("pending"): if that
 * one is cut off halfway, nobody else would ever send the refund. Nor when the
 * other one failed, or the log cannot be read. Stripe is then asked to send
 * the notice again.
 */
export function refundSettled(state: string | null | undefined): boolean {
  return state === 'ok' || state === 'skipped' || state === 'unknown';
}

// ── Refunds the Stripe notice did not report ────────────────────────────────
//
// Google Analytics hears of a refund when Stripe tells the site about it (the
// webhook, app/api/stripe/webhook). If that notice never comes, because the
// webhook is down or was never set up, the sale stays in Google's revenue at
// its full price. So the nightly order check looks through the refunds it has
// just saved to our own tables and reports the ones the log of sends has no
// finished line for, the same way the webhook would have (`refundOutcome`).
//
// The two must agree on what a refund is called, or both would send it. The
// webhook reads two numbers off Stripe's notice: what this refund gave back,
// and the total refunded on the payment so far. The total is half of the
// refund's name in the log (`refundRef`). Here the same two numbers are worked
// out from the payment's refunds in the order they were made. A notice that
// arrives after all, days late, then finds its refund under the same name and
// sends nothing.

/** One refund on Stripe's list, as far as saving it goes. */
export interface ListedRefund {
  id: string;
  payment_intent: string | { id: string } | null;
  amount: number;
  status: string | null;
  reason: string | null;
  /** When Stripe made it, in seconds. */
  created: number;
}

/**
 * Save each refund on a list from Stripe (`save` answers whether it was
 * saved), and say whether our record is now whole: the list was read to its
 * end, and every refund on it was saved. A refund on no payment is not an
 * order's, and is passed over.
 *
 * The answer matters to the nightly check below. It adds up a payment's
 * refunds, and a sum with one refund missing is a wrong sum, so it only works
 * from a whole record. Never throws: a list that breaks off reads as "not whole".
 */
export async function saveListedRefunds(
  listed: AsyncIterable<ListedRefund>,
  save: (row: RefundInput) => Promise<boolean>
): Promise<boolean> {
  let whole = true;
  try {
    for await (const refund of listed) {
      const paymentId = typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent?.id;
      if (!paymentId) continue;
      const saved = await save({
        stripe_refund_id: refund.id,
        stripe_payment_intent_id: paymentId,
        amount_cents: refund.amount,
        status: refund.status ?? 'pending',
        reason: refund.reason ?? null,
        refunded_at: new Date(refund.created * 1000).toISOString(),
      });
      if (!saved) whole = false;
    }
  } catch (err) {
    console.error('[shop-record] could not list refunds', err instanceof Error ? err.message.slice(0, 200) : 'error');
    return false;
  }
  return whole;
}

/** One refund the nightly check may have to report, with the numbers the webhook would have had for it. */
export interface DueRefund {
  paymentId: string;
  refundId: string;
  /** What this refund gave back. */
  newCents: number;
  /** Everything refunded on the payment up to and including this refund. */
  totalCents: number;
  /** Its name in the log of sends (`refundRef`). */
  ref: string;
}

/** What our own record says about the recent refunds, before the log of sends is asked (`refundsDue`). */
export interface RefundsDue {
  /** Finished at Stripe: to be reported tonight unless the log already has them. Oldest first. */
  due: DueRefund[];
  /** Still on their way at Stripe. Named all the same: the webhook may have reported them the moment they were made. */
  waiting: DueRefund[];
  /** Recent refunds whose total is not certain. They have no name, and are left to the webhook. */
  unsure: Array<{ paymentId: string; refundId: string }>;
  /**
   * The name of every refund on these payments whose total is certain: old
   * ones, and ones that later failed, too. A line in the log under any other
   * name on one of these payments can only be a refund from `unsure`.
   */
  named: string[];
}

/**
 * Of the refunds saved for some payments (lib/order-queries.ts
 * `refundsOfRefundedPayments`), the recent ones, each with the webhook's two
 * numbers where those are certain.
 *
 * Only a refund Stripe has finished is reported (`due`). One still on its way
 * (`waiting`) is looked at again on a later night, once it has gone through or
 * failed. One that failed or was called off gave nothing back.
 *
 * A refund still on its way does count in the totals of the refunds made after
 * it: Stripe adds a refund to the payment's total when it is made, not when the
 * money arrives.
 *
 * A refund is left to the webhook (`unsure`) when its total cannot be known
 * for certain, because a wrong total is a second name, and a second name is a
 * second send:
 * - another refund on the payment was made in the same second, so which came
 *   first is not known
 * - an earlier refund on the payment failed or was called off. Stripe takes
 *   such a refund back out of the total, and whether it had done so yet when
 *   this one was made is not known
 * Both are rare. Google cannot tell a repeat of a refund from a second
 * refund, so here, as in `refundOutcome`, a refund is never sent on a guess.
 */
export function refundsDue(saved: SavedRefund[]): RefundsDue {
  const byPayment = new Map<string, SavedRefund[]>();
  for (const refund of saved) {
    const others = byPayment.get(refund.paymentId);
    if (others) others.push(refund);
    else byPayment.set(refund.paymentId, [refund]);
  }

  const gaveNothingBack = (r: SavedRefund) => r.status === 'failed' || r.status === 'canceled';
  const found: Array<{ refund: DueRefund; madeAtSec: number }> = [];
  const waiting: DueRefund[] = [];
  const unsure: RefundsDue['unsure'] = [];
  const named: string[] = [];
  for (const [paymentId, refunds] of byPayment) {
    for (const refund of refunds) {
      const before = refunds.filter((r) => r !== refund && r.madeAtSec <= refund.madeAtSec);
      const certain = !before.some((r) => r.madeAtSec === refund.madeAtSec || gaveNothingBack(r));
      const totalCents = before.reduce((sum, r) => sum + r.amountCents, refund.amountCents);
      const ref = refundRef(paymentId, totalCents);
      if (certain) named.push(ref);

      if (!refund.recent || gaveNothingBack(refund)) continue;
      if (!certain) {
        unsure.push({ paymentId, refundId: refund.refundId });
        continue;
      }
      const due: DueRefund = { paymentId, refundId: refund.refundId, newCents: refund.amountCents, totalCents, ref };
      if (refund.status === 'succeeded') found.push({ refund: due, madeAtSec: refund.madeAtSec });
      else waiting.push(due);
    }
  }
  found.sort((a, b) => a.madeAtSec - b.madeAtSec || (a.refund.refundId < b.refund.refundId ? -1 : 1));
  return { due: found.map((f) => f.refund), waiting, unsure, named };
}

/**
 * A refund that has been tried this many times, and that Google refused the
 * last time, is not tried again. Google refuses what it cannot read, and the
 * same refund sent a fourth time would read the same. Without this stop, such
 * a refund would be tried every night for a month, at the front of the queue
 * (the oldest goes first), ahead of refunds that can be sent.
 */
export const REFUND_TRIES_WHEN_REFUSED = 3;

function givenUpOn(line: RefundLine): boolean {
  const refused = line.state === 'failed' && line.status !== null && line.status >= 400 && line.status < 500;
  return refused && line.attempts >= REFUND_TRIES_WHEN_REFUSED;
}

/**
 * The recent refunds set against the log of sends: which are still to be
 * reported (`missed`, oldest first), and how many are not, by reason. `lines`
 * is every line the log holds for refunds on these payments
 * (lib/order-queries.ts `refundLinesOfPayments`).
 *
 * A refund the log has a finished line for (`refundSettled`) is not tried
 * again. One that was sent, or deliberately not sent, is nobody's business any
 * more, and is counted nowhere. That goes for one Stripe has not finished,
 * too: the webhook reported it when it was made.
 *
 * A refund whose total is not certain has no name to look up. But a finished
 * line on its payment, under a name that none of the payment's other refunds
 * goes by, is taken to be such a refund: reported by the webhook, which had
 * the total from Stripe. So each such line takes one off the count of
 * `unsure`. What is left is worth a look by hand, and no more than that is
 * said about it.
 *
 * `gaveUp` counts the refunds Google keeps refusing
 * (`REFUND_TRIES_WHEN_REFUSED`). Their line in the log stays "failed", where
 * the tracking health page shows it.
 *
 * `noAnswer` counts the recent refunds whose line says "unknown": a send
 * timed out, or the server that was sending stopped before it wrote down how
 * that went. Such a refund is finished in the sense that it is never sent
 * again. But nobody can say that Google has it, so it is not passed over in
 * silence like one that was sent: it is counted here every night for as long
 * as it is recent, for somebody to check in Google by hand. A refund whose
 * total is not certain counts too, when the line that accounts for it says
 * "unknown".
 */
export function refundsMissed(
  saved: SavedRefund[],
  lines: RefundLine[]
): { missed: DueRefund[]; waiting: number; unsure: number; gaveUp: number; noAnswer: number } {
  const { due, waiting, unsure, named } = refundsDue(saved);
  const byName = new Map(lines.map((line) => [line.ref, line]));
  const finished = (refund: DueRefund) => refundSettled(byName.get(refund.ref)?.state);
  let noAnswer = [...due, ...waiting].filter((refund) => byName.get(refund.ref)?.state === 'unknown').length;

  const missed: DueRefund[] = [];
  let gaveUp = 0;
  for (const refund of due) {
    if (finished(refund)) continue;
    const line = byName.get(refund.ref);
    if (line && givenUpOn(line)) gaveUp++;
    else missed.push(refund);
  }

  const certainNames = new Set(named);
  let stillUnsure = 0;
  for (const paymentId of new Set(unsure.map((refund) => refund.paymentId))) {
    const onPayment = unsure.filter((refund) => refund.paymentId === paymentId).length;
    const accountedFor = lines.filter(
      (line) => line.paymentId === paymentId && refundSettled(line.state) && !certainNames.has(line.ref)
    );
    stillUnsure += Math.max(onPayment - accountedFor.length, 0);
    noAnswer += Math.min(onPayment, accountedFor.filter((line) => line.state === 'unknown').length);
  }

  return { missed, waiting: waiting.filter((refund) => !finished(refund)).length, unsure: stillUnsure, gaveUp, noAnswer };
}

/**
 * What the nightly look at refunds works with, handed in so tests can swap
 * each part. lib/order-alert.ts supplies the live ones. `Order` is the paid
 * order as Stripe holds it.
 */
export interface MissedRefundDeps<Order = Stripe.Checkout.Session> {
  /** Our own record of refunds (lib/order-queries.ts `refundsOfRefundedPayments`). */
  savedRefunds(days: number): Promise<SavedRefund[]>;
  /** Every line the log of sends has for refunds on these payments (lib/order-queries.ts `refundLinesOfPayments`). */
  refundLines(paymentIds: string[]): Promise<RefundLine[]>;
  /**
   * The paid order behind a payment, read from Stripe. Null when Stripe has
   * none. Reading claims nothing and sends nothing, so the look may stop
   * waiting for it at any moment.
   */
  orderOf(paymentId: string): Promise<Order | null>;
  /**
   * Report one refund on that order the way the webhook does
   * (`refundOutcome`). Once begun it is always waited for: see
   * `reportMissedRefundsWith`.
   */
  report(order: Order, refund: { newCents: number; totalCents: number }): Promise<RefundOutcome>;
  /** The time, passed in so tests can move the clock. */
  nowMs?: () => number;
}

export interface MissedRefundLimits {
  /** How many days back a refund is still looked at. */
  days: number;
  /** The most refunds reported in one night. */
  atMost: number;
  /** How long the look may take. What it decides is whether another refund is started. */
  capMs: number;
  /** A refund is only started while at least this much of `capMs` is left: the time one send can take. */
  roomMs: number;
  /** How long reading one order from Stripe may take before that refund is left for tomorrow. */
  readMs: number;
}

/** What one night's look at refunds came to, for the cron's log. */
export interface MissedRefundsResult {
  /** Recent refunds the log of sends had no finished line for, and that are still tried. */
  missed: number;
  /** Of those, dealt with tonight: sent to Google, or deliberately not sent (a buyer who opted out, a staff order). */
  done: number;
  /** Tried and not sent: Google refused it or could not be reached, or Stripe did not answer. Tomorrow night tries again. */
  notYet: number;
  /** Not started tonight: over the nightly limit, or out of time. */
  left: number;
  /** Refunds Stripe has not finished yet, and that nobody has reported. */
  waiting: number;
  /** Refunds left to the webhook because their total is not certain, and that the log does not account for (`refundsMissed`). */
  unsure: number;
  /** Refunds Google has refused so often that they are not tried again (`REFUND_TRIES_WHEN_REFUSED`). */
  gaveUp: number;
  /**
   * Refunds nobody can vouch for: a send timed out, or was begun and never
   * heard from again, tonight or on an earlier night. Google may or may not
   * have them, and they are never sent again (`refundsMissed`).
   */
  noAnswer: number;
  /** Set when the look itself broke off (the database could not be read). */
  failed?: true;
}

/**
 * How long tonight's look may take: its usual time, or less when the nightly
 * run it rides on has less than that to give (app/api/cron/orders hands over
 * what is left of its minute once the housekeeping's share is set aside).
 * Null when even reading our own record would not fit in what is left: the
 * look is then left for tomorrow night, which finds the same refunds.
 */
export function refundLookCap(usualMs: number, givenMs: number | undefined, needsMs: number): number | null {
  const capMs = Math.min(usualMs, givenMs ?? usualMs);
  return capMs >= needsMs ? capMs : null;
}

class OutOfTime extends Error {}

async function inTime<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new OutOfTime(`gave up after ${Math.round(ms)} ms`)), Math.max(ms, 0));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Report the recent refunds that the log of sends has no finished line for,
 * oldest first, one at a time. Never throws.
 *
 * "Finished" is `refundSettled`: Google has it, it was deliberately not sent,
 * or a send timed out and must not be repeated. A refund whose send failed, or
 * that was never claimed at all, is reported here.
 *
 * A refund is counted as done only when it is: sent, or deliberately not
 * sent. One that ends with nobody knowing whether Google has it (the try
 * timed out, or it found the line of a server that stopped halfway and wrote
 * it off) is counted under `noAnswer`, tonight and on the nights after.
 *
 * It is safe to run this next to the webhook, and to run it again. Each refund
 * goes through `refundOutcome`, which claims the refund's line before it
 * sends. Whoever comes second, tonight or days later, finds the line and sends
 * nothing.
 *
 * The work is bounded, because it rides on the nightly order check: at most
 * `atMost` refunds a night, and none started unless `roomMs` of `capMs` is
 * still left. What is left over is picked up the next night.
 *
 * A refund has two halves, and they are timed differently:
 * - Reading its order from Stripe is dropped after `readMs`. Nothing has been
 *   claimed by then, so nothing is lost: tomorrow night starts it afresh.
 * - The send is never dropped. By then the refund's line is claimed, and the
 *   request may be with Google. Walking away, with the server free to stop,
 *   could leave the line saying "being sent", and the next night would have
 *   to write the refund off as one nobody can vouch for (`noAnswer`). The send
 *   ends by itself: the log and Google's sender each have a time limit of
 *   their own.
 * So the look can outlast `capMs` by one refund, and never by more.
 */
export async function reportMissedRefundsWith<Order>(
  deps: MissedRefundDeps<Order>,
  limits: MissedRefundLimits
): Promise<MissedRefundsResult> {
  const now = deps.nowMs ?? Date.now;
  const stopAt = now() + limits.capMs;
  const result: MissedRefundsResult = { missed: 0, done: 0, notYet: 0, left: 0, waiting: 0, unsure: 0, gaveUp: 0, noAnswer: 0 };
  try {
    const saved = await inTime(stopAt - now(), deps.savedRefunds(limits.days));
    // No recent refund, so nothing to hold against the log.
    if (!saved.some((refund) => refund.recent)) return result;

    const lines = await inTime(stopAt - now(), deps.refundLines(saved.map((refund) => refund.paymentId)));
    const { missed, waiting, unsure, gaveUp, noAnswer } = refundsMissed(saved, lines);
    Object.assign(result, { missed: missed.length, waiting, unsure, gaveUp, noAnswer });

    let started = 0;
    for (const refund of missed.slice(0, Math.max(limits.atMost, 0))) {
      if (stopAt - now() < limits.roomMs) break;
      started++;
      let outcome: RefundOutcome = 'not_yet';
      try {
        const order = await inTime(limits.readMs, deps.orderOf(refund.paymentId));
        // A payment Stripe has no order for was never counted, so there is nothing to take off.
        outcome = order ? await deps.report(order, { newCents: refund.newCents, totalCents: refund.totalCents }) : 'done';
      } catch (err) {
        // One refund that cannot be reported must not stop the ones after it.
        console.error('[order-tracking] missed refund not reported', refund.ref, err instanceof Error ? err.name : 'error');
      }
      // Refused by Google is not sent, whatever the webhook makes of it. And
      // a refund nobody knows the fate of is not "done" either.
      if (outcome === 'done') result.done++;
      else if (outcome === 'unknown') result.noAnswer++;
      else result.notYet++;
    }
    result.left = missed.length - started;
  } catch (err) {
    console.error('[order-tracking] could not look for missed refunds', err instanceof Error ? err.message.slice(0, 200) : 'error');
    result.failed = true;
  }
  return result;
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

/** The browser asking for an order, as the order-confirmed route reads it (lib/request-context.ts). */
export interface Asker {
  /** The live site, asked for by its real name. */
  live: boolean;
  optedOut: boolean;
  internal: boolean;
  /** Google Analytics' id for this browser, when it has one. */
  gaClientId?: string;
}

/**
 * Is the order handed to the browser that asks for it, to be counted there?
 * `notes` is what was frozen on the checkout (`checkoutMetadata`); `asker` is
 * undefined when the asking browser could not be read.
 *
 * Anyone holding the page's address can ask, so the answer is yes only when
 * that browser's copy is wanted:
 * - in the first day after payment (`browserMayCount`)
 * - not for an order from a buyer who opted out or from a staff browser: the
 *   server deliberately told nobody, and another browser must not tell them
 * - not for an order `marked` "do not report" (lib/order-queries.ts
 *   `ordersMarkedDoNotReport`): its buyer has since asked to be forgotten. The
 *   order's own notes at Stripe do not say so, only our database does
 * - not when the browser asking is itself opted out or staff
 * - not on the live site for an order opened on a preview
 * - not for a different browser than the one that opened the checkout, where
 *   that can be told (its Google Analytics id was noted then). An in-app
 *   browser that hands over to Safari, or a forwarded link, would count the
 *   sale a second time as a new visitor, and Google cannot merge the two.
 *   Where it cannot be told, every browser is handed the order. If the
 *   server reports the order itself, `serverOwnsPurchase` then keeps Google
 *   Analytics to that one copy.
 *
 * A no costs nothing that matters: the server's own copy reaches Google
 * Analytics and Meta for every order that may be reported.
 *
 * `marked` is null when the database could not say in time, and the order is
 * then handed over. The server's own report waits in that case, because it can
 * be made later. The page has no later: a buyer sees it once, right after
 * paying, and Google Ads hears of the sale from nowhere else. Holding back
 * would lose real sales whenever the database is slow, to guard against an
 * erase in the first day that is met by a slow database as well.
 */
export function orderForBrowser(
  notes: Record<string, string> | null | undefined,
  paidAt: Date,
  asker: Asker | undefined,
  marked: boolean | null,
  nowMs: number = Date.now()
): boolean {
  if (marked) return false;
  if (!browserMayCount(paidAt, nowMs)) return false;
  // Not knowing who asks is not a yes.
  if (!asker) return false;
  const m = notes ?? {};
  if (m.ads_opt_out === '1' || m.bb_internal === '1') return false;
  if (asker.optedOut || asker.internal) return false;
  if (m.bb_not_live === '1' && asker.live) return false;
  if (m.ga_client_id && m.ga_client_id !== asker.gaClientId) return false;
  return true;
}

/**
 * Is the server's copy of this order the only one Google Analytics should
 * get? The answer goes to the order-confirmed page as `purchaseSent`, and the
 * page then leaves its own Google Analytics purchase out (lib/track.ts).
 *
 * Yes when the checkout noted no Google Analytics id and the server reports
 * the order. The server then files the order under a stand-in id made from
 * the order itself (`gaClientId`), and a browser's copy would arrive under
 * that browser's own id. Google merges two copies of an order only for one
 * visitor, so it would count the sale twice. With no id noted there is also
 * nothing to tell a second browser from the first (`orderForBrowser`).
 *
 * It is decided by the set-up, not by how the server's send went, like a
 * booking's lead (lib/booking-events.ts `serverOwnsLead`): a failed send is
 * tried again by the nightly check. Where the server reports nothing (not the
 * live site, no password for Google, an order that is never reported), the
 * browser's copy is the only one and must still go.
 */
export function serverOwnsPurchase(
  notes: Record<string, string> | null | undefined,
  livemode: boolean,
  server: { production: boolean; gaReady: boolean }
): boolean {
  if (!server.production || !server.gaReady) return false;
  if (notes?.ga_client_id) return false;
  return purchaseSkipReason({ livemode, metadata: notes }) === undefined;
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
