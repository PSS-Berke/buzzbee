// The steps of one email signup, in order: turn a robot away, check the
// address, save it, send the email that form promised (the quiz's at most
// three times a day to one inbox), and say what happened.
// Then, once the customer has their answer, save where they came from and tell
// Meta if that is switched on.
//
// app/api/subscribe/route.ts is the door the forms use; it hands these steps
// the live database, the email sender and Meta's sender. lib/lead-events.ts
// does the same for the report to Meta. The steps live here, with all of those
// passed in, so tests/tracking-signup.spec.ts can run a whole signup (new,
// repeated, from the quiz, posted without JavaScript) against a real database:
// no server, and nothing sent to anyone.
//
// The rules each step applies are in lib/lead-shapes.ts and lib/signup-shapes.ts.

import {
  honeypotTripped,
  leadDecision,
  leadEvent,
  leadRef,
  quizMatch,
  signupEmail,
  signupTags,
  type QuizMatch,
  type SignupBody,
  type SignupTags,
} from './lead-shapes';
// Types only, so nothing from the server-only modules is loaded here.
import type { RequestContext } from './request-context';
import type { SendKey, SendOutcome, SendResult } from './send-once';
import type { MetaEventInput } from './server-event-shapes';
import { signupMethod, signupSource, type SignupSource } from './signup-shapes';
import { canonicalizeEmail } from './submissions';
import type { SignupMethod } from './tracking-config';

const TAG = '[subscribe]';

// ── Saving a signup ─────────────────────────────────────────────────────────

/** A signup just saved for the first time: what is kept and reported about it afterwards. */
export interface NewSignup {
  ctx: RequestContext;
  /** The new `subscribes` row. */
  id: number;
  email: string;
  /** Which form it came from. Undefined for a source that is none of our forms. */
  method: SignupMethod | undefined;
}

/** Everything outside this file that a signup touches. The route passes the real ones, a test its own. */
export interface SignupSteps {
  /** May this visitor post again yet? (lib/rate-limit.ts) */
  rateLimit(): Promise<{ allowed: boolean; resetSec: number }>;
  /** Who sent the request and where they came from (lib/request-context.ts `requestContext`). */
  context(body: SignupBody): RequestContext;
  /** Save the signup. `inserted` is false when this address already signed up through this form (lib/db.ts). */
  insert(row: { email: string; source: SignupSource | 'unknown' } & SignupTags): Promise<{ inserted: boolean; id: number | null }>;
  /** True the first time ever for this inbox, false every time after (lib/db.ts). */
  claimWelcome(emailCanonical: string): Promise<boolean>;
  /**
   * May this inbox be sent one more "your match" email today? Counts the
   * asking, so ask only when one is about to be sent (lib/rate-limit.ts `quizEmail`).
   */
  quizEmailAllowed(emailCanonical: string): Promise<boolean>;
  /** The "your match" email for a quiz signup (lib/email.ts). */
  sendQuizMatch(match: { email: string } & QuizMatch): Promise<void>;
  /** The sleep guide email (lib/email.ts). */
  sendGuide(email: string): Promise<void>;
  /** Run `work` once the customer has their answer (Next's `after`). */
  later(work: () => Promise<void>): void;
  /** Save where the signup came from, next to it (lib/marketing-db.ts `recordContext`). */
  saveContext(kind: 'signup', ref: string, ctx: RequestContext): Promise<unknown>;
  /** Tell Meta, if it may be told (lib/lead-events.ts `reportSignup`). */
  report(signup: NewSignup): Promise<void>;
}

/** What the visitor is told. The route turns it into the response. */
export type SignupAnswer =
  /** Saved. `inserted` is true only the first time an address signs up through a form. */
  | { kind: 'json'; status: 200; body: { ok: true; inserted: boolean } }
  | { kind: 'json'; status: 400 | 429 | 500; body: { ok: false; error: string }; retryAfterSec?: number }
  /** For a form posted without JavaScript: on to the thank-you page, with these in its address. */
  | { kind: 'thanks'; params: { error?: 'rate' | 'email' | 'server'; source?: string } };

const done = (inserted: boolean): SignupAnswer => ({ kind: 'json', status: 200, body: { ok: true, inserted } });
const refused = (status: 400 | 429 | 500, error: string, retryAfterSec?: number): SignupAnswer => ({
  kind: 'json',
  status,
  body: { ok: false, error },
  ...(retryAfterSec === undefined ? {} : { retryAfterSec }),
});
const thanks = (params: { error?: 'rate' | 'email' | 'server'; source?: string } = {}): SignupAnswer => ({ kind: 'thanks', params });

/** Who sent this request. Undefined if it cannot be read: a signup must not fail over it. */
function readContext(steps: SignupSteps, body: SignupBody): RequestContext | undefined {
  try {
    return steps.context(body);
  } catch (err) {
    console.error(`${TAG} could not read the request context`, err instanceof Error ? err.name : 'error');
    return undefined;
  }
}

/**
 * May one more "your match" email go to this inbox today? Never throws.
 *
 * Why there is a limit: that email is sent each time it is asked for, and the
 * form takes any address. Without one, a stranger could have the site write to
 * somebody else's inbox over and over, from the same sending name that carries
 * booking confirmations. Three a day covers anyone retaking the quiz.
 *
 * The inbox is counted in its canonical form, so the same Gmail inbox written
 * with dots or a plus tag is one inbox, as for the guide. A count that cannot
 * be read lets the email through, like every other limit on the site
 * (lib/rate-limit.ts): the signup has just been saved, so the database is up.
 */
async function mayEmailMatch(steps: SignupSteps, email: string): Promise<boolean> {
  try {
    return await steps.quizEmailAllowed(canonicalizeEmail(email));
  } catch (err) {
    // Only the kind of failure: the details could hold the customer's address.
    console.error(`${TAG} quiz match email limit not checked`, err instanceof Error ? err.name : 'error');
    return true;
  }
}

/**
 * What happens to a new signup after the customer has their answer. Never throws.
 *
 * The two jobs run side by side and each is seen through to its end: one that
 * fails does not cut the other short.
 */
async function afterSignup(steps: SignupSteps, signup: NewSignup): Promise<void> {
  const jobs = await Promise.allSettled([
    (async () => steps.saveContext('signup', String(signup.id), signup.ctx))(),
    (async () => steps.report(signup))(),
  ]);
  for (const job of jobs) {
    if (job.status === 'fulfilled') continue;
    // Only the kind of failure: the details could hold the customer's address.
    console.error(`${TAG} signup tracking failed`, job.reason instanceof Error ? job.reason.name : 'error');
  }
}

/**
 * One signup, from what the form sent to what the visitor is told.
 *
 * `body` is undefined when the request could not be read at all. `formPost` is
 * true for a form posted without JavaScript, which is answered by sending the
 * browser on to the thank-you page.
 *
 * `inserted` in the answer is true only the first time an address signs up
 * through a form, and that is the only time anything is counted: the browser's
 * `sign_up`, the saved origin, the report to Meta. A repeat, and a robot caught
 * by the hidden box, are told the same thank-you and count nothing.
 */
export async function signupWith(
  steps: SignupSteps,
  request: { body: SignupBody | undefined; formPost: boolean }
): Promise<SignupAnswer> {
  const { body, formPost } = request;

  // Honeypot: a robot filled the hidden field. Pretend success, do nothing.
  // `inserted: false` so the page counts no signup for it.
  if (honeypotTripped(body?.bb_check)) return formPost ? thanks() : done(false);

  const limit = await steps.rateLimit();
  if (!limit.allowed) {
    if (formPost) return thanks({ error: 'rate' });
    return refused(429, 'Too many requests. Please wait a bit and try again.', limit.resetSec);
  }

  const email = signupEmail(body?.email);
  if (!body || !email) {
    return formPost ? thanks({ error: 'email' }) : refused(400, 'Please enter a valid email address.');
  }

  // One of our three forms, or "unknown". Never the text that was sent.
  const source = signupSource(body.source);

  // Decided before the insert, because it changes whether we consume this
  // inbox's once-ever guide welcome. Only the quiz form can ask for a match,
  // and only for a bed and a firmness the quiz could have given. Anything else
  // is an ordinary signup.
  const quiz = source === 'quiz-result' ? quizMatch(body.quiz) : undefined;

  const ctx = readContext(steps, body);
  const tags = signupTags(body, ctx?.credited);

  let inserted = false;
  let shouldWelcome = false;
  try {
    const saved = await steps.insert({ email, source, ...tags });
    inserted = saved.inserted;

    // Where this signup came from, saved next to it, and the report to Meta if
    // that is switched on. Both wait until the customer has their answer, and
    // only a new signup has either: a repeat was saved and counted the first time.
    if (saved.inserted && saved.id !== null && ctx) {
      const signup: NewSignup = { ctx, id: saved.id, email, method: signupMethod(source) };
      try {
        steps.later(() => afterSignup(steps, signup));
      } catch (err) {
        // The signup is saved. Failing to line up its tracking must not undo that.
        console.error(`${TAG} signup tracking not started`, err instanceof Error ? err.name : 'error');
      }
    }

    // Atomically claim the once-ever welcome for this inbox (canonical form, so
    // source rotation and gmail aliases can't re-trigger it). Race-proof: only
    // the first caller for a brand-new address gets `true`.
    // Skipped for quiz signups: they get their match instead of the guide, so
    // burning the claim here would silently deny them the guide later.
    if (!quiz) shouldWelcome = await steps.claimWelcome(canonicalizeEmail(email));
  } catch (err) {
    console.error(`${TAG} db insert failed`, err);
    return formPost ? thanks({ error: 'server' }) : refused(500, 'Something on our end. Try again in a moment.');
  }

  // A quiz signup gets the thing it was promised, their match, not the generic
  // guide. It is NOT gated on `shouldWelcome`: someone who took the quiz twice
  // asked for their result twice. The once-ever guide welcome is deliberately
  // left unclaimed here, so a quiz taker can still request the guide later and
  // actually receive it.
  //
  // It IS held to three a day for one inbox (`mayEmailMatch`). Past that the
  // signup is saved and answered exactly as below; only the email is left out.
  if (quiz) {
    if (await mayEmailMatch(steps, email)) {
      await steps.sendQuizMatch({ email, ...quiz }).catch((err) => console.error(`${TAG} quiz match email failed`, err));
    } else {
      // No address here: logs are no place for a customer's email.
      console.warn(`${TAG} quiz match email limit reached for one inbox; signup saved without the email`);
    }
  } else if (shouldWelcome) {
    // Welcome email fires at most once per inbox, ever. Failures are logged, not fatal.
    await steps.sendGuide(email).catch((err) => console.error(`${TAG} user email failed`, err));
  }

  return formPost ? thanks({ source }) : done(inserted);
}

// ── Telling Meta about a new signup ─────────────────────────────────────────

/** Everything outside this file that the report to Meta touches. */
export interface LeadSteps {
  /** The owner switched it on (TRACK_SIGNUP_LEADS is "on"). */
  switchedOn(): boolean;
  /** Meta's server password is set (lib/meta-server.ts `metaConfigured`). */
  metaReady(): boolean;
  /** Write down a signup that was deliberately not sent, and why (lib/send-once.ts). */
  recordSkip(key: Pick<SendKey, 'platform' | 'event' | 'ref'>, reason: string): Promise<void>;
  /** Send once per signup, however often it is asked for (lib/send-once.ts). */
  sendOnce(key: SendKey, send: () => Promise<SendResult>): Promise<SendOutcome>;
  /** Meta's sender (lib/meta-server.ts `sendMeta`). */
  sendMeta(event: MetaEventInput): Promise<SendResult>;
}

/**
 * Report one new signup to Meta as a "Lead", if it may be. Who is reported is
 * decided by lib/lead-shapes.ts `leadDecision`. Never throws.
 */
export async function reportSignupWith(steps: LeadSteps, signup: NewSignup): Promise<void> {
  try {
    const { method } = signup;
    const decision = leadDecision({
      switchedOn: steps.switchedOn(),
      metaReady: steps.metaReady(),
      method,
      ctx: signup.ctx,
    });
    if (decision.action === 'none' || !method) return;

    const key = { platform: 'meta' as const, event: 'Lead', ref: leadRef(signup.id) };
    if (decision.action === 'skip') {
      await steps.recordSkip(key, decision.reason);
      return;
    }
    const event = leadEvent({ id: signup.id, email: signup.email, method, ctx: signup.ctx });
    // Meta drops a second "Lead" with the same id, so a send that timed out may be tried again.
    await steps.sendOnce({ ...key, dedupeSafe: true }, () => steps.sendMeta(event));
  } catch (err) {
    // Only the kind of failure: the details could hold the customer's address.
    console.error('[lead-events] signup not reported', err instanceof Error ? err.name : 'error');
  }
}
