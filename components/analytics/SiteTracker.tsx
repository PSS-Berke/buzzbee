'use client';

import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { useEffect, useSyncExternalStore } from 'react';
import { trackContactClick, trackCta, trackDirections, trackSocialClick, trackVideo } from '@/lib/events';
import { forgetAdIdentifiers, isOptedOut, recheckChoice, refreshOptOut } from '@/lib/privacy';
import { debugOn, ensureArrival, isLiveSite, label, subscribeDebug } from '@/lib/tracker';
import { CONTACT_TARGETS, SOCIAL_HOSTS } from '@/lib/tracking-config';

/**
 * The site-wide listener for what visitors do.
 *
 * It remembers where the visitor came from, then watches for the clicks worth
 * counting anywhere on the site (phone, text and email links, directions, social
 * links, marked buttons, videos) and reports each through lib/events.ts. Most of
 * those links sit in pages that have no code of their own, and this way they
 * need none. It also renews the opt-out cookie once a day, clears the ad
 * identifiers an opted-out browser still holds from earlier visits, asks again
 * whether the visitor has said no since the page loaded, and shows the on-page
 * event list when that is switched on.
 *
 * What it looks at is deliberately narrow. It reads where a link goes, never
 * what it says: not the text, not a label, not a tooltip, not a form field, not
 * the part of an address after the "?". A phone number or mailbox is looked up
 * in our own short list and reported by its name there ("showroom"), or as
 * "other". The number, the address and the link itself are never sent.
 *
 * How a page takes part, with attributes only:
 *   data-track="name"        count clicks on this element as the button "name"
 *   data-track-zone="name"   say where on the page everything inside sits
 *   data-track-off           count nothing inside
 *   data-video-id="name"     count this video's first play and first full watch
 * A name is a short plain label (letters, digits, spaces and _ : . / -, up to
 * 64). Anything else is refused: nothing is sent for that button or video.
 */

// Loaded only when someone asks for it with ?bb_debug=1, which the page head
// takes only off the live site or from a browser signed in to the admin
// (lib/head-snippet.ts). Customers never download it.
const TrackingDebug = dynamic(() => import('./TrackingDebug'), { ssr: false });

/**
 * Staff pages are never watched: they show customers' own phone numbers and
 * emails as links. Asked at the moment of each click, because moving between
 * pages does not start this component again.
 */
function onStaffPage(): boolean {
  const path = window.location.pathname;
  return path === '/admin' || path.startsWith('/admin/');
}

/** Where on the page an element sits: the zone a page gave it, else the part of the page it is in. */
function placementOf(el: Element): string {
  const zone = el.closest('[data-track-zone]')?.getAttribute('data-track-zone');
  if (zone) return zone;
  const part = el.closest('header, footer, main')?.tagName.toLowerCase();
  return part ?? 'other';
}

function lookUp(list: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(list, key) ? list[key] : undefined;
}

/** Our number is written three ways across the site: +18448861640, 18448861640 and without the 1. */
function phoneTarget(number: string): string {
  let digits = number.replace(/\D/g, '');
  if (digits.length === 10) digits = `1${digits}`;
  return lookUp(CONTACT_TARGETS, digits) ?? 'other';
}

function isMapsLink(host: string, path: string): boolean {
  if (host === 'maps.google.com' || host === 'maps.app.goo.gl' || host === 'maps.apple.com') return true;
  return (host === 'google.com' || host === 'goo.gl') && (path === '/maps' || path.startsWith('/maps/'));
}

/**
 * The name a page gave a button or a video, when it is one we can report. An
 * empty or mistyped name is refused: sending the event without it would add to
 * the count with nothing to show which button or video it was. Off the live
 * site the refusal is said out loud, where whoever wrote the name will see it.
 */
function nameOn(el: Element, attribute: 'data-track' | 'data-video-id'): string | undefined {
  const written = el.getAttribute(attribute) ?? '';
  const name = label(written);
  if (!name && !isLiveSite()) {
    console.error(`[tracking] ${attribute}=${JSON.stringify(written.slice(0, 80))} is not a short plain name, so nothing was sent`);
  }
  return name;
}

/** Report a link if it is one of the kinds we count. Answers whether it was. */
function reportLink(link: Element): boolean {
  const href = link.getAttribute('href') ?? '';
  const placement = placementOf(link);
  const scheme = /^([a-z]+):/i.exec(href)?.[1].toLowerCase();

  if (scheme === 'tel' || scheme === 'sms') {
    // Only the number: a text link can carry a ready-made message after it.
    const number = href.slice(4).split(/[?&;,]/)[0];
    trackContactClick({ method: scheme === 'tel' ? 'phone' : 'sms', target: phoneTarget(number), placement });
    return true;
  }
  if (scheme === 'mailto') {
    // Only the address: a subject or a message can follow the "?".
    const address = href.slice(7).split(/[?,]/)[0].trim().toLowerCase();
    trackContactClick({ method: 'email', target: lookUp(CONTACT_TARGETS, address) ?? 'other', placement });
    return true;
  }
  if (scheme !== 'http' && scheme !== 'https') return false;

  let host: string;
  let path: string;
  try {
    const url = new URL(href);
    host = url.hostname.toLowerCase().replace(/^www\./, '');
    path = url.pathname;
  } catch {
    return false;
  }
  if (isMapsLink(host, path)) {
    trackDirections({ placement });
    return true;
  }
  const network = lookUp(SOCIAL_HOSTS, host);
  if (network) {
    trackSocialClick({ network, placement });
    return true;
  }
  return false;
}

function onClick(event: MouseEvent) {
  try {
    if (onStaffPage()) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest('[data-track-off]')) return;
    // One click is one event. A link we recognise wins over a marked element around it.
    const link = target.closest('a[href]');
    if (link && reportLink(link)) return;
    const marked = target.closest('[data-track]');
    const cta = marked && nameOn(marked, 'data-track');
    if (marked && cta) trackCta({ cta, placement: placementOf(marked) });
  } catch {
    /* counting a click must never get in the way of the click */
  }
}

// One start and one full watch per video, however often it is replayed.
const started = new WeakSet<Element>();
const completed = new WeakSet<Element>();

function onVideo(event: Event) {
  try {
    if (onStaffPage()) return;
    const video = event.target;
    if (!(video instanceof HTMLVideoElement) || !video.hasAttribute('data-video-id')) return;
    if (video.closest('[data-track-off]')) return;
    // A silent clip that starts or repeats by itself is decoration. Nobody chose to watch it.
    if (video.muted && (video.autoplay || video.loop)) return;
    const finished = event.type === 'ended';
    const seen = finished ? completed : started;
    if (seen.has(video)) return;
    seen.add(video);
    const id = nameOn(video, 'data-video-id');
    if (id) trackVideo(finished ? 'complete' : 'start', { video_id: id, placement: placementOf(video) });
  } catch {
    /* counting must never get in the way of the video */
  }
}

export default function SiteTracker() {
  const pathname = usePathname();
  // Only the browser knows the flag, so the server always renders nothing here.
  const debug = useSyncExternalStore(subscribeDebug, debugOn, () => false);

  useEffect(() => {
    // An opted-out browser keeps no ad identifiers: not the click ids the site
    // remembered, not the cookies the Google and Meta tags set on a visit
    // before the opt-out (or before Global Privacy Control was turned on).
    // Once per page load, and on staff pages like anywhere else: this is about
    // the browser, not the page. A staff browser is "internal", which is not
    // opted out, so nothing of its is cleared unless it is opted out as well.
    if (isOptedOut()) forgetAdIdentifiers();
    if (!onStaffPage()) {
      ensureArrival();
      refreshOptOut();
    }
    // One listener for the whole site, on the way down to the element (so a
    // page that stops the click still gets counted) and never able to hold it up.
    const watching = { capture: true, passive: true };
    document.addEventListener('click', onClick, watching);
    // Video events do not travel up the page, but they can be caught on the way down.
    document.addEventListener('play', onVideo, watching);
    document.addEventListener('ended', onVideo, watching);

    // A page stays open while the visitor says no somewhere else: in another
    // tab, or after this page was put away and before the Back button brought
    // it back as it was, tags and all. So the page asks again each time it is
    // shown: brought back (pageshow), looked at again (visibilitychange), or
    // told that another tab changed what the site stores (storage), which the
    // opt-out switch does the moment it is pressed. It also asks at every
    // click and at the Back button inside the site (popstate): those are how a
    // visitor moves to another page, and both tags report the new page by
    // themselves the moment its address appears. Asking once the page has
    // changed would be one page view too late.
    //
    // Our own events ask again before every send anyway (lib/tracker.ts). This
    // is for the hits Google and Meta send by themselves, and it is heard on
    // the way down, ahead of the listeners the two tags put on the same events.
    const askAgain = () => recheckChoice();
    const whenLookedAt = () => {
      if (document.visibilityState === 'visible') recheckChoice();
    };
    window.addEventListener('pageshow', askAgain, watching);
    document.addEventListener('visibilitychange', whenLookedAt, watching);
    window.addEventListener('storage', askAgain, watching);
    window.addEventListener('click', askAgain, watching);
    window.addEventListener('popstate', askAgain, watching);
    return () => {
      document.removeEventListener('click', onClick, { capture: true });
      document.removeEventListener('play', onVideo, { capture: true });
      document.removeEventListener('ended', onVideo, { capture: true });
      window.removeEventListener('pageshow', askAgain, { capture: true });
      document.removeEventListener('visibilitychange', whenLookedAt, { capture: true });
      window.removeEventListener('storage', askAgain, { capture: true });
      window.removeEventListener('click', askAgain, { capture: true });
      window.removeEventListener('popstate', askAgain, { capture: true });
    };
  }, []);

  // Moving to another page inside the site does not run the page head again,
  // so the visitor's choice is read again here: the opt-out cookie, the staff
  // cookie, Global Privacy Control and the time zone. The privacy policy says
  // the last two are read again on every page, and this is what makes it so:
  // it also covers a move the site makes by itself, with no click just before.
  useEffect(() => {
    recheckChoice();
  }, [pathname]);

  if (!debug || pathname === '/admin' || pathname?.startsWith('/admin/')) return null;
  return <TrackingDebug />;
}
