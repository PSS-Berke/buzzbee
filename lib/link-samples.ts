// Made-up rows for the "Links and QR" and "Ad spend" admin pages, shown when a
// page is opened with ?demo=1 anywhere but the live site. They exist so the
// layout can be checked without a database. Every page that shows them says
// "Sample data" at the top.

import type { ShortLinkWithClicks } from './link-queries';
import type { SpendCoverageRow, SpendMonthRow, UnmatchedSpendRow } from './spend-queries';

/** True when a page should show sample rows: `?demo=1`, and never on the live site. */
export function sampleMode(demo: string | string[] | undefined): boolean {
  return process.env.VERCEL_ENV !== 'production' && demo === '1';
}

const at = (iso: string) => new Date(iso);

export const SAMPLE_LINKS: ShortLinkWithClicks[] = [
  {
    slug: 'winter-sale',
    path: '/sale-booking',
    label: 'Winter sale mailer, 60126 and 60181',
    utm_source: 'busby',
    utm_medium: 'direct_mail',
    utm_campaign: 'winter-sale-2026',
    utm_content: 'postcard-a',
    utm_term: null,
    created_at: at('2026-12-01T16:20:00Z'),
    archived_at: null,
    clicks_30d: 184,
    clicks_all: 184,
  },
  {
    slug: 'k7m2xq9',
    path: '/studio-go',
    label: 'Studio Go bed tag in the showroom',
    utm_source: 'showroom',
    utm_medium: 'qr',
    utm_campaign: 'studio-go-floor',
    utm_content: null,
    utm_term: null,
    created_at: at('2026-11-18T19:05:00Z'),
    archived_at: null,
    clicks_30d: 41,
    clicks_all: 97,
  },
  {
    slug: 'ig-sleep-quiz',
    path: '/quiz',
    label: null,
    utm_source: 'instagram',
    utm_medium: 'paid_social',
    utm_campaign: 'sleep-quiz',
    utm_content: 'reel-2',
    utm_term: null,
    created_at: at('2026-11-02T15:40:00Z'),
    archived_at: null,
    clicks_30d: 612,
    clicks_all: 1438,
  },
  {
    slug: 'elmhurst-chamber',
    path: '/locations/elmhurst',
    label: 'Chamber of commerce directory',
    utm_source: 'partner',
    utm_medium: 'referral',
    utm_campaign: 'elmhurst-chamber',
    utm_content: null,
    utm_term: null,
    created_at: at('2026-09-14T14:00:00Z'),
    archived_at: null,
    clicks_30d: 0,
    clicks_all: 23,
  },
  {
    slug: 'fall-open-house',
    path: '/appointment',
    label: 'Open house flyer',
    utm_source: 'busby',
    utm_medium: 'flyer',
    utm_campaign: 'fall-open-house',
    utm_content: null,
    utm_term: null,
    created_at: at('2026-08-20T17:30:00Z'),
    archived_at: at('2026-10-31T21:00:00Z'),
    clicks_30d: 0,
    clicks_all: 58,
  },
];

export const SAMPLE_SPEND_COVERAGE: SpendCoverageRow[] = [
  { platform: 'google', first_day: '2026-07-01', last_day: '2026-12-21' },
  { platform: 'meta', first_day: '2026-07-01', last_day: '2026-12-09' },
  { platform: 'other', first_day: '2026-12-01', last_day: '2026-12-01' },
];

export const SAMPLE_SPEND_MONTHS: SpendMonthRow[] = [
  { month: '2026-12', platform: 'google', cost_cents: 286_450, clicks: 1904, impressions: 61_220, campaigns: 3 },
  { month: '2026-12', platform: 'meta', cost_cents: 71_300, clicks: 655, impressions: 48_910, campaigns: 2 },
  { month: '2026-12', platform: 'other', cost_cents: 120_000, clicks: null, impressions: null, campaigns: 1 },
  { month: '2026-11', platform: 'google', cost_cents: 402_118, clicks: 2760, impressions: 88_430, campaigns: 3 },
  { month: '2026-11', platform: 'meta', cost_cents: 215_890, clicks: 1912, impressions: 143_200, campaigns: 3 },
  { month: '2026-10', platform: 'google', cost_cents: 377_005, clicks: 2511, impressions: 80_950, campaigns: 2 },
  { month: '2026-10', platform: 'meta', cost_cents: 198_440, clicks: 1730, impressions: 131_870, campaigns: 2 },
];

export const SAMPLE_UNMATCHED_SPEND: UnmatchedSpendRow[] = [
  {
    platform: 'meta',
    campaign_key: '120215550000010003',
    campaign: 'Holiday Reels | Broad',
    cost_cents: 48_210,
    first_day: '2026-11-20',
    last_day: '2026-12-09',
  },
  {
    platform: 'other',
    campaign_key: 'winter mailer',
    campaign: 'Winter Mailer',
    cost_cents: 120_000,
    first_day: '2026-12-01',
    last_day: '2026-12-01',
  },
  {
    platform: 'google',
    campaign_key: '21500000007',
    campaign: 'Display | Remarketing',
    cost_cents: 9_415,
    first_day: '2026-10-03',
    last_day: '2026-10-28',
  },
];
