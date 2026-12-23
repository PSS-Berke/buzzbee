import {
  CONSENT_COUNTRIES,
  COOKIES,
  LIVE_HOST_RE,
  type BbState,
} from './tracking-config';

/**
 * A visitor's privacy choice: whether their activity may be shared with Google
 * and Meta.
 *
 * Three things mean "no": the browser sends Global Privacy Control, the visitor
 * used the site's own switch (cookie `bb_optout=1`), or they are somewhere that
 * requires a yes first (Europe, the UK, Switzerland). When it is "no", no Google
 * or Meta tag loads and the server sends them nothing.
 *
 * What this module will do (Step B1 fills it in): read the switches the page
 * head worked out, set and clear the opt-out (cookie, the tags' own consent
 * calls, stored click ids, a call to /api/privacy, then a reload), and renew the
 * cookie once a day.
 *
 * Step A (foundation): the signatures are final. `optedOutFromRequest` is
 * already the real rule, because the server side (Step B2) is built against it
 * at the same time. The browser functions are placeholders that are safe to
 * call: they read what can be known without the head script, and the switch
 * does nothing yet.
 */

// ── Server side ─────────────────────────────────────────────────────────────

const CONSENT_COUNTRY_SET = new Set<string>(CONSENT_COUNTRIES);

function hasCookie(header: string | null | undefined, name: string, value: string): boolean {
  if (!header) return false;
  return header.split(';').some((part) => {
    const eq = part.indexOf('=');
    return eq !== -1 && part.slice(0, eq).trim() === name && part.slice(eq + 1).trim() === value;
  });
}

/**
 * Did this request come from a visitor who is opted out? True for any one of:
 * the `Sec-GPC: 1` header, the `bb_optout=1` cookie, or a country that requires
 * a yes before ad tracking (`x-vercel-ip-country`).
 */
export function optedOutFromRequest(h: {
  cookie?: string | null;
  secGpc?: string | null;
  country?: string | null;
}): boolean {
  if (h.secGpc?.trim() === '1') return true;
  if (hasCookie(h.cookie, COOKIES.optOut, '1')) return true;
  return Boolean(h.country && CONSENT_COUNTRY_SET.has(h.country.trim().toUpperCase()));
}

// ── Browser side ────────────────────────────────────────────────────────────

/**
 * The switches for this page load. Reads `window.__bb` when the head script has
 * set it. Otherwise (on the server, or before that script exists) a careful
 * guess from what the browser itself says, with tags off unless clearly allowed.
 */
export function bbState(): BbState {
  if (typeof window === 'undefined') {
    return { live: false, internal: false, gpc: false, consentRegion: false, optedOut: false, tags: false };
  }
  if (window.__bb) return window.__bb;
  const live = LIVE_HOST_RE.test(window.location.hostname);
  const gpc = (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
  return { live, internal: false, gpc, consentRegion: false, optedOut: gpc, tags: live && !gpc };
}

/** True when nothing about this visitor may go to Google or Meta. */
export function isOptedOut(): boolean {
  return bbState().optedOut;
}

/** True when the browser sends Global Privacy Control. */
export function hasGpc(): boolean {
  return bbState().gpc;
}

/**
 * Turn the visitor's opt-out on or off. Never rejects.
 * Placeholder until Step B1: does nothing.
 */
export async function setOptOut(on: boolean): Promise<void> {
  void on;
}

/**
 * Renew the opt-out cookie so it outlives the browser's cookie limit. Called on
 * page load, at most once a day. Placeholder until Step B1: does nothing.
 */
export function refreshOptOut(): void {}
