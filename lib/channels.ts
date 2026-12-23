import type { Touch } from './attribution';
import { SEARCH_SOURCES, SHOPPING_SOURCES, SOCIAL_SOURCES, VIDEO_SOURCES } from './source-categories';
import { CLICK_ID_KEYS, PAYMENT_HOSTS, UTM_VOCAB } from './tracking-config';

/**
 * Names for where a visitor came from.
 *
 * `channelLabel` is the short plain name shown to the team ("Instagram ad",
 * "Google search (not an ad)"). `channelGroup` is the broad bucket the reports
 * add up by ("Paid Social", "Organic Search").
 *
 * The buckets follow Google Analytics' own "default channel group" rules, in
 * Google's order, so our numbers can be laid next to Google's. Where we know
 * more than a tagged link says, we use it:
 * - an ad platform's click id proves an ad, whatever the tags say
 * - our own emails and printed pieces get a bucket of their own ("Own")
 * - QR codes, mailers, TV and the like are "Offline"
 * - a medium that names its channel outright (email, text message, social ad)
 *   is believed before the site it names
 * - AI assistants are found by their address, because they rarely tag links
 * - coming back from a payment page is not a visit from another site
 *
 * This file must not load lib/attribution.ts (that file loads this one). It
 * takes the type from there and every list from lib/tracking-config.ts.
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

// Google's own patterns for a tagged link's medium and campaign, word for word
// (support.google.com/analytics/answer/9756891). Matched on lower-cased text.
const PAID_MEDIUM_RE = /^(.*cp.*|ppc|retargeting|paid.*)$/;
const SHOP_RE = /^(.*(([^a-df-z]|^)shop|shopping).*)$/;
const VIDEO_MEDIUM_RE = /^(.*video.*)$/;
const EMAIL_VALUES = new Set(['email', 'e-mail', 'e_mail', 'e mail']);
const DISPLAY_MEDIUMS = new Set(['display', 'banner', 'expandable', 'interstitial', 'cpm']);
const SOCIAL_MEDIUMS = new Set(['social', 'social-network', 'social-media', 'sm', 'social network', 'social media']);
const REFERRAL_MEDIUMS = new Set(['referral', 'app', 'link', 'affiliate']);

// Ours, on top of Google's.
/** "text" is what people write when they mean a text message. */
const SMS_MEDIUMS = new Set(['sms', 'text']);
/** A medium that says "social ad" in so many words. Google would look at the site first; the link's author knows better. */
const SOCIAL_AD_MEDIUMS = new Set(['paid_social', 'paid-social', 'paidsocial', 'paid social']);
/** Things off the internet: a QR code, a mailer, a TV spot. One list, shared with the link builder. */
const OFFLINE_MEDIUMS = new Set<string>(UTM_VOCAB.offlineMediums);

/**
 * AI assistants, by the exact address a visit comes from. Only the chat
 * products: openai.com, anthropic.com and google.com are company sites or plain
 * search. ChatGPT also writes its address into utm_source on the links it gives.
 */
const AI_ASSISTANTS = new Map<string, string>([
  ['chatgpt.com', 'ChatGPT'],
  ['chat.openai.com', 'ChatGPT'],
  ['perplexity.ai', 'Perplexity'],
  ['gemini.google.com', 'Gemini'],
  ['copilot.microsoft.com', 'Microsoft Copilot'],
  ['claude.ai', 'Claude'],
  ['grok.com', 'Grok'],
  ['deepseek.com', 'DeepSeek'],
  ['chat.deepseek.com', 'DeepSeek'],
  ['you.com', 'You.com'],
  ['meta.ai', 'Meta AI'],
]);

/**
 * Sites missing from Google's lists (lib/source-categories.ts) that our visitors
 * do come from, each as an address and as the bare name used in utm_source.
 * "meta", "an", "msg" and "th" are what Meta's ad links put in utm_source.
 */
const EXTRA_SOCIAL = [
  'x',
  'x.com',
  'threads',
  'threads.net',
  'threads.com',
  'bluesky',
  'bsky.app',
  'nextdoor',
  'nextdoor.com',
  'meta',
  'an',
  'msg',
  'th',
];
const EXTRA_SEARCH = ['brave', 'search.brave.com', 'startpage', 'startpage.com', 'kagi', 'kagi.com'];

type SourceKind = 'search' | 'social' | 'shopping' | 'video';

let kindByName: Map<string, SourceKind> | undefined;

/** Every known site and bare name, with its kind. Built on first use: most pages never ask. */
function knownSources(): Map<string, SourceKind> {
  if (kindByName) return kindByName;
  const known = new Map<string, SourceKind>();
  // Google checks shopping, then search, then social, then video. A name on two
  // lists keeps the first.
  const lists: Array<[SourceKind, readonly string[]]> = [
    ['shopping', SHOPPING_SOURCES],
    ['search', SEARCH_SOURCES],
    ['search', EXTRA_SEARCH],
    ['social', SOCIAL_SOURCES],
    ['social', EXTRA_SOCIAL],
    ['video', VIDEO_SOURCES],
  ];
  for (const [kind, names] of lists) {
    for (const name of names) if (!known.has(name)) known.set(name, kind);
  }
  kindByName = known;
  return known;
}

/** Country endings that come in two parts, as in "google.co.uk" and "yahoo.com.au". */
const TWO_PART_ENDINGS = new Set(['co', 'com', 'net', 'org', 'ne', 'or', 'ac', 'gov', 'edu']);

/**
 * What kind of site a name is. `value` is a lower-cased utm_source ("google",
 * "l.instagram.com") or the address a visit came from ("www.google.co.uk").
 *
 * Google's lists name some addresses in full and most sites only by their bare
 * name, so an address is tried three ways: as it is, then as part of a listed
 * site ("uk.pinterest.com" under "pinterest.com"), then by the site's own name
 * ("google" in "google.co.uk").
 */
function sourceKind(value: string | undefined): SourceKind | undefined {
  if (!value) return undefined;
  const known = knownSources();
  const name = value.replace(/^www\./, '');
  const exact = known.get(name);
  if (exact || !name.includes('.')) return exact;

  const parts = name.split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    const parent = known.get(parts.slice(i).join('.'));
    if (parent) return parent;
  }
  const n = parts.length;
  const own = n >= 3 && parts[n - 1].length === 2 && TWO_PART_ENDINGS.has(parts[n - 2]) ? parts[n - 3] : parts[n - 2];
  // Short names are left out here: "ig" is Instagram in a tagged link, but
  // "ig.com" is somebody else's site.
  return own.length >= 4 ? known.get(own) : undefined;
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * The bucket a touch belongs to. The first rule that fits decides, so the order
 * below is the order of trust: what we know for certain first, a guess from the
 * referring site last.
 */
export function channelGroup(t?: Touch): ChannelGroup {
  if (!t) return 'Direct';

  // A link in our own email or on our own printed piece. First, because such a
  // touch never takes the credit (lib/attribution-models.ts), whatever else its
  // address carries.
  if (isOwned(t)) return 'Own';

  const source = t.utm_source?.trim().toLowerCase() ?? '';
  const medium = t.utm_medium?.trim().toLowerCase() ?? '';
  const campaign = t.utm_campaign?.trim().toLowerCase() ?? '';
  // "ads" and "ad" are not in Google's pattern, but `channelLabel` has always read them as paid.
  const paid = PAID_MEDIUM_RE.test(medium) || medium === 'ads' || medium === 'ad';
  const display = DISPLAY_MEDIUMS.has(medium);

  // 1. An ad platform's click id. Only an ad click carries one, so it outranks
  //    any tag. Google's and Microsoft's are search ads unless the link itself
  //    says shopping or banner.
  if (t.gclid || t.gbraid || t.wbraid || t.msclkid) {
    if (display) return 'Display';
    if (SHOP_RE.test(medium)) return 'Paid Shopping';
    return 'Paid Search';
  }
  if (t.dclid) return 'Display';
  if (t.ttclid || t.twclid || t.li_fat_id || t.epik || t.sccid || t.rdt_cid) return 'Paid Social';
  // Facebook adds its id to every link, ads and ordinary posts alike. It only
  // means an ad when the link is tagged as one, or not tagged at all.
  if (t.fbclid && (!medium || paid || display)) return 'Paid Social';
  // Google's free product listings add this one. Not an ad.
  if (t.srsltid && !paid && !display) return 'Organic Shopping';

  // 2. A medium that names its channel outright.
  if (OFFLINE_MEDIUMS.has(medium)) return 'Offline';
  if (EMAIL_VALUES.has(medium)) return 'Email';
  if (SMS_MEDIUMS.has(medium)) return 'SMS';
  if (medium === 'ai-assistant') return 'AI Assistant';
  if (SOCIAL_AD_MEDIUMS.has(medium)) return 'Paid Social';

  // 3. A tagged link: Google's rules, in Google's order. Google has a group for
  //    video; we do not, so a video site counts as a social one.
  if (source || medium) {
    const ai = AI_ASSISTANTS.has(source.replace(/^www\./, ''));
    const kind = ai ? undefined : sourceKind(source);
    const shopping = kind === 'shopping' || SHOP_RE.test(campaign);
    if (paid) {
      if (shopping) return 'Paid Shopping';
      // "microsoft" is how some tag Bing ads. Not in Google's list, and not
      // added to ours: as a site name it would also claim every microsoft.com page.
      if (kind === 'search' || source === 'microsoft') return 'Paid Search';
      if (kind === 'social' || kind === 'video') return 'Paid Social';
      if (display) return 'Display';
      return 'Paid Other';
    }
    if (display) return 'Display';
    if (ai) return 'AI Assistant';
    if (shopping) return 'Organic Shopping';
    if (kind === 'social' || kind === 'video' || SOCIAL_MEDIUMS.has(medium) || VIDEO_MEDIUM_RE.test(medium)) {
      return 'Organic Social';
    }
    if (kind === 'search' || medium === 'organic') return 'Organic Search';
    if (REFERRAL_MEDIUMS.has(medium)) return 'Referral';
    if (EMAIL_VALUES.has(source)) return 'Email';
    if (source === 'sms') return 'SMS';
    // Tagged, but with words no rule knows. Somebody's link brought them.
    return 'Referral';
  }

  // 4. No tags: go by the site the visitor came from.
  const host = hostOf(t.referrer);
  // Back from Stripe or PayPal is our own checkout, not a link on another site.
  if (!host || isPaymentReferrer(host)) return 'Direct';
  if (AI_ASSISTANTS.has(host)) return 'AI Assistant';
  const kind = sourceKind(host);
  if (kind === 'search') return 'Organic Search';
  if (kind === 'social' || kind === 'video') return 'Organic Social';
  if (kind === 'shopping') return 'Organic Shopping';
  return 'Referral';
}

// ── The plain name ──────────────────────────────────────────────────────────

const META_SOURCES = new Map<string, string>([
  ['ig', 'Instagram'],
  ['instagram', 'Instagram'],
  ['fb', 'Facebook'],
  ['facebook', 'Facebook'],
  ['meta', 'Meta'],
  ['an', 'Meta Audience Network'],
  ['msg', 'Messenger'],
  ['messenger', 'Messenger'],
]);

const PAID_MEDIUMS = new Set(['paid', 'cpc', 'ppc', 'paidsocial', 'paid_social', 'paid-social', 'ads', 'ad', 'display']);

/** Offline mediums the link builder does not offer, but a hand-made link might use. */
const OTHER_OFFLINE_NAMES: Record<string, string> = {
  mail: 'Mailer',
  ooh: 'Billboard',
  offline: 'Offline ad or printed piece',
};

/** The plain name of each offline medium: the link builder's own word for it ("QR code", "Mailer", "TV"). */
function offlineName(medium: string): string | undefined {
  if (!OFFLINE_MEDIUMS.has(medium)) return undefined;
  return UTM_VOCAB.mediums.find((m) => m.value === medium)?.label ?? OTHER_OFFLINE_NAMES[medium] ?? 'Offline ad or printed piece';
}

/**
 * A plain name read off a link's tags, for the cases that used to show the raw
 * tags ("newsletter / email"): an AI assistant, an email, a text message, or
 * something off the internet.
 */
function taggedName(source: string | undefined, medium: string | undefined): string | undefined {
  const assistant = source ? AI_ASSISTANTS.get(source.replace(/^www\./, '')) : undefined;
  if (assistant) return `${assistant} (AI assistant)`;
  if (!medium) return undefined;
  if (EMAIL_VALUES.has(medium)) return 'Email';
  if (SMS_MEDIUMS.has(medium)) return 'Text message';
  if (medium === 'ai-assistant') return 'AI assistant';
  return offlineName(medium);
}

/**
 * Short label for a touch, e.g. "Instagram ad" or "Google search (not an ad)".
 *
 * These names are saved with every order and booking, so a touch that had a
 * name before must keep it: change one and the same source shows up as two rows
 * in every report. New names are only given where the old answer was the raw
 * tags, "Link on <site>", or nothing.
 */
export function channelLabel(t: Touch): string {
  const source = t.utm_source?.toLowerCase();
  const medium = t.utm_medium?.toLowerCase();
  const paid = medium ? PAID_MEDIUMS.has(medium) : false;
  const ref = hostOf(t.referrer);
  const metaName = source ? META_SOURCES.get(source) : undefined;

  if (t.gclid || t.gbraid || t.wbraid || (source === 'google' && paid)) return 'Google ad';
  if (metaName) return paid || t.fbclid ? `${metaName} ad` : `${metaName} (not an ad)`;
  if (t.fbclid) {
    if (ref?.includes('instagram')) return 'Instagram ad';
    if (ref?.includes('facebook') || ref === 'fb.me' || ref === 'm.facebook.com') return 'Facebook ad';
    return 'Facebook or Instagram ad';
  }
  if (t.msclkid || ((source === 'bing' || source === 'microsoft') && paid)) return 'Microsoft (Bing) ad';
  // The other ad platforms, each known by the click id it adds to its ads' links.
  if (t.ttclid) return 'TikTok ad';
  if (t.twclid) return 'X ad';
  if (t.li_fat_id) return 'LinkedIn ad';
  if (t.epik) return 'Pinterest ad';
  if (t.sccid) return 'Snapchat ad';
  if (t.rdt_cid) return 'Reddit ad';

  const named = taggedName(source, medium);
  if (source) return named ?? `${t.utm_source}${t.utm_medium ? ` / ${t.utm_medium}` : ''}`;
  if (ref) {
    if (/(^|\.)google\./.test(ref)) return 'Google search (not an ad)';
    if (ref.includes('bing.com')) return 'Bing search (not an ad)';
    if (ref.includes('duckduckgo') || ref.includes('yahoo.')) return 'Web search (not an ad)';
    if (ref.includes('instagram.com')) return 'Instagram (not an ad)';
    if (ref.includes('facebook.com')) return 'Facebook (not an ad)';
    if (ref.includes('yelp.')) return 'Yelp';
    const assistant = AI_ASSISTANTS.get(ref);
    if (assistant) return `${assistant} (AI assistant)`;
    return named ?? `Link on ${ref}`;
  }
  return named ?? 'Direct visit, typed the address or a bookmark';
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
