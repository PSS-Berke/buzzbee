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
// platform nobody listed) is filed under `OTHER_PLATFORM`. The report finds it
// by its campaign alone (`spendBook` in lib/marketing-report-math.ts).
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
}

export const AD_PLATFORMS = [
  { key: 'google', label: 'Google Ads', group: 'Paid Search', words: ['google', 'adwords'], sourceWords: ['gads'] },
  {
    key: 'meta',
    label: 'Meta',
    group: 'Paid Social',
    words: ['meta', 'facebook', 'instagram', 'fb', 'ig'],
    sourceWords: ['an', 'msg', 'messenger', 'th', 'threads'],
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

/** Spend that names none of the platforms above. */
export const OTHER_PLATFORM = 'other';

/** What a line of ad spend is filed under. */
export type SpendPlatform = AdPlatformKey | typeof OTHER_PLATFORM;

// Looked up in maps, never as a plain object's keys: "constructor" in a
// platform column must not find anything.
const BY_KEY = new Map<string, AdPlatform>(AD_PLATFORMS.map((p) => [p.key, p]));
const BY_FILE_WORD = new Map<string, AdPlatformKey>();
const BY_SOURCE_WORD = new Map<string, AdPlatformKey>();
for (const platform of AD_PLATFORMS) {
  for (const word of platform.words) {
    BY_FILE_WORD.set(word, platform.key);
    BY_SOURCE_WORD.set(word, platform.key);
  }
  for (const word of 'sourceWords' in platform ? platform.sourceWords : []) BY_SOURCE_WORD.set(word, platform.key);
}

/** The platform a word names in a spend file. `word` is lower case. */
export function platformOfFileWord(word: string): AdPlatformKey | undefined {
  return BY_FILE_WORD.get(word);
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
 * The names a platform's spend can be filed under, its own first: "google" is
 * looked for under "google" and then "youtube", "tiktok" under "tiktok" alone.
 */
export function spendNames(platform: AdPlatformKey): string[] {
  const boughtIn = BY_KEY.get(platform)?.boughtIn;
  const sellsFor = [...BY_KEY.values()].filter((p) => p.boughtIn === platform).map((p) => p.key);
  return [platform, ...(boughtIn ? [boughtIn] : []), ...sellsFor];
}

/** How a platform is shown on screen. A name that is not on the list is shown as it is. */
export function adPlatformLabel(platform: string): string {
  if (platform === OTHER_PLATFORM) return 'Other';
  return BY_KEY.get(platform)?.label ?? platform;
}

/** The channel a platform's ads usually land in. Spend filed under no platform is "Paid Other" until a visit says otherwise. */
export function usualGroup(platform: string): ChannelGroup {
  return BY_KEY.get(platform)?.group ?? 'Paid Other';
}
