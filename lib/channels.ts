import type { Touch } from './attribution';
import { SEARCH_SOURCES, SHOPPING_SOURCES, SOCIAL_SOURCES, VIDEO_SOURCES } from './source-categories';
import { hasAdIds, hasClickId, isDirect, isPaymentReferrer, withItsClickIds } from './touch-checks';
import { CLICK_ID_KEYS, UTM_VOCAB } from './tracking-config';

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
 * - an ad platform's click id proves an ad, whatever the tags say. All but
 *   Meta's: see the next point
 * - Meta adds its click id (fbclid) to every link clicked in Facebook or
 *   Instagram: ads, ordinary posts, the link in a profile and links in
 *   messages alike. So that id proves an ad only on a link that is tagged as a
 *   Meta ad, or that carries a Meta ad's own ids. Anywhere else it only says
 *   the link was clicked there, and the tags decide (`isMetaAdClick`)
 * - so does the name of a click id that was taken out. An opted-out visitor's
 *   arrivals, and our own records after 100 days, hold no click id, only which
 *   kinds there were (`click_kinds`). Every rule here reads that name exactly
 *   as it reads the id, so an arrival keeps its name, its bucket and its
 *   credit when its ids go (lib/touch-checks.ts `withItsClickIds`)
 * - so do the two marks Google Ads adds to every ad's landing address
 *   (gad_source, gad_campaignid)
 * - our own emails and printed pieces get a bucket of their own ("Own")
 * - QR codes, mailers, TV and the like are "Offline"
 * - a medium that names its channel outright (email, text message, social ad)
 *   is believed before the site it names
 * - a banner on one of Meta's sites is a social ad, which is what Meta's click
 *   id makes of it. Google would call it a banner ad
 * - AI assistants are found by their address, because they rarely tag links
 * - a search engine's mail, documents, chat, sign-in and help pages are not its
 *   search page
 * - coming back from a payment page is not a visit from another site
 * And one of Google's rules is left out: a campaign with "shop" in its name is
 * not a shopping ad here. This business runs none, and the name alone would put
 * the same campaign in two buckets, with and without its click id.
 *
 * The name and the bucket are worked out side by side and must not contradict
 * each other: the link builder shows both for every link it makes, and a
 * report by bucket is read next to emails that carry the name. (A few names
 * from before this upgrade are kept although they sit oddly in their bucket,
 * because bookings are saved under them: see `channelLabel`.)
 *
 * This file is for the server and the admin screens. A public page must not
 * load it: with Google's lists of sites it is some 25 kB that no visitor's
 * browser has a use for. The few questions a public page does ask ("is this
 * arrival direct?") live in lib/touch-checks.ts, which loads none of this, and
 * are handed on from here under the same names. This file must not load
 * lib/attribution.ts either. It takes the type from there and every list from
 * lib/tracking-config.ts.
 */

// The small checks, handed on so server code can ask for them here as before.
export { cameWithClickId, isDirect, isPaymentReferrer, type ClickIdKey } from './touch-checks';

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

// Google's own patterns for a tagged link's medium, word for word
// (support.google.com/analytics/answer/9756891). Matched on lower-cased text.
// Google also reads a campaign's name with the shopping pattern. We read only
// the medium with it (see the top of this file).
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

/** A medium that says the click was paid for. "ads" and "ad" are not in Google's pattern, but `channelLabel` has always read them as paid. */
function isPaidMedium(medium: string): boolean {
  return PAID_MEDIUM_RE.test(medium) || medium === 'ads' || medium === 'ad';
}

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
/**
 * The last one is the Google app on an Android phone: a search made in the app
 * arrives from this name, not from google.com. Without it those searches would
 * be counted as links on another site.
 */
const EXTRA_SEARCH = [
  'brave',
  'search.brave.com',
  'startpage',
  'startpage.com',
  'kagi',
  'kagi.com',
  'com.google.android.googlequicksearchbox',
];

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
 * The parts of a search engine's site that are not its search page: mail,
 * documents, chat, notes, photos, the sign-in and account pages, the help pages
 * and the like, by the first part of their address ("mail" in
 * "mail.google.com"). A link opened from one of those was passed on by
 * somebody; nobody searched for it.
 *
 * News, maps, images, scholar and the camera search are left off on purpose:
 * people do search there.
 */
const NOT_SEARCH_PARTS = new Set([
  'mail',
  'docs',
  'drive',
  'sites',
  'classroom',
  'business',
  'accounts',
  'calendar',
  'meet',
  'chat',
  'keep',
  'forms',
  'photos',
  'contacts',
  'myaccount',
  'support',
]);

/** A search engine found by its name inside a longer address, unless the address is one of its other services. */
function unlessOtherService(kind: SourceKind | undefined, partsInFront: string[]): SourceKind | undefined {
  return kind === 'search' && partsInFront.some((part) => NOT_SEARCH_PARTS.has(part)) ? undefined : kind;
}

/**
 * What kind of site a name is. `value` is a lower-cased utm_source ("google",
 * "l.instagram.com") or the address a visit came from ("www.google.co.uk").
 *
 * Google's lists name some addresses in full and most sites only by their bare
 * name, so an address is tried three ways: as it is, then as part of a listed
 * site ("uk.pinterest.com" under "pinterest.com"), then by the site's own name
 * ("google" in "google.co.uk"). The last two would also take Gmail for Google
 * search and Yahoo Mail for Yahoo search, so a search engine's other services
 * are left out there. An address Google's lists name in full keeps the kind
 * Google gave it.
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
    if (parent) return unlessOtherService(parent, parts.slice(0, i));
  }
  const n = parts.length;
  const at = n >= 3 && parts[n - 1].length === 2 && TWO_PART_ENDINGS.has(parts[n - 2]) ? n - 3 : n - 2;
  const own = parts[at];
  // Short names are left out here: "ig" is Instagram in a tagged link, but
  // "ig.com" is somebody else's site.
  return own.length >= 4 ? unlessOtherService(known.get(own), parts.slice(0, at)) : undefined;
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return undefined;
  }
}

// ── Meta's click id ─────────────────────────────────────────────────────────

/** What a link's utm_source says when it names one of Meta's sites, and the plain name of each. */
const META_SOURCES = new Map<string, string>([
  ['ig', 'Instagram'],
  ['instagram', 'Instagram'],
  ['fb', 'Facebook'],
  ['facebook', 'Facebook'],
  ['meta', 'Meta'],
  ['an', 'Meta Audience Network'],
  ['msg', 'Messenger'],
  ['messenger', 'Messenger'],
  // What Meta's own ad links write for an ad shown on Threads.
  ['th', 'Threads'],
]);

/** One of Meta's sites written out as an address, as some links have it in utm_source. */
const META_ADDRESS_RE = /(^|\.)(facebook\.com|instagram\.com|messenger\.com|threads\.net|threads\.com|fb\.com|fb\.me)$/;

/**
 * Meta's sites, and the other places people buy ads, as the first word of a
 * source somebody wrote by hand: "facebook_ads", "FacebookAds", "meta ads",
 * "google_ads". Only words that can hardly mean anything else.
 */
const META_WORDS = new Set(['facebook', 'fb', 'instagram', 'ig', 'meta', 'messenger', 'threads']);
const OTHER_AD_WORDS = new Set([
  'google',
  'gads',
  'adwords',
  'bing',
  'microsoft',
  'tiktok',
  'youtube',
  'pinterest',
  'nextdoor',
  'yelp',
  'linkedin',
  'snapchat',
  'snap',
  'reddit',
  'twitter',
]);

/**
 * Is the first word of this source (lower case) one of these? As it stands, or
 * without an "ad" or "ads" written onto its end. ("threads" is asked as it
 * stands first: it ends in "ads" by itself.)
 */
function beginsWithOneOf(words: ReadonlySet<string>, source: string): boolean {
  const first = source.split(/[\s_+|/-]/, 1)[0];
  return words.has(first) || words.has(first.replace(/ads?$/, ''));
}

/** Does this utm_source (lower case) name one of Meta's sites? */
function namesMetaSite(source: string): boolean {
  return META_SOURCES.has(source) || META_ADDRESS_RE.test(source) || beginsWithOneOf(META_WORDS, source);
}

/**
 * Does this utm_source (lower case) name a place we know that is not Meta's:
 * another ad platform, a search engine, an AI assistant, an email, or one of
 * the link builder's own sources? "google_ads" does, by its first word. A word
 * nobody knows ("spring-push") names no such place.
 */
function namesAnotherPlace(source: string): boolean {
  if (!source || namesMetaSite(source)) return false;
  return (
    UTM_VOCAB.sources.some((known) => known.value === source) ||
    source === 'microsoft' ||
    source === 'sms' ||
    EMAIL_VALUES.has(source) ||
    AI_ASSISTANTS.has(source.replace(/^www\./, '')) ||
    beginsWithOneOf(OTHER_AD_WORDS, source) ||
    sourceKind(source) !== undefined
  );
}

/**
 * Did a Meta ad bring this arrival? Ask it of an arrival that has been through
 * `withItsClickIds`.
 *
 * Meta adds its click id to every link clicked in Facebook or Instagram, so
 * the id alone proves nothing. It proves an ad only when two things hold for
 * the link itself:
 * - it says "ad": its medium is a paid one or a banner, or it has no medium and
 *   carries a Meta ad's own ids (campaign, ad set, ad, or utm_id)
 * - its source does not say it was somebody else's ad: the source is empty,
 *   names one of Meta's sites ("facebook", or "facebook_ads" in somebody's own
 *   words), or is a word nobody knows ("spring-push") on a link that carries a
 *   Meta ad's own ids. The source is judged the same with a medium and
 *   without, so a link that says more about itself is never taken for less.
 * On any other link the id only says somebody clicked it there: a link tagged
 * as a Google or TikTok ad that was passed on in Facebook is still that ad, a
 * tagged post is a post, and a link with no tags at all cannot be told from a
 * post. So every ad on Facebook and Instagram has to be tagged to be counted
 * as one (the health screen asks for it and counts the links that are not).
 */
function isMetaAdClick(t: Touch): boolean {
  if (!t.fbclid) return false;
  const source = t.utm_source?.trim().toLowerCase() ?? '';
  const medium = t.utm_medium?.trim().toLowerCase() ?? '';
  const ids = hasAdIds(t);
  const saysAd = medium ? isPaidMedium(medium) || DISPLAY_MEDIUMS.has(medium) : ids;
  return saysAd && (!source || namesMetaSite(source) || (ids && !namesAnotherPlace(source)));
}

/**
 * The arrival as the bucket and the name read it: with a stand-in for every
 * click id that was taken out (`withItsClickIds`), and without a Meta click id
 * that proves no ad (`isMetaAdClick`). Every rule further down can then treat
 * a Meta click id like any other platform's: where one is left, an ad brought
 * the visitor.
 *
 * `passedOn` says such an id was there and was left out: the link was clicked
 * in Facebook or Instagram, and nothing more is known from the id.
 *
 * With it goes the id Google puts on its free product listings (srsltid). It is
 * no ad's mark, and it stays in an address that is copied from a listing and
 * shared. Beside Meta's click id it says where the address was copied, not
 * where the visitor clicked, so such a link is read as the same link without
 * it. (`isUntaggedMetaLink` in lib/touch-checks.ts looks past it too.)
 */
function asRead(touch: Touch): { t: Touch; passedOn: boolean } {
  const t = withItsClickIds(touch);
  if (!t.fbclid || isMetaAdClick(t)) return { t, passedOn: false };
  const rest = { ...t };
  delete rest.fbclid;
  delete rest.srsltid;
  return { t: rest, passedOn: true };
}

/**
 * Did an arrival with Meta's click id (or the name of one that was taken out)
 * come from a Meta ad? This is the question the name and the bucket ask, handed
 * on for the reports, which look an ad's cost up on its own platform. While
 * they answered it for themselves, a partner's ad that was clicked in Instagram
 * was named "Partner ad" here and counted as one of Meta's own there.
 */
export function isMetaAd(touch: Touch): boolean {
  return Boolean(asRead(touch).t.fbclid);
}

/** Where a link with Meta's click id was clicked, as far as the site it came from says. */
function metaPlace(ref: string | undefined): 'Instagram' | 'Facebook' | 'Facebook or Instagram' {
  if (ref?.includes('instagram')) return 'Instagram';
  if (ref?.includes('facebook') || ref === 'fb.me' || ref === 'm.facebook.com') return 'Facebook';
  return 'Facebook or Instagram';
}

/**
 * The bucket a touch belongs to. The first rule that fits decides, so the order
 * below is the order of trust: what we know for certain first, a guess from the
 * referring site last.
 */
export function channelGroup(touch?: Touch): ChannelGroup {
  if (!touch) return 'Direct';
  const { t, passedOn } = asRead(touch);

  // A link in our own email or on our own printed piece. First, because such a
  // touch never takes the credit (lib/attribution-models.ts), whatever else its
  // address carries.
  if (isOwned(t)) return 'Own';

  const source = t.utm_source?.trim().toLowerCase() ?? '';
  const medium = t.utm_medium?.trim().toLowerCase() ?? '';
  const paid = isPaidMedium(medium);
  const display = DISPLAY_MEDIUMS.has(medium);

  // 1. An ad platform's click id (or what is left of one that was taken out,
  //    see `withItsClickIds`). Only an ad click carries one, so it outranks
  //    any tag. Google's and Microsoft's are search ads unless the link itself
  //    says shopping or banner. A Google ad known only by Google's marks is
  //    read the same way.
  if (t.gclid || t.gbraid || t.wbraid || t.msclkid || isGoogleAdByMark(t)) {
    if (display) return 'Display';
    if (SHOP_RE.test(medium)) return 'Paid Shopping';
    return 'Paid Search';
  }
  if (t.dclid) return 'Display';
  if (t.ttclid || t.twclid || t.li_fat_id || t.epik || t.sccid || t.rdt_cid) return 'Paid Social';
  // A Meta click id is still here only where the link itself says it is a Meta
  // ad (`asRead`). On every other link it was left out, and the tags decide.
  if (t.fbclid) return 'Paid Social';
  // Google's free product listings add this one. Not an ad. (Beside a Meta
  // click id that proves no ad it was left out with that one, see `asRead`.)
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
    // By the site alone. Google would also go by a campaign's name; we do not
    // (see the top of this file).
    const shopping = kind === 'shopping';
    // A banner on one of Meta's sites. Clicked there it arrives with Meta's
    // click id and is a social ad by step 1. The link builder shows this bucket
    // before anybody has clicked, so it says the same without the id.
    if (display && namesMetaSite(source)) return 'Paid Social';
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

  // 4. No tags. A link clicked in Facebook or Instagram that says nothing
  //    about itself: a post, the link in a profile, a link in a message, or an
  //    ad nobody tagged. It cannot be told which, so it is counted with the
  //    posts. Never as a direct visit, also when the app sent no referring site.
  if (passedOn) return 'Organic Social';

  //    Else go by the site the visitor came from.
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

/** What a link with the medium "ai-assistant" is called when nothing says which assistant. */
const AI_MEDIUM_NAME = 'AI assistant';

/**
 * The plain name of a medium that names its channel outright: an email, a text
 * message, an AI assistant, or something off the internet. These are the
 * mediums `channelGroup` believes before the site a link names (its step 2).
 */
function mediumName(medium: string | undefined): string | undefined {
  if (!medium) return undefined;
  if (EMAIL_VALUES.has(medium)) return 'Email';
  if (SMS_MEDIUMS.has(medium)) return 'Text message';
  if (medium === 'ai-assistant') return AI_MEDIUM_NAME;
  return offlineName(medium);
}

/**
 * "ChatGPT (AI assistant)" for an assistant's address, in a link's source or as
 * the site a visit came from. `byMedium` is the name the medium gives when it
 * names its channel outright and is believed (see `channelLabel`). The medium
 * comes before the site here as well: a link tagged as an email is an email,
 * also when it was opened inside an assistant. Only the medium "ai-assistant"
 * leaves the assistant its own name, which says more than the medium does.
 */
function assistantName(address: string | undefined, byMedium: string | undefined): string | undefined {
  const assistant = address ? AI_ASSISTANTS.get(address.replace(/^www\./, '')) : undefined;
  if (!assistant) return undefined;
  return byMedium && byMedium !== AI_MEDIUM_NAME ? byMedium : `${assistant} (AI assistant)`;
}

/**
 * A plain name read off a link's tags, for the cases that used to show the raw
 * tags ("newsletter / email"): an AI assistant, an email, a text message, or
 * something off the internet.
 */
function taggedName(source: string | undefined, byMedium: string | undefined): string | undefined {
  return assistantName(source, byMedium) ?? byMedium;
}

/**
 * The sites the link builder offers as a source that had no name of their own,
 * by the word that goes into utm_source. Written out here, not read from the
 * builder's pick-list: these names are saved with bookings, and rewording a
 * pick-list must not rename them.
 */
const BUILDER_SITES = new Map<string, string>([
  ['tiktok', 'TikTok'],
  ['youtube', 'YouTube'],
  ['pinterest', 'Pinterest'],
  ['nextdoor', 'Nextdoor'],
  ['yelp', 'Yelp'],
]);

/** The two sources the link builder offers that are not sites: somebody else's link, and the showroom. */
const BUILDER_PLACES = new Map<string, string>([
  ['partner', 'Partner'],
  ['showroom', 'Showroom'],
  ['print_ad', 'Print'],
]);

/**
 * A plain name for a link made with the link builder's own words, where no
 * rule further up has named it. These used to show their raw tags
 * ("tiktok / paid_social"). No pair of source and medium the builder offers
 * does now (tests/tracking-server-pure.spec.ts walks every pair).
 *
 * `ad` is a medium the names have always read as an ad's ("cpc", "paid_social",
 * "display" and the other words in `PAID_MEDIUMS`). Beside it only the
 * builder's two other words are named, "social" and "referral". Each name says
 * what the bucket says: an ad in a paid bucket, "(not an ad)" in Organic
 * Social, a search in Organic Search, a link in Referral, ours in Own.
 */
function builderName(source: string | undefined, medium: string | undefined, ad: boolean): string | undefined {
  if (!source || !medium) return undefined;
  const post = medium === 'social';
  if (!ad && !post && medium !== 'referral') return undefined;
  // Our own source is in the bucket "Own" whatever its medium.
  if (source === UTM_VOCAB.ownedSource) return 'Our own link';
  // A search engine with a paid medium is a "Google ad" or a "Microsoft (Bing)
  // ad" further up. What is left here is the medium "social ad", which the
  // bucket counts as a social ad.
  if (source === 'google') return ad ? 'Google social ad' : post ? 'Google (not an ad)' : 'Google search (not an ad)';
  if (source === 'bing') return ad ? 'Microsoft (Bing) social ad' : post ? 'Bing (not an ad)' : 'Bing search (not an ad)';
  const site = BUILDER_SITES.get(source);
  // A visit from Yelp has always been called "Yelp". A tagged link there keeps to that one name.
  if (site) return ad ? `${site} ad` : site === 'Yelp' ? site : `${site} (not an ad)`;
  const place = BUILDER_PLACES.get(source);
  if (place) return ad ? `${place} ad` : post ? `${place} (not an ad)` : `${place} link`;
  return undefined;
}

/**
 * Short label for a touch, e.g. "Instagram ad" or "Google search (not an ad)".
 *
 * These names are saved with every order and booking, so a touch that had a
 * name before must keep it: change one and the same source shows up as two rows
 * in every report. New names are given where the old answer was the raw tags,
 * "Link on <site>", or nothing: a medium that names its channel, an AI
 * assistant, another ad platform's click id, and every pair of source and
 * medium the link builder offers (`builderName`). Beyond that these are the
 * exceptions, and there are no others (tests/tracking-server-pure.spec.ts runs
 * the old rules beside these over thousands of arrivals and sorts every
 * difference into this list):
 * - Gemini, which used to read as a Google search because its address ends in
 *   google.com. It is named as the assistant, or by its medium as below.
 * - A link whose medium names its channel outright while its source names a
 *   Meta site. The bucket has always gone by the medium there ("facebook" with
 *   "qr" is Offline, "instagram" with "email" is Email), and the name said
 *   "Facebook (not an ad)" beside it. Now the medium names such a link too:
 *   "QR code", "Email".
 * - The same medium on a link that carries Meta's click id, whatever its
 *   source and whatever site it came from. Facebook adds that id to every
 *   link shared there, so the name used to say "Facebook or Instagram ad" of
 *   an emailed link somebody passed on.
 * - A search engine tagged as a social ad ("google" with "paid_social") is in
 *   Paid Social, so it is no longer called a "Google ad". It reads "Google
 *   social ad" (and "Microsoft (Bing) social ad"; a source written
 *   "microsoft" shows its tags).
 * - A Meta site tagged "paid social", with a space, was a social ad to the
 *   bucket and "(not an ad)" to the name. It is an ad to both now.
 * - "th", which Meta's own ad links write for Threads, had no name: an ad there
 *   showed its raw tags ("th / paid_social"), or was called a "Facebook or
 *   Instagram ad" with Meta's click id. It reads "Threads ad" now.
 * - Meta's click id no longer makes an ad by itself (`isMetaAdClick`). The old
 *   rules called every arrival that carried one a "Facebook ad", an "Instagram
 *   ad" or a "Facebook or Instagram ad". Now:
 *   - with no tags and no ad ids it reads "Instagram (untagged link)",
 *     "Facebook (untagged link)" or "Facebook or Instagram (untagged link)",
 *     by the site it came from, in Organic Social. The health screen counts
 *     bookings under these three names, so they must stay as written.
 *   - with tags that do not make it a Meta ad it is named as the same link is
 *     without the id: "Google ad" for a Google ad passed on in Facebook,
 *     "Facebook (not an ad)" for a tagged post, the site it came from for a
 *     medium with no source, its own tags for a source only its author knows
 *     ("spring-push / cpc"). When no site is known either, it reads "Link on
 *     Facebook or Instagram", because it was no typed address. It carries a
 *     tag, so it is not one of the untagged links above.
 * - A visit from a search engine's other services (Gmail, Google Docs, Yahoo
 *   Mail and the rest of `NOT_SEARCH_PARTS`), or from an address that only
 *   looks like a search engine's, Instagram's or Facebook's. The bucket never
 *   took those for a search or a social site, and the name said "Google search
 *   (not an ad)" beside "Link on another site". The name asks the bucket's own
 *   question now (`sourceKind`) and reads "Link on mail.google.com".
 * Links tagged in these ways are rare, and a name that denies its own bucket
 * is worse than two rows for them.
 *
 * Every other name from before is kept, also where it sits oddly in its
 * bucket: a medium with no source on a visit from a site that had a name of
 * its own before (a search engine, Instagram, Facebook, Yelp) is still named
 * by that site, a medium that names no channel with nothing beside it is still
 * a "Direct visit", a Meta site with a paid medium the old rules did not know
 * ("cpm") is still "(not an ad)", and a bare return from a payment page is
 * still "Link on checkout.stripe.com" in the bucket Direct.
 */
export function channelLabel(touch: Touch): string {
  const { t, passedOn } = asRead(touch);
  const source = t.utm_source?.toLowerCase();
  const medium = t.utm_medium?.toLowerCase();
  const paid = medium ? PAID_MEDIUMS.has(medium) : false;
  // "Social ad" in so many words. Never a search ad, whatever site it names.
  const socialAd = medium ? SOCIAL_AD_MEDIUMS.has(medium) : false;
  // A click id of any platform but Meta. Only an ad click carries one (or a
  // free listing on Google), and the bucket goes by it before it reads a tag.
  const otherClickId = CLICK_ID_KEYS.some((key) => key !== 'fbclid' && t[key]);
  // A medium that names its channel outright, and the name it gives. It is not
  // believed next to such a click id: whoever clicked a TikTok ad was not
  // brought by an email, whatever the ad's link was tagged.
  const byMedium = otherClickId ? undefined : mediumName(medium);
  const ref = hostOf(t.referrer);
  const metaName = source ? META_SOURCES.get(source) : undefined;

  if (t.gclid || t.gbraid || t.wbraid || (source === 'google' && paid && !socialAd) || isGoogleAdByMark(t)) return 'Google ad';
  // Microsoft's click id decides the bucket together with Google's, before any
  // tag is read, so it names the arrival here.
  if (t.msclkid) return 'Microsoft (Bing) ad';
  if (metaName) {
    // The medium before the site: an email is an email, wherever it says it is from.
    if (byMedium) return byMedium;
    if (paid || socialAd || t.fbclid) return `${metaName} ad`;
    // Next to another platform's click id the bucket is not Meta's to name.
    // That platform names the arrival further down, or its tags do.
    if (!otherClickId) return `${metaName} (not an ad)`;
  }
  // Meta's click id on a link that says it is a Meta ad (`asRead` left it in)
  // and names no site of Meta's: most such links carry no source at all. Named
  // by where it was clicked.
  if (t.fbclid) return `${metaPlace(ref)} ad`;
  if ((source === 'bing' || source === 'microsoft') && paid && !socialAd) return 'Microsoft (Bing) ad';
  // The other ad platforms, each known by the click id it adds to its ads' links.
  if (t.ttclid) return 'TikTok ad';
  if (t.twclid) return 'X ad';
  if (t.li_fat_id) return 'LinkedIn ad';
  if (t.epik) return 'Pinterest ad';
  if (t.sccid) return 'Snapchat ad';
  if (t.rdt_cid) return 'Reddit ad';

  if (source) {
    // The builder's words are not believed next to a click id of Google's
    // banner ads or its free listings: the bucket goes by the id there, and
    // the raw tags claim nothing.
    const named = taggedName(source, byMedium) ?? (otherClickId ? undefined : builderName(source, medium, paid || socialAd));
    return named ?? `${t.utm_source}${t.utm_medium ? ` / ${t.utm_medium}` : ''}`;
  }
  // An emailed link or a QR code that somebody passed on in Facebook or
  // Instagram arrives from there with Meta's click id. The medium still says
  // what it is, before the site it came through does. (Without the click id, a
  // visit from one of the sites below keeps the name it always had.)
  if (byMedium && passedOn) return byMedium;
  // No tags, no ad ids, only Meta's click id: a post, a profile link or an ad
  // nobody tagged (`channelGroup`, step 4). The health screen counts bookings
  // whose name ends in "(untagged link)", so these three names are fixed.
  if (passedOn && !medium && !otherClickId) return `${metaPlace(ref)} (untagged link)`;
  if (ref) {
    // Before the search engines: Gemini lives at gemini.google.com, and the
    // next lines would take it for a Google search.
    const assistant = assistantName(ref, byMedium);
    if (assistant) return assistant;
    // The bucket's own question, so the two cannot disagree: Gmail and Google
    // Docs are not a search to the bucket, and so not to the name either.
    const kind = sourceKind(ref);
    if (kind === 'search') {
      if (/(^|\.)google\./.test(ref)) return 'Google search (not an ad)';
      if (ref.includes('bing.com')) return 'Bing search (not an ad)';
      if (ref.includes('duckduckgo') || ref.includes('yahoo.')) return 'Web search (not an ad)';
    }
    if (kind === 'social') {
      if (ref.includes('instagram.com')) return 'Instagram (not an ad)';
      if (ref.includes('facebook.com')) return 'Facebook (not an ad)';
    }
    if (ref.includes('yelp.')) return 'Yelp';
    return byMedium ?? `Link on ${ref}`;
  }
  if (byMedium) return byMedium;
  // Known by nothing but a Google id that the rules above have no name for:
  // its display ads' click id, or the id on its free product listings. Without
  // these two lines such a visit would be called direct.
  if (t.dclid) return 'Google display ad';
  if (t.srsltid) return 'Google free listing';
  // A medium that names no channel, no source, no site it came from, and
  // Meta's click id. It was clicked in Facebook or Instagram, so it is not a
  // typed address, and it carries a tag, so it is not an untagged link.
  if (passedOn) return 'Link on Facebook or Instagram';
  return 'Direct visit, typed the address or a bookmark';
}

// ── Small checks ────────────────────────────────────────────────────────────
// The ones a public page asks too are in lib/touch-checks.ts.

/**
 * A Google ad known only by the marks Google Ads adds to the landing address of
 * every ad (gad_source, gad_campaignid), with no click id beside them and no
 * word of one having been there. Without this such an ad would be taken for a
 * direct visit or an ordinary search. Next to any click id, the click id
 * decides as it always has. (A Meta click id that proves no ad is no click id
 * here: `asRead` has left it out.)
 */
function isGoogleAdByMark(t: Touch): boolean {
  return Boolean(t.gad_source || t.gad_campaignid) && !hasClickId(t);
}

/** A link in our own emails or printed pieces. Kept in the path, never given the credit. */
export function isOwned(t: Touch | undefined): boolean {
  return Boolean(t && (t.owned || t.utm_source?.toLowerCase() === UTM_VOCAB.ownedSource));
}

/** Coming back from a payment page and nothing more: no tag, no click id, only that page as the referring site. */
function isPaymentReturn(t: Touch): boolean {
  if (t.utm_source || t.utm_medium || hasClickId(t) || t.gad_source || t.gad_campaignid) return false;
  const host = hostOf(t.referrer);
  return Boolean(host && isPaymentReferrer(host));
}

/**
 * True for an arrival that stands back when the credit for a booking or an
 * order is shared: a direct visit, one of our own links, or a return from a
 * payment page. Such an arrival gets credit only when nothing else is in the
 * path. The saved credit (lib/request-shapes.ts) and the reports
 * (lib/attribution-models.ts) both ask here, so they cannot disagree.
 *
 * A link clicked in Facebook or Instagram never stands back, tagged or not:
 * Meta's click id says somebody's link brought the visitor, also where it
 * does not say whether that link was an ad.
 *
 * The browser no longer stores a return from a payment page as an arrival, but
 * one stored before it learned that (Klarna, Afterpay, PayPal) can still come
 * in with a booking. It is caught here and not in `isDirect`, because the
 * browser asks `isDirect` before it lets a tagged link on our own pages name
 * the latest arrival. Named that way, the return would take the credit from the
 * ad after all.
 */
export function standsBack(touch: Touch | undefined): boolean {
  if (!touch) return true;
  const t = withItsClickIds(touch);
  return isDirect(t) || isOwned(t) || isPaymentReturn(t);
}
