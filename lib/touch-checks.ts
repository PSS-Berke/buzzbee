import type { Touch } from './attribution';
import { CLICK_ID_KEYS, PAYMENT_HOSTS } from './tracking-config';

/**
 * Small yes-or-no questions about one arrival: did it come from a payment page,
 * did it carry an ad click id, did it come from nowhere we can name.
 *
 * Every public page's own code asks some of these when it records where a
 * visitor came from (lib/attribution.ts), so this file is kept small on
 * purpose. It must not load lib/channels.ts or lib/source-categories.ts: those
 * hold the naming rules and Google's long lists of sites, which only the server
 * and the admin screens need, and a visitor's browser should not have to
 * download them. tests/tracking-server-pure.spec.ts reads this file's imports
 * to keep it that way.
 *
 * lib/channels.ts hands these on under the same names, so server code can keep
 * asking there.
 */

/** True for a payment page's host (Stripe, PayPal...) and its subdomains. Coming back from one is not a new arrival. */
export function isPaymentReferrer(host: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, '');
  return PAYMENT_HOSTS.some((p) => h === p || h.endsWith(`.${p}`));
}

/** One kind of ad click id, by the name its platform gives it ("gclid", "fbclid"). */
export type ClickIdKey = (typeof CLICK_ID_KEYS)[number];

const CLICK_ID_NAMES = new Set<string>(CLICK_ID_KEYS);

function isClickIdKey(name: string): name is ClickIdKey {
  return CLICK_ID_NAMES.has(name);
}

/**
 * Put in the place of a click id that was taken out of an arrival. Only the
 * rules here and in lib/channels.ts ever see it. It is never stored, shown or
 * sent.
 */
const ID_TAKEN_OUT = 'taken-out';

/**
 * The arrival as every rule here and in lib/channels.ts reads it.
 *
 * An opted-out visitor's arrivals, and our own records after 100 days, hold no
 * ad click id. What they keep is which kinds there were: `click_kinds`, the
 * names only, e.g. "gclid fbclid" (lib/attribution.ts `withoutClickIds`). Here
 * each of those names is given a stand-in value where its id used to be. A rule
 * that asks "did this arrival carry a Meta click id?" then gets the answer it
 * gave while the id was there, without one line of it knowing the difference.
 * So the name, the bucket, "is it direct" and "does it stand back" of an
 * arrival are the same before and after its ids are removed
 * (tests/tracking-server-pure.spec.ts checks that over thousands of arrivals).
 *
 * An arrival with no such names is handed back as it is.
 */
export function withItsClickIds(t: Touch): Touch {
  const kinds = t.click_kinds;
  if (!kinds || typeof kinds !== 'string') return t;
  let seen: Touch | undefined;
  for (const kind of kinds.split(' ')) {
    if (isClickIdKey(kind) && !t[kind]) (seen ??= { ...t })[kind] = ID_TAKEN_OUT;
  }
  return seen ?? t;
}

/**
 * Did this arrival come with this kind of ad click id? True while the id is
 * there, and still true once it has been taken out and only its name is left.
 * For code outside the naming rules that sorts arrivals by ad platform.
 */
export function cameWithClickId(t: Touch | undefined, kind: ClickIdKey): boolean {
  return Boolean(t && withItsClickIds(t)[kind]);
}

/** Any ad click id at all. Ask it of an arrival that has been through `withItsClickIds`. */
export function hasClickId(t: Touch): boolean {
  return CLICK_ID_KEYS.some((k) => t[k]);
}

/**
 * What a tagged Meta ad's link carries beside its tags: the ids of the
 * campaign, the ad set and the ad. An ordinary post or a link in a profile
 * never has one.
 */
export function hasAdIds(t: Touch): boolean {
  return Boolean(t.campaign_id || t.adset_id || t.ad_id || t.utm_id);
}

/**
 * A visit that came from nowhere we can name: no ad tag, no click id (nor the
 * name of one that was taken out), no mark of a Google ad, no referring site.
 */
export function isDirect(touch: Touch | undefined): boolean {
  if (!touch) return true;
  const t = withItsClickIds(touch);
  if (t.utm_source || t.utm_medium || t.referrer) return false;
  // Any click id means a link brought this visitor. So do Google's own marks.
  return !hasClickId(t) && !t.gad_source && !t.gad_campaignid;
}

/**
 * A link clicked in Facebook or Instagram that says nothing else about itself:
 * Meta's click id (or the name of one that was taken out) and no source, no
 * medium, no ad ids, no other platform's click id, no mark of a Google ad.
 * The id Google puts on its free product listings (srsltid) is not counted as
 * one: it is no ad's, and it is still in the address when somebody copies a
 * product from a listing and shares it.
 *
 * Meta adds its click id to every link clicked there: ads, ordinary posts, the
 * link in a profile, a link in a message. So the id alone does not prove an
 * ad, and such an arrival cannot be told from a post. It is counted with the
 * posts and named "(untagged link)" (lib/channels.ts), and a tagged button on
 * one of our own pages may still say what it was (lib/attribution.ts).
 */
export function isUntaggedMetaLink(touch: Touch | undefined): boolean {
  if (!touch) return false;
  const t = withItsClickIds(touch);
  if (!t.fbclid || t.utm_source || t.utm_medium || hasAdIds(t)) return false;
  if (t.gad_source || t.gad_campaignid) return false;
  return !CLICK_ID_KEYS.some((k) => k !== 'fbclid' && k !== 'srsltid' && t[k]);
}
