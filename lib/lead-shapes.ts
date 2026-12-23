// How the server reads one email signup: what the form sent, which ad tags to
// keep with it, whether the quiz result it names is a real one, and whether
// Meta is told about it.
//
// Kept apart from the steps of a signup (lib/signup-steps.ts), the route that
// runs them (app/api/subscribe/route.ts) and the sender (lib/lead-events.ts),
// so tests can check every rule with plain values: no server, no database, no
// network. Pure functions: the same input always gives the same output.
//
// Not for the browser: this file loads the product list and the hashing code.
// What a form needs is in lib/signup-shapes.ts.

import { getProductBySlug } from '../data/products';
import type { Touch } from './attribution';
import { metaContact } from './order-events';
// Types only, so nothing from the quiz's screens or the server-only modules is loaded here.
import type { RecommendedProduct } from './quiz-logic';
import type { RequestContext } from './request-context';
import type { MetaEventInput } from './server-event-shapes';
import { isValidEmail } from './submissions';
import type { SignupMethod } from './tracking-config';

// ── What the form sent ──────────────────────────────────────────────────────

/** The body of a signup request. It comes from the visitor's browser, so nothing in it is trusted. */
export interface SignupBody {
  email?: unknown;
  source?: unknown;
  /** Present only when the signup came from the end of the quiz. */
  quiz?: unknown;
  utm_source?: unknown;
  utm_medium?: unknown;
  utm_campaign?: unknown;
  /** Where the visitor came from (lib/attribution.ts `readAttribution`). */
  attribution?: unknown;
  /** `true` when the page treated the visitor as opted out (lib/privacy.ts `optOutNote`). */
  optedOut?: unknown;
  /** The hidden box only a robot fills in. */
  bb_check?: unknown;
}

/**
 * True when the hidden box was filled in. People never see it, so whoever
 * ticked it is a robot.
 */
export function honeypotTripped(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  return value !== undefined && value !== null && value !== false;
}

/** No real address is longer than this. */
const MAX_EMAIL_LEN = 254;

// Two kinds of character that have no place in a value we save:
// - control characters: the invisible ones below a space. The database refuses
//   the first of them outright, so a signup holding it used to end in
//   "Something on our end". The rest only garble a report or a log line;
// - half of a character that takes two halves to write (an emoji, say), left
//   without its other half. The database refuses that too. The `u` at the end
//   of that pattern makes a whole pair count as one character, so only a lone
//   half matches.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;
const HALF_CHARACTERS = /[\uD800-\uDFFF]/gu;

/** True when the text holds one of them. */
function unsavable(text: string): boolean {
  // `search`, not `test`: these patterns are shared, and `test` would remember where it stopped.
  return text.search(CONTROL_CHARACTERS) !== -1 || text.search(HALF_CHARACTERS) !== -1;
}

/**
 * The address to save, trimmed and lower case. Undefined when it is not an
 * email address. One holding a character from the list above is not an address
 * either: no person types one, and it is turned away here, politely, instead
 * of failing at the save.
 */
export function signupEmail(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const email = value.trim().toLowerCase();
  if (!email || email.length > MAX_EMAIL_LEN || unsavable(email)) return undefined;
  return isValidEmail(email) ? email : undefined;
}

// ── The ad tags saved with a signup ─────────────────────────────────────────

const MAX_TAG_LEN = 200;

/**
 * One ad tag, made safe to save: text only, with the characters listed above
 * taken out, and no longer than 200 characters. Anything else is saved as
 * nothing.
 *
 * The cut at 200 can land in the middle of an emoji and leave half of it at
 * the end. That half is dropped as well, so a long campaign name with an emoji
 * in the wrong place is saved one character shorter and the signup goes through.
 */
export function cleanTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value
    .replace(CONTROL_CHARACTERS, '')
    .replace(HALF_CHARACTERS, '')
    .trim()
    .slice(0, MAX_TAG_LEN)
    .replace(HALF_CHARACTERS, '')
    .trimEnd();
  return text || null;
}

export interface SignupTags {
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
}

/**
 * The three ad tags kept on a `subscribes` row.
 *
 * A form on the page the visitor landed on reads them from that page's address
 * and sends them. Two pages later the address no longer has them, and a form
 * there used to save nothing. So when the form sent none, they are taken from
 * the arrival the signup is credited to (the latest ad or link that brought the
 * visitor). The two are never mixed: half of one link and half of another would
 * describe a link that does not exist.
 */
export function signupTags(
  body: Pick<SignupBody, 'utm_source' | 'utm_medium' | 'utm_campaign'>,
  credited?: Touch
): SignupTags {
  const sent: SignupTags = {
    utm_source: cleanTag(body.utm_source),
    utm_medium: cleanTag(body.utm_medium),
    utm_campaign: cleanTag(body.utm_campaign),
  };
  if (sent.utm_source || sent.utm_medium || sent.utm_campaign) return sent;
  return {
    utm_source: cleanTag(credited?.utm_source),
    utm_medium: cleanTag(credited?.utm_medium),
    utm_campaign: cleanTag(credited?.utm_campaign),
  };
}

// ── The quiz result behind a signup ─────────────────────────────────────────

/** The three answers the quiz can give for firmness. */
export const QUIZ_FIRMNESS = ['Soft', 'Medium', 'Firm'] as const;

export type QuizFirmness = (typeof QUIZ_FIRMNESS)[number];

// The beds the quiz can recommend, each with the line its result screen shows
// above the bed's name (lib/quiz-logic.ts `getResultMessaging`). The email
// carries the same line, so what arrives in the inbox reads like the screen the
// visitor just saw.
//
// The quiz keeps these lines to itself, so they are written out a second time
// here. Two things keep the copies honest: this is a record of the quiz's own
// type, so a bed added to the quiz and not here stops the build, and
// tests/tracking-signup.spec.ts takes the quiz through every set of answers and
// fails if a screen and its email ever say different things.
const QUIZ_HEADLINES: Record<RecommendedProduct, string> = {
  nod: 'Simple Comfort, Exceptional Value',
  slumber: 'Relief and Recovery While You Sleep',
  dream: 'Cool, Comfortable Sleep Awaits',
  'studio-10': 'Clean Design, Smart Value',
  'studio-12': 'Undisturbed Sleep by Design',
  'studio-hybrid': 'Balanced Hybrid Comfort',
  'studio-hybrid-firm': 'Firm Support, Hybrid Performance',
};

function isQuizProduct(slug: string): slug is RecommendedProduct {
  // `hasOwnProperty`, so a name every object has ("constructor") is not a bed.
  return Object.prototype.hasOwnProperty.call(QUIZ_HEADLINES, slug);
}

/** What the "your match" email says. Every word of it is ours. */
export interface QuizMatch {
  productSlug: string;
  productName: string;
  firmness: QuizFirmness;
  headline: string;
}

/**
 * The quiz result a signup names, checked and filled in from our own words.
 * Undefined when it is not a result the quiz could have given.
 *
 * Only two things are read from the request: which bed and which firmness, and
 * each must be one of a short fixed list. The bed's name comes from
 * data/products.ts and the line under it from the list above. The email used
 * to carry a name and a headline taken straight from the request, so anyone
 * could have had Busby send a message of their own wording to any address.
 *
 * Nothing here is saved or reported: the result is used for that one email.
 */
export function quizMatch(raw: unknown): QuizMatch | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { productSlug, firmness } = raw as { productSlug?: unknown; firmness?: unknown };
  if (typeof productSlug !== 'string' || typeof firmness !== 'string') return undefined;
  if (!isQuizProduct(productSlug)) return undefined;
  const level = QUIZ_FIRMNESS.find((f) => f === firmness);
  if (!level) return undefined;
  const product = getProductBySlug(productSlug);
  if (!product) return undefined;
  return {
    productSlug: product.slug,
    productName: product.name,
    firmness: level,
    headline: QUIZ_HEADLINES[productSlug],
  };
}

// ── Telling Meta about a signup ─────────────────────────────────────────────

/** The id of a signup's "Lead" event: Meta drops a second event with the same id, and so does our log of sends. */
export function leadRef(subscribeId: number): string {
  return `signup-${subscribeId}`;
}

export type LeadDecision =
  | { action: 'send' }
  /** Would have been sent, but for the visitor. `reason` is one word for the log of sends. */
  | { action: 'skip'; reason: 'opted_out' | 'internal' | 'bot' | 'cross_site' }
  /** Nothing to send and nothing to write down. */
  | { action: 'none' };

/**
 * Should Meta be told about this signup?
 *
 * Nothing at all happens unless the owner switched it on (TRACK_SIGNUP_LEADS=on),
 * Meta's server password is set, and this is the live site. A quiz signup is
 * never reported: it follows a quiz about how the visitor sleeps, and "No
 * newsletter, no drip" is what that form promises. A signup that came from none
 * of our forms has no method and is not reported either.
 *
 * Past those, a signup is sent only for a visitor who may be tracked and only
 * when the request came from one of our own pages. The others are written down
 * as skipped, with the reason, so the health page can tell "not sent on
 * purpose" from "failed".
 */
export function leadDecision(o: {
  /** TRACK_SIGNUP_LEADS is "on". */
  switchedOn: boolean;
  /** Meta's server password is set (lib/meta-server.ts `metaConfigured`). */
  metaReady: boolean;
  method: SignupMethod | undefined;
  ctx: Pick<RequestContext, 'live' | 'optedOut' | 'internal' | 'bot' | 'sameOrigin' | 'sendable'>;
}): LeadDecision {
  if (!o.switchedOn || !o.metaReady) return { action: 'none' };
  if (!o.method || o.method === 'quiz_result') return { action: 'none' };
  if (!o.ctx.live) return { action: 'none' };
  if (o.ctx.optedOut) return { action: 'skip', reason: 'opted_out' };
  if (o.ctx.internal) return { action: 'skip', reason: 'internal' };
  if (o.ctx.bot) return { action: 'skip', reason: 'bot' };
  if (!o.ctx.sameOrigin) return { action: 'skip', reason: 'cross_site' };
  // The one question every sender asks. The lines above only name the reason.
  return o.ctx.sendable ? { action: 'send' } : { action: 'none' };
}

/**
 * The "Lead" event for one new signup, as lib/meta-server.ts `sendMeta` takes
 * it. The email goes as a hash, never as typed. The only other word in it is
 * which form the signup came from.
 */
export function leadEvent(o: {
  id: number;
  email: string;
  method: SignupMethod;
  ctx: Pick<RequestContext, 'pageUrl' | 'meta'>;
}): MetaEventInput {
  return {
    name: 'Lead',
    eventId: leadRef(o.id),
    sourceUrl: o.ctx.pageUrl,
    visitor: o.ctx.meta,
    contact: metaContact({ email: o.email }),
    customData: { content_name: o.method },
  };
}
