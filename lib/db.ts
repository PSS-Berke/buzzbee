import 'server-only';
import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import { env } from './env';
import { SHOP_TABLES } from './shop-tables.mjs';

let _sql: NeonQueryFunction<false, false> | null = null;

/**
 * The one database connection, made the first time it is needed. Exported so the
 * marketing tables (lib/marketing-db.ts) share it instead of opening their own.
 */
export function sql(): NeonQueryFunction<false, false> {
  if (!_sql) _sql = neon(env.DATABASE_URL);
  return _sql;
}

export interface SubscribeRow {
  id: number;
  email: string;
  source: string;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  created_at: string;
}

export interface ReservationRow {
  id: number;
  name: string;
  email: string;
  phone: string | null;
  preferred_date: string | null;
  time_slot: string | null;
  mattresses: string[];
  notes: string | null;
  source: string;
  location: string;
  created_at: string;
}

export interface NotificationRecipient {
  id: number;
  email: string;
  label: string | null;
  created_at: string;
}

export interface SubscribeInput {
  email: string;
  source: string;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
}

export interface ReservationInput {
  name: string;
  email: string;
  phone: string | null;
  preferred_date: string | null;
  time_slot: string | null;
  mattresses: string[];
  notes: string | null;
  source: string;
  location: string;
}

/**
 * Record a subscribe row for attribution. Idempotent on (email, source);
 * `inserted` is false when that exact pair already existed. This is just the
 * log — whether to actually send the welcome email is decided by `claimWelcome`.
 *
 * `id` is the new row's id, so where the signup came from can be saved next to
 * it. Null when nothing was inserted.
 */
export async function insertSubscribe(
  input: SubscribeInput
): Promise<{ inserted: boolean; id: number | null }> {
  const rows = (await sql()`
    insert into subscribes (email, source, utm_source, utm_medium, utm_campaign)
    values (${input.email}, ${input.source}, ${input.utm_source}, ${input.utm_medium}, ${input.utm_campaign})
    on conflict (email, source) do nothing
    returning id
  `) as Array<{ id: number | string }>;
  // bigserial comes back from the driver as a string.
  return rows.length > 0 ? { inserted: true, id: Number(rows[0].id) } : { inserted: false, id: null };
}

/**
 * Atomically claim the one-and-only welcome email for a canonical address.
 * Returns true exactly once per address, for the first caller — every later
 * call (any source, any alias mapping to the same canonical form) returns false.
 *
 * The send-once guarantee lives in the unique constraint, so it is race-proof:
 * concurrent requests for a brand-new victim all hit the same INSERT and only
 * one wins the row. This is what actually closes the mail-bomb vector; a prior
 * SELECT-then-INSERT in the app layer is not atomic on the Neon HTTP driver.
 */
export async function claimWelcome(emailCanonical: string): Promise<boolean> {
  const rows = (await sql()`
    insert into welcomed_emails (email_canonical)
    values (${emailCanonical})
    on conflict (email_canonical) do nothing
    returning email_canonical
  `) as Array<{ email_canonical: string }>;
  return rows.length > 0;
}

export class SlotTakenError extends Error {
  constructor() {
    super('That time slot is already booked.');
    this.name = 'SlotTakenError';
  }
}

/** Inserts the booking and returns its id. */
export async function insertReservation(input: ReservationInput): Promise<number> {
  try {
    const rows = (await sql()`
      insert into reservations
        (name, email, phone, preferred_date, time_slot, mattresses, notes, source, location)
      values
        (${input.name}, ${input.email}, ${input.phone}, ${input.preferred_date},
         ${input.time_slot}, ${input.mattresses}, ${input.notes}, ${input.source}, ${input.location})
      returning id
    `) as Array<{ id: number | string }>;
    // bigserial comes back from the driver as a string.
    return Number(rows[0].id);
  } catch (err: unknown) {
    // Postgres unique-violation code = 23505. The only unique index on this table
    // is reservations_date_slot_uniq, so any 23505 here is the slot-taken case.
    if (err && typeof err === 'object' && 'code' in err && err.code === '23505') {
      throw new SlotTakenError();
    }
    throw err;
  }
}

/** Store the Teams meeting created for a video booking. */
export async function setReservationMeeting(
  id: number,
  meetingUrl: string,
  meetingEventId: string
): Promise<void> {
  await sql()`
    update reservations
       set meeting_url = ${meetingUrl}, meeting_event_id = ${meetingEventId}
     where id = ${id}
  `;
}

export async function getBookedSlots(date: string): Promise<string[]> {
  const rows = (await sql()`
    select time_slot from reservations
    where preferred_date = ${date} and time_slot is not null
  `) as Array<{ time_slot: string }>;
  return rows.map((r) => r.time_slot);
}

// --- Day-of reminder emails --------------------------------------------------

export interface ReminderClaim {
  id: number;
  name: string;
  email: string;
  phone: string | null;
  preferred_date: string;
  time_slot: string | null;
  mattresses: string[];
  notes: string | null;
  source: string;
  location: string;
  /** Teams join link, for video bookings created with automatic links on. */
  meeting_url: string | null;
}

/**
 * Claim every not-yet-reminded reservation for `date` (YYYY-MM-DD, showroom
 * timezone) and return them.
 *
 * The claim is the UPDATE itself: stamping reminder_sent_at inside the same
 * statement that selects the rows means a second cron fire (Vercel retries, a
 * manual re-trigger, two instances) matches nothing and sends nothing. A
 * SELECT-then-UPDATE would not be safe here — the Neon HTTP driver has no
 * transaction spanning two calls, so the window between them is a double-send.
 *
 * Cost of claiming up front: a send that fails is already marked. Callers must
 * hand failed ids back to `releaseReminderClaim` so the next run retries them.
 *
 * preferred_date is cast to text so the caller always gets 'YYYY-MM-DD' rather
 * than a Date that would shift under UTC parsing.
 */
export async function claimRemindersForDate(date: string): Promise<ReminderClaim[]> {
  return (await sql()`
    update reservations
       set reminder_sent_at = now()
     where preferred_date = ${date}::date
       and reminder_sent_at is null
    returning id, name, email, phone,
              to_char(preferred_date, 'YYYY-MM-DD') as preferred_date,
              time_slot, mattresses, notes, source, location, meeting_url
  `) as ReminderClaim[];
}

/** Undo a claim so the next cron run retries that reservation. */
export async function releaseReminderClaim(id: number): Promise<void> {
  await sql()`update reservations set reminder_sent_at = null where id = ${id}`;
}

/**
 * Claim reservations starting within the next `windowMinutes` for the final
 * "starting soon" nudge.
 *
 * The timezone math deliberately runs in Postgres, not JS. `preferred_date +
 * time_slot::time` is a naive local timestamp; `at time zone 'America/Chicago'`
 * resolves it to a real instant using the zone rules in force on that date, so
 * the comparison stays correct across both DST transitions without any offset
 * arithmetic here.
 *
 * Lower bound is `now()` so an appointment is never nudged after it has already
 * started, and a delayed or skipped cron run still catches it late rather than
 * skipping it entirely.
 *
 * Bookings created inside `minAgeMinutes` are excluded: someone who books at
 * 1:50 for a 2:00 slot already has the confirmation in hand, and a "starting
 * soon" email seconds later reads as a glitch.
 */
export async function claimStartingSoon(
  windowMinutes: number,
  minAgeMinutes: number
): Promise<ReminderClaim[]> {
  return (await sql()`
    update reservations
       set final_reminder_sent_at = now()
     where final_reminder_sent_at is null
       and preferred_date is not null
       and time_slot is not null
       and created_at < now() - make_interval(mins => ${minAgeMinutes})
       and ((preferred_date + time_slot::time) at time zone 'America/Chicago')
             between now() and now() + make_interval(mins => ${windowMinutes})
    returning id, name, email, phone,
              to_char(preferred_date, 'YYYY-MM-DD') as preferred_date,
              time_slot, mattresses, notes, source, location, meeting_url
  `) as ReminderClaim[];
}

/** Undo a starting-soon claim so the next run retries that reservation. */
export async function releaseStartingSoonClaim(id: number): Promise<void> {
  await sql()`update reservations set final_reminder_sent_at = null where id = ${id}`;
}

/**
 * Atomic fixed-window rate-limit counter, backed by Postgres so the limit holds
 * across serverless instances (in-memory counters reset per cold start and are
 * useless on Vercel).
 *
 * The window index is baked into the bucket key (`key:windowIndex`), so each
 * window is a fresh INSERT that simply increments — no perpetually-updated hot
 * row, and expired rows fall out of every query. Returns the post-increment
 * count for this window and seconds until it resets.
 */
export async function bumpRateLimit(
  key: string,
  windowSec: number
): Promise<{ count: number; resetSec: number }> {
  const nowMs = Date.now();
  const windowMs = windowSec * 1000;
  const windowIndex = Math.floor(nowMs / windowMs);
  const bucket = `${key}:${windowIndex}`;
  const expiresAt = new Date((windowIndex + 1) * windowMs);

  const rows = (await sql()`
    insert into rate_limits (bucket, count, expires_at)
    values (${bucket}, 1, ${expiresAt.toISOString()})
    on conflict (bucket) do update set count = rate_limits.count + 1
    returning count
  `) as Array<{ count: number }>;

  return {
    count: rows[0]?.count ?? 1,
    resetSec: Math.max(1, Math.ceil((expiresAt.getTime() - nowMs) / 1000)),
  };
}

/** Drop expired rate-limit rows. Index-driven (rate_limits_expires_idx) and
 *  called opportunistically so the table stays bounded without a cron. */
export async function cleanupRateLimits(): Promise<void> {
  await sql()`delete from rate_limits where expires_at < now()`;
}

// --- Notification recipients (DB-managed booking-alert list) -----------------

export async function listNotificationRecipients(): Promise<NotificationRecipient[]> {
  return (await sql()`
    select id, email, label, created_at
    from notification_recipients
    order by created_at asc
  `) as NotificationRecipient[];
}

/** Add a recipient. Idempotent on email; `added` is false if it already existed. */
export async function addNotificationRecipient(
  email: string,
  label: string | null
): Promise<{ added: boolean }> {
  const rows = (await sql()`
    insert into notification_recipients (email, label)
    values (${email}, ${label})
    on conflict (email) do nothing
    returning id
  `) as Array<{ id: number }>;
  return { added: rows.length > 0 };
}

export async function removeNotificationRecipient(id: number): Promise<void> {
  await sql()`delete from notification_recipients where id = ${id}`;
}

export async function listSubscribes(limit = 200): Promise<SubscribeRow[]> {
  return (await sql()`
    select id, email, source, utm_source, utm_medium, utm_campaign, created_at
    from subscribes
    order by created_at desc
    limit ${limit}
  `) as SubscribeRow[];
}

export async function listReservations(limit = 200): Promise<ReservationRow[]> {
  return (await sql()`
    select id, name, email, phone, preferred_date, time_slot, mattresses, notes,
           source, location, created_at
    from reservations
    order by created_at desc
    limit ${limit}
  `) as ReservationRow[];
}

// For CSV export — no limit. If row counts grow past ~50k, switch to streaming.
export async function listAllSubscribes(): Promise<SubscribeRow[]> {
  return (await sql()`
    select id, email, source, utm_source, utm_medium, utm_campaign, created_at
    from subscribes
    order by created_at desc
  `) as SubscribeRow[];
}

export async function listAllReservations(): Promise<ReservationRow[]> {
  return (await sql()`
    select id, name, email, phone, preferred_date, time_slot, mattresses, notes,
           source, location, created_at
    from reservations
    order by created_at desc
  `) as ReservationRow[];
}

// --- Online orders and the shopping steps before them ------------------------
// Tables in lib/shop-tables.mjs. Written through lib/shop-record.ts, never from
// a route directly: that is what keeps a database problem away from customers.

export interface WebOrderInput {
  stripe_session_id: string;
  order_number: string;
  stripe_payment_intent_id: string | null;
  /** ISO time. */
  paid_at: string;
  fulfillment: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  ship_name: string | null;
  ship_line1: string | null;
  ship_line2: string | null;
  ship_city: string | null;
  ship_state: string | null;
  ship_postal_code: string | null;
  currency: string;
  subtotal_cents: number;
  discount_cents: number;
  shipping_cents: number;
  tax_cents: number;
  total_cents: number;
  channel: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  came_from: string | null;
  items: Array<{
    line_no: number;
    product_id: string | null;
    name: string;
    size: string | null;
    quantity: number;
    subtotal_cents: number;
    discount_cents: number;
  }>;
}

export interface WebOrderRow extends Omit<WebOrderInput, 'paid_at' | 'items'> {
  paid_at: Date;
  /** e.g. ["Studio Go, Queen x 1"] */
  items: string[];
  /** Refunds that went through or are on their way. */
  refunded_cents: number;
}

export interface RefundInput {
  stripe_refund_id: string;
  stripe_payment_intent_id: string;
  amount_cents: number;
  status: string;
  reason: string | null;
  /** ISO time. */
  refunded_at: string;
}

export interface ShopEventInput {
  event_id: string;
  event: 'view' | 'add_to_cart' | 'checkout';
  items: Array<{ product_id: string; name: string; size: string; quantity: number; price_cents: number }>;
  value_cents: number;
  order_number: string | null;
  channel: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  utm_term: string | null;
  referrer: string | null;
  landing: string | null;
}

export interface ShopEventRow extends Omit<ShopEventInput, 'items'> {
  created_at: Date;
  items: string[];
}

export interface ChannelSummary {
  channel: string;
  views: number;
  carts: number;
  checkouts: number;
  orders: number;
  /** Paid, less refunds. */
  sales_cents: number;
}

function isMissingTable(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === '42P01');
}

/** Run a write, creating the shop tables first if this database has none yet. */
async function withShopTables(write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    // One transaction behind a lock: two visitors arriving together after the
    // release must not both create the tables.
    await sql().transaction([
      sql().query(`select pg_advisory_xact_lock(hashtext('busby shop tables'))`),
      ...SHOP_TABLES.map((statement) => sql().query(statement)),
    ]);
    await write();
  }
}

/** Until the first write the tables do not exist, which reads the same as empty. */
async function readShopTables<T>(read: () => Promise<unknown>): Promise<T[]> {
  try {
    return (await read()) as T[];
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

/**
 * Save a paid order and its items. The Checkout Session id is the key, so the
 * order-confirmed page, the webhook and the nightly check can all report the
 * same order and it is saved once. One statement, so never half an order.
 */
export async function insertWebOrder(o: WebOrderInput): Promise<void> {
  await withShopTables(
    () => sql()`
      with saved as (
        insert into web_orders
          (stripe_session_id, order_number, stripe_payment_intent_id, paid_at, fulfillment,
           name, email, phone,
           ship_name, ship_line1, ship_line2, ship_city, ship_state, ship_postal_code,
           currency, subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents,
           channel, utm_source, utm_medium, utm_campaign, utm_content, came_from)
        values
          (${o.stripe_session_id}, ${o.order_number}, ${o.stripe_payment_intent_id}, ${o.paid_at}, ${o.fulfillment},
           ${o.name}, ${o.email}, ${o.phone},
           ${o.ship_name}, ${o.ship_line1}, ${o.ship_line2}, ${o.ship_city}, ${o.ship_state}, ${o.ship_postal_code},
           ${o.currency}, ${o.subtotal_cents}, ${o.discount_cents}, ${o.shipping_cents}, ${o.tax_cents}, ${o.total_cents},
           ${o.channel}, ${o.utm_source}, ${o.utm_medium}, ${o.utm_campaign}, ${o.utm_content}, ${o.came_from})
        on conflict (stripe_session_id) do nothing
        returning stripe_session_id
      )
      insert into web_order_items
        (stripe_session_id, line_no, product_id, name, size, quantity, subtotal_cents, discount_cents)
      select saved.stripe_session_id, i.line_no, i.product_id, i.name, i.size, i.quantity, i.subtotal_cents, i.discount_cents
        from saved,
             jsonb_to_recordset(${JSON.stringify(o.items)}::jsonb) as i
               (line_no int, product_id text, name text, size text, quantity int, subtotal_cents int, discount_cents int)
    `
  );
}

/** Save a refund next to its order, or update its status. Does nothing for a payment that is not a saved order. */
export async function insertRefund(r: RefundInput): Promise<void> {
  await withShopTables(
    () => sql()`
      insert into web_order_refunds
        (stripe_refund_id, stripe_session_id, amount_cents, status, reason, refunded_at)
      select ${r.stripe_refund_id}, stripe_session_id, ${r.amount_cents}::int, ${r.status}, ${r.reason}, ${r.refunded_at}::timestamptz
        from web_orders
       where stripe_payment_intent_id = ${r.stripe_payment_intent_id}
      on conflict (stripe_refund_id) do update set status = excluded.status
    `
  );
}

export async function insertShopEvent(e: ShopEventInput): Promise<void> {
  await withShopTables(
    () => sql()`
      insert into shop_events
        (event_id, event, items, value_cents, order_number,
         channel, utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer, landing)
      values
        (${e.event_id}, ${e.event}, ${JSON.stringify(e.items)}::jsonb, ${e.value_cents}, ${e.order_number},
         ${e.channel}, ${e.utm_source}, ${e.utm_medium}, ${e.utm_campaign}, ${e.utm_content}, ${e.utm_term},
         ${e.referrer}, ${e.landing})
      on conflict (event_id) do nothing
    `
  );
}

/** Newest first. `limit` null is everything, for the CSV export. */
export async function listWebOrders(limit: number | null): Promise<WebOrderRow[]> {
  return readShopTables<WebOrderRow>(
    () => sql()`
      select o.*,
             coalesce((select array_agg(i.name || coalesce(', ' || i.size, '') || ' x ' || i.quantity order by i.line_no)
                         from web_order_items i
                        where i.stripe_session_id = o.stripe_session_id), '{}') as items,
             coalesce((select sum(r.amount_cents)
                         from web_order_refunds r
                        where r.stripe_session_id = o.stripe_session_id
                          and r.status not in ('failed', 'canceled')), 0)::int as refunded_cents
        from web_orders o
       order by o.paid_at desc
       limit ${limit}::int
    `
  );
}

/** Newest first. `limit` null is everything, for the CSV export. */
export async function listShopEvents(limit: number | null): Promise<ShopEventRow[]> {
  return readShopTables<ShopEventRow>(
    () => sql()`
      select event_id, event, value_cents, order_number, channel, utm_source, utm_medium, utm_campaign,
             utm_content, utm_term, referrer, landing, created_at,
             array(select (i->>'name') || ', ' || (i->>'size') || ' x ' || (i->>'quantity')
                     from jsonb_array_elements(items) i) as items
        from shop_events
       order by created_at desc
       limit ${limit}::int
    `
  );
}

/** Shopping steps, orders and sales of the last `days` days, by where visitors came from. */
export async function summarizeShopByChannel(days: number): Promise<ChannelSummary[]> {
  return readShopTables<ChannelSummary>(
    () => sql()`
      with steps as (
        select coalesce(channel, 'Unknown') as channel,
               count(*) filter (where event = 'view')        as views,
               count(*) filter (where event = 'add_to_cart') as carts,
               count(*) filter (where event = 'checkout')    as checkouts
          from shop_events
         where created_at > now() - make_interval(days => ${days}::int)
         group by 1
      ), refunds as (
        select stripe_session_id, sum(amount_cents) as cents
          from web_order_refunds
         where status not in ('failed', 'canceled')
         group by 1
      ), sales as (
        select coalesce(o.channel, 'Unknown') as channel,
               count(*) as orders,
               sum(o.total_cents - coalesce(r.cents, 0)) as sales_cents
          from web_orders o
          left join refunds r using (stripe_session_id)
         where o.paid_at > now() - make_interval(days => ${days}::int)
         group by 1
      )
      select channel,
             coalesce(views, 0)::int       as views,
             coalesce(carts, 0)::int       as carts,
             coalesce(checkouts, 0)::int   as checkouts,
             coalesce(orders, 0)::int      as orders,
             coalesce(sales_cents, 0)::int as sales_cents
        from steps full join sales using (channel)
       order by sales_cents desc, checkouts desc, views desc
    `
  );
}
