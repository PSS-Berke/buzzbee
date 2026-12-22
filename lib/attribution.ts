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

export interface Touch {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  utm_term?: string;
  utm_id?: string;
  gclid?: string;
  gbraid?: string;
  wbraid?: string;
  fbclid?: string;
  /** Referring site, origin + path only (no query). */
  referrer?: string;
  /** Path the visitor landed on (no query). */
  landing?: string;
  /** ISO time of the arrival. */
  at?: string;
}

export interface Attribution {
  first?: Touch;
  last?: Touch;
}

const FIRST_KEY = 'bb_first_touch';
const LAST_KEY = 'bb_last_touch';
const FIRST_TOUCH_DAYS = 90;
const MAX_LEN = 200;
// Click ids run long, and a cut-off one matches no click.
const MAX_CLICK_ID_LEN = 500;
const CLICK_ID_KEYS = new Set<string>(['gclid', 'gbraid', 'wbraid', 'fbclid']);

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

const TOUCH_KEYS: readonly (keyof Touch)[] = [...PARAM_KEYS, 'referrer', 'landing', 'at'];

function clean(value: unknown, max = MAX_LEN): string | undefined {
  if (typeof value !== 'string') return undefined;
  // Strip control characters; keep it short.
  // eslint-disable-next-line no-control-regex
  const v = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
  return v || undefined;
}

/** Keep only known keys with short string values. Safe on untrusted input. */
export function sanitizeTouch(raw: unknown): Touch | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const out: Touch = {};
  for (const k of TOUCH_KEYS) {
    const v = clean(src[k], CLICK_ID_KEYS.has(k) ? MAX_CLICK_ID_LEN : MAX_LEN);
    if (v) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export function sanitizeAttribution(raw: unknown): Attribution | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const first = sanitizeTouch(src.first);
  const last = sanitizeTouch(src.last);
  if (!first && !last) return undefined;
  return { ...(first ? { first } : {}), ...(last ? { last } : {}) };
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
    const v = clean(params.get(k), CLICK_ID_KEYS.has(k) ? MAX_CLICK_ID_LEN : MAX_LEN);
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

/** Both touches, for a booking form to send with the booking. */
export function readAttribution(): Attribution {
  const first = readStored(FIRST_KEY);
  const last = readStored(LAST_KEY);
  return { ...(first ? { first } : {}), ...(last ? { last } : {}) };
}

// ── Server side: store it ───────────────────────────────────────────────────

/** The arrival a step or an order is credited to: the latest one that came from somewhere. */
export function creditedTouch(attr: Attribution | undefined): Touch | undefined {
  return attr?.last ?? attr?.first;
}

// ── Server side: describe it for people ─────────────────────────────────────

const META_SOURCES: Record<string, string> = {
  ig: 'Instagram',
  instagram: 'Instagram',
  fb: 'Facebook',
  facebook: 'Facebook',
  meta: 'Meta',
  an: 'Meta Audience Network',
  msg: 'Messenger',
  messenger: 'Messenger',
};

const PAID_MEDIUMS = new Set(['paid', 'cpc', 'ppc', 'paidsocial', 'paid_social', 'paid-social', 'ads', 'ad', 'display']);

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return undefined;
  }
}

/** Short label for a touch, e.g. "Instagram ad" or "Google search (not an ad)". */
export function channelLabel(t: Touch): string {
  const source = t.utm_source?.toLowerCase();
  const medium = t.utm_medium?.toLowerCase();
  const paid = medium ? PAID_MEDIUMS.has(medium) : false;
  const ref = hostOf(t.referrer);

  if (t.gclid || t.gbraid || t.wbraid || (source === 'google' && paid)) return 'Google ad';
  if (source && META_SOURCES[source]) {
    return paid || t.fbclid ? `${META_SOURCES[source]} ad` : `${META_SOURCES[source]} (not an ad)`;
  }
  if (t.fbclid) {
    if (ref?.includes('instagram')) return 'Instagram ad';
    if (ref?.includes('facebook') || ref === 'fb.me' || ref === 'm.facebook.com') return 'Facebook ad';
    return 'Facebook or Instagram ad';
  }
  if ((source === 'bing' || source === 'microsoft') && paid) return 'Microsoft (Bing) ad';
  if (source) return `${t.utm_source}${t.utm_medium ? ` / ${t.utm_medium}` : ''}`;
  if (ref) {
    if (/(^|\.)google\./.test(ref)) return 'Google search (not an ad)';
    if (ref.includes('bing.com')) return 'Bing search (not an ad)';
    if (ref.includes('duckduckgo') || ref.includes('yahoo.')) return 'Web search (not an ad)';
    if (ref.includes('instagram.com')) return 'Instagram (not an ad)';
    if (ref.includes('facebook.com')) return 'Facebook (not an ad)';
    if (ref.includes('yelp.')) return 'Yelp';
    return `Link on ${ref}`;
  }
  return 'Direct visit, typed the address or a bookmark';
}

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
