// What the order code asks the database directly: how the log of sends
// (`tracking_sends`) has one conversion, for lib/order-tracking.ts, which
// refunds our own tables hold and which lines the log has for them, for the
// nightly check that reports the ones the Stripe notice missed
// (lib/order-alert.ts), and which orders the erase script left marked "do not
// report". The database is the first argument (`q`, see lib/sql-types.ts): on
// the site that is the live connection, in tests/tracking.spec.ts a real
// Postgres inside the test.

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

/**
 * Which of these orders are marked "do not report". The marker is the empty
 * row scripts/erase-person.mjs leaves where an order's saved origin was, after
 * its buyer asked to be forgotten (lib/erase-person-queries.mjs
 * `eraseTracking`): it says "opted out" and holds nothing else.
 *
 * Why the order code asks, for a paid order and for a refund alike: that
 * script also takes the buyer's lines out of the log of sends. With the lines
 * gone, the log can no longer say that the order, or a refund on it, was
 * reported. It would be taken for one nobody reported and sent a second time,
 * with the buyer's ids. The order-confirmed route asks as well, so that no
 * browser is handed the order to count.
 *
 * The row of a buyer who opted out at the checkout is not such a marker: it
 * still holds which page and which channel the order came from. Their refund
 * is not sent either, but that is decided from the order's own notes and
 * written down in the log (lib/order-shapes.ts `refundOutcome`).
 *
 * A test holds this to the same rows as the `marker` column in
 * lib/erase-person-queries.mjs `findPerson`.
 */
export async function ordersMarkedDoNotReport(q: Q, orderNumbers: string[]): Promise<string[]> {
  if (!orderNumbers.length) return [];
  const rows = await q<{ ref: string }>`
    select ref
      from tracking_context
     where kind = 'checkout' and ref = any(${orderNumbers}::text[])
       and opted_out and event_id is null
       and ga_client_id is null and ga_session_id is null and fbp is null and fbc is null
       and click_ids = '{}'::jsonb and touches = '[]'::jsonb
       and channel is null and channel_group is null and utm_source is null
       and referrer is null and landing is null and page is null
       and device is null and region is null
     order by ref
  `;
  return rows.map((r) => r.ref);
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
 *
 * Also left out, with every refund on it: an order marked "do not report"
 * (`ordersMarkedDoNotReport`). Its buyer's lines were taken out of the log of
 * sends, so a refund that was reported long ago has no line to show for it.
 */
export async function refundsOfRefundedPayments(q: Q, days: number): Promise<SavedRefund[]> {
  const rows = await q<{
    order_number: string;
    payment_id: string;
    refund_id: string;
    amount_cents: number;
    status: string;
    made_at_sec: number;
    recent: boolean;
  }>`
    select o.order_number,
           o.stripe_payment_intent_id                    as payment_id,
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
  // A second question, so that what makes a row a marker is spelled out in one place only.
  const marked = new Set(await ordersMarkedDoNotReport(q, [...new Set(rows.map((r) => r.order_number))]));
  return rows
    .filter((r) => !marked.has(r.order_number))
    .map((r) => ({
      paymentId: r.payment_id,
      refundId: r.refund_id,
      amountCents: Number(r.amount_cents),
      status: r.status,
      madeAtSec: Number(r.made_at_sec),
      recent: r.recent === true,
    }));
}

/** One refund's line in the log of sends, as the nightly check reads it. */
export interface RefundLine {
  /** The payment the refund was made on: the part of `ref` before the colon. */
  paymentId: string;
  /** What the line is filed under: "<payment id>:<total refunded, in cents>" (lib/order-shapes.ts `refundRef`). */
  ref: string;
  /** "pending", "ok", "failed", "unknown" or "skipped". */
  state: string;
  /** How many times the refund has been tried. */
  attempts: number;
  /** What Google answered the last time, when it answered: 204, 400... */
  status: number | null;
}

/**
 * Every line the log of sends holds for refunds on these payments.
 *
 * All of a payment's lines are read, not only the ones under the names the
 * nightly check works out. A refund whose total is not certain has no name to
 * look up, and whether the webhook reported it can only be told from the lines
 * the payment has (lib/order-shapes.ts `refundsMissed`).
 *
 * A line is a payment's when it begins with the payment's id and a colon. The
 * beginning is compared letter for letter with that text. It is never used as
 * a search pattern: a payment id has an underscore in it, which in a pattern
 * would stand for any letter.
 */
export async function refundLinesOfPayments(
  q: Q,
  kind: Pick<SendKey, 'platform' | 'event'>,
  paymentIds: string[]
): Promise<RefundLine[]> {
  const ids = [...new Set(paymentIds)];
  if (!ids.length) return [];
  const rows = await q<{ payment_id: string; ref: string; state: string; attempts: number; status: number | null }>`
    select p.id as payment_id, s.ref, s.state, s.attempts::int as attempts, s.status::int as status
      from unnest(${ids}::text[]) as p(id)
      join tracking_sends s
        on s.platform = ${kind.platform} and s.event = ${kind.event}
       and left(s.ref, length(p.id) + 1) = p.id || ':'
     order by p.id, s.ref
  `;
  return rows.map((r) => ({
    paymentId: r.payment_id,
    ref: r.ref,
    state: r.state,
    attempts: Number(r.attempts),
    status: r.status === null ? null : Number(r.status),
  }));
}
