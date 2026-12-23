// Everything the tracking health page and the daily alert email decide or say,
// kept apart from the database and from the server's settings so tests can check
// each case with plain values: the plain names of platforms, events and
// outcomes, the table of sends, when the team gets an email and what it reads,
// which settings count as switched on, and the owner's account checklist.
//
// The queries are lib/health-queries.ts. The page is
// app/admin/marketing/health/page.tsx and the email is sent by lib/health-alert.ts.

import type { HealthPlatform, IdentifierCoverage, SendEnd, SendStat, UnsentBookings } from './health-queries';

// ── Plain names ─────────────────────────────────────────────────────────────

export const PLATFORMS: readonly HealthPlatform[] = ['ga4', 'meta'];

const PLATFORM_NAMES: Record<string, string> = { ga4: 'Google Analytics', meta: 'Meta' };

/** "ga4" -> "Google Analytics". A name the log holds that we do not know is shown as it is. */
export function platformName(platform: string): string {
  return PLATFORM_NAMES[platform] ?? platform;
}

/** How a send ended, in the order the table shows them, with the word staff see. */
export const SEND_ENDS: ReadonlyArray<{ state: SendEnd; name: string }> = [
  { state: 'ok', name: 'Delivered' },
  { state: 'failed', name: 'Failed' },
  { state: 'unknown', name: 'No answer' },
  { state: 'skipped', name: 'Skipped' },
];

/** What each event in the log is, in the words the rest of the admin uses. Keyed "platform:event". */
const SEND_NAMES: Record<string, string> = {
  'ga4:generate_lead': 'Booking',
  'meta:Schedule': 'Booking',
  'ga4:purchase': 'Online order',
  'meta:Purchase': 'Online order',
  'ga4:refund': 'Refund',
  'meta:Lead': 'Email signup',
  'ga4:qualify_lead': 'Showed up',
  'ga4:close_convert_lead': 'Showroom sale',
  'meta:store_purchase': 'Showroom sale',
};

/** "Booking" for ga4 generate_lead, and so on. Undefined for an event with no plain name yet. */
export function sendName(platform: string, event: string): string | undefined {
  return SEND_NAMES[`${platform}:${event}`];
}

// ── The table of sends ──────────────────────────────────────────────────────

export type SendCounts = Record<SendEnd, number>;

export interface SendTableRow {
  platform: string;
  event: string;
  /** The last 7 days. */
  week: SendCounts;
  /** The last 30 days. */
  month: SendCounts;
}

function noCounts(): SendCounts {
  return { ok: 0, failed: 0, unknown: 0, skipped: 0 };
}

/**
 * One row per platform and event, with the counts of the last 7 and the last 30
 * days side by side. Sorted by platform, then event, so a row keeps its place
 * from one visit to the next.
 */
export function sendTable(week: readonly SendStat[], month: readonly SendStat[]): SendTableRow[] {
  const rows = new Map<string, SendTableRow>();
  const rowFor = (s: SendStat): SendTableRow => {
    const key = `${s.platform}\u0000${s.event}`;
    let row = rows.get(key);
    if (!row) {
      row = { platform: s.platform, event: s.event, week: noCounts(), month: noCounts() };
      rows.set(key, row);
    }
    return row;
  };
  const add = (stats: readonly SendStat[], span: 'week' | 'month') => {
    for (const s of stats) {
      const n = Number(s.n);
      if (!(s.state in noCounts()) || !Number.isFinite(n)) continue;
      rowFor(s)[span][s.state] += n;
    }
  };
  add(week, 'week');
  add(month, 'month');
  return [...rows.values()].sort((a, b) => a.platform.localeCompare(b.platform) || a.event.localeCompare(b.event));
}

/** A share as a whole percent, or null when there is nothing to take a share of. */
export function percent(part: number, whole: number): number | null {
  if (!(whole > 0)) return null;
  return Math.round((Math.min(Math.max(part, 0), whole) / whole) * 100);
}

/** The four things a booking can be matched by, as rows for the page. */
export function coverageRows(c: IdentifierCoverage): Array<{ name: string; count: number; of: number; percent: number | null }> {
  const row = (name: string, count: number) => ({ name, count, of: c.matchable, percent: percent(count, c.matchable) });
  return [
    row('Google Analytics browser id', c.gaClientId),
    row('Meta browser id', c.fbp),
    row('Meta ad click', c.fbc),
    row('Ad click id, any platform', c.clickId),
  ];
}

// ── The daily alert ─────────────────────────────────────────────────────────

/** When the team is emailed. */
export const ALERT = {
  /** This many sends to one platform that failed or got no answer... */
  failures: 3,
  /** ...within this many hours. */
  failureHours: 24,
  /** Bookings this recent must each have reached every platform that is switched on. */
  bookingHours: 48,
} as const;

export type AlertFinding =
  | { kind: 'failures'; platform: string; failed: number; noAnswer: number }
  | { kind: 'unsent'; platform: string; missing: number; bookings: number };

export interface AlertInput {
  /** The platforms whose password is set. Nothing is expected at the others. */
  configured: readonly string[];
  /** The log of sends of the last 24 hours (`sendStats`). */
  recent: readonly SendStat[];
  /** The bookings of the last 48 hours held against each platform (`recentBookingsWithoutSend`). */
  bookings: readonly UnsentBookings[];
}

/**
 * What is wrong, if anything. An empty answer means no email.
 *
 * Two things are worth an email: a platform that is switched on failed or did
 * not answer three or more times in a day, or it is switched on and a booking
 * of the last two days never reached it. A platform that is not switched on is
 * never reported: nothing was meant to go there.
 */
export function trackingAlert(input: AlertInput): AlertFinding[] {
  const findings: AlertFinding[] = [];
  const configured = [...new Set(input.configured)].sort();

  for (const platform of configured) {
    let failed = 0;
    let noAnswer = 0;
    for (const s of input.recent) {
      if (s.platform !== platform) continue;
      const n = Number(s.n);
      if (!Number.isFinite(n) || n <= 0) continue;
      if (s.state === 'failed') failed += n;
      if (s.state === 'unknown') noAnswer += n;
    }
    if (failed + noAnswer >= ALERT.failures) findings.push({ kind: 'failures', platform, failed, noAnswer });
  }

  for (const platform of configured) {
    const held = input.bookings.find((b) => b.platform === platform);
    if (held && held.missing > 0) {
      findings.push({ kind: 'unsent', platform, missing: held.missing, bookings: held.bookings });
    }
  }
  return findings;
}

function count(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** One finding as one plain sentence. */
export function findingLine(f: AlertFinding): string {
  const who = platformName(f.platform);
  if (f.kind === 'unsent') {
    return `${who}: ${f.missing} of ${count(f.bookings, 'booking')} from the last ${ALERT.bookingHours} hours did not arrive.`;
  }
  const parts = [
    f.failed > 0 ? `${count(f.failed, 'send')} failed` : '',
    f.noAnswer > 0 ? `${f.failed > 0 ? f.noAnswer : count(f.noAnswer, 'send')} got no answer` : '',
  ].filter(Boolean);
  return `${who}: ${parts.join(' and ')} in the last ${ALERT.failureHours} hours.`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The alert email: one line per finding and a link to the health page. Plain on
 * purpose. It is read on a phone by someone who only needs to know where to look.
 */
export function trackingAlertEmail(
  findings: readonly AlertFinding[],
  healthUrl: string
): { subject: string; html: string; text: string } {
  const lines = findings.map(findingLine);
  const who = [...new Set(findings.map((f) => platformName(f.platform)))];
  const subject = `Tracking needs a look: ${who.join(' and ')}`;

  const text = ['Busby tracking needs a look.', '', ...lines, '', `Open tracking health: ${healthUrl}`].join('\n');

  const font = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;";
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body style="margin:0;padding:0;background:#f4f4f5;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f4f5;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:560px;max-width:560px;background:#ffffff;border:1px solid #e6dccd;border-radius:12px;">
          <tr>
            <td style="padding:24px 28px 0 28px;">
              <div style="font-family:Georgia,'Times New Roman',serif;font-weight:700;letter-spacing:0.26em;font-size:12px;color:#8a8174;">BUSBY · INTERNAL</div>
              <h1 style="margin:10px 0 0 0;font-family:Georgia,'Times New Roman',serif;font-weight:400;font-size:24px;color:#203552;">Tracking needs a look</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:14px 28px 0 28px;${font}font-size:15px;line-height:1.6;color:#203552;">
              ${lines.map((line) => `<p style="margin:0 0 8px 0;">${escapeHtml(line)}</p>`).join('\n              ')}
            </td>
          </tr>
          <tr>
            <td style="padding:12px 28px 24px 28px;${font}font-size:15px;">
              <a href="${escapeHtml(healthUrl)}" style="color:#203552;font-weight:600;">Open tracking health</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, html, text };
}

// ── What is switched on ─────────────────────────────────────────────────────

export interface Switch {
  /** The setting's name in Vercel. */
  env: string;
  /** What it does, in a few words. */
  label: string;
  /**
   * What makes it "on". `set`: any value. `on`: the word "on" exactly. `amount`:
   * a dollar amount above zero.
   */
  needs: 'set' | 'on' | 'amount';
}

/** Every setting that switches part of the tracking on, in the order the page lists them. */
export const SWITCHES: readonly Switch[] = [
  { env: 'GA_MP_API_SECRET', label: 'Bookings and orders reach Google Analytics from the server', needs: 'set' },
  { env: 'META_CAPI_TOKEN', label: 'Bookings, shopping steps and orders reach Meta from the server', needs: 'set' },
  { env: 'NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO', label: 'A booking counts as a Google Ads conversion', needs: 'set' },
  { env: 'GOOGLE_ADS_PURCHASE_SEND_TO', label: 'An online order counts as a Google Ads conversion', needs: 'set' },
  { env: 'NEXT_PUBLIC_BOOKING_VALUE_USD', label: 'A booking carries a dollar value', needs: 'amount' },
  { env: 'TRACK_SIGNUP_LEADS', label: 'Email signups reach Meta as leads', needs: 'on' },
  { env: 'TRACK_STORE_SALES', label: 'Showroom sales reach Meta and Google Analytics', needs: 'on' },
  { env: 'GOOGLE_ADS_SALE_CONVERSION_NAME', label: 'Showroom sale files use your own conversion name', needs: 'set' },
  { env: 'STRIPE_WEBHOOK_SECRET', label: 'An order is counted even if the buyer closes the tab', needs: 'set' },
  { env: 'CRON_SECRET', label: 'The nightly order check, clean-up and alert email run', needs: 'set' },
];

export interface SwitchState {
  /** How the setting is written on the page: its name, with "=on" when that exact word is needed. */
  name: string;
  label: string;
  on: boolean;
}

function isOn(needs: Switch['needs'], value: string | undefined): boolean {
  const v = value?.trim();
  if (!v) return false;
  if (needs === 'on') return v === 'on';
  if (needs === 'amount') return Number(v) > 0;
  return true;
}

/**
 * Which switches are on, given the server's settings. Only yes or no comes out
 * of here: a password or a token never reaches the page, not even its length.
 */
export function switchStates(env: Record<string, string | undefined>): SwitchState[] {
  return SWITCHES.map((s) => ({
    name: s.needs === 'on' ? `${s.env}=on` : s.env,
    label: s.label,
    on: isOn(s.needs, env[s.env]),
  }));
}

// ── The owner's account checklist ───────────────────────────────────────────

export interface ChecklistGroup {
  /** The account the items are set in. */
  account: string;
  items: ReadonlyArray<{ check: string; where: string }>;
}

/**
 * Settings in the Google, Meta and Vercel accounts that the site relies on and
 * cannot see. A fixed list: the page reads no account and remembers no ticks.
 */
export const OWNER_CHECKLIST: readonly ChecklistGroup[] = [
  {
    account: 'Google Ads',
    items: [
      {
        check: 'Only one primary booking conversion, before the booking setting above goes on',
        where: 'Goals › Conversions › Summary',
      },
      { check: 'Only one primary purchase conversion', where: 'Goals › Conversions › Summary' },
      { check: 'Enhanced conversions on, customer data terms accepted', where: 'Goals › Settings › Customer data use' },
      {
        check: 'One way to import showroom sales, and only one: the file upload or Data Manager',
        where: 'Goals › Conversions › Uploads, or Tools › Data manager',
      },
    ],
  },
  {
    account: 'Google Analytics',
    items: [
      {
        check: 'Key events: generate_lead, purchase, sign_up, qualify_lead, close_convert_lead',
        where: 'Admin › Data display › Key events',
      },
      // Every word the site's events carry besides Google's own (lib/events.ts,
      // and `sent_from` on what the server sends). Google keeps a word it has
      // not been told about out of its reports. Two lines so each stays short.
      {
        check: 'Custom dimensions: booking_page, booking_type, lead_source, offer, error_code, step_number, sent_from',
        where: 'Admin › Data display › Custom definitions',
      },
      {
        check: 'More custom dimensions: placement, cta, method, target, network, video_id',
        where: 'Admin › Data display › Custom definitions',
      },
      {
        check: 'Page changes based on browser history events: on',
        where: 'Admin › Data streams › Busby › Enhanced measurement › Page views › Show advanced settings',
      },
      {
        check: 'Google signals and data sharing set the way the privacy policy says',
        where: 'Admin › Data collection, and Admin › Account details › Data sharing settings',
      },
    ],
  },
  {
    account: 'Meta',
    items: [
      { check: 'Automatic advanced matching: off', where: 'Events Manager › Busby Website › Settings › Automatic advanced matching' },
      { check: 'Data source category shows no restriction', where: 'Events Manager › Busby Website › Settings › Data restrictions' },
      {
        check: 'Offline events tracked for the dataset, before the first showroom sale is sent',
        where: 'Events Manager › Busby Website › Settings, and the ad account’s tracking settings',
      },
      // The site keeps the senior page apart from customers' details in what it
      // sends (lib/booking-shapes.ts), but Meta's own pixel still loads there.
      // Whether a page for guests 65 and older should carry it is the owner's call.
      {
        check: 'Pixel still runs on /senior-booking (guests 65 and older): keep or remove',
        where: 'Events Manager › Busby Website › Overview, the SeniorBooking event',
      },
    ],
  },
  {
    account: 'Vercel',
    items: [
      {
        check: 'Each setting above that should be on is set for Production, then the site redeployed',
        where: 'Project › Settings › Environment Variables',
      },
    ],
  },
];

// ── Sample data ─────────────────────────────────────────────────────────────

/** Everything the page shows that comes from the server's settings or the database. Null: that read failed. */
export interface HealthData {
  switches: SwitchState[];
  week: SendStat[] | null;
  month: SendStat[] | null;
  lastOk: Array<{ platform: string; at: Date }> | null;
  coverage: IdentifierCoverage | null;
}

/**
 * A made-up but believable page, for checking the layout without a database
 * (?demo=1, never on the live site). Fixed, so two looks at it match.
 */
export const HEALTH_SAMPLE: HealthData = {
  switches: SWITCHES.map((s, i) => ({
    name: s.needs === 'on' ? `${s.env}=on` : s.env,
    label: s.label,
    // A realistic mix: the two passwords and the housekeeping are set, the newer extras are not.
    on: ![2, 4, 6, 7].includes(i),
  })),
  week: [
    { platform: 'ga4', event: 'generate_lead', state: 'ok', n: 11 },
    { platform: 'ga4', event: 'generate_lead', state: 'skipped', n: 3 },
    { platform: 'ga4', event: 'purchase', state: 'ok', n: 2 },
    { platform: 'meta', event: 'Lead', state: 'ok', n: 6 },
    { platform: 'meta', event: 'Purchase', state: 'ok', n: 2 },
    { platform: 'meta', event: 'Schedule', state: 'ok', n: 10 },
    { platform: 'meta', event: 'Schedule', state: 'failed', n: 1 },
    { platform: 'meta', event: 'Schedule', state: 'skipped', n: 3 },
  ],
  month: [
    { platform: 'ga4', event: 'generate_lead', state: 'ok', n: 46 },
    { platform: 'ga4', event: 'generate_lead', state: 'unknown', n: 1 },
    { platform: 'ga4', event: 'generate_lead', state: 'skipped', n: 9 },
    { platform: 'ga4', event: 'purchase', state: 'ok', n: 7 },
    { platform: 'ga4', event: 'refund', state: 'ok', n: 1 },
    { platform: 'meta', event: 'Lead', state: 'ok', n: 21 },
    { platform: 'meta', event: 'Lead', state: 'skipped', n: 4 },
    { platform: 'meta', event: 'Purchase', state: 'ok', n: 7 },
    { platform: 'meta', event: 'Schedule', state: 'ok', n: 44 },
    { platform: 'meta', event: 'Schedule', state: 'failed', n: 2 },
    { platform: 'meta', event: 'Schedule', state: 'unknown', n: 1 },
    { platform: 'meta', event: 'Schedule', state: 'skipped', n: 9 },
    { platform: 'meta', event: 'store_purchase', state: 'ok', n: 3 },
  ],
  lastOk: [
    { platform: 'ga4', at: new Date('2026-12-22T21:14:00Z') },
    { platform: 'meta', at: new Date('2026-12-22T23:41:00Z') },
  ],
  coverage: {
    bookings: 58,
    saved: 56,
    optedOut: 8,
    internal: 2,
    matchable: 46,
    gaClientId: 39,
    fbp: 36,
    fbc: 14,
    clickId: 21,
  },
};
