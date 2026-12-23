import { captureArrival } from './attribution';
import { LIVE_HOST_RE, STORAGE } from './tracking-config';

/**
 * The one door every browser event goes through on its way to Google and Meta.
 *
 * What this module will do (Step B1 fills it in): decide once per page load
 * whether anything may be sent (live site, not staff, not opted out), refuse
 * event names Google collects by itself, make sure the visitor's arrival is
 * recorded before the first event, and tell the on-page debug list about every
 * event. Off the live site each event is printed to the console instead, as
 * `[tracking preview] <dest> <name> <json>`, so it can be checked without adding
 * fake numbers to the live ad data.
 *
 * Step A (foundation): the signatures are final. The bodies do exactly what
 * lib/track.ts does today, so calling them changes nothing: on mybusby.com the
 * event goes to `window.gtag` / `window.fbq`, anywhere else it is printed.
 * Opt-out and staff are not looked at yet.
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

/** May Google and Meta tags run on this page? Placeholder until Step B1: the same answer as `isLiveSite`. */
export function tagsAllowed(): boolean {
  return isLiveSite();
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

const listeners = new Set<(e: SentEvent) => void>();

function tell(dest: Dest, name: string, params: Params) {
  for (const listener of listeners) {
    try {
      listener({ dest, name, params, at: Date.now() });
    } catch {
      /* a broken listener must not stop an event */
    }
  }
}

/** Send one event to Google Analytics (and through it to Google Ads). */
export function google(name: string, params: Params = {}): void {
  if (typeof window === 'undefined') return;
  if (isLiveSite()) window.gtag?.('event', name, params);
  else console.info('[tracking preview] google', name, JSON.stringify(params));
  tell('google', name, params);
}

/** Hand Google the hashed contact details that go with the next conversion. Live site only. */
export function googleUserData(data?: Params): void {
  if (data && isLiveSite()) window.gtag?.('set', 'user_data', data);
}

/**
 * Send one event to the Meta pixel. `eventId` is shared with the server's copy so
 * Meta keeps one. `custom` is for our own event names (Meta's `trackCustom`).
 */
export function meta(name: string, params: Params, opts: { eventId?: string; custom?: boolean } = {}): void {
  if (typeof window === 'undefined') return;
  const shown = opts.eventId ? { ...params, eventID: opts.eventId } : params;
  if (isLiveSite()) {
    const kind = opts.custom ? 'trackCustom' : 'track';
    if (opts.eventId) window.fbq?.(kind, name, params, { eventID: opts.eventId });
    else window.fbq?.(kind, name, params);
  } else {
    console.info('[tracking preview] meta', name, JSON.stringify(shown));
  }
  tell('meta', name, shown);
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

/** Be told about every event as it is sent (the on-page debug list). Returns the way to stop. */
export function subscribe(listener: (e: SentEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
