// The rules behind the link builder, the short links (mybusby.com/go/...) and
// the ad spend import, with no database and no server in them, so every rule
// can be tested with plain values and the admin page can preview a link in the
// browser before it is saved.
//
// Three things live here:
// - Links: what a short name may look like, which pages a short link may point
//   at (only our own, never another site), and how the ad tags are added to an
//   address.
// - Clicks: which requests for a short link are a person clicking and which are
//   a robot or an app drawing a preview card.
// - Ad spend: reading the files Google Ads and Meta export, as they come.

import type { Touch } from './attribution';
import { channelGroup, channelLabel, type ChannelGroup } from './channels';
import { hostIsLive, isBotUserAgent, parseCookies } from './request-shapes';
import { SITE_URL } from './site';
import { CLICK_ID_KEYS, COOKIES, LINK_PREVIEW_UA_RE, REPORT_TZ, UTM_VOCAB } from './tracking-config';

// ── Short names ─────────────────────────────────────────────────────────────

export const SLUG_MIN = 3;
export const SLUG_MAX = 40;

/** A short link's name: lower-case letters, digits and single hyphens, 3 to 40 characters. */
export function isSlug(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= SLUG_MIN &&
    value.length <= SLUG_MAX &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
  );
}

/** Plain lower-case text: accents dropped, so "Café" reads "cafe". */
function plain(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Turn what someone typed ("Spring Sale 2026!") into a short link's name
 * ("spring-sale-2026"). Nothing comes back when fewer than three usable
 * characters are left: a name that short is too easy to guess or mistype.
 */
export function slugify(text: string): string | undefined {
  const slug = plain(text)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '');
  return isSlug(slug) ? slug : undefined;
}

// No 0/o, 1/l/i: a short link gets read off a flyer and typed on a phone.
const SLUG_LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789';

/** A random name for a link whose maker did not choose one. */
export function randomSlug(length = 7): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => SLUG_LETTERS[b % SLUG_LETTERS.length]).join('');
}

export const TAG_MAX = 64;

/**
 * One ad tag value as it goes into a link: lower case, no spaces, at most 64
 * characters. Google Analytics treats "Spring" and "spring" as two campaigns,
 * so everything the builder writes is lower case.
 */
export function tagValue(text: string): string | undefined {
  const value = plain(text)
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, TAG_MAX)
    .replace(/[-._]+$/, '');
  return value || undefined;
}

// ── Where a link may point ──────────────────────────────────────────────────

/** Where the site lives, e.g. "https://www.mybusby.com". Never read from the request. */
export function siteOrigin(): string {
  try {
    return new URL(SITE_URL).origin;
  } catch {
    return 'https://www.mybusby.com';
  }
}

/** The full short link, as it is printed or put behind a QR code. */
export function shortUrl(slug: string): string {
  return `${siteOrigin()}/go/${slug}`;
}

export const DESTINATION_MAX = 300;

/**
 * Parts of the site a short link never points at: staff pages, data routes,
 * other short links (a loop), and the showroom tablet's screen. That screen
 * (/showroom/videos, and /tv, which leads there) is for staff and its visits
 * are never counted, so a QR code printed for customers must not open it.
 */
const CLOSED_PREFIXES = ['/admin', '/api', '/go', '/tv', '/showroom/videos'];

export type DestinationProblem = 'empty' | 'too_long' | 'not_a_path' | 'characters' | 'off_site' | 'closed';

export type DestinationCheck = { ok: true; path: string } | { ok: false; problem: DestinationProblem };

/**
 * May a short link point here? Only at a page of our own site, written as a
 * path ("/sale-booking").
 *
 * A short link is printed under our name, so it must never be able to send a
 * visitor to somebody else's site. The check runs when a link is saved and
 * again each time it is followed. What is refused:
 * - anything that is not a path starting with exactly one "/"
 * - "//other.site" and "/\other.site", which browsers read as another site
 * - a backslash anywhere, and a hidden "/" or "\" (%2F, %5C) in the page part,
 *   which some servers turn back into the two cases above
 * - spaces, line breaks and other invisible characters (browsers drop some of
 *   them silently, which can turn a harmless-looking path into "//other.site")
 * - more than 300 characters
 * - staff pages, data routes, other short links and the showroom tablet's screen
 * and, last, anything a browser would still resolve to another site.
 */
export function validateDestination(value: unknown): DestinationCheck {
  if (typeof value !== 'string' || !value) return { ok: false, problem: 'empty' };
  if (value.length > DESTINATION_MAX) return { ok: false, problem: 'too_long' };
  // Printable plain characters only: no spaces, no control characters, nothing outside ASCII.
  if (!/^[\x21-\x7e]+$/.test(value)) return { ok: false, problem: 'characters' };
  if (value[0] !== '/' || value[1] === '/' || value[1] === '\\') return { ok: false, problem: 'not_a_path' };
  // The part before any "?" or "#" is the page. A query may hold an encoded "/" ("?next=%2Fcart").
  const page = value.split(/[?#]/, 1)[0];
  if (value.includes('\\') || /%(?:2f|5c)/i.test(page)) return { ok: false, problem: 'characters' };

  const origin = siteOrigin();
  let url: URL;
  let pathname: string;
  try {
    url = new URL(value, origin);
    // The path as the server will read it: "/a/../admin" is "/admin", and so is "/%61dmin".
    pathname = decodeURIComponent(url.pathname).toLowerCase();
  } catch {
    return { ok: false, problem: 'characters' };
  }
  if (url.origin !== origin) return { ok: false, problem: 'off_site' };
  if (pathname.startsWith('//') || pathname.includes('\\')) return { ok: false, problem: 'off_site' };
  // The site answers "/showroom//videos" as "/showroom/videos", so it is held against the list as that.
  const asServed = pathname.replace(/\/{2,}/g, '/');
  if (CLOSED_PREFIXES.some((p) => asServed === p || asServed.startsWith(`${p}/`))) {
    return { ok: false, problem: 'closed' };
  }
  return { ok: true, path: value };
}

// ── Adding the ad tags ──────────────────────────────────────────────────────

/** The tags a link carries. These are also the columns of `short_links`. */
export interface LinkTags {
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_content?: string | null;
  utm_term?: string | null;
}

const TAG_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const;

/**
 * What an ad platform adds to the address it sends a visitor to: its click id
 * and which campaign and ad it was. When an ad points at a short link, these
 * arrive on the short link and must travel on to the page, or the booking can
 * no longer be tied to the ad. Nothing else in a short link's address is kept.
 */
export const CARRIED_PARAMS: readonly string[] = [
  ...CLICK_ID_KEYS,
  // Snapchat spells its click id this way.
  'ScCid',
  'gad_source',
  'gad_campaignid',
  'gclsrc',
  'campaign_id',
  'adset_id',
  'ad_id',
  'placement',
  'site_source_name',
  'utm_id',
  'utm_term',
  'utm_content',
  'utm_source_platform',
  'utm_creative_format',
  'utm_marketing_tactic',
];

/** Longer than any real click id. A longer value is dropped, never cut: a cut id matches no click. */
const CARRIED_MAX = 500;

/**
 * The address a link leads to, with its ad tags: path, query and "#part",
 * without the site's name in front.
 *
 * - A tag the builder set replaces the same tag already in the address, so no
 *   tag is ever there twice.
 * - Tags are written lower case with no spaces (`tagValue`).
 * - `carry` is the query of the request for a short link. Only what an ad
 *   platform adds is taken from it (`CARRIED_PARAMS`), and only where the link
 *   itself says nothing.
 * - An address that fails `validateDestination` comes back as "/", the home page.
 */
export function buildTaggedUrl(link: { path: string } & LinkTags, carry?: URLSearchParams): string {
  const checked = validateDestination(link.path);
  if (!checked.ok) return '/';
  const url = new URL(checked.path, siteOrigin());
  const query = url.searchParams;

  for (const key of TAG_KEYS) {
    const typed = link[key];
    const value = typeof typed === 'string' ? tagValue(typed) : undefined;
    if (value) {
      query.set(key, value);
    } else if (query.has(key)) {
      // Already in the address, perhaps twice: keep the first.
      query.set(key, query.get(key) ?? '');
    }
  }

  if (carry) {
    for (const key of CARRIED_PARAMS) {
      if (query.has(key)) continue;
      const value = carry.get(key);
      if (!value || value.length > CARRIED_MAX || /[\u0000-\u001f\u007f]/.test(value)) continue;
      query.set(key, value);
    }
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Where a followed short link sends the visitor: the full address of its page,
 * tags added, always on our own site. Null when the visitor should go to the
 * home page instead: there is no such link, it was archived, or its page is not
 * one a short link may point at (checked again here, in case a row was ever
 * written by something other than the admin page).
 */
export function linkLocation(
  link: ({ path: string; archived_at?: Date | string | null } & LinkTags) | null | undefined,
  carry?: URLSearchParams
): string | null {
  if (!link || link.archived_at) return null;
  if (!validateDestination(link.path).ok) return null;
  return `${siteOrigin()}${buildTaggedUrl(link, carry)}`;
}

/**
 * The answer of `work` if it comes within `ms` milliseconds, else null. Null
 * also when `work` fails. For a lookup a visitor is waiting on: they are sent
 * on their way whether or not the database answered.
 */
export function firstWithin<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      }
    );
  });
}

/** Where a visit through this link will be counted: the broad group and the plain name. */
export function linkChannel(tags: LinkTags): { group: ChannelGroup; name: string } {
  const touch: Touch = {};
  for (const key of TAG_KEYS) {
    const typed = tags[key];
    const value = typeof typed === 'string' ? tagValue(typed) : undefined;
    if (value) touch[key] = value;
  }
  return { group: channelGroup(touch), name: channelLabel(touch) };
}

// ── The builder form ────────────────────────────────────────────────────────

/** The pick-list entry that opens a box to type a word of one's own. */
export const OTHER = 'other';

export const LABEL_MAX = 80;

/** One short link as it is saved. */
export interface NewShortLink {
  slug: string;
  path: string;
  label: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  utm_term: string | null;
}

/** What the builder form sends, every field as the text that was typed. */
export interface LinkForm {
  path: string;
  source: string;
  sourceOther: string;
  medium: string;
  mediumOther: string;
  campaign: string;
  content: string;
  label: string;
  slug: string;
}

export type LinkField = 'path' | 'source' | 'medium' | 'campaign' | 'slug';

export type LinkFormCheck =
  | { ok: true; link: Omit<NewShortLink, 'slug'>; slug: string | null }
  | { ok: false; field: LinkField; problem: DestinationProblem | 'missing' | 'slug' };

function picked(
  choice: string,
  typed: string,
  list: ReadonlyArray<{ readonly value: string }>
): string | undefined {
  if (choice === OTHER) return tagValue(typed);
  return list.some((item) => item.value === choice) ? choice : undefined;
}

/**
 * Check the builder form and turn it into a link ready to save. `slug` is null
 * when none was typed: the caller makes a random one. The first field with a
 * problem is named, so the form can point at it.
 */
export function parseLinkForm(form: LinkForm): LinkFormCheck {
  const path = form.path.trim();
  const destination = validateDestination(path);
  if (!destination.ok) return { ok: false, field: 'path', problem: destination.problem };

  const source = picked(form.source, form.sourceOther, UTM_VOCAB.sources);
  if (!source) return { ok: false, field: 'source', problem: 'missing' };
  const medium = picked(form.medium, form.mediumOther, UTM_VOCAB.mediums);
  if (!medium) return { ok: false, field: 'medium', problem: 'missing' };
  const campaign = tagValue(form.campaign);
  if (!campaign) return { ok: false, field: 'campaign', problem: 'missing' };

  let slug: string | null = null;
  if (form.slug.trim()) {
    slug = slugify(form.slug) ?? null;
    if (!slug) return { ok: false, field: 'slug', problem: 'slug' };
  }

  const label = form.label
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, LABEL_MAX);

  return {
    ok: true,
    slug,
    link: {
      path: destination.path,
      label: label || null,
      utm_source: source,
      utm_medium: medium,
      utm_campaign: campaign,
      utm_content: tagValue(form.content) ?? null,
      utm_term: null,
    },
  };
}

/**
 * One text field of a posted form, or null when it is not plain text or is
 * longer than anything the form could send. A missing field reads as empty.
 */
export function formText(form: FormData, name: string, max: number): string | null {
  const value = form.get(name);
  if (value === null) return '';
  if (typeof value !== 'string' || value.length > max) return null;
  return value;
}

// ── Counting a click ────────────────────────────────────────────────────────

/** Today's date at the showroom, as YYYY-MM-DD. Every daily count is a showroom day. */
export function reportDay(at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/**
 * Is this request for a short link a person clicking? Everyone is redirected;
 * only these are counted. Not counted:
 * - anything off the live site (previews, local runs, the vercel.app address)
 * - robots, and requests that name no browser
 * - programs that fetch an address without being a browser: uptime checks,
 *   link checkers, scripts (curl, python-requests and the like). Every browser
 *   people use, on a phone or a computer, introduces itself with "Mozilla/".
 * - apps that open a link to draw its preview card (a text message, a chat)
 * - a browser loading the page ahead of time, before anyone clicked
 * - staff browsers
 */
export function shouldCountClick(f: {
  production: boolean;
  host: string | null | undefined;
  userAgent: string | null | undefined;
  /** The `purpose`, `sec-purpose`, `x-purpose` and `x-moz` headers, whichever were sent. */
  purposes: ReadonlyArray<string | null | undefined>;
  cookie: string | null | undefined;
}): boolean {
  if (!f.production || !hostIsLive(f.host)) return false;
  const userAgent = (f.userAgent ?? '').trim();
  if (isBotUserAgent(userAgent) || LINK_PREVIEW_UA_RE.test(userAgent)) return false;
  if (!/^Mozilla\//.test(userAgent)) return false;
  if (f.purposes.some((p) => p && /prefetch|prerender|preview/i.test(p))) return false;
  if (parseCookies(f.cookie)[COOKIES.internal] === '1') return false;
  return true;
}

// ── The QR code ─────────────────────────────────────────────────────────────

/** White space around a QR code, in squares. Scanners need four. */
export const QR_MARGIN = 4;

/**
 * The drawing of a QR code as one SVG path: a run of dark squares in a row
 * becomes one bar. `dark(row, column)` says whether a square is dark. The
 * result holds digits and the letters M, h, v, z only, so it is safe to place
 * in a page or a file whatever the link was.
 */
export function qrPath(size: number, dark: (row: number, column: number) => boolean): string {
  const bars: string[] = [];
  for (let row = 0; row < size; row++) {
    let column = 0;
    while (column < size) {
      if (!dark(row, column)) {
        column += 1;
        continue;
      }
      const start = column;
      while (column < size && dark(row, column)) column += 1;
      bars.push(`M${start + QR_MARGIN} ${row + QR_MARGIN}h${column - start}v1h-${column - start}z`);
    }
  }
  return bars.join('');
}

/** A whole SVG file for a QR code, from its size in squares and its path. Built from numbers only. */
export function qrSvg(size: number, path: string, pixels = 1024): string {
  const side = size + QR_MARGIN * 2;
  if (!Number.isInteger(size) || size < 1 || !/^[Mhvz0-9 -]*$/.test(path)) return '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(pixels)}" height="${Math.round(pixels)}" ` +
    `viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges">` +
    `<rect width="${side}" height="${side}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`
  );
}

// ── Ad spend files ──────────────────────────────────────────────────────────

// The platforms a line of spend can be filed under are one list, shared with
// the report that looks the spend up again (lib/ad-platforms.ts says why).
// Imported here, beside the one part of this file that uses it.
import { isOtherPlatform, otherPlatform, platformOfFileWord, platformOfLoneFileWord, type SpendPlatform } from './ad-platforms';

export type { SpendPlatform };

/** One day's cost of one campaign, ready for the `ad_spend` table. */
export interface SpendRow {
  /** YYYY-MM-DD. */
  day: string;
  platform: SpendPlatform;
  /** What ties spend to bookings and orders: the campaign id, else the campaign name, lower case. */
  campaign_key: string;
  campaign: string | null;
  cost_cents: number;
  clicks: number | null;
  impressions: number | null;
}

/** What names a row in the `ad_spend` table. */
export type SpendRowKey = Pick<SpendRow, 'day' | 'campaign_key'> & { platform: string };

export type SpendShape = 'simple' | 'google' | 'meta';

export type SpendSkipReason =
  /** A "Total" line of the export. Importing it would count everything twice. */
  | 'total'
  | 'no_date'
  | 'no_platform'
  | 'no_campaign'
  | 'no_cost'
  /** A row that covers several days. Spend is kept per day. */
  | 'several_days'
  /** Not in US dollars. */
  | 'currency'
  /** The very same line a second time. */
  | 'repeat'
  /**
   * More cells than the heading line has columns. Nearly always an amount typed
   * with a thousands comma and no quotes (12,000), which splits into two cells
   * and would be read as $12.
   */
  | 'too_many_columns'
  /**
   * Found when saving, not when reading: the row names its campaign by name
   * only, and that day already holds the same campaign saved under its id.
   * Saving both would count the day twice (lib/spend-queries.ts `upsertSpend`).
   */
  | 'has_ids';

export interface SpendSkip {
  /** The line of the file or the pasted text, counted from 1. */
  line: number;
  reason: SpendSkipReason;
}

/** Something about a row that was read and kept, which the person importing should know. */
export type SpendNoteReason =
  /**
   * A spreadsheet rewrote the campaign id as 1.20216E+17, which is no longer
   * the id and is the same for many campaigns. The campaign's name is the key.
   */
  | 'rounded_id'
  /**
   * Found when saving, not when reading: that day already held another amount
   * for the campaign, which this one replaced (lib/spend-queries.ts
   * `upsertSpend`).
   */
  | 'new_amount';

export interface SpendNote {
  line: number;
  reason: SpendNoteReason;
}

export interface SpendParse {
  /** Which kind of file this was, or null when no heading line was recognised. */
  shape: SpendShape | null;
  rows: SpendRow[];
  /** For each of `rows`, in the same order: the first line of the file that went into it. */
  lines: number[];
  skipped: SpendSkip[];
  notes: SpendNote[];
}

/** No import takes more rows than this at once. About three years of ten campaigns. */
export const SPEND_MAX_ROWS = 10_000;
/** The largest file or pasted text the import form takes, in characters. */
export const SPEND_MAX_CHARS = 900_000;

const MAX_INT = 2_147_483_647;
const NAME_MAX = 200;

interface CsvRecord {
  line: number;
  cells: string[];
}

/** Split CSV text into lines of cells. Handles "quoted, cells", doubled "" quotes and line breaks inside quotes. */
function splitCsv(text: string, delimiter: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let startLine = 1;

  const endRecord = () => {
    cells.push(cell);
    records.push({ line: startLine, cells });
    cells = [];
    cell = '';
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        if (ch === '\n') line += 1;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.trim() === '') {
      // A quote opens a cell only at its start. Elsewhere it is an ordinary character.
      quoted = true;
      cell = '';
    } else if (ch === delimiter) {
      cells.push(cell);
      cell = '';
    } else if (ch === '\n') {
      endRecord();
      line += 1;
      startLine = line;
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell !== '' || cells.length) endRecord();
  return records;
}

/** A heading as written by any of the exports, made comparable: "Impr." and " impr " are the same. */
function heading(cell: string): string {
  return cell
    .replace(/^\ufeff/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\.$/, '');
}

interface SpendColumns {
  shape: SpendShape;
  /** False when the file's amounts are not US dollars. */
  dollars: boolean;
  /** How many columns the heading line names. A row with more cells than this does not line up with it. */
  width: number;
  date: number;
  ends: number;
  platform: number;
  campaign: number;
  campaignId: number;
  cost: number;
  clicks: number;
  impressions: number;
  currency: number;
}

/** Read a line as the heading line of a spend file, or nothing when it is not one. */
function spendColumns(cells: string[]): SpendColumns | undefined {
  const names = cells.map(heading);
  const find = (...wanted: string[]) => {
    for (const w of wanted) {
      const at = names.indexOf(w);
      if (at !== -1) return at;
    }
    return -1;
  };

  // Meta names the currency in the heading: "Amount spent (USD)".
  const metaCost = names.findIndex((n) => /^amount spent(?: \([a-z]{3}\))?$/.test(n));
  const cost = metaCost !== -1 ? metaCost : find('cost', 'spend');
  // With a "Day" column Meta's "Reporting starts" is the start of the whole report, not the row's day.
  const day = find('day', 'date');
  const date = day !== -1 ? day : find('reporting starts');
  const campaign = find('campaign', 'campaign name');
  const campaignId = find('campaign id');
  if (cost === -1 || date === -1 || (campaign === -1 && campaignId === -1)) return undefined;

  const platform = find('platform');
  // Whose file is it?
  // - "Amount spent" is Meta's own heading, so the file is Meta's whatever else
  //   it holds. Split by "Platform" its rows say facebook, instagram,
  //   audience_network, messenger: all of them are Meta spend, and filing some
  //   under another platform would let a later plain export count them twice.
  // - A file is Google's only when it carries a heading Google writes and a
  //   hand-typed list does not ("Impr.", "Currency code", "Campaign ID").
  //   "day, campaign, cost" alone could be anybody's spend.
  // - Everything else is a simple list and must say the platform on each row.
  const googleOwn = names[date] === 'day' && find('impr', 'currency code', 'campaign id') !== -1;
  const shape: SpendShape = metaCost !== -1 ? 'meta' : platform === -1 && googleOwn ? 'google' : 'simple';
  const metaCurrency = metaCost !== -1 ? /\(([a-z]{3})\)$/.exec(names[metaCost])?.[1] : undefined;
  let width = names.length;
  while (width > 0 && names[width - 1] === '') width -= 1;
  return {
    shape,
    dollars: !metaCurrency || metaCurrency === 'usd',
    width,
    date,
    ends: day === -1 ? find('reporting ends') : -1,
    platform,
    campaign,
    campaignId,
    cost,
    clicks: find('link clicks', 'clicks'),
    impressions: find('impr', 'impressions'),
    currency: find('currency code', 'currency'),
  };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function realDay(year: number, month: number, day: number): string | undefined {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1) return undefined;
  // Day 0 of the next month is the last day of this one.
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return undefined;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * A date as the exports write it, as YYYY-MM-DD: "2026-12-01", "12/1/2026" (the
 * US order, month first) or "Dec 1, 2026". A date that does not exist
 * (February 30) is no date.
 */
export function spendDay(text: string): string | undefined {
  const value = text.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value);
  if (m) return realDay(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  if (m) return realDay(Number(m[3]), Number(m[1]), Number(m[2]));
  m = /^([A-Za-z]{3,9})\.? (\d{1,2}), (\d{4})$/.exec(value);
  if (m) {
    const month = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
    return month === -1 ? undefined : realDay(Number(m[3]), month + 1, Number(m[2]));
  }
  return undefined;
}

/**
 * An amount of money as the exports write it, in cents: "$1,204.50", "45.12",
 * "1204", "USD 12.00". Nothing comes back for an empty cell, "--", a negative
 * amount or anything else that is not a plain amount.
 */
export function spendCents(text: string): number | undefined {
  let value = text.trim().replace(/^(?:usd|us\$|\$)\s*|\s*(?:usd|\$)$/gi, '');
  if (!/^\d[\d.,]*$/.test(value)) return undefined;
  const comma = value.lastIndexOf(',');
  const dot = value.lastIndexOf('.');
  if (comma !== -1 && dot !== -1) {
    // Both marks: the later one is the decimal mark ("1,204.50", or "1.204,50" as Europe writes it).
    value = comma > dot ? value.replace(/\./g, '').replace(',', '.') : value.replace(/,/g, '');
  } else if (comma !== -1) {
    // Commas only: thousands ("1,204"), unless it reads as a decimal comma ("12,5").
    if (/^\d{1,3}(?:,\d{3})+$/.test(value)) value = value.replace(/,/g, '');
    else if (/^\d+,\d{1,2}$/.test(value)) value = value.replace(',', '.');
    else return undefined;
  }
  if (!/^\d+(?:\.\d*)?$/.test(value)) return undefined;
  const [whole, part = ''] = value.split('.');
  // Worked out on the digits, not as a fraction: 1.15 as a fraction is 114.99999 cents.
  const cents = Number(whole) * 100 + Number((part + '00').slice(0, 2)) + (Number(part[2] ?? 0) >= 5 ? 1 : 0);
  return Number.isSafeInteger(cents) && cents <= MAX_INT ? cents : undefined;
}

/** A count of clicks or impressions: "18,330" is 18330. Empty or "--" is not known. */
function spendCount(text: string | undefined): number | null {
  const value = (text ?? '').trim().replace(/,/g, '');
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
  const n = Math.round(Number(value));
  return n <= MAX_INT ? n : null;
}

/**
 * The ad platform a platform column names: "Google Ads" and "adwords" are
 * google, "Facebook" is meta, "Bing" is microsoft, "TikTok" is tiktok. The
 * names and their words are the list in lib/ad-platforms.ts, the same one the
 * report looks spend up by. Anything it does not know (a mailer, a radio spot)
 * is "other" with its own name behind it ("other:valpak"), so two of them with
 * a campaign of the same name on the same day stay two rows.
 *
 * Whole words only: "Metal signs" and "Bingo night" name no platform. A name
 * written as one word or as two still counts ("GoogleAds", "Tik Tok"). A
 * single letter names a platform only at the start of the cell: "X" and "X Ads"
 * are the platform, "Brand X" is not. "Threads" and "Messenger" name one only
 * when the cell says nothing else but "ads": "City Messenger" is a paper.
 */
export function spendPlatform(text: string): SpendPlatform {
  const words = text.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const named = (word: string) => platformOfFileWord(word) ?? (word.endsWith('ads') ? platformOfFileWord(word.slice(0, -3)) : undefined);
  for (const [at, word] of words.entries()) {
    if (word.length === 1 && at > 0) continue;
    const platform = named(word);
    if (platform) return platform;
  }
  // "Tik Tok" and "Next Door": the cell as a whole is the name.
  const whole = words.join('');
  const alone = platformOfLoneFileWord(whole) ?? platformOfLoneFileWord(whole.replace(/ads?$/, ''));
  return (words.length > 1 ? named(whole) : undefined) ?? alone ?? otherPlatform(text);
}

/**
 * True for a campaign id a spreadsheet has damaged. Opened in a spreadsheet and
 * saved again, an 18-digit id comes back as "1.20216E+17". That is no longer
 * the id, and every campaign of the account now carries the same one.
 */
function roundedId(id: string): boolean {
  return /^\d(?:\.\d+)?e\+?\d+$/i.test(id);
}

function tidy(text: string | undefined): string {
  return (text ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX);
}

function findHeading(text: string): { columns: SpendColumns; records: CsvRecord[]; at: number } | undefined {
  // Google's "Excel .csv" download uses tabs. Some spreadsheets save with semicolons.
  for (const delimiter of [',', '\t', ';']) {
    const records = splitCsv(text, delimiter);
    // The heading line sits under a title and a date range at most. It is never far down.
    for (let at = 0; at < Math.min(records.length, 30); at++) {
      const columns = spendColumns(records[at].cells);
      if (columns) return { columns, records, at };
    }
  }
  return undefined;
}

/**
 * Read an ad spend file, as pasted or uploaded. Three kinds are understood, by
 * their heading line:
 *
 *   simple      date, platform, campaign, cost
 *   Google Ads  Day, Campaign, Campaign ID, Cost, Clicks, Impr.
 *   Meta        Day (or Reporting starts), Campaign name, Campaign ID,
 *               Amount spent (USD), Link clicks, Impressions
 *
 * Meta's file is known by "Amount spent" and Google's by a heading only Google
 * writes ("Impr.", "Currency code", "Campaign ID"). Their rows need no platform
 * column. Any other list must name the platform on each row.
 *
 * The exports are taken as they come: a title line and a date range above the
 * heading, "Total" lines, quoted cells with commas in them, "$" and thousands
 * separators, extra columns, columns in any order, line ends of any kind. Each
 * row that is not used is listed in `skipped` with its line number and the
 * reason.
 *
 * A row with more cells than the heading line is never used. That is what a
 * hand-typed "12,000" without quotes looks like: two cells, "12" and "000", and
 * every cell after them one place off. Read as it stands it would be $12.
 *
 * Rows for the same day, platform and campaign are added up, since an export
 * split by ad set, by device or by placement has several. A line that is there
 * twice, letter for letter, is counted once.
 */
export function parseSpendCsv(text: string): SpendParse {
  // A lone "carriage return" ends a line too: old Mac spreadsheets save that way.
  const found = findHeading(text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n'));
  if (!found) return { shape: null, rows: [], lines: [], skipped: [], notes: [] };
  const { columns: c, records, at } = found;

  const merged = new Map<string, { row: SpendRow; line: number }>();
  const skipped: SpendSkip[] = [];
  const notes: SpendNote[] = [];
  const seen = new Set<string>();

  for (const record of records.slice(at + 1)) {
    const cells = record.cells.map((cell) => cell.trim());
    if (cells.every((cell) => cell === '')) continue;
    const skip = (reason: SpendSkipReason) => skipped.push({ line: record.line, reason });

    const day = spendDay(cells[c.date] ?? '');
    if (!day && cells.some((cell) => /^(?:grand )?total\b/i.test(cell))) {
      skip('total');
      continue;
    }
    if (cells.some((cell, i) => i >= c.width && cell !== '')) {
      skip('too_many_columns');
      continue;
    }
    if (!day) {
      skip('no_date');
      continue;
    }
    if (c.ends !== -1 && cells[c.ends] && spendDay(cells[c.ends]) !== day) {
      skip('several_days');
      continue;
    }
    if (!c.dollars || (c.currency !== -1 && cells[c.currency] && cells[c.currency].toUpperCase() !== 'USD')) {
      skip('currency');
      continue;
    }

    let platform: SpendPlatform;
    if (c.shape === 'google') platform = 'google';
    else if (c.shape === 'meta') {
      // Meta's own "Platform" column says where inside Meta an ad ran. Only a
      // row that names another ad platform outright (a sheet somebody put
      // together under Meta's headings) is filed under that one.
      const named = c.platform === -1 ? 'meta' : spendPlatform(cells[c.platform] ?? '');
      platform = isOtherPlatform(named) ? 'meta' : named;
    } else if (c.platform !== -1 && cells[c.platform]) platform = spendPlatform(cells[c.platform]);
    else {
      skip('no_platform');
      continue;
    }

    const name = tidy(c.campaign === -1 ? '' : cells[c.campaign]);
    let id = tidy(c.campaignId === -1 ? '' : cells[c.campaignId]).replace(/^--$/, '');
    const rounded = roundedId(id);
    // A damaged id would file different campaigns under one key that matches nothing. The name still tells them apart.
    if (rounded) id = '';
    const key = (id || name).toLowerCase();
    if (!key || key === '--') {
      skip('no_campaign');
      continue;
    }

    const cost = spendCents(cells[c.cost] ?? '');
    if (cost === undefined) {
      skip('no_cost');
      continue;
    }

    const whole = cells.join('\u0001');
    if (seen.has(whole)) {
      skip('repeat');
      continue;
    }
    seen.add(whole);
    if (rounded) notes.push({ line: record.line, reason: 'rounded_id' });

    const clicks = c.clicks === -1 ? null : spendCount(cells[c.clicks]);
    const impressions = c.impressions === -1 ? null : spendCount(cells[c.impressions]);
    const mergeKey = `${day}\u0001${platform}\u0001${key}`;
    const before = merged.get(mergeKey)?.row;
    if (before) {
      before.cost_cents = Math.min(before.cost_cents + cost, MAX_INT);
      if (clicks !== null) before.clicks = Math.min((before.clicks ?? 0) + clicks, MAX_INT);
      if (impressions !== null) before.impressions = Math.min((before.impressions ?? 0) + impressions, MAX_INT);
      if (!before.campaign && name) before.campaign = name;
    } else {
      merged.set(mergeKey, {
        line: record.line,
        row: { day, platform, campaign_key: key, campaign: name || null, cost_cents: cost, clicks, impressions },
      });
    }
  }

  const kept = [...merged.values()];
  return { shape: c.shape, rows: kept.map((k) => k.row), lines: kept.map((k) => k.line), skipped, notes };
}

/** The first and last day a set of rows covers, or null for no rows. */
export function spendPeriod(rows: ReadonlyArray<{ day: string }>): { from: string; to: string } | null {
  if (!rows.length) return null;
  let from = rows[0].day;
  let to = rows[0].day;
  for (const row of rows) {
    if (row.day < from) from = row.day;
    if (row.day > to) to = row.day;
  }
  return { from, to };
}

/**
 * The text of an uploaded file. Google's "Excel .csv" download is saved two
 * bytes per letter (UTF-16); everything else is plain UTF-8. The mark at the
 * start of the file says which.
 */
export function decodeCsvBytes(bytes: Uint8Array): string {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  return new TextDecoder(encoding).decode(bytes).replace(/^\ufeff/, '');
}

// ── What the admin forms show after a press ─────────────────────────────────

/** How saving a new link went. Null before the first press. */
export type LinkSaveState =
  | null
  | { status: 'saved'; slug: string }
  | { status: 'invalid'; field: LinkField; problem: DestinationProblem | 'missing' | 'slug' }
  /** "taken": the short name is in use. "not_live": nothing is saved off the live site. */
  | { status: 'taken' | 'not_live' | 'failed' };

/** Rows of one import that share a reason: skipped rows, or rows kept with a note. */
export interface SpendGroup<Reason extends string> {
  reason: Reason;
  count: number;
  /** The first few line numbers, enough to find them in the file. */
  lines: number[];
}

/** Skipped rows of one import, gathered by reason. */
export type SpendSkipGroup = SpendGroup<SpendSkipReason>;

/** Gather rows by reason, the most frequent reason first. */
export function groupSkips<Reason extends string>(
  items: ReadonlyArray<{ line: number; reason: Reason }>,
  show = 5
): SpendGroup<Reason>[] {
  const groups = new Map<Reason, SpendGroup<Reason>>();
  for (const { line, reason } of items) {
    const group = groups.get(reason) ?? { reason, count: 0, lines: [] };
    group.count += 1;
    if (group.lines.length < show) group.lines.push(line);
    groups.set(reason, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

/** How one ad spend import went. Null before the first press. */
export type SpendImportState = null | {
  /**
   * saved: written to the database. not_live: read, but nothing is saved off
   * the live site. failed: the database refused. The rest: nothing usable came in.
   */
  status: 'saved' | 'not_live' | 'failed' | 'nothing' | 'too_big' | 'no_heading' | 'no_rows' | 'too_many';
  shape: SpendShape | null;
  /** Rows read and fit to save. */
  read: number;
  /** Rows written, once saved. */
  written: number | null;
  period: { from: string; to: string } | null;
  skipped: SpendSkipGroup[];
  /** Rows that were read and kept, with something the person importing should know. */
  noted: SpendGroup<SpendNoteReason>[];
};

type SpendReport = NonNullable<SpendImportState>;

/** What an import has to say before anything is saved: rows read, rows skipped and why, the days covered. */
export function spendReport(parsed: SpendParse): Omit<SpendReport, 'status'> {
  return {
    shape: parsed.shape,
    read: parsed.rows.length,
    written: null,
    period: spendPeriod(parsed.rows),
    skipped: groupSkips(parsed.skipped),
    noted: groupSkips(parsed.notes),
  };
}

/**
 * The report of an import once its rows are saved. `held` are the rows the
 * database left out because their day already holds the same campaign under its
 * id (lib/spend-queries.ts `upsertSpend`). They move from "read" to "skipped",
 * each with the line of the file it came from. When every row was left out,
 * nothing was imported and the report says so.
 *
 * `changed` are the rows that replaced another amount for the same day and
 * campaign. They are saved like any other, and noted.
 */
export function savedSpendReport(
  parsed: SpendParse,
  saved: { written: number; held: readonly SpendRowKey[]; changed: readonly SpendRowKey[] }
): SpendReport {
  const spot = (row: SpendRowKey) => `${row.day}\u0001${row.platform}\u0001${row.campaign_key}`;
  const lineOf = new Map(parsed.rows.map((row, i) => [spot(row), parsed.lines[i]]));
  const lines = <Reason extends string>(rows: readonly SpendRowKey[], reason: Reason) =>
    rows.map((row) => ({ line: lineOf.get(spot(row)) ?? 0, reason }));
  const inOrder = <Item extends { line: number }>(items: Item[]) => items.sort((a, b) => a.line - b.line);
  return {
    ...spendReport(parsed),
    status: saved.written > 0 ? 'saved' : 'no_rows',
    read: parsed.rows.length - saved.held.length,
    written: saved.written,
    skipped: groupSkips(inOrder([...parsed.skipped, ...lines(saved.held, 'has_ids')])),
    noted: groupSkips(inOrder([...parsed.notes, ...lines(saved.changed, 'new_amount')])),
  };
}
