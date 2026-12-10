import type { Metadata } from 'next';
import { SITE_URL, DEFAULT_OG_IMAGE } from '@/lib/site';

export const metadata: Metadata = {
  title: 'Year-End Sale: 30% Off Showroom Beds | Busby Elmhurst',
  description:
    'Book a private visit to the Busby showroom in Elmhurst. Every showroom bed is 30% off through December 31, with an extra 10% off on Wednesdays and Saturdays.',
  alternates: { canonical: `${SITE_URL}/sale-booking` },
  // Link cards in Instagram DMs and Facebook read these. Without them the page
  // shares as the home page.
  openGraph: {
    type: 'website',
    siteName: 'Busby',
    title: 'Year-End Sale: 30% Off Showroom Beds | Busby Elmhurst',
    description:
      'Book a private visit to the Busby showroom in Elmhurst. Every showroom bed is 30% off through December 31, with an extra 10% off on Wednesdays and Saturdays.',
    url: `${SITE_URL}/sale-booking`,
    images: [DEFAULT_OG_IMAGE],
  },
  // Sale Booking: landing page for the Google Ads "Sale" campaign. Kept out of
  // the index so it only gets traffic we send it.
  robots: { index: false, follow: false },
};

export default function SaleBookingLayout({ children }: { children: React.ReactNode }) {
  return children;
}
