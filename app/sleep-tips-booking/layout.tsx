import type { Metadata } from 'next';
import { SITE_URL } from '@/lib/site';

export const metadata: Metadata = {
  title: 'Sleep Tips from Robert | Book a Free Visit | Busby Elmhurst',
  description:
    'Simple tips for a TV in the bedroom from Robert Taglianetti, founder of Sleep6 and Busby. Bring your sleep questions to a free visit at our Elmhurst showroom.',
  alternates: { canonical: `${SITE_URL}/sleep-tips-booking` },
  // Sleep Tips Booking: landing page for the boosted Instagram post about a TV
  // in the bedroom. Kept out of the index; it only exists for the ad.
  robots: { index: false, follow: false },
};

export default function SleepTipsBookingLayout({ children }: { children: React.ReactNode }) {
  return children;
}
