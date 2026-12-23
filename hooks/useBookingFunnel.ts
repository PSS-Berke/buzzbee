'use client';

import { useEffect, useRef, useState } from 'react';
import {
  openConfirmation,
  reportStep,
  sendBooking,
  type BookedReply,
  type BookingOutcome,
} from '@/lib/booking-client';
import type { BookingErrorCode } from '@/lib/booking-shapes';
import type { BookingOffer, ConsultMode } from '@/lib/consult';
import { uuid } from '@/lib/tracker';
import type { BookingSurface } from '@/lib/tracking-config';

/**
 * The steps of a booking form, reported the same way by all four forms, so the
 * reports can show where visitors give up: saw the form, started it, picked a
 * day, picked a time, sent it, and what went wrong if something did.
 *
 * `surface` says which form this is. A step never says what was picked or
 * typed: not the day, not the time, not a word of the notes.
 *
 * It also holds the form's booking key: one random key for each time the form
 * is put on screen. Sending the same form twice sends the same key, which is
 * how the server knows a second press is the same booking and not a new one.
 */
export function useBookingFunnel(
  surface: BookingSurface,
  opts: {
    /** The ad landing page this form is on, if any. */
    offer?: BookingOffer;
    /** False for a form that reports being shown some other way (the home pop-up). */
    countView?: boolean;
  } = {}
) {
  const { offer, countView = true } = opts;
  const [bookingKey] = useState(() => uuid());
  const viewed = useRef(false);
  const started = useRef(false);
  const lastDate = useRef('');
  const lastSlot = useRef('');

  // Once for each time the form is shown, however often React runs this.
  useEffect(() => {
    if (!countView || viewed.current) return;
    viewed.current = true;
    reportStep('view', { surface, offer });
  }, [countView, surface, offer]);

  /** The visitor touched the form. Counted once; every later step calls it first, so "started" always comes before them. */
  const start = () => {
    if (started.current) return;
    started.current = true;
    reportStep('form_start', { surface, offer });
  };

  /** The visitor switched between a showroom visit and a video call. */
  const modeToggled = (mode: ConsultMode) => {
    start();
    reportStep('mode_toggle', { surface, offer, mode });
  };

  /** The visitor chose a day that can be booked. Choosing the same day again is not a new step. */
  const datePicked = (date: string) => {
    if (!date || date === lastDate.current) return;
    lastDate.current = date;
    start();
    reportStep('date_pick', { surface, offer });
  };

  /** The visitor chose a time. Pressing the same time again is not a new step. */
  const slotPicked = (date: string, slot: string) => {
    const picked = `${date} ${slot}`;
    if (!slot || picked === lastSlot.current) return;
    lastSlot.current = picked;
    start();
    reportStep('slot_pick', { surface, offer });
  };

  /** Something stopped the booking. `code` is one fixed word, never the message on screen. */
  const failed = (code: BookingErrorCode, mode: ConsultMode) => {
    reportStep('error', { surface, offer, mode, code });
  };

  /** Send the booking, reporting that it was sent and, if it did not go through, why. */
  const send = async (fields: Record<string, unknown>, mode: ConsultMode): Promise<BookingOutcome> => {
    start();
    reportStep('submit', { surface, offer, mode });
    const outcome = await sendBooking(bookingKey, fields);
    if (outcome.kind !== 'booked') failed(outcome.code, mode);
    return outcome;
  };

  /** The booking is saved: open the confirmation page, which does the counting. */
  const confirm = (reply: BookedReply, booking: { date: string; slot: string; mode: ConsultMode }) => {
    openConfirmation(reply, { ...booking, offer });
  };

  return { start, modeToggled, datePicked, slotPicked, failed, send, confirm };
}
