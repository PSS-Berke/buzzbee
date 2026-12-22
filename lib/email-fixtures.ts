import type { OrderPayload, ReservationPayload } from './email';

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

export const SAMPLE_ORDER: OrderPayload = {
  sessionId: 'cs_test_a1B2c3D4e5F6g7H8i9J0',
  paymentIntentId: 'pi_3SampleOrder000001',
  livemode: false,
  createdAt: '2026-12-21T17:42:00.000Z',
  name: 'Avery Chen',
  email: 'avery@example.com',
  phone: '+16305550142',
  fulfillment: 'ship',
  shippingName: 'Avery Chen',
  shippingAddress: ['123 Main St', 'Apt 4', 'Elmhurst, IL, 60126'],
  items: [
    { name: 'Studio 10 - Queen', quantity: 1, unitAmount: 175200, lineTotal: 175200 },
    { name: 'Mattress Encasement - Queen', quantity: 1, unitAmount: 12900, lineTotal: 12900 },
  ],
  subtotal: 188100,
  discount: 0,
  shipping: 0,
  tax: 18810,
  total: 206910,
  currency: 'usd',
  orderNumber: 'BB-261221-7KQ2MX',
  cameFrom: 'Instagram ad (campaign "yearend-buy", ad "studio-go", landed on /studio-go, Dec 21)',
};

export const SAMPLE_PICKUP_ORDER: OrderPayload = {
  ...SAMPLE_ORDER,
  fulfillment: 'pickup',
  shippingName: null,
  shippingAddress: null,
  items: [{ name: 'Studio Go - Queen', quantity: 1, unitAmount: 89900, lineTotal: 89900 }],
  subtotal: 89900,
  tax: 8990,
  total: 98890,
};
