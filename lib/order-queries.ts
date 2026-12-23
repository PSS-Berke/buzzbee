// What the order code asks the database directly: how the log of sends
// (`tracking_sends`) has one conversion, for lib/order-tracking.ts, and which
// refunds our own tables hold, for the nightly check that reports the ones the
// Stripe notice missed (lib/order-alert.ts). The database is the first argument
// (`q`, see lib/sql-types.ts): on the site that is the live connection, in
// tests/tracking.spec.ts a real Postgres inside the test.

// Types only, so nothing from the server-only modules is loaded here.
import type { SendKey } from './send-once';
import type { Q } from './sql-types';

/**
 * How the log has one conversion right now: "pending" while a request is
 * sending it, then "ok", "failed", "unknown" or "skipped". Null when it was
 * never claimed.
 */
export async function sendStateOf(q: Q, key: Pick<SendKey, 'platform' | 'event' | 'ref'>): Promise<string | null> {
  const rows = await q<{ state: string }>`
    select state from tracking_sends
     where platform = ${key.platform} and event = ${key.event} and ref = ${key.ref}
  `;
  return rows[0]?.state ?? null;
}

/** One refund as our own tables hold it (lib/shop-tables.mjs), with the payment it was made on. */
export interface SavedRefund {
  /** Stripe's id for the payment the order was paid with. */
  paymentId: string;
  refundId: string;
  amountCents: number;
  /** Stripe's word for how the refund stands: "pending", "succeeded", "failed", "canceled"... */
  status: string;
  /** When Stripe made it, in seconds. Stripe keeps time to the second. */
  madeAtSec: number;
  /**
   * Made in the days asked about, and after the log of sends began. Only such
   * a refund may be reported by the nightly check. The others are here because
   * the total refunded on a payment is the sum of all its refunds.
   */
  recent: boolean;
}

/**
 * Every refund saved for each payment that was refunded in the last `days`
 * days, payment by payment, oldest refund first.
 *
 * All of a payment's refunds come back, also the older ones: a refund is known
 * to Google by the total refunded on its payment when it was made, and that
 * total needs every refund before it.
 *
 * `recent` is false for a refund made before the log of sends has its first
 * line. Before this log existed, a refund was reported without leaving a line
 * here. Such a refund has no line to find, and must never be taken for one
 * that nobody reported. With an empty log, no refund is `recent`.
 *
 * Left out: an order with no payment (a promo code made it free, so there is
 * nothing to refund), and an order from before order numbers existed. That one
 * is saved under its payment id for want of a number, and was never reported
 * to Google, so there is nothing to take off.
 */
export async function refundsOfRefundedPayments(q: Q, days: number): Promise<SavedRefund[]> {
  const rows = await q<{
    payment_id: string;
    refund_id: string;
    amount_cents: number;
    status: string;
    made_at_sec: number;
    recent: boolean;
  }>`
    select o.stripe_payment_intent_id                    as payment_id,
           r.stripe_refund_id                            as refund_id,
           r.amount_cents,
           r.status,
           floor(extract(epoch from r.refunded_at))::float8 as made_at_sec,
           coalesce(
             r.refunded_at > now() - make_interval(days => ${days}::int)
             and r.refunded_at > (select min(first_at) from tracking_sends),
             false
           )                                             as recent
      from web_order_refunds r
      join web_orders o on o.stripe_session_id = r.stripe_session_id
     where o.stripe_payment_intent_id is not null
       and o.order_number <> o.stripe_payment_intent_id
       and exists (
             select 1
               from web_order_refunds lately
              where lately.stripe_session_id = r.stripe_session_id
                and lately.refunded_at > now() - make_interval(days => ${days}::int)
           )
     order by o.stripe_payment_intent_id, r.refunded_at, r.stripe_refund_id
  `;
  return rows.map((r) => ({
    paymentId: r.payment_id,
    refundId: r.refund_id,
    amountCents: Number(r.amount_cents),
    status: r.status,
    madeAtSec: Number(r.made_at_sec),
    recent: r.recent === true,
  }));
}

/**
 * How the log of sends has each of these conversions of one kind, by ref. A
 * ref the log has no line for is simply not in the answer.
 */
export async function sendStatesByRef(
  q: Q,
  kind: Pick<SendKey, 'platform' | 'event'>,
  refs: string[]
): Promise<Record<string, string>> {
  if (!refs.length) return {};
  const rows = await q<{ ref: string; state: string }>`
    select ref, state from tracking_sends
     where platform = ${kind.platform} and event = ${kind.event} and ref = any(${refs}::text[])
  `;
  return Object.fromEntries(rows.map((r) => [r.ref, r.state]));
}
