import PrivateVisitLanding from '@/components/booking/PrivateVisitLanding';

// Elmhurst Booking: landing page for Google Ads "BUS | Search | Elmhurst
// Local". Bookings made here are saved with source `elmhurst-booking` and
// tagged on /appointment/confirmed (?offer=local), so they count on their own.

export default function ElmhurstBookingPage() {
  return <PrivateVisitLanding offer="local" />;
}
