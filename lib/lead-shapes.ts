// How the server reads one email signup: what the form sent, which ad tags to
// keep with it, whether the quiz result it names is a real one, and whether
// Meta is told about it.
//
// Kept apart from the route (app/api/subscribe/route.ts) and from the sender
// (lib/lead-events.ts) so tests can check every rule with plain values: no
// server, no database, no network. Pure functions: the same input always gives
// the same output.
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

/** The address to save, trimmed and lower case. Undefined when it is not an email address. */
export function signupEmail(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const email = value.trim().toLowerCase();
  return email && email.length <= MAX_EMAIL_LEN && isValidEmail(email) ? email : undefined;
}

// ── The ad tags saved with a signup ─────────────────────────────────────────

const MAX_TAG_LEN = 200;

/**
 * One ad tag, made safe to save: text only, with control characters taken out,
 * and no longer than 200 characters. Anything else is saved as nothing.
 */
export function cleanTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_TAG_LEN);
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

// The beds the quiz can recommend (lib/quiz-logic.ts). Written as a record of
// that file's own type, so a bed added to the quiz and not here stops the build.
const QUIZ_PRODUCTS: Record<RecommendedProduct, true> = {
  nod: true,
  slumber: true,
  dream: true,
  'studio-10': true,
  'studio-12': true,
  'studio-hybrid': true,
  'studio-hybrid-firm': true,
};

/** What the "your match" email says. Every word of it is ours. */
export interface QuizMatch {
  productSlug: string;
  productName: string;
  firmness: QuizFirmness;
  headline: string;
}

/**
 * The quiz result a signup names, checked and filled in from our own product
 * list. Undefined when it is not a result the quiz could have given.
 *
 * Only two things are read from the request: which bed and which firmness, and
 * each must be one of a short fixed list. The bed's name and the line under it
 * come from data/products.ts. The email used to carry a name and a headline
 * taken straight from the request, so anyone could have had Busby send a
 * message of their own wording to any address.
 *
 * Nothing here is saved or reported: the result is used for that one email.
 */
export function quizMatch(raw: unknown): QuizMatch | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { productSlug, firmness } = raw as { productSlug?: unknown; firmness?: unknown };
  if (typeof productSlug !== 'string' || typeof firmness !== 'string') return undefined;
  if (!Object.prototype.hasOwnProperty.call(QUIZ_PRODUCTS, productSlug)) return undefined;
  const level = QUIZ_FIRMNESS.find((f) => f === firmness);
  if (!level) return undefined;
  const product = getProductBySlug(productSlug);
  if (!product) return undefined;
  return {
    productSlug: product.slug,
    productName: product.name,
    firmness: level,
    // The product's own one-line description, as the shop shows it.
    headline: product.tagline,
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
