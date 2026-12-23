import type { Touch } from './attribution';
import { CLICK_ID_KEYS, PAYMENT_HOSTS, UTM_VOCAB } from './tracking-config';

/**
 * Names for where a visitor came from.
 *
 * `channelLabel` is the short plain name shown to the team ("Instagram ad",
 * "Google search (not an ad)"). `channelGroup` is the broad bucket the reports
 * add up by ("Paid Social", "Organic Search").
 *
 * Step A (foundation): `channelLabel` and its tables are moved here from
 * lib/attribution.ts unchanged, and the three small checks at the bottom are
 * real. `channelGroup` is a placeholder that answers "Direct" for everything.
 * Step B2 fills in `channelGroup` and adds the new `channelLabel` names
 * (Microsoft, TikTok and other ads by click id, AI assistants, email, text
 * message, QR and print).
 */

// ── The broad buckets ───────────────────────────────────────────────────────

export const CHANNEL_GROUPS = [
  'Paid Search',
  'Paid Social',
  'Paid Shopping',
  'Display',
  'Paid Other',
  'Organic Search',
  'Organic Social',
  'Organic Shopping',
  'Email',
  'SMS',
  'AI Assistant',
  'Referral',
  'Direct',
  'Offline',
  'Own',
] as const;

export type ChannelGroup = (typeof CHANNEL_GROUPS)[number];

/** The bucket a touch belongs to. Placeholder until Step B2: always "Direct". */
export function channelGroup(t?: Touch): ChannelGroup {
  void t;
  return 'Direct';
}

// ── The plain name ──────────────────────────────────────────────────────────

const META_SOURCES: Record<string, string> = {
  ig: 'Instagram',
  instagram: 'Instagram',
  fb: 'Facebook',
  facebook: 'Facebook',
  meta: 'Meta',
  an: 'Meta Audience Network',
  msg: 'Messenger',
  messenger: 'Messenger',
};

const PAID_MEDIUMS = new Set(['paid', 'cpc', 'ppc', 'paidsocial', 'paid_social', 'paid-social', 'ads', 'ad', 'display']);

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return undefined;
  }
}

/** Short label for a touch, e.g. "Instagram ad" or "Google search (not an ad)". */
export function channelLabel(t: Touch): string {
  const source = t.utm_source?.toLowerCase();
  const medium = t.utm_medium?.toLowerCase();
  const paid = medium ? PAID_MEDIUMS.has(medium) : false;
  const ref = hostOf(t.referrer);

  if (t.gclid || t.gbraid || t.wbraid || (source === 'google' && paid)) return 'Google ad';
  if (source && META_SOURCES[source]) {
    return paid || t.fbclid ? `${META_SOURCES[source]} ad` : `${META_SOURCES[source]} (not an ad)`;
  }
  if (t.fbclid) {
    if (ref?.includes('instagram')) return 'Instagram ad';
    if (ref?.includes('facebook') || ref === 'fb.me' || ref === 'm.facebook.com') return 'Facebook ad';
    return 'Facebook or Instagram ad';
  }
  if ((source === 'bing' || source === 'microsoft') && paid) return 'Microsoft (Bing) ad';
  if (source) return `${t.utm_source}${t.utm_medium ? ` / ${t.utm_medium}` : ''}`;
  if (ref) {
    if (/(^|\.)google\./.test(ref)) return 'Google search (not an ad)';
    if (ref.includes('bing.com')) return 'Bing search (not an ad)';
    if (ref.includes('duckduckgo') || ref.includes('yahoo.')) return 'Web search (not an ad)';
    if (ref.includes('instagram.com')) return 'Instagram (not an ad)';
    if (ref.includes('facebook.com')) return 'Facebook (not an ad)';
    if (ref.includes('yelp.')) return 'Yelp';
    return `Link on ${ref}`;
  }
  return 'Direct visit, typed the address or a bookmark';
}

// ── Small checks ────────────────────────────────────────────────────────────

/** True for a payment page's host (Stripe, PayPal...) and its subdomains. Coming back from one is not a new arrival. */
export function isPaymentReferrer(host: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, '');
  return PAYMENT_HOSTS.some((p) => h === p || h.endsWith(`.${p}`));
}

/** A visit that came from nowhere we can name: no ad tag, no click id, no referring site. */
export function isDirect(t: Touch | undefined): boolean {
  if (!t) return true;
  if (t.utm_source || t.utm_medium || t.referrer) return false;
  // Any click id means an ad brought this visitor.
  return !CLICK_ID_KEYS.some((k) => t[k]);
}

/** A link in our own emails or printed pieces. Kept in the path, never given the credit. */
export function isOwned(t: Touch | undefined): boolean {
  return Boolean(t && (t.owned || t.utm_source?.toLowerCase() === UTM_VOCAB.ownedSource));
}
