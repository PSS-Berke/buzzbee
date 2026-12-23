'use client';

import { useEffect } from 'react';
import {
  adsConversion,
  bookingValueUsd,
  leadParams,
  rememberBooked,
  scheduleData,
  type BookingFacts,
} from '@/lib/booking-shapes';
import { BOOKING_OFFERS, parseOffer } from '@/lib/consult';
import { takeBookingHandoff } from '@/lib/handoff';
import { firstTime, google, googleUserData, meta } from '@/lib/tracker';

/** Send what there is to send for booking `eid`, if this browser has just made it. */
function countBooking(eid: string): void {
  // Taking the note also removes it, so it can only ever be used once.
  const booked = takeBookingHandoff(eid);
  if (!booked) return;
  // They have a visit coming: the home page stops asking them to book one.
  rememberBooked();
  if (booked.duplicate) return;
  // One more guard, kept for longer than the note: this booking is never
  // counted a second time by this browser.
  if (!firstTime(eid)) return;

  // What the form itself said about the booking, not what the address says.
  const offer = booked.mode === 'virtual' ? undefined : parseOffer(booked.offer);
  const page = offer ? BOOKING_OFFERS[offer] : undefined;
  const value = bookingValueUsd();
  const facts: BookingFacts = { mode: booked.mode, offer, value };

  if (!booked.leadSent) google('generate_lead', leadParams(eid, facts));
  if (page) google(page.gaEvent, { booking_type: booked.mode });

  meta('Schedule', scheduleData(facts), { eventId: eid });
  if (page) meta(page.metaEvent, { booking_type: booked.mode }, { custom: true });

  // Last, so the hashed contact details handed to the Google tag here travel
  // with this conversion and with nothing sent before it.
  const ads = adsConversion(process.env.NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO?.trim(), eid, value, booked.match);
  if (ads) {
    googleUserData(ads.userData);
    google('conversion', ads.params);
  }
}

/**
 * Counts a booking, once, on /appointment/confirmed. Every booking form opens
 * this page, so all of them are counted in one place.
 *
 * It counts only a booking this browser has just made. The form leaves a note
 * when the server says the booking is saved (lib/handoff.ts), and this takes
 * the note. No note, nothing counted: a reload, the back button, a link opened
 * on another device or passed to a friend, a hand-typed address and a robot
 * that the server turned away all show the page and count nothing. Nor does a
 * booking the server marks `duplicate`: the visitor's own, made and counted
 * from another form a moment before.
 *
 * What is sent, each through lib/tracker.ts, so only on the live site and only
 * for a visitor who is not staff and has not opted out:
 * - Google Analytics `generate_lead`, unless the server said it reports that
 *   itself (`leadSent`). Google cannot merge two copies, so there is one owner.
 * - Meta `Schedule`, with the booking's id. The server sends the same event
 *   with the same id (lib/booking-events.ts), and Meta keeps one of the two.
 * - For a booking made on an ad landing page: that page's own Google Analytics
 *   event (e.g. `sale_booking`) and Meta event (e.g. `SaleBooking`). After a
 *   booking on the senior page the pixel here holds no contact details, so
 *   `SeniorBooking` goes out without any (lib/booking-shapes.ts).
 * - The Google Ads booking conversion, with the customer's hashed email and
 *   phone, when NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO is set. Without it the
 *   site sends Google Ads nothing of its own for a booking.
 *
 * NEXT_PUBLIC_BOOKING_VALUE_USD, when set, puts that value on `generate_lead`,
 * `Schedule` and the Google Ads conversion. The server reads the same setting,
 * so its copies carry the same amount.
 *
 * `eid` is the booking's id from the page address, already checked by the page.
 */
export default function BookingConfirmedTracker({ eid }: { eid?: string }) {
  useEffect(() => {
    if (!eid) return;
    try {
      countBooking(eid);
    } catch {
      // The customer is looking at "You're booked". A count that fails must
      // never take that page away from them.
    }
  }, [eid]);
  return null;
}
