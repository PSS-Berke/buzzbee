import type { BookingHandoff } from './tracking-config';

/**
 * The note a booking form leaves for the confirmation page.
 *
 * What this module will do (Step B1 fills it in): the form writes the note to
 * sessionStorage the moment a booking is saved, then opens the confirmation
 * page. That page takes the note (which also removes it) and counts the booking
 * only if the note is there, is for the same booking as the address, and is less
 * than 30 minutes old. So a shared link, a reload or the back button never
 * counts a booking that this browser did not just make.
 *
 * Step A (foundation): the signatures are final. Nothing is written and nothing
 * is found, which is the safe answer: a page that finds no note counts nothing.
 */

/** Leave the note. Placeholder until Step B1: writes nothing. */
export function writeBookingHandoff(h: BookingHandoff): void {
  void h;
}

/**
 * Read the note for booking `eid`, check it, and remove it so it can be used
 * once. Undefined when there is none, it is for another booking, it is too old,
 * or storage is blocked. Placeholder until Step B1: always undefined.
 */
export function takeBookingHandoff(eid: string): BookingHandoff | undefined {
  void eid;
  return undefined;
}
