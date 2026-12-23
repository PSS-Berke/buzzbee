import 'server-only';
import { leadDecision, leadEvent, leadRef } from './lead-shapes';
import { metaConfigured, sendMeta } from './meta-server';
import type { RequestContext } from './request-context';
import { recordSkip, sendOnce } from './send-once';
import type { SignupMethod } from './tracking-config';

// Tells Meta about a new email signup, as a "Lead", so ads can be judged by the
// signups they bring and not only by clicks.
//
// Why from the server only: Google Analytics already hears about a signup from
// the browser (`sign_up`, lib/events.ts). Meta is told here instead, with the
// email as a hash, which is what lets Meta tie the signup to the ad that was
// clicked. There is no browser copy, so nothing can be counted twice.
//
// Switched on with TRACK_SIGNUP_LEADS=on, and it also needs META_CAPI_TOKEN.
// Without both, nothing is sent and nothing is written. The rules for who is
// reported are in lib/lead-shapes.ts `leadDecision`: never a quiz signup, never
// a visitor who opted out, staff or a robot, never off the live site.
//
// Each signup is sent once (lib/send-once.ts), keyed by its `subscribes` id.

/**
 * Report one new signup to Meta, if it may be. Call it after the customer has
 * their answer (inside `after()`), and only for a signup that was just saved
 * for the first time. Never throws.
 */
export async function reportSignup(o: {
  ctx: RequestContext;
  /** The new `subscribes` row. */
  id: number;
  email: string;
  /** Which form it came from (lib/signup-shapes.ts `signupMethod`). */
  method: SignupMethod | undefined;
}): Promise<void> {
  try {
    const decision = leadDecision({
      switchedOn: process.env.TRACK_SIGNUP_LEADS?.trim() === 'on',
      metaReady: metaConfigured(),
      method: o.method,
      ctx: o.ctx,
    });
    if (decision.action === 'none' || !o.method) return;

    const key = { platform: 'meta' as const, event: 'Lead', ref: leadRef(o.id) };
    if (decision.action === 'skip') {
      await recordSkip(key, decision.reason);
      return;
    }
    const event = leadEvent({ id: o.id, email: o.email, method: o.method, ctx: o.ctx });
    // Meta drops a second "Lead" with the same id, so a send that timed out may be tried again.
    await sendOnce({ ...key, dedupeSafe: true }, () => sendMeta(event));
  } catch (err) {
    // Only the kind of failure: the details could hold the customer's address.
    console.error('[lead-events] signup not reported', err instanceof Error ? err.name : 'error');
  }
}
