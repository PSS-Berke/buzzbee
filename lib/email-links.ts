import { LIVE_HOST_RE, UTM_VOCAB } from './tracking-config';

/**
 * Tags the links in our own emails, so a visit that starts from an email says so:
 *
 *   https://mybusby.com/appointment
 *     -> https://mybusby.com/appointment?utm_source=busby&utm_medium=email&utm_campaign=sleep_guide
 *
 * Without the tags a click from an email arrives with no source at all and is
 * filed as "direct". With them it shows up as our own email. Because the source
 * is "busby", it joins the visitor's path but never takes the credit from the ad
 * that first brought them (lib/attribution.ts).
 *
 * Every link to the site in a customer email goes through `emailLink`
 * (lib/email-templates.ts), and tests/tracking-policy.spec.ts reads every
 * rendered email to make sure none was missed.
 */

/** Which email a link sits in, sent as utm_campaign. One short fixed name per email. */
export const EMAIL_CAMPAIGNS = {
  /** The welcome email that carries the sleep guide. */
  sleepGuide: 'sleep_guide',
  /**
   * The email with a quiz taker's result. Its name says nothing about the quiz
   * on purpose: the link opens the bed the quiz picked, and a campaign called
   * "quiz" next to that page would put what the quiz recommended into every
   * report that shows the visit.
   */
  quizMatch: 'email',
} as const;

export type EmailCampaign = (typeof EMAIL_CAMPAIGNS)[keyof typeof EMAIL_CAMPAIGNS];

/** The three tags this helper owns. A link never ends up with two of any of them. */
const OUR_TAGS: ReadonlySet<string> = new Set(['utm_source', 'utm_medium', 'utm_campaign']);

/** True for mybusby.com, and for the address this copy of the site runs at (a preview links to itself). */
function isSiteHost(host: string): boolean {
  if (LIVE_HOST_RE.test(host)) return true;
  const own = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!own) return false;
  try {
    return new URL(own).hostname.toLowerCase() === host;
  } catch {
    return false;
  }
}

function tagName(pair: string): string {
  const name = pair.split('=')[0];
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * The same link with the three email tags on it.
 *
 * - Only a link to our own site is changed. A map, a video call, a phone number
 *   or anything that is not an address comes back exactly as given.
 * - What the link already carries is kept as written: its other parameters, in
 *   their order, and the part after "#".
 * - Tagging a tagged link changes nothing, and tags it already had under these
 *   three names are replaced, so there is always exactly one of each.
 */
export function emailLink(url: string, campaign: EmailCampaign): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return url;
  if (!isSiteHost(parsed.hostname.toLowerCase())) return url;

  // Worked on as text, not through URL: that would rewrite the parameters
  // already there ("%20" into "+", and so on), and they must arrive untouched.
  const hashAt = url.indexOf('#');
  const hash = hashAt === -1 ? '' : url.slice(hashAt);
  const beforeHash = hashAt === -1 ? url : url.slice(0, hashAt);
  const queryAt = beforeHash.indexOf('?');
  const base = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
  const kept = (queryAt === -1 ? '' : beforeHash.slice(queryAt + 1))
    .split('&')
    .filter((pair) => pair !== '' && !OUR_TAGS.has(tagName(pair)));

  const tags = [
    `utm_source=${UTM_VOCAB.ownedSource}`,
    'utm_medium=email',
    `utm_campaign=${encodeURIComponent(campaign)}`,
  ];
  return `${base}?${[...kept, ...tags].join('&')}${hash}`;
}
