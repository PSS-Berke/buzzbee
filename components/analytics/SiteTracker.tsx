'use client';

import { useEffect } from 'react';
import { ensureArrival } from '@/lib/tracker';

/**
 * The site-wide listener for what visitors do.
 *
 * What this component will do (Step B1 fills it in): remember where the visitor
 * came from, then watch for the clicks worth counting anywhere on the site
 * (phone, text and email links, directions, social links, marked buttons,
 * videos) and report each through lib/events.ts, so pages need no tracking code
 * of their own. It also renews the opt-out cookie once a day and shows the
 * on-page event list when that is switched on.
 *
 * Step A (foundation): it does what AttributionCapture does today, remember
 * where the visitor came from on every full page load, and nothing else. It is
 * not in the layout yet; Step B1 puts it there in place of AttributionCapture.
 */
export default function SiteTracker() {
  useEffect(() => {
    ensureArrival();
  }, []);
  return null;
}
