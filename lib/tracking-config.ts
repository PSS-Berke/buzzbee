/**
 * The fixed facts about tracking, in one place: which Google and Meta accounts
 * the site reports to, the names of the cookies and browser storage it uses, and
 * the lists that decide who is never tracked.
 *
 * Safe to import anywhere, browser or server. It reads nothing and does nothing;
 * it only names things, so two parts of the site cannot disagree about them.
 */

// ── Accounts ────────────────────────────────────────────────────────────────

/** Google Analytics, the "Busby" web stream. */
export const GA_MEASUREMENT_ID = 'G-QTPQJDTM2Z';
/** Google Ads account. */
export const GOOGLE_ADS_ID = 'AW-18309122302';
/** Meta Pixel for the "Busby Website" dataset (My Busby business in Events Manager). */
export const META_PIXEL_ID = '1824635118812873';

// ── Who counts ──────────────────────────────────────────────────────────────

/** Only the real site reports to Google and Meta. Previews and local runs never do. */
export const LIVE_HOST_RE = /^(www\.)?mybusby\.com$/;

export const COOKIES = {
  /** "1" = this visitor asked us not to share their activity with Google and Meta. */
  optOut: 'bb_optout',
  /**
   * "1" = staff browser. Set by signing in to /admin (proxy.ts) and by nothing
   * else: no public page and no link can give it to a customer. Never counted.
   */
  internal: 'bb_internal',
  /**
   * A try-out, not a record. In a browser that shows no cookie at all, the page
   * writes this one, looks whether it is still there, and deletes it again in
   * the same breath (lib/head-snippet.ts, lib/privacy.ts). A browser that does
   * not hand it back in three tries keeps no cookies, so it could never remember
   * the switch, and is treated as having said no. Always "1": it says nothing
   * about anyone.
   */
  jarTest: 'bb_cookie_test',
} as const;

/** 395 days. Browsers cap a cookie's life at about 400 days, so this is refreshed on later visits. */
export const OPT_OUT_MAX_AGE_SEC = 34_128_000;
/** One year. */
export const INTERNAL_MAX_AGE_SEC = 31_536_000;

/**
 * Pages that are never counted, whoever opens them: the admin screens and the
 * showroom's video page. Opening one does not mark the browser as staff. The
 * video page is public, so anyone can be sent a link to it.
 */
export const INTERNAL_PATH_PREFIXES = ['/admin', '/showroom/videos'] as const;

// ── Browser storage ─────────────────────────────────────────────────────────

export const STORAGE = {
  /** localStorage: the first arrival of this browser (lib/attribution.ts). */
  firstTouch: 'bb_first_touch',
  /** localStorage: the latest arrival that came from somewhere. */
  lastTouch: 'bb_last_touch',
  /** localStorage: every arrival, oldest first. */
  touches: 'bb_touches',
  /** sessionStorage: "1" shows the on-page list of events. Never on the live site for customers. */
  debug: 'bb_debug',
  /** sessionStorage: the booking just made, read once by the confirmation page. */
  booked: 'bb_booked',
  /** localStorage: `bb_done_<key>` marks something already counted, so a reload is not a second one. */
  donePrefix: 'bb_done_',
  /** localStorage: the day the opt-out cookie was last renewed. */
  optOutRefreshed: 'bb_optout_refreshed',
} as const;

/** The ad click ids an arrival can carry, one per ad platform (lib/attribution.ts Touch). */
export const CLICK_ID_KEYS = [
  'gclid',
  'gbraid',
  'wbraid',
  'fbclid',
  'msclkid',
  'ttclid',
  'twclid',
  'li_fat_id',
  'epik',
  'sccid',
  'rdt_cid',
  'dclid',
  'srsltid',
] as const;

/**
 * Where an arrival keeps what is left of its ad click ids once they are taken
 * out (for an opted-out visitor, and from our own records after 100 days): the
 * names of the kinds it had, from the list above, with a space between them,
 * e.g. "gclid fbclid". Never a value.
 *
 * Without it, an ad known only by its click id (a Meta ad whose link carried
 * no tags) would read as a typed address or an ordinary link from then on, and
 * the reports would file it there. A name from this list says which ad
 * platform's click it was, the same for everyone who ever clicked one of its
 * ads. It cannot point at a click or at a person, so the policy's promise
 * holds: what is left says which campaign or site brought you, not which click.
 *
 * lib/attribution.ts `withoutClickIds` writes it and lib/channels.ts reads it.
 */
export const CLICK_KINDS_KEY = 'click_kinds';

/** An arrival older than this no longer gets credit for a booking or an order. */
export const TOUCH_MAX_AGE_DAYS = 90;
/** How many arrivals are remembered per browser. The oldest drop off. */
export const MAX_PATH_TOUCHES = 20;

/**
 * Coming back from a payment page is not a new arrival. Counting it as one would
 * replace the ad that brought the buyer. Subdomains count too.
 */
export const PAYMENT_HOSTS = [
  'stripe.com',
  'link.com',
  'klarna.com',
  'afterpay.com',
  'affirm.com',
  'paypal.com',
  'cash.app',
] as const;

// ── Visitors we must ask first ──────────────────────────────────────────────
// Europe, the UK and Switzerland require a yes before any ad tag loads. The site
// has no such question, so those visitors are treated as having said no.
//
// The browser can only see the visitor's time zone; the server sees their
// country. The lists below describe the same places in those two ways, and they
// must keep doing so: a visitor whose browser loads no tags must not have their
// booking reported by the server instead. Every country that a time zone here
// can belong to is in the country list. When one list changes, change the other.

/** The browser's time zone starts with one of these. */
export const CONSENT_TZ_PREFIXES = ['Europe/'] as const;
/** Places under the same rules whose time zone is not named "Europe/...". */
export const CONSENT_TZ_EXACT = [
  // Spain's and Portugal's islands, and Spain's two cities in Africa.
  'Atlantic/Canary',
  'Atlantic/Madeira',
  'Atlantic/Azores',
  'Africa/Ceuta',
  // Iceland, Svalbard, and the Faroe Islands (browsers report either spelling).
  'Atlantic/Reykjavik',
  'Arctic/Longyearbyen',
  'Atlantic/Faroe',
  'Atlantic/Faeroe',
  // Cyprus is in the EU, but its clocks are filed under Asia.
  'Asia/Nicosia',
  'Asia/Famagusta',
  // The parts of France overseas where EU law applies.
  'America/Guadeloupe',
  'America/Martinique',
  'America/Cayenne',
  'America/Marigot',
  'Indian/Reunion',
  'Indian/Mayotte',
] as const;
/** The same places on the server, by the visitor's country (two-letter code). */
export const CONSENT_COUNTRIES = [
  // The European Union.
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
  'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
  // Iceland, Liechtenstein, Norway.
  'IS', 'LI', 'NO',
  // The UK and Switzerland.
  'GB', 'CH',
  // Lands tied to the countries above that have a country code of their own:
  // Aland, the Faroe Islands, Svalbard, Gibraltar, Guernsey, the Isle of Man,
  // Jersey, and the parts of France overseas.
  'AX', 'FO', 'SJ', 'GI', 'GG', 'IM', 'JE',
  'GP', 'MQ', 'GF', 'RE', 'YT', 'MF',
  // The rest of Europe. The law there differs from country to country, but a
  // browser in any of them reports a "Europe/..." time zone and so loads no
  // tags. The server follows, so that the two never disagree.
  'AD', 'AL', 'BA', 'BY', 'MC', 'MD', 'ME', 'MK', 'RS', 'RU', 'SM', 'TR', 'UA', 'VA', 'XK',
] as const;

// ── Not people ──────────────────────────────────────────────────────────────

/**
 * Programs that fetch a page without being a browser: command-line tools, the
 * request libraries of the common programming languages, and testing tools.
 * Each begins its name for itself with one of these words ("curl/8.5.0",
 * "python-requests/2.31", "Go-http-client/2.0", "Java/17", plain "node").
 *
 * They are only looked for at the very start of the name, and only as a whole
 * word or with a number behind it ("python3-requests"), never as the start of
 * a longer word. Every browser people use, the ones inside the Instagram,
 * Facebook and TikTok apps too, starts its name with "Mozilla/" (a very old
 * Opera with "Opera/"), so a person's browser can never match here, whatever
 * words its name goes on to hold.
 *
 * Each entry is a piece of a pattern, so a dot is written "\\.".
 */
const NOT_A_BROWSER = [
  'curl',
  'libcurl',
  'pycurl',
  'wget',
  'httpie',
  'python',
  'aiohttp',
  'scrapy',
  'go-http-client',
  'node',
  'nodejs',
  'undici',
  'axios',
  'got',
  'deno',
  'bun',
  'okhttp',
  'dalvik',
  'java',
  'apache-httpclient',
  'libwww-perl',
  'lwp',
  'ruby',
  'faraday',
  'http\\.rb',
  'rest-client',
  'php',
  'guzzlehttp',
  'dart',
  'restsharp',
  'reqwest',
  'postmanruntime',
  'insomnia',
  'k6',
] as const;

/**
 * Words a robot puts anywhere in its name: "Googlebot", "HeadlessChrome".
 *
 * Two of them are not robots' words but are just as sure a sign. "PowerShell"
 * is Windows' command line, which calls itself "Mozilla/5.0 (...)
 * WindowsPowerShell/5.1". "CFNetwork" is the part of an iPhone or Mac app that
 * fetches an address with no page around it ("MyApp/1.0 CFNetwork/1410
 * Darwin/22.6"); Safari and the browsers inside apps never put it in theirs.
 */
const ROBOT_WORDS = ['crawl', 'spider', 'slurp', 'headless', 'phantomjs', 'lighthouse', 'preview', 'powershell', 'cfnetwork'] as const;

/**
 * "bot" anywhere in the name, unless it is the end of "cubot". Cubot makes
 * Android phones, and Chrome on one of them calls itself "... Android 11;
 * CUBOT KINGKONG 5 Pro ...": a person, whose booking must be reported like
 * anyone's. Every other name with "bot" in it still counts, "YouBot" too.
 *
 * Spelled out as two cases: "bot" at the very start or after anything but a
 * "u", or "ubot" at the very start or after anything but a "c". The short way
 * to write "not after cu" is one of the newer pattern features this file must
 * do without (see below).
 */
const BOT_WORD = '(?:^|[^u])bot|(?:^|[^c])ubot';

/**
 * Crawlers, uptime checks, test browsers, and programs that are no browser at
 * all. Their visits are never reported.
 *
 * Two kinds of match: a word a robot puts anywhere in its name, or a program's
 * own name at the start (the lists above). Written without the newer pattern
 * features, because this file also runs in visitors' browsers, and an old
 * phone refuses a whole page over one pattern it cannot read.
 *
 * A request that names no browser at all is decided in lib/request-shapes.ts
 * `isBotUserAgent`, not here.
 */
export const BOT_UA_RE = new RegExp(
  `${BOT_WORD}|${ROBOT_WORDS.join('|')}|^\\s*(?:${NOT_A_BROWSER.join('|')})(?![a-z])`,
  'i'
);
/**
 * Apps that open a link only to draw its preview card (a text message, a chat, a
 * social post). Not a person clicking, so a short link does not count them.
 */
export const LINK_PREVIEW_UA_RE =
  /facebookexternalhit|facebot|meta-external|twitterbot|slackbot|slack-imgproxy|linkedinbot|whatsapp\/|telegrambot|discordbot|pinterestbot|pinterest\/0\.|redditbot|skypeuripreview|snap url preview|embedly|iframely|vkshare|bitlybot|applebot|google-inspectiontool|googleimageproxy/i;

// ── Ids ─────────────────────────────────────────────────────────────────────

/** An event id made in the browser (lib/tracker.ts), e.g. "cart-3f2a...". */
export const EVENT_ID_RE = /^[a-z]+-[0-9a-z-]{8,60}$/i;
/** A booking's id: "booking-" and the random key its form made. */
export const BOOKING_EVENT_ID_RE = /^booking-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A SHA-256 hash in lower-case hex, the form Google and Meta take contact details in. */
export const HASH_RE = /^[0-9a-f]{64}$/;

// ── Our own records ─────────────────────────────────────────────────────────

/** How long the identifying parts of our own records are kept, in days. */
export const RETENTION = {
  /** Google and Meta browser ids and ad click ids on a saved booking, order or signup. */
  contextIdsDays: 100,
  /** The log of what was sent to Google and Meta. */
  sendsDays: 90,
  /** The old "[gclid: ...]" tag in a reservation's notes. */
  notesClickIdDays: 100,
} as const;

/** Every day and date range in a report is a showroom day. */
export const REPORT_TZ = 'America/Chicago';

// ── Clicks the site reports ─────────────────────────────────────────────────

/**
 * Our own phone numbers and mailboxes, and the short name each is reported
 * under. Phone numbers are digits only with the country code; mailboxes are
 * lower case. Anything else is reported as "other", and the number or address
 * itself is never sent.
 */
export const CONTACT_TARGETS: Readonly<Record<string, string>> = {
  '18448861640': 'showroom',
  '18443753376': 'main_line',
  'showroom@mybusby.com': 'showroom',
  'support@mybusby.com': 'support',
  'press@mybusby.com': 'press',
  'wholesale@mybusby.com': 'wholesale',
  'newsletter@mybusby.com': 'newsletter',
};

/**
 * Mailboxes a customer writes to. An email click on one of these is a "Contact"
 * for Meta, like every call and text. Press and wholesale mail is not a customer.
 */
export const META_CONTACT_TARGETS: ReadonlySet<string> = new Set(['showroom', 'support']);

/** Social sites the pages link to (host without "www."), and the name each is reported under. */
export const SOCIAL_HOSTS: Readonly<Record<string, string>> = {
  'facebook.com': 'facebook',
  'm.facebook.com': 'facebook',
  'fb.me': 'facebook',
  'instagram.com': 'instagram',
  'x.com': 'x',
  'twitter.com': 'x',
  'linkedin.com': 'linkedin',
  'tiktok.com': 'tiktok',
  'youtube.com': 'youtube',
  'youtu.be': 'youtube',
  'pinterest.com': 'pinterest',
  'threads.net': 'threads',
  'threads.com': 'threads',
  'yelp.com': 'yelp',
  'nextdoor.com': 'nextdoor',
};

/**
 * Event names Google Analytics collects by itself. Sending our own copy would
 * count the same thing twice, so the site refuses to.
 */
export const GA_RESERVED_EVENTS = [
  'page_view',
  'scroll',
  'click',
  'file_download',
  'form_start',
  'form_submit',
  'view_search_results',
  'session_start',
  'first_visit',
  'user_engagement',
] as const;

/**
 * The words used in tagged links (utm_source and utm_medium). The link builder
 * offers these and the channel rules (lib/channels.ts) read the same list, so a
 * link built here always lands in the channel the builder showed.
 */
export const UTM_VOCAB = {
  /**
   * Links in the emails and texts we send to people already on our list carry
   * this source. They never take credit from the ad that came first.
   */
  ownedSource: 'busby',
  // Advertising we pay for off the internet (a mailer to a zip code, a flyer,
  // a billboard, a TV or radio spot) is `print_ad`, not `busby`: it brings in
  // people who did not know us, so it is counted with "QR codes, mailers, TV"
  // by its medium and takes the credit like any other ad.
  sources: [
    { value: 'google', label: 'Google' },
    { value: 'facebook', label: 'Facebook' },
    { value: 'instagram', label: 'Instagram' },
    { value: 'bing', label: 'Microsoft (Bing)' },
    { value: 'tiktok', label: 'TikTok' },
    { value: 'youtube', label: 'YouTube' },
    { value: 'pinterest', label: 'Pinterest' },
    { value: 'nextdoor', label: 'Nextdoor' },
    { value: 'yelp', label: 'Yelp' },
    { value: 'partner', label: 'Partner or referral' },
    { value: 'showroom', label: 'In the showroom' },
    { value: 'print_ad', label: 'Paid print, mail, TV or radio' },
    { value: 'busby', label: 'Busby: emails and texts to our list' },
  ],
  mediums: [
    { value: 'cpc', label: 'Search ad' },
    { value: 'paid_social', label: 'Social ad' },
    { value: 'display', label: 'Banner ad' },
    { value: 'social', label: 'Social post (not an ad)' },
    { value: 'email', label: 'Email' },
    { value: 'sms', label: 'Text message' },
    { value: 'referral', label: 'Link on another site' },
    { value: 'qr', label: 'QR code' },
    { value: 'print', label: 'Print' },
    { value: 'direct_mail', label: 'Mailer' },
    { value: 'flyer', label: 'Flyer' },
    { value: 'billboard', label: 'Billboard' },
    { value: 'tv', label: 'TV' },
    { value: 'radio', label: 'Radio' },
    { value: 'in_store', label: 'In the showroom' },
    { value: 'event', label: 'Event' },
  ],
  /** Mediums that mean the visitor came from something off the internet. */
  offlineMediums: [
    'qr',
    'print',
    'mail',
    'direct_mail',
    'tv',
    'radio',
    'offline',
    'flyer',
    'billboard',
    'ooh',
    'in_store',
    'event',
  ],
} as const;

// ── Shapes shared by the browser and the server ─────────────────────────────

/**
 * The switches for one page load, worked out by the small script in the page
 * head before anything else runs (lib/head-snippet.ts).
 */
export interface BbState {
  /** This is mybusby.com, not a preview or a local run. */
  live: boolean;
  /** A staff browser. */
  internal: boolean;
  /** The browser sends Global Privacy Control. */
  gpc: boolean;
  /** The visitor is somewhere that requires a yes before ad tags load. */
  consentRegion: boolean;
  /** No Google or Meta tag loads and no event is sent to them. */
  optedOut: boolean;
  /** Google and Meta tags may load: live, not staff, not opted out. */
  tags: boolean;
}

/** Where a booking form sits, so reports can tell the forms apart. */
export type BookingSurface =
  | 'appointment'
  | 'home_popup'
  | 'home_quick_book'
  | 'book_a_fitting'
  | 'virtual_consultation'
  | `offer:${string}`;

/** Which form an email signup came from. */
export type SignupMethod = 'sleep_guide' | 'newsletter' | 'quiz_result';

/**
 * A customer's contact details as SHA-256 hashes, made on the server. `em`, `ph`,
 * `fn`, `ln` are in Meta's format; `gem` and `gph` are the email and phone in Google's.
 */
export interface UserMatch {
  em?: string;
  ph?: string;
  fn?: string;
  ln?: string;
  gem?: string;
  gph?: string;
}

/**
 * What a booking form leaves for the confirmation page (lib/handoff.ts), so that
 * page counts the booking once and only for the browser that made it.
 */
export interface BookingHandoff {
  /** The booking's event id, shared with Google and Meta. */
  eid: string;
  /** The server already told Google Analytics, so the browser must not. */
  leadSent: boolean;
  mode: 'in-person' | 'virtual';
  /** The offer page the booking was made on, if any. */
  offer?: string;
  /**
   * The visitor's own booking, already made from another form in the last 30
   * minutes (a reloaded page, another tab or device). It was counted when it
   * was made, so nothing is counted for this one. The same form sent twice is
   * not this: it gets its first answer again.
   */
  duplicate: boolean;
  match?: UserMatch;
  /** When the form wrote this, in milliseconds. Ignored after 30 minutes. */
  at: number;
}

declare global {
  interface Window {
    /** Set by the head script. Absent on the server and until that script has run. */
    __bb?: BbState;
    dataLayer?: unknown[];
  }
}
