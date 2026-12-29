import { Tag } from 'lucide-react';
import BookingLanding from '@/components/booking/BookingLanding';
import PrivateVisitLanding from '@/components/booking/PrivateVisitLanding';
import { midweekExtra, sale } from '@/data/sale';

// Sale Booking: landing page for Google Ads "BUS | Search | Sale". Bookings
// made here are saved with source `sale-booking` and tagged on
// /appointment/confirmed (?offer=sale), so they count on their own.
// With no sale on, old links here get the Wednesday and Saturday offer while
// that runs, else the plain private-visit page.

export default function SaleBookingPage() {
  if (!sale.active) return midweekExtra.active ? <MidweekLanding /> : <PrivateVisitLanding offer="sale" />;

  return (
    <BookingLanding
      offer="sale"
      badge={{ icon: <Tag className="w-4 h-4" aria-hidden="true" />, label: 'Year-end sale' }}
      title={
        <>
          <span className="text-gold">30% off</span> every showroom bed.
        </>
      }
      intro="Through December 31, plus an extra 10% off every Wednesday and Saturday. Book a private visit to our Elmhurst showroom and try every bed before you choose."
      highlights={[
        { value: '30%', label: 'off every showroom bed' },
        { value: 'Dec 31', label: 'last day of the sale' },
        { value: '+10%', label: 'extra off Wednesdays and Saturdays' },
      ]}
      formTitle="Book your sale visit"
      formNote="Takes about a minute. Pick your time and it's confirmed."
      reasonsTitle="Why come in for the sale"
      reasons={[
        {
          title: 'The showroom to yourself',
          body: 'We book one visit at a time. A Sleep Guide meets you at the door, and nobody else is on the floor.',
        },
        {
          title: 'Lie on them properly',
          body: 'Ten minutes a bed, in your own time. It tells you more than a hundred reviews.',
        },
        {
          title: 'Sale prices at the visit',
          body: 'Every showroom bed is 30% off through December 31. Visit on a Wednesday or Saturday and take an extra 10% off the sale price.',
        },
        {
          title: 'Sleep on it at home',
          body: 'Every bed comes with a 100-night home trial and a 10-year warranty.',
        },
      ]}
      finePrint="Applies to showroom beds. Studio Go is not included. The extra 10% comes off the sale price on Wednesdays and Saturdays. Sale ends December 31, 2026."
    />
  );
}

/** The extra 10% on its own, once the sale it was added to is over. */
function MidweekLanding() {
  return (
    <BookingLanding
      offer="sale"
      badge={{ icon: <Tag className="w-4 h-4" aria-hidden="true" />, label: 'Wednesdays and Saturdays' }}
      title={
        <>
          <span className="text-gold">10% off</span> every showroom bed.
        </>
      }
      intro="Every Wednesday and Saturday. Book a private visit to our Elmhurst showroom and try every bed before you choose."
      highlights={[
        { value: '10%', label: 'off on Wednesdays and Saturdays' },
        { value: 'Free', label: 'visit, no obligation' },
        { value: '100', label: 'night home trial' },
      ]}
      formTitle="Book your private visit"
      formNote="Takes about a minute. Pick your time and it's confirmed."
      reasonsTitle="Why come in"
      reasons={[
        {
          title: 'The showroom to yourself',
          body: 'We book one visit at a time. A Sleep Guide meets you at the door, and nobody else is on the floor.',
        },
        {
          title: 'Lie on them properly',
          body: 'Ten minutes a bed, in your own time. It tells you more than a hundred reviews.',
        },
        {
          title: '10% off two days a week',
          body: 'Visit on a Wednesday or Saturday and take 10% off any showroom bed.',
        },
        {
          title: 'Sleep on it at home',
          body: 'Every bed comes with a 100-night home trial and a 10-year warranty.',
        },
      ]}
      finePrint="Applies to showroom beds on Wednesdays and Saturdays. Studio Go is not included."
    />
  );
}
