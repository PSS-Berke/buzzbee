'use client';

import { useEffect } from 'react';
import { captureTouch } from '@/lib/attribution';

/**
 * Remembers where this visitor came from (ad click ids, UTM tags, referring
 * site) on every full page load, so a booking made later, on any page, can
 * say which ad brought them. See lib/attribution.ts.
 */
export default function AttributionCapture() {
  useEffect(() => {
    captureTouch();
  }, []);
  return null;
}
