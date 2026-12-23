import 'server-only';
import type { SendResult } from './send-once';
import { metaErrorCode, metaEventBody, metaEventTooOld, type MetaEventInput } from './server-event-shapes';
import { META_PIXEL_ID } from './tracking-config';

// Server-side copies of the Meta events that matter, sent with the Meta
// Conversions API: `Schedule` the moment a booking is saved, the shopping steps
// (app/api/track, app/api/checkout) and `Purchase` (lib/order-tracking.ts).
//
// Why: the browser pixel's Schedule on /appointment/confirmed only reaches Meta
// if the visitor's browser lets fbevents.js load and stays long enough to send
// it. Ad blockers, Safari/iOS tracking protection, Instagram's in-app browser
// and closing the tab right away all drop it, so real bookings were not showing
// in Events Manager and Meta ads could not optimise for them.
//
// Both copies carry the same event id (`booking-<the form's own key>`), so Meta
// keeps one when both arrive. The server copy carries the visitor's _fbp/_fbc
// cookies (or a _fbc rebuilt from the ad click id the site captured), IP and
// browser, plus hashed email and phone, which is what lets Meta tie the booking
// back to the ad click.
//
// Needs META_CAPI_TOKEN (Events Manager > Busby Website > Settings >
// Conversions API > Generate access token). Without it nothing is sent and the
// browser pixel works as before.
//
// `sendMeta` only ever runs on the live site, can report a sale made in the
// showroom, and says why a send did not happen instead of a bare false. Each
// caller goes through lib/send-once.ts, so one conversion is sent once.

export { META_PIXEL_ID };

/**
 * Which version of Meta's API to call. META_GRAPH_VERSION can move it forward
 * without a code change, but only a value shaped like "v24.0" is used: the
 * version goes straight into the address, so anything else is ignored.
 */
function graphVersion(): string {
  const wanted = process.env.META_GRAPH_VERSION?.trim();
  return wanted && /^v\d+\.\d+$/.test(wanted) ? wanted : 'v24.0';
}

function eventsUrl(token: string): string {
  return `https://graph.facebook.com/${graphVersion()}/${META_PIXEL_ID}/events?access_token=${encodeURIComponent(token)}`;
}

/** The browser details Meta uses to tie an event to an ad click. */
export interface MetaVisitor {
  fbp?: string;
  fbc?: string;
  ip?: string;
  userAgent?: string;
  /**
   * Read by nothing, and on its way out. lib/request-shapes.ts `contextFrom`
   * still sets it for a visitor who opted out, and it can only be taken off
   * here together with that line. It changes nothing that is sent: an
   * opted-out visitor's event never goes to Meta at all (`sendMeta` below).
   */
  optedOut?: boolean;
}

/** No customer waits for a send (each runs beside their answer or after it), so waiting for a slow reply costs them nothing. */
const SEND_TIMEOUT_MS = 10_000;

/** True when the Conversions API token is set, so the server can report to Meta. */
export function metaConfigured(): boolean {
  return Boolean(process.env.META_CAPI_TOKEN?.trim());
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

/**
 * Sends one event to Meta and says what happened. Never throws.
 *
 * Nothing is sent unless this is the live site (`not_production`) and the token
 * is set (`no_secret`). A website event needs the page it happened on
 * (`no_source_url`). An event Meta would refuse for its age is not sent at all
 * (`too_old`): 6.5 days for the website, 62 days for a sale in the showroom.
 * `timeout` means Meta may or may not have it.
 *
 * A showroom sale (`actionSource: 'physical_store'`) carries no page, IP address
 * or browser name. `originalEvent` names the booking it followed.
 *
 * This sender has no opted-out mode: an opted-out visitor's event is never sent,
 * and it is the caller that decides that, before calling.
 */
export async function sendMeta(opts: MetaEventInput): Promise<SendResult> {
  // Previews and local runs must never add to the live ad data.
  if (process.env.VERCEL_ENV !== 'production') return { ok: false, detail: 'not_production' };
  const token = process.env.META_CAPI_TOKEN?.trim();
  if (!token) return { ok: false, detail: 'no_secret' };

  try {
    const website = (opts.actionSource ?? 'website') === 'website';
    if (website && !opts.sourceUrl) return { ok: false, detail: 'no_source_url' };
    // One event past the limit fails the whole request, so it is stopped here.
    if (metaEventTooOld(opts)) return { ok: false, detail: 'too_old' };

    const res = await fetch(eventsUrl(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metaEventBody(opts)),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res.ok) {
      // Meta explains a refusal in the body. Only its error type and code are
      // kept: the message can repeat what was sent.
      const detail = metaErrorCode(await res.text().catch(() => '')) ?? 'rejected';
      console.error(`[meta-server] ${opts.name} not accepted`, res.status, detail);
      return { ok: false, status: res.status, detail };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    // Only the kind of failure is logged: the address that failed holds the token.
    if (isTimeout(err)) {
      console.error(`[meta-server] ${opts.name} timed out`);
      return { ok: false, timeout: true, detail: 'timeout' };
    }
    console.error(`[meta-server] ${opts.name} failed`, err instanceof Error ? err.name : 'error');
    return { ok: false, detail: 'network' };
  }
}
