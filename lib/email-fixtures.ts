import type { ReservationPayload } from './email';

export const SAMPLE_SLEEP_GUIDE_TO = 'sample@example.com';

export const SAMPLE_RESERVATION: ReservationPayload = {
  name: 'Avery Chen',
  email: 'avery@example.com',
  phone: '+16305550142',
  preferred_date: '2026-05-17',
  time_slot: '14:00',
  mattresses: ['Beautyrest Black', 'Stearns & Foster Lux Estate'],
  notes: 'Side sleeper, prefer firm. Bringing partner.',
  source: 'product-page',
  location: 'elmhurst',
};

/** A booking from /senior-booking, for previewing the Senior Booking emails. */
export const SAMPLE_SENIOR_RESERVATION: ReservationPayload = {
  ...SAMPLE_RESERVATION,
  mattresses: ['Nod', 'Dream'],
  notes: 'Bringing my daughter.',
  source: 'senior-booking',
};

/** A booking from /sale-booking, for previewing the Sale Booking emails. */
export const SAMPLE_SALE_RESERVATION: ReservationPayload = {
  ...SAMPLE_RESERVATION,
  source: 'sale-booking',
};

/** A national video consultation with an automatic Teams link. */
export const SAMPLE_VIDEO_RESERVATION: ReservationPayload = {
  ...SAMPLE_RESERVATION,
  mattresses: [],
  notes: 'Two twin XLs with adjustable bases.',
  source: 'virtual-national',
  meeting_url: 'https://teams.microsoft.com/l/meetup-join/sample',
};
