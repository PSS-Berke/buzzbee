'use client';

import { useEffect, useRef } from 'react';
import { BOOKING_OFFERS, type BookingOffer } from '@/lib/consult';
import { google } from '@/lib/tracker';

/**
 * Counts a visit to a booking landing page, so each page's ads can be judged
 * on visits as well as bookings: one Google Analytics event named after the
 * page, e.g. `sale_booking_view`.
 *
 * Meta is not sent anything for this. It used to get `ViewContent`, the event
 * that means "looked at a product" everywhere else on the site, and the two
 * meanings were mixed in Meta's reports. Meta already counts the visit itself
 * as a page view.
 */
export default function BookingPageView({ offer }: { offer: BookingOffer }) {
  const counted = useRef(false);
  useEffect(() => {
    // Once for each time the page is shown, however often React runs this.
    if (counted.current) return;
    counted.current = true;
    try {
      google(`${BOOKING_OFFERS[offer].gaEvent}_view`);
    } catch {
      /* counting a visit must never break the page it counts */
    }
  }, [offer]);
  return null;
}
