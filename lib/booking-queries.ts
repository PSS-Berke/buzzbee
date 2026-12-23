// The two database questions the booking route asks for tracking, both only
// when a booking was refused because its time slot is already held:
// "is the booking that holds it this same visitor's own, made a moment ago?"
// and "which form made that booking?"
//
// Each function takes the database as its first argument (`q`, see
// lib/sql-types.ts). On the site that is the live connection, handed over by
// lib/booking-events.ts. In tests/tracking-booking-sql.spec.ts it is a real
// Postgres inside the test, so each statement has been run for real before it ships.

import type { Q } from './sql-types';

/** A booking counts as "the one just made" for this long. */
export const OWN_BOOKING_MINUTES = 30;

/** The visitor's own booking of a slot: its number, and the page it was made on (the reservation's `source`). */
export interface OwnBooking {
  id: number;
  source: string;
}

/**
 * The reservation for this date and time slot, if the same email address made
 * it in the last 30 minutes. Null otherwise.
 *
 * Why: a phone can lose its signal after the booking is saved but before the
 * answer arrives. The visitor presses the button again and is told "that time
 * was just taken", by their own booking. They then pick another time and we
 * hold two slots and count two bookings for one visit. With this, the second
 * press is recognised and answered with "you are booked".
 *
 * Only a recent booking by the same address counts: somebody else's booking of
 * that slot, or an old one of the visitor's own, is still "taken". The `source`
 * comes back with it so the caller can check it is the same kind of booking:
 * a showroom visit already booked is not a video call booked.
 */
export async function findOwnRecentBooking(q: Q, date: string, slot: string, email: string): Promise<OwnBooking | null> {
  const rows = await q<OwnBooking>`
    select id::int as id, source
      from reservations
     where preferred_date = ${date}::date
       and time_slot = ${slot}
       and lower(email) = lower(trim(${email}))
       and created_at > now() - (${OWN_BOOKING_MINUTES}::int * interval '1 minute')
     order by created_at desc
     limit 1
  `;
  return rows.length ? { id: Number(rows[0].id), source: String(rows[0].source) } : null;
}

/**
 * The id a saved booking is known by at Google and Meta ("booking-" and the key
 * of the form that made it), from our own record of the booking. Null when no
 * record was kept for it, or the record holds no id.
 *
 * Why: it tells a second press of the very same form (the same key, so the same
 * id) from the same visitor booking the same slot again on a fresh form.
 */
export async function savedBookingEventId(q: Q, reservationId: number): Promise<string | null> {
  const rows = await q<{ event_id: string | null }>`
    select event_id
      from tracking_context
     where kind = 'booking' and ref = ${String(reservationId)}
  `;
  return rows[0]?.event_id ?? null;
}
