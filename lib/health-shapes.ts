// Everything the tracking health page and the daily alert email decide or say,
// kept apart from the database and from the server's settings so tests can check
// each case with plain values: the plain names of platforms, events, outcomes
// and reasons, the table of sends, when the team gets an email and what it
// reads, which settings are on, off or set to something the site cannot use,
// and the owner's account checklist.
//
// The queries are lib/health-queries.ts. The page is
// app/admin/marketing/health/page.tsx and the email is sent by lib/health-alert.ts.

import { adsSendTo, parseBookingValue } from './booking-shapes';
import type {
  FailureReason,
  HealthPlatform,
  IdentifierCoverage,
  SendEnd,
  SendProblem,
  SendStat,
  SkipReason,
  UnsentBookings,
} from './health-queries';
import { DEFAULT_CONVERSION_NAME, conversionName } from './offline-conversions';
import { GOOGLE_ADS_ID } from './tracking-config';

// ── Plain names ─────────────────────────────────────────────────────────────

export const PLATFORMS: readonly HealthPlatform[] = ['ga4', 'meta'];

const PLATFORM_NAMES: Record<string, string> = { ga4: 'Google Analytics', meta: 'Meta' };

/** "ga4" -> "Google Analytics". A name the log holds that we do not know is shown as it is. */
export function platformName(platform: string): string {
  return PLATFORM_NAMES[platform] ?? platform;
}

/**
 * How a send ended, in the order the table shows them, with the word staff see.
 *
 * "Accepted", not "Delivered": all the log knows is that the platform answered
 * "fine". Google Analytics answers that to anything, a wrong password
 * included, so the word must not promise that the booking shows up in a report.
 * The checklist below has the step that does prove it.
 */
export const SEND_ENDS: ReadonlyArray<{ state: SendEnd; name: string }> = [
  { state: 'ok', name: 'Accepted' },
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

/**
 * The one word the log keeps for why a send was skipped, failed or got no
 * answer (lib/send-shapes.ts `machineWord`), in plain words. The words come
 * from the code that sends, not from a visitor or from a platform's message.
 */
const REASON_NAMES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    // Deliberately not sent.
    opted_out: 'Visitor opted out',
    internal: 'Staff browser',
    bot: 'Robot',
    cross_site: 'Sent from another site',
    test_order: 'Stripe test order',
    not_live: 'Order opened on a preview',
    too_old: 'Too old to send',
    no_secret: 'Password not set',
    not_production: 'Not the live site',
    no_context: 'Origin was not saved',
    no_client_id: 'No Google Analytics browser id',
    other: 'Another reason',
    // Went wrong.
    rejected: 'Refused by the platform',
    network: 'Could not be reached',
    timeout: 'No answer in time',
    no_answer: 'Server stopped before the answer came',
    no_source_url: 'No page address to send',
    error: 'Error on our side',
  })
);

/** Meta's own error numbers worth a plain name: the ones an owner can act on. */
const META_ERROR_NAMES: ReadonlyArray<[RegExp, string]> = [
  [/^OAuthException_190(_|$)/, 'Meta token expired or wrong'],
  [/^OAuthException_200(_|$)/, 'Meta token lacks permission'],
  [/^OAuthException_100(_|$)/, 'Meta refused something in the event'],
];

/** "Visitor opted out" for opted_out, and so on. Undefined for a word with no plain name: the page shows the word itself. */
export function reasonName(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  return REASON_NAMES.get(reason) ?? META_ERROR_NAMES.find(([shape]) => shape.test(reason))?.[1];
}

/** A reason as one piece of text: the plain name with the stored word after it, or the word alone. Empty when none was kept. */
export function reasonText(reason: string | null | undefined): string {
  if (!reason) return '';
  const name = reasonName(reason);
  return name ? `${name} (${reason})` : reason;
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

/**
 * The four things a booking can be matched by, as rows for the page.
 *
 * "Click id", not "ad click": Meta adds its id to every link clicked in Facebook
 * or Instagram, ordinary posts included, so having one does not prove an ad.
 */
export function coverageRows(c: IdentifierCoverage): Array<{ name: string; count: number; of: number; percent: number | null }> {
  const row = (name: string, count: number) => ({ name, count, of: c.matchable, percent: percent(count, c.matchable) });
  return [
    row('Google Analytics browser id', c.gaClientId),
    row('Meta browser id', c.fbp),
    row('Meta click id', c.fbc),
    row('Click id, any platform', c.clickId),
  ];
}

/** What the page calls a booking that came by a Facebook or Instagram link with Meta's click id and no tags. */
export const UNTAGGED_LABEL = 'Facebook or Instagram link with no tags (ad or post unknown)';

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
  | {
      kind: 'failures';
      platform: string;
      failed: number;
      noAnswer: number;
      /** The word the log kept most often for these, when it kept one. */
      reason?: string;
    }
  | { kind: 'unsent'; platform: string; missing: number; bookings: number };

export interface AlertInput {
  /** The platforms whose password is set. Nothing is expected at the others. */
  configured: readonly string[];
  /** The log of sends of the last 24 hours (`sendStats`). */
  recent: readonly SendStat[];
  /** The bookings of the last 48 hours held against each platform (`recentBookingsWithoutSend`). */
  bookings: readonly UnsentBookings[];
  /** Why the sends of the last 24 hours went wrong (`failureReasons`). Left out: the email gives the counts alone. */
  reasons?: readonly FailureReason[];
}

/** The reason kept most often for one platform's failures. A tie goes to the first by the alphabet, so two runs agree. */
function topReason(platform: string, reasons: readonly FailureReason[]): string | undefined {
  let top: { reason: string; n: number } | undefined;
  for (const r of reasons) {
    const n = Number(r.n);
    if (r.platform !== platform || !r.reason || !Number.isFinite(n) || n <= 0) continue;
    if (!top || n > top.n || (n === top.n && r.reason < top.reason)) top = { reason: r.reason, n };
  }
  return top?.reason;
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
    if (failed + noAnswer >= ALERT.failures) {
      const reason = topReason(platform, input.reasons ?? []);
      findings.push({ kind: 'failures', platform, failed, noAnswer, ...(reason ? { reason } : {}) });
    }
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

/**
 * One finding as one plain line. A platform that failed also gets the reason
 * the log kept most often, so the reader can tell a password that stopped
 * working from a platform that was down without opening the page.
 */
export function findingLine(f: AlertFinding): string {
  const who = platformName(f.platform);
  if (f.kind === 'unsent') {
    return `${who}: ${f.missing} of ${count(f.bookings, 'booking')} from the last ${ALERT.bookingHours} hours did not arrive.`;
  }
  const parts = [
    f.failed > 0 ? `${count(f.failed, 'send')} failed` : '',
    f.noAnswer > 0 ? `${f.failed > 0 ? f.noAnswer : count(f.noAnswer, 'send')} got no answer` : '',
  ].filter(Boolean);
  const why = reasonText(f.reason);
  return `${who}: ${parts.join(' and ')} in the last ${ALERT.failureHours} hours.${why ? ` Most often: ${why}.` : ''}`;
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
   * What the value has to be for the site to use it. `set`: anything at all (a
   * password, which only the platform can judge). `as_typed`: a password too,
   * but one the site uses with any stray space or line break left on, so one
   * pasted with it does not work. `on`: the word "on" exactly.
   * `amount`: a dollar amount the booking code takes. `send_to`: a conversion
   * in our own Google Ads account. `name`: a conversion name the sale files
   * write as given.
   */
  needs: 'set' | 'as_typed' | 'on' | 'amount' | 'send_to' | 'name';
  /** Settings it does nothing without: at least one of these has to be set as well. */
  alongside?: readonly string[];
}

/** Every setting that switches part of the tracking on, in the order the page lists them. */
export const SWITCHES: readonly Switch[] = [
  { env: 'GA_MP_API_SECRET', label: 'Bookings and orders reach Google Analytics from the server', needs: 'set' },
  { env: 'META_CAPI_TOKEN', label: 'Bookings, shopping steps and orders reach Meta from the server', needs: 'set' },
  { env: 'NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO', label: 'A booking counts as a Google Ads conversion', needs: 'send_to' },
  { env: 'GOOGLE_ADS_PURCHASE_SEND_TO', label: 'An online order counts as a Google Ads conversion', needs: 'send_to' },
  { env: 'NEXT_PUBLIC_BOOKING_VALUE_USD', label: 'A booking carries a dollar value', needs: 'amount' },
  { env: 'TRACK_SIGNUP_LEADS', label: 'Email signups reach Meta as leads', needs: 'on', alongside: ['META_CAPI_TOKEN'] },
  {
    env: 'TRACK_STORE_SALES',
    label: 'Showroom sales reach Meta and Google Analytics',
    needs: 'on',
    alongside: ['GA_MP_API_SECRET', 'META_CAPI_TOKEN'],
  },
  { env: 'GOOGLE_ADS_SALE_CONVERSION_NAME', label: 'Showroom sale files use your own conversion name', needs: 'name' },
  { env: 'STRIPE_WEBHOOK_SECRET', label: 'An order is counted even if the buyer closes the tab', needs: 'as_typed' },
  { env: 'CRON_SECRET', label: 'The nightly order check, clean-up and alert email run', needs: 'as_typed' },
];

/**
 * On: set, and the site will use it. Off: not set. Check: set, but the site
 * will not use it as it stands, so the part it switches on is not working.
 */
export type SwitchLevel = 'on' | 'check' | 'off';

export interface SwitchState {
  /** How the setting is written on the page: its name, with "=on" when that exact word is needed. */
  name: string;
  label: string;
  state: SwitchLevel;
  /** With "check" only: what the setting needs, in a few fixed words. Never anything taken from its value. */
  note?: string;
}

/** What each kind of setting needs, or what is wrong with it, as the page says it beside "Check". Fixed words: none of them holds a value. */
const NEEDS: Record<'as_typed' | 'amount' | 'send_to' | 'name', string> = {
  as_typed: 'Has a space or line break around it',
  amount: 'Needs an amount such as 150 or 149.50',
  send_to: `Needs the form ${GOOGLE_ADS_ID}/label`,
  name: `Not usable as a name: the files say "${DEFAULT_CONVERSION_NAME}"`,
};

function isSet(value: string | undefined): boolean {
  return Boolean(value?.trim());
}

/**
 * What is wrong with a value, as the few fixed words shown beside "Check", or
 * undefined when the site will use it. Each kind is judged by the same code
 * that reads the setting on the site, so the page cannot say "On" for a value
 * the site throws away:
 * - a Google Ads setting by `adsSendTo` (lib/booking-shapes.ts), which the
 *   booking page and the order page both ask;
 * - the booking value by `parseBookingValue`;
 * - the conversion name by `conversionName` (lib/offline-conversions.ts),
 *   which writes its own default over a name it will not use.
 * Whether a password is the right one is not judged here: only the platform it
 * belongs to can do that. The two the site uses exactly as typed can still be
 * seen to be wrong when a space or a line break came along with the paste. Every
 * message from Stripe is then refused (app/api/stripe/webhook/route.ts). The
 * nightly call brings its password in a request header, which loses a space or a
 * line break at the end, so the two no longer match (lib/reminder-runner.ts).
 *
 * `value` is the setting without the spaces around it, `typed` as it stands.
 */
function unusable(needs: Switch['needs'], value: string, typed: string): string | undefined {
  if (needs === 'as_typed') return typed === value ? undefined : NEEDS.as_typed;
  if (needs === 'amount') return parseBookingValue(value) === undefined ? NEEDS.amount : undefined;
  if (needs === 'send_to') return adsSendTo(value) === undefined ? NEEDS.send_to : undefined;
  if (needs === 'name') return conversionName(value) === value ? undefined : NEEDS.name;
  return undefined;
}

function judge(s: Switch, env: Record<string, string | undefined>): { state: SwitchLevel; note?: string } {
  const typed = env[s.env] ?? '';
  const value = typed.trim();
  if (!value) return { state: 'off' };
  // Only the word itself switches these on. Anything else is as good as not set.
  if (s.needs === 'on' && value !== 'on') return { state: 'off' };
  const wrong = unusable(s.needs, value, typed);
  if (wrong) return { state: 'check', note: wrong };
  // Switched on with nobody to report to: with none of its passwords set, the
  // site sends nothing (lib/lead-shapes.ts `leadDecision`, lib/outcome-shapes.ts
  // `reportingState`).
  if (s.alongside && !s.alongside.some((name) => isSet(env[name]))) {
    return { state: 'check', note: `Needs ${s.alongside.join(' or ')}` };
  }
  return { state: 'on' };
}

/**
 * Which switches are on, given the server's settings. Only a state comes out of
 * here, and for "check" a few fixed words about what is needed: a password, a
 * token or any other value never reaches the page, not even its length.
 */
export function switchStates(env: Record<string, string | undefined>): SwitchState[] {
  return SWITCHES.map((s) => ({
    name: s.needs === 'on' ? `${s.env}=on` : s.env,
    label: s.label,
    ...judge(s, env),
  }));
}

// ── The owner's account checklist ───────────────────────────────────────────

export interface ChecklistItem {
  /** What to make sure of, in one short line. */
  check: string;
  /** Where in the account it is found. */
  where: string;
  /** A value to paste there letter for letter, when there is one, and what to call it on its "Copy" button. */
  copy?: { text: string; what: string };
}

export interface ChecklistGroup {
  /** The account the items are set in. */
  account: string;
  items: readonly ChecklistItem[];
}

/**
 * What every Meta ad's link has to carry, as Ads Manager takes it. Meta adds
 * its click id to every link clicked in Facebook or Instagram, ads and ordinary
 * posts alike, so the id alone does not prove an ad. These tags do: with them a
 * booking is named "Instagram ad" and joins its campaign's spend; without them
 * it can only be named "Instagram (untagged link)". The left-hand names are the
 * ones lib/attribution.ts reads. The words in double braces are Meta's own and
 * are filled in by Meta for each ad.
 */
export const META_URL_PARAMETERS =
  'utm_source={{site_source_name}}&utm_medium=paid_social&utm_campaign={{campaign.name}}&utm_content={{ad.name}}' +
  '&campaign_id={{campaign.id}}&adset_id={{adset.id}}&ad_id={{ad.id}}&placement={{placement}}';

/**
 * What a Google ad's link carries besides Google's own click id, which
 * auto-tagging adds: the keyword and the ad, for the "Keyword" and "Ad" rows of
 * the overview. The words in braces are Google's own.
 */
export const GOOGLE_FINAL_URL_SUFFIX = 'utm_term={keyword}&utm_content={creative}';

/**
 * Every word the site's events carry that Google Analytics does not already
 * know, each to be registered there as a custom dimension. Google keeps a word
 * it has not been told about out of its reports. tests/tracking-policy.spec.ts
 * holds this list to the words the site's code puts on its events, read from the
 * code with both sides of every condition (tests/event-words.ts), so a word that
 * is sent only now and then has to be listed here as well.
 */
export const GA_CUSTOM_DIMENSIONS: readonly string[] = [
  'booking_page',
  'booking_type',
  'lead_source',
  'offer',
  'error_code',
  'step_number',
  'sent_from',
  'placement',
  'cta',
  'method',
  'target',
  'network',
  'video_id',
  'fulfillment',
];

/**
 * Settings in the Google, Meta and Vercel accounts that the site relies on and
 * cannot see. A fixed list but for one name: the page reads no account and
 * remembers no ticks.
 *
 * `env` is the server's settings, read for one thing only: the name the
 * showroom sale files will write for the conversion (lib/offline-conversions.ts
 * `conversionName`). Google Ads takes a file only when that name matches one of
 * its conversion actions letter for letter, so the list shows the name the
 * files will really carry, the default included.
 */
export function ownerChecklist(env: Record<string, string | undefined> = {}): ChecklistGroup[] {
  const saleName = conversionName(env.GOOGLE_ADS_SALE_CONVERSION_NAME);
  // Two lines of custom dimensions, so each stays short.
  const half = Math.ceil(GA_CUSTOM_DIMENSIONS.length / 2);
  return [
    {
      account: 'Google Ads',
      items: [
        {
          check: 'Only one primary booking conversion, before the booking setting above goes on',
          where: 'Goals › Conversions › Summary',
        },
        { check: 'Only one primary purchase conversion', where: 'Goals › Conversions › Summary' },
        { check: 'Enhanced conversions on, customer data terms accepted', where: 'Goals › Settings › Customer data use' },
        { check: 'Auto-tagging: on', where: 'Admin › Account settings › Auto-tagging' },
        {
          check: 'Final URL suffix for the whole account',
          where: 'Admin › Account settings › Tracking › Final URL suffix',
          copy: { text: GOOGLE_FINAL_URL_SUFFIX, what: 'final URL suffix' },
        },
        {
          check: 'A conversion action named exactly as the showroom sale files name it',
          where: 'Goals › Conversions › Summary',
          copy: { text: saleName, what: 'conversion name' },
        },
        // Three roads lead a showroom sale into Google Ads. Two at once count each sale twice.
        {
          check: 'Showroom sales imported one way only: the Google Ads file, the Data Manager file, or the close_convert_lead key event',
          where: 'Goals › Conversions › Uploads, Tools › Data manager, or Goals › Conversions › Summary',
        },
        // That file holds click ids and no email or phone. Google's upload page
        // says such a file "can cause errors" while enhanced conversions for
        // leads is on for the conversion it is uploaded to.
        {
          check: 'Google Ads file: enhanced conversions for leads off for that conversion action',
          where: 'Goals › Conversions › Summary › the conversion action › Edit settings',
        },
        // A row with only an email or phone matches a click only if the Google
        // tag sent the same details when the booking was made, and the site
        // hands it those only when the booking conversion is set up.
        {
          check: 'Data Manager file: email and phone match only with the booking conversion setting on',
          where: 'This page › Switched on › A booking counts as a Google Ads conversion',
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
        // The only proof that the server's password is right. Google answers
        // "fine" to anything it is sent, so a mistyped password looks the same
        // as a good one on this page while every booking goes missing there.
        // A private window, because a browser that has opened the admin counts
        // as staff and its booking is never sent.
        {
          check: 'After setting GA_MP_API_SECRET: a test booking from a private window shows generate_lead',
          where: 'Reports › Realtime',
        },
        {
          check: `Custom dimensions: ${GA_CUSTOM_DIMENSIONS.slice(0, half).join(', ')}`,
          where: 'Admin › Data display › Custom definitions',
        },
        {
          check: `More custom dimensions: ${GA_CUSTOM_DIMENSIONS.slice(half).join(', ')}`,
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
        {
          check: 'URL parameters on every ad: without them an ad cannot be told from a post',
          where: 'Ads Manager › Ad › Tracking › URL parameters',
          copy: { text: META_URL_PARAMETERS, what: 'URL parameters' },
        },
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
        // One name and one password guard every customer's details, and nothing
        // slows a stranger who keeps guessing. A long random password makes
        // guessing pointless.
        {
          check: 'ADMIN_PASSWORD long and random: nothing limits wrong guesses',
          where: 'Project › Settings › Environment Variables',
        },
        // proxy.ts marks a browser that has opened the admin as staff for a
        // year, and nothing about a staff visit is sent to Google or Meta.
        {
          check: 'Test from a private window: a browser that has opened /admin counts as staff',
          where: 'Browser menu › New private or incognito window',
        },
      ],
    },
  ];
}

// ── Sample data ─────────────────────────────────────────────────────────────

/** Everything the page shows that comes from the server's settings or the database. Null: that read failed. */
export interface HealthData {
  switches: SwitchState[];
  week: SendStat[] | null;
  month: SendStat[] | null;
  lastOk: Array<{ platform: string; at: Date }> | null;
  /** The latest sends that failed or got no answer. */
  problems: SendProblem[] | null;
  /** The skipped sends of the last 30 days, by reason. */
  skips: SkipReason[] | null;
  coverage: IdentifierCoverage | null;
  checklist: ChecklistGroup[];
}

/** The made-up settings behind the sample's switches. Nothing here is a real password or a real conversion. */
const SAMPLE_SETTINGS: Record<string, string> = {
  GA_MP_API_SECRET: 'sample',
  META_CAPI_TOKEN: 'sample',
  // The account id alone, with no conversion label: set, and of no use. Shows "Check".
  NEXT_PUBLIC_GOOGLE_ADS_BOOKING_SEND_TO: GOOGLE_ADS_ID,
  GOOGLE_ADS_PURCHASE_SEND_TO: `${GOOGLE_ADS_ID}/SAMPLE-label`,
  TRACK_SIGNUP_LEADS: 'on',
  STRIPE_WEBHOOK_SECRET: 'sample',
  CRON_SECRET: 'sample',
};

/**
 * A made-up but believable page, for checking the layout without a database
 * (?demo=1, never on the live site). Fixed, so two looks at it match. It holds
 * one of everything the page can show: a switch in each of its three states,
 * each way a send can end, a reason with a plain name and one without.
 */
export const HEALTH_SAMPLE: HealthData = {
  // The two passwords and the housekeeping are set, one newer extra is set
  // wrongly, and the showroom reporting and the booking value are not set.
  switches: switchStates(SAMPLE_SETTINGS),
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
  // The four red counts of the month's table, one line each.
  problems: [
    { at: new Date('2026-12-21T16:05:00Z'), platform: 'meta', event: 'Schedule', state: 'failed', status: 400, reason: 'OAuthException_190' },
    { at: new Date('2026-12-12T19:32:00Z'), platform: 'meta', event: 'Schedule', state: 'unknown', status: null, reason: 'timeout' },
    { at: new Date('2026-12-09T15:48:00Z'), platform: 'meta', event: 'Schedule', state: 'failed', status: 500, reason: 'FacebookApiException_2' },
    { at: new Date('2026-12-03T22:10:00Z'), platform: 'ga4', event: 'generate_lead', state: 'unknown', status: null, reason: 'no_answer' },
  ],
  // The 22 skips of the month's table.
  skips: [
    { reason: 'opted_out', n: 14 },
    { reason: 'internal', n: 4 },
    { reason: 'bot', n: 2 },
    { reason: 'cross_site', n: 2 },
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
    untagged: 5,
  },
  checklist: ownerChecklist({}),
};
