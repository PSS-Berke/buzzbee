// The SQL behind scripts/erase-person.mjs: find everything the site holds about
// one person by their email address, and remove the tracking kept next to it.
//
// A plain .mjs file with the database passed in (`q`, a tagged template like the
// site's own), so the hand-run script and the tests share it:
// tests/tracking-policy.spec.ts runs every statement here against a real
// Postgres before anyone runs it on the live one.
//
// What is removed: where each of the person's bookings, orders and signups came
// from (`tracking_context`, with its ad click ids and Google and Meta browser
// ids), what happened at their visits (`booking_outcomes`), and the lines about
// them in the log of sends (`tracking_sends`).
// What stays: the bookings, orders and signups themselves. Those are the
// business's own records and are not this script's to delete.

/** Until the first booking after the tracking release, the marketing tables may not exist. That reads as nothing held. */
async function orNone(read) {
  try {
    return await read();
  } catch (err) {
    if (err && typeof err === 'object' && err.code === '42P01') return [];
    throw err;
  }
}

/**
 * Everything held about the person with this email address. Letter case and
 * spaces around the address do not matter.
 *
 * @param q the database, as a tagged template
 * @param {string} email
 */
export async function findPerson(q, email) {
  const address = String(email).trim().toLowerCase();

  const reservations = await q`
    select id::text as id,
           to_char(created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as booked_on,
           to_char(preferred_date, 'YYYY-MM-DD') as visit_on,
           source
      from reservations
     where lower(email) = ${address}
     order by created_at
  `;
  const subscribes = await q`
    select id::text as id,
           to_char(created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as signed_up_on,
           source
      from subscribes
     where lower(email) = ${address}
     order by created_at
  `;
  const orders = await orNone(
    () => q`
      select order_number, stripe_session_id, stripe_payment_intent_id,
             to_char(paid_at at time zone 'America/Chicago', 'YYYY-MM-DD') as paid_on
        from web_orders
       where lower(email) = ${address}
       order by paid_at
    `
  );

  const bookingRefs = reservations.map((r) => r.id);
  const signupRefs = subscribes.map((s) => s.id);
  const orderRefs = orders.map((o) => o.order_number);
  const sessionIds = orders.map((o) => o.stripe_session_id);

  // `marker` is true for the empty "opted out" row an earlier run of the
  // script left on a booking (see `eraseTracking`). That row is not tracking,
  // so it is not listed and not removed again.
  const saved = await orNone(
    () => q`
      select kind, ref, event_id,
             (opted_out and event_id is null
              and ga_client_id is null and ga_session_id is null and fbp is null and fbc is null
              and click_ids = '{}'::jsonb and touches = '[]'::jsonb
              and channel is null and channel_group is null and utm_source is null
              and referrer is null and landing is null and page is null
              and device is null and region is null) as marker
        from tracking_context
       where (kind = 'booking' and ref = any(${bookingRefs}::text[]))
          or (kind = 'signup' and ref = any(${signupRefs}::text[]))
          or (kind = 'checkout' and ref = any(${orderRefs}::text[]))
       order by kind, ref
    `
  );
  const contexts = saved.filter((c) => !c.marker).map(({ kind, ref, event_id }) => ({ kind, ref, event_id }));
  // Bookings with no row at all (made before origins were saved). They hold no
  // tracking, but they have no "do not report" marker yet either.
  const unmarked = bookingRefs.filter((ref) => !saved.some((c) => c.kind === 'booking' && c.ref === ref));
  const outcomes = await orNone(
    () => q`
      select reservation_id::text as reservation_id, outcome
        from booking_outcomes
       where reservation_id::text = any(${bookingRefs}::text[])
       order by reservation_id
    `
  );
  const refunds = await orNone(
    () => q`select stripe_refund_id from web_order_refunds where stripe_session_id = any(${sessionIds}::text[])`
  );

  // The log of sends names a conversion by one of these: the id shared with
  // Google and Meta, the order number, the refund's id, "signup-<id>" for an
  // email signup, and the reservation id (alone, or as "sale-<id>") for what
  // happened in the showroom.
  const sendRefs = [
    ...new Set([
      ...contexts.map((c) => c.event_id).filter(Boolean),
      ...orderRefs,
      ...refunds.map((r) => r.stripe_refund_id),
      ...signupRefs.map((id) => `signup-${id}`),
      ...bookingRefs,
      ...bookingRefs.map((id) => `sale-${id}`),
    ]),
  ];
  const sends = await orNone(
    () => q`
      select platform, event, ref, state
        from tracking_sends
       where ref = any(${sendRefs}::text[])
       order by platform, event, ref
    `
  );

  return {
    email: address,
    reservations,
    subscribes,
    orders,
    contexts,
    outcomes,
    sends,
    unmarked,
    bookingRefs,
    signupRefs,
    orderRefs,
    sendRefs,
  };
}

async function countOf(run) {
  const rows = await orNone(run);
  return Number(rows[0]?.n ?? 0);
}

/**
 * Remove the tracking kept for the person `findPerson` found: exactly the rows
 * it listed. Returns how many went from each table. Safe to run again: the
 * second time finds nothing left to remove.
 *
 * Each booking is left with an empty row that says only "opted out"
 * (`markers` counts the ones newly made). Without it, a booking that staff
 * later mark as "Bought" would have nothing on record to say this person must
 * not be reported to Google or Meta. The row holds no id, no ad click and no
 * origin.
 *
 * @param q the database, as a tagged template
 * @param found what `findPerson` returned
 */
export async function eraseTracking(q, found) {
  const { bookingRefs, sendRefs } = found;
  const kinds = found.contexts.map((c) => c.kind);
  const refs = found.contexts.map((c) => c.ref);

  const contexts = await countOf(
    () => q`
      with gone as (
        delete from tracking_context
         where (kind, ref) in (select w.kind, w.ref from unnest(${kinds}::text[], ${refs}::text[]) as w(kind, ref))
        returning 1
      )
      select count(*)::int as n from gone
    `
  );
  const outcomes = await countOf(
    () => q`
      with gone as (
        delete from booking_outcomes where reservation_id::text = any(${bookingRefs}::text[]) returning 1
      )
      select count(*)::int as n from gone
    `
  );
  const sends = await countOf(
    () => q`
      with gone as (delete from tracking_sends where ref = any(${sendRefs}::text[]) returning 1)
      select count(*)::int as n from gone
    `
  );
  const markers = await countOf(
    () => q`
      with made as (
        insert into tracking_context (kind, ref, opted_out)
        select 'booking', b.ref, true from unnest(${bookingRefs}::text[]) as b(ref)
        on conflict (kind, ref) do nothing
        returning 1
      )
      select count(*)::int as n from made
    `
  );

  return { contexts, outcomes, sends, markers };
}
