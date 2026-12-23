// The one database question the booking route asks for tracking: "is the
// booking that holds this time slot this same visitor's own, made a moment ago?"
//
// The function takes the database as its first argument (`q`, see
// lib/sql-types.ts). On the site that is the live connection, handed over by
// lib/booking-events.ts. In tests/tracking-booking-sql.spec.ts it is a real
// Postgres inside the test, so the statement has been run for real before it ships.

import type { Q } from './sql-types';

/** A booking counts as "the one just made" for this long. */
export const OWN_BOOKING_MINUTES = 30;

/**
 * The id of the reservation for this date and time slot, if the same email
 * address made it in the last 30 minutes. Null otherwise.
 *
 * Why: a phone can lose its signal after the booking is saved but before the
 * answer arrives. The visitor presses the button again and is told "that time
 * was just taken", by their own booking. They then pick another time and we
 * hold two slots and count two bookings for one visit. With this, the second
 * press is recognised and answered with "you are booked".
 *
 * Only a recent booking by the same address counts: somebody else's booking of
 * that slot, or an old one of the visitor's own, is still "taken".
 */
export async function findOwnRecentBooking(q: Q, date: string, slot: string, email: string): Promise<number | null> {
  const rows = await q<{ id: number }>`
    select id::int as id
      from reservations
     where preferred_date = ${date}::date
       and time_slot = ${slot}
       and lower(email) = lower(trim(${email}))
       and created_at > now() - (${OWN_BOOKING_MINUTES}::int * interval '1 minute')
     order by created_at desc
     limit 1
  `;
  return rows.length ? Number(rows[0].id) : null;
}
