/**
 * Where a visitor came from, so every booking can say which ad (or search,
 * or link) brought that person to the site.
 *
 * The browser side (`captureTouch`, run once per page load by
 * AttributionCapture in the root layout) remembers two "touches" in
 * localStorage:
 * - first: the first time this browser reached the site (kept 90 days)
 * - last: the latest arrival that carried an ad click id, UTM tags or a
 *   referrer from another site
 * Every booking form sends both (`readAttribution`) with the booking. The
 * server cleans them (`sanitizeAttribution`), writes a one-line summary into
 * the reservation notes and shows a "Came from" row in the team email
 * (`describeAttribution`).
 *
 * Nothing personal is kept: only ad tags, click ids, the referring site and
 * the landing page path (no query string).
 */

import { channelLabel } from './channels';
import { CLICK_ID_KEYS, MAX_PATH_TOUCHES, STORAGE } from './tracking-config';

export interface Touch {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  utm_term?: string;
  utm_id?: string;
  utm_source_platform?: string;
  utm_creative_format?: string;
  utm_marketing_tactic?: string;
  // Ad click ids: Google (gclid, gbraid, wbraid, dclid, and srsltid for free
  // shopping listings), Meta, Microsoft, TikTok, X, LinkedIn, Pinterest,
  // Snapchat (`ScCid` in the address) and Reddit.
  gclid?: string;
  gbraid?: string;
  wbraid?: string;
  fbclid?: string;
  msclkid?: string;
  ttclid?: string;
  twclid?: string;
  li_fat_id?: string;
  epik?: string;
  sccid?: string;
  rdt_cid?: string;
  dclid?: string;
  srsltid?: string;
  // What Google adds next to its click ids.
  gad_source?: string;
  gad_campaignid?: string;
  gclsrc?: string;
  // What our Meta ad links add: which campaign, ad set, ad and placement.
  campaign_id?: string;
  adset_id?: string;
  ad_id?: string;
  placement?: string;
  site_source_name?: string;
  /** Referring site, origin + path only (no query). */
  referrer?: string;
  /** Path the visitor landed on (no query). */
  landing?: string;
  /** ISO time of the arrival. */
  at?: string;
  /**
   * A link in our own emails or printed pieces (utm_source=busby). Kept in the
   * path, but it never replaces the ad that brought the visitor.
   */
  owned?: boolean;
}

export interface Attribution {
  first?: Touch;
  last?: Touch;
  /** Every arrival, oldest first. */
  path?: Touch[];
}

type TouchTextKey = Exclude<keyof Touch, 'owned'>;

const FIRST_KEY = STORAGE.firstTouch;
const LAST_KEY = STORAGE.lastTouch;
const FIRST_TOUCH_DAYS = 90;
const MAX_LEN = 200;
// Click ids run long, and a cut-off one matches no click.
const MAX_CLICK_ID_LEN = 500;

// The list lives in lib/tracking-config.ts so lib/channels.ts can read it
// without loading this file (this file loads channels.ts).
export { CLICK_ID_KEYS };
// Every key in that list must be a text field of Touch.
CLICK_ID_KEYS satisfies readonly TouchTextKey[];

const CLICK_IDS = new Set<string>(CLICK_ID_KEYS);

// What a page load records from its address today. Step B1 widens this to
// every key below, when the browser side learns the new ad platforms.
const PARAM_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'utm_id',
  'gclid',
  'gbraid',
  'wbraid',
  'fbclid',
] as const;

// Everything a stored or submitted touch may hold. The first ten stay first so
// a touch saved before the new keys existed reads back exactly as it was.
const TOUCH_KEYS: readonly TouchTextKey[] = [
  ...PARAM_KEYS,
  'msclkid',
  'ttclid',
  'twclid',
  'li_fat_id',
  'epik',
  'sccid',
  'rdt_cid',
  'dclid',
  'srsltid',
  'gad_source',
  'gad_campaignid',
  'gclsrc',
  'utm_source_platform',
  'utm_creative_format',
  'utm_marketing_tactic',
  'campaign_id',
  'adset_id',
  'ad_id',
  'placement',
  'site_source_name',
  'referrer',
  'landing',
  'at',
];

function clean(value: unknown, max = MAX_LEN): string | undefined {
  if (typeof value !== 'string') return undefined;
  // Strip control characters; keep it short.
  const v = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
  return v || undefined;
}

/** A click id that is too long is dropped, never cut: a cut one matches no click. */
function cleanClickId(value: unknown): string | undefined {
  const v = clean(value, MAX_CLICK_ID_LEN + 1);
  return v && v.length <= MAX_CLICK_ID_LEN ? v : undefined;
}

/** Keep only known keys with short string values. Safe on untrusted input. */
export function sanitizeTouch(raw: unknown): Touch | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const out: Touch = {};
  for (const k of TOUCH_KEYS) {
    const v = CLICK_IDS.has(k) ? cleanClickId(src[k]) : clean(src[k]);
    if (v) out[k] = v;
  }
  if (!Object.keys(out).length) return undefined;
  if (src.owned === true) out.owned = true;
  return out;
}

export function sanitizeAttribution(raw: unknown): Attribution | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const first = sanitizeTouch(src.first);
  const last = sanitizeTouch(src.last);
  // The latest arrivals are the ones worth keeping when a list is too long.
  const path = Array.isArray(src.path)
    ? src.path
        .slice(-MAX_PATH_TOUCHES)
        .map(sanitizeTouch)
        .filter((t): t is Touch => Boolean(t))
    : [];
  if (!first && !last && !path.length) return undefined;
  return { ...(first ? { first } : {}), ...(last ? { last } : {}), ...(path.length ? { path } : {}) };
}

// ── Browser side ────────────────────────────────────────────────────────────

function readStored(key: string): Touch | undefined {
  try {
    const raw = localStorage.getItem(key);
    return raw ? sanitizeTouch(JSON.parse(raw)) : undefined;
  } catch {
    return undefined;
  }
}

function writeStored(key: string, touch: Touch) {
  try {
    localStorage.setItem(key, JSON.stringify(touch));
  } catch {
    /* storage unavailable (private mode): attribution is best effort */
  }
}

function externalReferrer(): string | undefined {
  try {
    if (!document.referrer) return undefined;
    const ref = new URL(document.referrer);
    const host = ref.hostname.replace(/^www\./, '');
    const self = window.location.hostname.replace(/^www\./, '');
    if (host === self) return undefined;
    // Coming back from Stripe's payment page is not a new arrival. Counting it as
    // one would replace the ad that brought this buyer.
    if (host === 'stripe.com' || host.endsWith('.stripe.com')) return undefined;
    return `${ref.origin}${ref.pathname}`;
  } catch {
    return undefined;
  }
}

/**
 * Record this page load as a touch if it is a new arrival. Call once per full
 * page load (client-side navigations keep the same URL tags and referrer).
 */
export function captureTouch(): void {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  const touch: Touch = {};
  for (const k of PARAM_KEYS) {
    const v = clean(params.get(k), CLICK_IDS.has(k) ? MAX_CLICK_ID_LEN : MAX_LEN);
    if (v) touch[k] = v;
  }
  const referrer = externalReferrer();
  if (referrer) touch.referrer = referrer;
  const arrived = Object.keys(touch).length > 0;
  touch.landing = clean(window.location.pathname);
  touch.at = new Date().toISOString();

  const first = readStored(FIRST_KEY);
  const firstExpired =
    !first?.at || Date.now() - Date.parse(first.at) > FIRST_TOUCH_DAYS * 24 * 60 * 60 * 1000;
  // A direct visit (no tags, no referrer) still counts as the first touch.
  if (!first || firstExpired) writeStored(FIRST_KEY, touch);
  if (arrived) writeStored(LAST_KEY, touch);
}

/**
 * The name the rest of the tracking code uses for `captureTouch`. Step B1 makes
 * this the real one (safe to call more than once per page load) and keeps
 * `captureTouch` as the old name for it.
 */
export function captureArrival(): void {
  captureTouch();
}

/** Both touches, for a booking form to send with the booking. */
export function readAttribution(): Attribution {
  const first = readStored(FIRST_KEY);
  const last = readStored(LAST_KEY);
  return { ...(first ? { first } : {}), ...(last ? { last } : {}) };
}

function withoutClickIds(t: Touch): Touch {
  const out = { ...t };
  for (const k of CLICK_ID_KEYS) delete out[k];
  return out;
}

/**
 * Forget the ad click ids this browser has stored. Run when a visitor opts out:
 * a click id is what lets an ad platform tie a later booking to one person's click.
 */
export function stripClickIds(): void {
  if (typeof window === 'undefined') return;
  for (const key of [FIRST_KEY, LAST_KEY]) {
    const touch = readStored(key);
    if (touch) writeStored(key, withoutClickIds(touch));
  }
  try {
    const raw = localStorage.getItem(STORAGE.touches);
    const list: unknown = raw ? JSON.parse(raw) : undefined;
    if (!Array.isArray(list)) return;
    const kept = list
      .map(sanitizeTouch)
      .filter((t): t is Touch => Boolean(t))
      .map(withoutClickIds);
    localStorage.setItem(STORAGE.touches, JSON.stringify(kept));
  } catch {
    /* storage unavailable or unreadable: nothing usable is stored */
  }
}

// ── Server side: store it ───────────────────────────────────────────────────

/** The arrival a step or an order is credited to: the latest one that came from somewhere. */
export function creditedTouch(attr: Attribution | undefined): Touch | undefined {
  return attr?.last ?? attr?.first;
}

/**
 * The latest value of each ad click id across every arrival. A visitor who came
 * from a Google ad last week and a Meta ad today has both.
 */
export function clickIds(attr: Attribution | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!attr) return out;
  // Oldest to newest, so a later click replaces an earlier one from the same platform.
  const touches = [attr.first, ...(attr.path ?? []), attr.last];
  for (const t of touches) {
    if (!t) continue;
    for (const k of CLICK_ID_KEYS) {
      const v = t[k];
      if (v) out[k] = v;
    }
  }
  return out;
}

// ── Server side: describe it for people ─────────────────────────────────────

// The plain names ("Instagram ad", "Google search (not an ad)") live in
// lib/channels.ts. Exported from here too, so older imports keep working.
export { channelLabel };

function touchDetail(t: Touch): string {
  const parts: string[] = [];
  if (t.utm_campaign) parts.push(`campaign "${t.utm_campaign}"`);
  if (t.utm_content) parts.push(`ad "${t.utm_content}"`);
  if (t.utm_term) parts.push(`keyword "${t.utm_term}"`);
  if (t.landing) parts.push(`landed on ${t.landing}`);
  if (t.at) {
    const d = new Date(t.at);
    if (!Number.isNaN(d.getTime())) {
      parts.push(
        d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Chicago' })
      );
    }
  }
  return parts.join(', ');
}

function sameArrival(a: Touch, b: Touch): boolean {
  return a.at === b.at && a.landing === b.landing;
}

/**
 * Human summary of a booking's attribution: `lines` for the team email,
 * `oneLine` for the reservation notes. Undefined when nothing was sent (an
 * old cached page, or storage blocked).
 */
export function describeAttribution(
  attr: Attribution | undefined
): { lines: string[]; oneLine: string } | undefined {
  if (!attr || (!attr.first && !attr.last)) return undefined;
  const { first, last } = attr;
  const lines: string[] = [];
  const say = (prefix: string, t: Touch) => {
    const detail = touchDetail(t);
    return `${prefix}${channelLabel(t)}${detail ? ` (${detail})` : ''}`;
  };
  if (last && (!first || !sameArrival(first, last))) {
    lines.push(say('Latest visit: ', last));
    if (first) lines.push(say('First visit: ', first));
  } else if (first) {
    lines.push(say('', first));
  }
  return { lines, oneLine: lines.join('; ') };
}
