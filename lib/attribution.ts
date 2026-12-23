/**
 * Where a visitor came from, so every booking, order and signup can say which
 * ad (or search, or link) brought that person to the site.
 *
 * The browser side (`captureArrival`, run once per page load, before the first
 * event is sent) remembers three things in localStorage:
 * - first: the first time this browser reached the site (kept 90 days)
 * - last: the latest arrival that carried an ad click id, UTM tags or a
 *   referrer from another site
 * - the path: every such arrival, oldest first, up to 20
 * An arrival older than 90 days is dropped the next time the site is opened and
 * is never sent. Every booking form, checkout and signup sends all three
 * (`readAttribution`). The server cleans them (`sanitizeAttribution`), saves
 * them next to the booking, order or signup, and shows a "Came from" row in the
 * team email (`describeAttribution`).
 *
 * What is kept: ad tags, the referring site, the landing page path (no query
 * string), and ad click ids. A click id is the ad platform's own id for one
 * click, so it can point at one person. Click ids stay on the device and are
 * sent to our server only with a booking, an order or a signup. While a visitor
 * is opted out (our switch, Global Privacy Control, or a visit from Europe) no
 * click id is stored, and the ones stored before are removed: at once when the
 * switch is pressed, and otherwise on the next page the opted-out browser opens
 * (`stripClickIds`, run by lib/privacy.ts `forgetAdIdentifiers`). The tags and
 * the referring site are still kept, so we still know which ad or link it was,
 * only not which click. In place of its ids an arrival keeps the names of the
 * kinds it had (`click_kinds`, e.g. "fbclid"), never a value: an ad whose link
 * carried nothing but a click id is then still known to be an ad
 * (`withoutClickIds`). Nothing the visitor typed is kept here.
 */

import { channelLabel, isDirect, isPaymentReferrer } from './channels';
import {
  CLICK_ID_KEYS,
  CLICK_KINDS_KEY,
  MAX_PATH_TOUCHES,
  STORAGE,
  TOUCH_MAX_AGE_DAYS,
  UTM_VOCAB,
} from './tracking-config';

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
  /**
   * What is left once the click ids above are taken out: the names of the kinds
   * this arrival had, e.g. "gclid fbclid". Never a value. It keeps an ad an ad
   * (lib/tracking-config.ts `CLICK_KINDS_KEY`).
   */
  click_kinds?: string;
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
  /**
   * The visitor's first visit, saved in front of the arrivals of a booking, an
   * order or a signup only so the days from first visit can be counted
   * (lib/request-shapes.ts `contextRowFrom`). It is there for its date and is
   * never given credit (lib/attribution-models.ts). Only the server sets it:
   * one sent by a browser is dropped.
   */
  date_only?: boolean;
}

export interface Attribution {
  first?: Touch;
  last?: Touch;
  /** Every arrival, oldest first. */
  path?: Touch[];
}

type TouchTextKey = Exclude<keyof Touch, 'owned' | 'date_only'>;

const FIRST_KEY = STORAGE.firstTouch;
const LAST_KEY = STORAGE.lastTouch;
const PATH_KEY = STORAGE.touches;
const MAX_AGE_MS = TOUCH_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
const MAX_LEN = 200;
// Click ids run long, and a cut-off one matches no click.
const MAX_CLICK_ID_LEN = 500;

// The list lives in lib/tracking-config.ts so lib/channels.ts can read it
// without loading this file (this file loads channels.ts).
export { CLICK_ID_KEYS };
// Every key in that list must be a text field of Touch.
CLICK_ID_KEYS satisfies readonly TouchTextKey[];

const CLICK_IDS = new Set<string>(CLICK_ID_KEYS);

// The field that names the kinds of click id an arrival had must be one too.
CLICK_KINDS_KEY satisfies TouchTextKey;

// What a page load records from its address. The first ten stay first so a
// touch saved before the newer keys existed reads back exactly as it was.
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
] as const satisfies readonly TouchTextKey[];

// A few platforms spell their parameter with capitals. Snapchat adds `ScCid`.
const PARAM_SPELLINGS: Partial<Record<(typeof PARAM_KEYS)[number], string>> = { sccid: 'ScCid' };

// The tags a marketer writes into a link, as opposed to the ids an ad platform adds.
const UTM_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'utm_id',
  'utm_source_platform',
  'utm_creative_format',
  'utm_marketing_tactic',
] as const satisfies readonly TouchTextKey[];

// Everything a stored or submitted touch may hold.
const TOUCH_KEYS: readonly TouchTextKey[] = [...PARAM_KEYS, 'referrer', 'landing', 'at'];

function clean(value: unknown, max = MAX_LEN): string | undefined {
  if (typeof value !== 'string') return undefined;
  // Strip control characters; keep it short. The cut can land inside a
  // character that takes two halves to write (an emoji, say); a lone half is
  // dropped, because the database refuses to store one.
  const v = value
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max)
    .replace(/[\uD800-\uDFFF]/gu, '')
    .trim();
  return v || undefined;
}

/** A click id that is too long is dropped, never cut: a cut one matches no click. */
function cleanClickId(value: unknown): string | undefined {
  const v = clean(value, MAX_CLICK_ID_LEN + 1);
  return v && v.length <= MAX_CLICK_ID_LEN ? v : undefined;
}

/**
 * A `click_kinds` value, cleaned: only names from the list of click ids, each
 * once, in that list's order. Whatever else was in it is dropped, so this field
 * can never carry a value of somebody's choosing, least of all a click id.
 */
function cleanClickKinds(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const named = new Set(value.slice(0, MAX_LEN).split(/\s+/));
  return CLICK_ID_KEYS.filter((k) => named.has(k)).join(' ') || undefined;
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
  const kinds = cleanClickKinds(src[CLICK_KINDS_KEY]);
  if (kinds) out[CLICK_KINDS_KEY] = kinds;
  if (!Object.keys(out).length) return undefined;
  if (src.owned === true) out.owned = true;
  if (src.date_only === true) out.date_only = true;
  return out;
}

/**
 * The arrival without its ad click ids. In their place it keeps the names of
 * the kinds it had ("gclid fbclid"), added to any it already kept.
 *
 * A click id is the ad platform's own id for one click, so it can point at one
 * person. Its name cannot: "fbclid" only says that Meta's kind of click id was
 * there, which is the same for everyone who ever clicked a Meta ad. What is
 * left therefore still says which campaign or site brought the visitor, as the
 * privacy policy promises, and not which click. And it keeps an ad an ad: with
 * the name gone too, an ad whose link carried nothing but a click id would
 * read as a typed address from then on (lib/channels.ts reads the names
 * exactly as it reads the ids).
 *
 * Everything that takes click ids out goes through here: an opted-out browser
 * (below), the server for an opted-out visitor (lib/request-shapes.ts). The
 * nightly clean-up does the same in SQL (lib/marketing-queries.ts
 * `blankOldContextIds`), and tests/tracking-sql.spec.ts holds the two to the
 * same answer.
 */
export function withoutClickIds(t: Touch): Touch {
  const out = { ...t };
  const had = new Set<string>((cleanClickKinds(t[CLICK_KINDS_KEY]) ?? '').split(' '));
  for (const k of CLICK_ID_KEYS) {
    if (out[k]) had.add(k);
    delete out[k];
  }
  const kinds = CLICK_ID_KEYS.filter((k) => had.has(k)).join(' ');
  if (kinds) out[CLICK_KINDS_KEY] = kinds;
  else delete out[CLICK_KINDS_KEY];
  return out;
}

/**
 * An arrival as a browser may send it: cleaned, and without the mark that only
 * the server sets on the first visit it saves for its date.
 */
function sentTouch(raw: unknown): Touch | undefined {
  const touch = sanitizeTouch(raw);
  if (touch) delete touch.date_only;
  return touch;
}

export function sanitizeAttribution(raw: unknown): Attribution | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const first = sentTouch(src.first);
  const last = sentTouch(src.last);
  // The latest arrivals are the ones worth keeping when a list is too long.
  const path = Array.isArray(src.path)
    ? src.path
        .slice(-MAX_PATH_TOUCHES)
        .map(sentTouch)
        .filter((t): t is Touch => Boolean(t))
    : [];
  if (!first && !last && !path.length) return undefined;
  return { ...(first ? { first } : {}), ...(last ? { last } : {}), ...(path.length ? { path } : {}) };
}

// ── Browser side ────────────────────────────────────────────────────────────

// A device's clock can be off by hours (a wrong time zone), not by days.
const CLOCK_SLACK_MS = 24 * 60 * 60 * 1000;

/**
 * Younger than 90 days. A touch with no readable time cannot be shown to be that
 * young, so it is treated as old. So is one dated more than a day ahead: the
 * clock was wrong when it was stored, and trusting it would keep the touch for
 * as long as the clock was ahead, on top of the 90 days.
 */
function fresh(t: Touch | undefined, now: number): t is Touch {
  if (!t?.at) return false;
  const age = now - Date.parse(t.at);
  return Number.isFinite(age) && age <= MAX_AGE_MS && age > -CLOCK_SLACK_MS;
}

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

function removeStored(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* storage unavailable: nothing was stored */
  }
}

function readPath(): Touch[] {
  try {
    const raw = localStorage.getItem(PATH_KEY);
    const list: unknown = raw ? JSON.parse(raw) : undefined;
    if (!Array.isArray(list)) return [];
    return list.map(sanitizeTouch).filter((t): t is Touch => Boolean(t));
  } catch {
    return [];
  }
}

/** The latest arrivals are kept when there are too many. */
function writePath(path: Touch[]) {
  try {
    localStorage.setItem(PATH_KEY, JSON.stringify(path.slice(-MAX_PATH_TOUCHES)));
  } catch {
    /* storage unavailable: attribution is best effort */
  }
}

/** What this page's address says about where the visitor came from. */
function readTags(): Touch {
  const params = new URLSearchParams(window.location.search);
  const tags: Touch = {};
  for (const k of PARAM_KEYS) {
    const other = PARAM_SPELLINGS[k];
    const raw = params.get(k) ?? (other ? params.get(other) : null);
    const v = CLICK_IDS.has(k) ? cleanClickId(raw) : clean(raw);
    if (v) tags[k] = v;
  }
  return tags;
}

type Referrer = { from: 'nowhere' | 'this-site' | 'payment-page' } | { from: 'outside'; url: string };

function readReferrer(): Referrer {
  try {
    if (!document.referrer) return { from: 'nowhere' };
    const ref = new URL(document.referrer);
    const host = ref.hostname.replace(/^www\./, '').toLowerCase();
    const self = window.location.hostname.replace(/^www\./, '').toLowerCase();
    if (host === self) return { from: 'this-site' };
    // Coming back from a payment page (Stripe, Klarna, PayPal...) is not a new
    // arrival. Counting it as one would replace the ad that brought this buyer.
    if (isPaymentReferrer(host)) return { from: 'payment-page' };
    // An app's link (android-app://...) has no web origin; keep its own form.
    const origin = ref.origin && ref.origin !== 'null' ? ref.origin : `${ref.protocol}//${ref.host}`;
    return { from: 'outside', url: `${origin}${ref.pathname}` };
  } catch {
    return { from: 'nowhere' };
  }
}

/** A reload or the back button shows the same address again. That is not arriving again. */
function isRepeatLoad(): boolean {
  try {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (nav) return nav.type === 'reload' || nav.type === 'back_forward';
    // Older phones only have the earlier form of the same answer: 1 is a reload, 2 is back or forward.
    const kind = (performance as unknown as { navigation?: { type?: number } }).navigation?.type;
    return kind === 1 || kind === 2;
  } catch {
    return false;
  }
}

function recordArrival(): void {
  const now = Date.now();
  // A visitor who has opted out (the page head worked that out, `window.__bb`):
  // the ad platform's id for this one click is not kept, only which kind of id
  // it was. What is left still says which ad or link it was. Read from `window`
  // here because lib/privacy.ts loads this file.
  const tags = window.__bb?.optedOut ? withoutClickIds(readTags()) : readTags();
  const referrer = readReferrer();
  const tagged = Object.keys(tags).length > 0;
  // Our own emails and printed pieces. They show up in the path, but must not
  // take the credit from the ad that first brought the visitor.
  const owned = tags.utm_source?.toLowerCase() === UTM_VOCAB.ownedSource;

  const touch: Touch = { ...tags };
  if (referrer.from === 'outside') touch.referrer = referrer.url;
  const landing = clean(window.location.pathname);
  if (landing) touch.landing = landing;
  touch.at = new Date(now).toISOString();
  if (owned) touch.owned = true;

  // First: the first visit ever, replaced once it is 90 days old. A direct
  // visit (no tags, no referrer) still counts as the first touch.
  const first = readStored(FIRST_KEY);
  if (!fresh(first, now)) writeStored(FIRST_KEY, touch);

  // What is stored, with anything older than 90 days dropped.
  const storedLast = readStored(LAST_KEY);
  let last = fresh(storedLast, now) ? storedLast : undefined;
  const storedPath = readPath();
  let path = storedPath.filter((t) => fresh(t, now));
  let lastChanged = false;
  let pathChanged = path.length !== storedPath.length;
  if (storedLast && !last) removeStored(LAST_KEY);

  // A browser that was here before the path was kept: start it from the two
  // arrivals that were.
  if (!path.length) {
    const known: Touch[] = [];
    if (fresh(first, now) && !isDirect(first)) known.push(first);
    if (last && !known.some((t) => sameArrival(t, last as Touch))) known.push(last);
    if (known.length) {
      path = known;
      pathChanged = true;
    }
  }

  const cameFromSomewhere = tagged || referrer.from === 'outside';
  if (cameFromSomewhere && !isRepeatLoad()) {
    if (referrer.from === 'this-site') {
      // A tagged link on one of our own pages (the Instagram bio page tags its
      // buttons). The visitor is already here, so this is not a new arrival and
      // must not replace the ad that brought them. It only says where the visit
      // came from when nothing else does.
      if (!owned) {
        if (!last) {
          last = touch;
          path = [...path, touch];
          lastChanged = pathChanged = true;
        } else if (isDirect(last)) {
          const before = last;
          const filled: Touch = { ...last };
          for (const k of UTM_KEYS) if (tags[k]) filled[k] = tags[k];
          path = path.map((t) => (sameArrival(t, before) ? { ...t, ...filled } : t));
          last = filled;
          lastChanged = pathChanged = true;
        }
      }
    } else {
      // A real arrival joins the path. Unless it is one of our own links, it is
      // also the new "last".
      path = [...path, touch];
      pathChanged = true;
      if (!owned) {
        last = touch;
        lastChanged = true;
      }
    }
  }

  if (lastChanged && last) writeStored(LAST_KEY, last);
  if (pathChanged) writePath(path);
}

let arrivalRecorded = false;

/**
 * Look at this page load and, if the visitor has just arrived from somewhere,
 * remember it. Safe to call any number of times: it acts once per full page load
 * (moving between pages inside the site keeps the same tags and referrer).
 *
 * What counts as arriving:
 * - an address with ad tags or a click id, or a referrer from another site
 * - never a referrer from a payment page, by itself
 * - never a reload or the back button
 * - a tagged link on our own pages only fills in a visit that had no source
 * - one of our own links (utm_source=busby) joins the path but never becomes "last"
 * - for a visitor who has opted out, the click id is left out and only its
 *   kind is kept ("gclid"). An address with a click id and nothing else is
 *   still an arrival: an ad brought this visitor, and which platform's ad is
 *   all that is remembered of it
 */
export function captureArrival(): void {
  if (typeof window === 'undefined' || arrivalRecorded) return;
  arrivalRecorded = true;
  try {
    recordArrival();
  } catch {
    /* attribution is best effort and must never break a page */
  }
}

/** The older name for `captureArrival`. */
export function captureTouch(): void {
  captureArrival();
}

/**
 * Where this visitor came from, for a form to send with a booking, an order or a
 * signup: the first arrival, the latest one, and the path between them. Nothing
 * older than 90 days is returned.
 */
export function readAttribution(): Attribution {
  // A form on the landing page can ask before anything else has run.
  captureArrival();
  const now = Date.now();
  const first = readStored(FIRST_KEY);
  const last = readStored(LAST_KEY);
  const path = readPath()
    .filter((t) => fresh(t, now))
    .slice(-MAX_PATH_TOUCHES);
  return {
    ...(fresh(first, now) ? { first } : {}),
    ...(fresh(last, now) ? { last } : {}),
    ...(path.length ? { path } : {}),
  };
}

/**
 * Forget the ad click ids this browser has stored: a click id is what lets an
 * ad platform tie a later booking to one person's click. Run for an opted-out
 * visitor by lib/privacy.ts `forgetAdIdentifiers`, when the opt-out switch is
 * pressed and on every page load after that. While the opt-out stands,
 * `captureArrival` stores no new one. Each arrival keeps the kinds of id it
 * had (`withoutClickIds`), so it is still known to have been an ad.
 */
export function stripClickIds(): void {
  if (typeof window === 'undefined') return;
  for (const key of [FIRST_KEY, LAST_KEY]) {
    const touch = readStored(key);
    if (touch) writeStored(key, withoutClickIds(touch));
  }
  try {
    const raw = localStorage.getItem(PATH_KEY);
    const list: unknown = raw ? JSON.parse(raw) : undefined;
    if (!Array.isArray(list)) return;
    const kept = list
      .map(sanitizeTouch)
      .filter((t): t is Touch => Boolean(t))
      .map(withoutClickIds);
    localStorage.setItem(PATH_KEY, JSON.stringify(kept));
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
