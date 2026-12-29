import 'server-only';
import {
  renderAdminOrderEmail,
  renderAdminReservationEmail,
  renderUserReminderEmail,
  renderUserReservationEmail,
  renderUserSleepGuideEmail,
  renderUserStartingSoonEmail,
} from '@/lib/email';
import {
  SAMPLE_ORDER,
  SAMPLE_PICKUP_ORDER,
  SAMPLE_RESERVATION,
  SAMPLE_SALE_RESERVATION,
  SAMPLE_SENIOR_RESERVATION,
  SAMPLE_SLEEP_GUIDE_TO,
  SAMPLE_VIDEO_RESERVATION,
} from '@/lib/email-fixtures';

export interface EmailTemplateMeta {
  title: string;
  description: string;
  recipient: string;
  trigger: string;
  render: () => { subject: string; html: string };
}

export const EMAIL_TEMPLATES: Record<string, EmailTemplateMeta> = {
  'user-sleep-guide': {
    title: 'User — sleep guide welcome',
    description: 'Long-form sleep guide sent to new subscribers on first signup only.',
    recipient: 'New subscriber',
    trigger: 'POST /api/subscribe (first signup)',
    render: () => renderUserSleepGuideEmail(SAMPLE_SLEEP_GUIDE_TO),
  },
  'user-reservation': {
    title: 'User — reservation confirmation',
    description: "Confirmation sent to the visitor with date, address, and 'add to calendar' link.",
    recipient: 'Reservation submitter',
    trigger: 'POST /api/reserve',
    render: () => renderUserReservationEmail(SAMPLE_RESERVATION),
  },
  'user-reservation-senior': {
    title: 'User — Senior Booking confirmation',
    description:
      'The reservation confirmation for a booking from /senior-booking, with the $300 senior discount card under the date while that discount is on (data/sale.ts).',
    recipient: 'Reservation submitter',
    trigger: 'POST /api/reserve (source senior-booking)',
    render: () => renderUserReservationEmail(SAMPLE_SENIOR_RESERVATION),
  },
  'user-reservation-sale': {
    title: 'User — Sale Booking confirmation',
    description:
      'The reservation confirmation for a booking from /sale-booking, with the 30% year-end sale card under the date while the sale in data/sale.ts is on.',
    recipient: 'Reservation submitter',
    trigger: 'POST /api/reserve (source sale-booking)',
    render: () => renderUserReservationEmail(SAMPLE_SALE_RESERVATION),
  },
  'user-reminder': {
    title: 'User — day-of reminder',
    description:
      'Short reminder sent the morning of the visit with the time, address, and a call/directions button.',
    recipient: 'Reservation submitter',
    trigger: 'GET /api/cron/reminders (daily, 8am Central)',
    render: () => renderUserReminderEmail(SAMPLE_RESERVATION),
  },
  'user-starting-soon': {
    title: 'User — starting soon (final nudge)',
    description:
      'Sent ~15 minutes before the appointment. Deliberately minimal: time, address, directions, and a tap-to-call button.',
    recipient: 'Reservation submitter',
    trigger: 'GET /api/cron/reminders-soon (every 5 min)',
    render: () => renderUserStartingSoonEmail(SAMPLE_RESERVATION),
  },
  'admin-reservation': {
    title: 'Internal — new booking notification',
    description:
      'Sent to the team on every booking with the visitor’s details. Reply-to is the customer, so a reply reaches them directly.',
    recipient: 'RESERVATIONS_INBOX_EMAIL (team)',
    trigger: 'POST /api/reserve (every booking)',
    render: () => renderAdminReservationEmail(SAMPLE_RESERVATION),
  },
  'admin-reservation-sale': {
    title: 'Internal — Sale Booking notification',
    description:
      'The team notification for a booking from /sale-booking. Subject and Type name the page; Elmhurst, Studio Go and Sleep Tips bookings read the same with their own page name.',
    recipient: 'RESERVATIONS_INBOX_EMAIL (team)',
    trigger: 'POST /api/reserve (source sale-booking, elmhurst-booking, studio-go-booking or sleep-tips-booking)',
    render: () => renderAdminReservationEmail(SAMPLE_SALE_RESERVATION),
  },
  'admin-reservation-senior': {
    title: 'Internal — Senior Booking notification',
    description:
      'The team notification for a booking from /senior-booking. Subject and Type say to take the extra $300 off while that discount is on (data/sale.ts).',
    recipient: 'RESERVATIONS_INBOX_EMAIL (team)',
    trigger: 'POST /api/reserve (source senior-booking)',
    render: () => renderAdminReservationEmail(SAMPLE_SENIOR_RESERVATION),
  },
  'user-video-reservation': {
    title: 'User — video call confirmation',
    description: 'Confirmation for a video booking, with the Teams join link.',
    recipient: 'Video call submitter',
    trigger: 'POST /api/reserve (video booking)',
    render: () => renderUserReservationEmail(SAMPLE_VIDEO_RESERVATION),
  },
  'user-video-reminder': {
    title: 'User — video call day-of reminder',
    description: 'Morning-of reminder for a video booking: join link instead of the address.',
    recipient: 'Video call submitter',
    trigger: 'GET /api/cron/reminders (daily, 8am Central)',
    render: () => renderUserReminderEmail(SAMPLE_VIDEO_RESERVATION),
  },
  'user-video-starting-soon': {
    title: 'User — video call starting soon',
    description: 'Final nudge for a video booking: a join button and a tap-to-call button.',
    recipient: 'Video call submitter',
    trigger: 'GET /api/cron/reminders-soon (every 5 min)',
    render: () => renderUserStartingSoonEmail(SAMPLE_VIDEO_RESERVATION),
  },
  'admin-video-reservation': {
    title: 'Internal — new video call notification',
    description: 'Team alert for a video booking, with the join link and hosting note.',
    recipient: 'RESERVATIONS_INBOX_EMAIL (team)',
    trigger: 'POST /api/reserve (video booking)',
    render: () => renderAdminReservationEmail(SAMPLE_VIDEO_RESERVATION),
  },
  'admin-order': {
    title: 'Internal — new web order',
    description:
      'Sent to the team when a Stripe checkout is paid: items, totals, customer, and where it goes. Reply-to is the customer.',
    recipient: 'Booking alert list (team)',
    trigger: 'Order-confirmed page, with the Stripe webhook as backup',
    render: () => renderAdminOrderEmail(SAMPLE_ORDER),
  },
  'admin-order-pickup': {
    title: 'Internal — new Studio Go pickup order',
    description: 'The order email for a Studio Go store pickup; the subject says PICKUP.',
    recipient: 'Booking alert list (team)',
    trigger: 'Order-confirmed page, with the Stripe webhook as backup',
    render: () => renderAdminOrderEmail(SAMPLE_PICKUP_ORDER),
  },
};

export type TemplateKey = keyof typeof EMAIL_TEMPLATES;
