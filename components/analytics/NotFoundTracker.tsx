'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { trackPageNotFound } from '@/lib/events';

/**
 * Reports that a visitor landed on the "Page Not Found" screen, so a dead link
 * in an ad, an email or a social post shows up in the numbers instead of
 * quietly losing people. Google already records which address it was, as part
 * of the page view, so nothing is sent with the event.
 *
 * Once per missing address. The last address reported is remembered, so the
 * effect running a second time for the same screen does not count it twice.
 */
export default function NotFoundTracker() {
  const pathname = usePathname();
  const reported = useRef<string | null>(null);

  useEffect(() => {
    if (reported.current === pathname) return;
    reported.current = pathname;
    trackPageNotFound();
  }, [pathname]);

  return null;
}
