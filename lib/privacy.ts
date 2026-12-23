import { stripClickIds } from './attribution';
import {
  CONSENT_COUNTRIES,
  COOKIES,
  OPT_OUT_MAX_AGE_SEC,
  STORAGE,
  type BbState,
} from './tracking-config';

/**
 * A visitor's privacy choice: whether their activity may be shared with Google
 * and Meta.
 *
 * Three things mean "no": the browser sends Global Privacy Control, the visitor
 * used the site's own switch (cookie `bb_optout=1`), or they are in Europe,
 * where the law requires a yes first and the site does not ask. When it is "no",
 * no Google or Meta tag loads and the server sends them nothing.
 *
 * The server half answers one question about a request: is this visitor opted
 * out (`optedOutFromRequest`).
 *
 * The browser half reads the switches the page head worked out
 * (lib/head-snippet.ts), turns the site's own switch on and off, and renews its
 * cookie once a day. The cookie that counts is set by the server
 * (app/api/privacy/route.ts): Safari deletes a cookie written by a page's own
 * script after a week, and a "no" that quietly ends after a week is not a "no".
 *
 * It also clears out what an opted-out browser must not go on holding
 * (`forgetAdIdentifiers`): the ad click ids the site itself remembered, and the
 * cookies Google's and Meta's tags set on visits when they were still allowed
 * to load. That runs the moment the switch is pressed, and again on every page
 * an opted-out browser opens (components/analytics/SiteTracker.tsx), because a
 * browser can become opted out without the switch: Global Privacy Control is
 * turned on, or the device is now on European time.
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

/** What every switch reads as when the page head has not said otherwise: nothing may be sent. */
const NOTHING_ALLOWED: BbState = Object.freeze({
  live: false,
  internal: false,
  gpc: false,
  consentRegion: false,
  optedOut: false,
  tags: false,
});

/**
 * The switches for this page load, as the page head worked them out
 * (`window.__bb`). On the server, or if that script did not run, every switch is
 * off, so no tag is ever treated as allowed by mistake.
 */
export function bbState(): BbState {
  if (typeof window === 'undefined') return NOTHING_ALLOWED;
  return window.__bb ?? NOTHING_ALLOWED;
}

/** True when nothing about this visitor may go to Google or Meta. */
export function isOptedOut(): boolean {
  return bbState().optedOut;
}

/**
 * What a form adds to whatever it sends our own server: `{ optedOut: true }`
 * when this page treated the visitor as opted out, and nothing for everybody
 * else. The server's rule for Europe reads the country of the connection, the
 * page's reads the device's time zone, and this is how the server hears of it
 * when only the page could tell (lib/request-context.ts).
 */
export function optOutNote(): { optedOut?: true } {
  return isOptedOut() ? { optedOut: true } : {};
}

/** True when the browser sends Global Privacy Control. */
export function hasGpc(): boolean {
  return bbState().gpc;
}

function hasOptOutCookie(): boolean {
  try {
    return `; ${document.cookie};`.includes(`; ${COOKIES.optOut}=1;`);
  } catch {
    return false;
  }
}

/** The page's own copy of the cookie, so the choice holds from this moment. The server's copy is the one that lasts. */
function writeOptOutCookie(on: boolean) {
  try {
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${COOKIES.optOut}=1; Path=/; Max-Age=${on ? OPT_OUT_MAX_AGE_SEC : 0}; SameSite=Lax${secure}`;
  } catch {
    /* cookies blocked: the server's answer below is the only copy */
  }
}

/**
 * The cookies the Google and Meta tags set for themselves: Google Analytics
 * (_ga, _ga_<stream>, _gid, _gat...), Google Ads (_gcl_..., _gac_...) and the
 * Meta pixel (_fbp, _fbc). Each holds an id for this browser or for one ad
 * click. Nothing of ours, and nothing of Stripe's, has a name like these.
 */
function isAdCookie(name: string): boolean {
  return (
    name === '_ga' ||
    name.startsWith('_ga_') ||
    name === '_gid' ||
    name.startsWith('_gat') ||
    name.startsWith('_gcl_') ||
    name.startsWith('_gac_') ||
    name === '_fbp' ||
    name === '_fbc'
  );
}

/**
 * Every `Domain` a cookie for this address could have been set with: none at
 * all (the address itself, exactly), then the address and each name above it,
 * down to the site's main name, each with and without a dot in front. The tags
 * set theirs on the main name (".mybusby.com"), and a cookie is only ended by
 * a write that names the same domain it was set with.
 */
function cookieDomains(host: string): string[] {
  const domains = [''];
  const parts = host.split('.');
  // The address itself first, then one part shorter each time. Never shorter
  // than two parts (".com" is not ours to write to, and the browser would
  // refuse), unless the address has only one, as "localhost" does.
  const shortest = Math.min(2, parts.length);
  for (let from = 0; parts.length - from >= shortest; from++) {
    const name = parts.slice(from).join('.');
    domains.push(name, `.${name}`);
  }
  return domains;
}

/**
 * Forget everything in this browser that identifies the visitor to an ad
 * platform. For a visitor who is opted out: called when the switch is pressed,
 * and on every page load after that (components/analytics/SiteTracker.tsx).
 *
 * Two things go:
 * - the ad click ids in the arrivals the site remembered. The tags, the
 *   referring site and the landing page stay, so we still know which ad or link
 *   it was, only not which click (lib/attribution.ts `stripClickIds`).
 * - the cookies Google's and Meta's tags set on earlier visits. With the tags
 *   no longer loading, nothing on the page would read them, but they would sit
 *   in the browser for months and still travel to the server with every
 *   request.
 * No other cookie is touched: not the opt-out choice, not the staff mark, not
 * Stripe's. Never throws.
 */
export function forgetAdIdentifiers(): void {
  if (typeof window === 'undefined') return;
  try {
    stripClickIds();
  } catch {
    /* storage unreadable: the cookies below are still worth clearing */
  }
  try {
    // The Google tag keeps a second copy of its ad click ids here, beside its cookies.
    window.localStorage.removeItem('_gcl_ls');
  } catch {
    /* storage refused: nothing was kept there either */
  }
  try {
    const names = new Set<string>();
    for (const part of document.cookie.split(';')) {
      const eq = part.indexOf('=');
      const name = eq > 0 ? part.slice(0, eq).trim() : '';
      if (name && isAdCookie(name)) names.add(name);
    }
    if (!names.size) return;
    const domains = cookieDomains(window.location.hostname.toLowerCase());
    for (const name of names) {
      for (const domain of domains) {
        // Both ways of saying "over": older browsers know only the date.
        document.cookie = `${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${domain ? `; Domain=${domain}` : ''}`;
      }
    }
  } catch {
    /* cookies blocked: nothing can be cleared, and nothing must break */
  }
}

const GIVE_UP_MS = 5000;

/** Ask the server to set, clear or renew the cookie. Answers whether it did; never throws. */
async function tellServer(body: { optOut: boolean } | { refresh: true }): Promise<boolean> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), GIVE_UP_MS);
  try {
    const res = await fetch('/api/privacy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      keepalive: true,
      signal: stop.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Turn the visitor's opt-out on or off, then reload the page so it starts again
 * with the new choice: the tags are loaded (or not) by the page head, and only a
 * fresh load can take them away. Never rejects.
 *
 * Turning it on also acts on the page as it is, before the reload: the page's
 * own switches are turned off so nothing more is sent from here, both tags are
 * told to stop, the booking details kept for the confirmation page are dropped,
 * and the ad click ids this browser remembered are forgotten, along with the
 * cookies the two tags had set (`forgetAdIdentifiers`).
 */
export async function setOptOut(on: boolean): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    if (on) {
      // First of all, and at once: every sender asks these switches before it
      // sends (lib/tracker.ts). The reload waits for the server's answer, and
      // anything the visitor did in that wait would otherwise still go out.
      window.__bb = { ...bbState(), optedOut: true, tags: false };
    }
    writeOptOutCookie(on);
    if (on) {
      try {
        // The pixel holds every later send once this is called.
        window.fbq?.('consent', 'revoke');
        window.gtag?.('consent', 'update', {
          ad_storage: 'denied',
          ad_user_data: 'denied',
          ad_personalization: 'denied',
          personalization_storage: 'denied',
        });
        window.gtag?.('set', 'ads_data_redaction', true);
        window.gtag?.('set', 'allow_ad_personalization_signals', false);
      } catch {
        /* a tag that fails here is gone after the reload anyway */
      }
      try {
        sessionStorage.removeItem(STORAGE.booked);
      } catch {
        /* storage blocked: nothing was kept */
      }
      // After the tags were told to stop. Should one of them still write a
      // cookie back before the reload, the next page load clears it again
      // (components/analytics/SiteTracker.tsx).
      forgetAdIdentifiers();
    }
    const saved = await tellServer({ optOut: on });
    try {
      // The server has just set a fresh cookie, so today's renewal is done.
      if (on && saved) localStorage.setItem(STORAGE.optOutRefreshed, today());
      else localStorage.removeItem(STORAGE.optOutRefreshed);
    } catch {
      /* storage blocked: the daily renewal just asks again */
    }
  } catch {
    /* the reload below still applies whatever was saved */
  }
  try {
    window.location.reload();
  } catch {
    /* nothing more to do */
  }
}

let refreshAsked = false;

/**
 * Renew the opt-out cookie so it outlives the browser's cookie limit. Called on
 * page load; asks the server at most once a day, and only when the visitor has
 * used the site's own switch. Never throws.
 */
export function refreshOptOut(): void {
  if (typeof window === 'undefined' || refreshAsked) return;
  // Once per page load even when storage is blocked and the day cannot be remembered.
  refreshAsked = true;
  try {
    if (!hasOptOutCookie()) return;
    const day = today();
    try {
      if (localStorage.getItem(STORAGE.optOutRefreshed) === day) return;
    } catch {
      /* storage blocked: ask anyway */
    }
    void tellServer({ refresh: true }).then((renewed) => {
      if (!renewed) return;
      try {
        localStorage.setItem(STORAGE.optOutRefreshed, day);
      } catch {
        /* storage blocked: the next page load asks again */
      }
    });
  } catch {
    /* renewing is best effort */
  }
}
