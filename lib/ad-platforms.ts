// The ad platforms this site knows by name. One list, read by two files:
//
// - the ad spend import (lib/link-shapes.ts `spendPlatform`) files every row of
//   a spend file under one of these names, and
// - the marketing overview (lib/marketing-report-math.ts) looks a visit's
//   campaign up under the same name.
//
// While each kept a list of its own the two drifted apart. The import knew
// Google, Meta and Microsoft and saved everything else as "other"; the report
// looked TikTok's spend up under "tiktok". The money and the bookings it paid
// for then sat on two different rows, and no cost per booking could be shown.
//
// Spend that names none of these (a mailer, a billboard, a radio spot, a
// platform nobody listed) is filed under "other" with the name it was given:
// "Valpak" is `other:valpak`. The report finds it by its campaign
// (`spendBook` in lib/marketing-report-math.ts). The name is kept because one
// campaign often has several such bills. All filed as plain "other", a mailer
// and a radio spot for the same sale on the same day were one row, and the
// second import wrote over the cost of the first without a word.
//
// YouTube has a name of its own although its ads are bought in Google Ads. Their
// cost can arrive either way: inside Google's own export, or typed into a list
// under "YouTube". And the click carries Google's click id. So a YouTube visit's
// campaign is looked for under both names, and so is a Google visit's
// (`boughtIn`, `spendNames`). Filed under one name only, the spend and the
// bookings would miss each other again.

// A type only, so nothing of lib/channels.ts is loaded with this file.
import type { ChannelGroup } from './channels';

interface AdPlatform {
  /** The name spend is saved under (`ad_spend.platform`) and looked up by. */
  key: string;
  /** How it is shown on screen. */
  label: string;
  /** Where its ads usually land, for spend no tracked visit can place. */
  group: ChannelGroup;
  /** The platform its ads are bought in, when that is another one on the list. */
  boughtIn?: string;
  /** The words that name it, in a spend file's platform column and in a link's source. Lower case. */
  words: readonly string[];
  /**
   * Words that name it in a link's source only. Meta's ad links write "an",
   * "msg" and "th" there for where an ad ran. In a spend file those would be
   * taken out of ordinary words, so the import does not read them.
   */
  sourceWords?: readonly string[];
  /**
   * Words that name it in a link's source, and in a spend file only when the
   * cell says nothing else. "Threads" and "Threads Ads" are Meta's. "Golden
   * Threads Embroidery" is a shop, and "City Messenger" a local paper: filed
   * as Meta's, their bills were added to Meta's cost and moved the day its
   * spend is known for.
   */
  aloneWords?: readonly string[];
}

export const AD_PLATFORMS = [
  { key: 'google', label: 'Google Ads', group: 'Paid Search', words: ['google', 'adwords'], sourceWords: ['gads'] },
  {
    key: 'meta',
    label: 'Meta',
    group: 'Paid Social',
    words: ['meta', 'facebook', 'instagram', 'fb', 'ig'],
    sourceWords: ['an', 'msg', 'th'],
    aloneWords: ['messenger', 'threads'],
  },
  { key: 'microsoft', label: 'Microsoft Ads', group: 'Paid Search', words: ['microsoft', 'bing', 'msn'] },
  { key: 'tiktok', label: 'TikTok', group: 'Paid Social', words: ['tiktok'] },
  { key: 'x', label: 'X', group: 'Paid Social', words: ['x', 'twitter'] },
  { key: 'linkedin', label: 'LinkedIn', group: 'Paid Social', words: ['linkedin'] },
  { key: 'pinterest', label: 'Pinterest', group: 'Paid Social', words: ['pinterest'] },
  { key: 'snapchat', label: 'Snapchat', group: 'Paid Social', words: ['snapchat', 'snap'] },
  { key: 'reddit', label: 'Reddit', group: 'Paid Social', words: ['reddit'] },
  { key: 'nextdoor', label: 'Nextdoor', group: 'Paid Social', words: ['nextdoor'] },
  { key: 'yelp', label: 'Yelp', group: 'Paid Social', words: ['yelp'] },
  { key: 'youtube', label: 'YouTube', group: 'Paid Social', words: ['youtube'], boughtIn: 'google' },
] as const satisfies readonly AdPlatform[];

export type AdPlatformKey = (typeof AD_PLATFORMS)[number]['key'];

/** Spend that names none of the platforms above. On its own when the line gave no name at all, else followed by the name (`otherPlatform`). */
export const OTHER_PLATFORM = 'other';

/** What a line of ad spend is filed under: a platform on the list, "other", or "other:" and the name it was given. */
export type SpendPlatform = AdPlatformKey | typeof OTHER_PLATFORM | `${typeof OTHER_PLATFORM}:${string}`;

/**
 * How far apart the days with spend are when it is billed by hand. A platform's
 * file has a line for nearly every day, so two days with spend that are closer
 * together than this are taken from a file. A line with none that close is a
 * bill somebody typed in.
 */
export const BILLS_APART_DAYS = 7;

/** The longest name kept behind "other:". */
const OTHER_NAME_MAX = 100;

// Looked up in maps, never as a plain object's keys: "constructor" in a
// platform column must not find anything.
const BY_KEY = new Map<string, AdPlatform>(AD_PLATFORMS.map((p) => [p.key, p]));
const BY_FILE_WORD = new Map<string, AdPlatformKey>();
const BY_LONE_FILE_WORD = new Map<string, AdPlatformKey>();
const BY_SOURCE_WORD = new Map<string, AdPlatformKey>();
for (const platform of AD_PLATFORMS) {
  for (const word of platform.words) {
    BY_FILE_WORD.set(word, platform.key);
    BY_SOURCE_WORD.set(word, platform.key);
  }
  for (const word of 'sourceWords' in platform ? platform.sourceWords : []) BY_SOURCE_WORD.set(word, platform.key);
  for (const word of 'aloneWords' in platform ? platform.aloneWords : []) {
    BY_LONE_FILE_WORD.set(word, platform.key);
    BY_SOURCE_WORD.set(word, platform.key);
  }
}

/** The platform a word names in a spend file. `word` is lower case. */
export function platformOfFileWord(word: string): AdPlatformKey | undefined {
  return BY_FILE_WORD.get(word);
}

/** The platform a word names in a spend file when it is all the cell says ("threads"). `word` is lower case. */
export function platformOfLoneFileWord(word: string): AdPlatformKey | undefined {
  return BY_LONE_FILE_WORD.get(word);
}

/** The platform a word names in a link's source ("ig", "adwords", "an"). `word` is lower case. */
export function platformOfSourceWord(word: string): AdPlatformKey | undefined {
  return BY_SOURCE_WORD.get(word);
}

/** True for one of the names on the list above. */
export function isAdPlatform(name: string | null | undefined): name is AdPlatformKey {
  return typeof name === 'string' && BY_KEY.has(name);
}

/**
 * A name as plain words, to compare two that were written differently: lower
 * case, with one space where anything else stood. "Direct-Mail" and
 * "direct_mail" are both "direct mail".
 */
export function plainWords(name: string | null | undefined): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * What spend for a name that is not on the list is filed under: "Valpak" and
 * "VALPAK " are both `other:valpak`. A cell that says no more than "Other", or
 * holds no word at all, is plain `other`. A name that is already filed this way
 * comes back as it is.
 */
export function otherPlatform(name: string | null | undefined): SpendPlatform {
  const words = plainWords(name)
    .replace(/^other(?: |$)/, '')
    .slice(0, OTHER_NAME_MAX)
    .trim();
  return words ? `${OTHER_PLATFORM}:${words}` : OTHER_PLATFORM;
}

/** True for spend filed under "other", with a name behind it or without. */
export function isOtherPlatform(platform: string): boolean {
  return platform === OTHER_PLATFORM || platform.startsWith(`${OTHER_PLATFORM}:`);
}

/**
 * Does what the spend is filed under say this word? `other:valpak mailer` says
 * "Valpak" and "mailer". Whole words only: it does not say "mail".
 */
export function otherPlatformSays(platform: string, word: string | null | undefined): boolean {
  const wanted = plainWords(word);
  return wanted !== '' && isOtherPlatform(platform) && ` ${platform.slice(OTHER_PLATFORM.length + 1)} `.includes(` ${wanted} `);
}

/**
 * The names a platform's spend can be filed under, its own first: "google" is
 * looked for under "google" and then "youtube", "tiktok" under "tiktok" alone.
 */
export function spendNames(platform: AdPlatformKey): string[] {
  const boughtIn = BY_KEY.get(platform)?.boughtIn;
  const sellsFor = [...BY_KEY.values()].filter((p) => p.boughtIn === platform).map((p) => p.key);
  return [platform, ...(boughtIn ? [boughtIn] : []), ...sellsFor];
}

/**
 * How a platform is shown on screen. `other:local radio` is shown as "Local
 * Radio", and a word without a vowel, which is a short form, in capitals
 * ("TV"). A name that is not on the list and not filed under "other" is shown
 * as it is.
 */
export function adPlatformLabel(platform: string): string {
  if (platform === OTHER_PLATFORM) return 'Other';
  if (isOtherPlatform(platform)) {
    return platform
      .slice(OTHER_PLATFORM.length + 1)
      .split(' ')
      .map((word) => (/[aeiouy]/.test(word) ? word.charAt(0).toUpperCase() + word.slice(1) : word.toUpperCase()))
      .join(' ');
  }
  return BY_KEY.get(platform)?.label ?? platform;
}

/** The channel a platform's ads usually land in. Spend filed under no platform is "Paid Other" until a visit says otherwise. */
export function usualGroup(platform: string): ChannelGroup {
  return BY_KEY.get(platform)?.group ?? 'Paid Other';
}
