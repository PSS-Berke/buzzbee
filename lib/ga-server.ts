import 'server-only';
import type { SendResult } from './send-once';
import { gaEventBody, syntheticClientId, type GaEventInput } from './server-event-shapes';
import { GA_MEASUREMENT_ID } from './tracking-config';

// Events sent to GA4 from the server with the Measurement Protocol: the
// `generate_lead` booking event, the moment a booking is saved, and online
// orders and refunds (lib/order-tracking.ts).
//
// Why: the browser event on /appointment/confirmed only reaches Google if the
// visitor's browser lets gtag.js load and stays on the page long enough to send
// it. Ad blockers, privacy browsers, in-app browsers and closing the tab right
// away all drop it, and then a real booking never shows as a conversion in GA
// or (through the GA import) in Google Ads. A server call can't be blocked.
//
// To keep the visit's source (and so the Google Ads click) on the conversion,
// the event reuses the visitor's own GA client id and session id from the `_ga`
// cookies, which the booking form's same-origin fetch already carries. A
// visitor whose browser blocked GA has no cookie; the event is still counted,
// just without a source.
//
// Needs GA_MP_API_SECRET (GA Admin > Data streams > Busby > Measurement
// Protocol API secrets). Without it nothing is sent and the browser event
// stays in charge, exactly as before.
//
// `sendGa` only ever runs on the live site, and says why a send did not
// happen instead of a bare false. Each caller goes through lib/send-once.ts,
// so one conversion is sent once.

export { GA_MEASUREMENT_ID };
// Made in lib/server-event-shapes.ts, where tests can reach it. This is where callers find it.
export { syntheticClientId };

const MP_URL = 'https://www.google-analytics.com/mp/collect';

function readCookie(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return undefined;
}

/** "GA1.1.1234567890.1733400000" -> "1234567890.1733400000". */
export function clientIdFromGaCookie(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const m = /^GA\d\.\d+\.(\d+\.\d+)$/.exec(value.trim());
  return m ? m[1] : undefined;
}

/**
 * Session id from the stream cookie `_ga_<ID>`. Two formats are in the wild:
 * "GS1.1.1733400000.3.1.1733400100.0.0.0" (third field) and
 * "GS2.1.s1733400000$o3$g1$t1733400100$j0$l0$h0" (the `s` part).
 */
export function sessionIdFromStreamCookie(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  const gs2 = /^GS2\.\d+\.s(\d+)/.exec(v);
  if (gs2) return gs2[1];
  const gs1 = /^GS1\.\d+\.(\d+)\./.exec(v);
  return gs1 ? gs1[1] : undefined;
}

export function gaIdsFromCookies(cookieHeader: string | null | undefined): {
  clientId?: string;
  sessionId?: string;
} {
  const streamCookie = `_ga_${GA_MEASUREMENT_ID.replace(/^G-/, '')}`;
  return {
    clientId: clientIdFromGaCookie(readCookie(cookieHeader, '_ga')),
    sessionId: sessionIdFromStreamCookie(readCookie(cookieHeader, streamCookie)),
  };
}

/** Google is slow now and then. No customer waits for a send (each runs beside their answer or after it), so waiting costs them nothing. */
const SEND_TIMEOUT_MS = 10_000;

/** True when the Measurement Protocol secret is set, so the server can report to Google Analytics. */
export function gaConfigured(): boolean {
  return Boolean(process.env.GA_MP_API_SECRET?.trim());
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

/**
 * Sends events to GA4 for one visitor and says what happened. Never throws.
 *
 * Nothing is sent unless this is the live site (`not_production`) and the
 * secret is set (`no_secret`). `ok` only means Google received it: GA answers
 * 204 to anything well-formed. `timeout` means Google may or may not have it.
 *
 * The time is kept inside the 72 hours Google accepts, and the session id is
 * left out once the session is a day old (lib/server-event-shapes.ts).
 */
export async function sendGa(opts: GaEventInput): Promise<SendResult> {
  // Previews and local runs must never add to the live numbers.
  if (process.env.VERCEL_ENV !== 'production') return { ok: false, detail: 'not_production' };
  const secret = process.env.GA_MP_API_SECRET?.trim();
  if (!secret) return { ok: false, detail: 'no_secret' };

  let names = 'event';
  try {
    names = opts.events.map((e) => e.name).join(', ');
    const url = `${MP_URL}?${new URLSearchParams({ measurement_id: GA_MEASUREMENT_ID, api_secret: secret })}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(gaEventBody(opts)),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error(`[ga-server] ${names} not accepted`, res.status);
      return { ok: false, status: res.status, detail: 'rejected' };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    // Only the kind of failure is logged: the address that failed holds the secret.
    if (isTimeout(err)) {
      console.error(`[ga-server] ${names} timed out`);
      return { ok: false, timeout: true, detail: 'timeout' };
    }
    console.error(`[ga-server] ${names} failed`, err instanceof Error ? err.name : 'error');
    return { ok: false, detail: 'network' };
  }
}
