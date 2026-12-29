import type { Metadata } from 'next';
import { SITE_URL, DEFAULT_OG_IMAGE } from '@/lib/site';
import { sale } from '@/data/sale';

const description = sale.active
  ? 'Ask about the $599 Studio Go at a free visit to the Busby showroom in Elmhurst, and compare it with our showroom beds at 30% off.'
  : 'Ask about the $599 Studio Go at a free visit to the Busby showroom in Elmhurst, and compare it with our showroom beds.';

export const metadata: Metadata = {
  title: 'Studio Go $599 Mattress | Book a Visit | Busby Elmhurst',
  description,
  alternates: { canonical: `${SITE_URL}/studio-go-booking` },
  // Link cards in Instagram DMs and Facebook read these. Without them the page
  // shares as the home page.
  openGraph: {
    type: 'website',
    siteName: 'Busby',
    title: 'Studio Go $599 Mattress | Book a Visit | Busby Elmhurst',
    description,
    url: `${SITE_URL}/studio-go-booking`,
    images: [DEFAULT_OG_IMAGE],
  },
  // Studio Go Booking: landing page for the Google Ads "Studio Go" campaign.
  // Kept out of the index so it never competes with /studio-go.
  robots: { index: false, follow: false },
};

export default function StudioGoBookingLayout({ children }: { children: React.ReactNode }) {
  return children;
}
