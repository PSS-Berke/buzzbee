import { captureArrival } from './attribution';
import { bbState, recheckChoice } from './privacy';
import { GA_RESERVED_EVENTS, LIVE_HOST_RE, STORAGE } from './tracking-config';

/**
 * The one door every browser event goes through on its way to Google and Meta.
 *
 * It decides, from the switches the page head worked out (`window.__bb`,
 * lib/head-snippet.ts), whether an event may be sent at all: only on the live
 * site, never from a staff browser, never for a visitor who opted out. The
 * visitor's choice is read again before every send (lib/privacy.ts
 * `recheckChoice`), so a "no" given in another tab since this page loaded
 * counts here from the next event on. It refuses event names Google collects
 * by itself, makes sure the visitor's arrival is recorded before the first
 * event, and tells the on-page debug list about every event.
 *
 * Whenever an event is not sent it is printed to the console instead, so it can
 * be checked without adding fake numbers to the live ad data:
 *   [tracking preview] google <name> <json>    a preview or a local run
 *   [tracking preview] meta <name> <json>
 *   [tracking preview] skipped <name> <json>   opted out, or a staff browser
 *
 * Every event must go through here. The only direct calls to the Google tag and
 * the Meta pixel that belong anywhere else are not events: the page head starts
 * the tags (lib/head-snippet.ts), and both are told to stop the moment the
 * visitor says no, on this page or in another tab (lib/privacy.ts `stopTags`).
 * Those consent calls live there because this file loads lib/privacy.ts, so it
 * cannot be loaded by it.
 */

declare global {
  interface Window {
    gtag?: (...args: unknown[]) => void;
    fbq?: (...args: unknown[]) => void;
  }
}

/** Where an event went. `skipped` = it would have been sent, but the visitor is opted out or staff. */
export type Dest = 'google' | 'meta' | 'skipped';

export interface SentEvent {
  dest: Dest;
  name: string;
  params: Record<string, unknown>;
  /** Milliseconds. */
  at: number;
}

type Params = Record<string, unknown>;

/** True on mybusby.com. Previews and local runs never report. */
export function isLiveSite(): boolean {
  return typeof window !== 'undefined' && LIVE_HOST_RE.test(window.location.hostname);
}

/**
 * May Google and Meta tags run on this page? Only when the page head said so:
 * the live site, not a staff browser, not opted out. If that script did not
 * run, the answer is no.
 *
 * The page head answered when the page loaded, and the page may have been open
 * for hours since. So the visitor's choice is read again first: whoever asks
 * this before a send gets the answer of this moment.
 */
export function tagsAllowed(): boolean {
  if (typeof window === 'undefined') return false;
  recheckChoice();
  return window.__bb?.tags === true;
}

/** A random id in the usual 8-4-4-4-12 form. */
export function uuid(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  // randomUUID is missing on older phones and on pages not served over https.
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** An id the browser pixel and the server copy of one event share, so Meta keeps one. */
export function newEventId(prefix: string): string {
  return `${prefix}-${uuid()}`;
}

/**
 * A value that is safe to send as an event parameter: a short fixed label, never
 * something a visitor typed. Anything else comes back undefined and is dropped.
 */
export function label(v: unknown): string | undefined {
  return typeof v === 'string' && /^[A-Za-z0-9_:.\/ -]{1,64}$/.test(v) ? v : undefined;
}

/** The path of a page address, without the query string (which can hold personal details). */
export function pathOnly(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  try {
    return new URL(v, 'https://www.mybusby.com').pathname.slice(0, 200);
  } catch {
    return undefined;
  }
}

let arrivalRecorded = false;

/** Record where this visitor came from, once per page load, before the first event needs it. */
export function ensureArrival(): void {
  if (arrivalRecorded || typeof window === 'undefined') return;
  arrivalRecorded = true;
  try {
    captureArrival();
  } catch {
    /* attribution is best effort */
  }
}

// ── The debug list ──────────────────────────────────────────────────────────

const RECENT_MAX = 50;
// Replaced, never changed in place, so a list on screen can tell when it moved.
let recent: readonly SentEvent[] = [];
const listeners = new Set<(e: SentEvent) => void>();

function tell(dest: Dest, name: string, params: Params) {
  const event: SentEvent = { dest, name, params, at: Date.now() };
  recent = [...recent.slice(-(RECENT_MAX - 1)), event];
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      /* a broken listener must not stop an event */
    }
  }
}

/** Be told about every event as it is sent (the on-page debug list). Returns the way to stop. */
export function subscribe(listener: (e: SentEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The last 50 events of this page load, oldest first. The debug list opens after
 * the first events have gone out, and reads them from here.
 */
export function recentEvents(): readonly SentEvent[] {
  return recent;
}

const DEBUG_CHANGED = 'bb-debug-changed';

/**
 * Is the on-page debug list switched on? The page head sets the flag from
 * `?bb_debug=1`, on the live site only for a browser signed in to the admin.
 */
export function debugOn(): boolean {
  try {
    return typeof window !== 'undefined' && sessionStorage.getItem(STORAGE.debug) === '1';
  } catch {
    return false;
  }
}

/** Switch the debug list off for this tab. */
export function closeDebug(): void {
  try {
    sessionStorage.removeItem(STORAGE.debug);
  } catch {
    /* storage blocked: there was no flag to clear */
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(DEBUG_CHANGED));
}

/** Be told when the debug list is switched off. Returns the way to stop. */
export function subscribeDebug(onChange: () => void): () => void {
  window.addEventListener(DEBUG_CHANGED, onChange);
  return () => window.removeEventListener(DEBUG_CHANGED, onChange);
}

// ── Sending ─────────────────────────────────────────────────────────────────

const RESERVED = new Set<string>(GA_RESERVED_EVENTS);

/**
 * What to do with one event: send it, or print it. Opted-out and staff browsers
 * print under `skipped`, so a test can see that nothing would have been sent.
 */
function route(): 'send' | 'skipped' | 'preview' {
  if (tagsAllowed()) return 'send';
  const state = bbState();
  return state.optedOut || state.internal ? 'skipped' : 'preview';
}

function preview(dest: Dest, name: string, params: Params) {
  console.info(`[tracking preview] ${dest} ${name} ${JSON.stringify(params)}`);
}

/** Send one event to Google Analytics (and through it to Google Ads). */
export function google(name: string, params: Params = {}): void {
  if (typeof window === 'undefined') return;
  if (RESERVED.has(name)) {
    // Google counts these by itself. Our own copy would count each one twice.
    if (!isLiveSite()) console.error(`[tracking] "${name}" is collected by Google itself, so it was not sent`);
    return;
  }
  ensureArrival();
  const to = route();
  if (to === 'send') {
    window.gtag?.('event', name, params);
    tell('google', name, params);
  } else {
    const dest: Dest = to === 'skipped' ? 'skipped' : 'google';
    preview(dest, name, params);
    tell(dest, name, params);
  }
}

/**
 * Hand Google the hashed contact details that go with the next conversion. Only
 * when tags may run: an opted-out visitor's details never reach the page's tags.
 */
export function googleUserData(data?: Params): void {
  if (!data || !Object.keys(data).length || !tagsAllowed()) return;
  window.gtag?.('set', 'user_data', data);
}

/**
 * Send one event to the Meta pixel. `eventId` is shared with the server's copy so
 * Meta keeps one. `custom` is for our own event names (Meta's `trackCustom`).
 */
export function meta(name: string, params: Params, opts: { eventId?: string; custom?: boolean } = {}): void {
  if (typeof window === 'undefined') return;
  ensureArrival();
  const shown = opts.eventId ? { ...params, eventID: opts.eventId } : params;
  const to = route();
  if (to === 'send') {
    const kind = opts.custom ? 'trackCustom' : 'track';
    // The pixel reads a fourth argument even when it is undefined, so leave it off.
    if (opts.eventId) window.fbq?.(kind, name, params, { eventID: opts.eventId });
    else window.fbq?.(kind, name, params);
    tell('meta', name, shown);
  } else {
    const dest: Dest = to === 'skipped' ? 'skipped' : 'meta';
    preview(dest, name, shown);
    tell(dest, name, shown);
  }
}

/**
 * True the first time it is asked about `key` in this browser, false after.
 * Stops a reload from counting the same booking or order twice. When storage is
 * blocked it answers true: counting is better than losing the sale, and Google
 * and Meta drop a repeat of the same id themselves.
 */
export function firstTime(key: string): boolean {
  try {
    const k = `${STORAGE.donePrefix}${key}`;
    if (localStorage.getItem(k)) return false;
    localStorage.setItem(k, '1');
    return true;
  } catch {
    return true;
  }
}
