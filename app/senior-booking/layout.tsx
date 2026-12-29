import type { Metadata } from 'next';
import { SITE_URL, DEFAULT_OG_IMAGE } from '@/lib/site';
import { sale, seniorDiscount } from '@/data/sale';

const title = seniorDiscount.active
  ? 'Senior Discount: $300 Off Your Bed | Busby Elmhurst'
  : 'Book a Private Showroom Visit | Busby Elmhurst';
const description = seniorDiscount.active
  ? `Book a private visit to the Busby showroom in Elmhurst. Guests 65 and older get ${sale.active ? 'an extra $300 off any showroom bed, on top of 30% off through December 31' : '$300 off any showroom bed'}.`
  : 'Book a free private visit to the Busby mattress showroom in Elmhurst. One visit at a time, with free parking right outside.';

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: `${SITE_URL}/senior-booking` },
  // Link cards in Instagram DMs and Facebook read these. Without them the page
  // shares as the home page.
  openGraph: {
    type: 'website',
    siteName: 'Busby',
    title,
    description,
    url: `${SITE_URL}/senior-booking`,
    images: [DEFAULT_OG_IMAGE],
  },
  // Senior Booking: the landing page for the senior discount ads. Kept out of
  // the index (like /book-a-fitting) so it only gets traffic we send it.
  robots: { index: false, follow: false },
};

export default function SeniorBookingLayout({ children }: { children: React.ReactNode }) {
  return children;
}
