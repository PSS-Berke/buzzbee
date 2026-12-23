import { stripClickIds } from './attribution';
import {
  CONSENT_COUNTRIES,
  CONSENT_TZ_EXACT,
  CONSENT_TZ_PREFIXES,
  COOKIES,
  GA_MEASUREMENT_ID,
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
 * where the law requires a yes first and the site does not ask. A browser that
 * keeps no cookies has nowhere to remember the switch, so it is treated as a
 * "no" as well. When it is "no", no Google or Meta tag loads and the server
 * sends them nothing.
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
 * The page head works the switches out once, when the page loads. A page can
 * stay open long after that: in another tab while the visitor says no in this
 * one, or put away by the browser and brought back by the Back button. So the
 * answer is asked for again (`recheckChoice`) before every send and whenever
 * the page is shown again, and a page that finds it has become a "no" tells
 * both tags to stop there and then (`stopTags`).
 *
 * It also clears out what an opted-out browser must not go on holding
 * (`forgetAdIdentifiers`): the ad click ids the site itself remembered, and the
 * cookies Google's and Meta's tags set on visits when they were still allowed
 * to load. That runs the moment the switch is pressed, the moment an open page
 * finds out, and again on every page an opted-out browser opens
 * (components/analytics/SiteTracker.tsx), because a browser can become opted
 * out without the switch: Global Privacy Control is turned on, or the device
 * is now on European time.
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

/**
 * True when nothing about this visitor may go to Google or Meta. Asked afresh
 * (`recheckChoice`), so a "no" given since the page loaded counts.
 */
export function isOptedOut(): boolean {
  recheckChoice();
  return bbState().optedOut;
}

/**
 * What a form adds to whatever it sends our own server: `{ optedOut: true }`
 * when this page treated the visitor as opted out, and nothing for everybody
 * else. The server's rule for Europe reads the country of the connection, the
 * page's reads the device's time zone, and this is how the server hears of it
 * when only the page could tell (lib/request-context.ts). The same goes for a
 * browser that keeps no cookies: the server sees no cookie either way.
 */
export function optOutNote(): { optedOut?: true } {
  return isOptedOut() ? { optedOut: true } : {};
}

/** The cookies this page can see. Null when the browser will not show them. */
function readCookies(): string | null {
  try {
    return document.cookie || '';
  } catch {
    return null;
  }
}

/** Is the cookie `name=1` among them? The page head reads its cookies the same way. */
function cookieIsSet(cookies: string | null, name: string): boolean {
  return cookies !== null && `; ${cookies};`.includes(`; ${name}=1;`);
}

function hasOptOutCookie(): boolean {
  return cookieIsSet(readCookies(), COOKIES.optOut);
}

/**
 * The page's rule for Europe: the time zone the device is set to, read the way
 * the page head reads it (lib/head-snippet.ts) and from the same two lists.
 */
function onEuropeanTime(): boolean {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    return (CONSENT_TZ_EXACT as readonly string[]).includes(zone) || CONSENT_TZ_PREFIXES.some((prefix) => zone.startsWith(prefix));
  } catch {
    return false;
  }
}

// ── A choice made after the page loaded ─────────────────────────────────────

const choiceListeners = new Set<() => void>();

/**
 * Be told when this page's switches change after it loaded (the opt-out switch
 * on screen shows them). Returns the way to stop.
 */
export function subscribeChoice(listener: () => void): () => void {
  choiceListeners.add(listener);
  return () => {
    choiceListeners.delete(listener);
  };
}

function choiceChanged() {
  for (const listener of choiceListeners) {
    try {
      listener();
    } catch {
      /* a broken listener must not undo the choice */
    }
  }
}

/**
 * Tell both tags on this page to stop, now. A tag that has loaded cannot be
 * taken off the page again, so each is told in its own words:
 *
 * - Google Analytics: its own off switch, `window['ga-disable-<stream id>']`.
 *   This is the one thing Google offers against the hits Analytics sends by
 *   itself (the closing one as the page is left, scrolls, clicks on outside
 *   links). Refusing consent alone does not stop them: Analytics then sends
 *   the same hits without its cookie.
 * - Google, for ads and as a second lock: every kind of storage refused,
 *   Analytics' own included, and click ids taken out of what is left.
 * - The Meta pixel: consent revoked, after which it holds every later send.
 *
 * What the real tags do with this cannot be watched in the tests, where
 * neither can load: it rests on Google's and Meta's own description of them.
 * Google describes its off switch for a page that sets it before the tag
 * starts. Here the tag is already running, which is why the consent refusal
 * goes with it, and why the page is loaded afresh after the switch is pressed.
 *
 * Our own events are stopped separately, by the switches every sender asks
 * (lib/tracker.ts). Harmless on a page with no tag: the Google queue is always
 * there and nothing reads it, and the pixel is simply absent. Never throws.
 */
function stopTags(): void {
  // One guard each: a page open in another tab is not about to be loaded
  // afresh, so trouble in one tag must not leave the other running.
  try {
    (window as unknown as Record<string, unknown>)[`ga-disable-${GA_MEASUREMENT_ID}`] = true;
    window.gtag?.('consent', 'update', {
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      personalization_storage: 'denied',
      analytics_storage: 'denied',
    });
    window.gtag?.('set', 'ads_data_redaction', true);
    window.gtag?.('set', 'allow_ad_personalization_signals', false);
  } catch {
    /* our own events are stopped by the switches whatever happens here */
  }
  try {
    // The pixel holds every later send once this is called.
    window.fbq?.('consent', 'revoke');
  } catch {
    /* the same */
  }
}

/** The booking details kept for the confirmation page, which hands them to the pixel. */
function dropBookingDetails() {
  try {
    sessionStorage.removeItem(STORAGE.booked);
  } catch {
    /* storage blocked: nothing was kept */
  }
}

/**
 * Ask again whether this page may still share with Google and Meta, and switch
 * it off on the spot when the answer has become "no".
 *
 * The page head answered once, as the page loaded. Since then the visitor may
 * have used the opt-out switch in another tab, turned on Global Privacy
 * Control, travelled onto European time, or signed in to the admin. Each of
 * the four is read again here: the opt-out cookie, the staff cookie, Global
 * Privacy Control and the time zone. Every sender calls this before it sends
 * (lib/tracker.ts `tagsAllowed`), and so does the page each time it is shown
 * again, at every click, and when it moves to another page of the site
 * (components/analytics/SiteTracker.tsx).
 *
 * It only ever switches off. A page that loaded without the tags cannot get
 * them back without a fresh load, so a "yes" given elsewhere waits for that.
 *
 * A browser that turns out to be staff is switched off the same way but is not
 * opted out: its tags are told to stop and nothing more of its is sent, and
 * its ad identifiers stay, as they do on any page a staff browser loads.
 *
 * Cheap enough to call before every send: three reads and no writing unless
 * something changed. Never throws.
 */
export function recheckChoice(): void {
  if (typeof window === 'undefined') return;
  try {
    const was = window.__bb;
    // The page head did not run, and then nothing is allowed anyway.
    if (!was) return;
    const cookies = readCookies();
    const gpc = was.gpc || (window.navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
    const consentRegion = was.consentRegion || onEuropeanTime();
    // Cookies that can no longer be read count as a "no", as they do in the page head.
    const optedOut = was.optedOut || gpc || consentRegion || cookies === null || cookieIsSet(cookies, COOKIES.optOut);
    const internal = was.internal || cookieIsSet(cookies, COOKIES.internal);
    if (optedOut === was.optedOut && internal === was.internal && gpc === was.gpc && consentRegion === was.consentRegion) return;

    // The switches first: every sender asks them, so nothing more goes out
    // from here even if a step below fails.
    window.__bb = { ...was, gpc, consentRegion, optedOut, internal, tags: was.tags && !optedOut && !internal };
    if (was.tags) stopTags();
    if (optedOut && !was.optedOut) {
      dropBookingDetails();
      forgetAdIdentifiers();
    }
    choiceChanged();
  } catch {
    /* asking again must never get in the way of the page */
  }
}

// ── A browser that keeps no cookies ─────────────────────────────────────────

let cookiesAreKept: boolean | undefined;

/**
 * Does this browser keep a cookie it is given? Found out the way the page head
 * does (lib/head-snippet.ts): write one, look for it, take it away again, and up
 * to three tries before the answer is "no", because another tab of the site
 * doing the same can take the cookie away just before this one looks. Asked at
 * most once per page load.
 */
function keepsCookies(): boolean {
  if (cookiesAreKept !== undefined) return cookiesAreKept;
  let kept = false;
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  for (let tries = 0; tries < 3 && !kept; tries++) {
    try {
      document.cookie = `${COOKIES.jarTest}=1; Path=/; Max-Age=60; SameSite=Lax${secure}`;
      kept = cookieIsSet(readCookies(), COOKIES.jarTest);
    } catch {
      /* refused: as good as not kept */
    }
  }
  try {
    document.cookie = `${COOKIES.jarTest}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax${secure}`;
  } catch {
    /* nothing was written, so there is nothing to take away */
  }
  cookiesAreKept = kept;
  return kept;
}

/**
 * True when sharing is off for one reason only: this browser keeps no cookies,
 * so the switch would have nowhere to be remembered. The switch on screen says
 * so and stays locked (components/privacy/PrivacyChoices.tsx).
 *
 * The page head already decided that this browser is opted out. This only
 * finds the reason, and it tries the cookie jar itself to be sure: a page can
 * also be opted out with no cookie in sight because the visitor turned sharing
 * back on in another tab a moment ago, and that browser keeps cookies fine.
 */
export function offForNoCookies(): boolean {
  const state = bbState();
  if (!state.optedOut || state.gpc || state.consentRegion) return false;
  if (hasOptOutCookie()) return false;
  return !keepsCookies();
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
 * told to stop (`stopTags`, Google Analytics included, which would otherwise
 * send one more hit of its own as the page reloads), the booking details kept
 * for the confirmation page are dropped, and the ad click ids this browser
 * remembered are forgotten, along with the cookies the two tags had set
 * (`forgetAdIdentifiers`).
 *
 * Other pages of the site that are open in this browser find out by themselves
 * (`recheckChoice`).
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
      stopTags();
      dropBookingDetails();
      // After the tags were told to stop. Should one of them still write a
      // cookie back before the reload, the next page load clears it again
      // (components/analytics/SiteTracker.tsx).
      forgetAdIdentifiers();
      try {
        // For the other tabs of the site this browser has open: a change to
        // this store is the one thing they are told about at once, and they
        // ask again when they hear it (SiteTracker, the `storage` event). The
        // cookie above is already there for them to find. The day is true as
        // well: the page's own copy of the cookie was written a moment ago.
        localStorage.setItem(STORAGE.optOutRefreshed, today());
      } catch {
        /* storage blocked: they find out before their next send, or when they are next shown */
      }
      // A second switch on this same page (the footer has one on every page) shows the new answer too.
      choiceChanged();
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
