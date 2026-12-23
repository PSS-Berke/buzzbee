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
// ids), what happened at their visits (`booking_outcomes`), the lines about
// them in the log of sends (`tracking_sends`: their bookings, visits, signups,
// orders and refunds), and the Google click id that bookings made before this
// release carry in their notes.
// What stays: the bookings, orders and signups themselves. Those are the
// business's own records and are not this script's to delete.
// What is left in the tracking's place: an empty row marked "opted out" for
// each booking and each order, which tells the site never to report that
// booking or order again (see `eraseTracking`).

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
 * The "[gclid: ...]" tag bookings used to carry in their notes, with the space
 * before it. The same pattern as `scrubNotesClickIds` in
 * lib/marketing-queries.ts, which clears the tag from every booking once it is
 * 100 days old. Here it goes at once, for one person. A test holds the two
 * patterns to the same result.
 */
const NOTES_CLICK_ID_TAG = '\\s*\\[gclid: [^\\]]*\\]';

/**
 * Which events are logged for each kind of record. What a line is filed under
 * (its `ref`, as `sendOnce` in lib/send-once.ts is called) is noted on each.
 *
 * A line in the log of sends is the person's only when its event AND its ref
 * both match. The ref alone is not enough: a showroom visit is filed under the
 * bare booking number, "7" say, and some other event may one day file
 * something else entirely under a bare "7".
 *
 * A refund is the one kind whose ref cannot be written out beforehand. It is
 * filed under the order's Stripe payment id and the total refunded on that
 * payment by then, "pi_3Abc:5000" (lib/order-shapes.ts `refundRef`), and one
 * payment can be refunded in several goes. So a refund's lines are found by
 * how their ref begins: the payment id and the colon after it.
 */
const SENT_FOR = {
  /** A booking: filed under the id shared with Google and Meta for it. */
  booking: ['generate_lead', 'Schedule'],
  /** What happened in the showroom: filed under the booking's number, or "sale-<number>". */
  visit: ['store_purchase', 'qualify_lead', 'close_convert_lead'],
  /** An email signup: filed under "signup-<id>". */
  signup: ['Lead'],
  /** An online order: filed under the order number. */
  order: ['purchase', 'Purchase'],
  /** A refund: filed under "<the order's payment id>:<total refunded, in cents>". */
  refund: ['refund'],
};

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
           source,
           coalesce(notes like '%[gclid: %', false) as click_id_in_notes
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
  // The payments whose refunds are in the log of sends. An order a promo code made free has none.
  const refundPayments = orders.map((o) => o.stripe_payment_intent_id).filter(Boolean);
  // Bookings whose notes still hold the old click id tag.
  const noteRefs = reservations.filter((r) => r.click_id_in_notes).map((r) => r.id);

  // `marker` is true for the empty "opted out" row an earlier run of the
  // script left on a booking or an order (see `eraseTracking`). That row is
  // not tracking, so it is not listed and not removed again. The site reads
  // an order's row by the same rule (lib/order-queries.ts
  // `ordersMarkedDoNotReport`), and a test holds the two to the same rows.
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
  // The same for orders: no row at all, so no "do not report" marker yet. An
  // order's saved origin goes missing when the database was slow as the
  // checkout opened.
  const unmarkedOrders = orderRefs.filter((ref) => !saved.some((c) => c.kind === 'checkout' && c.ref === ref));
  const outcomes = await orNone(
    () => q`
      select reservation_id::text as reservation_id, outcome
        from booking_outcomes
       where reservation_id::text = any(${bookingRefs}::text[])
       order by reservation_id
    `
  );

  // The person's lines in the log of sends, as (event, ref) pairs: see SENT_FOR.
  // Refunds are not in this list. They are found by their payment, below.
  const sendPairs = [];
  const logged = (events, ref) => {
    for (const event of events) sendPairs.push({ event, ref });
  };
  for (const c of contexts) if (c.event_id) logged(SENT_FOR.booking, c.event_id);
  for (const id of bookingRefs) {
    logged(SENT_FOR.visit, id);
    logged(SENT_FOR.visit, `sale-${id}`);
  }
  for (const id of signupRefs) logged(SENT_FOR.signup, `signup-${id}`);
  for (const number of orderRefs) logged(SENT_FOR.order, number);

  // A refund's line begins with its payment's id and a colon. The beginning of
  // the ref is compared letter for letter with that text. It is never used as
  // a search pattern: a payment id has an underscore in it, which in a pattern
  // would stand for any letter, and another payment's lines could match.
  const sends = await orNone(
    () => q`
      select s.platform, s.event, s.ref, s.state
        from tracking_sends s
       where (s.event, s.ref) in (
               select w.event, w.ref
                 from unnest(${sendPairs.map((p) => p.event)}::text[], ${sendPairs.map((p) => p.ref)}::text[]) as w(event, ref)
             )
          or (s.event = any(${SENT_FOR.refund}::text[])
              and exists (
                select 1
                  from unnest(${refundPayments}::text[]) as p(id)
                 where left(s.ref, length(p.id) + 1) = p.id || ':'
              ))
       order by s.platform, s.event, s.ref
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
    unmarkedOrders,
    noteRefs,
    bookingRefs,
    signupRefs,
    orderRefs,
    sendPairs,
    refundPayments,
  };
}

async function countOf(run) {
  const rows = await orNone(run);
  return Number(rows[0]?.n ?? 0);
}

/**
 * Remove the tracking kept for the person `findPerson` found. Returns how many
 * rows went from each place (`notes` counts the bookings whose notes lost
 * their click id tag). Safe to run again: the second time finds nothing left.
 *
 * Each booking is left with an empty row that says only "opted out"
 * (`markers` counts the ones newly made). Without it, a booking that staff
 * later mark as "Bought" would have nothing on record to say this person must
 * not be reported to Google or Meta. The row holds no id, no ad click and no
 * origin.
 *
 * Each order is left with the same empty row (`orderMarkers`). The site looks
 * for a refund's line in the log of sends to know that Google was told of it.
 * This script removes that line. Without the marker, the nightly order check
 * would take the refund for one nobody reported and send it to Google a second
 * time, with the buyer's Google id from the order's notes at Stripe, and the
 * line would be back in the log. With it, no refund on the order is reported
 * again, by the nightly check or by a notice from Stripe (lib/order-queries.ts
 * `ordersMarkedDoNotReport`).
 *
 * The order of the steps matters. Each is its own statement, so a run can stop
 * between two of them (a dropped connection, say). Stopped anywhere, the next
 * run picks up what is left.
 * - The orders' markers are made first, before anything leaves the log of
 *   sends. So there is no moment at which an order has neither its refund's
 *   line nor its marker, and the nightly check cannot run into one. An order's
 *   lines are found by its number and its payment, which the order itself
 *   holds, so its saved origin can go before them.
 * - The log of sends goes before the bookings' saved origins, because its
 *   lines for a booking can only be found through the id kept in that origin:
 *   once the origin is gone, a second run could not find them.
 * - The bookings' and signups' saved origins go last, just before the
 *   bookings' markers.
 *
 * @param q the database, as a tagged template
 * @param found what `findPerson` returned
 */
export async function eraseTracking(q, found) {
  const { bookingRefs, orderRefs, noteRefs, sendPairs, refundPayments } = found;

  /** Delete some of the saved origins `findPerson` listed. With none to delete, the database is not asked. */
  const removeOrigins = (origins) => {
    if (!origins.length) return 0;
    return countOf(
      () => q`
        with gone as (
          delete from tracking_context
           where (kind, ref) in (
                   select w.kind, w.ref
                     from unnest(${origins.map((c) => c.kind)}::text[], ${origins.map((c) => c.ref)}::text[]) as w(kind, ref)
                 )
          returning 1
        )
        select count(*)::int as n from gone
      `
    );
  };
  /** Leave the empty "opted out" row on each of these bookings or orders that has no row yet. */
  const mark = (kind, refs) => {
    if (!refs.length) return 0;
    return countOf(
      () => q`
        with made as (
          insert into tracking_context (kind, ref, opted_out)
          select ${kind}::text, b.ref, true from unnest(${refs}::text[]) as b(ref)
          on conflict (kind, ref) do nothing
          returning 1
        )
        select count(*)::int as n from made
      `
    );
  };

  const orderOrigins = await removeOrigins(found.contexts.filter((c) => c.kind === 'checkout'));
  const orderMarkers = await mark('checkout', orderRefs);

  // The same two ways of finding a line as in `findPerson`: the pairs written
  // out, and a refund by the payment id its ref begins with.
  const sends = await countOf(
    () => q`
      with gone as (
        delete from tracking_sends s
         where (s.event, s.ref) in (
                 select w.event, w.ref
                   from unnest(${sendPairs.map((p) => p.event)}::text[], ${sendPairs.map((p) => p.ref)}::text[]) as w(event, ref)
               )
            or (s.event = any(${SENT_FOR.refund}::text[])
                and exists (
                  select 1
                    from unnest(${refundPayments}::text[]) as p(id)
                   where left(s.ref, length(p.id) + 1) = p.id || ':'
                ))
        returning 1
      )
      select count(*)::int as n from gone
    `
  );
  // The rest of the notes stays; notes that held nothing else become empty.
  const notes = await countOf(
    () => q`
      with done as (
        update reservations
           set notes = nullif(btrim(regexp_replace(notes, ${NOTES_CLICK_ID_TAG}, '', 'g')), '')
         where id::text = any(${noteRefs}::text[])
           and notes like '%[gclid: %'
        returning 1
      )
      select count(*)::int as n from done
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
  const otherOrigins = await removeOrigins(found.contexts.filter((c) => c.kind !== 'checkout'));
  const markers = await mark('booking', bookingRefs);

  return { contexts: orderOrigins + otherOrigins, outcomes, sends, notes, markers, orderMarkers };
}
